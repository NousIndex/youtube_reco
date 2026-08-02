/**
 * Dump a playlist's raw titles and channels.
 *
 * This is the Phase 2 working tool: the parser has to survive whatever comes
 * out of here, so look at real output before writing rules against it.
 *
 * Costs 1 quota unit per 50 items, metered through the real call path.
 *
 *   node --env-file=.env.local scripts/peek-playlist.mjs <playlist-url-or-id> [--json]
 */
import { fetchPlaylistItems, getQuotaUsed } from "../src/lib/youtube-server.js";

/** Accepts a full URL or a bare playlist id. */
export function parsePlaylistId(input) {
  if (!input) return null;
  if (/^PL[A-Za-z0-9_-]{10,}$/.test(input) || /^[A-Za-z0-9_-]{13,}$/.test(input)) {
    if (!input.includes("/") && !input.includes("?")) return input;
  }
  try {
    const url = new URL(input);
    return url.searchParams.get("list");
  } catch {
    return null;
  }
}

const input = process.argv[2];
const asJson = process.argv.includes("--json");
const maxArg = process.argv.find((a) => a.startsWith("--max="));
const max = maxArg ? Number(maxArg.slice(6)) : 5000;
const playlistId = parsePlaylistId(input);

if (!playlistId) {
  console.error("Usage: node --env-file=.env.local scripts/peek-playlist.mjs <playlist-url-or-id>");
  process.exit(1);
}

const before = await getQuotaUsed();
const items = await fetchPlaylistItems(playlistId, max);
const after = await getQuotaUsed();

if (asJson) {
  console.log(JSON.stringify(items, null, 1));
} else {
  items.forEach((it, i) => {
    console.log(`${String(i + 1).padStart(3)}  ${it.title}`);
    console.log(`     ch: ${it.channel ?? "(none)"}`);
  });
}

console.error(
  `\n${items.length} items | quota ${before} -> ${after} (+${after - before} units)`
);
