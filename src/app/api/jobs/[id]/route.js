import { getJob, publicState, tick } from "@/lib/job";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Read job state without doing work. */
export async function GET(_request, { params }) {
  const { id } = await params;
  const job = await getJob(id);
  if (!job) return Response.json({ error: "no such job" }, { status: 404 });
  return Response.json(publicState(job));
}

/**
 * Advance the job by one bounded tick.
 *
 * The client drives this by polling. On Vercel Hobby there is no background
 * worker and no queue, so the poll IS the worker — which is fine because every
 * tick is idempotent and cache-backed, so a dropped poll costs nothing but
 * time.
 */
export async function POST(_request, { params }) {
  const { id } = await params;
  try {
    return Response.json(await tick(id));
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}
