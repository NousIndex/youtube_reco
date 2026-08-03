/**
 * Phase 3 dry run: resolve a playlist (from cache) and generate candidates.
 *
 *   node --env-file=.env.local scripts/candidates-report.mjs <items.json>
 */
import { readFileSync } from "node:fs";
import { canonicalizeAll } from "../src/lib/canonicalize.js";
import { generateCandidates } from "../src/lib/candidates.js";

const items = JSON.parse(readFileSync(process.argv[2], "utf8"));
const { out: resolved } = await canonicalizeAll(items);

const t0 = Date.now();
const { candidates, tagProfile, stats } = await generateCandidates(resolved, {
  onProgress: (phase, n, total) => {
    if (n % 25 === 0 || n === total) console.error(`  ${phase} ${n}/${total}`);
  },
});

console.log(`\ntook ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(JSON.stringify(stats, null, 2));

console.log("\n=== tag profile ===");
for (const t of tagProfile) {
  console.log(`  ${t.score.toFixed(2).padStart(7)}  ${t.name}  (${t.seeds} seeds)`);
}

console.log("\n=== top 25 candidates ===");
for (const c of candidates.slice(0, 25)) {
  const vias = [...new Set(c.provenance.map((p) => p.via))].join("+");
  console.log(`  ${c.score.toFixed(2).padStart(6)}  [${vias}]  ${c.artist} — ${c.track}`);
}

console.log("\n=== 10 tag-only candidates (the anti-artist-graph path) ===");
for (const c of candidates.filter((x) => x.provenance.every((p) => p.via === "tag")).slice(0, 10)) {
  console.log(`  ${c.score.toFixed(2).padStart(6)}  ${c.artist} — ${c.track}   via ${c.provenance.map((p) => p.tag).slice(0, 3).join(", ")}`);
}

const byArtist = new Map();
for (const c of candidates) byArtist.set(c.artist, (byArtist.get(c.artist) ?? 0) + 1);
console.log("\n=== most-repeated artists in the pool ===");
[...byArtist.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
  .forEach(([a, n]) => console.log(`  ${String(n).padStart(3)}  ${a}`));
