-- Phase 3. Caches for the two Last.fm signals candidate generation runs on.
--
-- Both are shared across users and effectively permanent: co-listening data
-- and crowd tags drift over months, not over a session. Re-fetching them is
-- the slowest part of a playlist run, so a cache hit is the difference between
-- a four-minute job and an instant one.

-- Per-track tags and similar-tracks, keyed by canonical identity.
--
-- tags and similar_tracks are populated independently — a track can have one cached
-- and not the other — so each carries its own timestamp. NULL means never
-- fetched; an empty array means fetched and genuinely empty, which is a real
-- answer worth caching rather than retrying forever.
CREATE TABLE IF NOT EXISTS lastfm_tracks (
  -- NOTE: the column is similar_tracks, not similar: SIMILAR is a reserved
  -- keyword in Postgres (SIMILAR TO) and fails as a bare column name.
  track_key  TEXT PRIMARY KEY,   -- lower(artist) + US + lower(track)
  artist     TEXT NOT NULL,
  track      TEXT NOT NULL,
  mbid       TEXT,

  tags       JSONB,              -- [{ name, count }]
  tags_at    TIMESTAMPTZ,

  similar_tracks JSONB,              -- [{ artist, name, mbid, match }]
  similar_at     TIMESTAMPTZ
);

-- tag.getTopTracks results. Keyed by tag alone: the top tracks for
-- "shoegaze" are the same for everyone, so one fetch serves every playlist
-- that leans that way.
CREATE TABLE IF NOT EXISTS lastfm_tag_tracks (
  tag        TEXT PRIMARY KEY,   -- lowercased
  tracks     JSONB NOT NULL,     -- [{ artist, name, mbid }]
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
