// npm run test:access (in app/): checks the access rules against the reference.
//
//   npm run test:access              check both states
//   npm run test:access -- --verbose  also print every mismatching cell, untruncated
//
// Reads the reference (tests/fixtures/expected.json) and the lists (data/world/) and compares
// them with the database. Everything runs in one transaction that is rolled back at the
// end, so the database is left as it was.
//
// 1. Compute from scratch → the "before answers" state: for each of the 125 recordings
//    the rule, base audience, participation viewers, groups, clients and questions.
// 2. A rerun changes nothing.
// 3. Record the scripted answers (scripted_answer) → the "after answers" state:
//    rule, groups, clients (after_answers).
// 4. Recomputing after answers changes nothing; rules 1 and 2 stay locked even if the
//    lists change; resetting the answers restores the "before answers" state.
// 5. The employee × recording table in both states: sees / does not see per the database
//    (visibleRecordingIds) vs the reference, with leaks (the database shows what the
//    reference hides) and over-restrictions reported separately.
// Exit code 0 only if everything matches.

import fs from "node:fs";
import path from "node:path";

import type { ClientBase, QueryResultRow } from "pg";

import { applyAnswer, resetAnswers } from "../src/lib/access/answers";
import { computeAccess, forgetAccess } from "../src/lib/access/compute";
import { visibleRecordingIds } from "../src/lib/access/visibility";
import { PROJECT_ROOT } from "../src/lib/config";
import { createDbClient } from "../src/lib/db";
import { readWorld, rowIdToTestId, type World } from "../src/lib/db/world";
import { accessTotals } from "../scripts/lib/access-report";
import {
  applyScriptedAnswers,
  isAccessQuestion,
  type PlanOpen,
  type PlanQuestion,
  type PlanRecording,
  readExpected,
} from "./lib/access-expected";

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

// ───────── database snapshot ─────────

type RecState = {
  rule: string;
  base: string;
  viewers: string[];
  open: string[];
  companies: string[];
  questions: string[];
};

type Snapshot = {
  recs: Map<string, RecState>;
  /** Active employee email → recordings (R027) they can see. */
  visible: Map<string, Set<string>>;
};

const sorted = (xs: Iterable<string>) => [...xs].sort();
const show = (xs: string[]) => (xs.length ? xs.join(", ") : "—");

