/**
 * Server-side YouTube helpers for the playlist recommender.
 *
 * Two jobs:
 *   1. Meter every Data API call so the UI can show real quota usage.
 *   2. Batch-check embeddability so the client knows which results can
 *      play inline before it tries.
 *
 * Assumes a `sql` tagged-template client (Neon / Vercel Postgres). Swap
 * for whatever you're using.
 */

import { sql } from "./db.js";

const API = "https://www.googleapis.com/youtube/v3";

/* Documented quota costs. Reads are 1 unit; search is the outlier at
 * 100, which is the only call worth being precious about. */
export const COST = {
  "playlistItems.list": 1,
  "videos.list": 1,
  "playlists.list": 1,
  "search.list": 100,
};

export const DAILY_LIMIT = 10000;

/* ------------------------------------------------------------------ *
 * Quota metering
 *
 * Google resets the daily allowance at midnight US/Pacific, so the
 * counter is keyed by the Pacific date rather than UTC or local.
 * ------------------------------------------------------------------ */
export function pacificDay(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date); // YYYY-MM-DD
}

export async function getQuotaUsed() {
  const { rows } = await sql`
    SELECT units FROM yt_quota WHERE day = ${pacificDay()}
  `;
  return rows[0]?.units ?? 0;
}

async function spend(method) {
  const units = COST[method];
  if (!units) throw new Error(`Unmetered method: ${method}`);

  const { rows } = await sql`
    INSERT INTO yt_quota (day, units)
    VALUES (${pacificDay()}, ${units})
    ON CONFLICT (day) DO UPDATE SET units = yt_quota.units + ${units}
    RETURNING units
  `;
  return rows[0].units;
}

export class QuotaExhausted extends Error {
  constructor(used) {
    super("Daily YouTube API quota exhausted");
    this.name = "QuotaExhausted";
    this.used = used;
  }
}

/**
 * Every Data API call goes through here. Checks headroom first, then
 * records the spend. Deliberately records before the request rather
 * than after — a failed call still costs you quota.
 */
export async function call(method, path, params) {
  const used = await getQuotaUsed();
  if (used + COST[method] > DAILY_LIMIT) throw new QuotaExhausted(used);

  await spend(method);

  const url = new URL(`${API}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("key", process.env.YOUTUBE_API_KEY);

  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`YouTube ${method} ${res.status}: ${body.slice(0, 300)}`);
  }
  return res.json();
}

/* ------------------------------------------------------------------ *
 * Embeddability
 *
 * videos.list takes up to 50 IDs per call and costs 1 unit regardless,
 * so checking a full page of recommendations is effectively free. Do
 * this before rendering, and let the client's onError handler catch
 * whatever slips through.
 * ------------------------------------------------------------------ */
export async function checkEmbeddable(videoIds) {
  const unknown = [];
  const result = new Map();

  /* Cache first — embeddability effectively never changes, and the
   * cache is shared across every user, so popular videos get checked
   * once ever. */
  if (videoIds.length) {
    const { rows } = await sql`
      SELECT video_id, embeddable FROM yt_videos
      WHERE video_id = ANY(${videoIds})
    `;
    for (const r of rows) result.set(r.video_id, r.embeddable);
  }

  for (const id of videoIds) {
    if (!result.has(id)) unknown.push(id);
  }
  if (unknown.length === 0) return result;

  for (let i = 0; i < unknown.length; i += 50) {
    const batch = unknown.slice(i, i + 50);

    let data;
    try {
      data = await call("videos.list", "videos", {
        part: "status",
        id: batch.join(","),
        maxResults: "50",
      });
    } catch (err) {
      if (err instanceof QuotaExhausted) {
        // Out of quota: treat the rest as unknown. The client renders
        // them as links, which needs no quota at all.
        for (const id of batch) result.set(id, null);
        continue;
      }
      throw err;
    }

    const seen = new Set();
    for (const item of data.items ?? []) {
      const ok = item.status?.embeddable === true;
      result.set(item.id, ok);
      seen.add(item.id);
      await sql`
        INSERT INTO yt_videos (video_id, embeddable, checked_at)
        VALUES (${item.id}, ${ok}, NOW())
        ON CONFLICT (video_id) DO UPDATE
          SET embeddable = ${ok}, checked_at = NOW()
      `;
    }

    /* IDs the API didn't return are private, deleted, or bogus. Cache
     * them as false so you don't pay to look them up again. */
    for (const id of batch) {
      if (!seen.has(id)) {
        result.set(id, false);
        await sql`
          INSERT INTO yt_videos (video_id, embeddable, checked_at)
          VALUES (${id}, FALSE, NOW())
          ON CONFLICT (video_id) DO UPDATE
            SET embeddable = FALSE, checked_at = NOW()
        `;
      }
    }
  }

  return result;
}

/**
 * Called by the client when the IFrame player reports error 101 or
 * 150. The pre-check misses some cases — region blocks in particular
 * only surface at playback — so this is how the cache learns.
 */
export async function markUnembeddable(videoId) {
  await sql`
    INSERT INTO yt_videos (video_id, embeddable, checked_at)
    VALUES (${videoId}, FALSE, NOW())
    ON CONFLICT (video_id) DO UPDATE
      SET embeddable = FALSE, checked_at = NOW()
  `;
}

/* ------------------------------------------------------------------ *
 * Playlist ingest — 1 unit per 50 items, so effectively free.
 * ------------------------------------------------------------------ */
export async function fetchPlaylistItems(playlistId, max = 500) {
  const items = [];
  let pageToken;

  do {
    const data = await call("playlistItems.list", "playlistItems", {
      part: "snippet,contentDetails",
      playlistId,
      maxResults: "50",
      ...(pageToken ? { pageToken } : {}),
    });

    for (const it of data.items ?? []) {
      items.push({
        videoId: it.contentDetails?.videoId,
        title: it.snippet?.title,
        channel: it.snippet?.videoOwnerChannelTitle,
      });
    }
    pageToken = data.nextPageToken;
  } while (pageToken && items.length < max);

  return items;
}

/* ------------------------------------------------------------------ *
 * Schema
 *
 * CREATE TABLE yt_quota (
 *   day    DATE PRIMARY KEY,
 *   units  INTEGER NOT NULL DEFAULT 0
 * );
 *
 * CREATE TABLE yt_videos (
 *   video_id    TEXT PRIMARY KEY,
 *   embeddable  BOOLEAN,
 *   checked_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
 * );
 * ------------------------------------------------------------------ */
