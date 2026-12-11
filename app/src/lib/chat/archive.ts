// The only place where the chat reads meeting data: four functions of the form
// "person + parameters -> result" (find meetings, search transcripts, open a
// meeting, collect statements) and the list of people one can ask as.

import type { ClientBase } from "pg";

import { createChatDbClient } from "../db/chat-client";
import { visibleMeetingsSql } from "../dedup/meetings";
import { fragmentDocument } from "../search/fragments";
import { mergeRanges, rrfFuse, selectionOrder } from "../search/rank";
import { vectorLiteral, voyageFailureText, voyageModels, type SearchModels } from "../search/voyage";
import { turnsHashSql } from "../statements/freshness";
import type { FoundLine, MeetingRef } from "./types";
import { whoOf } from "./who";

// ---------------------------------------------------------------------------
// Types

/**
 * Who a participant or speaker is, from the participants of the same recording
 * identified by email: "employee", "former employee", "client: Acme" (a CRM
 * contact or an email on the client's domain), "candidate", or "unknown"
 * (no email, or an email linked to no one; names alone are never used to guess).
 */
export type Who = string;

/**
 * Meeting details, all taken from the recording through which the person sees
 * the meeting. Start, end, weekday and duration fall back to the person's
 * earliest other visible recording of the same meeting when the shown one has
 * no time. Unknown fields are omitted.
 */
export type MeetingInfo = MeetingRef & {
  /** Weekday of the start in Europe/Berlin, e.g. "Thursday". */
  weekday?: string;
  /** Start in Europe/Berlin, "HH:MM". */
  start?: string;
  /** End (start + duration) in Europe/Berlin, "HH:MM"; "YYYY-MM-DD HH:MM" if on another day. */
  end?: string;
  duration_min?: number;
  /** Language of the shown recording (en, ru, de...); null if unknown. */
  language: string | null;
  /** Clients the shown recording is linked to. */
  clients: string[];
  organizer?: { name: string; who: Who };
  /** Participants grouped by who they are: { "employee": [...], "client: Acme": [...], ... }. */
  participants: Record<Who, string[]>;
  /** Tool of the shown recording: Meet, Zoom or Teams. */
  recorded_with: string;
  line_count: number;
  /** Only when the person can see both recordings of the meeting: "2 recordings: Meet, Zoom; ...". */
  recordings?: string;
};

/** A transcript line; `at` is the offset from the recording start ("24:58", "1:02:03"), omitted if the tool gave no timing. */
export type MeetingLine = { id: string; n: number; at?: string; speaker: string; who: Who; text: string };

/**
 * Meeting selection shared by find_meetings and collect_statements. Words match
 * the title only, people match by whole words of their names, clients match by
 * the meeting's link to the client (including alternative names). The filters
 * given are combined with AND.
 */
export type MeetingFilter = {
  /** Title words; a meeting passes if its title contains any of them. null = no filter. */
  words: string[] | null;
  /** Each name must match some participant. null = no filter. */
  participants: string[] | null;
  /** The meeting must be linked to each client. null = no filter. */
  clients: string[] | null;
  /** YYYY-MM-DD, inclusive; null = unbounded. */
  dateFrom: string | null;
  dateTo: string | null;
};

export type FindMeetingsQuery = MeetingFilter & {
  /** 1-based. */
  page: number;
  /** Meetings per page. */
  limit: number;
};

export type FoundMeeting = MeetingInfo & {
  /** What matched what: "pricing → title", "Anna → participant Anna Smith", "Acme → client Acme". */
  matched?: string[];
};

/** Explanations about the meeting selection, shared by find_meetings and collect_statements. */
export type SelectionNotes = {
  /** Meetings that passed the filters but were dropped by a date filter because they have no date. */
  undatedLeftOut: number;
  /** A client name matched several clients; meetings of any of them are included. */
  ambiguous: { word: string; clients: string[] }[];
  /** A person name matched several people; meetings with any of them are included. */
  ambiguousPeople: { word: string; people: string[] }[];
  /** Names that matched no one in the meetings visible to the person. */
  unmatched: { participants: string[]; clients: string[] };
  /** Title words that are also a client name or a participant name in visible meetings. */
  queryNames: { clients: string[]; people: string[] };
};

export type FindMeetingsResult = SelectionNotes & {
  /** Meetings visible to the person in total. */
  available: number;
  /** The same by recording language: { en: 40, ru: 6 }. */
  availableByLanguage: Record<string, number>;
  /** Meetings that passed the filters. */
  total: number;
  /** Matching meetings on this page, best first. */
  meetings: FoundMeeting[];
  page: number;
  pages: number;
};

/**
 * Transcript search. `question` drives semantic search and reranking; `words`
 * drive keyword search (already cleaned of stop words).
 */
export type SearchTranscriptsQuery = {
  question: string;
  words: string[];
  /** null = all meetings visible to the person. */
  meetingIds: string[] | null;
  /** Fragments to show. */
  limit: number;
};

/** One fragment or several merged neighbours; relevance is the best rerank score (0–1), null without reranking. */
export type SearchPassage = { first: number; last: number; relevance: number | null; lines: MeetingLine[] };

export type TranscriptGroup = {
  meeting: MeetingInfo;
  /** Fragments of this meeting among the candidates. */
  candidates: number;
  /** Of them, shown. */
  shown: number;
  passages: SearchPassage[];
};

export type SearchMode = "words_meaning_rerank" | "words_meaning" | "words_only";

export type SearchTiming = {
  /** Query embedding (Voyage), ms; null if not done. */
  embedMs: number | null;
  /** Total time spent in the database, ms. */
  dbMs: number;
  /** Rerank (Voyage), ms; null if not done. */
  rerankMs: number | null;
  /** Part of the Voyage time spent waiting for rate-limit room, ms. */
  waitMs: number;
  totalMs: number;
};

/** A fragment in ranked order (for checks and measurements). */
export type RankedFragment = { id: number; meetingId: number; recordingId: number; first: number; last: number; score: number | null };

export type SearchTranscriptsResult = {
  /** Meetings searched (visible to the person, within meetingIds). */
  searched: number;
  searchedByLanguage: Record<string, number>;
  /** Requested ids that are not among the person's visible meetings. */
  notAvailable: string[];
  /** Meetings in scope without up-to-date fragments (not built or transcript changed): not searched. */
  notIndexed: MeetingRef[];
  /** Words the text parser reduced to nothing. */
  unusable: string[];
  mode: SearchMode;
  /** Why the search was partial (service unavailable etc.); null if everything worked. */
  degraded: string | null;
  /** Fragments containing any of the words, and in how many meetings. */
  wordMatches: { fragments: number; meetings: number };
  /** Candidates (keyword and semantic together) that were ranked. */
  candidates: { fragments: number; meetings: number };
  shownFragments: number;
  groups: TranscriptGroup[];
  /** Meetings with candidates that were not shown. */
  more: (MeetingRef & { candidates: number })[];
  timing: SearchTiming;
  voyageTokens: { embed: number; rerank: number };
  /** All candidates in display order (the first `limit` are shown). */
  ranked: RankedFragment[];
};

export type OpenMeetingQuery = {
  meetingId: string;
  /** Position of the first line, 1-based. */
  fromLine: number;
  limit: number;
};

/** Meeting selection as in find_meetings (MeetingFilter), without a limit on the number of meetings. */
export type CollectStatementsQuery = MeetingFilter & {
  /** Topic keys (mm.topics.key); null = no topic filter. */
  topics: string[] | null;
  /** Words matched (full-text) in the gist and in the lines; null = no word filter. */
  textWords: string[] | null;
  /**
   * Plain-language question: when topics or words are given, statements whose
   * gist is close to it in meaning (mm.statements.gist_embedding) also match.
   * Has no effect without topics or words.
   */
  question: string | null;
  /** 1-based. */
  page: number;
  /** Statements and meetings per page. */
  pageStatements: number;
  pageMeetings: number;
};

