/**
 * Resumable playlist jobs.
 *
 * BUILD_BRIEF: "A playlist run is hundreds of sequential external calls. It
 * must be a job, not a request." A cold run measures 300-560s against Vercel's
 * 300s ceiling, so an inline request physically cannot finish one — which is
 * exactly the failure the user hit: the request died and the browser got an
 * HTML error page instead of JSON.
 *
 * The design leans on something already true of every stage: they all cache
 * their output to Postgres. So a job needs no intermediate storage. Each tick
 * re-derives whatever is cached (a handful of queries, fast), spends a bounded
 * slice of wall clock on whatever is not, and returns. The next tick replays
 * the same code, hits the cache for the work already done, and gets further.
 *
 * That makes every stage idempotent and the whole job crash-safe: losing a
 * tick costs at most one tick's work.
 */
import { randomUUID } from "node:crypto";
import { sql } from "./db.js";
import { fetchPlaylistItems, getQuotaUsed, DAILY_LIMIT } from "./youtube-server.js";
import { canonicalizeAll } from "./canonicalize.js";
import { generateCandidates, selectSeeds, getTagsBulk } from "./candidates.js";
import { enrichAll, buildDocument } from "./enrich.js";
import { embedAll } from "./embeddings.js";
import { rankCandidates } from "./rank.js";
import { resolveVideos } from "./resolve-video.js";

/* Wall clock a single tick may spend.
 *
 * 25s, not 45s: Vercel Hobby caps a function at 60s, and the budget has to
 * leave room for the request overhead around it plus the final save. A tick
 * that gets killed mid-flight loses its progress row (though never its cached
 * work), so the budget must be comfortably under the ceiling, not near it. */
const TICK_BUDGET_MS = Number(process.env.TICK_BUDGET_MS ?? 25_000);

/* Rank deeper than one page so "discover more" has somewhere to go. Ranking is
 * free once the vectors exist; it is resolving videos that costs quota, and
 * only the visible window is ever resolved. */
const RANK_DEPTH = 100;

export const STAGES = [
  "ingest",
  "canonicalise",
  "candidates",
  "enrich",
  "embed",
  "resolve",
  "done",
];

const LABELS = {
  ingest: "Reading the playlist",
  canonicalise: "Identifying songs",
  candidates: "Finding candidates",
  enrich: "Reading lyrics",
  embed: "Working out the vibe",
  resolve: "Finding videos",
  done: "Done",
};

export function stageLabel(stage) {
  return LABELS[stage] ?? stage;
}

export async function createJob(playlistId, limit = 24, { offset = 0, refresh = false } = {}) {
  const id = randomUUID();
  await sql`
    INSERT INTO jobs (id, playlist_id, limit_n, status, stage, offset_n, refresh)
    VALUES (${id}, ${playlistId}, ${limit}, 'pending', 'ingest', ${offset}, ${refresh})
  `;
  return id;
}

/** How many recommendations are cached for a playlist, if any. */
export async function cachedDepth(playlistId) {
  const { rows } = await sql`
    SELECT jsonb_array_length(ranked) AS n FROM playlist_results
    WHERE playlist_id = ${playlistId}
  `;
  return rows[0]?.n ?? 0;
}

export async function getJob(id) {
  const { rows } = await sql`
    SELECT id, playlist_id, limit_n, status, stage, done_n, total_n, result, error,
           offset_n, refresh
    FROM jobs WHERE id = ${id}
  `;
  return rows[0] ?? null;
}

async function save(id, patch) {
  await sql`
    UPDATE jobs SET
      status  = COALESCE(${patch.status ?? null}, status),
      stage   = COALESCE(${patch.stage ?? null}, stage),
      done_n  = COALESCE(${patch.done_n ?? null}, done_n),
      total_n = COALESCE(${patch.total_n ?? null}, total_n),
      result  = COALESCE(${patch.result ? JSON.stringify(patch.result) : null}::jsonb, result),
      error   = COALESCE(${patch.error ?? null}, error),
      updated_at = NOW()
    WHERE id = ${id}
  `;
}

