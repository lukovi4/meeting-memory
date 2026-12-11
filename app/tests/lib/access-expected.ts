// Access reference tests/fixtures/expected.json. Read only by the tests and by the
// fixture step that records scripted answers (fixtures:answer-questions); the access
// rules in src/lib/access/ never read it.

import fs from "node:fs";

import type { ClientBase } from "pg";

import { testIdToRowId } from "../../src/lib/db/world";
import { fixturePath } from "./fixtures";

const EXPECTED_FILE = fixturePath("expected.json");

export type PlanOpen = { group?: string; vacancy?: string; employee?: string; via?: string };
export type PlanCompany = { company: string; matched_by: string };
export type PlanQuestion = {
  kind: string;
  to: string;
  about: { company?: string; candidate?: string; vacancy?: string; other_recording?: string };
  scripted_answer: "yes" | "no" | null;
};
export type PlanRecording = {
  recording: string;
  meeting: string;
  rule_no: number;
  base_audience: string;
  viewers_by_participation: string[];
  left_employees_identified: string[];
  open_to: PlanOpen[];
  companies: PlanCompany[];
  questions: PlanQuestion[];
  after_answers: { rule_no: number; open_to: PlanOpen[]; companies: PlanCompany[] };
  why: string;
};

export function readExpected(file: string = EXPECTED_FILE): PlanRecording[] {
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  if (!Array.isArray(data)) throw new Error(`${file}: expected a list of recordings`);
  return data as PlanRecording[];
}

/** Duplicate prompts are created by the merge step, not by the access rules. */
export const isAccessQuestion = (q: PlanQuestion) => q.kind !== "is_same_meeting";

/** Recording id by file name: R027 → mm.recordings.id. */
export async function recordingIdsByName(db: ClientBase): Promise<Map<string, number>> {
  const res = await db.query<{ id: string; name: string }>(
    `SELECT r.id, regexp_replace(rr.file_name, '\\.[^.]*$', '') AS name
       FROM mm.recordings r JOIN mm.raw_recordings rr ON rr.id = r.raw_id`,
  );
  return new Map(res.rows.map((r) => [r.name, Number(r.id)]));
}

export async function employeeIdsByEmail(db: ClientBase): Promise<Map<string, number>> {
  const res = await db.query<{ id: string; email: string }>("SELECT id, email FROM mm.employees");
  return new Map(res.rows.map((r) => [r.email, Number(r.id)]));
}

/** Reference question → question id in the database, or null if there is none. */
async function findQuestionId(
  db: ClientBase,
  recordingId: number,
  q: PlanQuestion,
  employees: Map<string, number>,
): Promise<number | null> {
  const asked = employees.get(q.to);
  if (asked === undefined) return null;
  const res = await db.query<{ id: string }>(
    `SELECT id FROM mm.questions
      WHERE recording_id = $1 AND kind = $2 AND asked_employee_id = $3
        AND company_id IS NOT DISTINCT FROM $4
        AND candidate_id IS NOT DISTINCT FROM $5
        AND vacancy_id IS NOT DISTINCT FROM $6
      ORDER BY id LIMIT 1`,
    [
      recordingId,
      q.kind,
      asked,
      q.about.company ? testIdToRowId("companies", q.about.company) : null,
      q.about.candidate ? testIdToRowId("candidates", q.about.candidate) : null,
      q.about.vacancy ? testIdToRowId("vacancies", q.about.vacancy) : null,
    ],
  );
  return res.rows[0] ? Number(res.rows[0].id) : null;
}

/** Records the scripted answers; returns output lines and counters. */
export async function applyScriptedAnswers(
  db: ClientBase,
  plan: PlanRecording[],
  apply: (questionId: number, answer: "yes" | "no") => Promise<string>,
): Promise<{ applied: number; already: number; noAnswer: number; missing: string[]; lines: string[] }> {
  const recIds = await recordingIdsByName(db);
  const employees = await employeeIdsByEmail(db);
  const out = { applied: 0, already: 0, noAnswer: 0, missing: [] as string[], lines: [] as string[] };
  for (const r of plan) {
    const rid = recIds.get(r.recording);
    for (const q of r.questions.filter(isAccessQuestion)) {
      const about = Object.values(q.about).join(", ");
      const label = `${r.recording} ${q.kind} → ${q.to} (${about})`;
      if (q.scripted_answer === null) {
        out.noAnswer++;
        continue;
      }
      const qid = rid === undefined ? null : await findQuestionId(db, rid, q, employees);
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