/**
 * A statement from a summary: gist, topics and the lines it points to (text
 * read from mm.turns at query time); `matched` = matched topics, words or meaning.
 */
export type CollectedStatement = { gist: string; topics: string[]; matched: boolean; lines: MeetingLine[] };

export type CollectedGroup = {
  meeting: MeetingInfo;
  /** Up-to-date statements in the meeting's summary. */
  statements: number;
  /** Of them, matched. */
  matching: number;
  /** Statements on this page in meeting order: the matching ones, or all of them when wholeSummaries. */
  rows: CollectedStatement[];
};

export type CollectStatementsResult = SelectionNotes & {
  /** Meetings in the selection (after dates). */
  meetingsInSelection: number;
  /** Of them, with a summary (up-to-date statements for the recording the meeting is seen through). */
  meetingsWithSummary: number;
  /** Of them, with matching statements. */
  meetingsWithMatches: number;
  /** Statements in the summaries of the selected meetings. */
  statementsInSelection: number;
  /** Matching statements in total. */
  statementsTotal: number;
  /**
   * Topics or words were given, but all statements of the selection fit on one
   * page: then all are returned and the matching ones are marked.
   */
  wholeSummaries: boolean;
  /** Selected meetings with no (or an outdated) summary: they can be opened in full. */
  withoutSummary: MeetingRef[];
  page: number;
  pages: number;
  /** Meetings on this page by date (oldest first, undated last). */
  groups: CollectedGroup[];
  /**
   * Semantic matching: whether it was used, how many statements matched by
   * meaning only, and why it was not used if a question was given but the
   * embedding service failed.
   */
  meaning: { used: boolean; onlyByMeaning: number; degraded: string | null };
};

/** Access to the meeting archive. The person is an email; access filtering happens inside. */
export type MeetingArchive = {
  findMeetings(person: string, q: FindMeetingsQuery): Promise<FindMeetingsResult>;
  searchTranscripts(person: string, q: SearchTranscriptsQuery): Promise<SearchTranscriptsResult>;
  /** Meeting details and lines from fromLine; null if the meeting does not exist or is not visible. */
  openMeeting(
    person: string,
    q: OpenMeetingQuery,
  ): Promise<{ meeting: MeetingInfo; lines: MeetingLine[] } | null>;
  collectStatements(person: string, q: CollectStatementsQuery): Promise<CollectStatementsResult>;
};

/** How many fragments one meeting gets before other meetings get their turn. */
export const PER_MEETING_FIRST = 4;

/**
 * Transcript search: candidates per source (keyword and semantic), how many of
 * the best RRF candidates go to the reranker, and up to how many fragments in
 * scope vectors are compared exactly instead of through the HNSW index.
 */
export const SEARCH_SETTINGS = { candidatesPerSource: 50, rerankDepth: 50, exactVectorMax: 20_000 };

/**
 * collect_statements semantic matching: on top of topic and word matches, up
 * to `top` statements of the selection closest to the question (cosine
 * similarity of the gist) are added, but none below `min`. Tuned on Acme
 * pricing questions: voyage-4-large similarities are low and depend on the
 * wording (median over the selection 0.10–0.11, relevant statements
 * 0.27–0.42), so a threshold alone is unreliable (0.5 adds nothing, 0.25 adds
 * 19–32 rows). `top` caps additions in large selections, `min` keeps distant
 * statements out of small ones.
 */
export const GIST_MEANING = { top: 30, min: 0.25 };

// ---------------------------------------------------------------------------
// Connection

/** Runs work on a database connection. Checks can substitute their own. */
export type DbRunner = <T>(fn: (db: ClientBase) => Promise<T>) => Promise<T>;

/**
 * One connection per operation as the chat's read-only database user
 * (CHAT_DATABASE_URL); the session is additionally set to read-only.
 */
export const withChatDb: DbRunner = async (fn) => {
  const db = createChatDbClient();
  await db.connect();
  try {
    await db.query("SET default_transaction_read_only = on");
    return await fn(db);
  } finally {
    await db.end().catch(() => undefined);
  }
};

// ---------------------------------------------------------------------------
// People

export type ChatPerson = { id: number; email: string; name: string; groups: string[] };

const PEOPLE_SQL = `
  SELECT e.id, e.email, e.full_name AS name,
         coalesce(array_agg(g.group_name ORDER BY g.group_name)
                    FILTER (WHERE g.group_name IS NOT NULL), '{}') AS groups
    FROM mm.employees e
    LEFT JOIN mm.employee_groups g ON g.employee_id = e.id
   WHERE e.removed_at IS NULL`;

type PersonRow = { id: string; email: string; name: string; groups: string[] };
const toPerson = (r: PersonRow): ChatPerson => ({
  id: Number(r.id),
  email: r.email,
  name: r.name,
  groups: r.groups,
});

/** Current (not departed) employees with their groups: who can ask. */
export async function listChatPeople(run: DbRunner = withChatDb): Promise<ChatPerson[]> {
  return run(async (db) => {
    const res = await db.query<PersonRow>(`${PEOPLE_SQL} GROUP BY e.id ORDER BY e.full_name`);
    return res.rows.map(toPerson);
  });
}

/** A current employee by email or full name (case-insensitive), or null. */
export async function findChatPerson(value: unknown, run: DbRunner = withChatDb): Promise<ChatPerson | null> {
  if (typeof value !== "string" || !value.trim() || value.length > 320) return null;
  return run(async (db) => {
    const res = await db.query<PersonRow>(
      `${PEOPLE_SQL} AND (lower(e.email) = lower($1) OR lower(e.full_name) = lower($1))
        GROUP BY e.id ORDER BY e.id LIMIT 1`,
      [value.trim()],
    );
    return res.rows[0] ? toPerson(res.rows[0]) : null;
  });
}

// ---------------------------------------------------------------------------
// Shared parts

// Access. There is no access check of its own here: every query starts from
// visibleMeetingsSql (src/lib/dedup/meetings.ts), which gives the meetings an
// employee may see and the recording each one is seen through. Everything else
// (title, date, participants, clients, lines, line count) comes from that
// recording only. A second visible recording of the same meeting only adds the
// "2 recordings: Meet, Zoom" note; a hidden recording gives nothing, not even
// its existence, so a hidden meeting is indistinguishable from a missing one.
// The person is an email passed by the server, never by the model; an unknown
// email or a departed employee sees nothing. All values are passed as query
// parameters. Ids: meeting M{mm.meetings.id}, line L{mm.turns.id}; a line's
// position in its meeting is mm.turns.seq (1-based, no gaps).
const VM = `vm AS (${visibleMeetingsSql("$1::bigint")})`;

/**
 * The client a conversation was started from: its name by mm.companies.id, but
 * only if the person can see a meeting linked to that client (through the shown
 * recording); otherwise null.
 */
export async function findChatCustomer(
  employeeId: number,
  customerId: number,
  run: DbRunner = withChatDb,
): Promise<string | null> {
  return run(async (db) => {
    const res = await db.query<{ name: string }>(
      `WITH ${VM}
       SELECT c.name
         FROM mm.companies c
        WHERE c.id = $2::bigint
          AND EXISTS (SELECT 1 FROM vm
                        JOIN mm.recording_companies rc ON rc.recording_id = vm.recording_id
                       WHERE rc.company_id = c.id)`,
      [employeeId, customerId],
    );
    return res.rows[0]?.name ?? null;
  });
}

export const TOOL_TITLES: Record<string, string> = { meet: "Meet", zoom: "Zoom", teams: "Teams" };

