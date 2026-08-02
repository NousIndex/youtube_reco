-- Phase 5. Embedding cache.
--
-- "Cache embeddings by MBID forever — this is what makes the second run
-- instant." Keyed on artist+track for the same reason as the lyrics table:
-- 10% of resolved tracks have no MBID, and those are the obscure ones worth
-- caching hardest. The MBID rides along.
--
-- REAL[] rather than JSONB: a 1024-dimension vector is ~10 KB as JSON text
-- against ~4 KB as a native float array, and the Neon free tier is 0.5 GB.

CREATE TABLE IF NOT EXISTS embeddings (
  track_key  TEXT PRIMARY KEY,
  artist     TEXT NOT NULL,
  track      TEXT NOT NULL,
  mbid       TEXT,

  -- The model and dimension are part of the cache identity. Vectors from
  -- different models are not comparable, so a model change must not silently
  -- reuse old rows — cosine similarity between two spaces returns a plausible
  -- number and a meaningless ranking.
  model      TEXT NOT NULL,
  dim        INTEGER NOT NULL,
  vector     REAL[] NOT NULL,

  -- Hash of the embedded document. Lyrics or tags can arrive later for a
  -- track that was embedded without them, and this is how that is noticed.
  doc_hash   TEXT NOT NULL,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS embeddings_model_idx ON embeddings (model, dim);
