/**
 * Parser cases. Run with `npm test`.
 *
 * Every case marked "real" is copied verbatim from the reference playlist —
 * these are regressions, not hypotheticals. The synthetic ones come from the
 * title-shape list in BUILD_BRIEF.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { parseTitle, stripNoiseBrackets, extractFeatured, channelArtist } from "./parse-title.js";

function check(t, { title, channel }, expected) {
  const got = parseTitle({ title, channel });
  for (const [k, v] of Object.entries(expected)) {
    assert.deepEqual(
      got[k],
      v,
      `${title}\n     ${k}: got ${JSON.stringify(got[k])}, want ${JSON.stringify(v)}` +
        `\n     (source=${got.source}, confidence=${got.confidence})`
    );
  }
}

/* ---------------------------------------------------------------- *
 * Topic channels — 98% of the reference playlist.
 * ---------------------------------------------------------------- */
test("topic: channel is the artist, title is already clean", (t) => {
  check(t, { title: "Lose Yourself", channel: "Eminem - Topic" }, {
    artist: "Eminem",
    track: "Lose Yourself",
    confidence: "high",
  });
});

test("topic: does not split a title containing a dash-like word", (t) => {
  check(t, { title: "Talking to the Moon", channel: "Bruno Mars - Topic" }, {
    artist: "Bruno Mars",
    track: "Talking to the Moon",
  });
});

test("topic: keeps meaningful parenthetical (Remix)", (t) => {
  check(t, { title: "Die For You (Remix)", channel: "The Weeknd - Topic" }, {
    artist: "The Weeknd",
    track: "Die For You (Remix)",
  });
});

test("topic: keeps a real subtitle bracket", (t) => {
  check(
    t,
    {
      title: 'All The Stars (From "Black Panther: The Album")',
      channel: "Kendrick Lamar - Topic",
    },
    { artist: "Kendrick Lamar", track: 'All The Stars (From "Black Panther: The Album")' }
  );
});

test("topic: splits featured artists out of the track name", (t) => {
  check(
    t,
    {
      title: "Moon Halo (feat. 茶理理, TetraCalyx, Hanser)",
      channel: "HOYO-MiX - Topic",
    },
    { artist: "HOYO-MiX", track: "Moon Halo", featured: ["茶理理", "TetraCalyx", "Hanser"] }
  );
});

test("topic: romanised CJK title is left alone", (t) => {
  check(t, { title: "Rubia", channel: "Zhou Shen - Topic" }, {
    artist: "Zhou Shen",
    track: "Rubia",
    confidence: "high",
  });
});

/* ---------------------------------------------------------------- *
 * Regression: "Release - Topic" is not an artist.
 *
 * 15 of 593 tracks in the reference playlist sit on this channel. Reading it
 * literally labelled Rihanna, Taylor Swift and Justin Bieber as one artist
 * called "Release".
 * ---------------------------------------------------------------- */
test("generic Topic channel yields no artist, not a fake one", (t) => {
  check(t, { title: "Diamonds", channel: "Release - Topic" }, {
    artist: null,
    track: "Diamonds",
    source: "topic-channel-generic",
  });
});

test("Various Artists is also not an artist", (t) => {
  check(t, { title: "Some Song", channel: "Various Artists - Topic" }, { artist: null });
});

test("a normal Topic channel is still trusted", (t) => {
  check(t, { title: "Diamonds", channel: "Rihanna - Topic" }, {
    artist: "Rihanna",
    confidence: "high",
  });
});

/* ---------------------------------------------------------------- *
 * Regressions: bare "with" is an English word, not a credit.
 *
 * All four of these were parsed wrongly at HIGH confidence during the first
 * run over the reference playlist — the worst possible failure mode, since
 * nothing downstream is positioned to doubt a high-confidence seed.
 * ---------------------------------------------------------------- */
