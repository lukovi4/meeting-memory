// npm run test:line-context (in app/): access checks for a line with its
// surrounding context, used by the Source panel (src/lib/chat/line-context.ts and
// GET /api/chat/line). No model; runs on the real test data in schema mm. The function
// reads as the chat database user (meetmem_chat); the reference is read as the owner.
// Both connections are read-only. Exit code 0 only if every check passes.
//
// What is checked:
// - for every active employee: no line of a hidden meeting is returned (first, middle
//   and last line of every recording of every hidden meeting); a line of a visible
//   meeting is returned with context from the recording the meeting is shown through,
//   and with that recording's details;
// - meetings with two copies: only the shown copy is returned; the other copy is not,
//   whether or not it is visible to the person;
// - the context stays within the recording: the first line has nothing before, the last
//   nothing after, the window is exactly before + 1 + after, lines are in order without
//   gaps and from one recording; paging from the edge line;
// - a former employee and an unknown email get nothing;
// - the endpoint: a missing conversation, someone else's conversation (the browser
//   names another person), someone else's line (visible to another, hidden from this
//   one), a line of the non-shown copy, a missing or malformed line all get the same
//   response as a hidden line (status and body identical byte for byte); the person is
//   taken from the conversation, not from the request.

import type { Client, ClientBase } from "pg";

import { createDbClient } from "../src/lib/db";
import { createChatDbClient } from "../src/lib/db/chat-client";
import { visibleMeetings, type VisibleMeeting } from "../src/lib/dedup/meetings";
import type { DbRunner } from "../src/lib/chat/archive";
import {
  LINE_CONTEXT_LIMIT,
  lineContextFor,
  lineContextResponse,
  type LineContext,
} from "../src/lib/chat/line-context";
import { createConversation } from "../src/lib/chat/store";
import { voyageTokensUsed } from "../src/lib/search/voyage";

type Check = { group: string; name: string; passed: boolean; detail?: string };
const checks: Check[] = [];
const infos: string[] = [];
let group = "";

function check(name: string, passed: boolean, detail?: unknown): void {
  const text = detail === undefined ? undefined : typeof detail === "string" ? detail : JSON.stringify(detail);
  checks.push({ group, name, passed, detail: passed ? undefined : text?.slice(0, 1500) });
}

function info(text: string): void {
  infos.push(`${group}: ${text}`);
}

const TOOL_TITLE: Record<string, string> = { meet: "Meet", zoom: "Zoom", teams: "Teams" };

// ---------------------------------------------------------------------------
// Reference from the database (owner, read-only)

type Employee = { id: number; email: string; name: string; removed: boolean };
type Rec = { meetingId: number; title: string; tool: string; started: string | null };

type Ref = {
  employees: Employee[];
  meetingIds: number[];
  primaryOf: Map<number, number>;
  rec: Map<number, Rec>;
  recsOf: Map<number, number[]>;
  /** Recording → line ids in order. */
  turnsOf: Map<number, number[]>;
  turn: Map<number, { rec: number; seq: number; offset: number | null }>;
  companiesOf: Map<number, string[]>;
  participantsOf: Map<number, Set<string>>;
};