/** Employee id by email (no access filtering: visibleMeetingsSql does that). */
export async function employeeId(db: ClientBase, person: string): Promise<number | null> {
  const res = await db.query<{ id: string }>(
    "SELECT id FROM mm.employees WHERE lower(email) = lower($1) ORDER BY id LIMIT 1",
    [person.trim()],
  );
  return res.rows[0] ? Number(res.rows[0].id) : null;
}

/** Ids of the meetings visible to the employee. */
async function visibleIds(db: ClientBase, emp: number): Promise<number[]> {
  const res = await db.query<{ meeting_id: string }>(
    `WITH ${VM} SELECT vm.meeting_id FROM vm ORDER BY vm.meeting_id`,
    [emp],
  );
  return res.rows.map((r) => Number(r.meeting_id));
}

type Participant = {
  name: string;
  /** Full name of the linked employee, contact or candidate, if it differs from the name in the meeting. */
  linkedName: string | null;
  who: Who;
};

type MeetingRow = {
  meetingId: number;
  info: MeetingInfo;
  /** Clients with their alternative names, for matching. */
  clientNames: { name: string; names: string[] }[];
  people: Participant[];
};

/**
 * Details of visible meetings (all, or only meetingIds), from the shown
 * recording. Date and times fall back to the earliest visible recording of the
 * same meeting (vm.recording_ids holds only visible ones) when the shown one
 * has no start time. Organizer and tool are always those of the shown recording.
 */
async function loadMeetings(db: ClientBase, emp: number, meetingIds: number[] | null): Promise<MeetingRow[]> {
  const params = [emp, meetingIds];
  const filter = "($2::bigint[] IS NULL OR vm.meeting_id = ANY ($2::bigint[]))";
  // Sequential: a single connection runs queries one at a time.
  const meetings = await db.query<{
    meeting_id: string;
    title: string;
    language: string | null;
    date: string | null;
    weekday: string | null;
    start: string | null;
    end_date: string | null;
    end_time: string | null;
    duration_sec: number | null;
    line_count: number;
    tools: string[];
    organizer_name: string | null;
    organizer_left: boolean;
    organizer_participant: string | null;
  }>(
    `WITH ${VM}
     SELECT vm.meeting_id, r.title, r.language,
            to_char(tr.started_at AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD') AS date,
            to_char(tr.started_at AT TIME ZONE 'Europe/Berlin', 'FMDay') AS weekday,
            to_char(tr.started_at AT TIME ZONE 'Europe/Berlin', 'HH24:MI') AS start,
            -- End = start + duration, rounded to the nearest minute (like duration_min).
            to_char((tr.started_at + make_interval(secs => tr.duration_sec + 30)) AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD') AS end_date,
            to_char((tr.started_at + make_interval(secs => tr.duration_sec + 30)) AT TIME ZONE 'Europe/Berlin', 'HH24:MI') AS end_time,
            tr.duration_sec,
            (SELECT count(*) FROM mm.turns t WHERE t.recording_id = vm.recording_id)::int AS line_count,
            (SELECT array_agg(rr.tool ORDER BY (r3.id = vm.recording_id) DESC, r3.id)
               FROM mm.recordings r3 JOIN mm.raw_recordings rr ON rr.id = r3.raw_id
              WHERE r3.id = ANY (vm.recording_ids)) AS tools,
            oe.full_name AS organizer_name,
            oe.removed_at IS NOT NULL AS organizer_left,
            -- Organizer is not an employee: the participant of the same recording with that email.
            (SELECT p.id FROM mm.participants p
              WHERE r.organizer_employee_id IS NULL AND r.organizer_email IS NOT NULL
                AND p.recording_id = vm.recording_id AND p.email = r.organizer_email
              ORDER BY p.id LIMIT 1) AS organizer_participant
       FROM vm
       JOIN mm.recordings r ON r.id = vm.recording_id
       LEFT JOIN mm.employees oe ON oe.id = r.organizer_employee_id
       LEFT JOIN LATERAL (
         SELECT r2.started_at, r2.duration_sec
           FROM mm.recordings r2
          WHERE r2.id = ANY (vm.recording_ids) AND r2.started_at IS NOT NULL
          ORDER BY (r2.id = vm.recording_id) DESC, r2.started_at, r2.id
          LIMIT 1) tr ON true
      WHERE ${filter}`,
    params,
  );
  const clients = await db.query<{ meeting_id: string; name: string; alt_names: string[] }>(
    `WITH ${VM}
     SELECT vm.meeting_id, c.name, c.alt_names
       FROM vm
       JOIN mm.recording_companies rc ON rc.recording_id = vm.recording_id
       JOIN mm.companies c ON c.id = rc.company_id
      WHERE ${filter}
      ORDER BY vm.meeting_id, c.name`,
    params,
  );
  const people = await db.query<{
    id: string;
    meeting_id: string;
    display_name: string;
    linked_name: string | null;
    is_employee: boolean;
    employee_left: boolean;
    company: string | null;
    is_candidate: boolean;
  }>(
    `WITH ${VM}
     SELECT p.id, vm.meeting_id, p.display_name,
            coalesce(e.full_name, k.full_name, ca.full_name) AS linked_name,
            e.id IS NOT NULL AS is_employee,
            e.removed_at IS NOT NULL AS employee_left,
            coalesce(kc.name, dc.name) AS company,
            ca.id IS NOT NULL AS is_candidate
       FROM vm
       JOIN mm.participants p ON p.recording_id = vm.recording_id
       LEFT JOIN mm.employees e ON e.id = p.employee_id
       LEFT JOIN mm.contacts k ON k.id = p.contact_id
       LEFT JOIN mm.companies kc ON kc.id = k.company_id
       LEFT JOIN mm.candidates ca ON ca.id = p.candidate_id
       -- Email linked to no one, but on a client's domain: a person from that client.
       LEFT JOIN LATERAL (
         SELECT c.name FROM mm.companies c
          WHERE p.employee_id IS NULL AND p.contact_id IS NULL AND p.candidate_id IS NULL
            AND p.email IS NOT NULL
            AND split_part(p.email, '@', 2) = ANY (c.email_domains)
          ORDER BY c.id LIMIT 1) dc ON true
      WHERE ${filter}
      ORDER BY vm.meeting_id, p.id`,
    params,
  );

  const rows = new Map<number, MeetingRow>();
  // Organizer found only by email among participants: participant id -> meeting id.
  const organizerParticipant = new Map<string, number>();
  for (const m of meetings.rows) {
    const tools = (m.tools ?? []).map((t) => TOOL_TITLES[t] ?? t);
    const end = m.end_time === null ? null : m.end_date === m.date ? m.end_time : `${m.end_date} ${m.end_time}`;
    const info: MeetingInfo = {
      meeting_id: `M${m.meeting_id}`,
      title: m.title,
      date: m.date,
      ...(m.weekday ? { weekday: m.weekday } : {}),
      ...(m.start ? { start: m.start } : {}),
      ...(end ? { end } : {}),
      ...(m.duration_sec !== null ? { duration_min: Math.round(m.duration_sec / 60) } : {}),
      language: m.language,
      clients: [],
      ...(m.organizer_name
        ? { organizer: { name: m.organizer_name, who: whoOf({ is_employee: true, employee_left: m.organizer_left, company: null, is_candidate: false }) } }
        : {}),
      participants: {},
      recorded_with: tools[0],
      line_count: m.line_count,
      ...(tools.length > 1
        ? { recordings: `${tools.length} recordings: ${tools.join(", ")}; lines are from the ${tools[0]} recording` }
        : {}),
    };
    if (m.organizer_participant !== null) organizerParticipant.set(m.organizer_participant, Number(m.meeting_id));
    rows.set(Number(m.meeting_id), { meetingId: Number(m.meeting_id), info, clientNames: [], people: [] });
  }
  for (const c of clients.rows) {
    const row = rows.get(Number(c.meeting_id));
    if (!row) continue;
    row.info.clients.push(c.name);
    row.clientNames.push({ name: c.name, names: [c.name, ...(c.alt_names ?? [])] });
  }
  for (const p of people.rows) {
    const row = rows.get(Number(p.meeting_id));
    if (!row) continue;
    const who = whoOf(p);
    const linked =
      p.linked_name && p.linked_name.toLowerCase() !== p.display_name.toLowerCase() ? p.linked_name : null;
    row.people.push({ name: p.display_name, linkedName: linked, who });
    const shown = linked ? `${p.display_name} (${linked})` : p.display_name;
    const list = (row.info.participants[who] ??= []);
    if (!list.includes(shown)) list.push(shown);
    if (organizerParticipant.get(p.id) === row.meetingId && !row.info.organizer) {
      // Keep the key order of the output: organizer before participants.
      const { participants, recorded_with, line_count, recordings, ...head } = row.info;
      row.info = { ...head, organizer: { name: shown, who }, participants, recorded_with, line_count, ...(recordings ? { recordings } : {}) };
    }
  }
  return [...rows.values()];
}

