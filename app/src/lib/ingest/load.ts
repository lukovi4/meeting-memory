// Loads recordings into schema mm. For each manifest.json entry:
// 1. The file and metadata are stored as is in raw_recordings, keyed by a
//    sha256 of both; the same content is never stored twice.
// 2. The file is parsed (parse.ts). On failure the raw recording stays, the
//    reason goes to the summary, and the other recordings still load.
// 3. Participants and the organizer are linked to people by email
//    (case-insensitive): employee (primary or alternative address), client
//    contact, candidate. No email, no link; names never link.
// 4. recordings, participants, turns and a meeting are built. Each recording
//    starts with its own meeting, created in the same transaction.
//
// Rerunning writes nothing if the rows come out the same. Otherwise (new parser
// version, updated lists) the recording is updated in place: its id and meeting
// stay, participants and turns are rebuilt.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { ClientBase } from "pg";

import { findPeopleByEmail } from "../db/lookup";
import type { ManifestEntry } from "./manifest";
import { PARSER_VERSION, parseRecording } from "./parse";
import { ParseError, type TranscriptKind } from "./transcript";

/**
 * "transaction": each recording in its own transaction (normal run);
 * "savepoint": inside the caller's transaction (a check that rolls everything back).
 */
export type LoadMode = "transaction" | "savepoint";

export type EntryResult = {
  id: string;
  tool: string;
  format: string;
  kind: TranscriptKind | null;
  /** "new": raw recording stored now; "existing": already there; null: not stored. */
  raw: "new" | "existing" | null;
  status: "added" | "updated" | "unchanged" | "failed";
  reason: string | null;
  warnings: string[];
  participants: number;
  fromList: boolean;
  turns: number;
  linked: { employee: number; contact: number; candidate: number };
  organizerEmail: string | null;
  organizerFound: boolean;
  hasTime: boolean;
};

type Links = { employee: number | null; contact: number | null; candidate: number | null };

type Rows = {
  rec: {
    title: string | null;
    organizerEmail: string | null;
    organizerEmployeeId: number | null;
    startedAt: string | null;
    durationSec: number | null;
    language: string | null;
  };
  participants: {
    displayName: string;
    email: string | null;
    source: string;
    links: Links;
  }[];
  turns: { seq: number; speaker: string | null; offsetSec: number | null; text: string }[];
};

async function unit<T>(db: ClientBase, mode: LoadMode, fn: () => Promise<T>): Promise<T> {
  const [begin, commit, rollback] =
    mode === "transaction"
      ? ["BEGIN", "COMMIT", "ROLLBACK"]
      : ["SAVEPOINT rec", "RELEASE SAVEPOINT rec", "ROLLBACK TO SAVEPOINT rec; RELEASE SAVEPOINT rec"];
  await db.query(begin);
  try {
    const result = await fn();
    await db.query(commit);
    return result;
  } catch (e) {
    await db.query(rollback).catch(() => undefined);
    throw e;
  }
}

function contentHash(payload: Buffer, meta: Buffer | null): string {
  const h = createHash("sha256");
  h.update(payload);
  h.update("\0meta\0");
  if (meta) h.update(meta);
  return `sha256:${h.digest("hex")}`;
}

/** Links by email; no link when several rows of one list share the address. */
async function linkByEmail(
  db: ClientBase,
  email: string | null,
  cache: Map<string, Links>,
  warnings: string[],
): Promise<Links> {
  const none: Links = { employee: null, contact: null, candidate: null };
  if (email === null) return none;
  const cached = cache.get(email);
  if (cached) return cached;
  const found = await findPeopleByEmail(db, email);
  const links: Links = { ...none };
  for (const kind of ["employee", "contact", "candidate"] as const) {
    const ids = found.filter((p) => p.kind === kind).map((p) => p.id);
    if (ids.length === 1) links[kind] = ids[0];
    if (ids.length > 1) warnings.push(`email ${email} matches several ${kind} rows, not linked`);
  }
  cache.set(email, links);
  return links;
}

/** Canonical form of a recording's rows, to compare with what is already stored. */
function fingerprint(r: Rows): string {
  return JSON.stringify([
    r.rec.title,
    r.rec.organizerEmail,
    r.rec.organizerEmployeeId,
    r.rec.startedAt === null ? null : Date.parse(r.rec.startedAt),
    r.rec.durationSec,
    r.rec.language,
    PARSER_VERSION,
    r.participants.map((p) => [
      p.displayName,
      p.email,
      p.source,
      p.links.employee,
      p.links.contact,
      p.links.candidate,
    ]),
    r.turns.map((t) => [t.seq, t.speaker, t.offsetSec, t.text]),
  ]);
}

const num = (v: string | number | null) => (v === null ? null : Number(v));

