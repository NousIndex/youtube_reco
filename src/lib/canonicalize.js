/**
 * Turn a parsed title guess into a real artist/track pair.
 *
 * The parser produces a *guess*. This module decides whether Last.fm agrees,
 * and records the answer in a shared cache so the same title is never resolved
 * twice across any user or any playlist.
 *
 * Design rule: a wrong confident answer is worse than an honest miss. An
 * unresolved seed can be dropped from the centroid; a mislabelled one silently
 * drags the whole taste profile toward music the user never picked.
 */
import { sql } from "./db.js";
import { parseTitle } from "./parse-title.js";
import { trackSearch } from "./lastfm.js";

/* ASCII unit separator (U+001F). Cannot occur in a YouTube title or
 * channel name, so the composite key is unambiguous.
 *
 * Explicitly NOT U+0000: Postgres cannot store a NUL byte in a TEXT value,
 * so a NUL separator makes every insert fail at the transport layer with an
 * error naming no column and no statement. */
const SEP = String.fromCharCode(0x1f);

export function rawKey(title, channel) {
  return `${(title ?? "").trim().toLowerCase()}${SEP}${(channel ?? "").trim().toLowerCase()}`;
}

/** "Song (Live)" -> "Song". */
function stripBrackets(s) {
  return (s ?? "")
    .replace(/\s*[([][^)\]]*[)\]]\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Comparison key that ignores punctuation, case and bracketed suffixes. */
function fold(s) {
  return (s ?? "")
    .toLowerCase()
    .replace(/\s*[([][^)\]]*[)\]]\s*/g, " ")
    .normalize("NFKD")
    .replace(/[^a-z0-9぀-ヿ一-鿿]/g, "");
}

/**
 * How well a Last.fm hit matches what we asked for.
 * Returns 0..1, where anything under ACCEPT is treated as no match.
 */
function scoreHit(hit, guess) {
  const gTrack = fold(guess.track);
  const gArtist = fold(guess.artist);
  const hTrack = fold(hit.name);
  const hArtist = fold(hit.artist);
  if (!hTrack) return 0;

  let score = 0;

  if (gTrack && hTrack === gTrack) score += 0.6;
  else if (gTrack && (hTrack.includes(gTrack) || gTrack.includes(hTrack))) score += 0.4;
  else if (gTrack) return 0; // track name has to be recognisably the same

  if (gArtist && hArtist === gArtist) score += 0.4;
  else if (gArtist && (hArtist.includes(gArtist) || gArtist.includes(hArtist))) score += 0.25;
  else if (gArtist) score -= 0.1; // artist disagreement is a real warning
  else score += 0.1; // no artist to check against

  /* Penalise hits far longer than what was asked for.
   *
   * Last.fm is user-scrobbled, so raw YouTube titles exist in it as "tracks".
   * Those match on substring and look plausible, but the name carries the
   * whole "(Official Video) ／ダズビー COVER" tail, which then poisons the
   * lyric lookup and the embedding document. The canonical track is usually
   * the tighter name.
   *
   * Sized to rank, not to veto. Some recordings genuinely only exist on
   * Last.fm under their scrobbled YouTube title — the DAZBEE cover of "I
   * Really Want to Stay at Your House" has no other entry — and rejecting
   * those outright loses a real track to protect against a rarer failure.
   * A shorter, cleaner hit still outscores the long one whenever one exists;
   * when none does, this survives as a low-confidence match. */
  if (gTrack && hTrack.length > gTrack.length * 1.4) score -= 0.15;

  /* Popularity as a weak tiebreak only. It must never turn a bad name match
   * into an accepted one, or every obscure track resolves to a famous
   * same-titled song. */
  if (hit.listeners > 10000) score += 0.05;

  return Math.max(0, Math.min(1, score));
}

const ACCEPT = 0.6;

/**
 * Resolve one playlist item. Cache-first; only misses hit the network.
 *
 * @param {{title: string, channel?: string, videoId?: string}} item
 * @param {{refresh?: boolean}} opts
 */
