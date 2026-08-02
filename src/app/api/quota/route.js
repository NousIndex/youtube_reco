import { DAILY_LIMIT, getQuotaUsed, pacificDay } from "@/lib/youtube-server";

/* Live counter — never cache this. */
export const dynamic = "force-dynamic";

/**
 * There is no YouTube endpoint that reports remaining quota, so this reads our
 * own meter. `day` is the US/Pacific date because that is when Google resets.
 */
export async function GET() {
  try {
    const used = await getQuotaUsed();
    return Response.json({ used, limit: DAILY_LIMIT, day: pacificDay() });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}