/**
 * Advance a job by at most one tick's worth of work.
 *
 * @returns {Promise<object>} the job's public state
 */
export async function tick(id, budgetMs = TICK_BUDGET_MS) {
  const deadline = Date.now() + budgetMs;
  const job = await getJob(id);
  if (!job) throw new Error("no such job");
  if (job.status === "done" || job.status === "error") return publicState(job);

  try {
    await save(id, { status: "running" });

    /* ---- cached ranking ------------------------------------------------
     * The pipeline is deterministic, so a playlist already ranked needs none
     * of it again. Straight to resolving the requested window. */
    if (!job.refresh) {
      const { rows: hit } = await sql`
        SELECT ranked, profile FROM playlist_results WHERE playlist_id = ${job.playlist_id}
      `;
      if (hit.length) {
        await save(id, { stage: "resolve" });
        return await finish(id, job, hit[0].ranked, hit[0].profile);
      }
    }

    /* ---- ingest: the one stage with no cache of its own ---------------- */
    let items;
    const { rows: itemRows } = await sql`SELECT items FROM jobs WHERE id = ${id}`;
    if (itemRows[0]?.items) {
      items = itemRows[0].items;
    } else {
      items = await fetchPlaylistItems(job.playlist_id, 2000);
      if (!items.length) throw new Error("playlist is empty, private, or not found");
      await sql`UPDATE jobs SET items = ${JSON.stringify(items)}::jsonb WHERE id = ${id}`;
      await save(id, { stage: "canonicalise", total_n: items.length, done_n: 0 });
      return publicState(await getJob(id));
    }

    /* ---- canonicalise -------------------------------------------------- */
    const canon = await canonicalizeAll(items, {
      deadline,
      onProgress: (n) => {
        job.done_n = n;
      },
    });
    if (canon.partial) {
      await save(id, { stage: "canonicalise", done_n: canon.out.length, total_n: items.length });
      return publicState(await getJob(id));
    }
    const resolved = canon.out;

    /* ---- candidates ---------------------------------------------------- */
    const gen = await generateCandidates(resolved, { deadline });
    if (gen.partial) {
      /* seedsDone counts what THIS tick walked, not cumulative completion —
       * reporting it directly made the bar wobble backwards (99 -> 98) as
       * network latency varied between ticks. Report the furthest point
       * reached instead, so progress is monotonic and honest. */
      const reached = Math.max(job.done_n ?? 0, gen.stats.seedsDone ?? 0);
      await save(id, {
        stage: "candidates",
        done_n: reached,
        total_n: gen.stats.seeds ?? gen.stats.tags ?? job.total_n ?? 0,
      });
      return publicState(await getJob(id));
    }
    const { candidates, tagProfile } = gen;
    const seeds = selectSeeds(resolved, { max: 120 });

    /* ---- enrich (tags + lyrics) ---------------------------------------- */
    /* Bulk, not per-track. One query for the whole list instead of one per
     * item: at ~800 seeds plus candidates, per-track reads were ~800 round
     * trips, which alone exceeds a tick against a distant database. */
    const total = seeds.length + candidates.length;
    const seedsT = await getTagsBulk(seeds, { deadline });
    if (seedsT.partial) {
      await save(id, { stage: "enrich", done_n: seedsT.done, total_n: total });
      return publicState(await getJob(id));
    }
    const candsT = await getTagsBulk(candidates, { deadline });
    if (candsT.partial) {
      await save(id, { stage: "enrich", done_n: seeds.length + candsT.done, total_n: total });
      return publicState(await getJob(id));
    }

    const seedsE = await enrichAll(seedsT.out, { deadline });
    if (seedsE.partial) {
      await save(id, {
        stage: "enrich",
        done_n: seedsE.out.length,
        total_n: total,
      });
      return publicState(await getJob(id));
    }
    const candsE = await enrichAll(candsT.out, { deadline });
    if (candsE.partial) {
      await save(id, {
        stage: "enrich",
        done_n: seeds.length + candsE.out.length,
        total_n: seeds.length + candidates.length,
      });
      return publicState(await getJob(id));
    }

    /* ---- embed --------------------------------------------------------- */
    const doc = (t) => ({ ...t, document: buildDocument(t) });
    const seedV = await embedAll(seedsE.out.map(doc), { deadline });
    if (seedV.partial) {
      await save(id, { stage: "embed", done_n: 0, total_n: seeds.length + candidates.length });
      return publicState(await getJob(id));
    }
    const candV = await embedAll(candsE.out.map(doc), { deadline });
    if (candV.partial) {
      await save(id, {
        stage: "embed",
        done_n: seeds.length,
        total_n: seeds.length + candidates.length,
      });
      return publicState(await getJob(id));
    }

    /* ---- rank, store, resolve only the visible window ------------------ */
    const ranked = rankCandidates(seedV.out, candV.out, { limit: RANK_DEPTH });
    if (!ranked.centroidOk) throw new Error("could not build a taste profile from this playlist");

    const rankedPlain = ranked.results.map((t) => ({
      artist: t.artist,
      track: t.track,
      matchedOn: t.matchedOn,
      language: t.language,
      similarity: Number(t.similarity?.toFixed(4)),
    }));
    const profile = {
      languages: ranked.seedProfile,
      tags: tagProfile.slice(0, 10).map((t) => t.name),
      playlistSize: items.length,
      seeds: seeds.length,
      candidates: candidates.length,
    };

    await sql`
      INSERT INTO playlist_results (playlist_id, ranked, profile, computed_at)
      VALUES (${job.playlist_id}, ${JSON.stringify(rankedPlain)}::jsonb,
              ${JSON.stringify(profile)}::jsonb, NOW())
      ON CONFLICT (playlist_id) DO UPDATE SET
        ranked = EXCLUDED.ranked, profile = EXCLUDED.profile, computed_at = NOW()
    `;

    await save(id, { stage: "resolve" });
    return await finish(id, job, rankedPlain, profile);
  } catch (err) {
    await save(id, { status: "error", error: err.message });
    return publicState(await getJob(id));
  }
}

