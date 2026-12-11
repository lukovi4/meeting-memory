// Computes recording access and stores it: recording_access, recording_groups,
// recording_companies and new questions to people. Only changes are written, so
// a rerun is a no-op. Rules 1 and 2 stay locked once they fire (rules.ts);
// people's answers and manual grants survive a recompute, and the same question
// is never asked of the same person twice. The caller owns the transaction.

import type { ClientBase } from "pg";

import {
  ACCESS_QUESTION_KINDS,
  type CompanyLink,
  type GroupGrant,
  loadLists,
  loadRecordings,
  loadStored,
  type Lists,
} from "./lists";
import { type Decision, decide, questionKey, RULES_VERSION } from "./rules";

export type ComputeOptions = {
  /** Only these recordings (mm.recordings ids); all when omitted. */
  recordingIds?: number[];
  /** Ignore locked rules 1 and 2 and decide from the current lists. */
  ignoreLocks?: boolean;
};

export type RecordingResult = { recordingId: number; decision: Decision; changed: boolean };

export type ComputeSummary = {
  recordings: number;
  changed: number;
  questionsAdded: number;
  locked: number;
  results: RecordingResult[];
  warnings: string[];
};

const groupKey = (g: GroupGrant) => `${g.groupName ?? ""}|${g.vacancyId ?? ""}`;
const companyKey = (c: CompanyLink) => `${c.companyId}|${c.matchedBy}`;
const sameSet = (a: string[], b: string[]) => [...a].sort().join(",") === [...b].sort().join(",");

export async function computeAccess(
  db: ClientBase,
  opts: ComputeOptions = {},
  preloaded?: Lists,
): Promise<ComputeSummary> {
  const lists = preloaded ?? (await loadLists(db));
  const recs = await loadRecordings(db, opts.recordingIds);
  const stored = await loadStored(
    db,
    recs.map((r) => r.id),
  );
  const summary: ComputeSummary = {
    recordings: recs.length,
    changed: 0,
    questionsAdded: 0,
    locked: 0,
    results: [],
    warnings: [...lists.warnings],
  };

  for (const rec of recs) {
    const s = stored.get(rec.id);
    if (!s) continue;
    const d = decide(rec, lists, s, opts.ignoreLocks ?? false);
    let changed = false;

    if (s.ruleNo !== d.ruleNo || s.baseAudience !== d.baseAudience || s.rulesVersion !== RULES_VERSION) {
      await db.query(
        `INSERT INTO mm.recording_access (recording_id, rule_no, base_audience, rules_version, computed_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (recording_id) DO UPDATE
            SET rule_no = EXCLUDED.rule_no, base_audience = EXCLUDED.base_audience,
                rules_version = EXCLUDED.rules_version, computed_at = EXCLUDED.computed_at`,
        [rec.id, d.ruleNo, d.baseAudience, RULES_VERSION],
      );
      changed = true;
    }

    if (!sameSet(s.groups.map(groupKey), d.groups.map(groupKey))) {
      await db.query("DELETE FROM mm.recording_groups WHERE recording_id = $1", [rec.id]);
      for (const g of d.groups) {
        await db.query(
          "INSERT INTO mm.recording_groups (recording_id, group_name, vacancy_id) VALUES ($1, $2, $3)",
          [rec.id, g.groupName, g.vacancyId],
        );
      }
      changed = true;
    }

    if (!sameSet(s.companies.map(companyKey), d.companies.map(companyKey))) {
      await db.query("DELETE FROM mm.recording_companies WHERE recording_id = $1", [rec.id]);
      for (const c of d.companies) {
        await db.query(
          "INSERT INTO mm.recording_companies (recording_id, company_id, matched_by) VALUES ($1, $2, $3)",
          [rec.id, c.companyId, c.matchedBy],
        );
      }
      changed = true;
    }

    const asked = new Set(s.questions.map(questionKey));
    for (const q of d.questions) {
      const key = questionKey(q);
      if (asked.has(key)) continue;
      asked.add(key);
      await db.query(
        `INSERT INTO mm.questions
                (kind, recording_id, company_id, candidate_id, vacancy_id, asked_employee_id, asked_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())`,
        [q.kind, rec.id, q.companyId, q.candidateId, q.vacancyId, q.askedEmployeeId],
      );
      summary.questionsAdded++;
      changed = true;
    }

    if (changed) summary.changed++;
    if (d.locked) summary.locked++;
    summary.results.push({ recordingId: rec.id, decision: d, changed });
  }
  return summary;
}

/**
 * Erases all computed access, access questions (with their answers) and manual
 * grants. For checks only: in normal operation answers and manual grants are
 * never erased. Duplicate questions are left alone.
 */
export async function forgetAccess(db: ClientBase): Promise<void> {
  await db.query("DELETE FROM mm.manual_grants");
  await db.query("DELETE FROM mm.questions WHERE kind = ANY($1::text[])", [[...ACCESS_QUESTION_KINDS]]);
  await db.query("DELETE FROM mm.recording_groups");
  await db.query("DELETE FROM mm.recording_companies");
  await db.query("DELETE FROM mm.recording_access");
}
