# Build brief: YouTube playlist → song recommender

Hand this to Claude Code as the working spec. Read it fully before writing code.

---

## What this is

A public web app. User pastes a YouTube playlist URL. The app reads the playlist,
works out the *vibe* of the songs in it, and recommends songs the user hasn't
heard that match that vibe. Results play in an inline miniplayer where possible,
and fall back to YouTube links where not.

**The single most important design constraint:** recommendations must be
**track-level and vibe-driven, not artist-driven.** The user is explicitly not an
artist-loyal listener — an artist they like will have songs they don't. Any
approach that recommends "more from artists similar to the artists in your
playlist" is the wrong product. Matching is on lyrics, mood, and sonic texture.

---

## Stack

- **Next.js** (App Router), deployed on **Vercel Hobby**
- **Postgres** on Neon — check whether `@vercel/postgres` or
  `@neondatabase/serverless` is the current recommendation before committing;
  Vercel moved Postgres onto Neon and the driver guidance shifted
- **No vector database.** Candidate pools are a few hundred rows; plain cosine
  similarity in memory is correct and simpler
- Existing files to integrate, not rewrite: `MiniPlayer.jsx` (client) and
  `youtube-server.js` (server helpers)

---

## Hard constraints — do not design around these being false

These are verified as of August 2026 and each one has killed an obvious approach.

**Spotify is unusable.** `audio-features`, `audio-analysis`, `recommendations`,
`related-artists`, and `featured-playlists` were deprecated November 27, 2024.
New apps get 403. There is no waitlist and no replacement. Registering a
developer app now also requires Spotify Premium. Do not write Spotify code.

**`search.list` costs 100 quota units.** The daily budget is 10,000, so that's
~100 searches per day for the entire site across all users. `playlistItems.list`
and `videos.list` cost 1 each. The shared resolution cache is not an optimization
— it is what makes the app viable. Build it before you need it.

**Quota resets at midnight US/Pacific**, and no API endpoint reports remaining
quota. It must be self-metered. Already implemented in `youtube-server.js`.

**Last.fm `tag.getSimilar` is broken** — it returns empty arrays for every tag.
`track.getSimilar`, `artist.getSimilar`, `track.getTopTags`, and
`tag.getTopTracks` all work. Do not build on `tag.getSimilar`.

**Embedded players must be ≥200×200px** with controls fully visible, no overlays
on the player, one auto-playing player per page max, and click-to-play thumbnails
≥120×70. Don't set a `Referrer-Policy` that strips the Referer header —
`strict-origin-when-cross-origin` is correct and is the browser default. This is
already handled in `MiniPlayer.jsx`; don't "improve" the sizing.

**Vercel Hobby is non-commercial only.** No ads, no affiliate links, no
donations — the fair-use rule covers all three. Function ceiling is 300s.

**LRCLIB** needs no key and has no rate limiting, but send a real `User-Agent`
identifying the app. **MusicBrainz** requires ≤1 req/sec and a real User-Agent.

---

## Architecture

A playlist run is hundreds of sequential external calls. It must be a **job**,
not a request. Kick off → write progress rows to Postgres → stream status to the
client → render results as they land. Do not try to do this in one handler.

```
ingest → normalize → candidate generation → enrichment → ranking → resolution
```

---

## Phases

Build in this order. Each phase should be independently runnable and testable
against a real playlist before moving on.

### Phase 1 — Scaffold

Next.js project, Postgres connection, env config, the two tables from the schema
comment at the bottom of `youtube-server.js` as a real migration. Wire
`MiniPlayer.jsx` into a route with stubbed data so the player is verifiably
working before anything depends on it.

Env vars: `YOUTUBE_API_KEY`, `LASTFM_API_KEY`, embedding provider key,
`DATABASE_URL`.

### Phase 2 — Ingest and normalize

**This is the phase most likely to quietly ruin the product. Give it real care.**

`fetchPlaylistItems()` already exists. The problem is what comes back:
YouTube titles are unstructured garbage.

```
Artist - Song (Official MV) [4K Remaster]
【Artist】Song / feat. Other
Song - Artist (Lyrics)
[MV] Artist _ Song
Artist「Song」Music Video
```