/** Offset from the recording start: "4:05", "24:58", "1:02:03"; undefined if unknown. */
function atText(sec: number | null): string | undefined {
  if (sec === null || sec < 0) return undefined;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

type TurnRowSql = { id: string; seq: number; speaker_name: string | null; offset_sec: number | null; text: string };

/** A line for the model, with who the speaker is and the time offset if known. */
function lineOf(row: MeetingRow | undefined, l: TurnRowSql): MeetingLine {
  const speaker = l.speaker_name ?? "";
  const at = atText(l.offset_sec);
  return { id: `L${l.id}`, n: l.seq, ...(at ? { at } : {}), speaker, who: speakerWho(row, speaker), text: l.text };
}

/** Who the speaker is: from the participant of the same recording with the same name; "unknown" if none or ambiguous. */
function speakerWho(row: MeetingRow | undefined, speaker: string): Who {
  if (!row || !speaker) return "unknown";
  const found = new Set(row.people.filter((p) => p.name === speaker).map((p) => p.who));
  return found.size === 1 ? [...found][0] : "unknown";
}

function countLanguages(languages: (string | null)[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const l of languages) out[l ?? "unknown"] = (out[l ?? "unknown"] ?? 0) + 1;
  return out;
}

/** "M12" -> 12, otherwise null. */
function meetingNumber(id: string): number | null {
  const m = /^M(\d{1,9})$/.exec(id);
  return m ? Number(m[1]) : null;
}

// ---------------------------------------------------------------------------
// find_meetings

/** Words of a name: runs of letters and digits, lowercased ("Anna S." -> anna, s). */
function nameWords(s: string): string[] {
  return s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Every word of `given` is a whole word of `name` (case-insensitive). */
function covers(given: string[], name: string): boolean {
  if (given.length === 0) return false;
  const words = new Set(nameWords(name));
  return given.every((g) => words.has(g));
}

/** All words of the name are whole words of the participant's name in the meeting or of the linked person's full name. */
function personMatches(p: Participant, given: string[]): boolean {
  return covers(given, p.name) || (p.linkedName !== null && covers(given, p.linkedName));
}

const personLabel = (p: Participant) => p.linkedName ?? p.name;

type Kept = { row: MeetingRow; count: number; matched?: string[] };

/** Applies the filters (except dates): null if the meeting fails; otherwise title-word count and what matched. */
function matchMeeting(
  row: MeetingRow,
  q: { words: string[] | null; people: { name: string; words: string[] }[]; clients: { name: string; words: string[] }[] },
): Kept | null {
  const matched: string[] = [];
  let count = 0;
  if (q.words) {
    const title = row.info.title.toLowerCase();
    for (const word of q.words) {
      if (!title.includes(word.toLowerCase())) continue;
      count++;
      matched.push(`${word} → title`);
    }
    if (count === 0) return null;
  }
  for (const g of q.people) {
    const hits = row.people.filter((p) => personMatches(p, g.words));
    if (hits.length === 0) return null;
    const shown = [...new Set(hits.map((p) => (p.linkedName ? `${p.name} (${p.linkedName})` : p.name)))];
    matched.push(`${g.name} → participant ${shown.join(", ")}`);
  }
  for (const g of q.clients) {
    const hits = row.clientNames.filter((c) => c.names.some((n) => covers(g.words, n)));
    if (hits.length === 0) return null;
    matched.push(`${g.name} → client ${hits.map((c) => c.name).join(", ")}`);
  }
  return { row, count, ...(matched.length ? { matched } : {}) };
}

type Selection = SelectionNotes & {
  /** All meetings visible to the person. */
  all: MeetingRow[];
  /** Meetings passing all filters and dates (unordered, unlimited). */
  kept: Kept[];
};

/**
 * Meeting selection shared by find_meetings and collect_statements, unordered
 * and unlimited. Words: substring of the shown recording's title,
 * case-insensitive, any one is enough. People: participants of the shown
 * recording, all words of the name as whole words of the name in the meeting
 * or of the linked employee/contact/candidate. Clients: the shown recording's
 * links (recording_companies) including alternative names, as whole words;
 * never by title. Every name and client must match. The notes (ambiguous or
 * unmatched names, title words that are names) are computed over visible
 * meetings only.
 */
async function selectMeetings(db: ClientBase, emp: number, q: MeetingFilter): Promise<Selection> {
  const all = await loadMeetings(db, emp, null);
  const people = (q.participants ?? []).map((name) => ({ name, words: nameWords(name) }));
  const clients = (q.clients ?? []).map((name) => ({ name, words: nameWords(name) }));

  // Ambiguous and unmatched names: over all visible meetings, regardless of other filters.
  const ambiguous: SelectionNotes["ambiguous"] = [];
  const ambiguousPeople: SelectionNotes["ambiguousPeople"] = [];
  const unmatched: SelectionNotes["unmatched"] = { participants: [], clients: [] };
  for (const g of people) {
    const found = new Set(all.flatMap((r) => r.people.filter((p) => personMatches(p, g.words)).map(personLabel)));
    if (found.size === 0) unmatched.participants.push(g.name);
    else if (found.size > 1) ambiguousPeople.push({ word: g.name, people: [...found].sort() });
  }
  for (const g of clients) {
    const found = new Set(all.flatMap((r) => r.clientNames.filter((c) => c.names.some((n) => covers(g.words, n))).map((c) => c.name)));
    if (found.size === 0) unmatched.clients.push(g.name);
    else if (found.size > 1) ambiguous.push({ word: g.name, clients: [...found].sort() });
  }
  // Title words that are a client or participant name, unless already given as such.
  const queryNames: SelectionNotes["queryNames"] = { clients: [], people: [] };
  const givenWords = new Set([...people, ...clients].flatMap((g) => g.words));
  for (const word of q.words ?? []) {
    const w = nameWords(word);
    if (w.length === 0 || w.every((x) => givenWords.has(x))) continue;
    if (all.some((r) => r.clientNames.some((c) => c.names.some((n) => covers(w, n))))) queryNames.clients.push(word);
    else if (all.some((r) => r.people.some((p) => personMatches(p, w)))) queryNames.people.push(word);
  }

  const matched: Kept[] = [];
  for (const row of all) {
    const m = matchMeeting(row, { words: q.words, people, clients });
    if (m) matched.push(m);
  }

  const dated = q.dateFrom !== null || q.dateTo !== null;
  let undatedLeftOut = 0;
  const kept = matched.filter(({ row }) => {
    if (!dated) return true;
    const d = row.info.date;
    if (d === null) {
      undatedLeftOut++;
      return false;
    }
    return (q.dateFrom === null || d >= q.dateFrom) && (q.dateTo === null || d <= q.dateTo);
  });
  return { all, kept, undatedLeftOut, ambiguous, ambiguousPeople, unmatched, queryNames };
}

const NO_SELECTION: SelectionNotes = {
  undatedLeftOut: 0,
  ambiguous: [],
  ambiguousPeople: [],
  unmatched: { participants: [], clients: [] },
  queryNames: { clients: [], people: [] },
};

async function findMeetings(run: DbRunner, person: string, q: FindMeetingsQuery): Promise<FindMeetingsResult> {
  const empty: FindMeetingsResult = { ...NO_SELECTION, available: 0, availableByLanguage: {}, total: 0, meetings: [], page: q.page, pages: 0 };
  return run(async (db) => {
    const emp = await employeeId(db, person);
    if (emp === null) return empty;
    const { all, kept, ...notes } = await selectMeetings(db, emp, q);

    // More distinct title words first, then newest; undated last.
    kept.sort(
      (a, b) =>
        b.count - a.count ||
        (b.row.info.date ?? "").localeCompare(a.row.info.date ?? "") ||
        b.row.meetingId - a.row.meetingId,
    );

    const from = (q.page - 1) * q.limit;
    return {
      ...notes,
      available: all.length,
      availableByLanguage: countLanguages(all.map((r) => r.info.language)),
      total: kept.length,
      meetings: kept.slice(from, from + q.limit).map(({ row, matched }) => ({ ...row.info, ...(matched ? { matched } : {}) })),
      page: q.page,
      pages: Math.ceil(kept.length / q.limit),
    };
  });
}

// ---------------------------------------------------------------------------
// search_transcripts

// Text search config for a single line (used by collect_statements): a line with
// Cyrillic is Russian (a recording's language is sometimes wrong), otherwise the
// recording's language; unknown languages get no stemming. Fragments store the
// same rule in mm.fragments.ts_config.
const CONFIG_SQL = `(CASE WHEN t.text ~* '[а-яё]' THEN 'russian'
                          ELSE CASE r.language WHEN 'en' THEN 'english' WHEN 'ru' THEN 'russian'
                                               WHEN 'de' THEN 'german' WHEN 'fr' THEN 'french'
                                               WHEN 'es' THEN 'spanish' ELSE 'simple' END
                     END)::regconfig`;

/** Awaits a service call without throwing: the value or the error. */
async function settled<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await p };
  } catch (error) {
    return { ok: false, error };
  }
}

