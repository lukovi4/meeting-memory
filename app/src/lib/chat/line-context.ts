// A transcript line with its surrounding lines for the chat's "Source" panel:
// by conversation id and line id (L...), the meeting details and neighbouring
// lines of the same recording.
//
// Access: the person is the one the conversation is pinned to (store.ts), not
// whoever the browser names. A line is found only through visibleMeetingsSql,
// and only if its recording is the one the person sees the meeting through. A
// hidden line, a line of an unshown duplicate recording, a missing line, a
// missing conversation and someone else's conversation all get the same
// "no such line" answer.

import { visibleMeetingsSql } from "../dedup/meetings";
import { createMmArchive, employeeId, TOOL_TITLES, withChatDb, type DbRunner, type Who } from "./archive";
import { getConversation } from "./store";

/** Maximum lines before and after per request. */
export const LINE_CONTEXT_LIMIT = 20;
/** Default lines before and after. */
export const LINE_CONTEXT_AROUND = 3;

/** Meeting details, from the recording the person sees the meeting through. */
export type LineContextMeeting = {
  /** M... */
  meeting_id: string;
  title: string;
  /** Start date in Europe/Berlin, YYYY-MM-DD; null if the recording has no date. */
  date: string | null;
  /** Start in Europe/Berlin, "YYYY-MM-DD HH:MM"; null if the recording has no start time. */
  started_at: string | null;
  clients: string[];
  /** Participants grouped by who they are: { "employee": [...], "client: Acme": [...], ... }. */
  participants: Record<Who, string[]>;
  /** Lines in the shown recording. */
  line_count: number;
  /**
   * The meeting's recordings visible to the person (Meet, Zoom, Teams), the
   * shown one first. Two means the meeting was recorded twice; lines are from the first.
   */
  recordings: string[];
};

export type LineContextLine = {
  /** L... */
  id: string;
  /** Position in the meeting, 1-based. */
  n: number;
  speaker: string;
  who: Who;
  /** Seconds from the recording start; null if unknown. */
  offset_sec: number | null;
  text: string;
};

/** Response of GET /api/chat/line. */
export type LineContext = {
  meeting: LineContextMeeting;
  /** The requested line (included in lines). */
  line_id: string;
  /** In meeting order. */
  lines: LineContextLine[];
  /** There are lines before the first one shown. */
  has_before: boolean;
  /** There are lines after the last one shown. */
  has_after: boolean;
};

export type LineContextQuery = {
  /** L... */
  lineId: string;
  before: number;
  after: number;
};

/** The single answer for anything missing or not visible to the person. */
export const LINE_NOT_FOUND = { error: "no such line", code: "line_not_found" } as const;

/** "L123" -> "123" (a string, since the id is a bigint); otherwise null. */
function lineNumber(id: unknown): string | null {
  if (typeof id !== "string") return null;
  const m = /^L([1-9]\d{0,17})$/.exec(id.trim());
  return m ? m[1] : null;
}

/**
 * A line with its context on behalf of a person (email). null if the line does
 * not exist or is not in the recording the person sees the meeting through.
 * The window [seq - before, seq + after] is clipped to the recording's lines.
 */
