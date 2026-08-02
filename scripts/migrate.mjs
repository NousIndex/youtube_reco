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

/**
 * Split SQL on statement-terminating semicolons only.
 *
 * Naive splitting on /;\s*$/m is wrong in a way that corrupts silently: a
 * semicolon inside a `--` comment cuts a CREATE TABLE in half and the halves
 * fail with errors that point nowhere near the real cause. Prose semicolons
 * are common in comments, so this walks the text and skips over comments,
 * quoted strings, quoted identifiers and dollar-quoted blocks.
 */
function splitStatements(text) {
  const out = [];
  let buf = "";
  let i = 0;

  while (i < text.length) {
    const c = text[i];
    const pair = text.slice(i, i + 2);

    if (pair === "--") {
      const nl = text.indexOf("\n", i);
      const end = nl === -1 ? text.length : nl;
      buf += text.slice(i, end);
      i = end;
      continue;
    }

    if (pair === "/*") {
      const close = text.indexOf("*/", i + 2);
      const end = close === -1 ? text.length : close + 2;
      buf += text.slice(i, end);
      i = end;
      continue;
    }

    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === c && text[j + 1] === c) {
          j += 2; // escaped quote
          continue;
        }
        if (text[j] === c) {
          j += 1;
          break;
        }
        j += 1;
      }
      buf += text.slice(i, j);
      i = j;
      continue;
    }

    if (c === "$") {
      const tag = /^\$[A-Za-z_0-9]*\$/.exec(text.slice(i))?.[0];
      if (tag) {
        const close = text.indexOf(tag, i + tag.length);
        const end = close === -1 ? text.length : close + tag.length;
        buf += text.slice(i, end);
        i = end;
        continue;
      }
    }

    if (c === ";") {
      out.push(buf);
      buf = "";
      i += 1;
      continue;
    }

    buf += c;
    i += 1;
  }
  out.push(buf);

  return out.map((s) => s.trim()).filter((s) => s && !isOnlyComments(s));
}

/** True when a chunk is nothing but comments and whitespace. */
function isOnlyComments(chunk) {
  return (
    chunk
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/--[^\n]*/g, " ")
      .trim().length === 0
  );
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
