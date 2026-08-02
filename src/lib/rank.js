/**
 * Phase 5 — ranking. This is the actual product.
 *
 * Candidates are scored by cosine similarity against the centroid of the seed
 * embeddings. Plain in-memory maths on a few hundred vectors; a vector
 * database would be infrastructure in exchange for nothing.
 *
 * Three rules carry the product thesis, and all three are about *not* doing
 * the obvious thing:
 *
 *   1. Same-artist handling. BUILD_BRIEF calls artist-driven matching "the
 *      single most important design constraint" and mandates a penalty. The
 *      user overrode that on 2026-08-03: same artist is fine. The penalty is
 *      therefore 0 by DEFAULT, not removed — `sameArtistPenalty` still works
 *      and restoring the brief's behaviour is a one-argument change.
 *   2. A per-artist cap survives regardless, at 3. This is about page variety
 *      rather than artist loyalty: without any cap one prolific artist can
 *      take every slot, which is a worse page whatever your view on artists.
 *   3. The output language mix follows the seed language mix. An all-English
 *      playlist returns English only; a 70/30 playlist returns roughly 70/30.
 */
import { languageProfile } from "./language.js";

/** Vectors come back L2-normalised, but do not assume it. */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Mean vector, then normalised. */
export function centroid(vectors) {
  const usable = vectors.filter((v) => Array.isArray(v) && v.length);
  if (!usable.length) return null;

  const dim = usable[0].length;
  const sum = new Array(dim).fill(0);
  for (const v of usable) {
    for (let i = 0; i < dim; i++) sum[i] += v[i];
  }

  let norm = 0;
  for (let i = 0; i < dim; i++) {
    sum[i] /= usable.length;
    norm += sum[i] * sum[i];
  }
  norm = Math.sqrt(norm);
  if (norm === 0) return null;
  return sum.map((x) => x / norm);
}

function normaliseArtist(a) {
  return (a ?? "").trim().toLowerCase();
}

function tagNames(t) {
  return (t.tags ?? []).map((x) => (typeof x === "string" ? x : x.name));
}

/**
 * Why this track matched — the most valuable thing on the card.
 *
 * Shared tags first (concrete and legible), then the nearest seed, which is
 * the honest answer to "why is this here" when tags are thin or absent — as
 * they always are for CJK tracks.
 */
function explain(candidate, nearestSeed, sharedTags) {
  const out = sharedTags.slice(0, 3);
  if (nearestSeed) out.push(`like ${nearestSeed.track}`);
  return out;
}

/**
 * @param {Array} seeds       enriched + embedded seeds
 * @param {Array} candidates  enriched + embedded candidates
 * @param {object} opts
 */
