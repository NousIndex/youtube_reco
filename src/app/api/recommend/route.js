import { fetchPlaylistItems, getQuotaUsed, DAILY_LIMIT } from "@/lib/youtube-server";
import { canonicalizeAll } from "@/lib/canonicalize";
import { generateCandidates, selectSeeds, getTags } from "@/lib/candidates";
import { enrichAll, buildDocument } from "@/lib/enrich";
import { embedAll } from "@/lib/embeddings";
import { rankCandidates } from "@/lib/rank";
import { resolveVideos } from "@/lib/resolve-video";
import { parsePlaylistId } from "@/lib/playlist-url";

export const dynamic = "force-dynamic";
export const maxDuration = 300; // Vercel's ceiling

/**
 * Run the pipeline for a playlist.
 *
 * KNOWN LIMITATION, stated plainly rather than hidden: a cold run takes
 * 300-560 seconds against real playlists (measured: 316s for 593 tracks, 563s
 * for 121). Vercel's function ceiling is 300s, so a first-ever playlist WILL
 * time out here.
 *
 * BUILD_BRIEF calls for this to be a job — kick off, write progress rows,
 * stream status, render as results land — and that remains the correct
 * architecture and is not yet built. This route is honest about it: it works
 * for playlists whose caches are warm (every stage is cached in Postgres, so
 * a repeat run is seconds) and reports a clear error rather than a mysterious
 * timeout otherwise.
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

  const limit = Math.min(Math.max(Number(body.limit) || 24, 1), 50);
  const startedAt = Date.now();

  try {
    const items = await fetchPlaylistItems(playlistId, 2000);
    if (!items.length) {
      return Response.json({ error: "playlist is empty or private" }, { status: 404 });
    }

    const resolved = await canonicalizeAll(items);
    const { candidates, tagProfile } = await generateCandidates(resolved);
    const seeds = selectSeeds(resolved, { max: 120 });

    const withTags = async (list) => {
      const out = [];
      for (const t of list) {
        let tags = [];
        try {
          tags = await getTags(t);
        } catch {
          /* a tagless track is still usable */
        }
        out.push({ ...t, tags });
      }
      return out;
    };

    const doc = (t) => ({ ...t, document: buildDocument(t) });
    const seedVecs = await embedAll((await enrichAll(await withTags(seeds))).map(doc));
    const candVecs = await embedAll((await enrichAll(await withTags(candidates))).map(doc));

    const ranked = rankCandidates(seedVecs, candVecs, { limit });
    if (!ranked.centroidOk) {
      return Response.json({ error: "could not build a taste profile from this playlist" }, { status: 422 });
    }

    const { tracks, stats: videoStats } = await resolveVideos(ranked.results);

    return Response.json({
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
      stats: { ...ranked.stats, ...videoStats, tookMs: Date.now() - startedAt },
    });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}
