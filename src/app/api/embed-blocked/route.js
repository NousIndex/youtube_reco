import { markUnembeddable } from "@/lib/youtube-server";

/**
 * The client calls this when the IFrame player reports 101/150 at playback
 * time. The videos.list pre-check misses region blocks, so this is the only
 * way the shared cache learns about them — and because the cache is shared,
 * one user hitting a block spares every later user the same dead result.
 */
export async function POST(request) {
  let videoId;
  try {
    ({ videoId } = await request.json());
  } catch {
    return Response.json({ error: "invalid JSON body" }, { status: 400 });
  }

  /* Primary key of a shared, unauthenticated cache — validate the shape
   * rather than writing whatever arrives. YouTube ids are 11 chars of
   * base64url. */
  if (typeof videoId !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    return Response.json({ error: "invalid videoId" }, { status: 400 });
  }

  try {
    await markUnembeddable(videoId);
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }

  return Response.json({ ok: true, videoId });
}
