/** Ranking maths and the three product rules. No network. */
import test from "node:test";
import assert from "node:assert/strict";
import { cosine, centroid, rankCandidates } from "./rank.js";

const v = (...xs) => xs;

test("cosine: identical vectors are 1", () => {
  assert.ok(Math.abs(cosine(v(1, 0, 0), v(1, 0, 0)) - 1) < 1e-9);
});
test("cosine: orthogonal vectors are 0", () => {
  assert.equal(cosine(v(1, 0), v(0, 1)), 0);
});
test("cosine: scale-invariant", () => {
  assert.ok(Math.abs(cosine(v(1, 2), v(2, 4)) - 1) < 1e-9);
});
test("cosine: mismatched or empty is 0, not NaN", () => {
  assert.equal(cosine(v(1, 2), v(1)), 0);
  assert.equal(cosine(null, v(1)), 0);
  assert.equal(cosine(v(0, 0), v(1, 1)), 0);
});

test("centroid averages then normalises", () => {
  const c = centroid([v(1, 0), v(0, 1)]);
  assert.ok(Math.abs(c[0] - c[1]) < 1e-9);
  assert.ok(Math.abs(Math.hypot(...c) - 1) < 1e-9);
});
test("centroid ignores missing vectors", () => {
  assert.deepEqual(centroid([null, v(1, 0), undefined]), [1, 0]);
});
test("centroid of nothing is null, not a crash", () => {
  assert.equal(centroid([]), null);
  assert.equal(centroid([null]), null);
});

const seed = (artist, track, vector, language = "en", tags = []) => ({
  artist, track, vector, language, tags,
});

test("same artist is never BOOSTED, whatever the penalty setting", () => {
  // Superseded as a default by the user's 2026-08-03 override (same artist is
  // fine), but the invariant survives: familiarity must never earn credit.
  const seeds = [seed("A", "s1", v(1, 0)), seed("B", "s2", v(1, 0))];
  const cands = [
    seed("A", "by same artist", v(1, 0)),   // identical vector
    seed("Z", "by new artist", v(1, 0)),    // identical vector
  ];
  for (const sameArtistPenalty of [0, 0.15]) {
    const { results } = rankCandidates(seeds, cands, { limit: 2, sameArtistPenalty });
    const same = results.find((r) => r.artist === "A");
    const fresh = results.find((r) => r.artist === "Z");
    assert.ok(same.score <= fresh.score,
      `same-artist must never outscore an identical new artist (penalty=${sameArtistPenalty})`);
  }
});

test("caps tracks per artist", () => {
  const seeds = [seed("S", "s", v(1, 0))];
  const cands = ["a", "b", "c", "d"].map((n) => seed("Prolific", n, v(1, 0)));
  const { results } = rankCandidates(seeds, cands, { limit: 10, maxPerArtist: 2 });
  assert.equal(results.length, 2);
});

test("all-English seeds return English only", () => {
  const seeds = [seed("S1", "a", v(1, 0), "en"), seed("S2", "b", v(1, 0), "en")];
  const cands = [
    seed("X", "eng", v(1, 0), "en"),
    seed("Y", "jpn", v(1, 0), "ja"),
    seed("Z", "zho", v(1, 0), "zh"),
  ];
  const { results } = rankCandidates(seeds, cands, { limit: 1 });
  assert.equal(results.length, 1);
  assert.equal(results[0].language, "en");
});

test("mixed seeds produce a mixed list", () => {
  const seeds = [
    ...Array.from({ length: 5 }, (_, i) => seed("E" + i, "e" + i, v(1, 0), "en")),
    ...Array.from({ length: 5 }, (_, i) => seed("J" + i, "j" + i, v(1, 0), "ja")),
  ];
  const cands = [
    ...Array.from({ length: 10 }, (_, i) => seed("CE" + i, "ce" + i, v(1, 0), "en")),
    ...Array.from({ length: 10 }, (_, i) => seed("CJ" + i, "cj" + i, v(1, 0), "ja")),
  ];
  const { results } = rankCandidates(seeds, cands, { limit: 10 });
  const langs = results.map((r) => r.language);
  assert.ok(langs.includes("ja"), "a half-Japanese playlist must return Japanese tracks");
  assert.ok(langs.includes("en"));
});

test("candidates without vectors are dropped, not ranked as zero", () => {
  const seeds = [seed("S", "s", v(1, 0))];
  const cands = [seed("A", "no vector", null), seed("B", "ok", v(1, 0))];
  const { results } = rankCandidates(seeds, cands, { limit: 5 });
  assert.equal(results.length, 1);
  assert.equal(results[0].track, "ok");
});

test("no usable seed embeddings degrades instead of throwing", () => {
  const r = rankCandidates([seed("S", "s", null)], [seed("A", "a", v(1, 0))]);
  assert.equal(r.centroidOk, false);
  assert.deepEqual(r.results, []);
});

