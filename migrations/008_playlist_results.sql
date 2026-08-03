-- Cached recommendation lists.
--
-- The pipeline is deterministic: same playlist, same caches, same ranking. So
-- re-running it produces an identical list while costing minutes of API calls.
-- Storing the ranked list makes a repeat visit instant and, more importantly,
-- STABLE — the same playlist shows the same songs until the user asks for
-- something else.
--
-- More than one page is stored (top ~100) so "discover more" can serve a fresh
-- window without recomputing anything. That matters because re-running the
-- pipeline would return the SAME songs — determinism is a feature for
-- stability and a problem for discovery, and windowing resolves both.
--
-- Video ids are deliberately NOT stored here. Resolving costs 100 quota units
-- each, so only the window actually being shown is ever resolved, and those
-- live in video_resolutions where every user shares them.
CREATE TABLE IF NOT EXISTS playlist_results (
  playlist_id TEXT PRIMARY KEY,
  ranked      JSONB NOT NULL,   -- [{artist, track, matchedOn, language, similarity}]
  profile     JSONB NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
