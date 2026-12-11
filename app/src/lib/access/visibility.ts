// Who sees what: the single read path for access rights.
//
// An employee who has not left the company sees a recording if any of these holds:
// - base_audience = participants and they are a participant matched by email;
// - base_audience = organizer and they are the organizer;
// - the recording is open to a group they currently belong to: a group from the
//   employee groups list, the vacancy's hiring team, or all hiring teams
//   (hiring_team). Groups never open a recording closed by rule 1;
// - they have an unrevoked manual grant (personal, via a group, or via a
//   vacancy's hiring team).
// A recording with no computed access is visible to nobody; there is no admin
// bypass. Group membership is checked at query time.
//
// The query is a UNION of plain joins so the database computes the visible set
// once per query rather than once per recording.

import type { ClientBase } from "pg";

import { HIRING_TEAM_GROUP } from "./rules";

/**
 * Subquery returning the ids of recordings the employee can see now.
 *
 * @param employeeId SQL expression for mm.employees.id, usually a parameter such as "$1"
 */
function visibleRecordingsSql(employeeId: string): string {
  // Every branch joins the (still employed) employee.
  const me = `mm.employees vis_me ON vis_me.id = ${employeeId} AND vis_me.removed_at IS NULL`;
  // Groups open a recording only if it was not closed by rule 1.
  const groupsMayOpen = "mm.recording_access vis_ra ON vis_ra.recording_id = vis_g.recording_id AND vis_ra.rule_no <> 1";
  const granted = "mm.recording_access vis_ra ON vis_ra.recording_id = vis_mg.recording_id";
  return `
  SELECT vis_ra.recording_id
    FROM mm.recording_access vis_ra
    JOIN mm.participants vis_p ON vis_p.recording_id = vis_ra.recording_id
    JOIN ${me} AND vis_me.id = vis_p.employee_id
   WHERE vis_ra.base_audience = 'participants'
  UNION
  SELECT vis_ra.recording_id
    FROM mm.recording_access vis_ra
    JOIN mm.recordings vis_r ON vis_r.id = vis_ra.recording_id
    JOIN ${me} AND vis_me.id = vis_r.organizer_employee_id
   WHERE vis_ra.base_audience = 'organizer'
  UNION
  SELECT vis_g.recording_id
    FROM mm.recording_groups vis_g
    JOIN ${groupsMayOpen}
    JOIN mm.employee_groups vis_eg ON vis_eg.group_name = vis_g.group_name
    JOIN ${me} AND vis_me.id = vis_eg.employee_id
  UNION
  SELECT vis_g.recording_id
    FROM mm.recording_groups vis_g
    JOIN ${groupsMayOpen}
    JOIN mm.hiring_team vis_ht ON vis_ht.vacancy_id = vis_g.vacancy_id
    JOIN ${me} AND vis_me.id = vis_ht.employee_id
  UNION
  SELECT vis_g.recording_id
    FROM mm.recording_groups vis_g
    JOIN ${groupsMayOpen}
    JOIN ${me}
   WHERE vis_g.group_name = '${HIRING_TEAM_GROUP}'
     AND EXISTS (SELECT 1 FROM mm.hiring_team vis_ht WHERE vis_ht.employee_id = vis_me.id)
  UNION
  SELECT vis_mg.recording_id
    FROM mm.manual_grants vis_mg
    JOIN ${granted}
    JOIN ${me} AND vis_me.id = vis_mg.grantee_employee_id
   WHERE vis_mg.revoked_at IS NULL
  UNION
  SELECT vis_mg.recording_id
    FROM mm.manual_grants vis_mg
    JOIN ${granted}
    JOIN mm.employee_groups vis_eg ON vis_eg.group_name = vis_mg.grantee_group
    JOIN ${me} AND vis_me.id = vis_eg.employee_id
   WHERE vis_mg.revoked_at IS NULL
  UNION
  SELECT vis_mg.recording_id
    FROM mm.manual_grants vis_mg
    JOIN ${granted}
    JOIN mm.hiring_team vis_ht ON vis_ht.vacancy_id = vis_mg.vacancy_id
    JOIN ${me} AND vis_me.id = vis_ht.employee_id
   WHERE vis_mg.revoked_at IS NULL
  UNION
  SELECT vis_mg.recording_id
    FROM mm.manual_grants vis_mg
    JOIN ${granted}
    JOIN ${me}
   WHERE vis_mg.revoked_at IS NULL
     AND vis_mg.grantee_group = '${HIRING_TEAM_GROUP}'
     AND EXISTS (SELECT 1 FROM mm.hiring_team vis_ht WHERE vis_ht.employee_id = vis_me.id)`;
}

/**
 * SQL condition "the employee can see this recording", for use in any query,
 * e.g. `WHERE ${recordingVisibleSql("f.recording_id", "$1")}`.
 *
 * @param recordingId SQL expression for mm.recordings.id
 * @param employeeId  SQL expression for mm.employees.id, usually a parameter
 */
export function recordingVisibleSql(recordingId: string, employeeId: string): string {
  return `${recordingId} IN (${visibleRecordingsSql(employeeId)})`;
}

/** Ids of the recordings this employee can see now, ascending. */
export async function visibleRecordingIds(db: ClientBase, employeeId: number): Promise<number[]> {
  const res = await db.query<{ id: string }>(
    `SELECT r.id FROM mm.recordings r
      WHERE ${recordingVisibleSql("r.id", "$1::bigint")}
      ORDER BY r.id`,
    [employeeId],
  );
  return res.rows.map((r) => Number(r.id));
}
