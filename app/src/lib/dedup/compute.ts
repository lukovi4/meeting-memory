// Merges duplicate recordings and stores the result: recordings.meeting_id,
// meetings, and hints to people (is_same_meeting questions).
//
// 1. Every pair of recordings is checked by the rules (rules.ts). All pairs are
//    compared directly, which is instant at this scale; a full system would
//    first look up candidates by rare phrases.
// 2. People's answers override the rules and survive a recompute: "yes" merges
//    the pair, "no" keeps it apart for good. Conflicting answers resolve to
//    "no", as in the access rules.
// 3. Merged pairs are grouped into meetings. A pair that would put recordings
//    answered "no" into one meeting is not merged.
// 4. A meeting's primary recording is the most complete copy
//    (compareCompleteness). Nothing is deleted: the other recording is attached
//    to the primary's meeting and the emptied meeting row is removed.
// 5. A doubtful pair raises the hint "Possibly the same meeting" for whoever
//    attended both meetings and can see both recordings: the organizer if among
//    them, otherwise all of them. Visibility comes only from visibility.ts; the
//    hint never goes to a whole group the recording is open to.
//
// Access is not touched: it is computed per recording. Only changes are
// written, so a rerun is a no-op. The caller owns the transaction.

import type { ClientBase } from "pg";

import { visibleRecordingIds } from "../access/visibility";
import {
  type DedupRecording,
  loadDedupRecordings,
  loadMeetings,
  loadSameMeetingQuestions,
  pairKey,
  readThresholds,
  SAME_MEETING,
  type SameMeetingQuestion,
  type Thresholds,
} from "./data";
import { checkPair, compareCompleteness, type PairCheck } from "./rules";

export type HumanVerdict = "yes" | "no" | "pending";

export type DedupGroup = { recordingIds: number[]; primary: number };

export type MeetingChanges = {
  /** Recordings moved to another meeting. */
  reassigned: number;
  /** Meetings created (a recording got its own meeting again). */
  created: number;
  /** Meetings whose primary recording changed. */
  primaryChanged: number;
  /** Empty meetings removed. */
  deleted: number;
};

export type HintState = {
  check: PairCheck;
  /** People's answer to the hint for this pair. */
  human: HumanVerdict | null;
  /** Who should get the hint now (can see both recordings). */
  askedEmployeeIds: number[];
};

export type DedupSummary = {
  recordings: number;
  thresholds: Thresholds;
  /** Pairs that reached the text comparison. */
  compared: PairCheck[];
  /** Pairs merged by the rules. */
  autoMerged: PairCheck[];
  /** Pairs merged by a "yes" answer. */
  humanMerged: [number, number][];
  /** Pairs the rules would merge but a person answered "no". */
  keptApartByAnswer: PairCheck[];
  hints: HintState[];
  questionsAdded: number;
  groups: DedupGroup[];
  meetings: number;
  changes: MeetingChanges;
  warnings: string[];
};

const noChanges = (): MeetingChanges => ({ reassigned: 0, created: 0, primaryChanged: 0, deleted: 0 });
export const changedCount = (c: MeetingChanges) => c.reassigned + c.created + c.primaryChanged + c.deleted;

/** Combined answer per pair: any "no" wins, then any "yes", otherwise pending. */
export function humanVerdicts(questions: SameMeetingQuestion[]): Map<string, HumanVerdict> {
  const answers = new Map<string, (string | null)[]>();
  for (const q of questions) {
    const k = pairKey(q.recordingId, q.otherRecordingId);
    answers.set(k, [...(answers.get(k) ?? []), q.answer]);
  }
  const out = new Map<string, HumanVerdict>();
  for (const [k, list] of answers) {
    out.set(k, list.includes("no") ? "no" : list.includes("yes") ? "yes" : "pending");
  }
  return out;
}

