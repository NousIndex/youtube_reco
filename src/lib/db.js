/**
 * Postgres client.
 *
 * `@vercel/postgres` is not used here even though the original helpers were
 * written against it: Vercel sunset its native Postgres product in June 2025
 * and the package is unmaintained. Neon was always the engine underneath it,
 * and `@neondatabase/serverless` is the supported path now.
 *
 * `fullResults: true` is load-bearing. Without it the tagged template resolves
 * to a bare array of rows; with it you get { rows, fields, rowCount, command },
 * which is the shape `@vercel/postgres` returned. That is what lets
 * youtube-server.js keep destructuring `const { rows } = await sql\`...\``
 * without touching a single query.
 *
 * The client is built on first use rather than at import. A top-level throw
 * would make `next build` require a live DATABASE_URL, and would fire before
 * any caller's try/catch could turn a missing database into a degraded page
 * instead of a 500.
 */
import { neon } from "@neondatabase/serverless";

let client = null;

function connect() {
  if (client) return client;

  const url = process.env.DATABASE_URL;
  if (!url) {
    /* Deliberately names both environments. The original message only
     * mentioned .env.local, which is useless advice when the failure is a
     * deployment with no environment variables configured — the file is not
     * even uploaded there. */
    throw new Error(
      "DATABASE_URL is not set. Locally: check .env.local exists in the " +
        "project root and that the server was started from there " +
        "(Next.js loads it automatically; standalone scripts need " +
        "--env-file=.env.local). Deployed: set DATABASE_URL in the hosting " +
        "provider's environment variables — .env.local is never uploaded."
    );
  }

  client = neon(url, { fullResults: true });
  return client;
}

/** Tagged template: sql`SELECT ${x}` -> { rows, fields, rowCount, command } */
export function sql(strings, ...values) {
  return connect()(strings, ...values);
}

/** Non-template form, for DDL and dynamically built statements. */
sql.query = (text, params) => connect().query(text, params);

/** Batched statements in a single non-interactive transaction. */
sql.transaction = (...args) => connect().transaction(...args);
