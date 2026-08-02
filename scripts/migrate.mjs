/**
 * Minimal forward-only migration runner.
 *
 * Applied filenames are recorded in schema_migrations, so re-running is a
 * no-op. Statements are split on semicolons at end-of-line, which is fine for
 * plain DDL but would break on a function body containing `;` — if this ever
 * needs to apply a PL/pgSQL block, switch to $$-aware splitting rather than
 * quietly trusting this.
 *
 *   npm run migrate
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "../src/lib/db.js";

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "migrations"
);

function splitStatements(text) {
  return text
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^(--[^\n]*\s*)+$/.test(s));
}

async function main() {
  await sql.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const { rows: done } = await sql.query("SELECT name FROM schema_migrations");
  const applied = new Set(done.map((r) => r.name));

  const files = (await readdir(MIGRATIONS_DIR))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  let ran = 0;
  for (const file of files) {
    if (applied.has(file)) {
      console.log(`  skip  ${file}`);
      continue;
    }

    const body = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
    for (const statement of splitStatements(body)) {
      await sql.query(statement);
    }
    await sql.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);

    console.log(`  apply ${file}`);
    ran += 1;
  }

  console.log(ran === 0 ? "\nUp to date." : `\nApplied ${ran} migration(s).`);
}

main().catch((err) => {
  console.error("\nMigration failed:", err.message);
  process.exit(1);
});
