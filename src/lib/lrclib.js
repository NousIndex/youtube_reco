/**
 * LRCLIB client.
 *
 * No API key and no documented rate limit, but it is a free community service,
 * so requests are serialised with a small gap and carry a real identifying
 * User-Agent as the project asks.
 *
 * Verified 2026-08-02: /api/get requires an EXACT artist match. "Zhou Shen" /
 * "Rubia" returns 404 even though the track is present under
 * "Zhou Shen, HOYO-MiX". Collaborative credits are the norm for CJK releases
 * and for anything soundtrack-adjacent, so exact-get alone silently loses a
 * meaningful slice of the catalogue. /api/search is the fallback.
 */

const BASE = "https://lrclib.net/api";
const MIN_GAP_MS = 120;

let chain = Promise.resolve();
let lastCallAt = 0;

function schedule(fn) {
  const run = chain.then(async () => {
    const wait = Math.max(0, lastCallAt + MIN_GAP_MS - Date.now());
    if (wait) await new Promise((r) => setTimeout(r, wait));
    lastCallAt = Date.now();
    return fn();
  });
  chain = run.catch(() => {});
  return run;
}

function headers() {
  return {
    Accept: "application/json",
    "User-Agent": process.env.APP_USER_AGENT ?? "youtube-reco/0.1",
  };
}

async function request(path, params) {
  const url = new URL(`${BASE}/${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }

  return schedule(async () => {
    const res = await fetch(url, { headers: headers() });
    if (res.status === 404) return null; // ordinary miss
    if (!res.ok) throw new Error(`LRCLIB ${path} ${res.status}`);
    return res.json();
  });
}

/** Loose comparison for matching search results back to what was asked. */
function fold(s) {
  return (s ?? "")
    .toLowerCase()
    .replace(/\s*[([][^)\]]*[)\]]\s*/g, " ")
    .normalize("NFKD")
    .replace(/[^a-z0-9぀-ヿ一-鿿]/g, "");
}

/**
 * Best available lyrics for a track.
 *
 * @returns {Promise<{plain: string|null, instrumental: boolean, source: string}>}
 */
export async function fetchLyrics({ artist, track, album, duration }) {
  /* 1. Exact lookup. Cheapest and unambiguous when it hits. */
  try {
    const hit = await request("get", {
      artist_name: artist,
      track_name: track,
      album_name: album,
      duration,
    });
    if (hit) {
      return {
        plain: hit.plainLyrics ?? null,
        instrumental: Boolean(hit.instrumental),
        source: "get",
      };
    }
  } catch {
    /* fall through to search */
  }

  /* 2. Search fallback, for credits that do not match exactly. */
  let results = [];
  try {
    results = (await request("search", { artist_name: artist, track_name: track })) ?? [];
  } catch {
    return { plain: null, instrumental: false, source: "miss" };
  }
  if (!Array.isArray(results) || results.length === 0) {
    return { plain: null, instrumental: false, source: "miss" };
  }

  const wantTrack = fold(track);
  const wantArtist = fold(artist);

  const scored = results
    .map((r) => {
      const rt = fold(r.trackName);
      const ra = fold(r.artistName);
      let score = 0;
      if (rt === wantTrack) score += 0.6;
      else if (rt.includes(wantTrack) || wantTrack.includes(rt)) score += 0.35;
      else return null; // wrong song entirely

      /* Collaborative credits are why we are here: "Zhou Shen, HOYO-MiX"
       * should match a request for "Zhou Shen", so containment counts. */
      if (ra === wantArtist) score += 0.4;
      else if (ra.includes(wantArtist) || wantArtist.includes(ra)) score += 0.3;

      if (r.plainLyrics) score += 0.05;
      return { r, score };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);

  const best = scored[0];
  if (!best || best.score < 0.65) {
    return { plain: null, instrumental: false, source: "miss" };
  }

  return {
    plain: best.r.plainLyrics ?? null,
    instrumental: Boolean(best.r.instrumental),
    source: "search",
  };
}