export function rankCandidates(seeds, candidates, opts = {}) {
  const {
    limit = 40,
    maxPerArtist = 3,
    sameArtistPenalty = 0,
    matchLanguageMix = true,
    /* Blend of centroid similarity and nearest-seed similarity.
     *
     * 0 is BUILD_BRIEF's prescription: rank purely against the centroid. It
     * works, but on a large diverse playlist the centroid is a bland average
     * — 119 seeds average out to "generic pop" and everything pop-shaped sits
     * equidistant, so the top 25 span barely 0.015 of similarity and ordering
     * turns on hundredths.
     *
     * Weighting the nearest individual seed sharpens that: a track that is
     * very close to ONE song you have is a better recommendation than one
     * mildly close to the mean of everything you have. Default stays at the
     * brief's behaviour; callers opt in. */
    nearestWeight = 0,
  } = opts;

  const seedVectors = seeds.map((s) => s.vector).filter(Boolean);
  const c = centroid(seedVectors);
  if (!c) return { results: [], centroidOk: false, reason: "no usable seed embeddings" };

  const seedArtists = new Set(seeds.map((s) => normaliseArtist(s.artist)));
  const seedTagCounts = new Map();
  for (const s of seeds) {
    for (const t of tagNames(s)) {
      const k = t.toLowerCase();
      seedTagCounts.set(k, (seedTagCounts.get(k) ?? 0) + 1);
    }
  }

  const embeddedSeeds = seeds.filter((s) => s.vector);

  const scored = candidates
    .filter((cand) => cand.vector)
    .map((cand) => {
      const sim = cosine(c, cand.vector);

      /* Nearest individual seed, for the explanation. Also a sanity signal:
       * a candidate close to the centroid but far from every actual seed is
       * sitting in the average of the playlist rather than near anything in
       * it. */
      let nearest = null;
      let nearestSim = -1;
      for (const s of embeddedSeeds) {
        const d = cosine(s.vector, cand.vector);
        if (d > nearestSim) {
          nearestSim = d;
          nearest = s;
        }
      }

      const candTags = tagNames(cand).map((t) => t.toLowerCase());
      const shared = candTags.filter((t) => seedTagCounts.has(t));

      /* Same-artist adjustment. Default 0 per the user's instruction; when
       * set it is SUBTRACTED, never added, so a familiar artist never gets
       * credit merely for being familiar. */
      const isSameArtist = seedArtists.has(normaliseArtist(cand.artist));
      const blended =
        nearestWeight > 0
          ? sim * (1 - nearestWeight) + Math.max(0, nearestSim) * nearestWeight
          : sim;
      const score = blended - (isSameArtist ? sameArtistPenalty : 0);

      return {
        ...cand,
        score,
        similarity: sim,
        blendedSimilarity: blended,
        nearestSeed: nearest ? { artist: nearest.artist, track: nearest.track } : null,
        nearestSimilarity: nearestSim,
        sameArtist: isSameArtist,
        matchedOn: explain(cand, nearest, shared),
      };
    })
    .sort((a, b) => b.score - a.score);

  /* Language mix. Built from the seeds, applied as quotas so the output
   * proportions follow the input rather than whichever language happens to
   * dominate the candidate pool. */
  const { profile: seedProfile, coverage } = languageProfile(seeds);
  const useQuotas =
    matchLanguageMix && coverage >= 0.5 && Object.keys(seedProfile).length > 0;

  const quotas = {};
  if (useQuotas) {
    for (const [code, share] of Object.entries(seedProfile)) {
      quotas[code] = Math.max(1, Math.round(share * limit));
    }
  }

  const perArtist = new Map();
  const perLanguage = new Map();
  const results = [];

  for (const cand of scored) {
    if (results.length >= limit) break;

    const artistKey = normaliseArtist(cand.artist);
    if ((perArtist.get(artistKey) ?? 0) >= maxPerArtist) continue;

    if (useQuotas) {
      const lang = cand.language;
      /* Unknown language is not assumed to be the majority language — it is
       * held back and only used to fill leftover slots at the end. */
      if (!lang || quotas[lang] === undefined) continue;
      if ((perLanguage.get(lang) ?? 0) >= quotas[lang]) continue;
      perLanguage.set(lang, (perLanguage.get(lang) ?? 0) + 1);
    }

    perArtist.set(artistKey, (perArtist.get(artistKey) ?? 0) + 1);
    results.push(cand);
  }

  /* Backfill if quotas left the list short — better a slightly off mix than
   * a half-empty page. */
  if (results.length < limit) {
    const taken = new Set(results.map((r) => `${r.artist}||${r.track}`));
    for (const cand of scored) {
      if (results.length >= limit) break;
      const id = `${cand.artist}||${cand.track}`;
      if (taken.has(id)) continue;
      const artistKey = normaliseArtist(cand.artist);
      if ((perArtist.get(artistKey) ?? 0) >= maxPerArtist) continue;
      perArtist.set(artistKey, (perArtist.get(artistKey) ?? 0) + 1);
      results.push(cand);
      taken.add(id);
    }
  }

  return {
    results,
    centroidOk: true,
    seedProfile,
    quotas: useQuotas ? quotas : null,
    stats: {
      seedsEmbedded: embeddedSeeds.length,
      candidatesScored: scored.length,
      sameArtistPenalised: scored.filter((s) => s.sameArtist).length,
      returned: results.length,
    },
  };
}
