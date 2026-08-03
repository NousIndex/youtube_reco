import { cachedDepth, createJob } from "@/lib/job";
import { parsePlaylistId } from "@/lib/playlist-url";

export const dynamic = "force-dynamic";

/**
 * Create a job. Returns immediately — no work happens here.
 *
 * `offset` advances the window into a cached ranking, which is what "discover
 * more" does. `refresh` forces a full recompute and is the only way to pick up
 * songs added to the playlist since it was last run.
 */
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON body" }, { status: 400 });
  }

  const playlistId = parsePlaylistId(body.playlistUrl);
  if (!playlistId) {
    return Response.json({ error: "could not read a playlist id from that URL" }, { status: 400 });
  }

  try {
    const limit = Math.min(Math.max(Number(body.limit) || 24, 1), 50);
    const offset = Math.max(Number(body.offset) || 0, 0);
    const refresh = body.refresh === true;
    const depth = await cachedDepth(playlistId);
    const id = await createJob(playlistId, limit, { offset, refresh });
    return Response.json({ id, cachedDepth: depth }, { status: 201 });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}
