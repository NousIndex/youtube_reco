/**
 * Phase 3 — candidate generation.
 *
 * Broad, cheap and deliberately dumb. This stage casts a wide net; deciding
 * what is actually good is Phase 5's job. Target is a few hundred candidates,
 * which is small enough that Phase 5 can rank them with plain cosine
 * similarity in memory and skip a vector database entirely.
 *
 * Two paths feed the pool:
 *
 *   1. track.getSimilar per seed — co-listening. Finds what people who play
 *      this song also play. Strong signal, but it follows the listener graph,
 *      which drags toward the same artists and the same scenes.
 *
 *   2. tag.getTopTracks on the playlist's dominant tags — crowd mood and
 *      texture. This is the path that surfaces a song sharing a vibe with no
 *      artist-graph connection at all, which is the entire product thesis, so
 *      it is weighted as a first-class source rather than a supplement.
 */
import { sql } from "./db.js";
import { trackGetSimilar, trackGetTopTags, tagGetTopTracks } from "./lastfm.js";

const US = String.fromCharCode(0x1f);

export function trackKey(artist, track) {
  return `${(artist ?? "").trim().toLowerCase()}${US}${(track ?? "").trim().toLowerCase()}`;
}

/** Loose identity for dedup — casing and punctuation vary between sources. */
export function dedupKey(artist, track) {
  const f = (s) =>
    (s ?? "")
      .toLowerCase()
      .replace(/\s*[([][^)\]]*[)\]]\s*/g, " ")
      .normalize("NFKD")
      .replace(/[^a-z0-9぀-ヿ一-鿿]/g, "");
  return `${f(artist)}${US}${f(track)}`;
}

/* ------------------------------------------------------------------ *
 * Cached Last.fm reads
 * ------------------------------------------------------------------ */

/**
 * Load every cached Last.fm row for a set of tracks in ONE query.
 *
 * This exists because the per-track helpers below are a latency trap. Reading
 * 120 seeds cost 240 sequential round trips; that is ~12s against a database
 * in the same region and ~48s against one across an ocean, which is more than
 * a whole tick's budget spent re-reading cache before any work happens. A job
 * in that state can never finish — it burns its budget, saves the index it
 * reached, and starts over.
 *
 * One query instead. Always preload before looping.
 */
export async function loadTrackCache(tracks) {
  const keys = tracks.map((t) => trackKey(t.artist, t.track));
  if (!keys.length) return new Map();
  const { rows } = await sql`
    SELECT track_key, tags, similar_tracks, tags_at, similar_at
    FROM lastfm_tracks WHERE track_key = ANY(${keys})
  `;
  return new Map(rows.map((r) => [r.track_key, r]));
}

/** Tags for many tracks, one query plus network only for genuine misses. */
export async function getTagsBulk(tracks, { deadline } = {}) {
  const pre = await loadTrackCache(tracks);
  const out = [];
  for (const t of tracks) {
    const hit = pre.get(trackKey(t.artist, t.track));
    if (hit && hit.tags_at) {
      out.push({ ...t, tags: hit.tags ?? [] });
      continue;
    }
    /* Out of time. Everything fetched so far is already written to
     * lastfm_tracks, so the next tick preloads it and starts further along —
     * partial work is never lost, only the in-memory list. */
    if (deadline && Date.now() > deadline) return { partial: true, out, done: out.length };
    let tags = [];
    try {
      tags = await getTagsCached(t);
    } catch {
      /* a tagless track is still usable */
    }
    out.push({ ...t, tags });
  }
  return { partial: false, out, done: out.length };
}

/** Cached tag lookup, exported so enrichment can tag candidates too — the
 * embedding document is lyrics PLUS tags for every track, not just seeds. */
export async function getTags(seed) {
  return getTagsCached(seed);
}

