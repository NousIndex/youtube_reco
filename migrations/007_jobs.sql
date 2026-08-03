-- Phase 6b. Playlist runs as resumable jobs.
--
-- BUILD_BRIEF: "A playlist run is hundreds of sequential external calls. It
-- must be a job, not a request." A cold run measures 300-560s against Vercel's
-- 300s function ceiling, so an inline request cannot finish one.
--
-- The design exploits something already true: every stage caches its output to
-- Postgres. That means a job needs no intermediate storage of its own — the
-- caches ARE the intermediate state. Each tick re-derives what is cached
-- (fast, a few queries), does a time-bounded slice of whatever is not, and
-- returns. The next tick resumes exactly where the caches left off.
--
-- So this table tracks position and progress, never payload.
CREATE TABLE IF NOT EXISTS jobs (
  id          TEXT PRIMARY KEY,
  playlist_id TEXT NOT NULL,
  limit_n     INTEGER NOT NULL DEFAULT 24,

  -- Playlist items are the ONE thing with no cache of its own and a real quota
  -- cost (1 unit per 50), so they are stored rather than refetched every tick.
  -- Everything downstream is recoverable from the shared caches for free.
  items       JSONB,

  status      TEXT NOT NULL DEFAULT 'pending',  -- pending|running|done|error
  stage       TEXT NOT NULL DEFAULT 'ingest',
  done_n      INTEGER NOT NULL DEFAULT 0,
  total_n     INTEGER NOT NULL DEFAULT 0,

  result      JSONB,   -- final ranked list only, written once
  error       TEXT,

  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS jobs_created_idx ON jobs (created_at DESC);
