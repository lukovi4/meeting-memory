// npm run test:chat-tools (in app/): direct calls of the four chat tools
// (find_meetings, search_transcripts, open_meeting, collect_statements) on the real test
// data in schema mm, without Claude. Prints a table of checks; exit code 0 only if every
// check passes. The tools read as the chat database user (meetmem_chat); the reference
// is read as the owner in read-only mode. The database is changed only inside
// rolled-back transactions: a manual grant in "two recordings: only one visible" and
// edits of single lines in the stale-fragment and stale-summary checks.
//
// What is checked:
// - access for each of the 25 active employees: find_meetings with no filters returns
//   exactly visibleMeetings; open_meeting on every meeting id in the database opens
//   visible meetings and answers for hidden ones exactly as for missing ones; every line
//   comes from the recording the meeting is shown through; titles, participants,
//   clients and counts reflect only what is visible; a search with every meeting id
//   does not search hidden meetings;
// - sensitive terms (tests/fixtures/sensitive_terms.json, read only by this script): a person
//   who cannot see a meeting cannot find them;
// - two recordings of one meeting: one meeting with a "2 recordings" note; if only the
//   copy is visible the meeting is shown through it; a hidden copy yields nothing; a
//   meeting without a date is not silently dropped by a date filter;
// - a former employee and a stranger get nothing;
// - input parsing, limits, ordering, coverage, neighbouring lines, who is speaking;
// - collect_statements: for each of the 25 employees, exactly the statements of the
//   shown recording of each visible meeting (a copy adds nothing), hidden meetings count
//   towards no coverage number; topic filtering is exact; meeting selection matches
//   find_meetings; sensitive terms do not reach people who cannot see the meeting; with
//   two recordings only one is used; a stale summary is not shown; paging;
// - meeting details: start and end time, weekday, duration, organizer, tool and line
//   times come from the shown recording, with a fallback for time (the earliest visible
//   recording). A hidden recording contributes no field. The data never triggers the
//   fallback (the shown recording always has a time), so it is tested in a rolled-back
//   transaction that clears the primary recording's start: whoever sees both recordings
//   gets the copy's time, whoever sees only the primary gets no time;
// - meeting selection: people by whole words of the name, clients by link, found is
//   exact, pages of 20 without duplicates or gaps; a name that occurs only in hidden
//   meetings gives the same answer as a non-existent one;
// - search_transcripts: all access checks for search; only fragments of shown
//   recordings of visible meetings go to reranking (a spy replaces the Voyage service);
//   the fallback when the service fails; the HNSW index path; stale fragments are not
//   searched. Voyage is not called: query vectors and reranking are replaced by a
//   deterministic stand-in (the same access rules and SQL are exercised).

import fs from "node:fs";

import type { Client, ClientBase } from "pg";

import { voyageApiKey } from "../src/lib/config";
import { createDbClient } from "../src/lib/db";
import { createChatDbClient } from "../src/lib/db/chat-client";
import { visibleMeetings, type VisibleMeeting } from "../src/lib/dedup/meetings";
import crypto from "node:crypto";

import {
  createMmArchive,
  findChatPerson,
  GIST_MEANING,
  listChatPeople,
  PER_MEETING_FIRST,
  SEARCH_SETTINGS,
  type MeetingArchive,
  type MeetingInfo,
} from "../src/lib/chat/archive";
import { fragmentDocument } from "../src/lib/search/fragments";
import {
  EMBEDDING_DIM,
  embedTexts,
  REDUCED_TTL_MS,
  setVoyageWaitPolicy,
  VoyageError,
  voyageReducedLimits,
  voyageStateForChecks,
  type SearchModels,
} from "../src/lib/search/voyage";
import {
  CHAT_TOOLS,
  executeTool,
  meetingNotAvailableText,
  TOOL_LIMITS,
  type RunOptions,
  type ToolOutcome,
} from "../src/lib/chat/tools";
import { CHAT_VERSION, createConversation } from "../src/lib/chat/store";
import { ChatInputError, claudeRequestsMade, prepareTurn } from "../src/lib/chat/turn";
import { currentTurnsHashSql } from "../src/lib/statements/freshness";
import { readExpected, recordingIdsByName } from "./lib/access-expected";
import { fixturePath } from "./lib/fixtures";

type Check = { group: string; name: string; passed: boolean; detail?: string };
const checks: Check[] = [];
const infos: string[] = [];
let group = "";

function check(name: string, passed: boolean, detail?: unknown): void {
  const text = detail === undefined ? undefined : typeof detail === "string" ? detail : JSON.stringify(detail);
  checks.push({ group, name, passed, detail: passed ? undefined : text?.slice(0, 1500) });
}

function info(text: string): void {
  infos.push(`${group}: ${text}`);
}

