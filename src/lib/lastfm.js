/**
 * Last.fm client.
 *
 * Every Last.fm call in the app goes through this module — this ecosystem
 * deprecates aggressively and a killed endpoint should be one contained edit.
 *
 * Verified working 2026-08-02: track.search, track.getInfo, track.getTopTags,
 * track.getSimilar, tag.getTopTracks.
 *
 * Verified BROKEN: tag.getSimilar returns HTTP 200 with an empty array for
 * every tag. It is deliberately not wrapped here — there is no function to
 * call, so it cannot be built on by accident.
 */

const BASE = "https://ws.audioscrobbler.com/2.0/";

/* Last.fm has no published rate limit but throttles aggressively in practice.
 * Requests are serialised with a small gap, which also keeps us honest about
 * being a polite client of a free service. */
const MIN_GAP_MS = 200;
let chain = Promise.resolve();
let lastCallAt = 0;

function schedule(fn) {
  const run = chain.then(async () => {
    const wait = Math.max(0, lastCallAt + MIN_GAP_MS - Date.now());
    if (wait) await new Promise((r) => setTimeout(r, wait));
    lastCallAt = Date.now();
    return fn();
  });
  /* Keep the chain alive even when a call rejects, or one failure stalls
   * every request queued behind it. */
  chain = run.catch(() => {});
  return run;
}

export class LastfmError extends Error {
  constructor(message, { code, method } = {}) {
    super(message);
    this.name = "LastfmError";
    this.code = code;
    this.method = method;
  }
}

async function call(method, params, { retries = 2 } = {}) {
  const key = process.env.LASTFM_API_KEY;
  if (!key) throw new LastfmError("LASTFM_API_KEY is not set", { method });

  const url = new URL(BASE);
  url.searchParams.set("method", method);
  url.searchParams.set("api_key", key);
  url.searchParams.set("format", "json");
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }

  return schedule(async () => {
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(url, {
          headers: {
            Accept: "application/json",
            "User-Agent": process.env.APP_USER_AGENT ?? "youtube-reco/0.1",
          },
        });

        if (res.status === 429 || res.status >= 500) {
          lastErr = new LastfmError(`Last.fm ${method} ${res.status}`, {
            code: res.status,
            method,
          });
          await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
          continue;
        }

        const body = await res.json();

        /* Last.fm signals application errors inside a 200 response. Code 6 is
         * "not found", which is an ordinary miss rather than a failure. */
        if (body?.error) {
          if (body.error === 6) return null;
          throw new LastfmError(body.message ?? `Last.fm error ${body.error}`, {
            code: body.error,
            method,
          });
        }

        return body;
      } catch (err) {
        if (err instanceof LastfmError && err.code !== undefined && err.code < 500) throw err;
        lastErr = err;
        await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
      }
    }
    throw lastErr ?? new LastfmError(`Last.fm ${method} failed`, { method });
  });
}

/** Last.fm returns a bare object when there is exactly one result. */
function asArray(x) {
  if (!x) return [];
  return Array.isArray(x) ? x : [x];
}

/**
 * Free-text or structured track lookup.
 * @returns {Promise<Array<{artist: string, name: string, mbid: string|null, listeners: number}>>}
 */
export async function trackSearch({ track, artist, limit = 5 }) {
  const body = await call("track.search", { track, artist, limit });
  return asArray(body?.results?.trackmatches?.track).map((t) => ({
    artist: t.artist,
    name: t.name,
    mbid: t.mbid || null,
    listeners: Number(t.listeners ?? 0),
  }));
}

export async function trackGetInfo({ artist, track, mbid }) {
  const body = await call("track.getInfo", { artist, track, mbid, autocorrect: 1 });
  const t = body?.track;
  if (!t) return null;
  return {
    artist: t.artist?.name ?? t.artist,
    name: t.name,
    mbid: t.mbid || null,
    listeners: Number(t.listeners ?? 0),
    playcount: Number(t.playcount ?? 0),
    tags: asArray(t.toptags?.tag).map((x) => x.name),
  };
}

/**
 * Crowd tags for a track.
 *
 * `minCount` matters. Last.fm tag counts are 0-100 relative weights, and the
 * long tail is personal filing ("love at first listen", "male vocalists")
 * rather than anything about how the song sounds.
 *
 * Tags matching the artist name are dropped: Last.fm returns the artist as a
 * tag on its own tracks, and letting that through rebuilds the artist graph
 * inside what is supposed to be a purely vibe-based signal.
 */
export async function trackGetTopTags({ artist, track, mbid, minCount = 5 }) {
  const body = await call("track.getTopTags", { artist, track, mbid, autocorrect: 1 });
  const artistKey = normaliseTag(artist ?? "");

  return asArray(body?.toptags?.tag)
    .map((t) => ({ name: t.name, count: Number(t.count ?? 0) }))
    .filter((t) => t.count >= minCount)
    .filter((t) => normaliseTag(t.name) !== artistKey)
    .filter((t) => !GENERIC_TAGS.has(normaliseTag(t.name)));
}

export async function trackGetSimilar({ artist, track, mbid, limit = 30 }) {
  const body = await call("track.getSimilar", { artist, track, mbid, limit, autocorrect: 1 });
  return asArray(body?.similartracks?.track).map((t) => ({
    artist: t.artist?.name ?? t.artist,
    name: t.name,
    mbid: t.mbid || null,
    match: Number(t.match ?? 0),
  }));
}

export async function tagGetTopTracks({ tag, limit = 50 }) {
  const body = await call("tag.getTopTracks", { tag, limit });
  return asArray(body?.tracks?.track).map((t) => ({
    artist: t.artist?.name ?? t.artist,
    name: t.name,
    mbid: t.mbid || null,
  }));
}

function normaliseTag(s) {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/* Tags that describe a listener's filing habits or opinion rather than how the
 * music sounds. These dominate the tag profile if kept and carry no vibe.
 *
 * Deliberately NOT filtered:
 *   - decades ("80s", "90s") — a real sonic-texture signal, and the result
 *     card already treats them as a match reason
 *   - genre-ish descriptors ("singer-songwriter", "acoustic") — these are
 *     exactly what the tag path exists to surface */
const GENERIC_TAGS = new Set(
  [
    "seen live",
    "favourites",
    "favorites",
    "favourite songs",
    "favorite songs",
    "male vocalists",
    "female vocalists",
    "male vocalist",
    "female vocalist",
    "under 2000 listeners",
    "spotify",
    "myspotigrambot",
    "music",
    "songs",
    "awesome",
    "amazing",
    "love at first listen",
    "catchy",
    "good",
    "best",
    "favorite",
    "favourite",
    "my music",
  ].map(normaliseTag)
);
