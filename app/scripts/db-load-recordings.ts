// npm run db:load-recordings (in app/): loads meeting recordings from data/recordings/
// into schema mm: the raw file as is, the normalized recording, participants, turns
// and a meeting (one per recording until dedup merges them).
//
//   npm run db:load-recordings                       every recording in manifest.json
//   npm run db:load-recordings -- --only R091 R092   only these recordings
//   npm run db:load-recordings -- --dir <folder>     recordings from another folder (for checks)
//   npm run db:load-recordings -- --verbose          one line per recording
//
// Reads only the recording files and the lists in the database (never the expected
// answers in tests/fixtures). A rerun changes nothing. A recording that fails to parse stays in
// raw_recordings with the reason in the summary, and the exit code is 1.

import path from "node:path";

import { createDbClient } from "../src/lib/db";
import { type EntryResult, loadRecordings } from "../src/lib/ingest/load";
import {
  argList,
  argValue,
  readManifest,
  RECORDINGS_DIR,
  selectEntries,
  shown,
} from "../src/lib/ingest/manifest";
import { KIND_LABEL } from "../src/lib/ingest/transcript";

const STATUS: Record<EntryResult["status"], string> = {
  added: "added",
  updated: "updated",
  unchanged: "unchanged",
  failed: "NOT PARSED",
};

function line(r: EntryResult): string {
  const head = `  ${r.id}  ${r.tool.padEnd(5)} ${r.format.padEnd(4)} ${(r.kind ? KIND_LABEL[r.kind] : "—").padEnd(15)}`;
  if (r.status === "failed") return `${head} ${STATUS.failed}: ${r.reason}`;
  const l = r.linked;
  const who = `participants ${r.participants} ${r.fromList ? "from list" : "from text"}`;
  const links = `empl. ${l.employee}, cont. ${l.contact}, cand. ${l.candidate}`;
  const org = r.organizerEmail === null ? "none" : r.organizerFound ? "employee" : "not found";
  return (
    `${head} ${who} (${links}), turns ${r.turns}, organizer: ${org}` +
    `${r.hasTime ? "" : ", no timestamps"} — ${STATUS[r.status]}` +
    (r.reason ? `: ${r.reason}` : "")
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const dir = path.resolve(argValue(argv, "--dir") ?? RECORDINGS_DIR);
  const only = argList(argv, "--only");
  const verbose = argv.includes("--verbose");
  const all = readManifest(dir);
  const entries = selectEntries(all, only);

  const db = createDbClient();
  await db.connect();
  try {
    const mm = await db.query<{ found: boolean }>(
      "SELECT to_regnamespace('mm') IS NOT NULL AS found",
    );
    if (!mm.rows[0].found) throw new Error("schema mm does not exist, run npm run db:setup first");
    const emp = await db.query<{ n: string }>("SELECT count(*) AS n FROM mm.employees");
    if (Number(emp.rows[0].n) === 0) {
      console.log("Warning: lists are not loaded (npm run db:load-lists), participants will not be linked to people");
    }

    console.log(
      `Recordings from ${shown(dir)}/: ${all.length} in manifest.json, ` +
        `selected ${entries.length}${only.length ? " (--only)" : ""}`,
    );
    const results = await loadRecordings(db, dir, entries, "transaction");

    const detailed = verbose || results.length <= 20;
    for (const r of results) {
      if (detailed || r.status === "failed" || r.status === "updated") console.log(line(r));
      for (const w of r.warnings) console.log(`         warning: ${w}`);
    }

    const count = (s: EntryResult["status"]) => results.filter((r) => r.status === s).length;
    const kinds = new Map<string, number>();
    for (const r of results) {
      const k = r.kind ? KIND_LABEL[r.kind] : "unknown";
      kinds.set(k, (kinds.get(k) ?? 0) + 1);
    }
    console.log(`File kinds: ${[...kinds].map(([k, n]) => `${k} ${n}`).join(", ")}`);
    console.log(
      `Raw recordings: new ${results.filter((r) => r.raw === "new").length}, ` +
        `already present ${results.filter((r) => r.raw === "existing").length}, ` +
        `not stored ${results.filter((r) => r.raw === null).length}`,
    );
    console.log(
      `Recordings: added ${count("added")}, updated ${count("updated")}, ` +
        `unchanged ${count("unchanged")}, not parsed ${count("failed")}`,
    );
    const totals = await db.query<Record<string, string>>(
      `SELECT (SELECT count(*) FROM mm.raw_recordings) AS raw,
              (SELECT count(*) FROM mm.recordings) AS recordings,
              (SELECT count(*) FROM mm.meetings) AS meetings,
              (SELECT count(*) FROM mm.participants) AS participants,
              (SELECT count(*) FROM mm.turns) AS turns`,
    );
    const t = totals.rows[0];
    console.log(
      `Database totals: raw recordings ${t.raw}, recordings ${t.recordings}, meetings ${t.meetings}, ` +
        `participants ${t.participants}, turns ${t.turns}`,
    );
    if (count("failed")) {
      console.log("Not parsed:");
      for (const r of results.filter((x) => x.status === "failed")) {
        console.log(`  ${r.id}: ${r.reason}`);
      }
      process.exitCode = 1;
    }
  } finally {
    await db.end().catch(() => undefined);
  }
}

main().catch((e: unknown) => {
  console.error("Failed to load recordings:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