/** Groups recordings into meetings: merged pairs are joined, pairs answered "no" never are. */
function buildGroups(
  recs: DedupRecording[],
  edges: [number, number][],
  apart: Set<string>,
  warn: (a: number, b: number) => void,
): DedupGroup[] {
  const groupOf = new Map<number, Set<number>>(recs.map((r) => [r.id, new Set([r.id])]));
  for (const [a, b] of edges) {
    const ga = groupOf.get(a) as Set<number>;
    const gb = groupOf.get(b) as Set<number>;
    if (ga === gb) continue;
    let blocked = false;
    for (const x of ga) for (const y of gb) if (apart.has(pairKey(x, y))) blocked = true;
    if (blocked) {
      warn(a, b);
      continue;
    }
    for (const y of gb) {
      ga.add(y);
      groupOf.set(y, ga);
    }
  }
  const byId = new Map(recs.map((r) => [r.id, r]));
  const seen = new Set<Set<number>>();
  const groups: DedupGroup[] = [];
  for (const r of recs) {
    const g = groupOf.get(r.id) as Set<number>;
    if (seen.has(g)) continue;
    seen.add(g);
    const members = [...g].sort((x, y) => x - y);
    const primary = members
      .map((id) => byId.get(id) as DedupRecording)
      .sort(compareCompleteness)[0].id;
    groups.push({ recordingIds: members, primary });
  }
  return groups;
}

/**
 * Brings meetings in line with the groups, changing only what differs. A
 * meeting stays with the group holding its current primary recording; a group
 * without one takes a free meeting of one of its recordings, or a new one.
 */
async function writeMeetings(
  db: ClientBase,
  recs: DedupRecording[],
  meetings: Map<number, number>,
  groups: DedupGroup[],
): Promise<MeetingChanges> {
  const changes = noChanges();
  const meetingOf = new Map(recs.map((r) => [r.id, r.meetingId]));
  const claimed = new Set<number>();
  const target = new Map<DedupGroup, number>();
  const claim = (g: DedupGroup, m: number | undefined): void => {
    if (m === undefined || target.has(g) || claimed.has(m) || !meetings.has(m)) return;
    claimed.add(m);
    target.set(g, m);
  };
  for (const g of groups) {
    const m = meetingOf.get(g.primary);
    if (m !== undefined && g.recordingIds.includes(meetings.get(m) ?? -1)) claim(g, m);
  }
  for (const g of groups) claim(g, meetingOf.get(g.primary));
  for (const g of groups) for (const r of g.recordingIds) claim(g, meetingOf.get(r));

  for (const g of groups) {
    let m = target.get(g);
    if (m === undefined) {
      const res = await db.query<{ id: string }>(
        "SELECT nextval(pg_get_serial_sequence('mm.meetings', 'id')) AS id",
      );
      m = Number(res.rows[0].id);
      await db.query("INSERT INTO mm.meetings (id, primary_recording_id) VALUES ($1, $2)", [m, g.primary]);
      changes.created++;
      target.set(g, m);
    } else if (meetings.get(m) !== g.primary) {
      await db.query("UPDATE mm.meetings SET primary_recording_id = $2 WHERE id = $1", [m, g.primary]);
      changes.primaryChanged++;
    }
    const move = g.recordingIds.filter((r) => meetingOf.get(r) !== m);
    if (move.length) {
      await db.query("UPDATE mm.recordings SET meeting_id = $1 WHERE id = ANY($2::bigint[])", [m, move]);
      changes.reassigned += move.length;
    }
  }
  const empty = [...meetings.keys()].filter((m) => !claimed.has(m));
  if (empty.length) {
    await db.query("DELETE FROM mm.meetings WHERE id = ANY($1::bigint[])", [empty]);
    changes.deleted += empty.length;
  }
  return changes;
}

/** Who attended per the recording: employees matched by email, or the organizer when there is no list. */
function tookPart(r: DedupRecording): number[] {
  if (r.hasList) return r.employees;
  return r.organizerEmployeeId === null ? [] : [r.organizerEmployeeId];
}

/**
 * Hint recipients for a pair: those who attended both and can see both
 * recordings; only the organizer if they are among them.
 */
async function hintRecipients(
  db: ClientBase,
  a: DedupRecording,
  b: DedupRecording,
  visible: Map<number, Set<number>>,
): Promise<number[]> {
  const inB = new Set(tookPart(b));
  const both = [...new Set(tookPart(a))].filter((e) => inB.has(e));
  const seeBoth: number[] = [];
  for (const e of both) {
    if (!visible.has(e)) visible.set(e, new Set(await visibleRecordingIds(db, e)));
    const v = visible.get(e) as Set<number>;
    if (v.has(a.id) && v.has(b.id)) seeBoth.push(e);
  }
  const organizers = seeBoth.filter((e) => e === a.organizerEmployeeId || e === b.organizerEmployeeId);
  return (organizers.length ? organizers : seeBoth).sort((x, y) => x - y);
}

