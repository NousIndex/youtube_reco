import DemoBoard from "@/components/DemoBoard";
import { DAILY_LIMIT, getQuotaUsed } from "@/lib/youtube-server";

/* Reads the live quota counter, so it must not be statically rendered. */
export const dynamic = "force-dynamic";

export default async function DemoPage() {
  /* The point of this route is verifying the *player*. If Postgres isn't
   * provisioned yet the player should still be testable, so a DB failure
   * degrades to a banner instead of a 500. */
  let used = 0;
  let dbError = null;
  try {
    used = await getQuotaUsed();
  } catch (err) {
    dbError = err.message;
  }

  return <DemoBoard used={used} limit={DAILY_LIMIT} dbError={dbError} />;
}
