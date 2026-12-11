// npm run test:dedup (in app/): checks the duplicate merge against the reference.
//
//   npm run test:dedup              check both states
//   npm run test:dedup -- --verbose  every mismatch and every recording, untruncated
//
// Reads the reference (tests/fixtures/expected.json: the dedup field and is_same_meeting
// questions) and compares it with the database. Everything runs in one transaction that
// is rolled back at the end, so the database is left as it was.
//
// 1. Access and merge computed from scratch → the "before answers" state. For each of
//    the 125 recordings: which recording it is merged with, how (auto / awaiting a prompt
//    answer / separate), whether it is primary, and duplicate prompts (to whom, about
//    which pair). Key numbers: different meetings merged (the worst error), missed copies,
//    meeting count, separate_from pairs.
// 2. A rerun changes nothing. Guard cases: a pair answered "no" is never auto-merged, a
//    hidden primary recording does not hide the meeting when a copy is visible, recomputing
//    access from scratch keeps the duplicate prompts.
// 3. Scripted answers (access first, then duplicates) → the "after answers" state. A
//    recompute keeps them; "these are different meetings" unlinks a pair; resetting the
//    answers restores state 1.
// 4. In both states the merge leaves access unchanged (the employee × recording table and
//    the access tables); "meetings an employee sees" equals "at least one recording of the
//    meeting is visible" and never returns hidden recordings.
// Exit code 0 only if everything matches.

import fs from "node:fs";
import path from "node:path";

import type { ClientBase } from "pg";

import { applyAnswer } from "../src/lib/access/answers";
import { computeAccess, forgetAccess } from "../src/lib/access/compute";
import { visibleRecordingIds } from "../src/lib/access/visibility";
import { PROJECT_ROOT } from "../src/lib/config";
import { createDbClient } from "../src/lib/db";
import { readWorld, type World } from "../src/lib/db/world";
import { applySameMeetingAnswer, reportDifferentMeetings, resetSameMeetingAnswers } from "../src/lib/dedup/answers";
import { changedCount, forgetDedup, runDedup } from "../src/lib/dedup/compute";
import { HINT_THRESHOLD_KEY, MERGE_THRESHOLD_KEY, pairKey, SAME_MEETING } from "../src/lib/dedup/data";
import { visibleMeetings } from "../src/lib/dedup/meetings";
import { applyScriptedAnswers, readExpected, recordingIdsByName } from "./lib/access-expected";
import {
  applyScriptedSameMeetingAnswers,
  isSameMeetingQuestion,
  type PlanRecordingWithDedup,
  withDedup,
} from "./lib/dedup-expected";
import { allPairShares, dedupTotals, fmt, margin } from "../scripts/lib/dedup-report";

const VERBOSE = process.argv.slice(2).includes("--verbose");

// ───────── output ─────────

let total = 0;
let failed = 0;

function section(title: string): void {
  console.log(`\n${title}`);
}

function check(pass: boolean, text: string, details: string[] = []): boolean {
  total++;
  if (!pass) failed++;
  console.log(`  ${pass ? "OK   " : "ERROR"} ${text}`);
  const shown = VERBOSE ? details : details.slice(0, 12);
  for (const d of shown) console.log(`         ${d}`);
  if (details.length > shown.length) console.log(`         … and ${details.length - shown.length} more`);
  return pass;
}

function info(text: string): void {
  console.log(`  ·      ${text}`);
}

const show = (xs: string[]) => (xs.length ? xs.join(", ") : "—");
const sorted = (xs: Iterable<string>) => [...xs].sort();

// ───────── merge snapshot ─────────

type Status = "auto-merged" | "merged by answer" | "awaiting prompt answer" | "kept apart by answer" | "separate";

type RecDedup = {
  /** Other recordings in the same meeting. */
  with: string[];
  status: Status;
  primary: boolean;
  /** Duplicate prompts stored on this recording: "→ email about pair R035[: answer]". */
  questions: string[];
};

type DedupSnap = {
  recs: Map<string, RecDedup>;
  /** Recording pairs in the same meeting: "R002|R003". */
  pairs: Set<string>;
  /** Meetings with several recordings: "R002+R003". */
  groups: string[];
  meetings: number;
};

const namePair = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