async function loadRef(db: ClientBase): Promise<Ref> {
  const employees = (
    await db.query<{ id: string; email: string; full_name: string; removed: boolean }>(
      "SELECT id, email, full_name, removed_at IS NOT NULL AS removed FROM mm.employees ORDER BY id",
    )
  ).rows.map((r) => ({ id: Number(r.id), email: r.email, name: r.full_name, removed: r.removed }));
  const meetings = (await db.query<{ id: string; primary_recording_id: string }>("SELECT id, primary_recording_id FROM mm.meetings ORDER BY id")).rows;
  const rec = new Map<number, Rec>();
  const recsOf = new Map<number, number[]>();
  for (const r of (
    await db.query<{ id: string; meeting_id: string; title: string; tool: string; started: string | null }>(
      `SELECT r.id, r.meeting_id, r.title, rr.tool,
              to_char(r.started_at AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD HH24:MI') AS started
         FROM mm.recordings r JOIN mm.raw_recordings rr ON rr.id = r.raw_id ORDER BY r.id`,
    )
  ).rows) {
    const id = Number(r.id);
    const m = Number(r.meeting_id);
    rec.set(id, { meetingId: m, title: r.title, tool: r.tool, started: r.started });
    recsOf.set(m, [...(recsOf.get(m) ?? []), id]);
  }
  const turnsOf = new Map<number, number[]>();
  const turn = new Map<number, { rec: number; seq: number; offset: number | null }>();
  for (const t of (
    await db.query<{ id: string; recording_id: string; seq: number; offset_sec: number | null }>(
      "SELECT id, recording_id, seq, offset_sec FROM mm.turns ORDER BY recording_id, seq",
    )
  ).rows) {
    const r = Number(t.recording_id);
    turnsOf.set(r, [...(turnsOf.get(r) ?? []), Number(t.id)]);
    turn.set(Number(t.id), { rec: r, seq: t.seq, offset: t.offset_sec });
  }
  const companiesOf = new Map<number, string[]>();
  for (const c of (
    await db.query<{ recording_id: string; name: string }>(
      "SELECT rc.recording_id, c.name FROM mm.recording_companies rc JOIN mm.companies c ON c.id = rc.company_id ORDER BY c.name",
    )
  ).rows) {
    const r = Number(c.recording_id);
    companiesOf.set(r, [...(companiesOf.get(r) ?? []), c.name]);
  }
  const participantsOf = new Map<number, Set<string>>();
  for (const p of (await db.query<{ recording_id: string; display_name: string }>("SELECT recording_id, display_name FROM mm.participants")).rows) {
    const r = Number(p.recording_id);
    const s = participantsOf.get(r) ?? new Set<string>();
    s.add(p.display_name);
    participantsOf.set(r, s);
  }
  return {
    employees,
    meetingIds: meetings.map((m) => Number(m.id)),
    primaryOf: new Map(meetings.map((m) => [Number(m.id), Number(m.primary_recording_id)])),
    rec,
    recsOf,
    turnsOf,
    turn,
    companiesOf,
    participantsOf,
  };
}

/** First, middle and last line of a recording (deduplicated). */
function sampleTurns(ref: Ref, recId: number): number[] {
  const list = ref.turnsOf.get(recId) ?? [];
  if (list.length === 0) return [];
  return [...new Set([list[0], list[Math.floor(list.length / 2)], list[list.length - 1]])];
}

/**
 * Compares a context with the reference: shown recording, window, order, meeting
 * details. An empty list means everything matches.
 */
