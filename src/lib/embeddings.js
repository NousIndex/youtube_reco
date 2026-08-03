/**
 * Embedding provider client + permanent cache.
 *
 * Isolated behind one module like every other third party here. Swapping
 * provider should be an edit to `embedBatch()` and the MODEL/DIM constants.
 *
 * Model choice (verified 2026-08-03): gemini-embedding-001.
 *
 * It handles 100+ languages, which is the requirement — ~40% of this user's
 * listening is Japanese or Mandarin. It also exposes `taskType`, and
 * SEMANTIC_SIMILARITY is precisely what this job needs: every comparison here
 * is document-to-document (does this track feel like that track), never
 * query-to-document. Retrieval-tuned embeddings optimise an asymmetry we do
 * not have.
 *
 * The constraint that shapes the code: a 2,048 token input limit. Token cost
 * per character is wildly script-dependent — CJK is roughly 1 token per
 * character against ~0.25 for English — so a character-based truncation
 * silently sends CJK documents four times over the limit while English ones
 * sit at a quarter of it. See `budgetedTruncate`.
 *
 * gemini-embedding-2 was the alternative (8,192 tokens, multimodal) but drops
 * `taskType` in favour of prompt instructions, and the longer window buys
 * nothing here — a song's mood is established well inside 2,000 tokens.
 */
import { createHash } from "node:crypto";
import { sql } from "./db.js";
import { trackKey } from "./candidates.js";

export const MODEL = "gemini-embedding-001";

/* Matryoshka dimensions: 3072 (default), 1536 or 768. 1536 keeps the Neon
 * free tier comfortable (~16 MB for the whole corpus as REAL[]) at negligible
 * quality cost.
 *
 * NOTE: Gemini only L2-normalises the full 3072-dimension output. Anything
 * truncated comes back UNNORMALISED, so cosine() and centroid() must normalise
 * themselves — they do, and the ranking tests cover it. Do not "optimise" that
 * away by assuming unit vectors. */
export const DIM = 1536;

const BASE = "https://generativelanguage.googleapis.com/v1beta";
const TOKEN_LIMIT = 2048;
const SAFETY = 128; // leave headroom; tokenisation is an estimate

/* batchEmbedContents takes many texts per request, which matters because the
 * free tier is limited by requests per day, not tokens. 2,600 tracks at 50 per
 * request is ~52 requests. */
const BATCH = 50;
const MIN_GAP_MS = 300;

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
 * Rough token count, weighted by script.
 *
 * CJK characters are close to one token each; Latin text runs about four
 * characters per token. A single ratio for both is wrong in whichever
 * direction it is chosen, and being wrong for CJK is the expensive case —
 * that is where the limit actually bites.
 */
export function estimateTokens(text) {
  if (!text) return 0;
  const cjk = (text.match(/[぀-ヿ一-鿿가-힯]/g) ?? []).length;
  const rest = text.length - cjk;
  return Math.ceil(cjk * 1.1 + rest / 3.5);
}

/** Trim text to fit a token budget, cutting on a line break where possible. */
export function budgetedTruncate(text, budget) {
  if (!text) return "";
  if (estimateTokens(text) <= budget) return text;

  /* Binary search the character count that fits, since the character-to-token
   * ratio varies within a single mixed-script document. */
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }

  const cut = text.slice(0, lo);
  const lastBreak = Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf("。"), cut.lastIndexOf(". "));
  return (lastBreak > lo * 0.6 ? cut.slice(0, lastBreak) : cut).trim();
}

function apiKey() {
  const key = process.env.GEMINI_API_KEY || process.env.EMBEDDING_API_KEY;
  if (!key) {
    throw new Error(
      "GEMINI_API_KEY is not set. Add your Gemini API key to .env.local " +
        "(EMBEDDING_API_KEY also works)."
    );
  }
  return key;
}

/** Embed a batch of documents. Returns vectors in input order. */
async function embedBatch(texts) {
  const key = apiKey();
  const url = `${BASE}/models/${MODEL}:batchEmbedContents`;

  const body = {
    requests: texts.map((text) => ({
      model: `models/${MODEL}`,
      content: { parts: [{ text }] },
      taskType: "SEMANTIC_SIMILARITY",
      outputDimensionality: DIM,
    })),
  };

  return schedule(async () => {
    let lastErr;
    for (let attempt = 0; attempt <= 3; attempt++) {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(body),
      });

      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`Gemini ${res.status}`);
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        continue;
      }
      if (!res.ok) {
        throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 400)}`);
      }

      const json = await res.json();
      const embeddings = json.embeddings ?? [];
      if (embeddings.length !== texts.length) {
        throw new Error(
          `Gemini returned ${embeddings.length} embeddings for ${texts.length} inputs`
        );
      }
      return embeddings.map((e) => e.values);
    }
    throw lastErr ?? new Error("Gemini embedding request failed");
  });
}

/**
 * Embed tracks, using the cache for anything already done.
 *
 * @param {Array<{artist,track,mbid,document}>} tracks
 */
export async function embedAll(tracks, { onProgress, deadline } = {}) {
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
    const doc = budgetedTruncate(t.document ?? "", TOKEN_LIMIT - SAFETY);
    const hash = docHash(doc);
    const hit = cache.get(key);

    if (hit && hit.doc_hash === hash) {
      out[i] = { ...t, vector: hit.vector, embedCached: true };
    } else if (!doc) {
      /* Nothing to embed. Kept with a null vector so callers can report it
       * rather than silently losing the track. */
      out[i] = { ...t, vector: null, embedCached: false };
    } else {
      todo.push({ i, key, hash, doc, t });
    }
  });

  let done = 0;
  for (let b = 0; b < todo.length; b += BATCH) {
    /* Checked between batches, never inside one: a batch already sent must be
     * written to the cache or its tokens are paid for and thrown away. */
    if (deadline && Date.now() > deadline) return { partial: true, out };
    const slice = todo.slice(b, b + BATCH);
    const vectors = await embedBatch(slice.map((s) => s.doc));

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

  return { partial: false, out };
}
