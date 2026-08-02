/**
 * Embedding provider client + permanent cache.
 *
 * Isolated behind one module like every other third party here. Swapping
 * provider should be an edit to `embed()` and a model-name change, nothing
 * more.
 *
 * Model choice (verified 2026-08-02): voyage-4-large. All three voyage-4
 * models are multilingual and share a 200M-token free tier, which covers this
 * project roughly a hundred times over — the whole corpus is ~2M tokens. That
 * matters because Vercel Hobby forbids commercialisation, so there is no
 * revenue to offset a bill. Cohere embed-v4 is the main alternative and is
 * stronger at *cross-lingual* retrieval, but "mix in, mix out" means we never
 * query across languages; we need within-language quality, where both are
 * strong.
 */
import { createHash } from "node:crypto";
import { sql } from "./db.js";
import { trackKey } from "./candidates.js";

export const MODEL = "voyage-4-large";
export const DIM = 1024;

const API = "https://api.voyageai.com/v1/embeddings";

/* Voyage accepts batches; batching is what keeps a 600-track run to a handful
 * of requests instead of 600. */
const BATCH = 64;
const MIN_GAP_MS = 250;

let chain = Promise.resolve();
let lastCallAt = 0;

function schedule(fn) {
  const run = chain.then(async () => {
    const wait = Math.max(0, lastCallAt + MIN_GAP_MS - Date.now());
    if (wait) await new Promise((r) => setTimeout(r, wait));
    lastCallAt = Date.now();
    return fn();
  });
  chain = run.catch(() => {});
  return run;
}

export function docHash(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * Embed a batch of documents. Returns vectors in input order.
 */
async function embedBatch(texts, { inputType = "document" } = {}) {
  const key = process.env.EMBEDDING_API_KEY;
  if (!key) {
    throw new Error(
      "EMBEDDING_API_KEY is not set. Get a key from voyageai.com and add it to .env.local."
    );
  }

  return schedule(async () => {
    let lastErr;
    for (let attempt = 0; attempt <= 3; attempt++) {
      const res = await fetch(API, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          input: texts,
          model: MODEL,
          input_type: inputType,
          output_dimension: DIM,
        }),
      });

      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`Voyage ${res.status}`);
        await new Promise((r) => setTimeout(r, 800 * 2 ** attempt));
        continue;
      }
      if (!res.ok) {
        throw new Error(`Voyage ${res.status}: ${(await res.text()).slice(0, 300)}`);
      }

      const body = await res.json();
      /* The API does not promise input order, so sort by index rather than
       * assuming it. Getting this wrong pairs every vector with the wrong
       * track and produces rankings that look plausible and are nonsense. */
      return body.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
    }
    throw lastErr ?? new Error("Voyage request failed");
  });
}

/**
 * Embed tracks, using the cache for anything already done.
 *
 * @param {Array<{artist,track,mbid,document}>} tracks
 * @returns {Promise<Array<{...track, vector: number[]|null}>>}
 */
export async function embedAll(tracks, { onProgress } = {}) {
  const keys = tracks.map((t) => trackKey(t.artist, t.track));

  const { rows: cached } = await sql`
    SELECT track_key, vector, doc_hash FROM embeddings
    WHERE track_key = ANY(${keys}) AND model = ${MODEL} AND dim = ${DIM}
  `;
  const cache = new Map(cached.map((r) => [r.track_key, r]));

  const out = new Array(tracks.length);
  const todo = [];

  tracks.forEach((t, i) => {
    const key = trackKey(t.artist, t.track);
    const hash = docHash(t.document ?? "");
    const hit = cache.get(key);
    if (hit && hit.doc_hash === hash) {
      out[i] = { ...t, vector: hit.vector, embedCached: true };
    } else if (!t.document) {
      /* Nothing to embed. Kept in the output with a null vector so callers
       * can report it rather than silently losing the track. */
      out[i] = { ...t, vector: null, embedCached: false };
    } else {
      todo.push({ i, key, hash, t });
    }
  });

  let done = 0;
  for (let b = 0; b < todo.length; b += BATCH) {
    const slice = todo.slice(b, b + BATCH);
    const vectors = await embedBatch(slice.map((s) => s.t.document));

    for (let j = 0; j < slice.length; j++) {
      const { i, key, hash, t } = slice[j];
      const vector = vectors[j];
      out[i] = { ...t, vector, embedCached: false };

      await sql`
        INSERT INTO embeddings (track_key, artist, track, mbid, model, dim, vector, doc_hash)
        VALUES (${key}, ${t.artist}, ${t.track}, ${t.mbid ?? null}, ${MODEL}, ${DIM},
                ${vector}, ${hash})
        ON CONFLICT (track_key) DO UPDATE SET
          model = EXCLUDED.model, dim = EXCLUDED.dim,
          vector = EXCLUDED.vector, doc_hash = EXCLUDED.doc_hash,
          mbid = COALESCE(embeddings.mbid, EXCLUDED.mbid),
          created_at = NOW()
      `;
    }

    done += slice.length;
    if (onProgress) onProgress(done, todo.length);
  }

  return out;
}