type FragRow = { id: string; meeting_id: string; recording_id: string; first_turn_seq: number; last_turn_seq: number };

/**
 * Searches transcript fragments (mm.fragments: windows of whole lines with a
 * header). Candidates come from two sources: keywords (PostgreSQL full-text
 * search, the query parsed by each fragment's own language config) and meaning
 * (Voyage query embedding, cosine distance in pgvector: exact scan when the
 * scope is small, otherwise the HNSW index). The lists are fused with RRF and
 * the best candidates are reranked by Voyage. Only the question and fragments of
 * recordings visible to the person are sent to Voyage. If the service fails,
 * the search falls back to keywords and the result says so.
 */
async function searchTranscripts(
  run: DbRunner,
  models: SearchModels,
  person: string,
  q: SearchTranscriptsQuery,
): Promise<SearchTranscriptsResult> {
  const started = performance.now();
  // The query is embedded while the database work runs; only the question goes to Voyage.
  const embedding = settled(models.embedQuery(q.question));
  let dbMs = 0;
  const timed = async <T>(f: () => Promise<T>): Promise<T> => {
    const t = performance.now();
    try {
      return await f();
    } finally {
      dbMs += performance.now() - t;
    }
  };

  return run(async (db) => {
    const result: SearchTranscriptsResult = {
      searched: 0,
      searchedByLanguage: {},
      notAvailable: [],
      notIndexed: [],
      unusable: [],
      mode: "words_meaning_rerank",
      degraded: null,
      wordMatches: { fragments: 0, meetings: 0 },
      candidates: { fragments: 0, meetings: 0 },
      shownFragments: 0,
      groups: [],
      more: [],
      timing: { embedMs: null, dbMs: 0, rerankMs: null, waitMs: 0, totalMs: 0 },
      voyageTokens: { embed: 0, rerank: 0 },
      ranked: [],
    };
    const finish = () => {
      result.timing.dbMs = Math.round(dbMs);
      result.timing.totalMs = Math.round(performance.now() - started);
      return result;
    };

    const emp = await timed(() => employeeId(db, person));
    const visible = emp === null ? [] : await timed(() => visibleIds(db, emp));
    const visibleSet = new Set(visible);
    let scope = visible;
    if (q.meetingIds) {
      scope = [];
      for (const id of q.meetingIds) {
        const n = meetingNumber(id);
        if (n !== null && visibleSet.has(n)) scope.push(n);
        else result.notAvailable.push(id);
      }
    }
    result.searched = scope.length;
    if (emp === null || scope.length === 0) {
      await embedding; // do not leave the request dangling
      return finish();
    }

    // Scope: the shown recordings of the meetings in scope, and whether their fragments are up to date.
    const scopeRows = await timed(() =>
      db.query<{ meeting_id: string; recording_id: string; language: string | null; fresh: boolean }>(
        `WITH ${VM},
         sc AS (SELECT vm.meeting_id, vm.recording_id FROM vm WHERE vm.meeting_id = ANY ($2::bigint[])),
         cur AS (
           SELECT t.recording_id, ${turnsHashSql("t")} AS turns_hash
             FROM mm.turns t WHERE t.recording_id IN (SELECT recording_id FROM sc)
            GROUP BY t.recording_id
         )
         SELECT sc.meeting_id, sc.recording_id, r.language,
                EXISTS (SELECT 1 FROM mm.fragments f
                         WHERE f.recording_id = sc.recording_id AND f.turns_hash = cur.turns_hash) AS fresh
           FROM sc
           JOIN mm.recordings r ON r.id = sc.recording_id
           LEFT JOIN cur ON cur.recording_id = sc.recording_id`,
        [emp, scope],
      ),
    );
    result.searchedByLanguage = countLanguages(scopeRows.rows.map((r) => r.language));
    const freshRecs = scopeRows.rows.filter((r) => r.fresh).map((r) => Number(r.recording_id));
    const notIndexedIds = scopeRows.rows.filter((r) => !r.fresh).map((r) => Number(r.meeting_id));

    // Words that no text search config turns into anything.
    if (q.words.length) {
      const usable = await timed(() =>
        db.query<{ w: string; ok: boolean }>(
          `SELECT w, bool_or(numnode(phraseto_tsquery(c::regconfig, w)) > 0) AS ok
             FROM unnest($1::text[]) w
            CROSS JOIN unnest(ARRAY['english','russian','german','french','spanish','simple']) c
            GROUP BY w`,
          [q.words],
        ),
      );
      result.unusable = usable.rows.filter((r) => !r.ok).map((r) => r.w);
    }
    const words = q.words.filter((w) => !result.unusable.includes(w));

    // Keyword candidates: the query is parsed with each fragment's own config.
    // Order: more distinct words first, then ts_rank.
    const wordHits: FragRow[] = [];
    if (words.length && freshRecs.length) {
      const res = await timed(() =>
        db.query<FragRow & { words_hit: number }>(
          `WITH ${VM},
           queries AS (
             SELECT c.cfg, string_agg('(' || phraseto_tsquery(c.cfg, w)::text || ')', ' | ')::tsquery AS q,
                    array_agg(phraseto_tsquery(c.cfg, w)) AS parts
               FROM (SELECT DISTINCT f.ts_config AS cfg FROM mm.fragments f WHERE f.recording_id = ANY ($2::bigint[])) c
              CROSS JOIN unnest($3::text[]) w
              WHERE numnode(phraseto_tsquery(c.cfg, w)) > 0
              GROUP BY c.cfg
           )
           SELECT f.id, vm.meeting_id, f.recording_id, f.first_turn_seq, f.last_turn_seq,
                  (SELECT count(*) FROM unnest(qq.parts) p WHERE f.text_tsv @@ p)::int AS words_hit,
                  ts_rank(f.text_tsv, qq.q) AS rank
             FROM mm.fragments f
             JOIN vm ON vm.recording_id = f.recording_id
             JOIN queries qq ON qq.cfg = f.ts_config
            WHERE f.recording_id = ANY ($2::bigint[]) AND f.text_tsv @@ qq.q
            ORDER BY words_hit DESC, rank DESC, f.id`,
          [emp, freshRecs, words],
        ),
      );
      wordHits.push(...res.rows);
    }
    result.wordMatches = { fragments: wordHits.length, meetings: new Set(wordHits.map((h) => h.meeting_id)).size };
    const byWords = wordHits.slice(0, SEARCH_SETTINGS.candidatesPerSource);

    // Semantic candidates.
    let byMeaning: FragRow[] = [];
    let queryVector: number[] | null = null;
    const e = await embedding;
    if (e.ok) {
      queryVector = e.value.vector;
      result.timing.embedMs = e.value.ms;
      result.timing.waitMs += e.value.waitMs;
      result.voyageTokens.embed = e.value.tokens;
    } else {
      result.mode = "words_only";
      result.degraded = voyageFailureText(e.error);
    }
    if (queryVector && freshRecs.length) {
      const vec = vectorLiteral(queryVector);
      const count = await timed(() =>
        db.query<{ n: string }>("SELECT count(*) AS n FROM mm.fragments WHERE recording_id = ANY ($1::bigint[])", [freshRecs]),
      );
      const exact = Number(count.rows[0].n) <= SEARCH_SETTINGS.exactVectorMax;
      const res = await timed(async () => {
        if (exact) {
          // Exact scan: after access filtering there are few fragments.
          return db.query<FragRow>(
            `WITH ${VM},
             sc AS MATERIALIZED (
               SELECT f.id, vm.meeting_id, f.recording_id, f.first_turn_seq, f.last_turn_seq,
                      f.embedding OPERATOR(mm.<=>) $3::mm.halfvec AS dist
                 FROM mm.fragments f JOIN vm ON vm.recording_id = f.recording_id
                WHERE f.recording_id = ANY ($2::bigint[])
             )
             SELECT id, meeting_id, recording_id, first_turn_seq, last_turn_seq FROM sc ORDER BY dist, id LIMIT $4`,
            [emp, freshRecs, vec, SEARCH_SETTINGS.candidatesPerSource],
          );
        }
        // Many fragments: HNSW index with iterative scan, so the recording filter does not starve the result.
        await db.query("SET hnsw.iterative_scan = relaxed_order");
        await db.query("SET hnsw.ef_search = 200");
        return db.query<FragRow>(
          `WITH ${VM}
           SELECT f.id, vm.meeting_id, f.recording_id, f.first_turn_seq, f.last_turn_seq
             FROM mm.fragments f JOIN vm ON vm.recording_id = f.recording_id
            WHERE f.recording_id = ANY ($2::bigint[])
            ORDER BY f.embedding OPERATOR(mm.<=>) $3::mm.halfvec
            LIMIT $4`,
          [emp, freshRecs, vec, SEARCH_SETTINGS.candidatesPerSource],
        );
      });
      byMeaning = res.rows;
    }

    // Fusion (RRF) and reranking.
    const rowById = new Map<number, FragRow>();
    for (const r of [...byWords, ...byMeaning]) rowById.set(Number(r.id), r);
    let order: { id: number; score: number | null }[] = queryVector
      ? rrfFuse([byWords.map((r) => Number(r.id)), byMeaning.map((r) => Number(r.id))]).map((x) => ({ id: x.id, score: null }))
      : byWords.map((r) => ({ id: Number(r.id), score: null }));
    if (queryVector && order.length) {
      const depth = order.slice(0, SEARCH_SETTINGS.rerankDepth);
      const docs = await timed(() =>
        db.query<{ id: string; header: string; text: string }>(
          `WITH ${VM}
           SELECT f.id, f.header, f.text FROM mm.fragments f JOIN vm ON vm.recording_id = f.recording_id
            WHERE f.id = ANY ($2::bigint[])`,
          [emp, depth.map((x) => x.id)],
        ),
      );
      const docOf = new Map(docs.rows.map((d) => [Number(d.id), fragmentDocument(d.header, d.text)]));
      // Only fragments of visible recordings: those returned by this query through vm.
      const sendable = depth.filter((x) => docOf.has(x.id));
      const rr = await settled(models.rerank(q.question, sendable.map((x) => docOf.get(x.id)!)));
      if (rr.ok) {
        result.timing.rerankMs = rr.value.ms;
        result.timing.waitMs += rr.value.waitMs;
        result.voyageTokens.rerank = rr.value.tokens;
        const reranked = rr.value.results.map((r) => ({ id: sendable[r.index].id, score: r.score }));
        // Candidates beyond the rerank depth follow the reranked ones in RRF order.
        order = [...reranked, ...order.slice(SEARCH_SETTINGS.rerankDepth)];
      } else {
        result.mode = "words_meaning";
        result.degraded = voyageFailureText(rr.error);
      }
    }
    const ranked: RankedFragment[] = selectionOrder(
      order.map((x) => {
        const r = rowById.get(x.id)!;
        return { id: x.id, meetingId: Number(r.meeting_id), recordingId: Number(r.recording_id), first: r.first_turn_seq, last: r.last_turn_seq, score: x.score };
      }),
      (x) => x.meetingId,
      PER_MEETING_FIRST,
    );
    result.ranked = ranked;
    result.candidates = { fragments: ranked.length, meetings: new Set(ranked.map((r) => r.meetingId)).size };
    const chosen = ranked.slice(0, q.limit);
    result.shownFragments = chosen.length;

    // Meetings ordered by their best shown fragment; passages in meeting order.
    const meetingOrder: number[] = [];
    const chosenBy = new Map<number, RankedFragment[]>();
    for (const c of chosen) {
      if (!chosenBy.has(c.meetingId)) {
        chosenBy.set(c.meetingId, []);
        meetingOrder.push(c.meetingId);
      }
      chosenBy.get(c.meetingId)!.push(c);
    }
    const candidatesBy = new Map<number, number>();
    for (const r of ranked) candidatesBy.set(r.meetingId, (candidatesBy.get(r.meetingId) ?? 0) + 1);
    const notShown = [...candidatesBy.keys()].filter((m) => !chosenBy.has(m));

    const passagesBy = new Map<number, ReturnType<typeof mergeRanges>>();
    const want = { meeting: [] as number[], seq: [] as number[] };
    for (const [m, list] of chosenBy) {
      const merged = mergeRanges(list.map((c) => ({ first: c.first, last: c.last, relevance: c.score })));
      passagesBy.set(m, merged);
      for (const p of merged) {
        for (let n = p.first; n <= p.last; n++) {
          want.meeting.push(m);
          want.seq.push(n);
        }
      }
    }
    const infos = await timed(() => loadMeetings(db, emp, [...meetingOrder, ...notShown, ...notIndexedIds]));
    const rowOf = new Map(infos.map((r) => [r.meetingId, r]));
    result.notIndexed = notIndexedIds
      .map((m) => rowOf.get(m))
      .filter((r): r is MeetingRow => r !== undefined)
      .map((r) => ({ meeting_id: r.info.meeting_id, title: r.info.title, date: r.info.date }));
    if (chosen.length === 0) return finish();

    // Lines are read from mm.turns now, through the same shown recording.
    const lines = await timed(() =>
      db.query<{ meeting_id: string } & TurnRowSql>(
        `WITH ${VM}
         SELECT vm.meeting_id, t.id, t.seq, t.speaker_name, t.offset_sec, t.text
           FROM vm
           JOIN unnest($2::bigint[], $3::int[]) AS want(meeting_id, seq) ON want.meeting_id = vm.meeting_id
           JOIN mm.turns t ON t.recording_id = vm.recording_id AND t.seq = want.seq
          ORDER BY vm.meeting_id, t.seq`,
        [emp, want.meeting, want.seq],
      ),
    );
    const lineAt = new Map<string, MeetingLine>();
    for (const l of lines.rows) {
      const m = Number(l.meeting_id);
      lineAt.set(`${m}:${l.seq}`, lineOf(rowOf.get(m), l));
    }
    for (const m of meetingOrder) {
      const row = rowOf.get(m);
      if (!row) continue;
      const passages: SearchPassage[] = (passagesBy.get(m) ?? []).map((p) => {
        const pl: MeetingLine[] = [];
        for (let n = p.first; n <= p.last; n++) {
          const l = lineAt.get(`${m}:${n}`);
          if (l) pl.push(l);
        }
        return { first: p.first, last: p.last, relevance: p.relevance, lines: pl };
      });
      result.groups.push({ meeting: row.info, candidates: candidatesBy.get(m) ?? 0, shown: chosenBy.get(m)?.length ?? 0, passages });
    }
    result.more = notShown
      .map((m) => ({ row: rowOf.get(m), candidates: candidatesBy.get(m) ?? 0 }))
      .filter((x): x is { row: MeetingRow; candidates: number } => x.row !== undefined)
      .sort((a, b) => b.candidates - a.candidates || (b.row.info.date ?? "").localeCompare(a.row.info.date ?? ""))
      .map(({ row, candidates }) => ({ meeting_id: row.info.meeting_id, title: row.info.title, date: row.info.date, candidates }));
    return finish();
  });
}

