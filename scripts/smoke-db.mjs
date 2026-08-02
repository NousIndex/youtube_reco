/**
 * Phase 1 acceptance check.
 *
 * Proves the driver swap actually works end to end rather than merely
 * compiling — specifically that `const { rows } = await sql\`...\`` still
 * destructures under @neondatabase/serverless, and that the `= ANY(${array})`
 * parameter in checkEmbeddable() survives the swap. Those are the two places
 * a silent behaviour change would hide.
 *
 * Writes to yt_videos under a reserved sentinel id and cleans up after itself.
 * Costs zero YouTube quota: every id used here is already cached before the
 * lookup runs.
 *
 *   npm run db:smoke
 */
import { sql } from "../src/lib/db.js";
import { getQuotaUsed, pacificDay } from "../src/lib/youtube-server.js";

const SENTINEL = ["__smoke_a__", "__smoke_b__"];

function check(label, ok, detail) {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) process.exitCode = 1;
}

async function main() {
  console.log("\nPacific day:", pacificDay());

  const { rows: version } = await sql`SELECT version()`;
  check("connection", Boolean(version[0]?.version), version[0]?.version?.slice(0, 26));

  // The shape assertion. Under the default (fullResults: false) this
  // destructure yields undefined and every helper breaks silently.
  const result = await sql`SELECT 1 AS n`;
  check(
    "tagged template returns { rows } (fullResults)",
    Array.isArray(result?.rows) && result.rows[0]?.n === 1
  );

  const { rows: tables } = await sql`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name IN ('yt_quota', 'yt_videos')
    ORDER BY table_name
  `;
  check(
    "migration applied",
    tables.length === 2,
    tables.map((t) => t.table_name).join(", ") || "none found — run npm run migrate"
  );

  const used = await getQuotaUsed();
  check("getQuotaUsed()", typeof used === "number", `${used} units today`);

  // Array parameter round-trip: this is the `= ANY(${videoIds})` pattern from
  // checkEmbeddable(). Some drivers need an explicit ::text[] cast here.
  for (const id of SENTINEL) {
    await sql`
      INSERT INTO yt_videos (video_id, embeddable, checked_at)
      VALUES (${id}, FALSE, NOW())
      ON CONFLICT (video_id) DO UPDATE SET embeddable = FALSE, checked_at = NOW()
    `;
  }
  const { rows: found } = await sql`
    SELECT video_id, embeddable FROM yt_videos WHERE video_id = ANY(${SENTINEL})
  `;
  check(
    "= ANY(${array}) parameter binding",
    found.length === 2,
    `matched ${found.length}/2`
  );

  await sql`DELETE FROM yt_videos WHERE video_id = ANY(${SENTINEL})`;
  const { rows: left } = await sql`
    SELECT video_id FROM yt_videos WHERE video_id = ANY(${SENTINEL})
  `;
  check("cleanup", left.length === 0);

  console.log(
    process.exitCode === 1
      ? "\nSmoke test FAILED.\n"
      : "\nAll checks passed.\n"
  );
}

main().catch((err) => {
  console.error("\nSmoke test errored:", err.message);
  process.exit(1);
});