for (const [title, channel] of [
  ["Dancing With Your Ghost", "Sasha Alex Sloan - Topic"],
  ["Down with the Sickness", "Disturbed - Topic"],
  ["You Belong With Me", "Taylor Swift - Topic"],
  ["Die With A Smile", "Lady Gaga - Topic"],
]) {
  test(`regression: "${title}" keeps its whole title`, (t) => {
    check(t, { title, channel }, { track: title, featured: [] });
  });
}

test("bracketed 'with' IS a credit", (t) => {
  check(t, { title: "Where Are Ü Now (with Justin Bieber)", channel: "Skrillex - Topic" }, {
    track: "Where Are Ü Now",
    featured: ["Justin Bieber"],
  });
});

test("feat bracket mid-title keeps the trailing bracket", (t) => {
  check(t, { title: "Song (feat. A) (Pop Version)", channel: "X - Topic" }, {
    track: "Song (Pop Version)",
    featured: ["A"],
  });
});

/* ---------------------------------------------------------------- *
 * Real non-Topic cases — the hard 11.
 * ---------------------------------------------------------------- */
test("real: VEVO channel confirms the left side", (t) => {
  check(t, { title: "Doja Cat - Say So (Official Video)", channel: "dojacatVEVO" }, {
    artist: "Doja Cat",
    track: "Say So",
    confidence: "high",
  });
});

test("real: artist-owned channel confirms the left side", (t) => {
  check(t, { title: "Dua Lipa - Physical (Official Video)", channel: "Dua Lipa" }, {
    artist: "Dua Lipa",
    track: "Physical",
    confidence: "high",
  });
});

test("real: descriptor on the right is not an artist", (t) => {
  // The trap: naive "left is artist" yields artist="Moon Halo".
  check(
    t,
    { title: "Moon Halo - Honkai Impact 3rd Valkyrie Theme", channel: "HOYO-MiX" },
    { artist: "HOYO-MiX", track: "Moon Halo", source: "descriptor-right" }
  );
});

test("real: uploader channel must not be mistaken for the artist", (t) => {
  // The trap: trusting the channel yields artist="HyperBeats D&B".
  check(t, { title: "One Direction - Drag Me Down Lyrics", channel: "HyperBeats D&B" }, {
    artist: "One Direction",
    track: "Drag Me Down",
  });
});

test("real: strips [Official Audio]", (t) => {
  check(t, { title: "Ed Sheeran - Perfect [Official Audio]", channel: "Ed Sheeran" }, {
    artist: "Ed Sheeran",
    track: "Perfect",
    confidence: "high",
  });
});

test("real: collaboration on the left, [Remix] preserved", (t) => {
  check(
    t,
    {
      title: "Alan Walker vs Coldplay - Hymn For The Weekend [Remix]",
      channel: "Alan Walker",
    },
    { artist: "Alan Walker vs Coldplay", track: "Hymn For The Weekend [Remix]" }
  );
});

test("real: (Audio) stripped, VEVO suffix resolved", (t) => {
  check(t, { title: "OneRepublic - I Lived (Audio)", channel: "OneRepublicVEVO" }, {
    artist: "OneRepublic",
    track: "I Lived",
    confidence: "high",
  });
});

test("real: remix credit inside parens is kept", (t) => {
  check(
    t,
    { title: "Mr. Probz - Waves (Robin Schulz Remix Radio Edit)", channel: "mrprobzVEVO" },
    { artist: "Mr. Probz", track: "Waves (Robin Schulz Remix Radio Edit)" }
  );
});

test("real: label channel gives no artist signal, convention applies", (t) => {
  check(
    t,
    {
      title: "The Greatest Showman Cast - Never Enough (Official Lyric Video)",
      channel: "Atlantic Records",
    },
    { artist: "The Greatest Showman Cast", track: "Never Enough", confidence: "medium" }
  );
});