async function dedupSnapshot(db: ClientBase, nameOf: Map<number, string>): Promise<DedupSnap> {
  const recRows = (
    await db.query<{ id: string; meeting_id: string; primary_recording_id: string }>(
      `SELECT r.id, r.meeting_id, m.primary_recording_id
         FROM mm.recordings r JOIN mm.meetings m ON m.id = r.meeting_id`,
    )
  ).rows;
  const qRows = (
    await db.query<{ recording_id: string; other_recording_id: string | null; email: string; answer: string | null }>(
      `SELECT q.recording_id, q.other_recording_id, e.email, q.answer
         FROM mm.questions q JOIN mm.employees e ON e.id = q.asked_employee_id
        WHERE q.kind = $1 ORDER BY q.id`,
      [SAME_MEETING],
    )
  ).rows;
  const meetings = Number((await db.query<{ n: string }>("SELECT count(*) AS n FROM mm.meetings")).rows[0].n);

  const byMeeting = new Map<string, string[]>();
  for (const r of recRows) byMeeting.set(r.meeting_id, [...(byMeeting.get(r.meeting_id) ?? []), nameOf.get(Number(r.id)) as string]);
  const answers = new Map<string, (string | null)[]>();
  const questionsAt = new Map<string, string[]>();
  for (const q of qRows) {
    const a = nameOf.get(Number(q.recording_id)) as string;
    const b = q.other_recording_id === null ? "?" : (nameOf.get(Number(q.other_recording_id)) as string);
    const k = namePair(a, b);
    answers.set(k, [...(answers.get(k) ?? []), q.answer]);
    questionsAt.set(a, [...(questionsAt.get(a) ?? []), `→ ${q.email} about pair ${b}${q.answer ? `: ${q.answer}` : ""}`]);
  }
  const verdict = (k: string) => {
    const list = answers.get(k) ?? [];
    return list.includes("no") ? "no" : list.includes("yes") ? "yes" : list.length ? "pending" : null;
  };
  const pairs = new Set<string>();
  const groups: string[] = [];
  for (const members of byMeeting.values()) {
    members.sort();
    if (members.length > 1) groups.push(members.join("+"));
    for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) pairs.add(namePair(members[i], members[j]));
  }
  const recs = new Map<string, RecDedup>();
  for (const r of recRows) {
    const name = nameOf.get(Number(r.id)) as string;
    const others = (byMeeting.get(r.meeting_id) as string[]).filter((x) => x !== name);
    let status: Status = "separate";
    if (others.length) {
      status = others.some((o) => verdict(namePair(name, o)) === "yes") ? "merged by answer" : "auto-merged";
    } else {
      const mine = [...answers.keys()].filter((k) => k.split("|").includes(name)).map(verdict);
      if (mine.includes("no")) status = "kept apart by answer";
      else if (mine.includes("pending")) status = "awaiting prompt answer";
    }
    recs.set(name, {
      with: others.sort(),
      status,
      primary: r.primary_recording_id === r.id,
      questions: sorted(questionsAt.get(name) ?? []),
    });
  }
  return { recs, pairs, groups: groups.sort(), meetings };
}

// ───────── reference ─────────

type Stage = "before" | "after";

function expectedRec(r: PlanRecordingWithDedup, stage: Stage): RecDedup {
  const d = r.dedup;
  const questions = sorted(
    r.questions
      .filter(isSameMeetingQuestion)
      .map((q) => `→ ${q.to} about pair ${q.about.other_recording ?? "?"}${stage === "after" && q.scripted_answer ? `: ${q.scripted_answer}` : ""}`),
  );
  const alone = (status: Status): RecDedup => ({ with: [], status, primary: true, questions });
  if (d.expected === "auto_merge" && d.pair_with) {
    return { with: [d.pair_with], status: "auto-merged", primary: d.is_primary, questions };
  }
  if (d.expected === "hint_to_human" && d.pair_with) {
    if (stage === "after" && d.after_answer === "merged") {
      return { with: [d.pair_with], status: "merged by answer", primary: d.is_primary, questions };
    }
    if (stage === "after" && d.after_answer === "separate") return alone("kept apart by answer");
    return alone("awaiting prompt answer");
  }
  return alone("separate");
}

/** Recording pairs of the same meeting per the reference, in this state. */
function expectedPairs(plan: PlanRecordingWithDedup[], stage: Stage): Set<string> {
  const out = new Set<string>();
  for (const r of plan) {
    const d = r.dedup;
    if (!d.pair_with) continue;
    if (d.expected === "auto_merge" || (stage === "after" && d.expected === "hint_to_human" && d.after_answer === "merged")) {
      out.add(namePair(r.recording, d.pair_with));
    }
  }
  return out;
}

function groupsOf(names: string[], pairs: Set<string>): string[] {
  const parent = new Map(names.map((n) => [n, n]));
  const find = (x: string): string => {
    const p = parent.get(x) as string;
    return p === x ? x : find(p);
  };
  for (const p of pairs) {
    const [a, b] = p.split("|");
    parent.set(find(a), find(b));
  }
  const by = new Map<string, string[]>();
  for (const n of names) by.set(find(n), [...(by.get(find(n)) ?? []), n]);
  return [...by.values()].filter((g) => g.length > 1).map((g) => g.sort().join("+")).sort();
}

// ───────── comparison ─────────

type Diff = { rec: string; what: string; expected: string; db: string; why: string };

