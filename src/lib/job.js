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

export async function createJob(playlistId, limit = 24) {
  const id = randomUUID();
  await sql`
    INSERT INTO jobs (id, playlist_id, limit_n, status, stage)
    VALUES (${id}, ${playlistId}, ${limit}, 'pending', 'ingest')
  `;
  return id;
}

export async function getJob(id) {
  const { rows } = await sql`
    SELECT id, playlist_id, limit_n, status, stage, done_n, total_n, result, error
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

    /* ---- rank + resolve videos ----------------------------------------- */
    const ranked = rankCandidates(seedV.out, candV.out, { limit: job.limit_n });
    if (!ranked.centroidOk) throw new Error("could not build a taste profile from this playlist");

    const { tracks, stats: videoStats } = await resolveVideos(ranked.results);

    const result = {
      tracks: tracks.map((t) => ({
        videoId: t.videoId,
        title: t.track,
        artist: t.artist,
        embeddable: t.embeddable,
        matchedOn: t.matchedOn,
        href: t.href,
        language: t.language,
        similarity: Number(t.similarity?.toFixed(4)),
      })),
      profile: {
        languages: ranked.seedProfile,
        tags: tagProfile.slice(0, 10).map((t) => t.name),
        playlistSize: items.length,
        seeds: seeds.length,
        candidates: candidates.length,
      },
      quota: { used: await getQuotaUsed(), limit: DAILY_LIMIT },
      stats: { ...ranked.stats, ...videoStats },
    };

    await save(id, {
      status: "done",
      stage: "done",
      done_n: result.tracks.length,
      total_n: result.tracks.length,
      result,
    });
    return publicState(await getJob(id));
  } catch (err) {
    await save(id, { status: "error", error: err.message });
    return publicState(await getJob(id));
  }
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
