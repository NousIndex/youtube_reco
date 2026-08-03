/**
 * Phase 2 acceptance run: canonicalise a whole playlist and report.
 *
 *   node --env-file=.env.local scripts/resolve-playlist.mjs <items.json>
 */
import { readFileSync } from "node:fs";
import { canonicalizeAll } from "../src/lib/canonicalize.js";

const items = JSON.parse(readFileSync(process.argv[2], "utf8"));
const t0 = Date.now();

const { out } = await canonicalizeAll(items, {
  onProgress: (n, total) => {
    if (n % 50 === 0 || n === total) console.error(`  ${n}/${total}`);
  },
});

const by = {};
let mbid = 0;
let fromCache = 0;
for (const r of out) {
  by[r.confidence] = (by[r.confidence] ?? 0) + 1;
  if (r.mbid) mbid += 1;
  if (r.cached) fromCache += 1;
}

console.log(`\ntracks        ${out.length}`);
console.log(`took          ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(`from cache    ${fromCache}`);
console.log(`with mbid     ${mbid} (${Math.round((mbid / out.length) * 100)}%)`);
console.log(`confidence    ${JSON.stringify(by)}`);

const resolved = out.length - (by.unresolved ?? 0);
console.log(`resolved      ${resolved}/${out.length} (${Math.round((resolved / out.length) * 100)}%)`);

console.log("\n--- unresolved ---");
for (const r of out.filter((x) => x.confidence === "unresolved")) {
  console.log(`  ${JSON.stringify(r.raw)}  guess=${JSON.stringify(r.guess_artist)}/${JSON.stringify(r.guess_track)}`);
}
console.log("\n--- low confidence ---");
for (const r of out.filter((x) => x.confidence === "low")) {
  console.log(`  ${JSON.stringify(r.artist)} / ${JSON.stringify(r.track)}   <- ${JSON.stringify(r.raw)}`);
}