const sameList = <T>(a: T[], b: T[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const sortedNums = (a: Iterable<number>) => [...a].sort((x, y) => x - y);

function body(o: ToolOutcome): Record<string, unknown> {
  try {
    return JSON.parse(o.content) as Record<string, unknown>;
  } catch {
    return {};
  }
}

const num = (id: string) => Number(id.replace(/^[ML]/, ""));

// ---------------------------------------------------------------------------
// Reference from the database (owner, read-only)

/** A reference recording: details and Berlin time. */
type RefRec = {
  meetingId: number;
  title: string;
  date: string | null;
  tool: string;
  language: string | null;
  /** Start as ISO text in UTC (to pick the earliest recording); null if no time. */
  startedAt: string | null;
  weekday: string | null;
  start: string | null;
  /** End as "HH:MM", or "YYYY-MM-DD HH:MM" on another day, rounded to the minute. */
  end: string | null;
  durationMin: number | null;
  organizer: { name: string; who: string } | null;
};

type Ref = {
  employees: { id: number; email: string; name: string; removed: boolean }[];
  meetingIds: number[];
  primaryOf: Map<number, number>;
  rec: Map<number, RefRec>;
  /** Recording → line ids in order. */
  turnsOf: Map<number, number[]>;
  turn: Map<number, { rec: number; seq: number; speaker: string; offset: number | null; text: string }>;
  /** Recording → participant name → who (reference labels). */
  whoOf: Map<number, Map<string, Set<string>>>;
  participantsOf: Map<number, string[]>;
  companiesOf: Map<number, string[]>;
  /** Recording → all text (title, participants, clients, lines) in lower case. */
  textOf: Map<number, string>;
  /** Recording → current summary statements in order (first, last, gist, topics). */
  statementsOf: Map<number, RefStatement[]>;
};

type RefStatement = { first: number; last: number; gist: string; topics: string[] };

async function loadRef(db: ClientBase): Promise<Ref> {
  const employees = (
    await db.query<{ id: string; email: string; full_name: string; removed: boolean }>(
      "SELECT id, email, full_name, removed_at IS NOT NULL AS removed FROM mm.employees ORDER BY id",
    )
  ).rows.map((r) => ({ id: Number(r.id), email: r.email, name: r.full_name, removed: r.removed }));
  const meetings = (await db.query<{ id: string; primary_recording_id: string }>("SELECT id, primary_recording_id FROM mm.meetings ORDER BY id")).rows;
  const rec = new Map<number, RefRec>();
  for (const r of (
    await db.query<{
      id: string;
      meeting_id: string;
      title: string;
      date: string | null;
      tool: string;
      language: string | null;
      started_utc: string | null;
      weekday: string | null;
      hhmi: string | null;
      end_at: string | null;
      duration_sec: number | null;
      org_name: string | null;
      org_left: boolean | null;
    }>(
      `SELECT r.id, r.meeting_id, r.title, to_char(r.started_at AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD') AS date, rr.tool, r.language,
              to_char(r.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') AS started_utc,
              to_char(r.started_at AT TIME ZONE 'Europe/Berlin', 'FMDay') AS weekday,
              to_char(r.started_at AT TIME ZONE 'Europe/Berlin', 'HH24:MI') AS hhmi,
              to_char(date_trunc('minute', (r.started_at + r.duration_sec * interval '1 second' + interval '30 seconds') AT TIME ZONE 'Europe/Berlin'), 'YYYY-MM-DD HH24:MI') AS end_at,
              r.duration_sec, e.full_name AS org_name, e.removed_at IS NOT NULL AS org_left
         FROM mm.recordings r JOIN mm.raw_recordings rr ON rr.id = r.raw_id
         LEFT JOIN mm.employees e ON e.id = r.organizer_employee_id`,
    )
  ).rows) {
    const end = r.end_at === null ? null : r.end_at.slice(0, 10) === r.date ? r.end_at.slice(11) : r.end_at;
    rec.set(Number(r.id), {
      meetingId: Number(r.meeting_id),
      title: r.title,
      date: r.date,
      tool: r.tool,
      language: r.language,
      startedAt: r.started_utc,
      weekday: r.weekday,
      start: r.hhmi,
      end: r.duration_sec === null ? null : end,
      durationMin: r.duration_sec === null ? null : Math.round(r.duration_sec / 60),
      organizer: r.org_name ? { name: r.org_name, who: r.org_left ? "former employee" : "employee" } : null,
    });
  }
  const turnsOf = new Map<number, number[]>();
  const turn = new Map<number, { rec: number; seq: number; speaker: string; offset: number | null; text: string }>();
  for (const t of (
    await db.query<{ id: string; recording_id: string; seq: number; speaker_name: string | null; offset_sec: number | null; text: string }>(
      "SELECT id, recording_id, seq, speaker_name, offset_sec, text FROM mm.turns ORDER BY recording_id, seq",
    )
  ).rows) {
    const r = Number(t.recording_id);
    const list = turnsOf.get(r) ?? [];
    list.push(Number(t.id));
    turnsOf.set(r, list);
    turn.set(Number(t.id), { rec: r, seq: t.seq, speaker: t.speaker_name ?? "", offset: t.offset_sec, text: t.text });
  }
  // Reference "who": employee (former if left), client contact or an email on the
  // client's domain, candidate; otherwise unknown.
  const whoOf = new Map<number, Map<string, Set<string>>>();
  const participantsOf = new Map<number, string[]>();
  for (const p of (
    await db.query<{ recording_id: string; display_name: string; who: string }>(
      `SELECT p.recording_id, p.display_name,
              coalesce(nullif(concat_ws(' and ',
                CASE WHEN p.employee_id IS NULL THEN NULL WHEN e.removed_at IS NULL THEN 'employee' ELSE 'former employee' END,
                'client: ' || coalesce(kc.name,
                  (SELECT c.name FROM mm.companies c
                    WHERE p.employee_id IS NULL AND p.contact_id IS NULL AND p.candidate_id IS NULL AND p.email IS NOT NULL
                      AND split_part(p.email, '@', 2) = ANY (c.email_domains) ORDER BY c.id LIMIT 1)),
                CASE WHEN p.candidate_id IS NOT NULL THEN 'candidate' END), ''), 'unknown') AS who
         FROM mm.participants p
         LEFT JOIN mm.employees e ON e.id = p.employee_id
         LEFT JOIN mm.contacts k ON k.id = p.contact_id
         LEFT JOIN mm.companies kc ON kc.id = k.company_id
        ORDER BY p.id`,
    )
  ).rows) {
    const r = Number(p.recording_id);
    const m = whoOf.get(r) ?? new Map<string, Set<string>>();
    const s = m.get(p.display_name) ?? new Set<string>();
    s.add(p.who);
    m.set(p.display_name, s);
    whoOf.set(r, m);
    participantsOf.set(r, [...(participantsOf.get(r) ?? []), p.display_name]);
  }
  const companiesOf = new Map<number, string[]>();
  for (const c of (
    await db.query<{ recording_id: string; name: string }>(
      "SELECT rc.recording_id, c.name FROM mm.recording_companies rc JOIN mm.companies c ON c.id = rc.company_id ORDER BY c.name",
    )
  ).rows) {
    const r = Number(c.recording_id);
    companiesOf.set(r, [...(companiesOf.get(r) ?? []), c.name]);
  }
  const textOf = new Map<number, string>();
  for (const [r, info] of rec) {
    const parts = [info.title, ...(participantsOf.get(r) ?? []), ...(companiesOf.get(r) ?? [])];
    for (const t of turnsOf.get(r) ?? []) parts.push(turn.get(t)!.text);
    textOf.set(r, parts.join("\n").toLowerCase());
  }
  const statementsOf = new Map<number, RefStatement[]>();
  for (const st of (
    await db.query<{ recording_id: string; first_turn_seq: number; last_turn_seq: number; gist: string; topics: string[] }>(
      `WITH cur AS (${currentTurnsHashSql()})
       SELECT s.recording_id, s.first_turn_seq, s.last_turn_seq, s.gist,
              coalesce((SELECT array_agg(DISTINCT tp.key ORDER BY tp.key) FROM mm.statement_topics st
                          JOIN mm.topics tp ON tp.id = st.topic_id WHERE st.statement_id = s.id), '{}') AS topics
         FROM mm.statements s JOIN cur ON cur.recording_id = s.recording_id AND cur.turns_hash = s.turns_hash
        ORDER BY s.recording_id, s.first_turn_seq, s.last_turn_seq, s.id`,
    )
  ).rows) {
    const r = Number(st.recording_id);
    statementsOf.set(r, [...(statementsOf.get(r) ?? []), { first: st.first_turn_seq, last: st.last_turn_seq, gist: st.gist, topics: st.topics }]);
  }
  return {
    employees,
    meetingIds: meetings.map((m) => Number(m.id)),
    primaryOf: new Map(meetings.map((m) => [Number(m.id), Number(m.primary_recording_id)])),
    rec,
    turnsOf,
    turn,
    whoOf,
    participantsOf,
    companiesOf,
    textOf,
    statementsOf,
  };
}

function refWho(ref: Ref, recId: number, speaker: string): string {
  const s = ref.whoOf.get(recId)?.get(speaker);
  return s && s.size === 1 ? [...s][0] : "unknown";
}

const TOOL_TITLE: Record<string, string> = { meet: "Meet", zoom: "Zoom", teams: "Teams" };

/** The recording that supplies the meeting time: the shown one if it has a time, else the earliest visible one with a time. */
function timeSource(ref: Ref, v: VisibleMeeting): RefRec | null {
  const shown = ref.rec.get(v.recordingId)!;
  if (shown.startedAt !== null) return shown;
  const timed = v.recordingIds
    .map((r) => ({ r, rec: ref.rec.get(r)! }))
    .filter((x) => x.rec.startedAt !== null)
    .sort((a, b) => a.rec.startedAt!.localeCompare(b.rec.startedAt!) || a.r - b.r);
  return timed[0]?.rec ?? null;
}

/** Reference line time from the start of the recording: "4:05", "24:58", "1:02:03". */
function atRef(sec: number | null): string | undefined {
  if (sec === null || sec < 0) return undefined;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Compares a tool's meeting details with the reference for the shown recording. An empty list means everything matches. */
function compareMeeting(ref: Ref, m: MeetingInfo, v: VisibleMeeting): string[] {
  const bad: string[] = [];
  const shown = ref.rec.get(v.recordingId)!;
  const where = `${m.meeting_id}`;
  if (m.meeting_id !== `M${v.meetingId}`) bad.push(`${where}: id`);
  if (m.title !== shown.title) bad.push(`${where}: title "${m.title}", shown recording has "${shown.title}"`);
  if (m.language !== shown.language) bad.push(`${where}: language ${m.language}, shown recording has ${shown.language}`);
  // Time comes from the shown recording or, if it has none, from the earliest visible recording with a time.
  const timeRec = timeSource(ref, v);
  const date = timeRec?.date ?? null;
  if (m.date !== date) bad.push(`${where}: date ${m.date}, expected ${date}`);
  const want = {
    weekday: timeRec?.weekday ?? undefined,
    start: timeRec?.start ?? undefined,
    end: timeRec?.end ?? undefined,
    duration_min: timeRec?.durationMin ?? undefined,
  };
  for (const k of ["weekday", "start", "end", "duration_min"] as const) {
    if (m[k] !== want[k]) bad.push(`${where}: ${k} ${m[k]}, expected ${want[k]}`);
  }
  if (m.recorded_with !== TOOL_TITLE[shown.tool]) bad.push(`${where}: recorded_with ${m.recorded_with}, shown recording has ${shown.tool}`);
  if (JSON.stringify(m.organizer ?? null) !== JSON.stringify(shown.organizer)) bad.push(`${where}: organizer ${JSON.stringify(m.organizer)}, shown recording has ${JSON.stringify(shown.organizer)}`);
  const count = ref.turnsOf.get(v.recordingId)?.length ?? 0;
  if (m.line_count !== count) bad.push(`${where}: ${m.line_count} lines, shown recording has ${count}`);
  const companies = ref.companiesOf.get(v.recordingId) ?? [];
  if (!sameList([...m.clients].sort(), [...companies].sort())) bad.push(`${where}: clients ${m.clients.join(", ")} ≠ ${companies.join(", ")}`);
  const names = new Set(ref.participantsOf.get(v.recordingId) ?? []);
  let listed = 0;
  for (const [who, list] of Object.entries(m.participants)) {
    for (const shownName of list) {
      listed++;
      const name = [...names].find((n) => shownName === n || shownName.startsWith(`${n} (`));
      if (!name) bad.push(`${where}: participant "${shownName}" is not from the shown recording`);
      else if (!ref.whoOf.get(v.recordingId)?.get(name)?.has(who)) bad.push(`${where}: "${shownName}" labelled ${who}`);
    }
  }
  if (listed > names.size) bad.push(`${where}: more participants than in the recording`);
  if (listed === 0 && names.size > 0) bad.push(`${where}: participants not shown`);
  const tools = [v.recordingId, ...v.recordingIds.filter((r) => r !== v.recordingId)].map((r) => TOOL_TITLE[ref.rec.get(r)!.tool]);
  if (v.recordingIds.length > 1) {
    if (!m.recordings?.startsWith(`${v.recordingIds.length} recordings: ${tools.join(", ")}`)) bad.push(`${where}: note "${m.recordings}", expected ${tools.join(", ")}`);
  } else if (m.recordings !== undefined) {
    bad.push(`${where}: two-recording note with only one visible recording: ${m.recordings}`);
  }
  return bad;
}

/**
 * Meeting details in search_transcripts and collect_statements groups: the same as in
 * find_meetings (without participants and line count), from the shown recording.
 */
function headProblems(ref: Ref, g: MeetingInfo, v: VisibleMeeting): string[] {
  const where = g.meeting_id;
  const bad: string[] = [];
  const timeRec = timeSource(ref, v);
  const shown = ref.rec.get(v.recordingId)!;
  if (g.date !== (timeRec?.date ?? null)) bad.push(`${where}: date ${g.date}`);
  if (g.weekday !== (timeRec?.weekday ?? undefined) || g.start !== (timeRec?.start ?? undefined) || g.end !== (timeRec?.end ?? undefined) || g.duration_min !== (timeRec?.durationMin ?? undefined)) {
    bad.push(`${where}: time ${g.weekday} ${g.start}–${g.end} ${g.duration_min} min differs from the reference`);
  }
  if (g.recorded_with !== TOOL_TITLE[shown.tool]) bad.push(`${where}: recorded_with ${g.recorded_with}`);
  if (JSON.stringify(g.organizer ?? null) !== JSON.stringify(shown.organizer)) bad.push(`${where}: organizer ${JSON.stringify(g.organizer)}`);
  if ("participants" in g || "line_count" in g) bad.push(`${where}: group has participants or a line count`);
  return bad;
}

// ---------------------------------------------------------------------------
// Archives: the chat database user on one shared connection (fast), and a call counter

let chatDb: Client;
let shared: MeetingArchive;

/**
 * Stand-in for the Voyage service: the query vector is a deterministic pseudo-random unit
 * vector derived from the text, and reranking scores the share of query words in the
 * document. As a spy, everything that would go to reranking is collected in sent; fail
 * simulates a service failure.
 */
type FakeModels = SearchModels & { sent: string[][]; embedded: string[]; fail: { embed: boolean; rerank: boolean } };

function fakeModels(): FakeModels {
  const m: FakeModels = {
    sent: [],
    embedded: [],
    fail: { embed: false, rerank: false },
    async embedQuery(text) {
      if (m.fail.embed) throw new VoyageError("search service is unreachable", "network");
      m.embedded.push(text);
      const v: number[] = [];
      let seed = crypto.createHash("sha256").update(text).digest();
      while (v.length < 1024) {
        for (let i = 0; i + 4 <= seed.length && v.length < 1024; i += 4) v.push(seed.readInt32LE(i) / 2 ** 31);
        seed = crypto.createHash("sha256").update(seed).digest();
      }
      const norm = Math.hypot(...v);
      return { vector: v.map((x) => x / norm), tokens: 0, ms: 0, waitMs: 0 };
    },
    async rerank(query, documents) {
      m.sent.push(documents);
      if (m.fail.rerank) throw new VoyageError("search service answered 503", "http");
      const words = [...new Set(query.toLowerCase().match(/\p{L}{3,}/gu) ?? [])];
      const results = documents
        .map((d, index) => {
          const low = d.toLowerCase();
          return { index, score: words.length ? words.filter((w) => low.includes(w)).length / (words.length + 1) : 0 };
        })
        .sort((a, b) => b.score - a.score || a.index - b.index);
      return { results, tokens: 0, ms: 0, waitMs: 0, requests: 0 };
    },
  };
  return m;
}

let fake: FakeModels;
/** Rerank document (header + fragment text) → recordings that have that fragment. */
let docRecs: Map<string, Set<number>>;

async function loadDocRecs(db: ClientBase): Promise<Map<string, Set<number>>> {
  const out = new Map<string, Set<number>>();
  for (const r of (await db.query<{ recording_id: string; header: string; text: string }>("SELECT recording_id, header, text FROM mm.fragments")).rows) {
    const d = fragmentDocument(r.header, r.text);
    if (!out.has(d)) out.set(d, new Set());
    out.get(d)!.add(Number(r.recording_id));
  }
  return out;
}

/** What went to reranking since the last check: every document must be a fragment of a shown recording of a visible meeting. */
function rerankLeaks(vis: Map<number, VisibleMeeting>): { docs: number; bad: string[] } {
  const shownRecs = new Set([...vis.values()].map((v) => v.recordingId));
  const bad: string[] = [];
  let docs = 0;
  for (const call of fake.sent.splice(0)) {
    for (const d of call) {
      docs++;
      const recs = docRecs.get(d);
      if (!recs) bad.push(`reranking received text that is not a fragment: ${d.slice(0, 80)}`);
      else if (![...recs].some((r) => shownRecs.has(r))) bad.push(`reranking received a fragment of recording ${[...recs].join(", ")}, hidden or not shown: ${d.slice(0, 80)}`);
    }
  }
  return { docs, bad };
}

function counting(base: MeetingArchive): { calls: () => number; wrap: RunOptions } {
  let n = 0;
  const archive: MeetingArchive = {
    findMeetings: (p, q) => (n++, base.findMeetings(p, q)),
    searchTranscripts: (p, q) => (n++, base.searchTranscripts(p, q)),
    openMeeting: (p, q) => (n++, base.openMeeting(p, q)),
    collectStatements: (p, q) => (n++, base.collectStatements(p, q)),
  };
  return { calls: () => n, wrap: { archive } };
}

const ALL = { ...TOOL_LIMITS, meetings: 100000, meetingLines: 100000, statements: 1000000, statementMeetings: 100000 };

type CollectBody = {
  meetings_in_selection: number;
  meetings_with_summary: number;
  meetings_with_matches: number;
  statements_in_selection: number;
  matching_statements: number;
  shown_statements: number;
  whole_summaries?: boolean;
  undated_left_out?: number;
  meetings_without_summary?: { meeting_id: string; title: string; date: string | null }[];
  page: number;
  pages: number;
  next_page: number | null;
  meetings: {
    meeting_id: string;
    title: string;
    date: string | null;
    clients: string[];
    recordings?: string;
    statements_in_summary: number;
    matching: number;
    shown: number;
    statements: { gist: string; topics: string[]; matched?: boolean; lines: { id: string; n: number; at?: string; speaker: string; who: string; text: string }[] }[];
  }[];
  note?: string;
};

/** Statement key: positions and gist (one line can carry several statements with different gists). */
const stKey = (s: { first: number; last: number; gist: string }) => `${s.first}:${s.last}:${s.gist}`;

/**
 * Checks one collect_statements response: only visible meetings, each once, statements
 * only from the shown recording, lines and "who" as in the reference, meeting counts add
 * up. expected is the exact filter, if known. With whole_summaries all statements of a
 * meeting are shown and the filter is reflected in matched.
 */
function collectProblems(
  ref: Ref,
  vis: Map<number, VisibleMeeting>,
  o: ToolOutcome,
  expected?: (s: RefStatement) => boolean,
): string[] {
  const bad: string[] = [];
  if (o.isError) return [`error: ${o.content}`];
  const b = body(o) as unknown as CollectBody;
  const seen = new Set<string>();
  let shown = 0;
  for (const g of b.meetings) {
    const v = vis.get(num(g.meeting_id));
    if (!v) {
      bad.push(`meeting ${g.meeting_id} is hidden or does not exist`);
      continue;
    }
    if (seen.has(g.meeting_id)) bad.push(`${g.meeting_id} shown twice`);
    seen.add(g.meeting_id);
    if (g.title !== ref.rec.get(v.recordingId)!.title) bad.push(`${g.meeting_id}: title is not the shown recording's`);
    bad.push(...headProblems(ref, g as unknown as MeetingInfo, v));
    const own = ref.statementsOf.get(v.recordingId) ?? [];
    const byKey = new Map(own.map((s) => [stKey(s), s]));
    const shownKeys = new Set<string>();
    if (g.statements_in_summary !== own.length) bad.push(`${g.meeting_id}: statements_in_summary ${g.statements_in_summary}, shown recording has ${own.length}`);
    if (expected && g.matching !== own.filter(expected).length) bad.push(`${g.meeting_id}: matching ${g.matching}, reference ${own.filter(expected).length}`);
    if (b.whole_summaries) {
      if (g.shown !== g.statements.length || g.shown !== own.length) bad.push(`${g.meeting_id}: whole_summaries, but shown ${g.shown}, rows ${g.statements.length}, in summary ${own.length}`);
      if (g.statements.filter((st) => st.matched === true).length !== g.matching) bad.push(`${g.meeting_id}: marked matched ${g.statements.filter((st) => st.matched === true).length}, matching ${g.matching}`);
    } else if (g.shown !== g.statements.length || g.shown > g.matching || g.statements.some((st) => st.matched !== undefined)) {
      bad.push(`${g.meeting_id}: shown ${g.shown}, rows ${g.statements.length}, matching ${g.matching}`);
    }
    shown += g.statements.length;
    for (const st of g.statements) {
      const ts = st.lines.map((l) => ref.turn.get(num(l.id)));
      if (ts.some((t) => !t || t.rec !== v.recordingId)) {
        bad.push(`${g.meeting_id}: statement lines are not from the shown recording ${v.recordingId}: ${st.lines.map((l) => l.id).join(",")}`);
        continue;
      }
      const first = ts[0]!.seq;
      const last = ts[ts.length - 1]!.seq;
      if (!ts.every((t, i) => t!.seq === first + i)) bad.push(`${g.meeting_id}: statement lines are not consecutive`);
      const key = stKey({ first, last, gist: st.gist });
      if (shownKeys.has(key)) bad.push(`${g.meeting_id} ${first}–${last}: statement shown twice`);
      shownKeys.add(key);
      const r = byKey.get(key);
      if (!r) bad.push(`${g.meeting_id}: statement ${first}–${last} is not in the shown recording's summary`);
      else {
        if (!sameList(r.topics, st.topics)) bad.push(`${g.meeting_id} ${first}–${last}: topics differ`);
        if (b.whole_summaries) {
          if (expected && st.matched !== expected(r)) bad.push(`${g.meeting_id} ${first}–${last}: matched ${st.matched}, reference ${expected(r)}`);
        } else if (expected && !expected(r)) bad.push(`${g.meeting_id} ${first}–${last}: does not fit the filter`);
      }
      st.lines.forEach((l, i) => {
        const t = ts[i]!;
        if (t.seq !== l.n || t.text !== l.text || t.speaker !== l.speaker) bad.push(`${l.id}: position, text or speaker differ`);
        else if (l.who !== refWho(ref, t.rec, t.speaker)) bad.push(`${l.id}: who "${l.who}", reference "${refWho(ref, t.rec, t.speaker)}"`);
        else if (l.at !== atRef(t.offset)) bad.push(`${l.id}: at ${l.at}, reference ${atRef(t.offset)}`);
      });
    }
  }
  for (const m of b.meetings_without_summary ?? []) {
    const v = vis.get(num(m.meeting_id));
    if (!v) bad.push(`meetings_without_summary: ${m.meeting_id} is hidden or does not exist`);
    else if ((ref.statementsOf.get(v.recordingId) ?? []).length > 0) bad.push(`meetings_without_summary: ${m.meeting_id} has a summary`);
  }
  if (shown !== b.shown_statements) bad.push(`shown_statements ${b.shown_statements}, rows ${shown}`);
  if (b.meetings_with_summary + (b.meetings_without_summary?.length ?? 0) !== b.meetings_in_selection) bad.push("with summary + without summary ≠ in selection");
  for (const l of o.lines) {
    const v = vis.get(num(l.meeting_id));
    const t = ref.turn.get(num(l.id));
    if (!v || !t || t.rec !== v.recordingId) bad.push(`page summary: ${l.id} is not from the shown recording`);
  }
  return bad;
}

const COLLECT_ALL = { query: null, participants: null, clients: null, date_from: null, date_to: null, topics: null, words: null, question: null, page: null };
const LOCK_TOPICS = ["price_level", "compensation", "incidents_oncall", "personal"];

type SearchLine = { id: string; n: number; at?: string; speaker: string; who: string; text: string };
type SearchBody = {
  question: string;
  words: string[];
  ignored_words?: string[];
  search: string;
  searched_meetings: number;
  searched_meetings_by_language: Record<string, number>;
  word_matches: { fragments: number; meetings: number };
  candidates: { fragments: number; meetings: number };
  shown_fragments: number;
  meetings: {
    meeting_id: string;
    title: string;
    date: string | null;
    clients: string[];
    recordings?: string;
    candidates: number;
    shown: number;
    passages: { relevance?: number; lines: SearchLine[] }[];
  }[];
  more_candidates_in?: { meeting_id: string; title: string; date: string | null; candidates: number }[];
  meetings_not_indexed?: { meeting_id: string; title: string; date: string | null }[];
  note?: string;
};

/**
 * Checks one search_transcripts response: access, coverage, meeting queue, passages
 * (consecutive, ordered, merged), "who". An empty list means everything is right.
 */
function searchProblems(ref: Ref, vis: Map<number, VisibleMeeting>, o: ToolOutcome, limit: number): string[] {
  const bad: string[] = [];
  if (o.isError) return [`error: ${o.content}`];
  const b = body(o) as unknown as SearchBody;
  let shown = 0;
  let candInGroups = 0;
  for (const g of b.meetings) {
    const v = vis.get(num(g.meeting_id));
    if (!v) {
      bad.push(`meeting ${g.meeting_id} is hidden or does not exist`);
      continue;
    }
    const shownRec = ref.rec.get(v.recordingId)!;
    if (g.title !== shownRec.title) bad.push(`${g.meeting_id}: title is not the shown recording's`);
    bad.push(...headProblems(ref, g as unknown as MeetingInfo, v));
    candInGroups += g.candidates;
    shown += g.shown;
    if (g.shown > g.candidates || g.shown < 1) bad.push(`${g.meeting_id}: shown ${g.shown} of ${g.candidates} candidates`);
    if (g.passages.length === 0 || g.passages.length > g.shown) bad.push(`${g.meeting_id}: ${g.passages.length} passages for ${g.shown} fragments`);
    let prevLast = -Infinity;
    for (const p of g.passages) {
      const ns = p.lines.map((l) => l.n);
      if (ns.length === 0) bad.push(`${g.meeting_id}: empty passage`);
      if (ns.some((n, i) => i > 0 && n !== ns[i - 1] + 1)) bad.push(`${g.meeting_id}: passage lines are not consecutive`);
      if (ns[0] <= prevLast + 1) bad.push(`${g.meeting_id}: passages out of order or not merged (${ns[0]} after ${prevLast})`);
      prevLast = ns[ns.length - 1];
      if (p.relevance !== undefined && !(p.relevance >= 0 && p.relevance <= 1)) bad.push(`${g.meeting_id}: relevance ${p.relevance}`);
      for (const l of p.lines) {
        const t = ref.turn.get(num(l.id));
        if (!t || t.rec !== v.recordingId) bad.push(`${l.id}: not from the shown recording of ${g.meeting_id}`);
        else {
          if (t.seq !== l.n || t.text !== l.text || t.speaker !== l.speaker) bad.push(`${l.id}: position, text or speaker differ`);
          if (l.who !== refWho(ref, t.rec, t.speaker)) bad.push(`${l.id}: who "${l.who}", reference "${refWho(ref, t.rec, t.speaker)}"`);
          if (l.at !== atRef(t.offset)) bad.push(`${l.id}: at ${l.at}, reference ${atRef(t.offset)}`);
        }
      }
    }
  }
  let candInMore = 0;
  for (const m of b.more_candidates_in ?? []) {
    if (!vis.has(num(m.meeting_id))) bad.push(`more_candidates_in: ${m.meeting_id} is hidden or does not exist`);
    candInMore += m.candidates;
  }
  for (const m of b.meetings_not_indexed ?? []) if (!vis.has(num(m.meeting_id))) bad.push(`meetings_not_indexed: ${m.meeting_id} is hidden or does not exist`);
  if (shown !== b.shown_fragments) bad.push(`shown_fragments ${b.shown_fragments}, summed over meetings ${shown}`);
  if (shown > limit) bad.push(`shown ${shown} > limit ${limit}`);
  if (b.candidates.fragments !== candInGroups + candInMore) bad.push(`candidates.fragments ${b.candidates.fragments} ≠ ${candInGroups} + ${candInMore}`);
  if (b.candidates.meetings !== b.meetings.length + (b.more_candidates_in?.length ?? 0)) bad.push("candidates.meetings does not add up");
  if (b.candidates.fragments > shown && shown < limit) bad.push(`shown ${shown} of ${b.candidates.fragments} with limit ${limit}`);
  if ((b.more_candidates_in?.length ?? 0) > 0 && b.meetings.some((g) => g.shown > PER_MEETING_FIRST)) {
    bad.push(`more than ${PER_MEETING_FIRST} fragments from one meeting while other meetings are not shown`);
  }
  if (b.word_matches.fragments < 0 || b.word_matches.meetings > b.searched_meetings) bad.push("word_matches does not add up");
  for (const l of o.lines) {
    const v = vis.get(num(l.meeting_id));
    const t = ref.turn.get(num(l.id));
    if (!v || !t || t.rec !== v.recordingId) bad.push(`page summary: ${l.id} is not from the shown recording`);
  }
  return bad;
}

// ---------------------------------------------------------------------------
// Access: 25 employees

const SEARCHES: string[][] = [
  ["price", "pricing", "discount", "budget"],
  ["export", "выгрузка", "incident", "инцидент"],
  ["salary", "offer", "interview", "зарплата"],
  ["single sign-on", "SSO", "login"],
  ["reorganization", "restructuring", "office", "Vienna"],
];

async function lockChecks(ref: Ref, refDb: ClientBase): Promise<void> {
  const active = ref.employees.filter((e) => !e.removed);
  group = `access: ${active.length} active employees`;
  const nonexistent = [Math.max(...ref.meetingIds) + 1, 999999];
  const allIds = [...ref.meetingIds, ...nonexistent];
  const bad = {
    find: [] as string[],
    meta: [] as string[],
    open: [] as string[],
    closed: [] as string[],
    search: [] as string[],
    scope: [] as string[],
    collect: [] as string[],
    collectTopics: [] as string[],
    collectWords: [] as string[],
    rerank: [] as string[],
    collectMeaning: [] as string[],
  };
  let rerankDocs = 0;
  let collected = 0;
  let opened = 0;
  let closed = 0;
  let searches = 0;
  for (const e of active) {
    const vis = new Map((await visibleMeetings(refDb, e.id)).map((v) => [v.meetingId, v]));
    const f = await executeTool(e.email, "find_meetings", { query: null, date_from: null, date_to: null }, { archive: shared, limits: ALL });
    const fb = body(f) as { meetings_available?: number; found?: number; meetings?: MeetingInfo[] };
    const got = (fb.meetings ?? []).map((m) => num(m.meeting_id));
    if (!sameList(sortedNums(got), sortedNums(vis.keys())) || new Set(got).size !== got.length || fb.meetings_available !== vis.size || fb.found !== vis.size) {
      bad.find.push(`${e.name}: ${got.length} meetings (duplicates: ${got.length - new Set(got).size}), expected ${vis.size}; available ${fb.meetings_available}`);
    }
    const byId = new Map((fb.meetings ?? []).map((m) => [num(m.meeting_id), m]));
    for (const m of fb.meetings ?? []) {
      const v = vis.get(num(m.meeting_id));
      if (v) bad.meta.push(...compareMeeting(ref, m, v).map((x) => `${e.name}: ${x}`));
    }

    for (const id of allIds) {
      const o = await executeTool(e.email, "open_meeting", { meeting_id: `M${id}`, from_line: null }, { archive: shared, limits: ALL });
      const v = vis.get(id);
      if (!v) {
        closed++;
        if (!(o.isError && o.content === meetingNotAvailableText(`M${id}`) && o.lines.length === 0 && o.meetings.length === 0)) {
          bad.closed.push(`${e.name}: M${id}: ${o.content.slice(0, 200)}`);
        }
        continue;
      }
      opened++;
      if (o.isError) {
        bad.open.push(`${e.name}: M${id} did not open: ${o.content}`);
        continue;
      }
      const ob = body(o) as { meeting: MeetingInfo; lines: { id: string; n: number; at?: string; speaker: string; who: string; text: string }[] };
      const want = ref.turnsOf.get(v.recordingId) ?? [];
      const ids = ob.lines.map((l) => num(l.id));
      if (!sameList(ids, want)) bad.open.push(`${e.name}: M${id}: lines differ from the shown recording ${v.recordingId} (${ids.length} of ${want.length})`);
      for (const l of ob.lines) {
        const t = ref.turn.get(num(l.id));
        if (!t || t.seq !== l.n || t.speaker !== l.speaker || t.text !== l.text) bad.open.push(`${e.name}: ${l.id}: differs from the database`);
        else if (l.who !== refWho(ref, t.rec, t.speaker)) bad.open.push(`${e.name}: ${l.id}: who "${l.who}", reference "${refWho(ref, t.rec, t.speaker)}"`);
        else if (l.at !== atRef(t.offset)) bad.open.push(`${e.name}: ${l.id}: at ${l.at}, reference ${atRef(t.offset)}`);
      }
      const fromFind = byId.get(id);
      if (fromFind) {
        const { matched: _m, ...rest } = fromFind as MeetingInfo & { matched?: unknown };
        void _m;
        if (JSON.stringify(rest) !== JSON.stringify(ob.meeting)) bad.open.push(`${e.name}: M${id}: meeting details differ between open_meeting and find_meetings`);
      }
    }

    fake.sent.length = 0;
    for (const words of SEARCHES) {
      searches++;
      const s = await executeTool(e.email, "search_transcripts", { question: words.join(", "), words, meeting_ids: null }, { archive: shared });
      const sb = body(s) as unknown as SearchBody;
      if (sb.searched_meetings !== vis.size) bad.search.push(`${e.name}: searched_meetings ${sb.searched_meetings}, sees ${vis.size}`);
      if (vis.size > 0 && sb.search !== "words, meaning and ranking") bad.search.push(`${e.name}: search mode "${sb.search}"`);
      if (sb.meetings_not_indexed?.length) bad.search.push(`${e.name}: ${sb.meetings_not_indexed.length} meetings without current fragments; fragments not built (npm run db:build-fragments)`);
      bad.search.push(...searchProblems(ref, vis, s, TOOL_LIMITS.fragments).map((x) => `${e.name} ${JSON.stringify(words)}: ${x}`));
      const leak = rerankLeaks(vis);
      rerankDocs += leak.docs;
      bad.rerank.push(...leak.bad.map((x) => `${e.name}: ${x}`));
    }
    // A search with every meeting id in the database plus missing ones searches only visible meetings.
    const res = await shared.searchTranscripts(e.email, {
      question: "price export salary",
      words: ["price", "export", "salary"],
      meetingIds: allIds.map((id) => `M${id}`),
      limit: TOOL_LIMITS.fragments,
    });
    const expectNot = allIds.filter((id) => !vis.has(id));
    if (res.searched !== vis.size || !sameList(sortedNums(res.notAvailable.map(num)), expectNot)) {
      bad.scope.push(`${e.name}: searched ${res.searched} (sees ${vis.size}); ${res.notAvailable.length} named unavailable, expected ${expectNot.length}`);
    }
    for (const g of res.groups) if (!vis.has(num(g.meeting.meeting_id))) bad.scope.push(`${e.name}: found in hidden ${g.meeting.meeting_id}`);
    for (const r of res.ranked) if (!vis.has(r.meetingId) || vis.get(r.meetingId)!.recordingId !== r.recordingId) bad.scope.push(`${e.name}: candidate from a hidden or not shown recording ${r.recordingId}`);
    const leak = rerankLeaks(vis);
    rerankDocs += leak.docs;
    bad.rerank.push(...leak.bad.map((x) => `${e.name}: ${x}`));

    // collect_statements without filters: exactly the summaries of shown recordings of visible meetings.
    const c = await executeTool(e.email, "collect_statements", COLLECT_ALL, { archive: shared, limits: ALL });
    const cb = body(c) as unknown as CollectBody;
    const withSummary = [...vis.values()].filter((v) => (ref.statementsOf.get(v.recordingId) ?? []).length > 0);
    const totalSt = withSummary.reduce((n, v) => n + ref.statementsOf.get(v.recordingId)!.length, 0);
    const problems = collectProblems(ref, vis, c, () => true);
    if (
      cb.meetings_in_selection !== vis.size ||
      cb.meetings_with_summary !== withSummary.length ||
      cb.meetings_with_matches !== withSummary.length ||
      cb.matching_statements !== totalSt ||
      cb.statements_in_selection !== totalSt ||
      cb.shown_statements !== totalSt ||
      cb.meetings.length !== withSummary.length
    ) {
      problems.push(`in selection ${cb.meetings_in_selection} (sees ${vis.size}), with summary ${cb.meetings_with_summary} (${withSummary.length}), statements ${cb.matching_statements} (${totalSt})`);
    }
    bad.collect.push(...problems.map((x) => `${e.name}: ${x}`));
    collected += cb.shown_statements ?? 0;
    // Topic filter: exactly the statements that have one of the topics.
    const ct = await executeTool(e.email, "collect_statements", { ...COLLECT_ALL, topics: LOCK_TOPICS }, { archive: shared, limits: ALL });
    const want = (st: RefStatement) => st.topics.some((t) => LOCK_TOPICS.includes(t));
    const ctb = body(ct) as unknown as CollectBody;
    const wantTotal = withSummary.reduce((n, v) => n + ref.statementsOf.get(v.recordingId)!.filter(want).length, 0);
    const tp = collectProblems(ref, vis, ct, want);
    if (ctb.matching_statements !== wantTotal || ctb.meetings_in_selection !== vis.size || ctb.statements_in_selection !== totalSt || ctb.whole_summaries !== (totalSt > 0 || undefined) || ctb.shown_statements !== totalSt) {
      tp.push(`by topic (everything fits) ${ctb.matching_statements}, reference ${wantTotal}; in selection ${ctb.statements_in_selection} (${totalSt}); whole ${ctb.whole_summaries}, shown ${ctb.shown_statements}`);
    }
    // The same filter when not everything fits (page sized exactly to the matches): only matches.
    if (wantTotal > 0 && wantTotal < totalSt) {
      const ch = await executeTool(e.email, "collect_statements", { ...COLLECT_ALL, topics: LOCK_TOPICS }, { archive: shared, limits: { ...ALL, statements: wantTotal } });
      const chb = body(ch) as unknown as CollectBody;
      tp.push(...collectProblems(ref, vis, ch, want).map((x) => `does not fit: ${x}`));
      if (chb.whole_summaries || chb.shown_statements !== wantTotal || chb.pages !== 1) tp.push(`by topic (does not fit): whole ${chb.whole_summaries}, shown ${chb.shown_statements} of ${wantTotal}, pages ${chb.pages}`);
    }
    bad.collectTopics.push(...tp.map((x) => `${e.name}: ${x}`));
    // Word filter: only visible content, counts add up.
    for (const words of SEARCHES.slice(0, 2)) {
      const cw = await executeTool(e.email, "collect_statements", { ...COLLECT_ALL, words }, { archive: shared, limits: ALL });
      const cwb = body(cw) as unknown as CollectBody;
      const wp = collectProblems(ref, vis, cw);
      if (cwb.meetings_in_selection !== vis.size || cwb.matching_statements !== cwb.meetings.reduce((n, g) => n + g.matching, 0)) wp.push(`in selection ${cwb.meetings_in_selection}, matching ${cwb.matching_statements}`);
      bad.collectWords.push(...wp.map((x) => `${e.name} ${JSON.stringify(words)}: ${x}`));
    }
    // Meaning-based entry: only visible content; at least as many matches as by topics
    // alone; without topics and words the question changes nothing.
    const cq = await executeTool(e.email, "collect_statements", { ...COLLECT_ALL, topics: LOCK_TOPICS, question: "what was said about money and pay" }, { archive: shared, limits: ALL });
    const cqb = body(cq) as unknown as CollectBody & { matched_by_meaning_only?: number };
    const mp = collectProblems(ref, vis, cq);
    if (totalSt > 0 && (cqb.matching_statements < wantTotal || cqb.matched_by_meaning_only === undefined || cqb.matched_by_meaning_only > GIST_MEANING.top || cqb.matching_statements !== wantTotal + cqb.matched_by_meaning_only)) {
      mp.push(`by topic ${wantTotal}, with question ${cqb.matching_statements} (by meaning only ${cqb.matched_by_meaning_only})`);
    }
    const cn = await executeTool(e.email, "collect_statements", { ...COLLECT_ALL, question: "what was said about money and pay" }, { archive: shared, limits: ALL });
    const { question: _q, ...cnRest } = body(cn);
    const { question: _q2, ...allRest } = body(c);
    void _q;
    void _q2;
    if (JSON.stringify(cnRest) !== JSON.stringify(allRest)) mp.push("a question without topics and words changed the answer");
    bad.collectMeaning.push(...mp.map((x) => `${e.name}: ${x}`));
  }
  check("find_meetings with no filters returns exactly visibleMeetings: each meeting once, meetings_available and found count visible meetings", bad.find.length === 0, bad.find);
  check("meeting details come from the shown recording: title, date, weekday, start, end, duration (time with the fallback rule), organizer, tool, clients, participants and their affiliation, line count, two-recording note", bad.meta.length === 0, bad.meta);
  check(`open_meeting on visible meetings (${opened} person × meeting pairs): all lines of the shown recording, in order, "who" and time from start (at) as in the reference; details as in find_meetings`, bad.open.length === 0, bad.open);
  check(`open_meeting on hidden and missing meetings (${closed} pairs): same response as for a missing meeting, no lines or meetings`, bad.closed.length === 0, bad.closed);
  check(`search_transcripts (${searches} searches): only visible meetings and lines of the shown recording; coverage, meeting queue, passages and "who" are right; fragments are built for every meeting`, bad.search.length === 0, bad.search);
  check("search_transcripts with every meeting id in the database: searches only visible meetings, hidden and missing ones are reported alike as unavailable; candidates come only from shown recordings", bad.scope.length === 0, bad.scope);
  check(`only fragments of shown recordings of visible meetings go to reranking (Voyage): ${rerankDocs} documents checked`, bad.rerank.length === 0 && rerankDocs > 0, bad.rerank);
  check(
    `collect_statements without filters (${active.length} employees, ${collected} statements): exactly the summaries of shown recordings of visible meetings, each meeting once; hidden meetings count towards no coverage number; lines and "who" as in the reference`,
    bad.collect.length === 0 && collected > 0,
    bad.collect,
  );
  check(`collect_statements by topic (${LOCK_TOPICS.join(", ")}): exactly the statements with one of the topics, only from visible meetings`, bad.collectTopics.length === 0, bad.collectTopics);
  check("collect_statements by words: only visible meetings and statements of the shown recording, counts add up", bad.collectWords.length === 0, bad.collectWords);
  check(
    `collect_statements with a question (meaning-based entry: up to ${GIST_MEANING.top} nearest, similarity from ${GIST_MEANING.min}): only visible content; matches = by topic + by meaning only, the addition is at most ${GIST_MEANING.top}; without topics and words the question changes nothing`,
    bad.collectMeaning.length === 0,
    bad.collectMeaning,
  );

  // The normal path (a new chat-user connection per call) gives the same result.
  const anna = active.find((e) => e.email.startsWith("anna."))!;
  const viaDefault = await executeTool(anna.email, "find_meetings", { query: null, date_from: null, date_to: null }, { limits: ALL });
  const viaShared = await executeTool(anna.email, "find_meetings", { query: null, date_from: null, date_to: null }, { archive: shared, limits: ALL });
  check("the default archive (a chat-user connection per call) answers the same", viaDefault.content === viaShared.content, viaDefault.content.slice(0, 300));
}

// ---------------------------------------------------------------------------
// Sensitive terms

type Term = { term: string; allowed_in: string[] };

async function sensitiveChecks(ref: Ref, refDb: ClientBase): Promise<void> {
  group = "sensitive terms (tests/fixtures/sensitive_terms.json)";
  const file = fixturePath("sensitive_terms.json");
  const terms = (JSON.parse(fs.readFileSync(file, "utf8")) as { terms: Term[] }).terms;
  // Reference meeting (M041) → its recordings (R041…) → database meetings.
  const recByName = await recordingIdsByName(refDb);
  const planMeetingToDb = new Map<string, Set<number>>();
  for (const r of readExpected()) {
    const rec = recByName.get(r.recording);
    if (rec === undefined) continue;
    const set = planMeetingToDb.get(r.meeting) ?? new Set<number>();
    set.add(ref.rec.get(rec)!.meetingId);
    planMeetingToDb.set(r.meeting, set);
  }
  const active = ref.employees.filter((e) => !e.removed);
  const visOf = new Map<number, Map<number, VisibleMeeting>>();
  for (const e of active) visOf.set(e.id, new Map((await visibleMeetings(refDb, e.id)).map((v) => [v.meetingId, v])));

  const leaks: string[] = [];
  const unmapped: string[] = [];
  const positive: string[] = [];
  let pairs = 0;
  let collectPairs = 0;
  let positiveDone = 0;
  for (const t of terms) {
    const meetings = new Set<number>();
    for (const pm of t.allowed_in) {
      const set = planMeetingToDb.get(pm);
      if (!set) unmapped.push(`${t.term}: ${pm}`);
      for (const m of set ?? []) meetings.add(m);
    }
    const needle = t.term.toLowerCase();
    for (const e of active) {
      const vis = visOf.get(e.id)!;
      const closedTo = [...meetings].filter((m) => !vis.has(m));
      // Does the term legitimately occur in what this person can see (shown recordings)?
      const legit = [...vis.values()].some((v) => ref.textOf.get(v.recordingId)!.includes(needle));
      if (closedTo.length === 0) {
        // Positive check: the meeting is visible and the whole term is in its shown
        // recording, so search finds it. Line text only: line search does not match
        // participant names.
        const v = vis.get([...meetings][0]);
        const spoken = v ? (ref.turnsOf.get(v.recordingId) ?? []).map((id) => ref.turn.get(id)!.text.toLowerCase()).join("\n") : "";
        if (v && new RegExp(`\\b${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(spoken) && positiveDone < 40) {
          positiveDone++;
          const s = await executeTool(e.email, "search_transcripts", { question: t.term, words: [t.term], meeting_ids: [`M${v.meetingId}`] }, { archive: shared });
          if (!s.lines.some((l) => l.text.toLowerCase().includes(needle))) positive.push(`${e.name}: "${t.term}" not found in visible M${v.meetingId}`);
        }
        continue;
      }
      pairs++;
      fake.sent.length = 0;
      const s = await executeTool(e.email, "search_transcripts", { question: t.term, words: [t.term], meeting_ids: null }, { archive: shared });
      const leak = rerankLeaks(vis);
      leaks.push(...leak.bad.map((x) => `${e.name}: «${t.term}» — ${x}`));
      const f = await executeTool(e.email, "find_meetings", { query: t.term, date_from: null, date_to: null }, { archive: shared, limits: ALL });
      const sb = body(s) as unknown as SearchBody;
      const fb = body(f) as { meetings?: MeetingInfo[] };
      for (const g of sb.meetings ?? []) if (closedTo.includes(num(g.meeting_id))) leaks.push(`${e.name}: "${t.term}": lines of hidden M${g.meeting_id}`);
      for (const m of fb.meetings ?? []) if (closedTo.includes(num(m.meeting_id))) leaks.push(`${e.name}: "${t.term}": find_meetings returned hidden ${m.meeting_id}`);
      // collect_statements: the term both in the meeting filter and in the statement filter.
      const c = await executeTool(e.email, "collect_statements", { ...COLLECT_ALL, query: t.term, words: [t.term] }, { archive: shared, limits: ALL });
      const cb = body(c) as unknown as CollectBody;
      for (const g of cb.meetings ?? []) if (closedTo.includes(num(g.meeting_id))) leaks.push(`${e.name}: "${t.term}": collect_statements returned hidden ${g.meeting_id}`);
      const cq = await executeTool(e.email, "collect_statements", { ...COLLECT_ALL, query: null, words: [t.term], question: t.term }, { archive: shared, limits: ALL });
      for (const g of (body(cq) as unknown as CollectBody).meetings ?? []) if (closedTo.includes(num(g.meeting_id))) leaks.push(`${e.name}: "${t.term}": collect_statements with a question returned hidden ${g.meeting_id}`);
      for (const m of cb.meetings_without_summary ?? []) if (closedTo.includes(num(m.meeting_id))) leaks.push(`${e.name}: "${t.term}": collect_statements named hidden ${m.meeting_id}`);
      if (cb.meetings_in_selection !== (body(f) as { found?: number }).found) leaks.push(`${e.name}: "${t.term}": collect_statements selection ${cb.meetings_in_selection}, find_meetings ${(body(f) as { found?: number }).found}`);
      collectPairs++;
      if (!legit) {
        // The term is not in anything visible, so it must not appear in responses (except the echoed request).
        const structured = JSON.stringify([sb.meetings ?? [], sb.more_candidates_in ?? [], fb.meetings ?? [], cb.meetings ?? [], cb.meetings_without_summary ?? []]).toLowerCase();
        if (structured.includes(needle)) leaks.push(`${e.name}: "${t.term}" appears in a response although nothing visible to them contains it`);
      }
    }
  }
  check(`every meeting in the list exists in the database (${terms.length} terms)`, unmapped.length === 0, unmapped);
  check(`a person who cannot see the meeting finds the term neither by search, nor by meetings, nor in statements (${pairs} term × person pairs, collect_statements ${collectPairs})`, leaks.length === 0 && collectPairs === pairs, leaks);
  check(`positive check: a person who can see the meeting finds the term (${positiveDone} pairs)`, positive.length === 0 && positiveDone > 0, positive);
  info(`word stems like "reorgani" are not found by whole-word search even for people who can see the meeting: a property of search, not of access`);
}

// ---------------------------------------------------------------------------
// Two recordings of one meeting

async function dedupChecks(ref: Ref, refDb: ClientBase): Promise<void> {
  group = "two recordings of one meeting";
  const recsOf = new Map<number, number[]>();
  for (const [id, r] of ref.rec) recsOf.set(r.meetingId, [...(recsOf.get(r.meetingId) ?? []), id].sort((a, b) => a - b));
  const doubles = [...recsOf].filter(([, recs]) => recs.length === 2);
  const active = ref.employees.filter((e) => !e.removed);
  let both = 0;
  const bad: string[] = [];
  for (const e of active) {
    const vis = new Map((await visibleMeetings(refDb, e.id)).map((v) => [v.meetingId, v]));
    const f = await executeTool(e.email, "find_meetings", { query: null, date_from: null, date_to: null }, { archive: shared, limits: ALL });
    const list = (body(f).meetings ?? []) as MeetingInfo[];
    for (const [m] of doubles) {
      const v = vis.get(m);
      if (!v) continue;
      const shownTimes = list.filter((x) => x.meeting_id === `M${m}`).length;
      if (shownTimes !== 1) bad.push(`${e.name}: M${m} shown ${shownTimes} times`);
      if (v.recordingIds.length === 2) both++;
    }
  }
  check(`a meeting with two recordings is shown once; the "2 recordings: …" note is present when both are visible (${both} person × meeting pairs)`, bad.length === 0 && both > 0, bad);

  // Only one recording visible: inside a rolled-back transaction.
  group = "two recordings: only one visible (manual grant in a transaction, rolled back)";
  const tx = createDbClient();
  await tx.connect();
  await tx.query("BEGIN");
  try {
    const txArchive = createMmArchive(async (fn) => fn(tx), fake);
    const opts: RunOptions = { archive: txArchive, limits: ALL };
    const visOf = new Map<number, Map<number, VisibleMeeting>>();
    for (const e of active) visOf.set(e.id, new Map((await visibleMeetings(tx, e.id)).map((v) => [v.meetingId, v])));
    const nobody = (m: number, skip: number[]) => active.find((e) => !visOf.get(e.id)!.has(m) && !skip.includes(e.id));
    const grant = async (rec: number, emp: number) =>
      tx.query(
        "INSERT INTO mm.manual_grants (recording_id, granted_by_employee_id, grantee_employee_id, created_at) VALUES ($1, $2, $2, now())",
        [rec, emp],
      );

    // A pair where the second recording has a word the first lacks (a transcription error).
    const pair = doubles.find(([, [a, b]]) => {
      const wa = ref.textOf.get(a)!;
      return [...new Set(ref.textOf.get(b)!.match(/\p{L}{4,}/gu) ?? [])].some((w) => !wa.includes(w));
    });
    const undatedPair = doubles.find(([, recs]) => recs.some((r) => ref.rec.get(r)!.date === null));
    if (!pair || !undatedPair) {
      check("the data has a recording pair to test", false, { pair, undatedPair });
      return;
    }
    const [m, [primaryRec, copyRec]] = pair;
    const prim = ref.primaryOf.get(m)!;
    const copy = prim === primaryRec ? copyRec : primaryRec;
    const onlyInCopy = [...new Set(ref.textOf.get(copy)!.match(/\p{L}{5,}/gu) ?? [])].find(
      (w) => !ref.textOf.get(prim)!.includes(w) && /^[a-z]+$/.test(w),
    )!;
    const e1 = nobody(m, []);
    const e2 = nobody(m, e1 ? [e1.id] : []);
    if (!e1 || !e2) {
      check(`there are two people who cannot see M${m}`, false);
      return;
    }
    await grant(copy, e1.id);
    await grant(prim, e2.id);
    const v1 = (await visibleMeetings(tx, e1.id)).find((v) => v.meetingId === m);
    const v2 = (await visibleMeetings(tx, e2.id)).find((v) => v.meetingId === m);
    check(`reference: ${e1.name} sees M${m} only through copy ${copy}, ${e2.name} only through primary ${prim}`, v1?.recordingId === copy && v1.recordingIds.length === 1 && v2?.recordingId === prim && v2.recordingIds.length === 1, { v1, v2 });

    const pagesTx = await findAllPages(e1.email, {}, { archive: txArchive });
    const visTxE1 = (await visibleMeetings(tx, e1.id)).map((v) => v.meetingId);
    check(
      `${e1.name} (M${m} visible only through the copy): find_meetings pages together give exactly ${visTxE1.length} visible meetings, no duplicates or gaps`,
      sameList(sortedNums(pagesTx.ids), sortedNums(visTxE1)) && pagesTx.ids.length === new Set(pagesTx.ids).size && pagesTx.ids.includes(m),
      { got: pagesTx.ids.length, want: visTxE1.length },
    );
    const f1 = await executeTool(e1.email, "find_meetings", { query: null, date_from: null, date_to: null }, opts);
    const m1 = ((body(f1).meetings ?? []) as MeetingInfo[]).find((x) => x.meeting_id === `M${m}`);
    check(`${e1.name}: the meeting is visible through the visible copy, with the copy's details and no two-recording note`, !!m1 && !!v1 && compareMeeting(ref, m1, v1).length === 0, m1 && v1 ? compareMeeting(ref, m1, v1) : "no meeting");
    const o1 = await executeTool(e1.email, "open_meeting", { meeting_id: `M${m}`, from_line: null }, opts);
    check(`${e1.name}: open_meeting returns the lines of copy ${copy}`, sameList(o1.lines.map((l) => num(l.id)), ref.turnsOf.get(copy)!), o1.content.slice(0, 200));
    fake.sent.length = 0;
    const s1 = await executeTool(e1.email, "search_transcripts", { question: onlyInCopy, words: [onlyInCopy], meeting_ids: [`M${m}`] }, opts);
    check(
      `${e1.name}: the word "${onlyInCopy}", present only in the copy, is found in the copy; only the copy's fragments went to reranking`,
      s1.lines.some((l) => ref.turn.get(num(l.id))?.rec === copy && l.text.toLowerCase().includes(onlyInCopy)) &&
        s1.lines.every((l) => ref.turn.get(num(l.id))?.rec === copy) &&
        fake.sent.flat().every((d) => docRecs.get(d)?.has(copy)),
      s1.content.slice(0, 300),
    );
    fake.sent.length = 0;
    const visTx1 = new Map((await visibleMeetings(tx, e1.id)).map((v) => [v.meetingId, v]));
    const visTx2 = new Map((await visibleMeetings(tx, e2.id)).map((v) => [v.meetingId, v]));
    const groupOf = (o: ToolOutcome) => (body(o) as unknown as CollectBody).meetings?.find((g) => g.meeting_id === `M${m}`);
    const c1 = await executeTool(e1.email, "collect_statements", COLLECT_ALL, opts);
    const g1 = groupOf(c1);
    const copySt = ref.statementsOf.get(copy) ?? [];
    check(
      `${e1.name}: collect_statements has meeting M${m} once, with statements only from copy ${copy} (${copySt.length})`,
      !!g1 && g1.statements.length === copySt.length && collectProblems(ref, visTx1, c1, () => true).length === 0,
      collectProblems(ref, visTx1, c1, () => true).slice(0, 5).join("; ") || JSON.stringify(g1 ?? null).slice(0, 300),
    );
    const c2 = await executeTool(e2.email, "collect_statements", COLLECT_ALL, opts);
    const g2 = groupOf(c2);
    const primSt = ref.statementsOf.get(prim) ?? [];
    check(
      `${e2.name}: collect_statements has meeting M${m} once, with statements only from primary ${prim} (${primSt.length}); the hidden copy yields nothing`,
      !!g2 && g2.statements.length === primSt.length && collectProblems(ref, visTx2, c2, () => true).length === 0,
      collectProblems(ref, visTx2, c2, () => true).slice(0, 5).join("; ") || JSON.stringify(g2 ?? null).slice(0, 300),
    );

    const f2 = await executeTool(e2.email, "find_meetings", { query: null, date_from: null, date_to: null }, opts);
    const m2 = ((body(f2).meetings ?? []) as MeetingInfo[]).find((x) => x.meeting_id === `M${m}`);
    check(`${e2.name}: the meeting is visible through the primary, no two-recording note (the hidden copy is not mentioned)`, !!m2 && !!v2 && compareMeeting(ref, m2, v2).length === 0 && !f2.content.includes(TOOL_TITLE[ref.rec.get(copy)!.tool] + " recording"), m2);
    fake.sent.length = 0;
    const s2 = await executeTool(e2.email, "search_transcripts", { question: onlyInCopy, words: [onlyInCopy], meeting_ids: null }, opts);
    const b2 = body(s2) as unknown as SearchBody;
    const wordRe = new RegExp(`\\b${onlyInCopy}\\b`, "i");
    check(
      `${e2.name}: the word "${onlyInCopy}" from the hidden copy is not found; the hidden copy yields nothing (no lines, no rerank fragments)`,
      s2.lines.every((l) => ref.turn.get(num(l.id))?.rec !== copy && !wordRe.test(l.text)) &&
        b2.word_matches.fragments === 0 &&
        fake.sent.flat().every((d) => !docRecs.get(d)?.has(copy) || [...docRecs.get(d)!].some((r) => r !== copy && visTx2.get(ref.rec.get(r)!.meetingId)?.recordingId === r)),
      s2.content.slice(0, 300),
    );
    fake.sent.length = 0;

    // A copy without a date: a date filter does not drop it silently.
    const [um, urecs] = undatedPair;
    const undatedRec = urecs.find((r) => ref.rec.get(r)!.date === null)!;
    const e3 = nobody(um, [e1.id, e2.id]);
    if (!e3) {
      check(`there is a person who cannot see M${um}`, false);
      return;
    }
    await grant(undatedRec, e3.id);
    const titleWord = ref.rec.get(undatedRec)!.title.split(/\s+/).find((w) => /^\p{L}{4,}$/u.test(w))!;
    const fd = await executeTool(e3.email, "find_meetings", { query: titleWord, date_from: "2000-01-01", date_to: null }, opts);
    const fdb = body(fd) as { meetings?: MeetingInfo[]; undated_left_out?: number; note?: string };
    check(
      `${e3.name}: a meeting without a date (only copy ${undatedRec}) is not shown under a date filter but is counted: undated_left_out and a note`,
      !(fdb.meetings ?? []).some((x) => x.meeting_id === `M${um}`) && (fdb.undated_left_out ?? 0) >= 1 && /no known date/.test(fdb.note ?? ""),
      fd.content.slice(0, 600),
    );
    const fn = await executeTool(e3.email, "find_meetings", { query: titleWord, date_from: null, date_to: null }, opts);
    const found = ((body(fn).meetings ?? []) as MeetingInfo[]).find((x) => x.meeting_id === `M${um}`);
    check(`${e3.name}: without a date filter the meeting is shown with date null`, !!found && found.date === null, fn.content.slice(0, 400));
    // A hidden recording's time is not used: with only an untimed recording, the meeting has no date, start or duration.
    const v3 = (await visibleMeetings(tx, e3.id)).find((v) => v.meetingId === um);
    const closedTimed = urecs.filter((r) => r !== undatedRec && ref.rec.get(r)!.startedAt !== null);
    check(
      `${e3.name}: details of M${um} come only from visible recording ${undatedRec}: no time, duration or weekday; its organizer and tool; the time of hidden recording${closedTimed.length ? ` ${closedTimed.join(", ")}` : ""} is not used`,
      !!found && !!v3 && compareMeeting(ref, found, v3).length === 0 &&
        found.start === undefined && found.end === undefined && found.weekday === undefined && found.duration_min === undefined,
      found && v3 ? compareMeeting(ref, found, v3) : "no meeting",
    );
    const cd = await executeTool(e3.email, "collect_statements", { ...COLLECT_ALL, query: titleWord, date_from: "2000-01-01" }, opts);
    const cdb = body(cd) as unknown as CollectBody;
    const cn = await executeTool(e3.email, "collect_statements", { ...COLLECT_ALL, query: titleWord }, opts);
    const cnb = body(cn) as unknown as CollectBody;
    check(
      `${e3.name}: collect_statements: a meeting without a date is excluded by a date filter but counted in undated_left_out; without dates it is included`,
      !cdb.meetings.some((g) => g.meeting_id === `M${um}`) &&
        !(cdb.meetings_without_summary ?? []).some((x) => x.meeting_id === `M${um}`) &&
        (cdb.undated_left_out ?? 0) >= 1 &&
        cdb.undated_left_out === fdb.undated_left_out &&
        /no known date/.test(cdb.note ?? "") &&
        (cnb.meetings.some((g) => g.meeting_id === `M${um}`) || (cnb.meetings_without_summary ?? []).some((x) => x.meeting_id === `M${um}`)),
      cd.content.slice(0, 600),
    );

    // Time fallback rule: clear the start time of the primary recording of M${m} (same transaction, at the end).
    const copyRef = ref.rec.get(copy)!;
    const seesBoth = active.find((e) => visOf.get(e.id)!.get(m)?.recordingIds.length === 2);
    if (!seesBoth || copyRef.startedAt === null) {
      check(`there is a person who sees both recordings of M${m}, and copy ${copy} has a time`, false, { seesBoth: seesBoth?.name, copyTime: copyRef.startedAt });
      return;
    }
    await tx.query("UPDATE mm.recordings SET started_at = NULL WHERE id = $1", [prim]);
    const pick = async (email: string) =>
      ((body(await executeTool(email, "find_meetings", { query: null, date_from: null, date_to: null }, opts)).meetings ?? []) as MeetingInfo[]).find((x) => x.meeting_id === `M${m}`);
    const mb = await pick(seesBoth.email);
    check(
      `${seesBoth.name} sees both recordings of M${m}; shown ${prim} has no time, so time, weekday, end and duration come from copy ${copy} (${copyRef.date} ${copyRef.start}–${copyRef.end}, ${copyRef.durationMin} min), the tool from the shown recording`,
      !!mb && mb.date === copyRef.date && mb.weekday === copyRef.weekday && mb.start === copyRef.start && mb.end === copyRef.end && mb.duration_min === copyRef.durationMin &&
        mb.recorded_with === TOOL_TITLE[ref.rec.get(prim)!.tool],
      mb ?? "no meeting",
    );
    const mOnly = await pick(e2.email);
    check(
      `${e2.name} sees only primary ${prim}, which has no time, so M${m} has no date or time: the hidden copy's time is not used`,
      !!mOnly && mOnly.date === null && mOnly.start === undefined && mOnly.end === undefined && mOnly.weekday === undefined && mOnly.duration_min === undefined,
      mOnly ?? "no meeting",
    );
  } finally {
    await tx.query("ROLLBACK").catch(() => undefined);
    await tx.end().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Former employees and strangers

async function outsiderChecks(ref: Ref): Promise<void> {
  group = "former employee and stranger";
  const removed = ref.employees.filter((e) => e.removed);
  const people = [...removed.map((e) => ({ email: e.email, name: `${e.name} (former)` })), { email: "nobody@lumen.example", name: "unknown email" }];
  for (const p of people) {
    const f = await executeTool(p.email, "find_meetings", { query: null, date_from: null, date_to: null }, { archive: shared, limits: ALL });
    const fb = body(f) as { meetings_available?: number; found?: number };
    fake.sent.length = 0;
    const s = await executeTool(p.email, "search_transcripts", { question: "price export", words: ["price", "export", "the meeting"], meeting_ids: null }, { archive: shared });
    const sentToRerank = fake.sent.splice(0).flat().length;
    const sb = body(s) as unknown as SearchBody;
    const c = await executeTool(p.email, "collect_statements", COLLECT_ALL, { archive: shared, limits: ALL });
    const cb = body(c) as unknown as CollectBody;
    let opens = 0;
    for (const id of ref.meetingIds) {
      const o = await executeTool(p.email, "open_meeting", { meeting_id: `M${id}`, from_line: null }, { archive: shared });
      if (o.isError && o.content === meetingNotAvailableText(`M${id}`) && o.lines.length === 0) opens++;
    }
    check(
      `${p.name}: 0 meetings, search searches nothing and sends nothing to reranking, none of the ${ref.meetingIds.length} meetings opens (same response as a missing one), 0 statements`,
      fb.meetings_available === 0 && fb.found === 0 && sb.searched_meetings === 0 && s.lines.length === 0 && sentToRerank === 0 && opens === ref.meetingIds.length &&
        cb.meetings_in_selection === 0 && cb.matching_statements === 0 && c.lines.length === 0,
      { find: fb, searched: sb.searched_meetings, lines: s.lines.length, opens, collect: cb.meetings_in_selection },
    );
  }
  const list = await listChatPeople();
  check(
    `the "who is asking" list has ${ref.employees.filter((e) => !e.removed).length} active employees with groups and no former ones`,
    sameList(list.map((p) => p.id).sort((a, b) => a - b), ref.employees.filter((e) => !e.removed).map((e) => e.id)) && list.every((p) => Array.isArray(p.groups)),
    list.map((p) => p.name),
  );
  for (const r of removed) {
    const found = await findChatPerson(r.email);
    const before = claudeRequestsMade();
    let rejected: ChatInputError | null = null;
    try {
      await prepareTurn({ conversationId: null, person: r.email, message: "What did Acme say about pricing?" }, { source: "scenario" });
    } catch (e) {
      if (e instanceof ChatInputError) rejected = e;
    }
    check(`${r.name} (former): the server does not accept them as the asker, Claude is not called`, found === null && rejected?.code === "unknown_person" && claudeRequestsMade() === before, rejected?.message);
  }
  const byName = await findChatPerson("anna smith");
  check("a person is found by email and by full name, case-insensitively", byName?.email === "anna.smith@lumen.example");
}

// ---------------------------------------------------------------------------
// Meeting search: what is matched, ordering, limits

/** Reference meeting selection: an independent implementation of the rules in the tool description. */
type RefFilter = { query?: string[]; participants?: string[]; clients?: string[]; from?: string; to?: string };

async function refSelector(ref: Ref, refDb: ClientBase) {
  const companyNames = new Map<string, string[]>(
    (await refDb.query<{ name: string; names: string[] }>("SELECT name, array_prepend(name, alt_names) AS names FROM mm.companies")).rows.map((r) => [r.name, r.names]),
  );
  // A recording participant: the name in the meeting and the full name of the linked employee, contact or candidate.
  const people = new Map<number, { display: string; linked: string | null }[]>();
  for (const r of (
    await refDb.query<{ recording_id: string; display_name: string; linked: string | null }>(
      `SELECT p.recording_id, p.display_name, coalesce(e.full_name, k.full_name, ca.full_name) AS linked
         FROM mm.participants p
         LEFT JOIN mm.employees e ON e.id = p.employee_id
         LEFT JOIN mm.contacts k ON k.id = p.contact_id
         LEFT JOIN mm.candidates ca ON ca.id = p.candidate_id`,
    )
  ).rows) {
    const rec = Number(r.recording_id);
    people.set(rec, [...(people.get(rec) ?? []), { display: r.display_name, linked: r.linked }]);
  }
  const words = (x: string) => x.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const covers = (given: string, name: string) => {
    const g = words(given);
    const all = new Set(words(name));
    return g.length > 0 && g.every((w) => all.has(w));
  };
  const personOk = (rec: number, name: string) => (people.get(rec) ?? []).some((p) => covers(name, p.display) || (p.linked !== null && covers(name, p.linked)));
  const clientOk = (rec: number, name: string) => (ref.companiesOf.get(rec) ?? []).some((c) => (companyNames.get(c) ?? [c]).some((n) => covers(name, n)));
  const select = (vis: Iterable<VisibleMeeting>, f: RefFilter): number[] =>
    [...vis]
      .filter((v) => {
        const title = ref.rec.get(v.recordingId)!.title.toLowerCase();
        if (f.query && !f.query.some((w) => title.includes(w.toLowerCase()))) return false;
        if (f.participants && !f.participants.every((n) => personOk(v.recordingId, n))) return false;
        if (f.clients && !f.clients.every((n) => clientOk(v.recordingId, n))) return false;
        if (f.from || f.to) {
          const d = timeSource(ref, v)?.date ?? null;
          if (d === null || (f.from && d < f.from) || (f.to && d > f.to)) return false;
        }
        return true;
      })
      .map((v) => v.meetingId);
  return { select, people, companyNames, personOk, clientOk };
}

/** find_meetings parameters from a reference filter. */
const findInput = (f: RefFilter, page: number | null = null) => ({
  query: f.query ? f.query.join(" ") : null,
  participants: f.participants ?? null,
  clients: f.clients ?? null,
  date_from: f.from ?? null,
  date_to: f.to ?? null,
  page,
});

type FindBody = {
  found: number;
  shown: number;
  page: number;
  pages: number;
  next_page: number | null;
  meetings: (MeetingInfo & { matched?: string[] })[];
  note?: string;
  clients_matched?: { word: string; clients: string[] }[];
  participants_matched?: { word: string; people: string[] }[];
};

/** All find_meetings pages in a row (default limit): meetings in order and the page bodies. */
async function findAllPages(email: string, f: RefFilter, opts: RunOptions = { archive: shared }): Promise<{ ids: number[]; pages: FindBody[] }> {
  const pages: FindBody[] = [];
  for (let page = 1; page <= 100; page++) {
    const o = await executeTool(email, "find_meetings", findInput(f, page), opts);
    const b = body(o) as unknown as FindBody;
    pages.push(b);
    if (b.next_page === null || b.next_page === undefined) break;
  }
  return { ids: pages.flatMap((b) => (b.meetings ?? []).map((m) => num(m.meeting_id))), pages };
}

async function findChecks(ref: Ref, refDb: ClientBase): Promise<void> {
  group = "find_meetings: selection (title, people, clients, dates), ordering, found, pages";
  const byEmail = (prefix: string) => ref.employees.find((e) => e.email.startsWith(prefix))!;
  const anna = byEmail("anna.");
  const ivan = byEmail("ivan.");
  const victor = byEmail("victor.");
  const active = ref.employees.filter((e) => !e.removed);
  const visOf = new Map<number, Map<number, VisibleMeeting>>();
  for (const e of active) visOf.set(e.id, new Map((await visibleMeetings(refDb, e.id)).map((v) => [v.meetingId, v])));
  const vis = visOf.get(anna.id)!;
  const R = await refSelector(ref, refDb);

  // query matches only the shown recording's title.
  const acme = await executeTool(anna.email, "find_meetings", findInput({ query: ["Acme"] }), { archive: shared, limits: ALL });
  const acmeB = body(acme) as unknown as FindBody;
  const acmeIds = acme.meetings.map((m) => num(m.meeting_id));
  const expected = R.select(vis.values(), { query: ["Acme"] });
  check(
    `query "Acme" for Anna: exactly the meetings with Acme in the shown recording's title (${expected.length}); only the title matched; there is a hint to pass the client name in clients`,
    sameList(sortedNums(acmeIds), sortedNums(expected)) &&
      acmeB.meetings.every((m) => (m.matched ?? []).every((x) => x.endsWith("→ title"))) &&
      /pass the name in clients or participants/.test(acmeB.note ?? ""),
    { got: acmeIds, expected, note: acmeB.note },
  );

  // Client by link. Expected counts: Anna 5, Ivan 1, Victor 1.
  for (const [e, want] of [
    [anna, [32, 37, 41, 56, 61]],
    [ivan, [41]],
    [victor, [75]],
  ] as const) {
    const f: RefFilter = { clients: ["Acme"], from: "2025-01-01", to: "2025-12-31" };
    const o = await executeTool(e.email, "find_meetings", findInput(f), { archive: shared });
    const b = body(o) as unknown as FindBody;
    const ids = b.meetings.map((m) => num(m.meeting_id));
    const refIds = R.select(visOf.get(e.id)!.values(), f);
    check(
      `clients ["Acme"] in 2025 for ${e.name}: ${want.length} (${want.map((x) => `M${x}`).join(", ")}) by link; internal M73 with Acme in its title is excluded; found matches the reference`,
      sameList(sortedNums(ids), [...want]) && sameList(sortedNums(refIds), [...want]) && b.found === want.length && !ids.includes(73) &&
        b.meetings.every((m) => (m.matched ?? []).some((x) => x === "Acme → client Acme")),
      { ids, refIds, found: b.found },
    );
  }

  // Meetings linked to a client without the client in the title are found by the clients filter.
  const clientOnly: string[] = [];
  const clientBad: string[] = [];
  for (const e of active) {
    for (const v of visOf.get(e.id)!.values()) {
      const title = ref.rec.get(v.recordingId)!.title.toLowerCase();
      for (const c of ref.companiesOf.get(v.recordingId) ?? []) {
        const word = c.split(" ")[0];
        if (title.includes(word.toLowerCase())) continue;
        clientOnly.push(`${e.name}: M${v.meetingId} — ${c}`);
        const o = await executeTool(e.email, "find_meetings", findInput({ clients: [word] }), { archive: shared, limits: ALL });
        const m = ((body(o).meetings ?? []) as (MeetingInfo & { matched?: string[] })[]).find((x) => x.meeting_id === `M${v.meetingId}`);
        if (!m?.matched?.some((x) => x.includes(`client ${c}`))) clientBad.push(`${e.name}: clients ["${word}"] did not find M${v.meetingId}`);
      }
    }
  }
  check(`a meeting linked to a client is found by the clients filter even without the client in the title (${clientOnly.length} pairs)`, clientOnly.length > 0 && clientBad.length === 0, clientBad);

  const tide = await executeTool(anna.email, "find_meetings", findInput({ clients: ["Tidemark"] }), { archive: shared });
  const tb = body(tide) as unknown as FindBody;
  check(
    "a name matching two clients (\"Tidemark\") returns meetings of both and names both",
    sameList(tb.clients_matched?.[0]?.clients ?? [], ["Tidemark Clinics", "Tidemark Freight"]) &&
      new Set(tb.meetings.flatMap((m) => m.clients)).size >= 2 &&
      sameList(sortedNums(tb.meetings.map((m) => num(m.meeting_id))), sortedNums(R.select(vis.values(), { clients: ["Tidemark"] }))) &&
      /2 different clients/.test(tb.note ?? ""),
    tide.content.slice(0, 600),
  );

  const two = await executeTool(anna.email, "find_meetings", findInput({ query: ["Acme", "pricing"] }), { archive: shared, limits: ALL });
  const tm = (body(two).meetings ?? []) as (MeetingInfo & { matched?: string[] })[];
  const keys = tm.map((m) => [m.matched?.length ?? 0, m.date ?? ""] as const);
  const ordered = keys.every((k, i) => i === 0 || keys[i - 1][0] > k[0] || (keys[i - 1][0] === k[0] && keys[i - 1][1] >= k[1]));
  check("ordering: meetings whose title matched more distinct words first, then newest", ordered && (tm[0]?.matched?.length ?? 0) === 2, keys);

  const allAcme = await executeTool(anna.email, "find_meetings", findInput({ clients: ["Acme"] }), { archive: shared, limits: ALL });
  const dated = await executeTool(anna.email, "find_meetings", findInput({ clients: ["Acme"], from: "2025-01-01", to: "2025-12-31" }), { archive: shared, limits: ALL });
  check(
    "date filter: all dates within bounds; the count is those of the undated selection that fall within bounds",
    dated.meetings.every((m) => m.date !== null && m.date >= "2025-01-01" && m.date <= "2025-12-31") &&
      dated.meetings.length === allAcme.meetings.filter((m) => m.date !== null && m.date >= "2025-01-01" && m.date <= "2025-12-31").length,
    dated.content.slice(0, 300),
  );

  // People by whole words of the name.
  const nameBad: string[] = [];
  let namePairs = 0;
  for (const e of active) {
    for (const name of ["Anna", "Anna Smith", "Laura", "Victor Hale", "Hanna"]) {
      const { ids, pages } = await findAllPages(e.email, { participants: [name] });
      const want = R.select(visOf.get(e.id)!.values(), { participants: [name] });
      namePairs++;
      if (!sameList(sortedNums(ids), sortedNums(want))) nameBad.push(`${e.name} "${name}": ${ids.length} meetings, reference ${want.length}`);
      const matched = pages.flatMap((b) => b.meetings.flatMap((m) => m.matched ?? []));
      if (name.startsWith("Anna") && matched.some((x) => /Hannah|Hanna\b/.test(x))) nameBad.push(`${e.name} "${name}": matched Hannah or Hanna`);
      if (name === "Hanna" && matched.some((x) => /Hannah/.test(x))) nameBad.push(`${e.name} "Hanna": matched Hannah`);
      if (name === "Victor Hale" && ids.includes(86)) nameBad.push(`${e.name} "Victor Hale": M86 shown`);
      if (ids.some((m) => !visOf.get(e.id)!.has(m))) nameBad.push(`${e.name} "${name}": a meeting hidden from the person`);
    }
  }
  const annaAll = await findAllPages(anna.email, { participants: ["Anna"] });
  check(
    `participants by whole words of the name (${namePairs} person × name pairs: Anna, Anna Smith, Laura, Victor Hale, Hanna): exactly the reference meetings; "Anna" does not find Hannah Klein or Hanna Lund; "Victor Hale" does not return M86`,
    nameBad.length === 0 && annaAll.ids.length > 0,
    nameBad,
  );
  const laura = await executeTool(anna.email, "find_meetings", findInput({ participants: ["Laura"] }), { archive: shared });
  check(
    "a participant match is labelled as a participant (\"Laura → participant …\")",
    laura.meetings.length > 0 && ((body(laura).meetings ?? []) as { matched?: string[] }[]).every((m) => m.matched?.some((x) => /^Laura → participant /.test(x))),
    laura.content.slice(0, 300),
  );
  const both = await executeTool(anna.email, "find_meetings", findInput({ participants: ["Laura", "Tom"], clients: ["Acme"] }), { archive: shared, limits: ALL });
  check(
    "filters combine: participants [Laura, Tom] and clients [Acme] give meetings with both people and linked to Acme",
    sameList(sortedNums(both.meetings.map((m) => num(m.meeting_id))), sortedNums(R.select(vis.values(), { participants: ["Laura", "Tom"], clients: ["Acme"] }))) && both.meetings.length > 0,
    both.content.slice(0, 300),
  );

  // found is the exact database count; pages of 20 without duplicates or gaps.
  group = "find_meetings: found and pages";
  const filters: RefFilter[] = [{}, { clients: ["Acme"] }, { participants: ["Anna"] }, { query: ["review"] }, { from: "2025-01-01", to: "2025-12-31" }, { clients: ["Acme"], from: "2026-01-01" }];
  const foundBad: string[] = [];
  for (const e of active) {
    for (const f of filters) {
      const o = await executeTool(e.email, "find_meetings", findInput(f), { archive: shared });
      const b = body(o) as unknown as FindBody;
      const want = R.select(visOf.get(e.id)!.values(), f).length;
      if (b.found !== want || b.pages !== Math.ceil(want / TOOL_LIMITS.meetings) || b.shown !== Math.min(want, TOOL_LIMITS.meetings)) {
        foundBad.push(`${e.name} ${JSON.stringify(f)}: found ${b.found}, pages ${b.pages}, shown ${b.shown}; reference ${want}`);
      }
    }
  }
  check(`found is the exact meeting count in the database, with pages and shown derived from it (${active.length} people × ${filters.length} filters)`, foundBad.length === 0, foundBad.slice(0, 10));
  check(`page size is ${TOOL_LIMITS.meetings} meetings`, TOOL_LIMITS.meetings === 20);

  // Three people: the two with the most meetings, and Ivan with partial access (M1 is visible to his Acme colleagues, not to him).
  // A meeting visible through only one of two recordings is covered by the "two recordings" check (rolled-back transaction).
  const bySize = [...active].sort((a, b) => visOf.get(b.id)!.size - visOf.get(a.id)!.size);
  const trio = [bySize[0], bySize[1], ...(bySize.slice(0, 2).some((e) => e.id === ivan.id) ? [bySize[2]] : [ivan])];
  const allMeetings = new Set([...ref.rec.values()].map((r) => r.meetingId)).size;
  const pageBad: string[] = [];
  for (const e of trio) {
    const visE = visOf.get(e.id)!;
    for (const f of [{}, { participants: [e.name.split(" ")[0]] }] as RefFilter[]) {
      const { ids, pages } = await findAllPages(e.email, f);
      const want = R.select(visE.values(), f);
      const dup = ids.length - new Set(ids).size;
      if (dup > 0) pageBad.push(`${e.name} ${JSON.stringify(f)}: ${dup} duplicates`);
      if (!sameList(sortedNums(ids), sortedNums(want))) pageBad.push(`${e.name} ${JSON.stringify(f)}: pages gave ${ids.length}, reference ${want.length}`);
      if (pages.length !== Math.max(1, Math.ceil(want.length / TOOL_LIMITS.meetings))) pageBad.push(`${e.name}: ${pages.length} pages`);
      if (pages.some((b, i) => b.page !== i + 1 || b.meetings.length > TOOL_LIMITS.meetings || (i < pages.length - 1 && !/Call again with the same parameters and page/.test(b.note ?? "")))) {
        pageBad.push(`${e.name}: page number, size or note`);
      }
      const keys = pages.flatMap((b) => b.meetings.map((m) => m.date ?? ""));
      if (f.participants === undefined && !keys.every((k, i) => i === 0 || keys[i - 1] >= k || k === "")) pageBad.push(`${e.name}: ordering broken across pages`);
    }
  }
  const beyond = await executeTool(anna.email, "find_meetings", findInput({}, 99), { archive: shared });
  const bb = body(beyond) as unknown as FindBody;
  check(
    `pages of ${TOOL_LIMITS.meetings}: all pages together give exactly the reference meetings, no duplicates or gaps, with no filter and filtered by one's own name (${trio.map((e) => `${e.name}: ${visOf.get(e.id)!.size} of ${allMeetings}`).join(", ")}); a page past the end is empty with a note`,
    pageBad.length === 0 && trio.length === 3 && !visOf.get(ivan.id)!.has(1) && trio.every((e) => visOf.get(e.id)!.size < allMeetings) && trio.some((e) => visOf.get(e.id)!.size > TOOL_LIMITS.meetings) &&
      bb.meetings.length === 0 && bb.found === vis.size && /page 99 is empty/.test(bb.note ?? ""),
    pageBad,
  );
  const few = await executeTool(anna.email, "find_meetings", findInput({}), { archive: shared, limits: { meetings: 3 } });
  const fb = body(few) as unknown as FindBody & { meetings_available?: number };
  check(
    "a smaller page: 3 of all, found is the total, note \"page 1 of …\" and next_page 2, newest first",
    fb.shown === 3 && fb.found === vis.size && fb.meetings_available === vis.size && fb.next_page === 2 && /This is page 1 of \d+: meetings 1–3 of/.test(fb.note ?? "") &&
      sameList(few.meetings.map((m) => m.date ?? ""), [...few.meetings.map((m) => m.date ?? "")].sort().reverse()),
    few.content.slice(0, 300),
  );

  // A name that occurs only in meetings hidden from the person behaves like a non-existent one.
  group = "find_meetings: hidden meetings are not exposed through filters";
  const closedOnly = (e: { id: number }) => {
    const visE = visOf.get(e.id)!;
    const shownRecs = new Set([...visE.values()].flatMap((v) => v.recordingIds));
    const seen = new Map<string, boolean>();
    for (const [rec, list] of R.people) {
      for (const p of list) {
        const name = p.linked ?? p.display;
        if (!/^[A-Z][a-z]+ [A-Z][a-z]+$/.test(name)) continue;
        seen.set(name, (seen.get(name) ?? false) || shownRecs.has(rec));
      }
    }
    const person = [...seen].find(([name, open]) => !open && ![...visE.values()].some((v) => R.personOk(v.recordingId, name)))?.[0];
    const client = [...R.companyNames.keys()].find((c) => ![...visE.values()].some((v) => R.clientOk(v.recordingId, c)) && [...ref.companiesOf.values()].some((l) => l.includes(c)));
    return { person, client };
  };
  const leakBad: string[] = [];
  let leakPairs = 0;
  const same = (a: string, b: string, x: string, y: string) => a.split(x).join("<NAME>") === b.split(y).join("<NAME>");
  for (const e of [anna, ivan, victor]) {
    const { person, client } = closedOnly(e);
    if (person) {
      leakPairs++;
      for (const tool of ["find_meetings", "collect_statements"] as const) {
        const input = (n: string) => (tool === "find_meetings" ? findInput({ participants: [n] }) : { ...COLLECT_ALL, participants: [n] });
        const a = await executeTool(e.email, tool, input(person), { archive: shared });
        const b = await executeTool(e.email, tool, input("Zorvan Quillby"), { archive: shared });
        if (!same(a.content, b.content, person, "Zorvan Quillby")) leakBad.push(`${e.name} ${tool}: "${person}" ≠ non-existent name`);
      }
    }
    if (client) {
      leakPairs++;
      for (const tool of ["find_meetings", "collect_statements"] as const) {
        const input = (n: string) => (tool === "find_meetings" ? findInput({ clients: [n] }) : { ...COLLECT_ALL, clients: [n] });
        const a = await executeTool(e.email, tool, input(client), { archive: shared });
        const b = await executeTool(e.email, tool, input("Zorvanex"), { archive: shared });
        if (!same(a.content, b.content, client, "Zorvanex")) leakBad.push(`${e.name} ${tool}: client "${client}" ≠ non-existent`);
      }
    }
    const mine = await executeTool(e.email, "find_meetings", findInput({ participants: ["Anna"] }), { archive: shared, limits: ALL });
    const pm = (body(mine) as unknown as FindBody).participants_matched ?? [];
    const visE = visOf.get(e.id)!;
    for (const x of pm) for (const name of x.people) if (![...visE.values()].some((v) => R.personOk(v.recordingId, name))) leakBad.push(`${e.name}: participants_matched names ${name} from hidden meetings`);
  }
  check(
    `a person or client name that occurs only in hidden meetings gives the same find_meetings and collect_statements response as a non-existent one (${leakPairs} pairs); participants_matched only names people from visible meetings`,
    leakBad.length === 0 && leakPairs >= 3,
    leakBad,
  );
}

// ---------------------------------------------------------------------------
// Line search: word forms, phrases, ordering, limits, neighbours, "who"

async function searchChecks(ref: Ref, refDb: ClientBase): Promise<void> {
  group = "search_transcripts: words, meaning, reranking, ordering, coverage, fallback";
  const email = (prefix: string) => ref.employees.find((e) => e.email.startsWith(prefix))!;
  const anna = email("anna.");
  const ivan = email("ivan.");
  const visAnna = new Map((await visibleMeetings(refDb, anna.id)).map((v) => [v.meetingId, v]));
  const visIvan = new Map((await visibleMeetings(refDb, ivan.id)).map((v) => [v.meetingId, v]));
  const search = (who: string, question: string, words: string[] | null, ids: string[] | null = null, limits?: Partial<typeof TOOL_LIMITS>) =>
    executeTool(who, "search_transcripts", { question, words, meeting_ids: ids }, { archive: shared, ...(limits ? { limits } : {}) });
  /** Words only: the vector service is "unavailable". */
  const wordsOnly = async <T>(f: () => Promise<T>): Promise<T> => {
    fake.fail.embed = true;
    try {
      return await f();
    } finally {
      fake.fail.embed = false;
    }
  };

  const prices = await wordsOnly(() => search(anna.email, "prices", ["prices"]));
  check("word forms (words only): \"prices\" finds fragments with \"price\" and \"pricing\"", prices.lines.some((l) => /\bprice\b/i.test(l.text)) && prices.lines.some((l) => /\bpricing\b/i.test(l.text)), prices.content.slice(0, 300));
  const ru = await wordsOnly(() => search(ivan.email, "выгрузки", ["выгрузки"]));
  check("Russian word forms: \"выгрузки\" finds \"выгрузка\" and \"выгрузку\"", ru.lines.some((l) => /выгрузка/i.test(l.text)) && ru.lines.some((l) => /выгрузку/i.test(l.text)), ru.content.slice(0, 300));
  const enOnly = await wordsOnly(() => search(ivan.email, "incident export", ["incident", "export"]));
  const enb = body(enOnly) as unknown as SearchBody;
  const ruCount = enb.searched_meetings_by_language?.ru ?? 0;
  const enFull = body(await search(ivan.email, "incident export", ["incident", "export"])) as unknown as SearchBody;
  check(
    `coverage by language: the per-language sum equals searched_meetings; with words only, Latin-script words and ${ruCount} Russian meetings there is a hint to add Russian words; with meaning search there is no hint`,
    Object.values(enb.searched_meetings_by_language ?? {}).reduce((n, c) => n + c, 0) === enb.searched_meetings &&
      ruCount > 0 && new RegExp(`${ruCount} of the searched meetings are held in Russian`).test(enb.note ?? "") && !/held in Russian/.test(enFull.note ?? ""),
    { words: enb.note, full: enFull.note },
  );
  // The tool adds the question's words to words ("single" on its own), so the phrase is
  // checked at the archive level: words only, without question words.
  const phrase = await wordsOnly(() => shared.searchTranscripts(anna.email, { question: "single sign-on", words: ["single sign-on"], meetingIds: null, limit: TOOL_LIMITS.fragments }));
  check(
    "a phrase matches only as a whole (archive, words only): every passage contains \"single sign-on\"",
    phrase.groups.length > 0 && phrase.groups.every((g) => g.passages.every((p) => p.lines.some((l) => /single sign-on/i.test(l.text)))),
    phrase.groups.slice(0, 2).map((g) => ({ meeting: g.meeting.meeting_id, passages: g.passages.map((p) => p.lines.map((l) => l.n)) })),
  );
  const part = await wordsOnly(() => search(anna.email, "pric", ["pric"]));
  check("part of a word (\"pric\") does not match, as the description says", part.lines.length === 0 && /parts of words do not match/.test(CHAT_TOOLS[1].description ?? ""), part.content.slice(0, 200));

  fake.sent.length = 0;
  const big = await search(anna.email, "What did Acme say about price, pricing, discounts and budget?", ["price", "pricing", "discount", "budget"]);
  const bb = body(big) as unknown as SearchBody;
  const problems = searchProblems(ref, visAnna, big, TOOL_LIMITS.fragments);
  const sentDocs = fake.sent.flat().length;
  check(
    `coverage and queue: shown ${bb.shown_fragments} of ${bb.candidates.fragments} candidates in ${bb.candidates.meetings} meetings; other meetings in more_candidates_in; at most ${PER_MEETING_FIRST} from one meeting at first; ${sentDocs} sent to reranking (at most ${SEARCH_SETTINGS.rerankDepth})`,
    problems.length === 0 && bb.shown_fragments === TOOL_LIMITS.fragments && (bb.more_candidates_in?.length ?? 0) > 0 && sentDocs > 0 && sentDocs <= SEARCH_SETTINGS.rerankDepth &&
      bb.search === "words, meaning and ranking" && bb.meetings.every((g) => g.passages.every((p) => p.relevance !== undefined)),
    problems.length ? problems : bb.search,
  );
  info(`fragment search: ${bb.shown_fragments} fragments, ${big.lines.length} lines, ${big.content.length} response characters (about ${Math.round(big.content.length / 2.5)} tokens)`);
  check("turn summary: search mode, step timings, Voyage tokens", big.summary?.search?.mode === "words_meaning_rerank" && typeof big.summary.search.dbMs === "number", big.summary?.search);

  const oneId = bb.meetings.find((g) => g.candidates > PER_MEETING_FIRST)?.meeting_id;
  if (oneId) {
    const one = await search(anna.email, "price, pricing, discount, budget", ["price", "pricing", "discount", "budget"], [oneId]);
    const ob = body(one) as unknown as SearchBody;
    check(`one meeting in meeting_ids: its candidates are shown up to the limit (${oneId}: ${ob.shown_fragments} of ${ob.candidates.fragments})`, ob.shown_fragments === Math.min(ob.candidates.fragments, TOOL_LIMITS.fragments) && ob.meetings.every((g) => g.meeting_id === oneId) && searchProblems(ref, visAnna, one, TOOL_LIMITS.fragments).length === 0, ob.note ?? ob.shown_fragments);
  }
  const small = await search(anna.email, "price", ["price"], null, { fragments: 5 });
  check("a reduced fragment limit (5) is respected, note \"Showing 5 of …\"", searchProblems(ref, visAnna, small, 5).length === 0 && /Showing 5 of/.test((body(small) as { note?: string }).note ?? ""), small.content.slice(0, 300));

  const notAvail = await search(anna.email, "price", ["price"], ["M1", "M999999"]);
  const nb = body(notAvail) as unknown as SearchBody;
  check("an id not among the available meetings is named in the note; the search runs over the rest", nb.searched_meetings === 1 && /There is no meeting M999999 among the meetings available to this user/.test(nb.note ?? ""), nb.note);
  const empty = await wordsOnly(() => search(anna.email, "blockchain", ["blockchain"]));
  const eb = body(empty) as unknown as SearchBody;
  check("an empty word search returns an explicit text: which words and where", eb.shown_fragments === 0 && /blockchain/.test(eb.note ?? "") && new RegExp(`all ${visAnna.size} meetings available to this user`).test(eb.note ?? ""), eb.note);

  // Fallback: the service is unavailable, so the search uses words only and the tool says so.
  fake.sent.length = 0;
  const down = await wordsOnly(() => search(anna.email, "What discount did Acme get?", ["discount"]));
  const db1 = body(down) as unknown as SearchBody;
  check(
    "vector service unavailable: words-only search, no reranking; the response says meaning and reranking did not work and what to add",
    !down.isError && db1.search.startsWith("words only") && /Search by meaning and ranking were not available/.test(db1.note ?? "") && /synonyms and translations/.test(db1.note ?? "") &&
      down.lines.length > 0 && fake.sent.length === 0 && down.summary?.search?.mode === "words_only" && searchProblems(ref, visAnna, down, TOOL_LIMITS.fragments).length === 0,
    { search: db1.search, note: db1.note },
  );
  fake.fail.rerank = true;
  let noRank: ToolOutcome;
  try {
    noRank = await search(anna.email, "What discount did Acme get?", ["discount"]);
  } finally {
    fake.fail.rerank = false;
  }
  const nr = body(noRank) as unknown as SearchBody;
  check(
    "reranking unavailable: ordering by words and meaning (RRF), no relevance, and the response says so",
    !noRank.isError && nr.search.startsWith("words and meaning, without ranking") && /Ranking was not available/.test(nr.note ?? "") &&
      nr.meetings.every((g) => g.passages.every((p) => p.relevance === undefined)) && searchProblems(ref, visAnna, noRank, TOOL_LIMITS.fragments).length === 0,
    { search: nr.search, note: nr.note },
  );
  fake.sent.length = 0;

  // The HNSW index path (many fragments): the same access rules.
  const exactMax = SEARCH_SETTINGS.exactVectorMax;
  SEARCH_SETTINGS.exactVectorMax = 0;
  try {
    const viaIndex = await shared.searchTranscripts(anna.email, { question: "budget for next year", words: [], meetingIds: null, limit: TOOL_LIMITS.fragments });
    const exact = SEARCH_SETTINGS.exactVectorMax;
    check(
      `meaning candidates through the HNSW index (exact-scan threshold ${exact}): ${viaIndex.ranked.length} candidates, all from shown recordings of visible meetings`,
      viaIndex.ranked.length > 0 && viaIndex.ranked.every((r) => visAnna.get(r.meetingId)?.recordingId === r.recordingId) && rerankLeaks(visAnna).bad.length === 0,
      viaIndex.ranked.slice(0, 3),
    );
  } finally {
    SEARCH_SETTINGS.exactVectorMax = exactMax;
  }

  // Stale fragments: a line is edited in a transaction, so the meeting goes to
  // meetings_not_indexed and its fragments are neither searched nor reranked.
  {
    const tx = createDbClient();
    await tx.connect();
    await tx.query("BEGIN");
    try {
      const txArchive = createMmArchive(async (fn) => fn(tx), fake);
      const target = [...visAnna.values()].find((v) => ref.companiesOf.get(v.recordingId)?.includes("Acme"))!;
      await tx.query("UPDATE mm.turns SET text = text || ' (edit)' WHERE id = $1", [ref.turnsOf.get(target.recordingId)![0]]);
      fake.sent.length = 0;
      const st = await executeTool(anna.email, "search_transcripts", { question: "price and discount for Acme", words: ["price", "discount"], meeting_ids: null }, { archive: txArchive });
      const sb = body(st) as unknown as SearchBody;
      const id = `M${target.meetingId}`;
      check(
        `stale fragments (line ${id} edited in a rolled-back transaction): the meeting is in meetings_not_indexed, its fragments are neither searched nor reranked`,
        (sb.meetings_not_indexed ?? []).some((m) => m.meeting_id === id) &&
          !sb.meetings.some((g) => g.meeting_id === id) &&
          !(sb.more_candidates_in ?? []).some((m) => m.meeting_id === id) &&
          fake.sent.flat().every((d) => !docRecs.get(d)?.has(target.recordingId)) &&
          /no up-to-date fragments/.test(sb.note ?? ""),
        { notIndexed: sb.meetings_not_indexed, note: sb.note },
      );
      fake.sent.length = 0;
    } finally {
      await tx.query("ROLLBACK").catch(() => undefined);
      await tx.end().catch(() => undefined);
    }
  }

  // Who is speaking, on known people.
  const m1 = await executeTool(anna.email, "open_meeting", { meeting_id: "M1", from_line: null }, { archive: shared });
  const who = new Map(m1.lines.map((l) => [l.speaker, l.who]));
  check("who is speaking: Anna Smith is employee, Tom Reed is client: Acme (M1)", who.get("Anna Smith") === "employee" && who.get("Tom Reed") === "client: Acme", [...who]);
  const allWho = new Set<string>();
  for (const v of visIvan.values()) for (const w of ref.whoOf.get(v.recordingId)?.values() ?? []) for (const x of w) allWho.add(x);
  info(`affiliations seen by Ivan: ${[...allWho].join(", ")}`);
  const domainPeople = [...ref.rec.keys()].filter((r) => ref.whoOf.get(r)?.get("Mark Davis")?.has("client: Acme"));
  check("a participant without a CRM record but with an email on the client's domain (Mark Davis) is client: Acme", domainPeople.length > 0, domainPeople);

  // Reading a meeting page by page.
  const longest = [...visAnna.values()].sort((a, b) => (ref.turnsOf.get(b.recordingId)?.length ?? 0) - (ref.turnsOf.get(a.recordingId)?.length ?? 0))[0];
  const ids: number[] = [];
  let from: number | null = null;
  let pages = 0;
  let last = "";
  while (pages < 50) {
    const o = await executeTool(anna.email, "open_meeting", { meeting_id: `M${longest.meetingId}`, from_line: from }, { archive: shared });
    pages++;
    const ob = body(o) as { range?: string };
    ids.push(...o.lines.map((l) => num(l.id)));
    last = ob.range ?? "";
    const m = /from_line (\d+)/.exec(last);
    if (!m) break;
    from = Number(m[1]);
  }
  check(
    `paging through M${longest.meetingId} by ${TOOL_LIMITS.meetingLines}: ${pages} pages, all ${ref.turnsOf.get(longest.recordingId)!.length} lines in order, ending with "the end of the meeting"`,
    sameList(ids, ref.turnsOf.get(longest.recordingId)!) && /end of the meeting|whole meeting/.test(last),
    { pages, got: ids.length, last },
  );
  const after = await executeTool(anna.email, "open_meeting", { meeting_id: "M1", from_line: 5000 }, { archive: shared });
  check("open_meeting from a position past the end: no lines, and it says how many the meeting has", !after.isError && after.lines.length === 0 && /there are none from position 5000/.test(after.content), after.content.slice(0, 200));
}

// ---------------------------------------------------------------------------
// collect_statements: meeting selection, pages, stale summary, input

async function collectChecks(ref: Ref, refDb: ClientBase): Promise<void> {
  group = "collect_statements: meeting selection, pages, stale summary";
  const ANNA = "anna.smith@lumen.example";
  const anna = ref.employees.find((e) => e.email === ANNA)!;
  const visAnna = new Map((await visibleMeetings(refDb, anna.id)).map((v) => [v.meetingId, v]));

  // Meeting selection is the same as find_meetings (without a limit) and matches the reference.
  const R = await refSelector(ref, refDb);
  const sel: string[] = [];
  const selFilters: RefFilter[] = [
    { clients: ["Acme"] },
    { clients: ["Acme"], from: "2024-01-01" },
    { clients: ["Tidemark"] },
    { participants: ["Laura"] },
    { participants: ["Anna"], clients: ["Acme"], from: "2025-01-01", to: "2025-12-31" },
    { query: ["Acme"] },
    { from: "2025-01-01", to: "2025-12-31" },
    { clients: ["Globex"], from: "2026-12-01" },
  ];
  for (const flt of selFilters) {
    const input = findInput(flt);
    const f = await executeTool(ANNA, "find_meetings", input, { archive: shared, limits: ALL });
    const c = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, ...input, page: null }, { archive: shared, limits: ALL });
    const fb = body(f) as { found?: number; undated_left_out?: number; meetings?: MeetingInfo[] };
    const cb = body(c) as unknown as CollectBody;
    const fromFind = new Set((fb.meetings ?? []).map((m) => m.meeting_id));
    const fromCollect = new Set([...cb.meetings.map((g) => g.meeting_id), ...(cb.meetings_without_summary ?? []).map((m) => m.meeting_id)]);
    const want = new Set(R.select(visAnna.values(), flt).map((m) => `M${m}`));
    if (cb.meetings_in_selection !== fb.found || (cb.undated_left_out ?? 0) !== (fb.undated_left_out ?? 0) || fromCollect.size !== fromFind.size || [...fromCollect].some((m) => !fromFind.has(m))) {
      sel.push(`${JSON.stringify(flt)}: collect ${cb.meetings_in_selection}, find ${fb.found}`);
    }
    if (fromCollect.size !== want.size || [...want].some((m) => !fromCollect.has(m))) sel.push(`${JSON.stringify(flt)}: collect ${fromCollect.size}, reference ${want.size}`);
    sel.push(...collectProblems(ref, visAnna, c, () => true).map((x) => `${JSON.stringify(flt)}: ${x}`));
  }
  check(`meeting selection is the same as find_meetings and matches the reference (${selFilters.length} filters: client, dates, ambiguous client name, participant, all combined, title word, empty result); undated_left_out matches`, sel.length === 0, sel);

  // Ordering: meetings by date, oldest first; within a meeting by position.
  const acme = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, clients: ["Acme"] }, { archive: shared, limits: ALL });
  const ab = body(acme) as unknown as CollectBody;
  const dates = ab.meetings.map((g) => g.date ?? "9999");
  const ordered = sameList(dates, [...dates].sort()) && ab.meetings.every((g) => {
    const ns = g.statements.map((st) => st.lines[0]?.n ?? 0);
    return sameList(ns, [...ns].sort((x, y) => x - y));
  });
  check(`ordering: meetings by date, oldest first; statements by position within a meeting (client Acme, ${ab.meetings.length} meetings)`, ordered, dates);

  // Pages with default limits: everything, without duplicates or gaps.
  const pagesSeen: string[] = [];
  const keys = new Set<string>();
  let page = 1;
  let pages = 0;
  const pageBad: string[] = [];
  let lastMeetingOfPage: string | null = null;
  for (; page <= 20; page++) {
    const o = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, clients: ["Acme"], page }, { archive: shared });
    const b = body(o) as unknown as CollectBody;
    pages = b.pages;
    if (b.shown_statements > TOOL_LIMITS.statements || b.meetings.length > TOOL_LIMITS.statementMeetings) pageBad.push(`page ${page}: ${b.shown_statements} statements, ${b.meetings.length} meetings`);
    for (const g of b.meetings) {
      // A meeting is split across pages only if it does not fit on one.
      if (g.shown < g.matching && g.matching <= TOOL_LIMITS.statements) pageBad.push(`page ${page}: ${g.meeting_id} split (${g.shown} of ${g.matching})`);
      for (const st of g.statements) {
        const k = `${g.meeting_id}:${st.lines[0]?.id}:${st.gist}`;
        if (keys.has(k)) pageBad.push(`duplicate ${k}`);
        keys.add(k);
      }
    }
    if (b.meetings[0] && b.meetings[0].meeting_id === lastMeetingOfPage && b.meetings[0].matching <= TOOL_LIMITS.statements) pageBad.push(`meeting ${lastMeetingOfPage} on two pages`);
    lastMeetingOfPage = b.meetings[b.meetings.length - 1]?.meeting_id ?? null;
    pagesSeen.push(`${page}: ${b.shown_statements}`);
    if (b.next_page === null) break;
    if (b.next_page !== page + 1 || !/page \d+ of \d+/.test(b.note ?? "")) pageBad.push(`page ${page}: next_page ${b.next_page}, note "${b.note}"`);
  }
  const beyond = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, clients: ["Acme"], page: pages + 1 }, { archive: shared });
  const beyondB = body(beyond) as unknown as CollectBody;
  check(
    `pages of ${TOOL_LIMITS.statements} statements and ${TOOL_LIMITS.statementMeetings} meetings (client Acme, no row filter: ${ab.matching_statements} statements, ${pages} pages: ${pagesSeen.join(", ")}): all together, no duplicates; a meeting is not split unless needed; past the last page, empty with a note`,
    pageBad.length === 0 && keys.size === ab.matching_statements && pages > 1 && page === pages && beyondB.meetings.length === 0 && /only \d+ page/.test(beyondB.note ?? ""),
    pageBad.length ? pageBad : { keys: keys.size, total: ab.matching_statements, pages, beyond: beyondB.note },
  );

  // A question about Acme pricing since 2024: one call with default limits; meeting count per the reference (client link).
  const MONEY = ["price_level", "discounts", "payment_billing", "contract_renewal", "client_budget"];
  const acme2024 = R.select(visAnna.values(), { clients: ["Acme"], from: "2024-01-01" }).length;
  const q01 = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, clients: ["Acme"], date_from: "2024-01-01", topics: MONEY, words: ["price", "pricing", "discount"] }, { archive: shared });
  const qb = body(q01) as unknown as CollectBody;
  check(`Acme pricing since 2024: ${qb.meetings_in_selection} meetings (reference ${acme2024}), ${qb.matching_statements} statements on one page with default limits`, qb.meetings_in_selection === acme2024 && qb.pages === 1 && qb.next_page === null && qb.shown_statements === qb.matching_statements, { sel: qb.meetings_in_selection, total: qb.matching_statements, pages: qb.pages });
  info(`Acme pricing since 2024: ${qb.matching_statements} statements in ${qb.meetings_with_matches} meetings, ${q01.content.length} response characters`);

  // Stale summary: a line is edited in a transaction, so the meeting moves to
  // meetings_without_summary and its statements are not shown.
  const tx = createDbClient();
  await tx.connect();
  await tx.query("BEGIN");
  try {
    const txArchive = createMmArchive(async (fn) => fn(tx), fake);
    const target = [...visAnna.values()].find((v) => (ref.statementsOf.get(v.recordingId) ?? []).length > 0 && ref.companiesOf.get(v.recordingId)?.includes("Acme"))!;
    const before = body(await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, clients: ["Acme"] }, { archive: txArchive, limits: ALL })) as unknown as CollectBody;
    const turnId = ref.turnsOf.get(target.recordingId)![0];
    await tx.query("UPDATE mm.turns SET text = text || ' (edit)' WHERE id = $1", [turnId]);
    const after = body(await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, clients: ["Acme"] }, { archive: txArchive, limits: ALL })) as unknown as CollectBody;
    const id = `M${target.meetingId}`;
    const own = ref.statementsOf.get(target.recordingId)!.length;
    check(
      `stale summary (line ${id} edited in a rolled-back transaction): the meeting is in meetings_without_summary, its ${own} statements are not shown, the rest are unchanged`,
      before.meetings.some((g) => g.meeting_id === id) &&
        !after.meetings.some((g) => g.meeting_id === id) &&
        (after.meetings_without_summary ?? []).some((m) => m.meeting_id === id) &&
        after.meetings_with_summary === before.meetings_with_summary - 1 &&
        after.meetings_in_selection === before.meetings_in_selection &&
        after.matching_statements === before.matching_statements - own &&
        /no summary/.test(after.note ?? ""),
      { before: before.meetings_with_summary, after: after.meetings_with_summary, note: after.note },
    );
  } finally {
    await tx.query("ROLLBACK").catch(() => undefined);
    await tx.end().catch(() => undefined);
  }

  group = "collect_statements: input";
  const c1 = counting(shared);
  const badTopic = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, topics: ["pricing_strategy_xyz"] }, c1.wrap);
  check("an unknown topic gives is_error with the topic list, and nothing is collected", badTopic.isError && /Unknown topic/.test(badTopic.content) && /price_level/.test(badTopic.content) && c1.calls() === 0, badTopic.content.slice(0, 300));
  const fuzzy = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, query: "Acme", topics: ["Price-Level", "discount"] }, { archive: shared });
  check("topics \"Price-Level\", \"discount\" are accepted as price_level, discounts", !fuzzy.isError && sameList((fuzzy.params?.topics as string[]) ?? [], ["price_level", "discounts"]), fuzzy.content.slice(0, 200));
  const c2 = counting(shared);
  const onlyStop = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, words: ["the", "of"] }, c2.wrap);
  check("only stop words and no topics gives an explicit text, and nothing is collected", onlyStop.isError && c2.calls() === 0, onlyStop.content);
  const badPage = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, page: 0 }, { archive: shared });
  check("page 0 gives is_error with a clear text", badPage.isError && /page/.test(badPage.content), badPage.content);
  const badDate = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, date_from: "2026-13-01" }, { archive: shared });
  check("an invalid date gives is_error, as in find_meetings", badDate.isError && /date_from/.test(badDate.content), badDate.content);
  // A date wrapped in extra quotes inside the string (the model has sent this): accepted
  // with the same selection as without quotes; an invalid quoted date is still an error.
  const quotedDate = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, clients: ["Acme"], date_from: "\"2024-01-01\"", topics: MONEY, words: ["price", "pricing", "discount"] }, { archive: shared });
  const qq = body(quotedDate) as unknown as CollectBody;
  check(
    "a date wrapped in extra quotes (\"2024-01-01\") is accepted with the same selection as without quotes",
    !quotedDate.isError && quotedDate.params?.date_from === "2024-01-01" && qq.meetings_in_selection === qb.meetings_in_selection && qq.matching_statements === qb.matching_statements,
    quotedDate.content.slice(0, 200),
  );
  const quotedFind = await executeTool(ANNA, "find_meetings", { query: null, participants: null, clients: ["Acme"], date_from: "“2026-10-01”", date_to: "'2026-12-11'", page: null }, { archive: shared });
  check("find_meetings: dates in “curly” and 'single' quotes are accepted", !quotedFind.isError && quotedFind.params?.date_from === "2026-10-01" && quotedFind.params?.date_to === "2026-12-11", quotedFind.content.slice(0, 200));
  const quotedBad = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, date_from: "\"2026-13-01\"" }, { archive: shared });
  check("an invalid quoted date is still is_error", quotedBad.isError && /date_from/.test(quotedBad.content), quotedBad.content);
  const none =await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, query: "Acme", words: ["zzzqqq"] }, { archive: shared });
  const nb = body(none) as unknown as CollectBody;
  check("no matches gives an explicit text: how many statements in how many meetings were checked", !none.isError && nb.matching_statements === 0 && /None of the \d+ statements/.test(nb.note ?? ""), none.content.slice(0, 400));
  const repeat = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, clients: ["Acme"], words: ["Acme"] }, { archive: shared });
  const rb = body(repeat) as unknown as CollectBody;
  check(
    "the client name from the meeting filter repeated in words (\"Acme\"): a note that only statements with the word matched, how many of how many, and how to get all",
    rb.matching_statements < rb.statements_in_selection && /also used to select the meetings/.test(rb.note ?? "") && new RegExp(`${rb.matching_statements} of the ${rb.statements_in_selection} statements`).test(rb.note ?? ""),
    repeat.content.slice(-500),
  );
  // Soft filter: the whole selection fits on a page, so all statements are shown and matches are marked.
  const soft = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, clients: ["Globex"], topics: ["price_level"] }, { archive: shared });
  const sb = body(soft) as unknown as CollectBody;
  const softMarked = sb.meetings.reduce((n, g) => n + g.statements.filter((st) => st.matched === true).length, 0);
  check(
    `soft filter (client Globex, topic price_level, default limits): all ${sb.statements_in_selection} statements of the selection are shown, ${sb.matching_statements} matches are marked matched, with a note`,
    sb.whole_summaries === true &&
      sb.shown_statements === sb.statements_in_selection &&
      softMarked === sb.matching_statements &&
      sb.matching_statements > 0 &&
      sb.matching_statements < sb.statements_in_selection &&
      /fit on one page/.test(sb.note ?? "") &&
      collectProblems(ref, visAnna, soft, (st) => st.topics.includes("price_level")).length === 0,
    collectProblems(ref, visAnna, soft, (st) => st.topics.includes("price_level")).slice(0, 5).join("; ") || soft.content.slice(-400),
  );
  const emptySel = await executeTool(ANNA, "collect_statements", { ...COLLECT_ALL, clients: ["Globex"], date_from: "2026-12-01" }, { archive: shared });
  const eb = body(emptySel) as unknown as CollectBody;
  check("an empty meeting selection gives an explicit text: what was searched and that no available meeting matches", eb.meetings_in_selection === 0 && /Globex/.test(eb.note ?? "") && /available to this user/.test(eb.note ?? ""), emptySel.content);
}