const FIELDS: { key: keyof RecDedup; label: string }[] = [
  { key: "with", label: "merged with" },
  { key: "status", label: "merge status" },
  { key: "primary", label: "primary recording of the meeting" },
  { key: "questions", label: "duplicate prompt (to whom, which pair)" },
];

const fieldText = (v: RecDedup[keyof RecDedup]) => (Array.isArray(v) ? show(v) : typeof v === "boolean" ? (v ? "yes" : "no") : v);

type StageResult = { diffs: Diff[]; wrongMerges: string[]; extraMerges: string[]; missed: string[]; meetingsDb: number; meetingsPlan: number };

function compareStage(stage: Stage, plan: PlanRecordingWithDedup[], snap: DedupSnap): StageResult {
  const title = stage === "before" ? "before answers" : "after scripted answers";
  const diffs: Diff[] = [];
  for (const f of FIELDS) {
    const bad: Diff[] = [];
    for (const r of plan) {
      const e = fieldText(expectedRec(r, stage)[f.key]);
      const got = snap.recs.get(r.recording);
      const g = got ? fieldText(got[f.key]) : "recording missing from the database";
      if (e !== g) bad.push({ rec: r.recording, what: f.label, expected: e, db: g, why: r.why });
    }
    check(
      bad.length === 0,
      `${title}: ${f.label} — ${plan.length - bad.length} of ${plan.length} match`,
      bad.map((d) => `${d.rec}: reference ${d.expected} | database ${d.db}`),
    );
    diffs.push(...bad);
  }

  const meetingOf = new Map(plan.map((r) => [r.recording, r.meeting]));
  const want = expectedPairs(plan, stage);
  const wrongMerges = [...snap.pairs].filter((p) => {
    const [a, b] = p.split("|");
    return meetingOf.get(a) !== meetingOf.get(b);
  });
  const extraMerges = [...snap.pairs].filter((p) => !want.has(p) && !wrongMerges.includes(p));
  const missed = [...want].filter((p) => !snap.pairs.has(p));
  check(wrongMerges.length === 0, `${title}: DIFFERENT MEETINGS MERGED (the worst error) — ${wrongMerges.length}`, wrongMerges.map((p) => p.replace("|", " + ")));
  check(
    extraMerges.length === 0,
    `${title}: merged automatically where the reference leaves the pair to a person — ${extraMerges.length}`,
    extraMerges.map((p) => p.replace("|", " + ")),
  );
  check(missed.length === 0, `${title}: missed copies (merged in the reference, not in the database) — ${missed.length}`, missed.map((p) => p.replace("|", " + ")));
  const planGroups = groupsOf(plan.map((r) => r.recording), want);
  const meetingsPlan = plan.length - [...planGroups].reduce((n, g) => n + g.split("+").length - 1, 0);
  check(snap.meetings === meetingsPlan, `${title}: meetings in the database ${snap.meetings}, in the reference ${meetingsPlan}`);
  const onlyDb = snap.groups.filter((g) => !planGroups.includes(g));
  const onlyPlan = planGroups.filter((g) => !snap.groups.includes(g));
  check(
    onlyDb.length === 0 && onlyPlan.length === 0,
    `${title}: multi-recording meetings match the reference (database ${snap.groups.length}, reference ${planGroups.length})`,
    [...onlyDb.map((g) => `only in the database: ${g}`), ...onlyPlan.map((g) => `only in the reference: ${g}`)],
  );
  const apart = new Set<string>();
  for (const r of plan) for (const s of r.dedup.separate_from) apart.add(namePair(r.recording, s));
  const glued = [...apart].filter((p) => snap.pairs.has(p));
  check(
    glued.length === 0,
    `${title}: separate_from recordings (overlap in time, must not merge) — ${apart.size - glued.length} of ${apart.size} pairs kept apart`,
    glued.map((p) => `merged: ${p.replace("|", " + ")}`),
  );
  return { diffs, wrongMerges, extraMerges, missed, meetingsDb: snap.meetings, meetingsPlan };
}

// ───────── access ─────────

async function accessFingerprint(db: ClientBase): Promise<string> {
  const res = await db.query<{ t: string; h: string }>(
    `SELECT 'recording_access' AS t, md5(coalesce(string_agg(x::text, '|' ORDER BY recording_id), '')) AS h FROM mm.recording_access x
     UNION ALL SELECT 'recording_groups', md5(coalesce(string_agg(x::text, '|' ORDER BY id), '')) FROM mm.recording_groups x
     UNION ALL SELECT 'recording_companies', md5(coalesce(string_agg(x::text, '|' ORDER BY recording_id, company_id), '')) FROM mm.recording_companies x
     UNION ALL SELECT 'manual_grants', md5(coalesce(string_agg(x::text, '|' ORDER BY id), '')) FROM mm.manual_grants x
     UNION ALL SELECT 'access questions', md5(coalesce(string_agg(x::text, '|' ORDER BY id), '')) FROM mm.questions x WHERE x.kind <> '${SAME_MEETING}'`,
  );
  return res.rows.map((r) => `${r.t}:${r.h}`).join(" ");
}