// ---------------------------------------------------------------------------
// open_meeting

async function openMeeting(
  run: DbRunner,
  person: string,
  q: OpenMeetingQuery,
): Promise<{ meeting: MeetingInfo; lines: MeetingLine[] } | null> {
  const n = meetingNumber(q.meetingId);
  if (n === null) return null;
  return run(async (db) => {
    const emp = await employeeId(db, person);
    if (emp === null) return null;
    const [row] = await loadMeetings(db, emp, [n]);
    if (!row) return null;
    const res = await db.query<TurnRowSql>(
      `WITH ${VM}
       SELECT t.id, t.seq, t.speaker_name, t.offset_sec, t.text
         FROM vm JOIN mm.turns t ON t.recording_id = vm.recording_id
        WHERE vm.meeting_id = $2 AND t.seq >= $3
        ORDER BY t.seq
        LIMIT $4`,
      [emp, n, q.fromLine, q.limit],
    );
    return {
      meeting: row.info,
      lines: res.rows.map((l) => lineOf(row, l)),
    };
  });
}

// ---------------------------------------------------------------------------
// collect_statements

type StatementHit = {
  meetingId: number;
  first: number;
  last: number;
  gist: string;
  topics: string[];
  matched: boolean;
};

/**
 * Splits ordered statement groups (one per meeting) into pages of at most
 * perPage statements and maxMeetings meetings. A meeting that does not fit in
 * the rest of a page moves to the next one whole; only a meeting with more than
 * perPage statements is split across pages.
 */
