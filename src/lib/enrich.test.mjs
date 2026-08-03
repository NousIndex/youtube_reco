import test from "node:test";
import assert from "node:assert/strict";
import { dedupeLines, buildDocument } from "./enrich.js";

test("collapses a repeated chorus, keeps first-occurrence order", () => {
  const lyric = [
    "verse one line",
    "we are the chorus",
    "verse two line",
    "We are the chorus!",   // same line, different case + punctuation
    "verse three line",
    "we are the chorus",
  ].join("\n");
  assert.deepEqual(dedupeLines(lyric).split("\n"), [
    "verse one line",
    "we are the chorus",
    "verse two line",
    "verse three line",
  ]);
});

test("keeps distinct lines that merely look similar", () => {
  const lyric = "I love you\nI loved you\nI will love you";
  assert.equal(dedupeLines(lyric).split("\n").length, 3);
});

test("works on CJK lines", () => {
  const lyric = "夜空に浮かぶ月\n君を思う\n夜空に浮かぶ月\n静かな部屋";
  assert.deepEqual(dedupeLines(lyric).split("\n"), ["夜空に浮かぶ月", "君を思う", "静かな部屋"]);
});

test("drops blank lines and survives empty input", () => {
  assert.equal(dedupeLines("a\n\n\nb"), "a\nb");
  assert.equal(dedupeLines(""), "");
  assert.equal(dedupeLines(null), "");
});

test("buildDocument leads with tags so a lyricless track is still placed", () => {
  const doc = buildDocument({ tags: ["dreamy", "shoegaze"], lyrics: null });
  assert.equal(doc, "dreamy, shoegaze");
});

test("buildDocument marks instrumentals instead of leaving them empty", () => {
  const doc = buildDocument({ tags: ["ambient"], instrumental: true, lyrics: null });
  assert.ok(doc.includes("instrumental"));
});

test("buildDocument dedupes the lyric body", () => {
  const doc = buildDocument({ tags: [], lyrics: "hook\nverse\nhook\nhook" });
  assert.equal(doc, "hook\nverse");
});

test("buildDocument strips [Chorus] style markers", () => {
  const doc = buildDocument({ tags: [], lyrics: "[Chorus]\nthe line\n[Verse 1]\nanother" });
  assert.ok(!doc.includes("["));
  assert.ok(doc.includes("the line") && doc.includes("another"));
});