function contextProblems(ref: Ref, v: VisibleMeeting, lineId: number, before: number, after: number, c: LineContext | null): string[] {
  const where = `L${lineId}`;
  if (!c) return [`${where}: not returned`];
  const bad: string[] = [];
  const shown = ref.rec.get(v.recordingId)!;
  const list = ref.turnsOf.get(v.recordingId) ?? [];
  const pos = list.indexOf(lineId);
  if (pos < 0) return [`${where}: reference: line is not in the shown recording`];
  const want = list.slice(Math.max(0, pos - before), Math.min(list.length, pos + after + 1));
  const got = c.lines.map((l) => Number(l.id.slice(1)));
  if (got.join(",") !== want.join(",")) bad.push(`${where}: window ${got.join(",")} ≠ ${want.join(",")}`);
  if (c.line_id !== where) bad.push(`${where}: line_id ${c.line_id}`);
  for (const l of c.lines) {
    const t = ref.turn.get(Number(l.id.slice(1)));
    if (!t || t.rec !== v.recordingId) bad.push(`${l.id}: not from the shown recording ${v.recordingId}`);
    else {
      if (l.n !== t.seq) bad.push(`${l.id}: position ${l.n} ≠ ${t.seq}`);
      if (l.offset_sec !== t.offset) bad.push(`${l.id}: time ${l.offset_sec} ≠ ${t.offset}`);
    }
  }
  for (let i = 1; i < c.lines.length; i++) {
    if (c.lines[i].n !== c.lines[i - 1].n + 1) bad.push(`${where}: gap between ${c.lines[i - 1].n} and ${c.lines[i].n}`);
  }
  if (c.has_before !== pos - before > 0) bad.push(`${where}: has_before ${c.has_before}`);
  if (c.has_after !== pos + after < list.length - 1) bad.push(`${where}: has_after ${c.has_after}`);
  // Meeting details come from the shown recording.
  const m = c.meeting;
  if (m.meeting_id !== `M${v.meetingId}`) bad.push(`${where}: meeting ${m.meeting_id} ≠ M${v.meetingId}`);
  if (m.title !== shown.title) bad.push(`${where}: title "${m.title}" ≠ "${shown.title}"`);
  if (m.line_count !== list.length) bad.push(`${where}: lines ${m.line_count} ≠ ${list.length}`);
  const started =
    shown.started ??
    v.recordingIds
      .map((r) => ref.rec.get(r)!.started)
      .filter((s): s is string => s !== null)
      .sort()[0] ??
    null;
  if (m.started_at !== started) bad.push(`${where}: start ${m.started_at} ≠ ${started}`);
  if (m.date !== (started ? started.slice(0, 10) : null)) bad.push(`${where}: date ${m.date} ≠ ${started?.slice(0, 10) ?? null}`);
  const companies = [...(ref.companiesOf.get(v.recordingId) ?? [])].sort();
  if ([...m.clients].sort().join("|") !== companies.join("|")) bad.push(`${where}: clients ${m.clients.join(", ")} ≠ ${companies.join(", ")}`);
  const names = ref.participantsOf.get(v.recordingId) ?? new Set<string>();
  for (const list of Object.values(m.participants)) {
    for (const shownName of list) {
      const base = [...names].find((n) => shownName === n || shownName.startsWith(`${n} (`));
      if (!base) bad.push(`${where}: participant "${shownName}" is not from the shown recording`);
    }
  }
  const tools = [...v.recordingIds]
    .sort((a, b) => (a === v.recordingId ? -1 : b === v.recordingId ? 1 : a - b))
    .map((r) => TOOL_TITLE[ref.rec.get(r)!.tool] ?? ref.rec.get(r)!.tool);
  if (m.recordings.join(",") !== tools.join(",")) bad.push(`${where}: recordings ${m.recordings.join(",")} ≠ ${tools.join(",")}`);
  return bad;
}

// ---------------------------------------------------------------------------

let chatDb: Client;
let run: DbRunner;

async function lockChecks(ref: Ref, visOf: Map<number, Map<number, VisibleMeeting>>): Promise<void> {
  group = "access: every active employee";
  const active = ref.employees.filter((e) => !e.removed);
  for (const e of active) {
    const vis = visOf.get(e.id)!;
    const leaks: string[] = [];
    const wrong: string[] = [];
    let closedRecs = 0;
    let closedCalls = 0;
    for (const m of ref.meetingIds) {
      if (vis.has(m)) continue;
      for (const r of ref.recsOf.get(m) ?? []) {
        closedRecs++;
        for (const t of sampleTurns(ref, r)) {
          closedCalls++;
          const c = await lineContextFor(e.email, { lineId: `L${t}`, before: 3, after: 3 }, run);
          if (c) leaks.push(`M${m} L${t}`);
        }
      }
    }
    let openCalls = 0;
    for (const v of vis.values()) {
      const list = ref.turnsOf.get(v.recordingId) ?? [];
      if (list.length === 0) continue;
      const t = list[Math.floor(list.length / 2)];
      openCalls++;
      const c = await lineContextFor(e.email, { lineId: `L${t}`, before: 3, after: 3 }, run);
      wrong.push(...contextProblems(ref, v, t, 3, 3, c));
    }
    check(
      `${e.name}: lines of hidden meetings are not returned (${ref.meetingIds.length - vis.size} meetings, ${closedRecs} recordings, ${closedCalls} lines)`,
      leaks.length === 0 && closedCalls > 0,
      leaks.slice(0, 20),
    );
    check(
      `${e.name}: a line of each visible meeting (${openCalls}) comes with context and details from the shown recording`,
      wrong.length === 0 && openCalls === vis.size,
      wrong.slice(0, 10),
    );
  }
}

