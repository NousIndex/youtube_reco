-- Phase 2. Shared title -> canonical track cache.
--
-- Keyed by the raw YouTube title plus channel rather than by the parsed guess,
-- because the parse is the thing most likely to change. Re-tuning the parser
-- should invalidate nothing: the same raw input still maps to the same
-- canonical answer, and a cache keyed on parser output would have to be thrown
-- away on every rule change.
--
-- Shared across users on purpose. The same titles recur constantly across
-- playlists, and canonicalisation is the expensive part of ingest.
CREATE TABLE IF NOT EXISTS track_resolutions (
  raw_key      TEXT PRIMARY KEY,   -- lowercased title + US + channel
  raw_title    TEXT NOT NULL,
  raw_channel  TEXT,

  -- Parser output, stored so a parse regression is diagnosable after the fact.
  guess_artist TEXT,
  guess_track  TEXT,

  -- Canonical answer. NULL artist means canonicalisation genuinely failed;
  -- the row still exists so the miss is cached and not retried on every run.
  artist       TEXT,
  track        TEXT,
  mbid         TEXT,

  confidence   TEXT NOT NULL,      -- high | medium | low | unresolved
  matched_via  TEXT,               -- which search variant won
  resolved_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enrichment and ranking join on the canonical identity, not the raw title.
CREATE INDEX IF NOT EXISTS track_resolutions_mbid_idx
  ON track_resolutions (mbid) WHERE mbid IS NOT NULL;

CREATE INDEX IF NOT EXISTS track_resolutions_artist_track_idx
  ON track_resolutions (lower(artist), lower(track));