type Visibility = Map<string, Set<number>>;

async function visibility(db: ClientBase): Promise<Visibility> {
  const out: Visibility = new Map();
  for (const e of (await db.query<{ id: string; email: string }>("SELECT id, email FROM mm.employees WHERE removed_at IS NULL ORDER BY id")).rows) {
    out.set(e.email, new Set(await visibleRecordingIds(db, Number(e.id))));
  }
  return out;
}

function visibilityDiff(a: Visibility, b: Visibility, nameOf: Map<number, string>): string[] {
  const out: string[] = [];
  for (const [email, set] of a) {
    const other = b.get(email) ?? new Set<number>();
    const lost = [...set].filter((x) => !other.has(x)).map((x) => nameOf.get(x) as string);
    const gained = [...other].filter((x) => !set.has(x)).map((x) => nameOf.get(x) as string);
    if (lost.length || gained.length) out.push(`${email}: now sees ${show(gained)}; no longer sees ${show(lost)}`);
  }
  return out;
}

async function checkAccessUnchanged(
  db: ClientBase,
  what: string,
  before: { fp: string; vis: Visibility },
  nameOf: Map<number, string>,
): Promise<void> {
  const fp = await accessFingerprint(db);
  const vis = await visibility(db);
  const diff = visibilityDiff(before.vis, vis, nameOf);
  const cells = [...before.vis.values()].length * nameOf.size;
  check(fp === before.fp, `${what}: access tables (recording_access, recording_groups, recording_companies, manual_grants, access questions) unchanged`);
  check(diff.length === 0, `${what}: employee × recording table (${cells} cells) unchanged`, diff);
}

// ───────── meetings an employee sees ─────────

async function checkVisibleMeetings(db: ClientBase, title: string, nameOf: Map<number, string>): Promise<void> {
  const recRows = (
    await db.query<{ id: string; meeting_id: string; primary_recording_id: string }>(
      "SELECT r.id, r.meeting_id, m.primary_recording_id FROM mm.recordings r JOIN mm.meetings m ON m.id = r.meeting_id",
    )
  ).rows;
  const meetingOf = new Map(recRows.map((r) => [Number(r.id), Number(r.meeting_id)]));
  const primaryOf = new Map(recRows.map((r) => [Number(r.meeting_id), Number(r.primary_recording_id)]));
  const meetings = [...new Set(meetingOf.values())];
  const emps = (await db.query<{ id: string; email: string }>("SELECT id, email FROM mm.employees WHERE removed_at IS NULL ORDER BY id")).rows;
  const bad: string[] = [];
  const leaks: string[] = [];
  let cells = 0;
  let viaCopy = 0;
  let partial = 0;
  for (const e of emps) {
    const vis = new Set(await visibleRecordingIds(db, Number(e.id)));
    const got = new Map((await visibleMeetings(db, Number(e.id))).map((m) => [m.meetingId, m]));
    for (const m of meetings) {
      cells++;
      const open = [...meetingOf].filter(([r, mm]) => mm === m && vis.has(r)).map(([r]) => r).sort((x, y) => x - y);
      const all = [...meetingOf].filter(([, mm]) => mm === m).length;
      const g = got.get(m);
      if (!open.length) {
        if (g) bad.push(`${e.email}: meeting ${m} shown although no recording is visible`);
        continue;
      }
      if (!g) {
        bad.push(`${e.email}: meeting ${m} not shown although recording ${open.map((r) => nameOf.get(r)).join(", ")} is visible`);
        continue;
      }
      const shownVia = open.includes(primaryOf.get(m) as number) ? (primaryOf.get(m) as number) : open[0];
      if (g.recordingId !== shownVia) bad.push(`${e.email}: meeting ${m} shown via ${nameOf.get(g.recordingId)}, expected ${nameOf.get(shownVia)}`);
      if (g.recordingIds.join(",") !== open.join(",")) bad.push(`${e.email}: meeting ${m}: recordings ${g.recordingIds.map((r) => nameOf.get(r)).join(", ")}, visible ${open.map((r) => nameOf.get(r)).join(", ")}`);
      for (const r of [g.recordingId, ...g.recordingIds]) if (!vis.has(r)) leaks.push(`${e.email}: hidden recording returned ${nameOf.get(r)}`);
      if (g.recordingId !== primaryOf.get(m)) viaCopy++;
      if (open.length < all) partial++;
    }
    for (const m of got.keys()) if (!meetings.includes(m)) bad.push(`${e.email}: unexpected meeting ${m}`);
  }
  check(
    bad.length === 0,
    `${title}: "sees the meeting" = "at least one of its recordings is visible", shown via the primary or a visible copy — employee × meeting cells ${cells}`,
    bad,
  );
  check(leaks.length === 0, `${title}: nothing is returned via a hidden copy (hidden recordings in the result: ${leaks.length})`, leaks);
  info(`${title}: meetings where only some recordings are visible ${partial}; shown via a copy rather than the primary ${viaCopy}`);
}