async function storedFingerprint(db: ClientBase, recordingId: number): Promise<string> {
  const rec = await db.query<{
    title: string | null;
    organizer_email: string | null;
    organizer_employee_id: string | null;
    started_at: Date | null;
    duration_sec: number | null;
    language: string | null;
    parser_version: string;
  }>(
    `SELECT title, organizer_email, organizer_employee_id, started_at, duration_sec, language, parser_version
       FROM mm.recordings WHERE id = $1`,
    [recordingId],
  );
  const parts = await db.query<{
    display_name: string;
    email: string | null;
    source: string;
    employee_id: string | null;
    contact_id: string | null;
    candidate_id: string | null;
  }>(
    `SELECT display_name, email, source, employee_id, contact_id, candidate_id
       FROM mm.participants WHERE recording_id = $1 ORDER BY id`,
    [recordingId],
  );
  const turns = await db.query<{
    seq: number;
    speaker_name: string | null;
    offset_sec: number | null;
    text: string;
  }>(
    "SELECT seq, speaker_name, offset_sec, text FROM mm.turns WHERE recording_id = $1 ORDER BY seq",
    [recordingId],
  );
  const r = rec.rows[0];
  return JSON.stringify([
    r.title,
    r.organizer_email,
    num(r.organizer_employee_id),
    r.started_at === null ? null : r.started_at.getTime(),
    r.duration_sec,
    r.language,
    r.parser_version,
    parts.rows.map((p) => [
      p.display_name,
      p.email,
      p.source,
      num(p.employee_id),
      num(p.contact_id),
      num(p.candidate_id),
    ]),
    turns.rows.map((t) => [t.seq, t.speaker_name, t.offset_sec, t.text]),
  ]);
}

async function insertChildren(db: ClientBase, recordingId: number, rows: Rows): Promise<void> {
  const p = rows.participants;
  await db.query(
    `INSERT INTO mm.participants
            (recording_id, display_name, email, source, employee_id, contact_id, candidate_id)
     SELECT $1, u.display_name, u.email, u.source, u.employee_id, u.contact_id, u.candidate_id
       FROM unnest($2::text[], $3::text[], $4::text[], $5::bigint[], $6::bigint[], $7::bigint[])
            WITH ORDINALITY AS u(display_name, email, source, employee_id, contact_id, candidate_id, ord)
      ORDER BY u.ord`,
    [
      recordingId,
      p.map((x) => x.displayName),
      p.map((x) => x.email),
      p.map((x) => x.source),
      p.map((x) => x.links.employee),
      p.map((x) => x.links.contact),
      p.map((x) => x.links.candidate),
    ],
  );
  const t = rows.turns;
  await db.query(
    `INSERT INTO mm.turns (recording_id, seq, speaker_name, offset_sec, text)
     SELECT $1, u.seq, u.speaker_name, u.offset_sec, u.text
       FROM unnest($2::int[], $3::text[], $4::int[], $5::text[]) AS u(seq, speaker_name, offset_sec, text)`,
    [
      recordingId,
      t.map((x) => x.seq),
      t.map((x) => x.speaker),
      t.map((x) => x.offsetSec),
      t.map((x) => x.text),
    ],
  );
}

