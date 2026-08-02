-- Phase 6. Shared track -> YouTube video id cache.
--
-- This table is the reason the app is viable at all. search.list costs 100
-- quota units against a 10,000/day budget for the ENTIRE SITE across all
-- users, so roughly 100 searches per day exist in total. Every cache hit is a
-- search that never has to happen, and because the cache is shared, the first
-- user to look up a track spares everyone else.
CREATE TABLE IF NOT EXISTS video_resolutions (
  track_key   TEXT PRIMARY KEY,   -- lower(artist) + US + lower(track)
  artist      TEXT NOT NULL,
  track       TEXT NOT NULL,

  -- NULL video_id with source='miss' means "searched, found nothing" — a real
  -- answer worth caching so the 100 units are never spent again.
  --
  -- Critically, a lookup skipped because quota ran out must NOT be written
  -- here. That is not an answer about the track, it is an answer about today,
  -- and caching it would permanently blacklist the track for every future
  -- user. Those are simply left absent.
  video_id    TEXT,
  source      TEXT NOT NULL,      -- search | miss
  resolved_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS video_resolutions_video_id_idx
  ON video_resolutions (video_id) WHERE video_id IS NOT NULL;
