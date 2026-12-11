// Duplicate-merge reference: the dedup field and is_same_meeting questions in
// tests/fixtures/expected.json. Read only by test:dedup and fixtures:answer-questions;
// the merge code in src/lib/dedup/ never reads it.

import type { ClientBase } from "pg";

import { SAME_MEETING } from "../../src/lib/dedup/data";
import { employeeIdsByEmail, type PlanQuestion, type PlanRecording, recordingIdsByName } from "./access-expected";

export type PlanDedup = {
  /** The other recording of the pair (R003), or null. */
  pair_with: string | null;
  expected: "auto_merge" | "hint_to_human" | "separate" | null;
  is_primary: boolean;
  /** Outcome after the prompt is answered. */
  after_answer: "merged" | "separate" | null;
  /** Recordings that overlap in time but must not be merged. */
  separate_from: string[];
};

export type PlanRecordingWithDedup = PlanRecording & { dedup: PlanDedup };

export function withDedup(plan: PlanRecording[]): PlanRecordingWithDedup[] {
  for (const r of plan) {
    if (!("dedup" in r)) throw new Error(`reference entry ${r.recording} has no dedup field`);
  }
  return plan as PlanRecordingWithDedup[];
}

export const isSameMeetingQuestion = (q: PlanQuestion) => q.kind === SAME_MEETING;

/** Reference duplicate question → question id in the database, or null. Pairs are stored lower id first. */
async function findSameMeetingQuestionId(
  db: ClientBase,
  recordingId: number,
  otherRecordingId: number,
  askedEmployeeId: number,
): Promise<number | null> {
  const res = await db.query<{ id: string }>(
    `SELECT id FROM mm.questions
      WHERE kind = $1 AND recording_id = $2 AND other_recording_id = $3 AND asked_employee_id = $4
      ORDER BY id LIMIT 1`,
    [SAME_MEETING, Math.min(recordingId, otherRecordingId), Math.max(recordingId, otherRecordingId), askedEmployeeId],
  );
  return res.rows[0] ? Number(res.rows[0].id) : null;
}

/** Records the scripted answers to duplicate prompts; returns output lines and counters. */
export async function applyScriptedSameMeetingAnswers(
  db: ClientBase,
  plan: PlanRecording[],
  apply: (questionId: number, answer: "yes" | "no") => Promise<string>,
): Promise<{ applied: number; already: number; noAnswer: number; missing: string[]; lines: string[] }> {
  const recIds = await recordingIdsByName(db);
  const employees = await employeeIdsByEmail(db);
  const out = { applied: 0, already: 0, noAnswer: 0, missing: [] as string[], lines: [] as string[] };
  for (const r of plan) {
    for (const q of r.questions.filter(isSameMeetingQuestion)) {
      const other = q.about.other_recording ?? "?";
      const label = `${r.recording} ${q.kind} → ${q.to} (paired with ${other})`;
      if (q.scripted_answer === null) {
        out.noAnswer++;
        continue;
      }
      const a = recIds.get(r.recording);
      const b = recIds.get(other);
      const asked = employees.get(q.to);
      const qid =
        a === undefined || b === undefined || asked === undefined
          ? null
          : await findSameMeetingQuestionId(db, a, b, asked);
      if (qid === null) {
        out.missing.push(label);
        continue;
      }
      const cur = await db.query<{ answer: string | null }>("SELECT answer FROM mm.questions WHERE id = $1", [qid]);
      if (cur.rows[0]?.answer === q.scripted_answer) {
        out.already++;
        continue;
      }
      const result = await apply(qid, q.scripted_answer);
      out.applied++;
      out.lines.push(`${label}: ${q.scripted_answer} — ${result}`);
    }
  }
  return out;
}