async function copyChecks(ref: Ref, visOf: Map<number, Map<number, VisibleMeeting>>): Promise<void> {
  group = "two copies of one meeting";
  const doubles = ref.meetingIds.filter((m) => (ref.recsOf.get(m) ?? []).length === 2);
  const active = ref.employees.filter((e) => !e.removed);
  let both = 0;
  let onlyPrimary = 0;
  let onlyCopy = 0;
  const leaks: string[] = [];
  const wrong: string[] = [];
  for (const e of active) {
    const vis = visOf.get(e.id)!;
    for (const m of doubles) {
      const v = vis.get(m);
      if (!v) continue;
      if (v.recordingIds.length === 2) both++;
      else if (v.recordingId === ref.primaryOf.get(m)) onlyPrimary++;
      else onlyCopy++;
      const other = (ref.recsOf.get(m) ?? []).find((r) => r !== v.recordingId)!;
      for (const t of sampleTurns(ref, other)) {
        const c = await lineContextFor(e.email, { lineId: `L${t}`, before: 3, after: 3 }, run);
        if (c) leaks.push(`${e.name}: M${m} copy ${other} L${t} (${v.recordingIds.length === 2 ? "visible, not shown" : "hidden"})`);
      }
      for (const t of sampleTurns(ref, v.recordingId)) {
        const c = await lineContextFor(e.email, { lineId: `L${t}`, before: 5, after: 5 }, run);
        wrong.push(...contextProblems(ref, v, t, 5, 5, c).map((p) => `${e.name}: ${p}`));
      }
    }
  }
  check(
    `only the shown copy is returned: lines of the shown recording come with context from it (${both + onlyPrimary + onlyCopy} person × meeting pairs)`,
    wrong.length === 0 && both + onlyPrimary + onlyCopy > 0,
    wrong.slice(0, 10),
  );
  check(
    onlyPrimary + onlyCopy > 0
      ? `the other copy is not returned, whether visible but not shown (${both} pairs) or hidden (${onlyPrimary + onlyCopy} pairs)`
      : `the other copy, visible but not shown, is not returned (${both} pairs; the data has no hidden copy of a visible meeting, see Notes)`,
    leaks.length === 0 && both > 0,
    leaks.slice(0, 10),
  );
  info(`person × two-recording meeting pairs: both visible ${both}, only primary ${onlyPrimary}, only copy ${onlyCopy}`);
  if (onlyPrimary + onlyCopy === 0) info("no pairs with only one visible copy: hidden copies are covered by the access section (their lines are not returned there)");
}