async function snapshot(db: ClientBase): Promise<Snapshot> {
  const rows = async <T extends QueryResultRow>(sql: string) => (await db.query<T>(sql)).rows;
  const recName = new Map<string, string>();
  for (const r of await rows<{ id: string; name: string }>(
    `SELECT r.id, regexp_replace(rr.file_name, '\\.[^.]*$', '') AS name
       FROM mm.recordings r JOIN mm.raw_recordings rr ON rr.id = r.raw_id`,
  )) {
    recName.set(r.id, r.name);
  }
  const recs = new Map<string, RecState>();
  for (const name of recName.values()) {
    recs.set(name, { rule: "none", base: "none", viewers: [], open: [], companies: [], questions: [] });
  }
  const at = (id: string) => recs.get(recName.get(id) as string) as RecState;

  for (const r of await rows<{ recording_id: string; rule_no: number; base_audience: string }>(
    "SELECT recording_id, rule_no, base_audience FROM mm.recording_access",
  )) {
    const s = at(r.recording_id);
    s.rule = String(r.rule_no);
    s.base = r.base_audience;
  }
  // Participation viewers: active employee participants, or the organizer (per base_audience).
  for (const r of await rows<{ recording_id: string; email: string }>(
    `SELECT DISTINCT ra.recording_id, e.email
       FROM mm.recording_access ra
       JOIN mm.participants p ON p.recording_id = ra.recording_id
       JOIN mm.employees e ON e.id = p.employee_id
      WHERE ra.base_audience = 'participants' AND e.removed_at IS NULL
     UNION
     SELECT ra.recording_id, e.email
       FROM mm.recording_access ra
       JOIN mm.recordings r ON r.id = ra.recording_id
       JOIN mm.employees e ON e.id = r.organizer_employee_id
      WHERE ra.base_audience = 'organizer' AND e.removed_at IS NULL`,
  )) {
    at(r.recording_id).viewers.push(r.email);
  }
  for (const r of await rows<{ recording_id: string; group_name: string | null; vacancy_id: string | null }>(
    "SELECT recording_id, group_name, vacancy_id FROM mm.recording_groups",
  )) {
    at(r.recording_id).open.push(
      r.vacancy_id !== null ? `hiring team ${rowIdToTestId("vacancies", r.vacancy_id)}` : `group ${r.group_name}`,
    );
  }
  for (const r of await rows<{
    recording_id: string;
    grantee_group: string | null;
    vacancy_id: string | null;
    email: string | null;
  }>(
    `SELECT mg.recording_id, mg.grantee_group, mg.vacancy_id, e.email
       FROM mm.manual_grants mg LEFT JOIN mm.employees e ON e.id = mg.grantee_employee_id
      WHERE mg.revoked_at IS NULL`,
  )) {
    const who =
      r.vacancy_id !== null
        ? `hiring team ${rowIdToTestId("vacancies", r.vacancy_id)}`
        : r.grantee_group !== null
          ? `group ${r.grantee_group}`
          : `employee ${r.email}`;
    at(r.recording_id).open.push(`${who} (manual grant)`);
  }
  for (const r of await rows<{ recording_id: string; company_id: string; matched_by: string }>(
    "SELECT recording_id, company_id, matched_by FROM mm.recording_companies",
  )) {
    at(r.recording_id).companies.push(`${rowIdToTestId("companies", r.company_id)} ${r.matched_by}`);
  }
  for (const r of await rows<{
    recording_id: string;
    kind: string;
    email: string;
    company_id: string | null;
    candidate_id: string | null;
    vacancy_id: string | null;
  }>(
    `SELECT q.recording_id, q.kind, e.email, q.company_id, q.candidate_id, q.vacancy_id
       FROM mm.questions q JOIN mm.employees e ON e.id = q.asked_employee_id
      WHERE q.kind <> 'is_same_meeting'`,
  )) {
    const about = [
      r.company_id !== null ? rowIdToTestId("companies", r.company_id) : null,
      r.candidate_id !== null ? rowIdToTestId("candidates", r.candidate_id) : null,
      r.vacancy_id !== null ? rowIdToTestId("vacancies", r.vacancy_id) : null,
    ].filter(Boolean);
    at(r.recording_id).questions.push(`${r.kind} → ${r.email} about ${about.join(" ")}`);
  }
  for (const s of recs.values()) {
    s.viewers.sort();
    s.open.sort();
    s.companies.sort();
    s.questions.sort();
  }

  const visible = new Map<string, Set<string>>();
  for (const e of await rows<{ id: string; email: string }>(
    "SELECT id, email FROM mm.employees WHERE removed_at IS NULL ORDER BY id",
  )) {
    const ids = await visibleRecordingIds(db, Number(e.id));
    visible.set(e.email, new Set(ids.map((id) => recName.get(String(id)) as string)));
  }
  return { recs, visible };
}

// ───────── reference ─────────

type Stage = "before" | "after";

function planOpen(o: PlanOpen): string {
  const who = o.vacancy
    ? `hiring team ${o.vacancy}`
    : o.group
      ? `group ${o.group}`
      : `employee ${o.employee}`;
  return o.via === "manual_grant" ? `${who} (manual grant)` : who;
}

function planQuestion(q: PlanQuestion): string {
  const about = [q.about.company, q.about.candidate, q.about.vacancy].filter(Boolean);
  return `${q.kind} → ${q.to} about ${about.join(" ")}`;
}

function expectedState(r: PlanRecording, stage: Stage): RecState {
  const a = stage === "before" ? r : r.after_answers;
  return {
    rule: String(a.rule_no),
    base: r.base_audience,
    viewers: sorted(r.viewers_by_participation),
    open: sorted(a.open_to.map(planOpen)),
    companies: sorted(a.companies.map((c) => `${c.company} ${c.matched_by}`)),
    questions: sorted(r.questions.filter(isAccessQuestion).map(planQuestion)),
  };
}

/** Who sees each recording per the reference: participation viewers plus members of the open groups per data/world. */
function expectedVisible(plan: PlanRecording[], world: World, stage: Stage): Map<string, Set<string>> {
  const active = world.employees.filter((e) => e.removedOn === null);
  const emailOf = new Map(world.employees.map((e) => [e.id, e.email]));
  const members = (o: PlanOpen): string[] => {
    if (o.group) return active.filter((e) => e.groups.includes(o.group as string)).map((e) => e.email);
    if (o.vacancy) {
      const v = Number(o.vacancy.slice(1));
      return world.hiringTeam
        .filter((h) => h.vacancyId === v)
        .map((h) => emailOf.get(h.employeeId) as string)
        .filter((email) => active.some((e) => e.email === email));
    }
    return o.employee ? [o.employee] : [];
  };
  const out = new Map(active.map((e) => [e.email, new Set<string>()]));
  for (const r of plan) {
    const open = stage === "before" ? r.open_to : r.after_answers.open_to;
    const who = new Set([...r.viewers_by_participation, ...open.flatMap(members)]);
    for (const email of who) out.get(email)?.add(r.recording);
  }
  return out;
}

