import Recommender from "@/components/Recommender";
import { DAILY_LIMIT, getQuotaUsed } from "@/lib/youtube-server";

/* Reads the live quota counter. */
export const dynamic = "force-dynamic";

export default async function Home() {
  /* The page must render even if Postgres is unreachable — the quota meter is
   * context, not the product. */
  let used = 0;
  try {
    used = await getQuotaUsed();
  } catch {
    used = 0;
  }

  return <Recommender initialQuota={used} quotaLimit={DAILY_LIMIT} />;
}