test("matchedOn surfaces shared tags and the nearest seed", () => {
  const seeds = [seed("S", "Blue Song", v(1, 0), "en", ["dreamy", "shoegaze"])];
  const cands = [seed("C", "c", v(1, 0), "en", ["dreamy", "unrelated"])];
  const { results } = rankCandidates(seeds, cands, { limit: 1 });
  assert.ok(results[0].matchedOn.includes("dreamy"));
  assert.ok(results[0].matchedOn.some((m) => m.includes("Blue Song")));
});

/* ---------------------------------------------------------------- *
 * Token budgeting. CJK is ~1 token/char, Latin ~0.25 — a character
 * limit that fits an English lyric sends a Japanese one far over the
 * model's 2,048-token input limit.
 * ---------------------------------------------------------------- */
import { estimateTokens, budgetedTruncate } from "./embeddings.js";

test("CJK is estimated far heavier PER CHARACTER than Latin", () => {
  const cjk = "夜空に浮かぶ月の光が".repeat(10);
  const latin = "the quiet light of the moon above".repeat(10);
  const cjkRate = estimateTokens(cjk) / cjk.length;
  const latinRate = estimateTokens(latin) / latin.length;
  assert.ok(cjkRate > latinRate * 3,
    `per-char: cjk=${cjkRate.toFixed(2)} latin=${latinRate.toFixed(2)}`);
});

test("equal-length strings: CJK costs far more tokens than Latin", () => {
  const n = 400;
  const cjk = "夜空に浮かぶ月".repeat(100).slice(0, n);
  const latin = "the quiet light of the moon ".repeat(100).slice(0, n);
  assert.ok(estimateTokens(cjk) > estimateTokens(latin) * 3,
    `cjk=${estimateTokens(cjk)} latin=${estimateTokens(latin)} at ${n} chars each`);
});

test("budgetedTruncate respects the budget for both scripts", () => {
  for (const text of ["夜空に浮かぶ月の光が静かに".repeat(300), "the quiet light of the moon ".repeat(300)]) {
    const out = budgetedTruncate(text, 200);
    assert.ok(estimateTokens(out) <= 200, `got ${estimateTokens(out)} tokens`);
    assert.ok(out.length > 0);
  }
});

test("budgetedTruncate leaves short text alone", () => {
  assert.equal(budgetedTruncate("short", 100), "short");
  assert.equal(budgetedTruncate("", 100), "");
});

test("nearestWeight sharpens toward a single close seed", () => {
  // Two seeds pointing in different directions; the centroid sits between.
  const seeds = [seed("S1", "a", v(1, 0), "en"), seed("S2", "b", v(0, 1), "en")];
  // A: sits exactly on the centroid, close to neither seed.
  // B: sits exactly on seed S1.
  const cands = [seed("A", "average-ish", v(1, 1), "en"), seed("B", "twin of S1", v(1, 0), "en")];

  const pure = rankCandidates(seeds, cands, { limit: 2, nearestWeight: 0 });
  assert.equal(pure.results[0].track, "average-ish", "centroid-only prefers the average point");

  const blended = rankCandidates(seeds, cands, { limit: 2, nearestWeight: 0.7 });
  assert.equal(blended.results[0].track, "twin of S1", "blending prefers the track close to a real seed");
});

test("nearestWeight defaults to the brief's centroid-only behaviour", () => {
  const seeds = [seed("S1", "a", v(1, 0), "en"), seed("S2", "b", v(0, 1), "en")];
  const cands = [seed("A", "average-ish", v(1, 1), "en"), seed("B", "twin", v(1, 0), "en")];
  const dflt = rankCandidates(seeds, cands, { limit: 2 });
  const explicit = rankCandidates(seeds, cands, { limit: 2, nearestWeight: 0 });
  assert.deepEqual(dflt.results.map((r) => r.track), explicit.results.map((r) => r.track));
});

/* ---------------------------------------------------------------- *
 * Same-artist policy. The user overrode BUILD_BRIEF on 2026-08-03:
 * same artist is acceptable. Default penalty is 0, but the dial must
 * keep working so the brief's behaviour is one argument away.
 * ---------------------------------------------------------------- */
test("by default a same-artist track is NOT penalised", () => {
  const seeds = [seed("A", "s1", v(1, 0)), seed("B", "s2", v(1, 0))];
  const cands = [seed("A", "same artist", v(1, 0)), seed("Z", "new artist", v(1, 0))];
  const { results } = rankCandidates(seeds, cands, { limit: 2 });
  assert.equal(results[0].score, results[1].score, "identical vectors must now score identically");
});

test("sameArtistPenalty still restores the brief's behaviour", () => {
  const seeds = [seed("A", "s1", v(1, 0)), seed("B", "s2", v(1, 0))];
  const cands = [seed("A", "same artist", v(1, 0)), seed("Z", "new artist", v(1, 0))];
  const { results } = rankCandidates(seeds, cands, { limit: 2, sameArtistPenalty: 0.15 });
  assert.equal(results[0].artist, "Z");
});

test("a per-artist cap still applies, for page variety", () => {
  const seeds = [seed("S", "s", v(1, 0))];
  const cands = ["a", "b", "c", "d", "e"].map((n) => seed("Prolific", n, v(1, 0)));
  const { results } = rankCandidates(seeds, cands, { limit: 10 });
  assert.equal(results.length, 3);
});
