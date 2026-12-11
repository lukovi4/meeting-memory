// npm run db:dedup (in app/): merges recordings of the same meeting into one meeting
// and sends "Possibly the same meeting" prompts to people who can see both recordings.
//
//   npm run db:dedup                     merge; people's answers are kept, a rerun changes nothing
//   npm run db:dedup -- --from-scratch   from scratch (for checks): every recording gets its own
//                                        meeting again and answered duplicate prompts are wiped
//   npm run db:dedup -- --verbose        also every pair that reached text comparison, with reasons
//   npm run db:dedup -- --distribution   only show the similarity distribution over all pairs and
//                                        the threshold margins; the database is not changed
//
// Writes recordings.meeting_id, meetings and is_same_meeting questions; access is not
// touched. Reads only the database. Access must be computed first
// (npm run db:compute-access): a prompt goes to whoever can see both recordings.

import { forgetDedup, runDedup } from "../src/lib/dedup/compute";
import { createDbClient } from "../src/lib/db";
import { loadLabels } from "./lib/access-report";
import { allPairShares, dedupTotals, fmt, histogram, margin, STEP_LABEL, VERDICT_LABEL } from "./lib/dedup-report";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const fromScratch = argv.includes("--from-scratch");
  const verbose = argv.includes("--verbose");
  const distribution = argv.includes("--distribution");
  const db = createDbClient();
  await db.connect();
  try {
    const labels = await loadLabels(db);
    const rec = (id: number) => labels.recording.get(id) ?? `recording ${id}`;
    const who = (id: number) => labels.employee.get(id) ?? `employee ${id}`;

    if (distribution) {
      const { pairs, thresholds } = await allPairShares(db);
      const all = pairs.map((p) => p.share);
      const reach = pairs.filter((p) => p.reachesText);
      console.log("Text similarity: share of adjacent word pairs of the shorter recording found in the longer one.");
      console.log(`\nAll recording pairs: ${pairs.length}`);
      for (const l of histogram(all)) console.log(`  ${l}`);
      console.log(`\nPairs the merge compares by text (neither time nor people say "no"): ${reach.length}`);
      for (const l of histogram(reach.map((p) => p.share))) console.log(`  ${l}`);
      const byShare = [...pairs].sort((x, y) => y.share - x.share);
      const above = byShare.filter((x) => x.share >= thresholds.hint).length;
      console.log(`\nPairs at or above the prompt threshold (${above}) and the ten nearest below it:`);
      for (const p of byShare.slice(0, above + 10)) {
        console.log(
          `  ${rec(p.a)}–${rec(p.b)}  ${fmt(p.share)}  time: ${STEP_LABEL[p.time]}, people: ${STEP_LABEL[p.people]}` +
            `  → ${p.reachesText ? VERDICT_LABEL[p.verdict] : "separate (time or people)"}`,
        );
      }
      console.log(`\nThresholds: auto-merge from ${thresholds.merge}; prompt from ${thresholds.hint} to ${thresholds.merge}; below that, separate meetings.`);
      for (const [name, t] of [
        ["merge threshold", thresholds.merge],
        ["prompt threshold", thresholds.hint],
      ] as const) {
        console.log(`  ${name} ${t}: all pairs — ${margin(all, t)}`);
        console.log(`  ${name} ${t}: compared by text — ${margin(reach.map((p) => p.share), t)}`);
      }
      return;
    }

    const computed = await db.query<{ n: string }>("SELECT count(*) AS n FROM mm.recording_access");
    if (Number(computed.rows[0].n) === 0) {
      throw new Error("access is not computed: run npm run db:compute-access first (a prompt goes to whoever can see both recordings)");
    }
    await db.query("BEGIN");
    if (fromScratch) {
      const f = await forgetDedup(db);
      console.log(
        `From scratch: duplicate prompts (with answers) wiped, every recording has its own meeting ` +
          `(recordings reassigned ${f.reassigned}, meetings created ${f.created}).`,
      );
    }
    const s = await runDedup(db);
    await db.query("COMMIT");

    console.log(`Thresholds: auto-merge from ${s.thresholds.merge}; prompt from ${s.thresholds.hint}.`);
    if (verbose) {
      console.log("Pairs that reached text comparison:");
      for (const c of [...s.compared].sort((x, y) => (y.text?.share ?? 0) - (x.text?.share ?? 0))) {
        if (c.verdict === "separate" && (c.text?.share ?? 0) < 0.3) continue;
        console.log(`  ${rec(c.a)}–${rec(c.b)}  ${VERDICT_LABEL[c.verdict]}: ${c.why}`);
      }
      console.log("  (pairs with text similarity below 0.30 are not shown)");
    }
    console.log(`Merged by the rules: ${s.autoMerged.length}`);
    for (const c of s.autoMerged) console.log(`  ${rec(c.a)} + ${rec(c.b)}  ${c.why}`);
    if (s.humanMerged.length) {
      console.log(`Merged by a "yes" answer: ${s.humanMerged.length}`);
      for (const [a, b] of s.humanMerged) console.log(`  ${rec(a)} + ${rec(b)}`);
    }
    if (s.keptApartByAnswer.length) {
      console.log(`The rules would merge, but a person answered "no": ${s.keptApartByAnswer.length}`);
      for (const c of s.keptApartByAnswer) console.log(`  ${rec(c.a)} and ${rec(c.b)}`);
    }
    console.log(`"Possibly the same meeting" prompts: ${s.hints.length}`);
    for (const h of s.hints) {
      const state =
        h.human === "yes" ? "answered yes — merged" : h.human === "no" ? "answered no — kept apart" : `asked: ${h.askedEmployeeIds.map(who).join(", ") || "nobody"}`;
      console.log(`  ${rec(h.check.a)}–${rec(h.check.b)}  ${state}; ${h.check.why}`);
    }
    if (verbose) {
      console.log("Meetings with several recordings:");
      for (const g of s.groups.filter((x) => x.recordingIds.length > 1)) {
        console.log(`  ${g.recordingIds.map(rec).join(" + ")}, primary ${rec(g.primary)}`);
      }
    }
    for (const w of s.warnings) console.log(`Warning: ${w}`);
    const c = s.changes;
    console.log(
      `Recordings: ${s.recordings}, meetings: ${s.meetings}. Changed: recordings reassigned ${c.reassigned}, ` +
        `meetings created ${c.created}, primary recording changed ${c.primaryChanged}, empty meetings removed ${c.deleted}; ` +
        `new questions ${s.questionsAdded}`,
    );
    for (const line of await dedupTotals(db)) console.log(line);
  } catch (e) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    await db.end().catch(() => undefined);
  }
}

main().catch((e: unknown) => {
  console.error("Failed to merge duplicates:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