Write a parser that:
1. Strips bracketed noise — `()`, `[]`, `【】`, `「」` containing known junk tokens
   (official, mv, m/v, audio, lyrics, lyric video, hd, 4k, remaster, full
   version, visualizer, topic, etc.). Keep brackets whose content looks like a
   real subtitle.
2. Splits on separators — ` - `, ` – `, ` — `, ` / `, `_`, `:` — and decides
   which side is the artist. Channel name is a strong hint; a channel ending in
   " - Topic" is an auto-generated artist channel and its name IS the artist.
3. Handles `feat.` / `ft.` / `with` by splitting off the featured artist.
4. Falls back gracefully: if parsing is ambiguous, keep the raw title and mark
   the seed low-confidence rather than guessing wrong.

Then **canonicalize**: resolve each guess against Last.fm `track.search` (or
MusicBrainz) to get a real artist/track pair plus an MBID. Cache every resolution
keyed by the raw title string — the same titles recur constantly.

**Acceptance:** run against a real playlist of ~50 songs and manually inspect the
parsed output. Aim for >90% correct artist/track pairs. Write the failures down
as test cases. Do not proceed until this is genuinely good.

### Phase 3 — Candidate generation

Broad, cheap, dumb. Target 300–800 candidates.

For each seed track:
- `track.getSimilar` (co-listening based)
- `track.getTopTags` (crowd mood/texture tags — "melancholic", "dreamy",
  "city pop", "shoegaze")

Then take the dominant tags across the *whole playlist* and run
`tag.getTopTracks` on the top ~15. This tag→track path is what surfaces songs
that share a vibe without sharing an artist graph, so weight it properly rather
than treating it as a supplement.

Deduplicate. Drop anything already in the source playlist.

### Phase 4 — Enrichment

For every seed and every candidate, fetch lyrics from LRCLIB. Cache by MBID
forever. Expect misses — handle a null lyric body by falling back to tags alone
rather than dropping the candidate.

### Phase 5 — Ranking (the actual product)

1. Build a document per track: lyrics + tags, concatenated.
2. Embed it. Cheapest viable: voyage-4-lite / OpenAI `text-embedding-3-small` /
   Jina v3, all ~$0.02 per million tokens. Voyage's 200M-token free tier covers
   roughly half a million tracks. **If the user's playlists lean CJK, use a model
   trained for multilingual retrieval** (Cohere embed-v4 or BGE-M3) so Japanese
   and Chinese lyrics land in the same vector space as English rather than
   clustering by language.
3. Average the seed embeddings into a centroid.
4. Cosine-rank candidates against the centroid.
5. **Penalize same-artist matches.** Do not boost them. Cap at ~2 tracks per
   artist in the final list.
6. Cache embeddings by MBID forever — this is what makes the second run instant.

Surface *why* each track matched (shared tags, nearest seed). `MiniPlayer.jsx`
already renders this via `track.matchedOn` and it's the most valuable thing on
the card.

### Phase 6 — Resolution and display

Resolve winners to video IDs. Check the shared cache first. Only spend
`search.list` on cache misses, and stop when the quota meter says stop — degrade
to `youtube.com/results?search_query=` links rather than failing.

Run `checkEmbeddable()` on the resolved batch (50 IDs per unit) before rendering.
Wire `onEmbedBlocked` to `markUnembeddable()` so runtime 101/150 errors teach the
cache.

---

## Stretch, after the above works

Have Claude read the playlist's tag profile and lyric themes and write a short
prose description of what the user's taste actually *is*. The user has said they
don't know how to describe the music they like — this may be the more interesting
output than the recommendations themselves.

---

## Notes on working style

- Verify current API behaviour with a real call before building on it. Several
  things in this space broke recently and tutorials are stale.
- Isolate every third-party call behind a thin client module. This ecosystem
  deprecates aggressively; a killed endpoint should be a contained edit.
- `YT.Player` replaces its host div with an iframe, which can upset React on
  unmount. If `removeChild` errors appear, wrap the host div in a stable parent
  React never touches.
