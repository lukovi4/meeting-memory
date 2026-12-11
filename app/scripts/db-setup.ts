// npm run db:setup (in app/): recreates schema mm from app/db/schema.sql and sets up
// the chat's database user, which can only read tables in mm.
//
// Drops and recreates only schema mm (its data is lost; npm run db:load-lists loads
// the lists again) and touches nothing else. Safe to rerun. Passwords are never printed.

import fs from "node:fs";
import path from "node:path";

import { escapeIdentifier, escapeLiteral } from "pg";

import { CHAT_DATABASE_URL, DATABASE_URL, PROJECT_ROOT } from "../src/lib/config";
import { createDbClient } from "../src/lib/db";

const SCHEMA_FILE = path.join(PROJECT_ROOT, "app", "db", "schema.sql");

type DbAddress = { user: string; password: string; hostPort: string; database: string };

function parseUrl(name: string, url: string): DbAddress {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`${name} does not look like a database URL`);
  }
  return {
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    hostPort: `${u.hostname}:${u.port || "5432"}`,
    database: decodeURIComponent(u.pathname.replace(/^\//, "")),
  };
}

async function main(): Promise<void> {
  const sql = fs.readFileSync(SCHEMA_FILE, "utf8");
  const owner = parseUrl("DATABASE_URL", DATABASE_URL);
  const chat = parseUrl("CHAT_DATABASE_URL", CHAT_DATABASE_URL);
  if (!chat.user || !chat.password) {
    throw new Error("CHAT_DATABASE_URL needs a user name and password");
  }
  if (chat.user === owner.user) {
    throw new Error("CHAT_DATABASE_URL has the same user as DATABASE_URL: a separate user is required");
  }
  if (chat.hostPort !== owner.hostPort || chat.database !== owner.database) {
    throw new Error("CHAT_DATABASE_URL must point to the same database as DATABASE_URL");
  }

  const db = createDbClient();
  await db.connect();
  try {
    await db.query("BEGIN");
    await db.query("DROP SCHEMA IF EXISTS mm CASCADE");
    await db.query(sql);

    const role = await db.query<{ rolsuper: boolean }>(
      "SELECT rolsuper FROM pg_roles WHERE rolname = $1",
      [chat.user],
    );
    if (role.rows[0]?.rolsuper) {
      throw new Error(`user ${chat.user} is a superuser and cannot be used for the chat`);
    }
    const existed = role.rowCount === 1;
    const attrs =
      `LOGIN PASSWORD ${escapeLiteral(chat.password)} ` +
      "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS";
    const ident = escapeIdentifier(chat.user);
    await db.query(existed ? `ALTER ROLE ${ident} ${attrs}` : `CREATE ROLE ${ident} ${attrs}`);
    // Read-only grants. The schema is new, so no earlier grants on it survive.
    await db.query(`GRANT USAGE ON SCHEMA mm TO ${ident}`);
    await db.query(`GRANT SELECT ON ALL TABLES IN SCHEMA mm TO ${ident}`);
    await db.query("COMMIT");

    const counts = await db.query<{ tables: string; columns: string; fks: string }>(
      `SELECT
         (SELECT count(*) FROM pg_tables WHERE schemaname = 'mm') AS tables,
         (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'mm') AS columns,
         (SELECT count(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
           WHERE n.nspname = 'mm' AND c.contype = 'f') AS fks`,
    );
    const c = counts.rows[0];
    console.log("Schema mm recreated from app/db/schema.sql");
    console.log(`  tables: ${c.tables}, columns: ${c.columns}, foreign keys: ${c.fks}`);
    console.log(
      `Chat user: ${chat.user} — ${
        existed ? "already existed, password and grants updated" : "created"
      }`,
    );
    console.log("  can: read tables in schema mm; cannot: modify, delete, create");

    console.log(
      "Next, in order: db:load-lists → db:load-recordings → db:extract-statements (calls Claude, ≈ $0.2) → " +
        "db:compute-access → db:dedup → fixtures:answer-questions → db:build-fragments (fragments and Voyage embeddings)",
    );
  } catch (e) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    await db.end().catch(() => undefined);
  }
}

main().catch((e: unknown) => {
  console.error("Failed to create schema mm:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
