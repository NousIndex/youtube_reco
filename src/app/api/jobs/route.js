import { createJob } from "@/lib/job";
import { parsePlaylistId } from "@/lib/playlist-url";

export const dynamic = "force-dynamic";

/** Create a job. Returns immediately — no work happens here. */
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
    const id = await createJob(playlistId, Math.min(Math.max(Number(body.limit) || 24, 1), 50));
    return Response.json({ id }, { status: 201 });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}