async function getTagsCached(seed, pre) {
  const key = trackKey(seed.artist, seed.track);
  if (pre) {
    const hit = pre.get(key);
    if (hit && hit.tags_at) return hit.tags ?? [];
  } else {
    const { rows } = await sql`
      SELECT tags FROM lastfm_tracks WHERE track_key = ${key} AND tags_at IS NOT NULL
    `;
    if (rows.length) return rows[0].tags ?? [];
  }

  const tags = await trackGetTopTags({
    artist: seed.artist,
    track: seed.track,
    mbid: seed.mbid ?? undefined,
  });

  await sql`
    INSERT INTO lastfm_tracks (track_key, artist, track, mbid, tags, tags_at)
    VALUES (${key}, ${seed.artist}, ${seed.track}, ${seed.mbid ?? null},
            ${JSON.stringify(tags)}, NOW())
    ON CONFLICT (track_key) DO UPDATE
      SET tags = EXCLUDED.tags, tags_at = NOW(), mbid = COALESCE(lastfm_tracks.mbid, EXCLUDED.mbid)
  `;
  return tags;
}

async function getSimilarCached(seed, limit, pre) {
  const key = trackKey(seed.artist, seed.track);
  if (pre) {
    const hit = pre.get(key);
    if (hit && hit.similar_at) return (hit.similar_tracks ?? []).slice(0, limit);
  } else {
    const { rows } = await sql`
      SELECT similar_tracks FROM lastfm_tracks WHERE track_key = ${key} AND similar_at IS NOT NULL
    `;
    if (rows.length) return (rows[0].similar_tracks ?? []).slice(0, limit);
  }

  const similar = await trackGetSimilar({
    artist: seed.artist,
    track: seed.track,
    mbid: seed.mbid ?? undefined,
    limit: 50,
  });

  await sql`
    INSERT INTO lastfm_tracks (track_key, artist, track, mbid, similar_tracks, similar_at)
    VALUES (${key}, ${seed.artist}, ${seed.track}, ${seed.mbid ?? null},
            ${JSON.stringify(similar)}, NOW())
    ON CONFLICT (track_key) DO UPDATE
      SET similar_tracks = EXCLUDED.similar_tracks, similar_at = NOW(),
          mbid = COALESCE(lastfm_tracks.mbid, EXCLUDED.mbid)
  `;
  return similar.slice(0, limit);
}

async function getTagTracksCached(tag, limit) {
  const key = tag.trim().toLowerCase();
  const { rows } = await sql`SELECT tracks FROM lastfm_tag_tracks WHERE tag = ${key}`;
  if (rows.length) return (rows[0].tracks ?? []).slice(0, limit);

  const tracks = await tagGetTopTracks({ tag: key, limit: 100 });
  await sql`
    INSERT INTO lastfm_tag_tracks (tag, tracks, fetched_at)
    VALUES (${key}, ${JSON.stringify(tracks)}, NOW())
    ON CONFLICT (tag) DO UPDATE SET tracks = EXCLUDED.tracks, fetched_at = NOW()
  `;
  return tracks.slice(0, limit);
}

/* ------------------------------------------------------------------ *
 * Seed selection
 * ------------------------------------------------------------------ */

/**
 * Pick which resolved tracks to actually query.
 *
 * A centroid does not need 600 vectors, and every extra seed costs two
 * Last.fm calls now plus a lyric fetch and an embedding later. Seeds are
 * spread evenly across the playlist rather than taken from the front, so a
 * playlist that changed character over time is represented throughout.
 *
 * Unresolved tracks are excluded — there is nothing to query them by. They
 * still belong in the exclusion set, which is built from the full list.
 */
export function selectSeeds(resolved, { max = 120 } = {}) {
  const usable = resolved.filter(
    (r) => r.artist && r.track && r.confidence !== "unresolved"
  );
  if (usable.length <= max) return usable;

  const step = usable.length / max;
  const out = [];
  for (let i = 0; i < max; i++) out.push(usable[Math.floor(i * step)]);
  return out;
}