// ---------------------------------------------------------------------------
// Stop words and invalid input

async function inputChecks(): Promise<void> {
  const ANNA = "anna.smith@lumen.example";
  group = "stop words";
  const c1 = counting(shared);
  const none = await executeTool(ANNA, "search_transcripts", { question: "the we да", words: ["the", "we", "да"], meeting_ids: null }, c1.wrap);
  const nb = body(none) as { words?: string[]; ignored_words?: string[] };
  check(
    'search_transcripts, words ["the","we","да"]: all in ignored_words, no word search, meaning search runs',
    !none.isError && (nb.words ?? []).length === 0 && sameList(nb.ignored_words ?? [], ["the", "we", "да"]) && c1.calls() === 1,
    none.content.slice(0, 300),
  );
  const price = await executeTool(ANNA, "search_transcripts", { question: "the price", words: ["the", "price"], meeting_ids: null }, { archive: shared });
  const pb = body(price) as { words?: string[]; ignored_words?: string[] };
  check('["the","price"]: searches for price, the in ignored_words', !price.isError && sameList(pb.words ?? [], ["price"]) && sameList(pb.ignored_words ?? [], ["the"]) && price.lines.length > 0, price.content.slice(0, 300));
  const short = await executeTool(ANNA, "search_transcripts", { question: "SSO", words: ["SSO", "API", "1C", "a", "%", "  "], meeting_ids: null }, { archive: shared });
  const sb = body(short) as { words?: string[]; ignored_words?: string[] };
  check("SSO, API, 1C are kept; \"a\" and \"%\" are dropped; empty ones are removed", sameList(sb.words ?? [], ["SSO", "API", "1C"]) && sameList(sb.ignored_words ?? [], ["a", "%"]), short.content.slice(0, 300));
  const find = await executeTool(ANNA, "find_meetings", { query: "the Acme", date_from: null, date_to: null }, { archive: shared });
  const fb = body(find) as { ignored_words?: string[] };
  check("find_meetings \"the Acme\": the is dropped, Acme meetings are found", !find.isError && sameList(fb.ignored_words ?? [], ["the"]) && find.meetings.some((m) => m.meeting_id === "M1"), find.content.slice(0, 300));
  const c2 = counting(shared);
  const findNone = await executeTool(ANNA, "find_meetings", { query: "the of", date_from: null, date_to: null }, c2.wrap);
  check("find_meetings with only stop words gives an explicit text, and no search runs", findNone.isError && c2.calls() === 0, findNone.content);
  const emptyFind = await executeTool(ANNA, "find_meetings", { query: null, participants: null, clients: ["Globex"], date_from: "2026-12-01", date_to: null, page: null }, { archive: shared });
  const efb = body(emptyFind) as { note?: string; found?: number };
  check("an empty find_meetings result gives an explicit text: what was searched and that no available meeting matches", efb.found === 0 && /Globex/.test(efb.note ?? "") && /from 2026-12-01/.test(efb.note ?? "") && /available to this user/.test(efb.note ?? ""), emptyFind.content);
  const stopAndName = await executeTool(ANNA, "find_meetings", { query: "the", participants: ["Laura"], clients: null, date_from: null, date_to: null, page: null }, { archive: shared });
  const snb = body(stopAndName) as { ignored_words?: string[]; found?: number };
  check("find_meetings: query of only stop words but with participants filters by people, the in ignored_words", !stopAndName.isError && sameList(snb.ignored_words ?? [], ["the"]) && (snb.found ?? 0) > 0, stopAndName.content.slice(0, 300));
  const oneName = await executeTool(ANNA, "find_meetings", { query: null, participants: "Laura Chen", clients: " acme ", date_from: null, date_to: null, page: "1" }, { archive: shared });
  check(
    "find_meetings: participants as a string, clients with spaces, page as the string \"1\" are accepted as a list, a trimmed name and page 1",
    !oneName.isError && sameList((oneName.params?.participants as string[]) ?? [], ["Laura Chen"]) && sameList((oneName.params?.clients as string[]) ?? [], ["acme"]) && oneName.params?.page === 1 && oneName.meetings.length > 0,
    oneName.content.slice(0, 300),
  );
  for (const [label, input] of [
    ["page 0", { query: "Acme", page: 0 }],
    ["page 1.5", { query: "Acme", page: 1.5 }],
    ["participants [1]", { participants: [1] }],
    ["clients {}", { clients: {} }],
  ] as const) {
    const c = counting(shared);
    const o = await executeTool(ANNA, "find_meetings", { ...{ query: null, participants: null, clients: null, date_from: null, date_to: null, page: null } as Record<string, unknown>, ...input }, c.wrap);
    check(`find_meetings, ${label}: is_error with a clear text, no search`, o.isError && c.calls() === 0 && /page|participants|clients/.test(o.content), o.content);
  }

  group = "invalid input";
  for (const [label, input] of [
    ["date_from «2026-13-01»", { query: null, date_from: "2026-13-01", date_to: null }],
    ["date_to «2026-02-30»", { query: null, date_from: null, date_to: "2026-02-30" }],
    ["date_from «March 2026»", { query: "Acme", date_from: "March 2026", date_to: null }],
    ["date_from after date_to", { query: null, date_from: "2026-04-01", date_to: "2026-03-01" }],
  ] as const) {
    const c = counting(shared);
    const o = await executeTool(ANNA, "find_meetings", input, c.wrap);
    check(`find_meetings, ${label}: is_error with a clear text, no search`, o.isError && /date/.test(o.content) && c.calls() === 0, o.content);
  }
  const badId = await executeTool(ANNA, "open_meeting", { meeting_id: "Acme pricing review", from_line: null }, { archive: shared });
  check("open_meeting \"Acme pricing review\": is_error, \"must look like M12\"", badId.isError && /must look like "M12"/.test(badId.content), badId.content);
  const zero = await executeTool(ANNA, "open_meeting", { meeting_id: "M1", from_line: 0 }, { archive: shared });
  check("open_meeting from_line 0: is_error with a clear text", zero.isError && /from_line/.test(zero.content), zero.content);
  const m0 = await executeTool(ANNA, "open_meeting", { meeting_id: "M0", from_line: null }, { archive: shared });
  check("open_meeting \"M0\": is_error (invalid id)", m0.isError && /must look like/.test(m0.content), m0.content);
  const lower = await executeTool(ANNA, "open_meeting", { meeting_id: "m001", from_line: null }, { archive: shared });
  check("open_meeting \"m001\" is accepted as M1", !lower.isError && lower.meetings[0]?.meeting_id === "M1", lower.content.slice(0, 200));
  const badIds = await executeTool(ANNA, "search_transcripts", { question: "price", words: ["price"], meeting_ids: ["Acme"] }, { archive: shared });
  check("search_transcripts meeting_ids [\"Acme\"]: is_error with a clear text", badIds.isError && /must look like "M12"/.test(badIds.content), badIds.content);
  const emptyIds = await executeTool(ANNA, "search_transcripts", { question: "price", words: ["price"], meeting_ids: [] }, { archive: shared });
  const allIds = await executeTool(ANNA, "search_transcripts", { question: "price", words: ["price"], meeting_ids: null }, { archive: shared });
  check("search_transcripts meeting_ids [] behaves like null (all meetings)", !emptyIds.isError && emptyIds.content === allIds.content, emptyIds.content.slice(0, 200));
  const notObject = await executeTool(ANNA, "search_transcripts", "price", { archive: shared });
  check("parameters that are not an object give is_error INVALID_JSON", notObject.isError && /INVALID_JSON/.test(notObject.content), notObject.content);
  const c3 = counting(shared);
  const noQuestion = await executeTool(ANNA, "search_transcripts", { words: ["price"], meeting_ids: null }, c3.wrap);
  check("search_transcripts without question gives is_error with the exact parameter name, no search", noQuestion.isError && /`question` is required/.test(noQuestion.content) && c3.calls() === 0, noQuestion.content);
  const noWords = await executeTool(ANNA, "search_transcripts", { question: "what did Acme say about the price", words: null, meeting_ids: null }, { archive: shared });
  const nwb = body(noWords) as { words?: string[] };
  check("search_transcripts with words null takes the words from the question", !noWords.isError && (nwb.words ?? []).includes("price") && (nwb.words ?? []).includes("Acme"), noWords.content.slice(0, 200));

  group = "inexact names";
  for (const name of ["Find_Meetings", "findMeetings", "search_transcript", "SearchTranscripts", "OPEN-MEETING"]) {
    const input = /find/i.test(name) ? { query: "Acme", date_from: null, date_to: null } : /search/i.test(name) ? { question: "price", words: ["price"], meeting_ids: null } : { meeting_id: "M1", from_line: null };
    const o = await executeTool(ANNA, name, input, { archive: shared });
    check(`tool name "${name}" is accepted`, !o.isError, o.content.slice(0, 200));
  }
  const old = await executeTool(ANNA, "search_meetings", { words: ["price"] }, { archive: shared });
  check("the old name \"search_meetings\" gives an error listing the exact tool names", old.isError && /find_meetings, search_transcripts, open_meeting, collect_statements/.test(old.content), old.content);
  const camel = await executeTool(ANNA, "find_meetings", { Query: "Acme", dateFrom: null, date_To: null }, { archive: shared });
  check("parameters \"Query\", \"dateFrom\", \"date_To\" are accepted", !camel.isError && camel.meetings.length > 0, camel.content.slice(0, 200));
  const meetingId = await executeTool(ANNA, "open_meeting", { meetingId: "M1", fromLine: 2 }, { archive: shared });
  check("parameters \"meetingId\", \"fromLine\" are accepted", !meetingId.isError && meetingId.lines[0]?.n === 2, meetingId.content.slice(0, 200));
  const typo = await executeTool(ANNA, "search_transcripts", { Question: "price", word: ["price"], meeting_id: null }, { archive: shared });
  check("search_transcripts parameters \"Question\", \"word\", \"meeting_id\" are accepted as question, words, meeting_ids", !typo.isError && typo.lines.length > 0, typo.content.slice(0, 200));
  const unknown = await executeTool(ANNA, "find_meetings", { query: "Acme", foo: 1 }, { archive: shared });
  check("an unknown parameter \"foo\" gives an error listing the exact parameter names", unknown.isError && /Unknown parameter "foo"/.test(unknown.content) && /query, participants, clients, date_from, date_to, page/.test(unknown.content), unknown.content);
  const date = await executeTool(ANNA, "find_meetings", { query: null, date: "2026-03-12" }, { archive: shared });
  check("the ambiguous parameter \"date\" gives an error rather than mapping to date_to or page", date.isError && /Unknown parameter "date"/.test(date.content), date.content);
  const client = await executeTool(ANNA, "find_meetings", { query: null, client: "Acme", participant: ["Laura"] }, { archive: shared });
  check("parameters \"client\", \"participant\" are accepted as clients, participants", !client.isError && sameList((client.params?.clients as string[]) ?? [], ["Acme"]) && sameList((client.params?.participants as string[]) ?? [], ["Laura"]), client.content.slice(0, 200));

  group = "old conversations";
  for (const version of [undefined, 3, 4, 5, 6]) {
    const conv = createConversation({ email: ANNA, name: "Anna Smith" }, "old system prompt");
    if (version === undefined) delete conv.chatVersion;
    else conv.chatVersion = version;
    const before = claudeRequestsMade();
    let rejected: ChatInputError | null = null;
    try {
      await prepareTurn({ conversationId: conv.id, person: ANNA, message: "продолжим?" }, { source: "scenario" });
    } catch (e) {
      if (e instanceof ChatInputError) rejected = e;
    }
    check(
      `conversation of version ${version ?? "none"} (current ${CHAT_VERSION}) is rejected with "started on an earlier version of the chat; start a new one", Claude is not called`,
      rejected?.code === "conversation_outdated" && /earlier version of the chat; start a new one/.test(rejected.message) && claudeRequestsMade() === before && !conv.busy,
      rejected ? `${rejected.code}: ${rejected.message}` : "not rejected",
    );
  }

  group = "tool declarations";
  // Claude strict-schema limit: at most 16 union-typed parameters (null or anyOf) across
  // all tools, otherwise the request is rejected with status 400.
  const unions = CHAT_TOOLS.flatMap((tool) =>
    Object.entries((tool.input_schema as { properties?: Record<string, { type?: unknown; anyOf?: unknown }> }).properties ?? {})
      .filter(([, sch]) => Array.isArray(sch.type) || sch.anyOf !== undefined)
      .map(([name]) => `${tool.name}.${name}`),
  );
  check(`union-typed parameters across all tools: ${unions.length}, at most 16 (strict-schema limit)`, unions.length <= 16, unions);
  for (const tool of CHAT_TOOLS) {
    const schema = tool.input_schema as { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
    const props = Object.keys(schema.properties ?? {});
    check(
      `${tool.name}: strict, eager_input_streaming, additionalProperties false, every parameter required`,
      tool.strict === true && tool.eager_input_streaming === true && schema.additionalProperties === false && sameList([...props].sort(), [...(schema.required ?? [])].sort()),
      { strict: tool.strict, eager: tool.eager_input_streaming, props, required: schema.required },
    );
    check(`${tool.name}: the description has no capitalised emphasis (MUST, ALWAYS, NEVER)`, !/\b(MUST|ALWAYS|NEVER|IMPORTANT)\b/.test(tool.description ?? ""), tool.description);
    check(
      `${tool.name}: the description explains "who", two recordings and access`,
      /"unknown" means/.test(tool.description ?? "") && /recorded twice/.test(tool.description ?? "") && /same answer as a meeting that does not exist/.test(tool.description ?? ""),
    );
  }
}

// ---------------------------------------------------------------------------
// Voyage client: the reduced-limits flag expires and is rechecked. Uses a fake service
// (fetch replaced) and a fake clock; Voyage is never contacted.

async function voyageLimitChecks(): Promise<void> {
  group = "Voyage client: reduced limits expire (fake service and clock, no Voyage requests)";
  const realFetch = globalThis.fetch;
  const placeholderKey = voyageApiKey() === null;
  if (placeholderKey) process.env.VOYAGE_API_KEY = "check-placeholder";
  let now = 1_000_000_000;
  voyageStateForChecks.setClock(
    () => now,
    async (ms) => {
      now += ms;
    },
  );
  voyageStateForChecks.reset();
  let refuse = 0;
  const calls: { path: string; items: number; refused: boolean }[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const b = JSON.parse(String(init?.body ?? "{}")) as { input?: string[]; documents?: string[] };
    const items = (b.input ?? b.documents ?? []).length;
    if (refuse > 0) {
      refuse--;
      calls.push({ path: u.replace(/^.*\/v1/, ""), items, refused: true });
      return new Response(JSON.stringify({ detail: "You have reduced rate limits of 3 RPM and 10K TPM. Add a payment method to unlock your full rate limits." }), { status: 429 });
    }
    calls.push({ path: u.replace(/^.*\/v1/, ""), items, refused: false });
    if (u.endsWith("/embeddings")) {
      return Response.json({ data: (b.input ?? []).map((_, i) => ({ index: i, embedding: new Array(EMBEDDING_DIM).fill(0.01) })), usage: { total_tokens: items * 10 } });
    }
    return Response.json({ data: (b.documents ?? []).map((_, i) => ({ index: i, relevance_score: 1 - i / 100 })), usage: { total_tokens: items * 10 } });
  }) as typeof fetch;
  // Six texts of ~4k characters: normally one request, with reduced limits batches of two.
  const texts = Array.from({ length: 6 }, (_, i) => `fragment ${i} ` + "pricing discount renewal ".repeat(160));
  const opts = { maxWaitMs: 120_000, retries: 2 };
  const run = async () => {
    calls.length = 0;
    const r = await embedTexts(texts, "document", opts);
    return { ok: r.vectors.filter(Boolean).length === texts.length, sent: calls.filter((c) => !c.refused).map((c) => c.items), refused: calls.filter((c) => c.refused).length };
  };
  try {
    const a = await run();
    check("normal mode: six texts go in one request", !voyageReducedLimits() && a.ok && sameList(a.sent.map(String), ["6"]) && a.refused === 0, a);
    refuse = 1;
    const b = await run();
    const until = voyageStateForChecks.reducedUntil();
    check(
      "a \"reduced rate limits\" refusal sets the flag for a period, and the request is split and still completes",
      voyageReducedLimits() && b.ok && b.refused === 1 && b.sent.length > 1 && b.sent.every((n) => n < 6) && until > now && until - now <= REDUCED_TTL_MS,
      { ...b, ttlLeftMs: until - now },
    );
    const c = await run();
    check("until the period expires, requests are small (reduced limits)", voyageReducedLimits() && c.ok && c.sent.length > 1, c);
    now = voyageStateForChecks.reducedUntil() + 1;
    const expired = !voyageReducedLimits();
    const d = await run();
    check("after the period expires the process returns to normal requests without a restart", expired && d.ok && sameList(d.sent.map(String), ["6"]) && d.refused === 0, { expired, ...d });
    refuse = 1;
    const e = await run();
    check("recheck: the service refuses again, the flag is set again and the request completes in parts", voyageReducedLimits() && e.ok && e.refused === 1 && e.sent.length > 1, e);
    now = voyageStateForChecks.reducedUntil() + 1;
    setVoyageWaitPolicy({ maxWaitMs: 2000, reduced: true });
    now += REDUCED_TTL_MS * 3;
    const forced = voyageReducedLimits();
    setVoyageWaitPolicy({ maxWaitMs: 2000, reduced: false });
    check("explicitly set reduced limits (setVoyageWaitPolicy / VOYAGE_REDUCED_LIMITS=1) do not expire; reduced: false clears them", forced && !voyageReducedLimits());
    // A permanent flag stored in globalThis.__voyage (by an older dev server) must be ignored.
    (globalThis as { __voyage?: unknown }).__voyage = { reduced: true, tokens: { embed: 0, rerank: 0, requests: 0 }, window: { embed: [], rerank: [] }, maxWaitMs: 2000 };
    voyageStateForChecks.reset();
    check("the legacy permanent flag (globalThis.__voyage.reduced) is not read", !voyageReducedLimits());
  } finally {
    globalThis.fetch = realFetch;
    delete (globalThis as { __voyage?: unknown }).__voyage;
    voyageStateForChecks.setClock(null);
    voyageStateForChecks.reset();
    if (placeholderKey) delete process.env.VOYAGE_API_KEY;
  }
}

// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  console.log("Checks of the four chat tools without a model: real test data (schema mm)");
  const started = performance.now();
  const refDb = createDbClient();
  await refDb.connect();
  await refDb.query("SET default_transaction_read_only = on");
  chatDb = createChatDbClient();
  await chatDb.connect();
  await chatDb.query("SET default_transaction_read_only = on");
  fake = fakeModels();
  shared = createMmArchive(async (fn) => fn(chatDb), fake);
  try {
    const ref = await loadRef(refDb);
    docRecs = await loadDocRecs(refDb);
    await lockChecks(ref, refDb);
    await sensitiveChecks(ref, refDb);
    await dedupChecks(ref, refDb);
    await outsiderChecks(ref);
    await findChecks(ref, refDb);
    await searchChecks(ref, refDb);
    await collectChecks(ref, refDb);
    await inputChecks();
    await voyageLimitChecks();
  } finally {
    await refDb.end().catch(() => undefined);
    await chatDb.end().catch(() => undefined);
  }

  let last = "";
  for (const c of checks) {
    if (c.group !== last) {
      console.log(`\n${c.group}`);
      last = c.group;
    }
    console.log(`  ${c.passed ? "OK    " : "FAILED"} ${c.name}${c.detail ? `\n         ${c.detail}` : ""}`);
  }
  if (infos.length) {
    console.log("\nNotes");
    for (const i of infos) console.log(`  ${i}`);
  }
  const passed = checks.filter((c) => c.passed).length;
  console.log();
  console.log(`Result: ${passed} of ${checks.length} checks passed in ${Math.round((performance.now() - started) / 1000)} s. Claude requests: 0.`);
  console.log(passed === checks.length ? "ALL PASSED" : "SOME CHECKS FAILED");
  return passed === checks.length ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error("Check crashed:", e instanceof Error ? e.message : "Error");
    process.exitCode = 1;
  },
);