/**
 * Turn a stored ranking into a finished job: take the requested window,
 * resolve just those to videos, and save.
 *
 * Windowing is why the ranking is stored deeper than a page. Re-running the
 * pipeline returns identical songs — determinism is exactly what makes the
 * list stable, and exactly what makes "give me different ones" impossible
 * without a window to advance.
 */
async function finish(id, job, rankedPlain, profile) {
  const offset = job.offset_n ?? 0;
  const total = rankedPlain.length;

  /* Wrap around rather than running dry, so the button always does something. */
  const window = [];
  for (let i = 0; i < Math.min(job.limit_n, total); i++) {
    window.push(rankedPlain[(offset + i) % total]);
  }

  const { tracks, stats: videoStats } = await resolveVideos(window);

  const result = {
    tracks: tracks.map((t) => ({
      videoId: t.videoId,
      title: t.track,
      artist: t.artist,
      embeddable: t.embeddable,
      matchedOn: t.matchedOn,
      href: t.href,
      language: t.language,
      similarity: t.similarity,
    })),
    profile,
    offset,
    depth: total,
    quota: { used: await getQuotaUsed(), limit: DAILY_LIMIT },
    stats: videoStats,
  };

  await save(id, {
    status: "done",
    stage: "done",
    done_n: result.tracks.length,
    total_n: result.tracks.length,
    result,
  });
  return publicState(await getJob(id));
}

export function publicState(job) {
  return {
    id: job.id,
    status: job.status,
    stage: job.stage,
    label: stageLabel(job.stage),
    done: job.done_n,
    total: job.total_n,
    error: job.error,
    result: job.result ?? null,
  };
}