/* ------------------------------------------------------------------ *
 * Tag profile
 * ------------------------------------------------------------------ */

/**
 * The playlist's *distinctive* tags.
 *
 * The obvious weighting — sum each tag's strength across the seeds — is wrong,
 * and wrong in a way that quietly destroys the product. Umbrella genre tags
 * win it every time: on the reference playlist "pop" scored 251 against 53 for
 * the runner-up, because it sits at full strength on 51 of 120 seeds. Feeding
 * that to tag.getTopTracks returns the most popular pop songs ever recorded —
 * five Michael Jackson tracks, Kylie Minogue, Justin Timberlake — which is a
 * global-popularity recommender, not a vibe one.
 *
 * A tag that describes everything in the playlist discriminates nothing within
 * it. So this scores tags TF-IDF style:
 *
 *   mass = average strength where the tag appears  (not the sum)
 *   idf  = log(seeds / seeds carrying the tag)     (breadth penalty)
 *
 * Averaging stops a broad tag from winning on volume alone, and the IDF term
 * actively demotes near-universal tags. What survives is what makes this
 * playlist different from music in general, which is the actual question.
 *
 * `minSeeds` guards the other end: a tag on one outlier gets a huge IDF and
 * would otherwise dominate on noise.
 */
export function buildTagProfile(seedTags, { top = 12, minSeeds = 4 } = {}) {
  const n = seedTags.length || 1;
  const agg = new Map();

  for (const tags of seedTags) {
    for (const { name, count } of tags) {
      const key = name.trim().toLowerCase();
      const cur = agg.get(key) ?? { name, total: 0, seeds: 0 };
      cur.total += count / 100;
      cur.seeds += 1;
      agg.set(key, cur);
    }
  }

  return [...agg.values()]
    .filter((t) => t.seeds >= minSeeds)
    .map((t) => {
      const mass = t.total / t.seeds; // average, not sum
      const idf = Math.log(n / t.seeds);
      return { name: t.name, seeds: t.seeds, mass, score: mass * idf };
    })
    .filter((t) => t.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, top);
}

/* ------------------------------------------------------------------ *
 * Main entry point
 * ------------------------------------------------------------------ */

/**
 * @param {Array} resolved   output of canonicalizeAll (the FULL playlist)
 * @param {object} opts
 * @returns {{candidates: Array, tagProfile: Array, stats: object}}
 */