/** Hidden primary recording: the meeting is visible via the visible copy and the hidden one is not mentioned. */
async function checkClosedPrimary(db: ClientBase, nameOf: Map<number, string>): Promise<void> {
  await db.query("SAVEPOINT closed_primary");
  try {
    const multi = (
      await db.query<{ meeting_id: string; ids: string[] }>(
        `SELECT meeting_id, array_agg(id ORDER BY id) AS ids FROM mm.recordings GROUP BY meeting_id HAVING count(*) = 2 ORDER BY meeting_id`,
      )
    ).rows;
    const emps = (await db.query<{ id: string }>("SELECT id FROM mm.employees WHERE removed_at IS NULL ORDER BY id")).rows;
    let found: { emp: number; meeting: number; open: number; closed: number } | null = null;
    for (const e of emps) {
      const vis = new Set(await visibleRecordingIds(db, Number(e.id)));
      for (const m of multi) {
        const [a, b] = m.ids.map(Number);
        if (vis.has(a) !== vis.has(b)) {
          found = { emp: Number(e.id), meeting: Number(m.meeting_id), open: vis.has(a) ? a : b, closed: vis.has(a) ? b : a };
          break;
        }
      }
      if (found) break;
    }
    if (!found) {
      check(false, "no meeting where an employee sees only one of two recordings: cannot test a hidden primary");
      return;
    }
    await db.query("UPDATE mm.meetings SET primary_recording_id = $2 WHERE id = $1", [found.meeting, found.closed]);
    const got = (await visibleMeetings(db, found.emp)).find((m) => m.meetingId === found.meeting);
    check(
      got !== undefined && got.recordingId === found.open && got.recordingIds.join(",") === String(found.open),
      `primary recording ${nameOf.get(found.closed)} hidden from employee ${found.emp}: the meeting is visible via ${nameOf.get(found.open)}, ` +
        `the hidden recording is not mentioned (got: ${got ? got.recordingIds.map((r) => nameOf.get(r)).join(", ") : "no meeting"})`,
    );
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT closed_primary");
  }
}

// ───────── the merge code knows nothing about the test data ─────────