function paginate<T extends { meetingId: number }>(
  groups: T[][],
  perPage: number,
  maxMeetings: number,
): T[][] {
  const pages: T[][] = [];
  let cur: T[] = [];
  let meetings = new Set<number>();
  const flush = () => {
    if (cur.length) pages.push(cur);
    cur = [];
    meetings = new Set();
  };
  for (const g of groups) {
    if (g.length === 0) continue;
    if (cur.length && (meetings.size >= maxMeetings || cur.length + g.length > perPage)) flush();
    for (const row of g) {
      if (cur.length >= perPage) flush();
      meetings.add(row.meetingId);
      cur.push(row);
    }
  }
  flush();
  return pages;
}

const ALL_CONFIGS = "ARRAY['english','russian','german','french','spanish','simple']::regconfig[]";

/**
 * Collects statements from meeting summaries over a meeting selection (as in
 * find_meetings, without a limit). Statements come from the summary of the
 * recording the meeting is seen through, and only if up to date (the turns hash
 * matches, see statements/freshness.ts); line text is read from mm.turns at query
 * time. Meetings are ordered by date, oldest first.
 */
async function collectStatements(
  run: DbRunner,
  models: SearchModels,
  person: string,
  q: CollectStatementsQuery,
): Promise<CollectStatementsResult> {
  const empty: CollectStatementsResult = {
    ...NO_SELECTION,
    meetingsInSelection: 0,
    meetingsWithSummary: 0,
    meetingsWithMatches: 0,
    statementsInSelection: 0,
    statementsTotal: 0,
    wholeSummaries: false,
    withoutSummary: [],
    page: q.page,
    pages: 0,
    groups: [],
    meaning: { used: false, onlyByMeaning: 0, degraded: null },
  };
  // Embed the question only when topics or words are given: without them everything matches.
  // Only the question goes to Voyage.
  const wantMeaning = q.question !== null && q.question.trim() !== "" && (q.topics !== null || q.textWords !== null);
  const embedding = wantMeaning ? settled(models.embedQuery(q.question!)) : null;
  return run(async (db) => {
    const emp = await employeeId(db, person);
    if (emp === null) {
      if (embedding) await embedding;
      return empty;
    }
    const sel = await selectMeetings(db, emp, q);
    const rowOf = new Map(sel.kept.map(({ row }) => [row.meetingId, row]));
    const ids = [...rowOf.keys()];
    const { all: _all, kept: _kept, ...notes } = sel;
    void _all;
    void _kept;
    const result: CollectStatementsResult = {
      ...empty,
      ...notes,
      meetingsInSelection: ids.length,
    };
    let vector: string | null = null;
    if (embedding) {
      const e = await embedding;
      if (e.ok) {
        vector = vectorLiteral(e.value.vector);
        result.meaning.used = true;
      } else result.meaning.degraded = voyageFailureText(e.error);
    }
    if (ids.length === 0) return result;

    // A statement matches if it has one of the topics, OR a word occurs in its
    // gist (English) or in any of its lines (parsed by the line's language).
    // With topics or words, up to GIST_MEANING.top other statements closest to
    // the question in meaning also match (similarity >= GIST_MEANING.min).
    // Without topics and words everything matches. Topics and words are a soft
    // filter: labels and keywords miss relevant statements, so when the whole
    // selection fits on one page all statements are returned and the matching
    // ones are marked; the filter only cuts when it does not fit.
    const res = await db.query<{
      meeting_id: string;
      first_turn_seq: number;
      last_turn_seq: number;
      gist: string;
      topics: string[];
      hit: boolean;
      sim: number | null;
    }>(
      `WITH ${VM},
       sel AS (
         SELECT vm.meeting_id, vm.recording_id FROM vm WHERE vm.meeting_id = ANY ($2::bigint[])
       ),
       cur AS (
         SELECT t.recording_id, ${turnsHashSql("t")} AS turns_hash
           FROM mm.turns t WHERE t.recording_id IN (SELECT recording_id FROM sel)
          GROUP BY t.recording_id
       ),
       queries AS (
         SELECT c.cfg, string_agg('(' || phraseto_tsquery(c.cfg, w)::text || ')', ' | ')::tsquery AS q
           FROM unnest(${ALL_CONFIGS}) c(cfg)
          CROSS JOIN unnest($4::text[]) w
          WHERE numnode(phraseto_tsquery(c.cfg, w)) > 0
          GROUP BY c.cfg
       )
       SELECT sel.meeting_id, s.first_turn_seq, s.last_turn_seq, s.gist,
              coalesce((SELECT array_agg(DISTINCT tp.key ORDER BY tp.key)
                          FROM mm.statement_topics st JOIN mm.topics tp ON tp.id = st.topic_id
                         WHERE st.statement_id = s.id), '{}') AS topics,
              coalesce(($3::text[] IS NULL AND $4::text[] IS NULL)
               OR EXISTS (SELECT 1 FROM mm.statement_topics st JOIN mm.topics tp ON tp.id = st.topic_id
                           WHERE st.statement_id = s.id AND tp.key = ANY ($3::text[]))
               OR to_tsvector('english', s.gist) @@ (SELECT qq.q FROM queries qq WHERE qq.cfg = 'english'::regconfig)
               OR EXISTS (SELECT 1
                            FROM mm.turns t
                            JOIN mm.recordings r ON r.id = t.recording_id
                            JOIN queries qq ON qq.cfg = ${CONFIG_SQL}
                           WHERE t.recording_id = s.recording_id
                             AND t.seq BETWEEN s.first_turn_seq AND s.last_turn_seq
                             AND to_tsvector(qq.cfg, t.text) @@ qq.q), false) AS hit,
              CASE WHEN $5::text IS NOT NULL AND s.gist_embedding IS NOT NULL
                   THEN 1 - (s.gist_embedding OPERATOR(mm.<=>) $5::text::mm.halfvec) END AS sim
         FROM sel
         JOIN cur ON cur.recording_id = sel.recording_id
         JOIN mm.statements s ON s.recording_id = sel.recording_id AND s.turns_hash = cur.turns_hash
        ORDER BY sel.meeting_id, s.first_turn_seq, s.last_turn_seq, s.id`,
      [emp, ids, q.topics, q.textWords, vector],
    );
    const byMeaning = new Set(
      res.rows
        .map((r, i) => ({ r, i }))
        .filter(({ r }) => !r.hit && r.sim !== null && r.sim >= GIST_MEANING.min)
        .sort((a, b) => b.r.sim! - a.r.sim! || a.i - b.i)
        .slice(0, GIST_MEANING.top)
        .map(({ i }) => i),
    );

    const allBy = new Map<number, StatementHit[]>();
    const hitsBy = new Map<number, StatementHit[]>();
    for (const [i, r] of res.rows.entries()) {
      const m = Number(r.meeting_id);
      const meaningHit = byMeaning.has(i);
      const matched = r.hit || meaningHit;
      const st = { meetingId: m, first: r.first_turn_seq, last: r.last_turn_seq, gist: r.gist, topics: r.topics, matched };
      allBy.set(m, [...(allBy.get(m) ?? []), st]);
      if (matched) hitsBy.set(m, [...(hitsBy.get(m) ?? []), st]);
      if (meaningHit) result.meaning.onlyByMeaning++;
    }

    // Meetings by date: oldest first, undated last.
    const byDate = [...rowOf.values()].sort(
      (a, b) =>
        (a.info.date === null ? 1 : 0) - (b.info.date === null ? 1 : 0) ||
        (a.info.date ?? "").localeCompare(b.info.date ?? "") ||
        a.meetingId - b.meetingId,
    );
    result.meetingsWithSummary = allBy.size;
    result.meetingsWithMatches = hitsBy.size;
    result.statementsInSelection = res.rows.length;
    result.statementsTotal = [...hitsBy.values()].reduce((n, l) => n + l.length, 0);
    result.withoutSummary = byDate
      .filter((row) => !allBy.has(row.meetingId))
      .map((row) => ({ meeting_id: row.info.meeting_id, title: row.info.title, date: row.info.date }));
    result.wholeSummaries =
      (q.topics !== null || q.textWords !== null) &&
      res.rows.length > 0 &&
      res.rows.length <= q.pageStatements &&
      allBy.size <= q.pageMeetings;
    const shownBy = result.wholeSummaries ? allBy : hitsBy;

    const pages = paginate(
      byDate.map((row) => shownBy.get(row.meetingId) ?? []),
      q.pageStatements,
      q.pageMeetings,
    );
    result.pages = pages.length;
    const chosen = pages[q.page - 1] ?? [];
    if (chosen.length === 0) return result;

    // Line text is read from mm.turns now, through the same shown recording.
    const want = { meeting: [] as number[], seq: [] as number[] };
    for (const h of chosen) {
      for (let n = h.first; n <= h.last; n++) {
        want.meeting.push(h.meetingId);
        want.seq.push(n);
      }
    }
    const lines = await db.query<{ meeting_id: string } & TurnRowSql>(
      `WITH ${VM}
       SELECT DISTINCT vm.meeting_id, t.id, t.seq, t.speaker_name, t.offset_sec, t.text
         FROM vm
         JOIN unnest($2::bigint[], $3::int[]) AS want(meeting_id, seq) ON want.meeting_id = vm.meeting_id
         JOIN mm.turns t ON t.recording_id = vm.recording_id AND t.seq = want.seq`,
      [emp, want.meeting, want.seq],
    );
    const lineAt = new Map<string, MeetingLine>();
    for (const l of lines.rows) {
      const m = Number(l.meeting_id);
      lineAt.set(`${m}:${l.seq}`, lineOf(rowOf.get(m), l));
    }
    for (const h of chosen) {
      const row = rowOf.get(h.meetingId)!;
      let group = result.groups[result.groups.length - 1];
      if (!group || group.meeting.meeting_id !== row.info.meeting_id) {
        group = {
          meeting: row.info,
          statements: allBy.get(h.meetingId)?.length ?? 0,
          matching: hitsBy.get(h.meetingId)?.length ?? 0,
          rows: [],
        };
        result.groups.push(group);
      }
      const rowLines: MeetingLine[] = [];
      for (let n = h.first; n <= h.last; n++) {
        const l = lineAt.get(`${h.meetingId}:${n}`);
        if (l) rowLines.push(l);
      }
      group.rows.push({ gist: h.gist, topics: h.topics, matched: h.matched, lines: rowLines });
    }
    return result;
  });
}

// ---------------------------------------------------------------------------

/**
 * The archive over schema mm. Defaults to a read-only chat-user connection per
 * call and the real Voyage service; checks substitute their own.
 */
export function createMmArchive(run: DbRunner = withChatDb, models: SearchModels = voyageModels): MeetingArchive {
  return {
    findMeetings: (person, q) => findMeetings(run, person, q),
    searchTranscripts: (person, q) => searchTranscripts(run, models, person, q),
    openMeeting: (person, q) => openMeeting(run, person, q),
    collectStatements: (person, q) => collectStatements(run, models, person, q),
  };
}

export const mmArchive: MeetingArchive = createMmArchive();

/** A result line with its meeting details (for the page and the journal). */
export function toFoundLine(meeting: MeetingRef, l: MeetingLine): FoundLine {
  return {
    id: l.id,
    meeting_id: meeting.meeting_id,
    meeting_title: meeting.title,
    meeting_date: meeting.date,
    n: l.n,
    speaker: l.speaker,
    who: l.who,
    text: l.text,
  };
}