/** Creates or updates the recording built from a raw recording. */
async function writeRecording(
  db: ClientBase,
  rawId: number,
  rows: Rows,
): Promise<"added" | "updated" | "unchanged"> {
  const r = rows.rec;
  const values = [
    r.title,
    r.organizerEmail,
    r.organizerEmployeeId,
    r.startedAt,
    r.durationSec,
    r.language,
    PARSER_VERSION,
  ];
  const existing = await db.query<{ id: string }>(
    "SELECT id FROM mm.recordings WHERE raw_id = $1",
    [rawId],
  );
  if (existing.rowCount) {
    const id = Number(existing.rows[0].id);
    if ((await storedFingerprint(db, id)) === fingerprint(rows)) return "unchanged";
    await db.query(
      `UPDATE mm.recordings
          SET title = $2, organizer_email = $3, organizer_employee_id = $4, started_at = $5,
              duration_sec = $6, language = $7, parser_version = $8
        WHERE id = $1`,
      [id, ...values],
    );
    await db.query("DELETE FROM mm.participants WHERE recording_id = $1", [id]);
    await db.query("DELETE FROM mm.turns WHERE recording_id = $1", [id]);
    await insertChildren(db, id, rows);
    return "updated";
  }
  // Meeting and recording reference each other (deferred FKs), so take both ids up front.
  const ids = await db.query<{ rid: string; mid: string }>(
    `SELECT nextval(pg_get_serial_sequence('mm.recordings', 'id')) AS rid,
            nextval(pg_get_serial_sequence('mm.meetings', 'id')) AS mid`,
  );
  const rid = Number(ids.rows[0].rid);
  const mid = Number(ids.rows[0].mid);
  await db.query("INSERT INTO mm.meetings (id, primary_recording_id) VALUES ($1, $2)", [mid, rid]);
  await db.query(
    `INSERT INTO mm.recordings
            (id, raw_id, meeting_id, title, organizer_email, organizer_employee_id,
             started_at, duration_sec, language, parser_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [rid, rawId, mid, ...values],
  );
  await insertChildren(db, rid, rows);
  return "added";
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function loadOne(
  db: ClientBase,
  dir: string,
  entry: ManifestEntry,
  mode: LoadMode,
  cache: Map<string, Links>,
): Promise<EntryResult> {
  const result: EntryResult = {
    id: entry.id,
    tool: entry.tool,
    format: entry.format,
    kind: null,
    raw: null,
    status: "failed",
    reason: null,
    warnings: [],
    participants: 0,
    fromList: false,
    turns: 0,
    linked: { employee: 0, contact: 0, candidate: 0 },
    organizerEmail: null,
    organizerFound: false,
    hasTime: false,
  };

  // 1. Store the raw file.
  let payload: Buffer;
  let metaBytes: Buffer | null = null;
  try {
    payload = fs.readFileSync(path.join(dir, entry.transcriptFile));
    if (entry.metaFile) metaBytes = fs.readFileSync(path.join(dir, entry.metaFile));
  } catch (e) {
    result.reason = `cannot read file: ${message(e)}`;
    return result;
  }
  const metaText = metaBytes === null ? null : metaBytes.toString("utf8");
  let metaForDb: string | null = metaText;
  if (metaText !== null) {
    try {
      JSON.parse(metaText);
    } catch {
      metaForDb = null; // cannot go into a json column; parsing reports the reason
    }
  }
  const hash = contentHash(payload, metaBytes);
  let rawId: number;
  try {
    const stored = await unit(db, mode, async () => {
      const found = await db.query<{ id: string }>(
        "SELECT id FROM mm.raw_recordings WHERE content_hash = $1",
        [hash],
      );
      if (found.rowCount) return { id: Number(found.rows[0].id), isNew: false };
      const ins = await db.query<{ id: string }>(
        `INSERT INTO mm.raw_recordings (tool, format, file_name, payload, meta, content_hash, received_at)
         VALUES ($1, $2, $3, $4, $5, $6, now()) RETURNING id`,
        [entry.tool, entry.format, entry.transcriptFile, payload, metaForDb, hash],
      );
      return { id: Number(ins.rows[0].id), isNew: true };
    });
    rawId = stored.id;
    result.raw = stored.isNew ? "new" : "existing";
  } catch (e) {
    result.reason = `raw recording not stored: ${message(e)}`;
    return result;
  }

  // 2. Parse.
  let parsed;
  try {
    parsed = parseRecording(entry.tool, entry.format, payload, metaText);
  } catch (e) {
    result.reason = e instanceof ParseError ? e.message : `parse error: ${message(e)}`;
    return result;
  }
  result.kind = parsed.kind;
  result.warnings.push(...parsed.warnings);

  // 3. Link people and 4. write rows.
  try {
    result.status = await unit(db, mode, async () => {
      const org = await linkByEmail(db, parsed.fields.organizerEmail, cache, result.warnings);
      const participants = [];
      for (const p of parsed.participants) {
        participants.push({ ...p, links: await linkByEmail(db, p.email, cache, result.warnings) });
      }
      const rows: Rows = {
        rec: { ...parsed.fields, organizerEmployeeId: org.employee },
        participants,
        turns: parsed.turns.map((t, i) => ({ seq: i + 1, ...t })),
      };
      result.participants = participants.length;
      result.fromList = participants.some((p) => p.source === "list");
      result.turns = rows.turns.length;
      for (const p of participants) {
        if (p.links.employee !== null) result.linked.employee++;
        if (p.links.contact !== null) result.linked.contact++;
        if (p.links.candidate !== null) result.linked.candidate++;
      }
      result.organizerEmail = parsed.fields.organizerEmail;
      result.organizerFound = org.employee !== null;
      result.hasTime = parsed.fields.startedAt !== null;
      return writeRecording(db, rawId, rows);
    });
  } catch (e) {
    result.status = "failed";
    result.reason = `recording not built: ${message(e)}`;
  }
  return result;
}

export async function loadRecordings(
  db: ClientBase,
  dir: string,
  entries: ManifestEntry[],
  mode: LoadMode = "transaction",
): Promise<EntryResult[]> {
  const cache = new Map<string, Links>();
  const results: EntryResult[] = [];
  for (const entry of entries) results.push(await loadOne(db, dir, entry, mode, cache));
  return results;
}
