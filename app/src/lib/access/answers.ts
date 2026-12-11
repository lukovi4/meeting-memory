// People's answers to access questions. An answer is stored in mm.questions
// and its recording is recomputed at once:
// - "yes" to "Is this a client meeting?" opens the recording to sales and links
//   it to the client (matched_by = answer);
// - "yes" to "Is this an interview with the candidate?" / "...for this vacancy?"
//   opens it to the vacancy's hiring team;
// - a protected person's "yes" to "Open to sales?" / "Open to the hiring team?"
//   creates a manual grant (mm.manual_grants); "no" revokes it;
// - "no" or no answer keeps the recording closed.
// The caller owns the transaction.

import type { ClientBase } from "pg";

import { computeAccess, type RecordingResult } from "./compute";
import { ACCESS_QUESTION_KINDS, loadLists } from "./lists";
import { HIRING_TEAM_GROUP } from "./rules";

export type AnswerValue = "yes" | "no";

type QuestionDb = {
  id: string;
  kind: string;
  recording_id: string;
  vacancy_id: string | null;
  asked_employee_id: string;
  answer: string | null;
};

/** Who an "Open the recording to ...?" question grants access to. */
function grantTarget(
  q: QuestionDb,
  salesGroup: string,
): { group: string | null; vacancyId: number | null } | null {
  if (q.kind === "open_to_sales") return { group: salesGroup, vacancyId: null };
  if (q.kind === "open_to_hiring_team") {
    return q.vacancy_id === null
      ? { group: HIRING_TEAM_GROUP, vacancyId: null }
      : { group: null, vacancyId: Number(q.vacancy_id) };
  }
  return null;
}

const SAME_TARGET = `recording_id = $1 AND granted_by_employee_id = $2
   AND grantee_employee_id IS NULL
   AND grantee_group IS NOT DISTINCT FROM $3 AND vacancy_id IS NOT DISTINCT FROM $4`;

export type AnswerResult = {
  questionId: number;
  recordingId: number;
  /** What happened to the manual grant. */
  grant: "created" | "revoked" | "kept" | "none" | "refused";
  note: string | null;
  recompute: RecordingResult | null;
};

/** Stores a person's answer and recomputes that recording. */
export async function applyAnswer(
  db: ClientBase,
  questionId: number,
  answer: AnswerValue,
): Promise<AnswerResult> {
  if (answer !== "yes" && answer !== "no") throw new Error(`answer must be "yes" or "no", got "${answer}"`);
  const res = await db.query<QuestionDb>(
    `SELECT id, kind, recording_id, vacancy_id, asked_employee_id, answer
       FROM mm.questions WHERE id = $1`,
    [questionId],
  );
  const q = res.rows[0];
  if (!q) throw new Error(`question ${questionId} does not exist`);
  if (!(ACCESS_QUESTION_KINDS as readonly string[]).includes(q.kind)) {
    throw new Error(`question ${questionId} (${q.kind}) is not an access question`);
  }
  const recordingId = Number(q.recording_id);
  const askedId = Number(q.asked_employee_id);
  await db.query("UPDATE mm.questions SET answer = $2, answered_at = now() WHERE id = $1", [
    questionId,
    answer,
  ]);

  const lists = await loadLists(db);
  const result: AnswerResult = { questionId, recordingId, grant: "none", note: null, recompute: null };
  const target = grantTarget(q, lists.settings.salesGroup);
  if (target) {
    const asker = lists.employees.get(askedId);
    const params = [recordingId, askedId, target.group, target.vacancyId];
    if (answer === "yes") {
      // Only a still-employed member of the protected group can open the recording.
      if (!asker || asker.removedAt !== null || !asker.groups.has(lists.settings.protectedGroup)) {
        result.grant = "refused";
        result.note = "answered by someone who is not a protected person: no manual grant created";
      } else {
        const active = await db.query(
          `SELECT 1 FROM mm.manual_grants WHERE ${SAME_TARGET} AND revoked_at IS NULL`,
          params,
        );
        if (active.rowCount) result.grant = "kept";
        else {
          await db.query(
            `INSERT INTO mm.manual_grants
                    (recording_id, granted_by_employee_id, grantee_group, vacancy_id, created_at)
             VALUES ($1, $2, $3, $4, now())`,
            params,
          );
          result.grant = "created";
        }
      }
    } else {
      const revoked = await db.query(
        `UPDATE mm.manual_grants SET revoked_at = now() WHERE ${SAME_TARGET} AND revoked_at IS NULL`,
        params,
      );
      if (revoked.rowCount) result.grant = "revoked";
    }
  }

  const summary = await computeAccess(db, { recordingIds: [recordingId] }, lists);
  result.recompute = summary.results[0] ?? null;
  return result;
}

/**
 * Returns the database to "no answers yet" (for checks): clears answers to
 * access questions, deletes manual grants created by "yes" answers and
 * recomputes the affected recordings without locks. The questions stay asked;
 * duplicate questions are left alone.
 */
export async function resetAnswers(db: ClientBase): Promise<{ answers: number; grants: number }> {
  const lists = await loadLists(db);
  const res = await db.query<QuestionDb>(
    `SELECT id, kind, recording_id, vacancy_id, asked_employee_id, answer
       FROM mm.questions
      WHERE kind = ANY($1::text[]) AND answer IS NOT NULL`,
    [[...ACCESS_QUESTION_KINDS]],
  );
  let grants = 0;
  const recordingIds = new Set<number>();
  for (const q of res.rows) {
    recordingIds.add(Number(q.recording_id));
    const target = grantTarget(q, lists.settings.salesGroup);
    if (!target) continue;
    const del = await db.query(`DELETE FROM mm.manual_grants WHERE ${SAME_TARGET}`, [
      Number(q.recording_id),
      Number(q.asked_employee_id),
      target.group,
      target.vacancyId,
    ]);
    grants += del.rowCount ?? 0;
  }
  await db.query(
    `UPDATE mm.questions SET answer = NULL, answered_at = NULL
      WHERE kind = ANY($1::text[]) AND answer IS NOT NULL`,
    [[...ACCESS_QUESTION_KINDS]],
  );
  if (recordingIds.size) {
    await computeAccess(db, { recordingIds: [...recordingIds], ignoreLocks: true }, lists);
  }
  return { answers: res.rows.length, grants };
}