async function boundaryChecks(ref: Ref, visOf: Map<number, Map<number, VisibleMeeting>>): Promise<void> {
  group = "context stays within the recording";
  // Every recording some meeting is shown through, checked as that person.
  const shownBy = new Map<number, { e: Employee; v: VisibleMeeting }>();
  for (const e of ref.employees.filter((x) => !x.removed)) {
    for (const v of visOf.get(e.id)!.values()) if (!shownBy.has(v.recordingId)) shownBy.set(v.recordingId, { e, v });
  }
  const L = LINE_CONTEXT_LIMIT;
  const first: string[] = [];
  const last: string[] = [];
  const middle: string[] = [];
  const single: string[] = [];
  const paging: string[] = [];
  let middleCount = 0;
  for (const [recId, { e, v }] of shownBy) {
    const list = ref.turnsOf.get(recId) ?? [];
    if (list.length === 0) continue;
    const a = list[0];
    const z = list[list.length - 1];
    const ca = await lineContextFor(e.email, { lineId: `L${a}`, before: L, after: L }, run);
    first.push(...contextProblems(ref, v, a, L, L, ca));
    if (ca && ca.has_before) first.push(`L${a}: the first line has lines before it`);
    const cz = await lineContextFor(e.email, { lineId: `L${z}`, before: L, after: L }, run);
    last.push(...contextProblems(ref, v, z, L, L, cz));
    if (cz && cz.has_after) last.push(`L${z}: the last line has lines after it`);
    if (list.length >= 2 * L + 1) {
      middleCount++;
      const mid = list[L];
      const cm = await lineContextFor(e.email, { lineId: `L${mid}`, before: L, after: L }, run);
      middle.push(...contextProblems(ref, v, mid, L, L, cm));
      if (cm && cm.lines.length !== 2 * L + 1) middle.push(`L${mid}: ${cm.lines.length} lines, expected ${2 * L + 1}`);
    }
    const s = list[Math.floor(list.length / 2)];
    const cs = await lineContextFor(e.email, { lineId: `L${s}`, before: 0, after: 0 }, run);
    single.push(...contextProblems(ref, v, s, 0, 0, cs));
    if (cs && cs.lines.length !== 1) single.push(`L${s}: ${cs.lines.length} lines`);
    // Page forward from the last shown line to the end of the recording.
    if (cs) {
      const seen = [...cs.lines.map((l) => l.id)];
      let edge = cs;
      let steps = 0;
      while (edge.has_after && steps < 200) {
        const next = await lineContextFor(e.email, { lineId: edge.lines[edge.lines.length - 1].id, before: 0, after: 10 }, run);
        if (!next) {
          paging.push(`L${s}: paging stopped`);
          break;
        }
        seen.push(...next.lines.slice(1).map((l) => l.id));
        edge = next;
        steps++;
      }
      const want = list.slice(list.indexOf(s)).map((t) => `L${t}`);
      if (seen.join(",") !== want.join(",")) paging.push(`L${s}: paging returned ${seen.length} lines, the recording has ${want.length} to the end`);
    }
  }
  const n = shownBy.size;
  check(`first line of a recording, 20 before and 20 after: nothing before, the window starts at it (${n} recordings)`, first.length === 0 && n > 0, first.slice(0, 10));
  check(`last line of a recording: nothing after, the window ends at it (${n} recordings)`, last.length === 0 && n > 0, last.slice(0, 10));
  check(`middle of a long recording: exactly 20 + 1 + 20 lines, in order, no gaps, all from the same recording (${middleCount} recordings)`, middle.length === 0 && middleCount > 0, middle.slice(0, 10));
  check(`0 before and 0 after gives one line (${n} recordings)`, single.length === 0 && n > 0, single.slice(0, 10));
  check(`paging forward from the edge line reaches exactly the end of the recording and not into another (${n} recordings)`, paging.length === 0 && n > 0, paging.slice(0, 10));
  info(`recordings through which a meeting is shown to at least one active employee: ${n} of ${ref.rec.size}`);
}

async function outsiderChecks(ref: Ref, visOf: Map<number, Map<number, VisibleMeeting>>): Promise<void> {
  group = "former employees and strangers";
  // Lines visible to at least one active employee.
  const someVisible: number[] = [];
  for (const e of ref.employees.filter((x) => !x.removed)) {
    for (const v of visOf.get(e.id)!.values()) {
      const list = ref.turnsOf.get(v.recordingId) ?? [];
      if (list.length) someVisible.push(list[0]);
    }
  }
  const sample = [...new Set(someVisible)];
  const removed = ref.employees.filter((e) => e.removed);
  for (const e of removed) {
    const leaks: string[] = [];
    for (const t of sample) if (await lineContextFor(e.email, { lineId: `L${t}`, before: 3, after: 3 }, run)) leaks.push(`L${t}`);
    check(`former employee ${e.name}: gets no lines (${sample.length} checked)`, leaks.length === 0, leaks.slice(0, 10));
  }
  if (removed.length === 0) info("no former employees in the data");
  const leaks: string[] = [];
  for (const t of sample.slice(0, 40)) {
    if (await lineContextFor("nobody@unknown.example", { lineId: `L${t}`, before: 3, after: 3 }, run)) leaks.push(`L${t}`);
    if (await lineContextFor("", { lineId: `L${t}`, before: 3, after: 3 }, run)) leaks.push(`L${t} (empty email)`);
  }
  check("unknown and empty email: nothing", leaks.length === 0, leaks);
}

