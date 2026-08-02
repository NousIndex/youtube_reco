-- Phase 4. Lyrics cache.
--
-- BUILD_BRIEF says "cache by MBID forever". Keyed on artist+track instead,
-- because 10% of resolved tracks have no MBID and those are exactly the
-- obscure ones worth caching hardest. The MBID is stored alongside so a future
-- MusicBrainz-driven lookup can still use it.
--
-- Permanent by design: lyrics do not change.
CREATE TABLE IF NOT EXISTS lyrics (
  track_key    TEXT PRIMARY KEY,   -- lower(artist) + US + lower(track)
  artist       TEXT NOT NULL,
  track        TEXT NOT NULL,
  mbid         TEXT,

  -- NULL plain means "looked and found nothing" — a real, cacheable answer.
  -- The row existing is what stops a miss being retried on every run, so
  -- misses are inserted deliberately rather than skipped.
  plain        TEXT,
  instrumental BOOLEAN NOT NULL DEFAULT FALSE,

  -- Detected from the lyric body, never from the title: "- Topic" channels
  -- routinely romanise, so titles misreport language. NULL when there is no
  -- text to judge.
  language     TEXT,

  source       TEXT NOT NULL,      -- get | search | miss
  fetched_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS lyrics_language_idx ON lyrics (language);
