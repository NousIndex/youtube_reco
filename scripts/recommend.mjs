/**
 * Full pipeline: playlist items -> ranked recommendations.
 *
 *   node --env-file=.env.local scripts/recommend.mjs <items.json> [limit]
 */
import { readFileSync } from "node:fs";
import { canonicalizeAll } from "../src/lib/canonicalize.js";
import { generateCandidates, selectSeeds, getTags } from "../src/lib/candidates.js";
import { enrichAll, buildDocument } from "../src/lib/enrich.js";
import { embedAll } from "../src/lib/embeddings.js";
import { rankCandidates } from "../src/lib/rank.js";
import { languageProfile } from "../src/lib/language.js";

const items = JSON.parse(readFileSync(process.argv[2], "utf8"));
const limit = Number(process.argv[3] ?? 25);
const t0 = Date.now();
const step = (m) => console.error(`  [${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`);

step(`canonicalising ${items.length} items`);
const { out: resolved } = await canonicalizeAll(items);

step("generating candidates");
const { candidates, tagProfile } = await generateCandidates(resolved);
const seeds = selectSeeds(resolved, { max: 120 });

step(`tagging ${seeds.length} seeds + ${candidates.length} candidates`);
const withTags = async (list) => {
  const out = [];
  for (const t of list) {
    let tags = [];
    try { tags = await getTags(t); } catch {}
    out.push({ ...t, tags });
  }
  return out;
};
const seedsT = await withTags(seeds);
const candsT = await withTags(candidates);

step("fetching lyrics");
const { out: seedsE } = await enrichAll(seedsT);
const { out: candsE } = await enrichAll(candsT);

step("embedding");
const doc = (t) => ({ ...t, document: buildDocument(t) });
const { out: seedsD } = await embedAll(seedsE.map(doc), { onProgress: (n, tt) => n % 100 === 0 && step(`  seeds ${n}/${tt}`) });
const { out: candsD } = await embedAll(candsE.map(doc), { onProgress: (n, tt) => n % 200 === 0 && step(`  cands ${n}/${tt}`) });

step("ranking");
const { results, seedProfile, quotas, stats } = rankCandidates(seedsD, candsD, { limit });

console.log(`\ntook ${((Date.now() - t0) / 1000).toFixed(0)}s`);
console.log(`seed language profile  ${JSON.stringify(seedProfile)}`);
console.log(`quotas                 ${JSON.stringify(quotas)}`);
console.log(`stats                  ${JSON.stringify(stats)}`);
console.log(`top playlist tags      ${tagProfile.slice(0, 8).map((t) => t.name).join(", ")}`);

console.log(`\n=== TOP ${results.length} RECOMMENDATIONS ===`);
results.forEach((r, i) => {
  console.log(`${String(i + 1).padStart(3)}. ${r.artist} — ${r.track}`);
  console.log(`     sim ${r.similarity.toFixed(3)}  lang ${r.language ?? "?"}  ${r.sameArtist ? "[SAME-ARTIST penalised] " : ""}${r.lyrics ? "" : "[no lyrics] "}`);
  console.log(`     why: ${r.matchedOn.join(" · ")}`);
});
