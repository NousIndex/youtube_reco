/**
 * Phase 4 — enrichment.
 *
 * Attaches lyrics and a detected language to seeds and candidates, cached
 * permanently in Postgres.
 *
 * The governing rule from BUILD_BRIEF: a missing lyric body must NOT drop the
 * candidate. Roughly a third of tracks have no LRCLIB entry, and silently
 * discarding them would bias the whole system toward well-catalogued Western
 * pop — which is the same popularity bias Phase 3 had to be rescued from.
 * A track with no lyrics falls back to its tags alone.
 */
import { sql } from "./db.js";
import { fetchLyrics } from "./lrclib.js";
import { detectLanguage } from "./language.js";
import { trackKey } from "./candidates.js";
import { budgetedTruncate } from "./embeddings.js";

/**
 * Enrich a list of { artist, track, mbid } in place-ish, returning new objects.
 *
 * @param {Array} tracks
 * @param {{onProgress?: Function, concurrency?: number}} opts
 */
export async function enrichAll(tracks, { onProgress } = {}) {
  const keys = tracks.map((t) => trackKey(t.artist, t.track));

  const { rows: cached } = await sql`
    SELECT track_key, plain, instrumental, language, source
    FROM lyrics WHERE track_key = ANY(${keys})
  `;
  const cache = new Map(cached.map((r) => [r.track_key, r]));

  const out = [];
  let done = 0;
  let fetched = 0;

  for (const t of tracks) {
    const key = trackKey(t.artist, t.track);
    const hit = cache.get(key);

    if (hit) {
      out.push({
        ...t,
        lyrics: hit.plain,
        instrumental: hit.instrumental,
        language: hit.language,
        lyricSource: hit.source,
        lyricsCached: true,
      });
    } else {
      let result = { plain: null, instrumental: false, source: "miss" };
      try {
        result = await fetchLyrics({ artist: t.artist, track: t.track });
      } catch {
        /* A lyric fetch failing must not abandon the run. The track keeps
         * going with tags alone. */
      }
      fetched += 1;

      const lang = detectLanguage(result.plain);

      /* Misses are written too. The row's existence is what stops the same
       * dead lookup being repeated on every future run. */
      await sql`
        INSERT INTO lyrics (track_key, artist, track, mbid, plain, instrumental,
                            language, source, fetched_at)
        VALUES (${key}, ${t.artist}, ${t.track}, ${t.mbid ?? null}, ${result.plain},
                ${result.instrumental}, ${lang.code}, ${result.source}, NOW())
        ON CONFLICT (track_key) DO UPDATE SET
          plain = EXCLUDED.plain,
          instrumental = EXCLUDED.instrumental,
          language = EXCLUDED.language,
          source = EXCLUDED.source,
          mbid = COALESCE(lyrics.mbid, EXCLUDED.mbid),
          fetched_at = NOW()
      `;

      out.push({
        ...t,
        lyrics: result.plain,
        instrumental: result.instrumental,
        language: lang.code,
        lyricSource: result.source,
        lyricsCached: false,
      });
    }

    done += 1;
    if (onProgress) onProgress(done, tracks.length, fetched);
  }

  return out;
}

/**
 * The document Phase 5 embeds: lyrics plus tags, concatenated.
 *
 * Tags lead. For a track with lyrics the tags are a small prefix and the lyric
 * body dominates, which is what we want; for a track without lyrics the tags
 * are the entire document, so it still lands somewhere meaningful in the
 * vector space instead of being empty or dropped.
 *
 * Lyrics are truncated by TOKEN budget, not character count. The distinction
 * is not pedantic: CJK is roughly one token per character against ~0.25 for
 * English, so a character limit that comfortably fits an English lyric sends a
 * Japanese one several times over the model's input limit. Truncating on
 * characters would have failed exactly the tracks this project most needs to
 * get right.
 *
 * Final enforcement lives in embeddings.js, which knows the model's real
 * limit; this is the shaping pass that keeps the lyric body from crowding out
 * the tags.
 */
export function buildDocument(track, { lyricTokenBudget = 1200 } = {}) {
  const tags = (track.tags ?? []).map((t) => (typeof t === "string" ? t : t.name));
  const parts = [];

  if (tags.length) parts.push(tags.join(", "));

  if (track.instrumental) {
    parts.push("instrumental, no vocals");
  } else if (track.lyrics) {
    const body = track.lyrics.replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
    parts.push(budgetedTruncate(body, lyricTokenBudget));
  }

  return parts.join("\n\n").trim();
}