/** Merges duplicates by the rules and people's answers and stores the result. */
export async function runDedup(db: ClientBase): Promise<DedupSummary> {
  const thresholds = await readThresholds(db);
  const recs = await loadDedupRecordings(db);
  const meetings = await loadMeetings(db);
  const questions = await loadSameMeetingQuestions(db);
  const human = humanVerdicts(questions);
  const byId = new Map(recs.map((r) => [r.id, r]));
  const warnings: string[] = [];

  const compared: PairCheck[] = [];
  for (let i = 0; i < recs.length; i++) {
    for (let j = i + 1; j < recs.length; j++) {
      const c = checkPair(recs[i], recs[j], thresholds);
      if (c.text !== null) compared.push(c);
    }
  }

  // Edges: "yes" answers first, then rule merges from the most similar pair down.
  const apart = new Set<string>();
  const yes: [number, number][] = [];
  for (const [k, v] of human) {
    const [a, b] = k.split("|").map(Number);
    if (v === "no") apart.add(k);
    if (v === "yes") yes.push([a, b]);
  }
  yes.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const ruled = compared
    .filter((c) => c.verdict === "merge")
    .sort((x, y) => (y.text?.share ?? 0) - (x.text?.share ?? 0) || x.a - y.a || x.b - y.b);
  const keptApartByAnswer = ruled.filter((c) => apart.has(pairKey(c.a, c.b)));
  const autoEdges = ruled.filter((c) => !apart.has(pairKey(c.a, c.b)) && human.get(pairKey(c.a, c.b)) !== "yes");
  const groups = buildGroups(
    recs,
    [...yes, ...autoEdges.map((c): [number, number] => [c.a, c.b])],
    apart,
    (a, b) => warnings.push(`recordings ${a} and ${b} not merged: the meeting would contain recordings answered "no"`),
  );
  const groupOf = new Map<number, DedupGroup>();
  for (const g of groups) for (const r of g.recordingIds) groupOf.set(r, g);
  const together = (a: number, b: number) => groupOf.get(a) === groupOf.get(b);

  const changes = await writeMeetings(db, recs, meetings, groups);

  // Hints: unanswered doubtful pairs not already in one meeting.
  const asked = new Set(questions.map((q) => `${pairKey(q.recordingId, q.otherRecordingId)}|${q.askedEmployeeId}`));
  const visible = new Map<number, Set<number>>();
  const hints: HintState[] = [];
  let questionsAdded = 0;
  for (const c of compared.filter((x) => x.verdict === "hint")) {
    const k = pairKey(c.a, c.b);
    const h = human.get(k) ?? null;
    const state: HintState = { check: c, human: h, askedEmployeeIds: [] };
    hints.push(state);
    if (h === "yes" || h === "no" || together(c.a, c.b)) continue;
    const to = await hintRecipients(db, byId.get(c.a) as DedupRecording, byId.get(c.b) as DedupRecording, visible);
    state.askedEmployeeIds = to;
    if (to.length === 0) warnings.push(`nobody to ask about recordings ${c.a} and ${c.b}: no one attended both meetings and can see both recordings`);
    for (const e of to) {
      if (asked.has(`${k}|${e}`)) continue;
      asked.add(`${k}|${e}`);
      await db.query(
        `INSERT INTO mm.questions (kind, recording_id, other_recording_id, asked_employee_id, asked_at)
         VALUES ($1, $2, $3, $4, now())`,
        [SAME_MEETING, c.a, c.b, e],
      );
      questionsAdded++;
    }
  }

  return {
    recordings: recs.length,
    thresholds,
    compared,
    autoMerged: autoEdges.filter((c) => together(c.a, c.b)),
    humanMerged: yes.filter(([a, b]) => together(a, b)),
    keptApartByAnswer,
    hints,
    questionsAdded,
    groups,
    meetings: groups.length,
    changes,
    warnings,
  };
}

/**
 * Resets dedup (for checks): every recording gets its own meeting again and
 * duplicate questions are erased with their answers. Access is not touched.
 */
export async function forgetDedup(db: ClientBase): Promise<MeetingChanges> {
  await db.query("DELETE FROM mm.questions WHERE kind = $1", [SAME_MEETING]);
  const recs = await loadDedupRecordings(db);
  const meetings = await loadMeetings(db);
  return writeMeetings(
    db,
    recs,
    meetings,
    recs.map((r) => ({ recordingIds: [r.id], primary: r.id })),
  );
}
