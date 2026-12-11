// npm run fixtures:answer-questions (in app/): test fixture step. Records people's answers to
// access questions and duplicate prompts ("Is this the same meeting?") as scripted in
// the reference (scripted_answer in tests/fixtures/expected.json); questions with a null
// answer stay unanswered. Access answers go through applyAnswer (record the answer and
// recompute that recording), duplicate answers through applySameMeetingAnswer (record
// the answer and merge or split the pair).
//
//   npm run fixtures:answer-questions              record the scripted answers
//   npm run fixtures:answer-questions -- --reset   return the database to "no answers yet"
//
// Access must be computed (npm run db:compute-access) and duplicates merged
// (npm run db:dedup) first: the duplicate prompts are created by the merge.

import { applyAnswer, resetAnswers } from "../src/lib/access/answers";
import { applySameMeetingAnswer, resetSameMeetingAnswers } from "../src/lib/dedup/answers";
import { createDbClient } from "../src/lib/db";
import { accessTotals, loadLabels } from "../scripts/lib/access-report";
import { applyScriptedAnswers, readExpected } from "./lib/access-expected";
import { applyScriptedSameMeetingAnswers } from "./lib/dedup-expected";
import { dedupTotals } from "../scripts/lib/dedup-report";

async function main(): Promise<void> {
  const reset = process.argv.slice(2).includes("--reset");
  const db = createDbClient();
  await db.connect();
  try {
    const computed = await db.query<{ n: string }>("SELECT count(*) AS n FROM mm.recording_access");
    if (Number(computed.rows[0].n) === 0) throw new Error("access is not computed: run npm run db:compute-access first");
    await db.query("BEGIN");
    if (reset) {
      const r = await resetAnswers(db);
      const d = await resetSameMeetingAnswers(db);
      await db.query("COMMIT");
      console.log(
        `Answers wiped: ${r.answers}, manual grants from answers deleted: ${r.grants}. ` +
          "Affected recordings recomputed as before the answers.",
      );
      console.log(
        `Duplicate prompt answers wiped: ${d.answers}, "these are different meetings" reports deleted: ${d.reports}. ` +
          "Merge recomputed.",
      );
    } else {
      const labels = await loadLabels(db);
      const plan = readExpected();
      const res = await applyScriptedAnswers(db, plan, async (qid, answer) => {
        const a = await applyAnswer(db, qid, answer);
        const d = a.recompute?.decision;
        const groups = d?.groups.length
          ? d.groups.map((g) => (g.vacancyId !== null ? `vacancy ${labels.vacancy.get(g.vacancyId)}` : g.groupName)).join(", ")
          : "—";
        const grant = { created: "manual grant created", revoked: "manual grant revoked", kept: "manual grant already existed", refused: a.note ?? "", none: "" }[a.grant];
        return `rule ${d?.ruleNo}, groups: ${groups}${grant ? `; ${grant}` : ""}`;
      });
      const dedup = await applyScriptedSameMeetingAnswers(db, plan, async (qid, answer) => {
        const a = await applySameMeetingAnswer(db, qid, answer);
        return a.together ? "recordings merged into one meeting" : "recordings kept apart";
      });
      await db.query("COMMIT");
      for (const l of res.lines) console.log(`  ${l}`);
      for (const m of res.missing) console.log(`  NOT IN DB: ${m} — answer not recorded`);
      console.log(
        `Answers recorded: ${res.applied}, already present: ${res.already}, ` +
          `unanswered in the script: ${res.noAnswer}, questions missing from the db: ${res.missing.length}`,
      );
      for (const l of dedup.lines) console.log(`  ${l}`);
      for (const m of dedup.missing) console.log(`  NOT IN DB: ${m} — the merge did not create this prompt, answer not recorded`);
      console.log(
        `Duplicate prompt answers recorded: ${dedup.applied}, already present: ${dedup.already}, ` +
          `unanswered in the script: ${dedup.noAnswer}, questions missing from the db: ${dedup.missing.length}`,
      );
      if (res.missing.length || dedup.missing.length) process.exitCode = 1;
    }
    for (const line of await accessTotals(db)) console.log(line);
    for (const line of await dedupTotals(db)) console.log(line);
  } catch (e) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    await db.end().catch(() => undefined);
  }
}

main().catch((e: unknown) => {
  console.error("Failed to record answers:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