export async function generateCandidates(resolved, opts = {}) {
  const {
    maxSeeds = 120,
    similarPerSeed = 8,
    topTags = 12,
    tracksPerTag = 40,
    maxPerArtist = 4,
    onProgress,
    deadline,
  } = opts;

  /* Exclusion set covers the WHOLE playlist, not just the seeds — otherwise
   * subsampling seeds would let the user's own songs back in as
   * recommendations. */
  const excluded = new Set();
  for (const r of resolved) {
    if (r.artist && r.track) excluded.add(dedupKey(r.artist, r.track));
    if (r.guess_artist && r.guess_track) {
      excluded.add(dedupKey(r.guess_artist, r.guess_track));
    }
  }

  const seeds = selectSeeds(resolved, { max: maxSeeds });

  /* One query for every seed’s cached Last.fm data. See loadTrackCache. */
  const pre = await loadTrackCache(seeds);

  const pool = new Map();

  const add = (artist, name, mbid, provenance) => {
    if (!artist || !name) return;
    const key = dedupKey(artist, name);
    if (excluded.has(key)) return;

    const existing = pool.get(key);
    if (existing) {
      existing.provenance.push(provenance);
      existing.score += provenance.weight;
      if (!existing.mbid && mbid) existing.mbid = mbid;
      return;
    }
    pool.set(key, {
      artist,
      track: name,
      mbid: mbid ?? null,
      score: provenance.weight,
      provenance: [provenance],
    });
  };

  /* ---- Path 1: co-listening ---------------------------------------- */
  const seedTags = [];
  let done = 0;

  for (const seed of seeds) {
    /* Out of time. Every Last.fm answer so far is cached, so the next tick
     * replays this loop, hits the cache for what is done, and gets further.
     * Nothing partial is returned: an incomplete seed pass yields an
     * incomplete tag profile, which would silently mis-shape the pool. */
    if (deadline && Date.now() > deadline) {
      return { partial: true, candidates: [], tagProfile: [], stats: { seedsDone: done, seeds: seeds.length } };
    }
    let tags = [];
    try {
      tags = await getTagsCached(seed, pre);
    } catch {
      /* one seed's tags failing must not abandon the run */
    }
    seedTags.push(tags);

    try {
      const similar = await getSimilarCached(seed, similarPerSeed, pre);
      for (const s of similar) {
        add(s.artist, s.name, s.mbid, {
          via: "similar",
          seed: `${seed.artist} - ${seed.track}`,
          weight: Number(s.match) || 0.3,
        });
      }
    } catch {
      /* same */
    }

    done += 1;
    if (onProgress) onProgress("seeds", done, seeds.length);
  }

  /* ---- Path 2: the tag profile -------------------------------------- */
  const tagProfile = buildTagProfile(seedTags, { top: topTags });
  let tagDone = 0;

  for (const tag of tagProfile) {
    if (deadline && Date.now() > deadline) {
      return { partial: true, candidates: [], tagProfile: [], stats: { seedsDone: seeds.length, tagsDone: tagDone, tags: tagProfile.length } };
    }
    try {
      const tracks = await getTagTracksCached(tag.name, tracksPerTag);
      for (const t of tracks) {
        /* Normalised against the strongest tag so this path lands on the same
         * 0..1 footing as `match` from getSimilar, instead of being
         * arbitrarily louder or quieter than co-listening. */
        const weight = 0.35 * (tag.score / (tagProfile[0]?.score || 1));
        add(t.artist, t.name, t.mbid, { via: "tag", tag: tag.name, weight });
      }
    } catch {
      /* a dead tag should not stop the rest */
    }
    tagDone += 1;
    if (onProgress) onProgress("tags", tagDone, tagProfile.length);
  }

  /* Cap how much of the pool any one artist can occupy.
   *
   * Both source paths concentrate on artists: co-listening follows the
   * listener graph, and tag.getTopTracks is popularity-ranked within a tag, so
   * a prolific artist sweeps it. Unchecked, Kanye West took 18 pool slots on
   * the reference playlist and six of the top ten tag-only candidates.
   *
   * Phase 5 caps the *final* list at ~2 per artist regardless, so those extra
   * slots were never going to survive — they would just have crowded out the
   * variety ranking is supposed to choose between, and burned a lyric fetch
   * and an embedding each on the way. Sorted by score first so the cap keeps
   * each artist's strongest candidates. */
  const perArtist = new Map();
  const candidates = [...pool.values()]
    .sort((a, b) => b.score - a.score)
    .filter((c) => {
      const key = (c.artist ?? "").trim().toLowerCase();
      const n = perArtist.get(key) ?? 0;
      if (n >= maxPerArtist) return false;
      perArtist.set(key, n + 1);
      return true;
    });

  const viaCounts = { similarOnly: 0, tagOnly: 0, both: 0 };
  for (const c of candidates) {
    const vias = new Set(c.provenance.map((p) => p.via));
    if (vias.has("similar") && vias.has("tag")) viaCounts.both += 1;
    else if (vias.has("similar")) viaCounts.similarOnly += 1;
    else viaCounts.tagOnly += 1;
  }

  return {
    partial: false,
    candidates,
    tagProfile,
    stats: {
      playlistSize: resolved.length,
      seeds: seeds.length,
      excluded: excluded.size,
      candidates: candidates.length,
      ...viaCounts,
    },
  };
}
