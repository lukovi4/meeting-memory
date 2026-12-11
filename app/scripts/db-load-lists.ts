// npm run db:load-lists (in app/): loads the company's lists from data/world/*.json
// into the company-data tables and the rule settings.
//
// Rows are upserted by the source system's key, so a rerun changes nothing. A row
// missing from the export is not deleted but marked as removed. Everything runs in
// one transaction: on error the database stays as it was.

import path from "node:path";

import { PROJECT_ROOT } from "../src/lib/config";
import { createDbClient } from "../src/lib/db";
import { loadLists, type TableStats } from "../src/lib/db/load-lists";
import { readWorld, WORLD_DIR } from "../src/lib/db/world";

function table(stats: TableStats[]): string[] {
  const head = [
    "table",
    "in export",
    "inserted",
    "updated",
    "unchanged",
    "marked removed",
    "deleted",
    "total in db",
    "of them removed",
  ];
  const rows = stats.map((s) => [
    s.table,
    String(s.inUpload),
    String(s.inserted),
    String(s.updated),
    String(s.unchanged),
    s.removedTotal === null ? "—" : String(s.markedRemoved),
    s.removedTotal === null ? String(s.deleted) : "—",
    String(s.total),
    s.removedTotal === null ? "—" : String(s.removedTotal),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmt = (r: string[]) =>
    "  " + r.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("  ");
  return [fmt(head), ...rows.map(fmt)];
}

async function main(): Promise<void> {
  const world = readWorld();
  const db = createDbClient();
  await db.connect();
  try {
    const mm = await db.query<{ found: boolean }>(
      "SELECT to_regnamespace('mm') IS NOT NULL AS found",
    );
    if (!mm.rows[0].found) throw new Error("schema mm does not exist, run npm run db:setup first");

    await db.query("BEGIN");
    const stats = await loadLists(db, world);
    await db.query("COMMIT");

    console.log(
      `Lists loaded from ${path.relative(PROJECT_ROOT, WORLD_DIR)}/` +
        (world.asOf ? ` (as of ${world.asOf})` : ""),
    );
    for (const line of table(stats)) console.log(line);
    const changed = stats.reduce(
      (n, s) => n + s.inserted + s.updated + s.markedRemoved + s.deleted,
      0,
    );
    console.log(changed === 0 ? "No changes" : `Rows changed: ${changed}`);
    console.log("Not loaded (no place for it in the schema):");
    for (const line of world.skipped) console.log(`  ${line}`);
  } catch (e) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    await db.end().catch(() => undefined);
  }
}

main().catch((e: unknown) => {
  console.error("Failed to load lists:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
