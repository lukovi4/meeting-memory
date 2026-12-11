// npm run db:compute-access (in app/): computes each recording's access under the
// four access rules and its client links.
//
//   npm run db:compute-access                    recompute; locked rules 1 and 2, people's
//                                                answers and manual grants are kept
//   npm run db:compute-access -- --from-scratch  compute from scratch (for checks): wipe
//                                                computed access, answered access questions
//                                                and manual grants
//   npm run db:compute-access -- --verbose       one line plus the reasoning per recording
//
// Writes recording_access, recording_groups, recording_companies and new rows in
// questions. Reads only the database. A rerun changes nothing.

import { computeAccess, forgetAccess } from "../src/lib/access/compute";
import type { Decision } from "../src/lib/access/rules";
import { createDbClient } from "../src/lib/db";
import { accessTotals, type Labels, loadLabels } from "./lib/access-report";

function describe(d: Decision, l: Labels): string {
  const groups = d.groups.length
    ? d.groups
        .map((g) => (g.vacancyId !== null ? `hiring team "${l.vacancy.get(g.vacancyId)}"` : g.groupName))
        .join(", ")
    : "—";
  const companies = d.companies.length
    ? d.companies.map((c) => `${l.company.get(c.companyId)} (${c.matchedBy})`).join(", ")
    : "—";
  const questions = d.questions.length
    ? d.questions
        .map((q) => {
          const about = [
            q.companyId !== null ? l.company.get(q.companyId) : null,
            q.candidateId !== null ? l.candidate.get(q.candidateId) : null,
            q.vacancyId !== null ? `"${l.vacancy.get(q.vacancyId)}"` : null,
          ].filter(Boolean);
          return `${q.kind} → ${l.employee.get(q.askedEmployeeId)}${about.length ? ` (${about.join(", ")})` : ""}`;
        })
        .join("; ")
    : "—";
  return `rule ${d.ruleNo}${d.locked ? " (locked)" : ""}, always visible to: ${d.baseAudience}; groups: ${groups}; clients: ${companies}; questions: ${questions}`;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const fromScratch = argv.includes("--from-scratch");
  const verbose = argv.includes("--verbose");
  const db = createDbClient();
  await db.connect();
  try {
    await db.query("BEGIN");
    if (fromScratch) {
      await forgetAccess(db);
      console.log("From scratch: computed access, access questions (with answers) and manual grants wiped.");
    }
    const s = await computeAccess(db, { ignoreLocks: fromScratch });
    await db.query("COMMIT");

    const labels = await loadLabels(db);
    const rows = [...s.results].sort((a, b) =>
      (labels.recording.get(a.recordingId) ?? "").localeCompare(labels.recording.get(b.recordingId) ?? ""),
    );
    for (const r of rows) {
      if (!verbose && !r.changed) continue;
      console.log(`  ${labels.recording.get(r.recordingId)}  ${describe(r.decision, labels)}`);
      if (verbose) for (const w of r.decision.why) console.log(`         ${w}`);
    }
    for (const w of s.warnings) console.log(`Warning: ${w}`);
    console.log(
      `Recordings: ${s.recordings}, changed: ${s.changed}, new questions: ${s.questionsAdded}, ` +
        `locked by an earlier run (rules 1–2): ${s.locked}`,
    );
    for (const line of await accessTotals(db)) console.log(line);
  } catch (e) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    await db.end().catch(() => undefined);
  }
}

main().catch((e: unknown) => {
  console.error("Failed to compute access:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