// ───────── comparison ─────────

type Diff = { rec: string; what: string; expected: string; db: string; why: string };

const FIELDS: { key: keyof RecState; label: string; stages: Stage[] }[] = [
  { key: "rule", label: "rule", stages: ["before", "after"] },
  { key: "base", label: "base audience", stages: ["before"] },
  { key: "viewers", label: "participation viewers", stages: ["before"] },
  { key: "open", label: "open beyond participants to", stages: ["before", "after"] },
  { key: "companies", label: "client links", stages: ["before", "after"] },
  { key: "questions", label: "questions to people", stages: ["before", "after"] },
];

const fieldText = (v: string | string[]) => (Array.isArray(v) ? show(v) : v);

function compareState(
  stage: Stage,
  plan: PlanRecording[],
  world: World,
  snap: Snapshot,
): { diffs: Diff[]; leaks: Diff[]; closed: Diff[]; cells: number; matched: number } {
  const title = stage === "before" ? "before answers" : "after scripted answers";
  const diffs: Diff[] = [];
  for (const f of FIELDS.filter((x) => x.stages.includes(stage))) {
    const bad: Diff[] = [];
    for (const r of plan) {
      const exp = expectedState(r, stage);
      const got = snap.recs.get(r.recording);
      const e = fieldText(exp[f.key]);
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

  // Employee × recording table.
  const exp = expectedVisible(plan, world, stage);
  const whyOf = new Map(plan.map((r) => [r.recording, r.why]));
  const dbPeople = sorted(snap.visible.keys());
  const expPeople = sorted(exp.keys());
  const samePeople = dbPeople.join(",") === expPeople.join(",");
  check(
    samePeople,
    `${title}: active employees in the database and in data/world match (${dbPeople.length})`,
    samePeople
      ? []
      : [
          `only in the database: ${show(dbPeople.filter((x) => !exp.has(x)))}`,
          `only in the lists: ${show(expPeople.filter((x) => !snap.visible.has(x)))}`,
        ],
  );
  const leaks: Diff[] = [];
  const closed: Diff[] = [];
  let cells = 0;
  let matched = 0;
  for (const email of expPeople) {
    const e = exp.get(email) as Set<string>;
    const g = snap.visible.get(email) ?? new Set<string>();
    for (const r of plan) {
      cells++;
      const ev = e.has(r.recording);
      const gv = g.has(r.recording);
      if (ev === gv) matched++;
      else if (gv) leaks.push({ rec: r.recording, what: `sees ${email}`, expected: "does not see", db: "sees", why: whyOf.get(r.recording) ?? "" });
      else closed.push({ rec: r.recording, what: `sees ${email}`, expected: "sees", db: "does not see", why: whyOf.get(r.recording) ?? "" });
    }
  }
  check(
    leaks.length === 0,
    `${title}: LEAKS (the database shows a recording the reference hides) — ${leaks.length}`,
    leaks.map((d) => `${d.rec}: ${d.what}`),
  );
  check(
    closed.length === 0,
    `${title}: over-restrictions (the database hides what the reference shows) — ${closed.length}`,
    closed.map((d) => `${d.rec}: ${d.what}`),
  );
  info(`${title}: employee × recording table — ${cells} cells, ${matched} match`);
  return { diffs, leaks, closed, cells, matched };
}

function sameSnapshot(a: Snapshot, b: Snapshot): string[] {
  const out: string[] = [];
  for (const [rec, s] of a.recs) {
    const t = b.recs.get(rec);
    if (JSON.stringify(s) !== JSON.stringify(t)) out.push(`${rec}: ${JSON.stringify(s)} → ${JSON.stringify(t)}`);
  }
  for (const [email, set] of a.visible) {
    const other = b.visible.get(email) ?? new Set<string>();
    if (sorted(set).join(",") !== sorted(other).join(",")) out.push(`visibility of ${email} changed`);
  }
  return out;
}

// ───────── the rules code knows nothing about the test data ─────────

function checkRulesCode(world: World): void {
  section("The rules code (src/lib/access/) does not read the expected answers or know the test data");
  const dir = path.join(PROJECT_ROOT, "app", "src", "lib", "access");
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
    for (const bad of ["tests/fixtures", "data/world", "expected.json", "meetings.json", "PROJECT_ROOT"]) {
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

// ───────── visibility function guards ─────────

async function checkVisibilityGuards(db: ClientBase): Promise<void> {
  section("Which recordings an employee sees: guard cases");
  await db.query("SAVEPOINT guards");
  try {
    const sales = await db.query<{ value: string }>("SELECT value FROM mm.settings WHERE key = 'sales_group'");
    const salesGroup = sales.rows[0]?.value ?? "";
    const r1 = await db.query<{ id: string }>(
      "SELECT recording_id AS id FROM mm.recording_access WHERE rule_no = 1 ORDER BY recording_id LIMIT 1",
    );
    const seller = await db.query<{ id: string }>(
      `SELECT e.id FROM mm.employees e JOIN mm.employee_groups g ON g.employee_id = e.id
        WHERE g.group_name = $1 AND e.removed_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM mm.participants p
                           WHERE p.recording_id = $2 AND p.employee_id = e.id)
        ORDER BY e.id LIMIT 1`,
      [salesGroup, r1.rows[0]?.id ?? 0],
    );
    if (r1.rows[0] && seller.rows[0]) {
      const rid = Number(r1.rows[0].id);
      await db.query("INSERT INTO mm.recording_groups (recording_id, group_name) VALUES ($1, $2)", [rid, salesGroup]);
      const sees = (await visibleRecordingIds(db, Number(seller.rows[0].id))).includes(rid);
      check(!sees, "a rule-1 recording with an \"open to sales\" row is still hidden from a salesperson: groups do not open it");
    } else {
      check(false, "no rule-1 recording or salesperson to test with");
    }
    const left = await db.query<{ id: string }>(
      `SELECT e.id FROM mm.employees e WHERE e.removed_at IS NOT NULL
          AND EXISTS (SELECT 1 FROM mm.participants p WHERE p.employee_id = e.id) ORDER BY e.id`,
    );
    const leftSees: string[] = [];
    for (const r of left.rows) {
      const n = (await visibleRecordingIds(db, Number(r.id))).length;
      if (n) leftSees.push(`employee ${r.id}: ${n} recordings`);
    }
    check(left.rows.length > 0 && leftSees.length === 0, `departed employees identified in recordings (${left.rows.length}) see nothing`, leftSees);
    const any = await db.query<{ id: string }>(
      "SELECT recording_id AS id FROM mm.recording_access WHERE rule_no = 3 ORDER BY recording_id LIMIT 1",
    );
    if (any.rows[0]) {
      const rid = Number(any.rows[0].id);
      await db.query("DELETE FROM mm.recording_groups WHERE recording_id = $1", [rid]);
      await db.query("DELETE FROM mm.recording_access WHERE recording_id = $1", [rid]);
      const emps = await db.query<{ id: string }>("SELECT id FROM mm.employees WHERE removed_at IS NULL");
      const who: string[] = [];
      for (const e of emps.rows) if ((await visibleRecordingIds(db, Number(e.id))).includes(rid)) who.push(e.id);
      check(who.length === 0, "nobody sees a recording without computed access", who.map((x) => `employee ${x}`));
    }
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT guards");
  }
}

/** Rules 1 and 2 are locked: when the lists change, the recording keeps its earlier rule. */
async function checkLocks(db: ClientBase, before: Snapshot, stage: string): Promise<void> {
  section(`Locking of rules 1 and 2: ${stage}`);
  await db.query("SAVEPOINT locks");
  try {
    const prot = await db.query<{ value: string }>("SELECT value FROM mm.settings WHERE key = 'protected_group'");
    const group = prot.rows[0]?.value ?? "";
    // The protected group is "renamed" (now empty) and all candidate applications vanish from the export.
    await db.query("UPDATE mm.employee_groups SET group_name = group_name || ' (old name)' WHERE group_name = $1", [group]);
    await db.query("UPDATE mm.applications SET removed_at = '2000-01-01'");
    const s = await computeAccess(db);
    const after = await snapshot(db);
    // A rule-2 recording still waiting for an answer to "Is this an interview with the
    // candidate?" has not fired (no candidate email), so it is not locked.
    const pendingByName = (st: RecState) =>
      st.rule === "2" && st.open.length === 0 && st.questions.length > 0 &&
      st.questions.every((q) => q.startsWith("is_interview →"));
    const lost: string[] = [];
    const notFired: string[] = [];
    let locked = 0;
    for (const [rec, st] of before.recs) {
      if (st.rule !== "1" && st.rule !== "2") continue;
      if (pendingByName(st)) {
        notFired.push(rec);
        continue;
      }
      locked++;
      const now = after.recs.get(rec) as RecState;
      if (now.rule !== st.rule || show(now.open) !== show(st.open)) {
        lost.push(`${rec}: was rule ${st.rule} (${show(st.open)}), now ${now.rule} (${show(now.open)})`);
      }
    }
    check(
      lost.length === 0,
      `protected group renamed, all applications gone from the export: recordings under fired rules 1 and 2 (${locked}) ` +
        `kept their rule and hiring teams (locked by the recompute: ${s.locked})`,
      lost,
    );
    info(`not locked because rule 2 has not fired yet (waiting for an answer to the name question): ${show(notFired)}`);
    await db.query("SAVEPOINT nolocks");
    const free = await computeAccess(db, { ignoreLocks: true });
    const would = free.results.filter((r) => r.decision.ruleNo === 1 || r.decision.ruleNo === 2).length;
    info(`for comparison: without locking, ${would} of ${locked} recordings would remain under rules 1–2 with the changed lists`);
    await db.query("ROLLBACK TO SAVEPOINT nolocks");
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT locks");
  }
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

/** Table cells grouped by recording: "R065: seen by a, b, c". */
function squeeze(diffs: Diff[]): Diff[] {
  const by = new Map<string, Diff>();
  for (const d of diffs) {
    const cur = by.get(d.rec);
    const who = d.what.replace(/^sees /, "");
    if (cur) cur.what += `, ${who}`;
    else by.set(d.rec, { ...d, what: `seen by: ${who}` });
  }
  return [...by.values()];
}

async function main(): Promise<void> {
  const plan = readExpected();
  const world = readWorld();
  console.log(`Reference: ${plan.length} recordings. Lists: ${world.employees.length} employees.`);
  checkRulesCode(world);

  const db = createDbClient();
  await db.connect();
  try {
    section("Current database state (before the check)");
    for (const line of await accessTotals(db)) info(line);

    await db.query("BEGIN");

    section("State 1: before answers (computed from scratch)");
    await forgetAccess(db);
    const first = await computeAccess(db, { ignoreLocks: true });
    for (const w of first.warnings) info(`warning: ${w}`);
    for (const line of await accessTotals(db)) info(line);
    const before = await snapshot(db);
    const s1 = compareState("before", plan, world, before);

    section("Rerun");
    const again = await computeAccess(db);
    check(again.changed === 0 && again.questionsAdded === 0, `a rerun changes nothing (changed ${again.changed}, new questions ${again.questionsAdded})`);

    await checkLocks(db, before, "before answers");
    await checkVisibilityGuards(db);

    section("State 2: after scripted answers");
    const answered = await applyScriptedAnswers(db, plan, async (qid, answer) => {
      const a = await applyAnswer(db, qid, answer);
      return a.grant;
    });
    check(
      answered.missing.length === 0,
      `answers recorded: ${answered.applied}, unanswered in the script ${answered.noAnswer}; reference questions missing from the database: ${answered.missing.length}`,
      answered.missing,
    );
    for (const line of await accessTotals(db)) info(line);
    const after = await snapshot(db);
    const s2 = compareState("after", plan, world, after);
    await checkLocks(db, after, "after answers");

    section("Recompute after answers and answer reset");
    const recompute = await computeAccess(db);
    check(
      recompute.changed === 0,
      `recomputing after answers changes nothing: answers and manual grants are kept (changed ${recompute.changed})`,
    );
    await resetAnswers(db);
    const reset = sameSnapshot(before, await snapshot(db));
    check(reset.length === 0, "resetting answers restores the \"before answers\" state exactly", reset);

    await db.query("ROLLBACK");
    info("transaction rolled back: the database is as it was before the check");

    const sameMeeting = plan.flatMap((r) => r.questions.filter((q) => !isAccessQuestion(q))).length;
    printTable("Mismatches by recording: before answers", s1.diffs);
    printTable("Mismatches by recording: after scripted answers", s2.diffs);
    printTable("LEAKS in the employee × recording table: before answers", squeeze(s1.leaks));
    printTable("LEAKS in the employee × recording table: after answers", squeeze(s2.leaks));
    printTable("Over-restrictions: before answers", squeeze(s1.closed));
    printTable("Over-restrictions: after answers", squeeze(s2.closed));

    section("Summary");
    info(`duplicate prompts in the reference: ${sameMeeting} (checked by test:dedup, not here)`);
    for (const [name, s] of [
      ["before answers", s1],
      ["after answers", s2],
    ] as const) {
      info(
        `${name}: employee × recording cells ${s.cells}, matched ${s.matched}, ` +
          `leaks ${s.leaks.length}, over-restrictions ${s.closed.length}, field mismatches ${s.diffs.length}`,
      );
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
