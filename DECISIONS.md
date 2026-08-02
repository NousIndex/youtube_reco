# Decisions

Choices made while building, with the reasoning that produced them. Recorded
because the reasoning is the part that rots first — a future change that looks
harmless usually isn't, and this is where to check before making it.

BUILD_BRIEF.md is the spec and stays as written. This file is the log of what
happened when the spec met reality.

---

## Postgres driver: `@neondatabase/serverless`, not `@vercel/postgres`

**Verified 2026-08-02.** Vercel sunset its native Postgres product in June 2025;
`@vercel/postgres` is unmaintained. Neon was the engine underneath it all along
and is the supported path now.

The trap: `neon()` resolves its tagged template to a **bare array of rows** by
default. The original helpers all destructure `const { rows } = await sql\`...\``,
which would silently yield `undefined` rather than throwing. `fullResults: true`
restores the `{ rows, fields, rowCount, command }` shape `@vercel/postgres`
returned, so the swap touched exactly one import line and zero queries.

`scripts/smoke-db.mjs` asserts that shape. If someone ever removes
`fullResults`, that test fails loudly instead of the app failing quietly.

The client connects lazily rather than at import. A top-level throw would make
`next build` require a live database, and would fire before any caller's
try/catch could degrade gracefully.

## `= ANY(${array})` needs no cast

Checked because some drivers require an explicit `::text[]` there and
`checkEmbeddable()` depends on it. Neon binds JS arrays correctly as-is.
Covered by the smoke test.

## `MiniPlayer.jsx` is unmodified

Two things could have forced an edit and didn't:

- **`AlertTriangle`.** lucide-react is on 1.x, which renamed it to
  `TriangleAlert`. The alias still ships in 1.28.0 — verified by importing it.
- **`"use client"`.** `DemoBoard.jsx` carries the directive instead. Importing a
  module from a client component pulls it into the client bundle, so the file
  stays byte-identical to what was delivered.

## No `Referrer-Policy` header

Deliberate absence, documented in `next.config.mjs`. The IFrame Player API
validates embeds against the Referer header; the browser default
(`strict-origin-when-cross-origin`) is what it needs. Tightening it makes every
embed fail with an error that looks like a player bug.

## Language policy: mix in, mix out

**Decided by the user, 2026-08-02.** Recommendation language tracks the seed
playlist: an all-English playlist returns English only; a mixed playlist returns
a mix roughly proportional to its seeds.

Consequence for ranking: cross-lingual embedding alignment is *not* the goal.
What matters is within-language quality — a Japanese playlist must rank Japanese
candidates sensibly against each other. That still argues for a multilingual
embedding model, but for a different reason than BUILD_BRIEF assumed.

## Language is detected from lyrics, never from titles

Only 3 of 500 titles in the reference playlist contain CJK characters, because
`- Topic` channels routinely romanize. Real examples that would be misread as
English by any title-based check:

```
Rubia                    [Zhou Shen - Topic]    Japanese-language track
Nightglow (崩坏3印象曲)   [Tanya Chua - Topic]
Proi Proi                [HOYO-MiX - Topic]
```

Title-based detection would leak Mandarin and Japanese tracks through an
English-only filter. Detection therefore runs on the LRCLIB lyric body
(Phase 4). Tracks with no lyrics need an explicit fallback rather than a
default-to-English guess.

## Full playlist for exclusion, subsample for seeds

`fetchPlaylistItems` defaults to `max = 500` and the reference playlist hit that
cap exactly, so it is truncating.

This is a correctness issue, not a completeness one: the "drop anything already
in the playlist" step needs the **whole** list or the app recommends songs the
user already has. Fetching everything costs ~1 unit per 50 items — negligible
against a 10,000/day budget.

Seeds are a different question. A centroid does not need 1,000 vectors, and
every seed costs a lyric fetch and an embedding. Fetch all for exclusion,
subsample for seeds.

## Reference playlist is a weak parser test

`PLQiaJ70PWHaVUctPs0_1CGuK_6gCwMiUs` is 98% `- Topic` channels, where the
channel name is the artist and the title is already clean. Only 11 of 500 items
exercise the messy path BUILD_BRIEF was written against.

The brief's ">90% correct pairs" gate is therefore nearly free here and proves
little on its own. A second, music-video-heavy playlist is needed before the
parser can honestly be called validated.