async function responseChecks(ref: Ref, visOf: Map<number, Map<number, VisibleMeeting>>): Promise<void> {
  group = "GET /api/chat/line: one response for everything not visible";
  const active = ref.employees.filter((e) => !e.removed);
  // A has both visible and hidden meetings and a meeting with two visible copies;
  // B can see a meeting hidden from A.
  const doubles = ref.meetingIds.filter((m) => (ref.recsOf.get(m) ?? []).length === 2);
  const a = active.find((e) => {
    const vis = visOf.get(e.id)!;
    return vis.size > 0 && vis.size < ref.meetingIds.length && doubles.some((m) => vis.get(m)?.recordingIds.length === 2);
  });
  if (!a) {
    check("the data has an employee with visible and hidden meetings and a meeting with two visible copies", false);
    return;
  }
  const visA = visOf.get(a.id)!;
  const b = active.find((e) => e.id !== a.id && [...visOf.get(e.id)!.keys()].some((m) => !visA.has(m)));
  if (!b) {
    check("the data has a second employee who can see a meeting hidden from the first", false);
    return;
  }
  const visB = visOf.get(b.id)!;
  const openA = [...visA.values()].find((v) => (ref.turnsOf.get(v.recordingId) ?? []).length > 0)!;
  const lineA = ref.turnsOf.get(openA.recordingId)![0];
  const mB = [...visB.values()].find((v) => !visA.has(v.meetingId) && (ref.turnsOf.get(v.recordingId) ?? []).length > 0)!;
  const lineB = ref.turnsOf.get(mB.recordingId)![0];
  const closedM = ref.meetingIds.find((m) => !visA.has(m) && !visB.has(m)) ?? mB.meetingId;
  const closedLine = ref.turnsOf.get((ref.recsOf.get(closedM) ?? [])[0])?.[0] ?? lineB;
  const dm = doubles.find((m) => visA.get(m)?.recordingIds.length === 2)!;
  const copyRec = (ref.recsOf.get(dm) ?? []).find((r) => r !== visA.get(dm)!.recordingId)!;
  const copyLine = ref.turnsOf.get(copyRec)![0];

  const convA = createConversation({ email: a.email, name: a.name }, "line-context check");
  const convB = createConversation({ email: b.email, name: b.name }, "line-context check");
  const removed = ref.employees.find((e) => e.removed);
  const convGone = removed ? createConversation({ email: removed.email, name: removed.name }, "line-context check") : null;
  const convOld = createConversation({ email: a.email, name: a.name }, "line-context check");
  convOld.chatVersion = 3;

  const ask = async (p: Record<string, string>) => {
    const res = await lineContextResponse(new URLSearchParams(p), run);
    return { status: res.status, body: await res.text(), cache: res.headers.get("cache-control") };
  };

  const closed = await ask({ conversation: convA.id, line: `L${closedLine}` });
  check(`hidden line: 404, code line_not_found, no caching`, closed.status === 404 && JSON.parse(closed.body).code === "line_not_found" && closed.cache === "no-store", closed);
  const cases: [string, Record<string, string>][] = [
    ["missing conversation (random id)", { conversation: crypto.randomUUID(), line: `L${lineA}` }],
    ["malformed conversation id", { conversation: "abc'; --", line: `L${lineA}` }],
    ["no conversation id", { line: `L${lineA}` }],
    [`someone else's line: ${b.name} can see it, ${a.name} cannot`, { conversation: convA.id, line: `L${lineB}` }],
    [`someone else's conversation: ${a.name}'s conversation, the browser names ${b.name}`, { conversation: convA.id, line: `L${lineA}`, person: b.email }],
    [`${b.name}'s conversation, a line of a meeting visible only to ${a.name} (the browser names ${a.name})`, { conversation: convB.id, line: `L${lineA}`, person: a.email }],
    ["line of the other copy (visible, but the meeting is shown through the other one)", { conversation: convA.id, line: `L${copyLine}` }],
    ["missing line", { conversation: convA.id, line: "L999999999999" }],
    ["line without L", { conversation: convA.id, line: String(lineA) }],
    ["malformed line", { conversation: convA.id, line: `L${lineA}x` }],
    ["no line id", { conversation: convA.id }],
    ["meeting id instead of a line", { conversation: convA.id, line: `M${openA.meetingId}` }],
    ["conversation from an old chat version (sandbox ids)", { conversation: convOld.id, line: `L${lineA}` }],
  ];
  if (convGone) cases.push([`conversation of former employee ${removed!.name}`, { conversation: convGone.id, line: `L${lineA}` }]);
  for (const [name, p] of cases) {
    const r = await ask(p);
    check(`${name}: same response as a hidden line`, r.status === closed.status && r.body === closed.body && r.cache === closed.cache, r);
  }

  const ok = await ask({ conversation: convA.id, line: `L${lineA}` });
  const okBody = ok.status === 200 ? (JSON.parse(ok.body) as LineContext) : null;
  check(
    `own visible line: 200, context from the shown recording (person from the conversation, the browser names no one)`,
    ok.status === 200 && contextProblems(ref, openA, lineA, 3, 3, okBody).length === 0,
    okBody ? contextProblems(ref, openA, lineA, 3, 3, okBody) : ok,
  );
  const okClaim = await ask({ conversation: convA.id, line: `L${lineA}`, person: a.email.toUpperCase() });
  check("the browser names the same person (email in different case): same 200 response", okClaim.status === 200 && okClaim.body === ok.body, okClaim.status);
  const okB = await ask({ conversation: convB.id, line: `L${lineB}`, person: b.email });
  check(`${b.name}'s conversation: their line is returned (access follows the conversation's person)`, okB.status === 200, okB.status);
  const wide = await ask({ conversation: convA.id, line: `L${lineA}`, before: "20", after: "20" });
  check("before and after of 20 are allowed", wide.status === 200, wide.status);
  for (const [name, p] of [
    ["before 21 is over the limit", { before: "21" }],
    ["after −1", { after: "-1" }],
    ["before is not a number", { before: "abc" }],
  ] as [string, Record<string, string>][]) {
    const r = await ask({ conversation: convA.id, line: `L${lineA}`, ...p });
    check(`${name}: 400 bad request, no data`, r.status === 400 && JSON.parse(r.body).code === "bad_request" && !r.body.includes("lines"), r);
  }
  info(`A = ${a.name} (${visA.size} meetings visible), B = ${b.name} (${visB.size}); line hidden from A L${closedLine} (M${closedM}), other person's L${lineB} (M${mB.meetingId}), copy L${copyLine} (M${dm})`);
}

