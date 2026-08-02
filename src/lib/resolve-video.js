/**
 * Phase 6 — resolving ranked tracks to playable YouTube videos.
 *
 * This is the most quota-expensive step in the app by two orders of magnitude.
 * `search.list` costs 100 units against a 10,000/day budget shared by the
 * WHOLE SITE, so about 100 searches exist per day in total, for every user
 * combined. A single unthrottled 25-result page would consume a quarter of
 * that.
 *
 * The design follows from that arithmetic:
 *
 *   1. The shared cache is checked first and is the primary mechanism, not an
 *      optimisation.
 *   2. Searches are budgeted per run AND floored against a daily reserve, so
 *      recommendations can never eat the quota that playlist ingestion needs.
 *   3. Running out degrades to a YouTube search link, which costs nothing and
 *      still works for the user. It never fails the request.
 */
import {
  call,
  checkEmbeddable,
  getQuotaUsed,
  COST,
  DAILY_LIMIT,
  QuotaExhausted,
} from "./youtube-server.js";
import { sql } from "./db.js";
import { trackKey } from "./candidates.js";

/* Ingesting a 500-track playlist costs ~10 units, and the user should always
 * be able to run one. Recommendations stop searching well before the tank is
 * empty so that stays true. */
const DEFAULT_RESERVE = 500;

/* Per-run ceiling, independent of the daily reserve. Without it a single run
 * on a cold cache would spend 2,500 units — a quarter of the day — on one
 * page for one user. */
const DEFAULT_MAX_SEARCHES = 8;

export function watchUrl(videoId) {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

export function searchUrl(artist, track) {
  return `https://www.youtube.com/results?search_query=${encodeURIComponent(
    `${artist} ${track}`
  )}`;
}

/**
 * Look up one track via search.list. Costs 100 units.
 * @returns {Promise<string|null>} videoId, or null if nothing matched
 */
async function searchOne(artist, track) {
  const data = await call("search.list", "search", {
    part: "snippet",
    q: `${artist} ${track}`,
    type: "video",
    maxResults: "1",
  });
  return data.items?.[0]?.id?.videoId ?? null;
}

/**
 * Attach videoId + embeddable to ranked results.
 *
 * @param {Array<{artist, track}>} tracks  ranked recommendations, best first
 * @param {{maxSearches?: number, reserve?: number}} opts
 */
export async function resolveVideos(tracks, opts = {}) {
  const {
    maxSearches = DEFAULT_MAX_SEARCHES,
    reserve = DEFAULT_RESERVE,
    onProgress,
  } = opts;

  const keys = tracks.map((t) => trackKey(t.artist, t.track));
  const { rows: cachedRows } = await sql`
    SELECT track_key, video_id, source FROM video_resolutions
    WHERE track_key = ANY(${keys})
  `;
  const cache = new Map(cachedRows.map((r) => [r.track_key, r]));

  const out = [];
  let searches = 0;
  let quotaStopped = false;

  for (const t of tracks) {
    const key = trackKey(t.artist, t.track);
    const hit = cache.get(key);

    if (hit) {
      out.push({ ...t, videoId: hit.video_id, videoSource: `cache:${hit.source}` });
      continue;
    }

    /* Budget checks, cheapest first. Once stopped, stay stopped — the
     * remaining tracks are no cheaper. */
    if (quotaStopped || searches >= maxSearches) {
      out.push({ ...t, videoId: null, videoSource: "budget" });
      continue;
    }

    const used = await getQuotaUsed();
    if (used + COST["search.list"] > DAILY_LIMIT - reserve) {
      quotaStopped = true;
      out.push({ ...t, videoId: null, videoSource: "quota" });
      continue;
    }

    let videoId = null;
    try {
      videoId = await searchOne(t.artist, t.track);
      searches += 1;
    } catch (err) {
      if (err instanceof QuotaExhausted) {
        quotaStopped = true;
        out.push({ ...t, videoId: null, videoSource: "quota" });
        continue;
      }
      /* A transient API failure is also not an answer about the track. Leave
       * it unresolved and uncached so a later run can retry. */
      out.push({ ...t, videoId: null, videoSource: "error" });
      continue;
    }

    /* Only genuine answers are cached. A search that ran and found nothing is
     * an answer; a search that never ran is not, and caching the latter would
     * blacklist the track permanently for every future user. */
    await sql`
      INSERT INTO video_resolutions (track_key, artist, track, video_id, source, resolved_at)
      VALUES (${key}, ${t.artist}, ${t.track}, ${videoId}, ${videoId ? "search" : "miss"}, NOW())
      ON CONFLICT (track_key) DO UPDATE SET
        video_id = EXCLUDED.video_id, source = EXCLUDED.source, resolved_at = NOW()
    `;

    out.push({ ...t, videoId, videoSource: videoId ? "search" : "miss" });
    if (onProgress) onProgress(searches, maxSearches);
  }

  /* Embeddability for everything that resolved. videos.list takes 50 ids for
   * 1 unit, so a whole page costs a single unit — effectively free next to
   * the searches above. */
  const ids = out.map((t) => t.videoId).filter(Boolean);
  const embeddable = ids.length ? await checkEmbeddable(ids) : new Map();

  return {
    tracks: out.map((t) => ({
      ...t,
      embeddable: t.videoId ? embeddable.get(t.videoId) ?? null : null,
      /* What the card should link to when it cannot play inline. A search
       * link always works and costs no quota. */
      href: t.videoId ? watchUrl(t.videoId) : searchUrl(t.artist, t.track),
    })),
    stats: {
      total: out.length,
      fromCache: out.filter((t) => t.videoSource.startsWith("cache")).length,
      searched: searches,
      unresolved: out.filter((t) => !t.videoId).length,
      quotaStopped,
    },
  };
}