export async function lineContextFor(
  person: string,
  q: LineContextQuery,
  run: DbRunner = withChatDb,
): Promise<LineContext | null> {
  const turnId = lineNumber(q.lineId);
  if (turnId === null || !person.trim()) return null;
  const before = Math.max(0, Math.min(LINE_CONTEXT_LIMIT, Math.trunc(q.before)));
  const after = Math.max(0, Math.min(LINE_CONTEXT_LIMIT, Math.trunc(q.after)));
  return run(async (db) => {
    const emp = await employeeId(db, person);
    if (emp === null) return null;

    const target = await db.query<{
      meeting_id: string;
      recording_id: string;
      seq: number;
      first_seq: number;
      last_seq: number;
      started_at: string | null;
      tools: string[] | null;
    }>(
      `WITH vm AS (${visibleMeetingsSql("$1::bigint")})
       SELECT vm.meeting_id, vm.recording_id, t.seq,
              (SELECT min(t2.seq) FROM mm.turns t2 WHERE t2.recording_id = vm.recording_id) AS first_seq,
              (SELECT max(t2.seq) FROM mm.turns t2 WHERE t2.recording_id = vm.recording_id) AS last_seq,
              to_char(coalesce(r.started_at,
                               (SELECT min(r2.started_at) FROM mm.recordings r2 WHERE r2.id = ANY (vm.recording_ids)))
                        AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD HH24:MI') AS started_at,
              (SELECT array_agg(rr.tool ORDER BY (r3.id = vm.recording_id) DESC, r3.id)
                 FROM mm.recordings r3 JOIN mm.raw_recordings rr ON rr.id = r3.raw_id
                WHERE r3.id = ANY (vm.recording_ids)) AS tools
         FROM mm.turns t
         JOIN vm ON vm.recording_id = t.recording_id
         JOIN mm.recordings r ON r.id = vm.recording_id
        WHERE t.id = $2::bigint`,
      [emp, turnId],
    );
    const hit = target.rows[0];
    if (!hit) return null;
    const from = Math.max(hit.first_seq, hit.seq - before);
    const to = Math.min(hit.last_seq, hit.seq + after);

    // Meeting details and lines via open_meeting on the same connection: it goes
    // through visibleMeetingsSql and the shown recording again.
    const archive = createMmArchive(async (fn) => fn(db));
    const opened = await archive.openMeeting(person, {
      meetingId: `M${hit.meeting_id}`,
      fromLine: from,
      limit: to - from + 1,
    });
    if (!opened) return null;
    const lines = opened.lines.filter((l) => l.n >= from && l.n <= to);
    if (!lines.some((l) => l.id === `L${turnId}`)) return null;

    // Raw time offsets of the same lines (open_meeting gives them only formatted).
    const offsets = await db.query<{ id: string; offset_sec: number | null }>(
      `WITH vm AS (${visibleMeetingsSql("$1::bigint")})
       SELECT t.id, t.offset_sec
         FROM vm JOIN mm.turns t ON t.recording_id = vm.recording_id
        WHERE vm.meeting_id = $2::bigint AND t.seq BETWEEN $3 AND $4`,
      [emp, hit.meeting_id, from, to],
    );
    const offsetOf = new Map(offsets.rows.map((r) => [`L${r.id}`, r.offset_sec]));

    const m = opened.meeting;
    return {
      meeting: {
        meeting_id: m.meeting_id,
        title: m.title,
        date: m.date,
        started_at: hit.started_at,
        clients: m.clients,
        participants: m.participants,
        line_count: m.line_count,
        recordings: (hit.tools ?? []).map((t) => TOOL_TITLES[t] ?? t),
      },
      line_id: `L${turnId}`,
      lines: lines.map((l) => ({
        id: l.id,
        n: l.n,
        speaker: l.speaker,
        who: l.who,
        offset_sec: offsetOf.get(l.id) ?? null,
        text: l.text,
      })),
      has_before: from > hit.first_seq,
      has_after: to < hit.last_seq,
    };
  });
}

/**
 * A line with its context within a conversation, as the person the conversation
 * is pinned to. If the browser names a person (claimedPerson), it must match;
 * access is still computed for the pinned person only. null if the conversation
 * is missing or someone else's, or the line is missing or not visible.
 */
export async function lineContextInConversation(
  input: { conversationId: unknown; lineId: unknown; before: number; after: number; claimedPerson?: unknown },
  run: DbRunner = withChatDb,
): Promise<LineContext | null> {
  if (typeof input.conversationId !== "string" || !input.conversationId || input.conversationId.length > 100) return null;
  const conversation = getConversation(input.conversationId);
  if (!conversation) return null;
  // Line ids refer to schema mm only since chat version 4.
  if ((conversation.chatVersion ?? 0) < 4) return null;
  if (input.claimedPerson !== undefined && input.claimedPerson !== null) {
    if (typeof input.claimedPerson !== "string") return null;
    if (input.claimedPerson.trim().toLowerCase() !== conversation.person.trim().toLowerCase()) return null;
  }
  if (lineNumber(input.lineId) === null) return null;
  return lineContextFor(conversation.person, { lineId: String(input.lineId).trim(), before: input.before, after: input.after }, run);
}

/** Lines before or after: missing means the default; otherwise an integer from 0 to LINE_CONTEXT_LIMIT; null if invalid. */
function countParam(value: string | null): number | null {
  if (value === null || value === "") return LINE_CONTEXT_AROUND;
  if (!/^\d{1,3}$/.test(value)) return null;
  const n = Number(value);
  return n <= LINE_CONTEXT_LIMIT ? n : null;
}

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * GET /api/chat/line. Query: conversation, line (L...), before and after (0–20,
 * default 3), optional person (the browser's choice, checked against the
 * conversation). 200: LineContext; 404: LINE_NOT_FOUND for anything missing or
 * not visible; 400: invalid before/after; 503: the archive did not respond.
 */
export async function lineContextResponse(params: URLSearchParams, run: DbRunner = withChatDb): Promise<Response> {
  const before = countParam(params.get("before"));
  const after = countParam(params.get("after"));
  if (before === null || after === null) {
    return Response.json(
      { error: `before and after must be whole numbers from 0 to ${LINE_CONTEXT_LIMIT}`, code: "bad_request" },
      { status: 400, headers: NO_STORE },
    );
  }
  try {
    const context = await lineContextInConversation(
      {
        conversationId: params.get("conversation"),
        lineId: params.get("line"),
        before,
        after,
        claimedPerson: params.get("person"),
      },
      run,
    );
    if (!context) return Response.json(LINE_NOT_FOUND, { status: 404, headers: NO_STORE });
    return Response.json(context, { headers: NO_STORE });
  } catch {
    return Response.json({ error: "the meeting archive did not respond", code: "archive_unavailable" }, { status: 503, headers: NO_STORE });
  }
}
