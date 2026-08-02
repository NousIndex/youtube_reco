-- Phase 1. The two tables the existing YouTube helpers assume, promoted from
-- the schema comment at the bottom of youtube-server.js into a real migration.

-- Daily YouTube Data API spend.
--
-- Keyed by the US/Pacific date, not UTC and not local: Google resets the
-- allowance at midnight Pacific, so any other key rolls the counter over at
-- the wrong moment and hands out quota the API will refuse.
CREATE TABLE IF NOT EXISTS yt_quota (
  day   DATE PRIMARY KEY,
  units INTEGER NOT NULL DEFAULT 0
);

-- Shared embeddability cache.
--
-- Shared across every user on purpose. Embeddability effectively never
-- changes, so a popular video is checked once for the lifetime of the app.
-- `embeddable` is deliberately nullable: NULL means "never checked", which is
-- different from FALSE ("checked, and it refuses embedding"). checkEmbeddable()
-- writes NULL-as-unknown only in the quota-exhausted path, where it must not
-- poison the cache with a guess.
CREATE TABLE IF NOT EXISTS yt_videos (
  video_id   TEXT PRIMARY KEY,
  embeddable BOOLEAN,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