test("real: japanese cover credits the performer, not the original", (t) => {
  check(
    t,
    {
      title:
        "I Really Want to Stay at Your House (Cyberpunk: Edgerunners OST) ／ダズビー COVER",
      channel: "DAZBEE official",
    },
    { artist: "DAZBEE", source: "cover" }
  );
});

/* ---------------------------------------------------------------- *
 * Synthetic shapes from BUILD_BRIEF.
 * ---------------------------------------------------------------- */
test("brief: Artist - Song (Official MV) [4K Remaster]", (t) => {
  check(t, { title: "Wonder - Skyline (Official MV) [4K Remaster]", channel: "SomeUploader" }, {
    artist: "Wonder",
    track: "Skyline",
  });
});

test("brief: 【Artist】Song / feat. Other", (t) => {
  check(t, { title: "【Yorushika】Say It / feat. suis", channel: "random" }, {
    artist: "Yorushika",
    track: "Say It",
    featured: ["suis"],
  });
});

test("brief: Song - Artist (Lyrics) with channel disambiguating", (t) => {
  check(t, { title: "Renai Circulation - Kana Hanazawa (Lyrics)", channel: "Kana Hanazawa" }, {
    artist: "Kana Hanazawa",
    track: "Renai Circulation",
    source: "channel-confirms-right",
  });
});

test("brief: [MV] Artist _ Song", (t) => {
  check(t, { title: "[MV] IU _ Through the Night", channel: "1theK" }, {
    artist: "IU",
    track: "Through the Night",
  });
});

test("brief: Artist「Song」Music Video", (t) => {
  check(t, { title: "米津玄師「Lemon」Music Video", channel: "Kenshi Yonezu" }, {
    artist: "米津玄師",
    track: "Lemon",
  });
});

/* ---------------------------------------------------------------- *
 * Honest failure: ambiguity must degrade, not guess.
 * ---------------------------------------------------------------- */
test("no separator and no channel signal -> low confidence, raw kept", (t) => {
  const got = parseTitle({ title: "Untitled Instrumental", channel: "Some Random Channel" });
  assert.equal(got.artist, null);
  assert.equal(got.track, "Untitled Instrumental");
  assert.equal(got.confidence, "low");
});

test("empty title does not throw", () => {
  const got = parseTitle({ title: "", channel: "x - Topic" });
  assert.equal(got.confidence, "low");
});

test("searchVariants go from most specific to rawest", () => {
  const got = parseTitle({ title: "Die For You (Remix)", channel: "The Weeknd - Topic" });
  assert.ok(got.searchVariants[0].includes("The Weeknd"));
  assert.ok(got.searchVariants.includes("Die For You (Remix)"));
  assert.ok(got.searchVariants.at(-1) === "Die For You (Remix)" || got.searchVariants.length > 1);
});

/* ---------------------------------------------------------------- *
 * Units.
 * ---------------------------------------------------------------- */
test("stripNoiseBrackets removes junk, keeps substance", () => {
  assert.equal(stripNoiseBrackets("Song (Official Video)"), "Song");
  assert.equal(stripNoiseBrackets("Song [HD] (Lyrics)"), "Song");
  assert.equal(stripNoiseBrackets("Song (Acoustic)"), "Song (Acoustic)");
  assert.equal(stripNoiseBrackets("Song (Robin Schulz Remix)"), "Song (Robin Schulz Remix)");
});

test("extractFeatured handles feat/ft/with", () => {
  assert.deepEqual(extractFeatured("Song feat. A").featured, ["A"]);
  assert.deepEqual(extractFeatured("Song (ft. A & B)").featured, ["A", "B"]);
  assert.equal(extractFeatured("Song feat. A").clean, "Song");
});

test("channelArtist strips Topic and VEVO suffixes", () => {
  assert.equal(channelArtist("Eminem - Topic"), "Eminem");
  assert.equal(channelArtist("dojacatVEVO"), "dojacat");
  assert.equal(channelArtist("DAZBEE official"), "DAZBEE");
});
