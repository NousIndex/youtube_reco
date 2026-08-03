/**
 * Phase 4 dry run: enrich seeds + a slice of candidates, report coverage.
 *   node --env-file=.env.local scripts/enrich-report.mjs <items.json> [nCandidates]
 */
import { readFileSync } from "node:fs";
import { canonicalizeAll } from "../src/lib/canonicalize.js";
import { generateCandidates, selectSeeds } from "../src/lib/candidates.js";
import { enrichAll, buildDocument } from "../src/lib/enrich.js";
import { languageProfile } from "../src/lib/language.js";

const items = JSON.parse(readFileSync(process.argv[2], "utf8"));
const nCand = Number(process.argv[3] ?? 150);

const { out: resolved } = await canonicalizeAll(items);
const { candidates } = await generateCandidates(resolved);
const seeds = selectSeeds(resolved, { max: 120 });

const report = async (label, list) => {
  const t0 = Date.now();
  const { out: enriched } = await enrichAll(list, {
    onProgress: (n, total) => { if (n % 50 === 0 || n === total) console.error(`  ${label} ${n}/${total}`); },
  });
  const withLyrics = enriched.filter((e) => e.lyrics);
  const instrumental = enriched.filter((e) => e.instrumental);
  const bySource = {};
  const byLang = {};
  for (const e of enriched) {
    bySource[e.lyricSource] = (bySource[e.lyricSource] ?? 0) + 1;
    byLang[e.language ?? "unknown"] = (byLang[e.language ?? "unknown"] ?? 0) + 1;
  }
  const docs = enriched.map((e) => buildDocument(e).length);
  const empty = docs.filter((d) => d === 0).length;

  console.log(`\n=== ${label} (${enriched.length}) — ${((Date.now() - t0) / 1000).toFixed(1)}s ===`);
  console.log(`  lyrics found  ${withLyrics.length} (${Math.round((withLyrics.length / enriched.length) * 100)}%)`);
  console.log(`  instrumental  ${instrumental.length}`);
  console.log(`  source        ${JSON.stringify(bySource)}`);
  console.log(`  language      ${JSON.stringify(byLang)}`);
  console.log(`  profile       ${JSON.stringify(languageProfile(enriched).profile)}`);
  console.log(`  empty docs    ${empty}  (these would be unrankable)`);
  console.log(`  doc chars     median ${docs.sort((a,b)=>a-b)[Math.floor(docs.length/2)]}`);
  return enriched;
};

await report("seeds", seeds);
await report("candidates", candidates.slice(0, nCand));
