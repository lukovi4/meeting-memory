// Loads everything dedup needs from the database (schema mm): thresholds,
// recordings with time, participants and text, meetings, and duplicate questions.

import type { ClientBase } from "pg";

import { spokenWords, wordPairs } from "./text";

/** Question kind "Is this the same meeting?". */
export const SAME_MEETING = "is_same_meeting";

/** Setting: word-pair share at or above which a pair is merged automatically. */
export const MERGE_THRESHOLD_KEY = "duplicate_threshold";
/** Setting: share at or above which a person gets the hint "Possibly the same meeting". */
export const HINT_THRESHOLD_KEY = "duplicate_hint_threshold";

export type Thresholds = {
  /** At or above: merge automatically (unless time or people disagree). */
  merge: number;
  /** At or above but below merge: hint to a person. Below: different meetings. */
  hint: number;
};

export async function readThresholds(db: ClientBase): Promise<Thresholds> {
  const res = await db.query<{ key: string; value: string }>(
    "SELECT key, value FROM mm.settings WHERE key = ANY($1::text[])",
    [[MERGE_THRESHOLD_KEY, HINT_THRESHOLD_KEY]],
  );
  const map = new Map(res.rows.map((r) => [r.key, r.value.trim()]));
  const need = (key: string): number => {
    const raw = map.get(key);
    // Without a threshold dedup would merge everything or nothing; failing is safer.
    if (!raw) throw new Error(`mm.settings has no ${key}: cannot merge duplicates (load settings with npm run db:load-lists)`);
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 0 || v > 1) throw new Error(`setting ${key} must be a number from 0 to 1, got "${raw}"`);
    return v;
  };
  const merge = need(MERGE_THRESHOLD_KEY);
  const hint = need(HINT_THRESHOLD_KEY);
  if (hint > merge) {
    throw new Error(`hint threshold ${HINT_THRESHOLD_KEY} = ${hint} is above merge threshold ${MERGE_THRESHOLD_KEY} = ${merge}`);
  }
  return { merge, hint };
}

export type DedupRecording = {
  id: number;
  meetingId: number;
  startedAt: Date | null;
  durationSec: number | null;
  /** Has a participant list (not just names from the transcript). */
  hasList: boolean;
  /** Employees matched by email among participants: distinct ids, ascending. */
  employees: number[];
  organizerEmployeeId: number | null;
  /** Number of spoken words in the transcript. */
  wordCount: number;
  /** Distinct adjacent word pairs of the transcript. */
  pairs: Set<string>;
};

/** Recordings with everything needed for comparison, ordered by id. */
export async function loadDedupRecordings(db: ClientBase): Promise<DedupRecording[]> {
  const recs = await db.query<{
    id: string;
    meeting_id: string;
    started_at: Date | null;
    duration_sec: number | null;
    organizer_employee_id: string | null;
    has_list: boolean;
    employees: string[] | null;
  }>(
    `SELECT r.id, r.meeting_id, r.started_at, r.duration_sec, r.organizer_employee_id,
            EXISTS (SELECT 1 FROM mm.participants p
                     WHERE p.recording_id = r.id AND p.source = 'list') AS has_list,
            (SELECT array_agg(DISTINCT p.employee_id ORDER BY p.employee_id)
               FROM mm.participants p
              WHERE p.recording_id = r.id AND p.employee_id IS NOT NULL) AS employees
       FROM mm.recordings r
      ORDER BY r.id`,
  );
  const turns = await db.query<{ recording_id: string; text: string }>(
    "SELECT recording_id, text FROM mm.turns ORDER BY recording_id, seq",
  );
  const texts = new Map<number, string[]>();
  for (const t of turns.rows) {
    const id = Number(t.recording_id);
    const list = texts.get(id) ?? [];
    list.push(t.text);
    texts.set(id, list);
  }
  return recs.rows.map((r) => {
    const ws = spokenWords(texts.get(Number(r.id)) ?? []);
    return {
      id: Number(r.id),
      meetingId: Number(r.meeting_id),
      startedAt: r.started_at,
      durationSec: r.duration_sec,
      hasList: r.has_list,
      employees: (r.employees ?? []).map(Number),
      organizerEmployeeId: r.organizer_employee_id === null ? null : Number(r.organizer_employee_id),
      wordCount: ws.length,
      pairs: wordPairs(ws),
    };
  });
}

/** Meeting id -> primary recording id. */
export async function loadMeetings(db: ClientBase): Promise<Map<number, number>> {
  const res = await db.query<{ id: string; primary_recording_id: string }>(
    "SELECT id, primary_recording_id FROM mm.meetings",
  );
  return new Map(res.rows.map((r) => [Number(r.id), Number(r.primary_recording_id)]));
}

export type SameMeetingQuestion = {
  id: number;
  /** Normalized order: the lower recording id comes first. */
  recordingId: number;
  otherRecordingId: number;
  askedEmployeeId: number;
  answer: string | null;
};

export async function loadSameMeetingQuestions(db: ClientBase): Promise<SameMeetingQuestion[]> {
  const res = await db.query<{
    id: string;
    recording_id: string;
    other_recording_id: string | null;
    asked_employee_id: string;
    answer: string | null;
  }>(
    `SELECT id, recording_id, other_recording_id, asked_employee_id, answer
       FROM mm.questions WHERE kind = $1 ORDER BY id`,
    [SAME_MEETING],
  );
  const out: SameMeetingQuestion[] = [];
  for (const r of res.rows) {
    if (r.other_recording_id === null) continue; // not about a pair
    const a = Number(r.recording_id);
    const b = Number(r.other_recording_id);
    out.push({
      id: Number(r.id),
      recordingId: Math.min(a, b),
      otherRecordingId: Math.max(a, b),
      askedEmployeeId: Number(r.asked_employee_id),
      answer: r.answer,
    });
  }
  return out;
}

/** Pair key: "lowerId|higherId". */
export function pairKey(a: number, b: number): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}
