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
import { parsePlaylistId } from "../src/lib/playlist-url.js";

export { parsePlaylistId } from "../src/lib/playlist-url.js";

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