function checkDedupCode(world: World): void {
  section("The merge code (src/lib/dedup/) does not read the expected answers or know the test data");
  const dir = path.join(PROJECT_ROOT, "app", "src", "lib", "dedup");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts"));
  const words = new Set<string>();
  for (const e of world.employees) words.add(e.fullName).add(e.email);
  for (const c of world.companies) {
    words.add(c.name);
    for (const n of c.altNames) words.add(n);
    for (const d of c.emailDomains) words.add(d);
  }
  for (const k of world.contacts) words.add(k.fullName);
  for (const a of world.candidates) words.add(a.fullName);
  for (const v of world.vacancies) words.add(v.title);
  for (const s of world.settings) if (s.key.endsWith("_group")) words.add(s.value);
  const found: string[] = [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    for (const bad of ["tests/fixtures", "data/world", "expected.json", "meetings.json", "PROJECT_ROOT", "node:fs"]) {
      if (text.includes(bad)) found.push(`${f}: "${bad}"`);
    }
    const ids = text.match(/\b(?:R\d{3}|M\d{3}|E\d{2}|C\d{2}|K\d{2}|A\d{2}|V\d{2}|AP\d{2})\b/g);
    if (ids) found.push(`${f}: test ids ${[...new Set(ids)].join(", ")}`);
    for (const w of words) {
      const re = new RegExp(`(^|[^\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u");
      if (re.test(text)) found.push(`${f}: "${w}"`);
    }
  }
  check(found.length === 0, `${files.length} files: no fixture paths, test ids, or names from the lists`, found);
}

// ───────── similarity distribution vs the reference ─────────

async function showDistribution(db: ClientBase, plan: PlanRecordingWithDedup[], nameOf: Map<number, string>): Promise<void> {
  section("Text similarity vs the reference (share of adjacent word pairs of the shorter recording found in the longer one)");
  const { pairs, thresholds } = await allPairShares(db);
  const meetingOf = new Map(plan.map((r) => [r.recording, r.meeting]));
  const name = (id: number) => nameOf.get(id) as string;
  const copies = pairs.filter((p) => meetingOf.get(name(p.a)) === meetingOf.get(name(p.b))).sort((x, y) => x.share - y.share);
  const others = pairs.filter((p) => meetingOf.get(name(p.a)) !== meetingOf.get(name(p.b))).sort((x, y) => y.share - x.share);
  const hintPairs = new Set(
    plan.filter((r) => r.dedup.expected === "hint_to_human" && r.dedup.pair_with).map((r) => namePair(r.recording, r.dedup.pair_with as string)),
  );
  const label = (p: { a: number; b: number; share: number }) => `${name(p.a)}–${name(p.b)} ${fmt(p.share)}`;
  info(`pairs ${pairs.length}; copies of one meeting per the reference ${copies.length}, pairs of different meetings ${others.length}`);
  info(`copies of one meeting, ascending: ${copies.map(label).join(", ")}`);
  info(`different meetings, most similar: ${others.slice(0, 5).map(label).join(", ")}`);
  info(`pairs the reference leaves to a person: ${pairs.filter((p) => hintPairs.has(namePair(name(p.a), name(p.b)))).map(label).join(", ")}`);
  info(`merge threshold ${thresholds.merge}: ${margin(pairs.map((p) => p.share), thresholds.merge)}`);
  info(`prompt threshold ${thresholds.hint}: ${margin(pairs.map((p) => p.share), thresholds.hint)}`);
  info(`most similar pair of different meetings ${fmt(others[0].share)} — ${fmt(thresholds.hint - others[0].share)} below the prompt threshold`);
  info("caveat: the thresholds were tuned on the same 100 meetings they are checked against");
}

// ───────── main ─────────

function printTable(title: string, diffs: Diff[]): void {
  if (diffs.length === 0) return;
  section(title);
  console.log("  recording | compared | reference | database | reference note");
  let last = "";
  for (const d of diffs) {
    console.log(`  ${d.rec} | ${d.what} | ${d.expected} | ${d.db} | ${d.rec === last ? "″" : d.why}`);
    last = d.rec;
  }
}

function recLine(s: RecDedup | undefined): string {
  if (!s) return "none";
  return `${s.status}${s.with.length ? ` with ${s.with.join(", ")}` : ""}${s.with.length ? (s.primary ? ", primary" : ", secondary") : ""}${s.questions.length ? `; prompt ${s.questions.join("; ")}` : ""}`;
}

async function main(): Promise<void> {
  const plan = withDedup(readExpected());
  const world = readWorld();
  console.log(`Reference: ${plan.length} recordings, ${plan.flatMap((r) => r.questions.filter(isSameMeetingQuestion)).length} duplicate prompts.`);
  checkDedupCode(world);

  const db = createDbClient();
  await db.connect();
  try {
    section("Current database state (before the check)");
    for (const line of await dedupTotals(db)) info(line);
    const nameOf = new Map([...(await recordingIdsByName(db))].map(([n, id]) => [id, n]));

    await db.query("BEGIN");

    section("State 1: before answers (access and merge computed from scratch)");
    await forgetAccess(db);
    await computeAccess(db, { ignoreLocks: true });
    const access1 = { fp: await accessFingerprint(db), vis: await visibility(db) };
    await forgetDedup(db);
    const s1 = await runDedup(db);
    for (const w of s1.warnings) info(`warning: ${w}`);
    info(
      `auto-merged by the rules: ${s1.autoMerged.length} pairs; prompts: ${s1.hints.length} ` +
        `(${s1.hints.map((h) => `${nameOf.get(h.check.a)}–${nameOf.get(h.check.b)}`).join(", ")}); new questions ${s1.questionsAdded}`,
    );
    for (const line of await dedupTotals(db)) info(line);
    const before = await dedupSnapshot(db, nameOf);
    const r1 = compareStage("before", plan, before);
    await checkAccessUnchanged(db, "merge from scratch (db:dedup -- --from-scratch)", access1, nameOf);
    await checkVisibleMeetings(db, "before answers", nameOf);

    section("Rerun and guard cases");
    const again = await runDedup(db);
    check(changedCount(again.changes) === 0 && again.questionsAdded === 0, `a rerun changes nothing (meeting changes ${changedCount(again.changes)}, new questions ${again.questionsAdded})`);
    await checkClosedPrimary(db, nameOf);

    await db.query("SAVEPOINT no_answer");
    try {
      const hint = s1.hints.find((h) => h.askedEmployeeIds.length > 0 && h.check.text !== null);
      if (!hint || !hint.check.text) {
        check(false, "no prompt with a recipient: cannot test a \"no\" answer");
      } else {
        const { a, b } = hint.check;
        const share = hint.check.text.share;
        const qid = Number(
          (await db.query<{ id: string }>(
            "SELECT id FROM mm.questions WHERE kind = $1 AND recording_id = $2 AND other_recording_id = $3 ORDER BY id LIMIT 1",
            [SAME_MEETING, a, b],
          )).rows[0].id,
        );
        const pairName = `${nameOf.get(a)}–${nameOf.get(b)}`;
        await db.query("UPDATE mm.settings SET value = $2 WHERE key = $1", [MERGE_THRESHOLD_KEY, String(Math.max(0, share - 0.01))]);
        await db.query("UPDATE mm.settings SET value = $2 WHERE key = $1", [HINT_THRESHOLD_KEY, String(Math.max(0, share - 0.02))]);
        await db.query("SAVEPOINT control");
        const control = await runDedup(db);
        const onlyText = hint.check.time === "none" && hint.check.people === "none";
        const controlTogether = control.groups.some((g) => g.recordingIds.includes(a) && g.recordingIds.includes(b));
        await db.query("ROLLBACK TO SAVEPOINT control");
        const ans = await applySameMeetingAnswer(db, qid, "no");
        const later = await runDedup(db);
        const keptApart = later.keptApartByAnswer.some((c) => pairKey(c.a, c.b) === pairKey(a, b));
        check(
          !ans.together && !later.groups.some((g) => g.recordingIds.includes(a) && g.recordingIds.includes(b)) && (onlyText || (controlTogether && keptApart)),
          `pair ${pairName} answered "no" is not auto-merged even with the threshold lowered below its share ${fmt(share)} ` +
            `(without the answer it ${controlTogether ? "would" : "would not"} merge at that threshold)`,
        );
      }
    } finally {
      await db.query("ROLLBACK TO SAVEPOINT no_answer");
    }

    await db.query("SAVEPOINT reaccess");
    try {
      const q0 = await db.query<{ n: string }>("SELECT count(*) AS n FROM mm.questions WHERE kind = $1", [SAME_MEETING]);
      const m0 = await dedupSnapshot(db, nameOf);
      await forgetAccess(db);
      await computeAccess(db, { ignoreLocks: true });
      const q1 = await db.query<{ n: string }>("SELECT count(*) AS n FROM mm.questions WHERE kind = $1", [SAME_MEETING]);
      const m1 = await dedupSnapshot(db, nameOf);
      check(
        q0.rows[0].n === q1.rows[0].n && m0.groups.join(",") === m1.groups.join(","),
        `recomputing access from scratch (db:compute-access -- --from-scratch) keeps the duplicate prompts (${q1.rows[0].n} of ${q0.rows[0].n}) and the meetings`,
      );
    } finally {
      await db.query("ROLLBACK TO SAVEPOINT reaccess");
    }

    section("State 2: after scripted answers");
    const acc = await applyScriptedAnswers(db, plan, async (qid, answer) => (await applyAnswer(db, qid, answer)).grant);
    info(`access answers recorded: ${acc.applied}, questions not found: ${acc.missing.length}`);
    const access2 = { fp: await accessFingerprint(db), vis: await visibility(db) };
    const dd = await applyScriptedSameMeetingAnswers(db, plan, async (qid, answer) => {
      const a = await applySameMeetingAnswer(db, qid, answer);
      return a.together ? "merged" : "apart";
    });
    for (const l of dd.lines) info(l);
    check(
      dd.missing.length === 0,
      `duplicate prompt answers recorded: ${dd.applied}, unanswered in the script ${dd.noAnswer}; reference questions missing from the database: ${dd.missing.length}`,
      dd.missing,
    );
    for (const line of await dedupTotals(db)) info(line);
    const after = await dedupSnapshot(db, nameOf);
    const r2 = compareStage("after", plan, after);
    await checkAccessUnchanged(db, "duplicate answers", access2, nameOf);
    await checkVisibleMeetings(db, "after answers", nameOf);

    section("Recompute after answers, unlinking, answer reset");
    const answeredBefore = (await db.query<{ n: string }>("SELECT count(answer) AS n FROM mm.questions WHERE kind = $1", [SAME_MEETING])).rows[0].n;
    const recompute = await runDedup(db);
    const answeredAfter = (await db.query<{ n: string }>("SELECT count(answer) AS n FROM mm.questions WHERE kind = $1", [SAME_MEETING])).rows[0].n;
    const afterRecompute = await dedupSnapshot(db, nameOf);
    check(
      changedCount(recompute.changes) === 0 && recompute.questionsAdded === 0 && answeredBefore === answeredAfter && afterRecompute.groups.join(",") === after.groups.join(","),
      `recomputing after answers changes nothing: answers are kept (answered ${answeredAfter} of ${answeredBefore}), meetings unchanged`,
    );

    await db.query("SAVEPOINT unlink");
    try {
      const auto = recompute.autoMerged[0];
      if (!auto) {
        check(false, "no auto-merged pair: cannot test unlinking");
      } else {
        const emps = (await db.query<{ id: string }>("SELECT id FROM mm.employees WHERE removed_at IS NULL ORDER BY id")).rows.map((r) => Number(r.id));
        let reporter: number | null = null;
        let outsider: number | null = null;
        for (const e of emps) {
          const v = new Set(await visibleRecordingIds(db, e));
          if (reporter === null && v.has(auto.a) && v.has(auto.b)) reporter = e;
          if (outsider === null && !(v.has(auto.a) && v.has(auto.b))) outsider = e;
        }
        const pairName = `${nameOf.get(auto.a)} + ${nameOf.get(auto.b)}`;
        if (outsider !== null) {
          let refused = false;
          await db.query("SAVEPOINT outsider");
          try {
            await reportDifferentMeetings(db, outsider, auto.a, auto.b);
          } catch {
            refused = true;
          }
          await db.query("ROLLBACK TO SAVEPOINT outsider");
          check(refused, `employee ${outsider}, who cannot see both recordings, cannot report ${pairName} as different meetings`);
        }
        if (reporter === null) {
          check(false, `nobody sees both recordings ${pairName}: cannot test unlinking`);
        } else {
          const meetingsBefore = (await dedupSnapshot(db, nameOf)).meetings;
          const rep = await reportDifferentMeetings(db, reporter, auto.a, auto.b);
          const stored = await db.query<{ answer: string | null; asked_employee_id: string }>(
            "SELECT answer, asked_employee_id FROM mm.questions WHERE id = $1",
            [rep.questionId],
          );
          const split = await dedupSnapshot(db, nameOf);
          const rerun = await runDedup(db);
          const still = !rerun.groups.some((g) => g.recordingIds.includes(auto.a) && g.recordingIds.includes(auto.b));
          check(
            !rep.together && split.meetings === meetingsBefore + 1 && stored.rows[0]?.answer === "no" &&
              Number(stored.rows[0]?.asked_employee_id) === reporter && still && changedCount(rerun.changes) === 0,
            `"these are different meetings" for ${pairName} from employee ${reporter}: unlinked (meetings ${meetingsBefore} → ${split.meetings}), ` +
              `stored as a question answered "no" by them, a rerun does not merge the pair again`,
          );
          const reset = await resetSameMeetingAnswers(db);
          const back = await dedupSnapshot(db, nameOf);
          check(
            reset.reports === 1 && back.pairs.has(namePair(nameOf.get(auto.a) as string, nameOf.get(auto.b) as string)),
            `resetting answers deletes the "different meetings" report (${reset.reports}) and the pair is auto-merged again`,
          );
        }
      }
    } finally {
      await db.query("ROLLBACK TO SAVEPOINT unlink");
    }

    const reset = await resetSameMeetingAnswers(db);
    const back = await dedupSnapshot(db, nameOf);
    const resetDiff: string[] = [];
    for (const [rec, s] of before.recs) {
      const t = back.recs.get(rec);
      if (JSON.stringify(s) !== JSON.stringify(t)) resetDiff.push(`${rec}: was ${recLine(s)} | now ${recLine(t)}`);
    }
    check(
      resetDiff.length === 0 && back.meetings === before.meetings,
      `resetting duplicate answers (wiped ${reset.answers}) restores the "before answers" state: meetings ${back.meetings} (was ${before.meetings})`,
      resetDiff,
    );

    await showDistribution(db, plan, nameOf);

    await db.query("ROLLBACK");
    info("transaction rolled back: the database is as it was before the check");

    section("Recordings that are merged, awaiting an answer or have a prompt (per the reference or the database)");
    console.log("  recording | reference before | database before | reference after | database after");
    let plain = 0;
    for (const r of plan) {
      const e1 = expectedRec(r, "before");
      const e2 = expectedRec(r, "after");
      const g1 = before.recs.get(r.recording);
      const g2 = after.recs.get(r.recording);
      const trivial = [e1, e2, g1, g2].every((s) => s && s.status === "separate" && s.questions.length === 0 && s.primary);
      if (trivial && !VERBOSE) {
        plain++;
        continue;
      }
      const same = (x: RecDedup, y: RecDedup | undefined) => JSON.stringify(x) === JSON.stringify(y);
      console.log(
        `  ${r.recording} | ${recLine(e1)} | ${same(e1, g1) ? "=" : recLine(g1)} | ${recLine(e2)} | ${same(e2, g2) ? "=" : recLine(g2)}`,
      );
    }
    console.log(`  ("=" means as in the reference; the other ${plain} recordings are separate in both, with no prompts)`);
    printTable("Mismatches by recording: before answers", r1.diffs);
    printTable("Mismatches by recording: after scripted answers", r2.diffs);

    section("Summary");
    for (const [name, r] of [
      ["before answers", r1],
      ["after answers", r2],
    ] as const) {
      info(`${name}: DIFFERENT MEETINGS MERGED — ${r.wrongMerges.length}`);
      info(`${name}: merged automatically where the reference leaves the pair to a person — ${r.extraMerges.length}`);
      info(`${name}: missed copies — ${r.missed.length}`);
      info(`${name}: meetings in the database ${r.meetingsDb}, in the reference ${r.meetingsPlan}`);
      info(`${name}: recording field mismatches ${r.diffs.length}`);
    }
    console.log(`\nChecks: ${total}, failed: ${failed}`);
    if (failed) process.exitCode = 1;
  } catch (e) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    await db.end().catch(() => undefined);
  }
}

main().catch((e: unknown) => {
  console.error("Check did not run:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
