// Which meetings an employee sees, and through which recording. Merging never
// widens access:
// - a meeting is visible if at least one of its recordings is;
// - it is shown through the primary recording if visible, otherwise through the
//   visible copy with the lowest id;
// - a closed recording reveals nothing (text, title, participants, or even its
//   existence), so only visible recordings are returned.
// Recording visibility comes only from visibility.ts.

import type { ClientBase } from "pg";

import { recordingVisibleSql } from "../access/visibility";

/**
 * Subquery of meetings the employee can see now. Columns: meeting_id;
 * recording_id, the recording to show it through; recording_ids, all of the
 * meeting's recordings visible to them (bigint[], ascending). Example:
 * `SELECT … FROM (${visibleMeetingsSql("$1")}) vm JOIN mm.recordings r ON r.id = vm.recording_id`.
 *
 * @param employeeId SQL expression for mm.employees.id, usually a parameter such as "$1"
 */
export function visibleMeetingsSql(employeeId: string): string {
  return `
  SELECT vm_r.meeting_id,
         (array_agg(vm_r.id ORDER BY (vm_r.id = vm_m.primary_recording_id) DESC, vm_r.id))[1] AS recording_id,
         array_agg(vm_r.id ORDER BY vm_r.id) AS recording_ids
    FROM mm.recordings vm_r
    JOIN mm.meetings vm_m ON vm_m.id = vm_r.meeting_id
   WHERE ${recordingVisibleSql("vm_r.id", employeeId)}
   GROUP BY vm_r.meeting_id`;
}

export type VisibleMeeting = {
  meetingId: number;
  /** Recording the meeting is shown through: the primary if visible, otherwise a visible copy. */
  recordingId: number;
  /** All of the meeting's recordings visible to the employee, ascending. */
  recordingIds: number[];
};

/** Meetings this employee can see now and the recording to show each through, by meeting id. */
export async function visibleMeetings(db: ClientBase, employeeId: number): Promise<VisibleMeeting[]> {
  const res = await db.query<{ meeting_id: string; recording_id: string; recording_ids: string[] }>(
    `SELECT vm.meeting_id, vm.recording_id, vm.recording_ids
       FROM (${visibleMeetingsSql("$1::bigint")}) vm
      ORDER BY vm.meeting_id`,
    [employeeId],
  );
  return res.rows.map((r) => ({
    meetingId: Number(r.meeting_id),
    recordingId: Number(r.recording_id),
    recordingIds: r.recording_ids.map(Number),
  }));
}