async function main(): Promise<number> {
  console.log("Access checks for a line with context (Source panel), no model: real test data (schema mm)");
  const started = performance.now();
  const refDb = createDbClient();
  await refDb.connect();
  await refDb.query("SET default_transaction_read_only = on");
  chatDb = createChatDbClient();
  await chatDb.connect();
  await chatDb.query("SET default_transaction_read_only = on");
  run = async (fn) => fn(chatDb);
  try {
    const ref = await loadRef(refDb);
    const visOf = new Map<number, Map<number, VisibleMeeting>>();
    for (const e of ref.employees) visOf.set(e.id, new Map((await visibleMeetings(refDb, e.id)).map((v) => [v.meetingId, v])));
    await lockChecks(ref, visOf);
    await copyChecks(ref, visOf);
    await boundaryChecks(ref, visOf);
    await outsiderChecks(ref, visOf);
    await responseChecks(ref, visOf);
    group = "no model";
    const voyage = voyageTokensUsed();
    check("Voyage requests: 0 (this script does not load Claude at all)", voyage.requests === 0, voyage);
  } finally {
    await refDb.end().catch(() => undefined);
    await chatDb.end().catch(() => undefined);
  }

  let last = "";
  for (const c of checks) {
    if (c.group !== last) {
      console.log(`\n${c.group}`);
      last = c.group;
    }
    console.log(`  ${c.passed ? "OK    " : "FAILED"} ${c.name}${c.detail ? `\n         ${c.detail}` : ""}`);
  }
  if (infos.length) {
    console.log("\nNotes");
    for (const i of infos) console.log(`  ${i}`);
  }
  const passed = checks.filter((c) => c.passed).length;
  console.log();
  console.log(`Result: ${passed} of ${checks.length} checks passed in ${Math.round((performance.now() - started) / 1000)} s. Claude and Voyage requests: 0.`);
  console.log(passed === checks.length ? "ALL PASSED" : "SOME CHECKS FAILED");
  return passed === checks.length ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error("Check crashed:", e instanceof Error ? e.message : "Error");
    process.exitCode = 1;
  },
);