export async function canonicalize(item, { refresh = false } = {}) {
  const key = rawKey(item.title, item.channel);

  if (!refresh) {
    const { rows } = await sql`
      SELECT artist, track, mbid, confidence, matched_via, guess_artist, guess_track
      FROM track_resolutions WHERE raw_key = ${key}
    `;
    if (rows.length) {
      return { ...rows[0], cached: true, videoId: item.videoId, raw: item.title };
    }
  }

  const guess = parseTitle(item);
  let best = null;
  let matchedVia = null;

  /* Try the structured query first, then progressively looser free-text
   * variants. Stop at the first confident hit rather than searching them all —
   * later variants are strictly less trustworthy. */
  const attempts = [];
  if (guess.artist && guess.track) {
    attempts.push({ label: "structured", params: { track: guess.track, artist: guess.artist } });

    /* Same query with parentheticals dropped. Last.fm indexes the plain
     * recording name, so "(Cyberpunk: Edgerunners OST)" makes an otherwise
     * exact structured lookup miss entirely — and falling through to
     * free-text is what lets a scrobbled raw title win instead. */
    const bare = stripBrackets(guess.track);
    if (bare && bare !== guess.track) {
      attempts.push({ label: "structured-bare", params: { track: bare, artist: guess.artist } });
    }
  }
  for (const v of guess.searchVariants) {
    attempts.push({ label: `variant:${v}`, params: { track: v } });
  }

  for (const attempt of attempts) {
    let hits = [];
    try {
      hits = await trackSearch({ ...attempt.params, limit: 5 });
    } catch {
      continue; // network/API trouble on one variant should not kill the item
    }

    for (const hit of hits) {
      const score = scoreHit(hit, guess);
      if (!best || score > best.score) {
        best = { hit, score };
        matchedVia = attempt.label;
      }
    }
    if (best && best.score >= ACCEPT) break;
  }

  const accepted = best && best.score >= ACCEPT;

  const row = {
    raw_key: key,
    raw_title: item.title ?? "",
    raw_channel: item.channel ?? null,
    guess_artist: guess.artist,
    guess_track: guess.track,
    artist: accepted ? best.hit.artist : null,
    track: accepted ? best.hit.name : null,
    mbid: accepted ? best.hit.mbid : null,
    /* Confidence is the weaker of what the parser believed and what the
     * lookup proved. A high-confidence parse that nothing corroborates is
     * not a high-confidence result. */
    confidence: accepted ? weaker(guess.confidence, scoreBand(best.score)) : "unresolved",
    matched_via: accepted ? matchedVia : null,
  };

  await sql`
    INSERT INTO track_resolutions
      (raw_key, raw_title, raw_channel, guess_artist, guess_track,
       artist, track, mbid, confidence, matched_via, resolved_at)
    VALUES
      (${row.raw_key}, ${row.raw_title}, ${row.raw_channel}, ${row.guess_artist},
       ${row.guess_track}, ${row.artist}, ${row.track}, ${row.mbid},
       ${row.confidence}, ${row.matched_via}, NOW())
    ON CONFLICT (raw_key) DO UPDATE SET
      guess_artist = EXCLUDED.guess_artist,
      guess_track  = EXCLUDED.guess_track,
      artist       = EXCLUDED.artist,
      track        = EXCLUDED.track,
      mbid         = EXCLUDED.mbid,
      confidence   = EXCLUDED.confidence,
      matched_via  = EXCLUDED.matched_via,
      resolved_at  = NOW()
  `;

  return { ...row, cached: false, videoId: item.videoId, raw: item.title };
}

function scoreBand(score) {
  if (score >= 0.9) return "high";
  if (score >= 0.75) return "medium";
  return "low";
}

const RANK = { high: 3, medium: 2, low: 1, unresolved: 0 };
function weaker(a, b) {
  return RANK[a] <= RANK[b] ? a : b;
}

/**
 * Resolve a whole playlist.
 *
 * Cached items are settled in one query up front, so a second run of the same
 * playlist makes no network calls at all. Uncached items go sequentially — the
 * Last.fm client serialises anyway, and a playlist run is a background job
 * where politeness costs nothing.
 */
export async function canonicalizeAll(items, { onProgress, deadline } = {}) {
  const keys = items.map((i) => rawKey(i.title, i.channel));
  const { rows: cachedRows } = await sql`
    SELECT raw_key, artist, track, mbid, confidence, matched_via, guess_artist, guess_track
    FROM track_resolutions WHERE raw_key = ANY(${keys})
  `;
  const cache = new Map(cachedRows.map((r) => [r.raw_key, r]));

  const out = [];
  let done = 0;

  for (const item of items) {
    const key = rawKey(item.title, item.channel);
    const hit = cache.get(key);
    if (hit) {
      out.push({ ...hit, cached: true, videoId: item.videoId, raw: item.title });
    } else {
      /* Out of time: stop cleanly. Everything resolved so far is already
       * cached, so the next tick picks up here rather than redoing it. */
      if (deadline && Date.now() > deadline) return { partial: true, out };
      out.push(await canonicalize(item));
    }
    done += 1;
    if (onProgress) onProgress(done, items.length);
  }

  return { partial: false, out };
}
