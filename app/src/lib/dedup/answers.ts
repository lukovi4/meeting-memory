// People's answers about duplicates.
//
// - An answer to the hint "Possibly the same meeting" is stored in mm.questions
//   and dedup is recomputed. "Yes" merges the pair; "no" keeps it apart for good.
// - A report "these are different meetings" on an already merged pair creates
//   a question row answered "no" at once, with the reporter as the asked
//   employee. The link is removed.
// Answers survive a recompute. The caller owns the transaction.

import type { ClientBase } from "pg";

import type { AnswerValue } from "../access/answers";
import { visibleRecordingIds } from "../access/visibility";
import { type DedupSummary, runDedup } from "./compute";
import { loadDedupRecordings, loadSameMeetingQuestions, pairKey, readThresholds, SAME_MEETING } from "./data";
import { checkPair } from "./rules";

export type SameMeetingResult = {
  questionId: number;
  recordingId: number;
  otherRecordingId: number;
  /** Whether the pair ends up in one meeting after the recompute. */
  together: boolean;
  summary: DedupSummary;
};

async function sameMeeting(db: ClientBase, a: number, b: number): Promise<boolean> {
  const res = await db.query<{ n: string }>(
    "SELECT count(DISTINCT meeting_id) AS n FROM mm.recordings WHERE id = ANY($1::bigint[])",
    [[a, b]],
  );
  return Number(res.rows[0].n) === 1;
}

/** Stores an answer to "Is this the same meeting?" and merges or splits the pair. */
export async function applySameMeetingAnswer(
  db: ClientBase,
  questionId: number,
  answer: AnswerValue,
): Promise<SameMeetingResult> {
  if (answer !== "yes" && answer !== "no") throw new Error(`answer must be "yes" or "no", got "${answer}"`);
  const res = await db.query<{ kind: string; recording_id: string; other_recording_id: string | null }>(
    "SELECT kind, recording_id, other_recording_id FROM mm.questions WHERE id = $1",
    [questionId],
  );
  const q = res.rows[0];
  if (!q) throw new Error(`question ${questionId} does not exist`);
  if (q.kind !== SAME_MEETING || q.other_recording_id === null) {
    throw new Error(`question ${questionId} (${q.kind}) is not a duplicate question`);
  }
  await db.query("UPDATE mm.questions SET answer = $2, answered_at = now() WHERE id = $1", [questionId, answer]);
  const summary = await runDedup(db);
  const a = Number(q.recording_id);
  const b = Number(q.other_recording_id);
  return { questionId, recordingId: a, otherRecordingId: b, together: await sameMeeting(db, a, b), summary };
}

/**
 * An employee reports that a merged pair is two different meetings. Only
 * someone who can see both recordings may do so: a closed recording must not
 * even reveal that it exists.
 */
export async function reportDifferentMeetings(
  db: ClientBase,
  employeeId: number,
  recordingId: number,
  otherRecordingId: number,
): Promise<SameMeetingResult> {
  const [a, b] = recordingId < otherRecordingId ? [recordingId, otherRecordingId] : [otherRecordingId, recordingId];
  if (a === b) throw new Error("two different recordings are required");
  if (!(await sameMeeting(db, a, b))) throw new Error(`recordings ${a} and ${b} are not merged into one meeting`);
  const visible = new Set(await visibleRecordingIds(db, employeeId));
  if (!visible.has(a) || !visible.has(b)) {
    throw new Error(`employee ${employeeId} cannot see both recordings and cannot report them`);
  }
  const ins = await db.query<{ id: string }>(
    `INSERT INTO mm.questions
            (kind, recording_id, other_recording_id, asked_employee_id, asked_at, answer, answered_at)
     VALUES ($1, $2, $3, $4, now(), 'no', now()) RETURNING id`,
    [SAME_MEETING, a, b, employeeId],
  );
  const summary = await runDedup(db);
  return {
    questionId: Number(ins.rows[0].id),
    recordingId: a,
    otherRecordingId: b,
    together: await sameMeeting(db, a, b),
    summary,
  };
}

/**
 * Returns the database to "no duplicate answers yet" (for checks): answers to
 * hints are cleared while the hints stay asked; "different meetings" reports
 * (a "no" on a pair the rules merge by themselves) are deleted. Dedup is then
 * recomputed. Access questions are left alone.
 */
export async function resetSameMeetingAnswers(db: ClientBase): Promise<{ answers: number; reports: number }> {
  const questions = (await loadSameMeetingQuestions(db)).filter((q) => q.answer !== null);
  if (questions.length === 0) return { answers: 0, reports: 0 };
  const thresholds = await readThresholds(db);
  const byId = new Map((await loadDedupRecordings(db)).map((r) => [r.id, r]));
  const verdict = new Map<string, string>();
  const reports: number[] = [];
  const answers: number[] = [];
  for (const q of questions) {
    const k = pairKey(q.recordingId, q.otherRecordingId);
    if (!verdict.has(k)) {
      const a = byId.get(q.recordingId);
      const b = byId.get(q.otherRecordingId);
      verdict.set(k, a && b ? checkPair(a, b, thresholds).verdict : "separate");
    }
    // Hints are only raised for doubtful pairs, so a "no" on a pair the rules
    // merge by themselves is a person's report, not an answer to a hint.
    if (q.answer === "no" && verdict.get(k) === "merge") reports.push(q.id);
    else answers.push(q.id);
  }
  if (reports.length) await db.query("DELETE FROM mm.questions WHERE id = ANY($1::bigint[])", [reports]);
  if (answers.length) {
    await db.query("UPDATE mm.questions SET answer = NULL, answered_at = NULL WHERE id = ANY($1::bigint[])", [answers]);
  }
  await runDedup(db);
  return { answers: answers.length, reports: reports.length };
}
