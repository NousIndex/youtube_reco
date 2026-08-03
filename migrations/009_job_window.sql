-- Which slice of the cached ranking a job should return, and whether it is
-- allowed to use the cache at all.
--
-- offset_n advances on "discover more"; refresh forces a full recompute, which
-- is the only way to pick up new songs added to the playlist.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS offset_n INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS refresh  BOOLEAN NOT NULL DEFAULT FALSE;
