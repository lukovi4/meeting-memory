// npm run test:recordings (in app/): checks the recording-loading step.
//
//   npm run test:recordings                       all recordings
//   npm run test:recordings -- --only R091 R092   only these recordings
//   npm run test:recordings -- --dir <folder>     compare with files from another folder
//
// Unlike the loader, it reads the expected meetings (tests/fixtures/meetings.json: details,
// attendees, key phrases and each copy's defects) and the lists (data/world/) and checks
// the database against them and against the files:
// raw recordings, recording fields, participants and their links, turns, key phrases.
// The reload check runs in a transaction that is rolled back, so the database is left
// as it was. Exit code 0 only if everything matches.

import fs from "node:fs";
import path from "node:path";

import type { ClientBase } from "pg";

import { PROJECT_ROOT } from "../src/lib/config";
import { createDbClient } from "../src/lib/db";
import { testIdToRowId } from "../src/lib/db/world";
import { loadRecordings } from "../src/lib/ingest/load";
import {
  argList,
  argValue,
  type ManifestEntry,
  readManifest,
  RECORDINGS_DIR,
  selectEntries,
  shown,
} from "../src/lib/ingest/manifest";
import { fixturePath } from "./lib/fixtures";

const DATA = path.join(PROJECT_ROOT, "data");
const MEET_DISCLAIMER = "This editable transcript was computer generated and might contain errors.";

// ───────── output ─────────

let total = 0;
let failed = 0;

function section(title: string): void {
  console.log(`\n${title}`);
}

function check(pass: boolean, text: string, details: string[] = []): void {
  total++;
  if (!pass) failed++;
  console.log(`  ${pass ? "OK   " : "ERROR"} ${text}`);
  for (const d of details.slice(0, 10)) console.log(`         ${d}`);
  if (details.length > 10) console.log(`         … and ${details.length - 10} more`);
}

function info(text: string): void {
  console.log(`  ·      ${text}`);
}

// ───────── expected meetings, lists ─────────

type Fact = { id: string; speaker: string; text: string };
type PlanRecording = { id: string; tool: string; mess: string[] };
type PlanMeeting = {
  id: string;
  title: string;
  started_at: string;
  duration_min: number;
  language: string;
  attendees: string[];
  organizer: string;
  key_facts?: Fact[];
  recordings: PlanRecording[];
};
type Person = { name: string; email: string | null; alt: string[] };

const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, "utf8"));
const lower = (s: string | null | undefined) => (s ? s.trim().toLowerCase() || null : null);

type WorldRow = {
  id: string;
  email?: string | null;
  alt_emails?: string[];
  full_name?: string;
  label?: string;
};

function readPeople(): {
  people: Map<string, Person>;
  linksFor: (email: string | null) => Links;
} {
  const people = new Map<string, Person>();
  const lists: Record<string, WorldRow[]> = {};
  for (const name of ["employees", "contacts", "candidates", "outsiders"]) {
    lists[name] = readJson(path.join(DATA, "world", `${name}.json`)) as WorldRow[];
    for (const x of lists[name]) {
      people.set(x.id, {
        name: x.full_name || x.label || x.id,
        email: x.email || null,
        alt: x.alt_emails ?? [],
      });
    }
  }
  // Who an email should resolve to: an employee by primary or alternate address, a contact, a candidate.
  const linksFor = (email: string | null): Links => {
    const e = lower(email);
    if (e === null) return { employee: null, contact: null, candidate: null };
    const emp = lists.employees.find(
      (x) => lower(x.email) === e || (x.alt_emails ?? []).some((a) => lower(a) === e),
    );
    const con = lists.contacts.find((x) => lower(x.email) === e);
    const cand = lists.candidates.find((x) => lower(x.email) === e);
    return {
      employee: emp ? testIdToRowId("employees", emp.id) : null,
      contact: con ? testIdToRowId("contacts", con.id) : null,
      candidate: cand ? testIdToRowId("candidates", cand.id) : null,
    };
  };
  return { people, linksFor };
}

type Links = { employee: number | null; contact: number | null; candidate: number | null };

/** Defect codes of one recording copy (the "mess" field in meetings.json). */
type Mess = {
  noEmail: Set<string>;
  displayName: Map<string, string>;
  device: Map<string, string>;
  phone: Map<string, string>;
  roomOf: Map<string, string>;
  altEmail: Set<string>;
  noList: boolean;
  noNames: boolean;
  noTime: boolean;
  wrongLanguage: boolean;
  misheard: [string, string][];
  lateMin: number;
  asrNoise: number;
  glitch: string | null;
};

function parseMess(codes: string[]): Mess {
  const m: Mess = {
    noEmail: new Set(),
    displayName: new Map(),
    device: new Map(),
    phone: new Map(),
    roomOf: new Map(),
    altEmail: new Set(),
    noList: false,
    noNames: false,
    noTime: false,
    wrongLanguage: false,
    misheard: [],
    lateMin: 0,
    asrNoise: 0,
    glitch: null,
  };
  for (const code of codes) {
    const i = code.indexOf(":");
    const name = i < 0 ? code : code.slice(0, i);
    const arg = i < 0 ? "" : code.slice(i + 1);
    const eq = arg.indexOf("=");
    const [left, right] = eq < 0 ? [arg, ""] : [arg.slice(0, eq), arg.slice(eq + 1)];
    if (name === "no_email") m.noEmail.add(arg);
    else if (name === "alt_email") m.altEmail.add(arg);
    else if (name === "display_name") m.displayName.set(left, right);
    else if (name === "device_name") m.device.set(left, right);
    else if (name === "phone") m.phone.set(left, right);
    else if (name === "room") {
      const at = arg.lastIndexOf("=");
      for (const p of arg.slice(at + 1).split(",").filter(Boolean)) m.roomOf.set(p, arg.slice(0, at));
    } else if (name === "misheard") m.misheard.push([left, right]);
    else if (name === "late_start") m.lateMin = Number(arg);
    else if (name === "asr_noise") m.asrNoise = Number(arg);
    else if (name === "glitch_time") m.glitch = arg;
    else if (name === "no_participant_list") m.noList = true;
    else if (name === "no_speaker_names") m.noNames = true;
    else if (name === "no_time") m.noTime = true;
    else if (name === "wrong_language") m.wrongLanguage = true;
    else throw new Error(`unknown code "${code}"`);
  }
  return m;
}

type View = { kind: "person" | "room" | "device" | "phone"; label: string; email: string | null };

/** How a participant appears in this copy: label and email. */
function viewOf(p: string, mess: Mess, people: Map<string, Person>): View {
  const person = people.get(p);
  if (!person) throw new Error(`${p} is not in the lists`);
  const room = mess.roomOf.get(p);
  if (room !== undefined) return { kind: "room", label: room, email: null };
  const device = mess.device.get(p);
  if (device !== undefined) return { kind: "device", label: device, email: null };
  const phone = mess.phone.get(p);
  if (phone !== undefined) return { kind: "phone", label: phone, email: null };
  return { kind: "person", label: mess.displayName.get(p) ?? person.name, email: personEmail(p, mess, people) };
}

function personEmail(p: string, mess: Mess, people: Map<string, Person>): string | null {
  const person = people.get(p) as Person;
  let email = person.email;
  if (mess.altEmail.has(p) && person.alt.length) email = person.alt[0];
  if (mess.noEmail.has(p)) email = null;
  return lower(email);
}

/** Expected participant list rows: organizer first, a meeting room as a single row. */
function expectedList(m: PlanMeeting, mess: Mess, people: Map<string, Person>): View[] {
  const order = [m.organizer, ...m.attendees.filter((p) => p !== m.organizer)];
  const rows: View[] = [];
  const rooms = new Set<string>();
  for (const p of order) {
    const v = viewOf(p, mess, people);
    if (v.kind === "room") {
      if (rooms.has(v.label)) continue;
      rooms.add(v.label);
    }
    rows.push(v);
  }
  return rows;
}

type Kind = "meet_doc" | "zoom_vtt" | "zoom_lines" | "teams_vtt" | "teams_blocks" | "plain_text";

function expectedKind(tool: string, mess: Mess): Kind {
  if (tool === "meet") return "meet_doc";
  if (tool === "zoom") return mess.noTime ? "zoom_lines" : "zoom_vtt";
  if (!mess.noTime) return "teams_vtt";
  return mess.noNames ? "plain_text" : "teams_blocks";
}

/** Speech from the file: labels and words, without headers, cue numbers or timestamps. */
function fileSpeech(kind: Kind, text: string): { labels: string[]; words: string[] } {
  const labels: string[] = [];
  const said: string[] = [];
  const colon = (l: string) => {
    const m = /^(.+?): (.*)$/.exec(l);
    if (m) {
      labels.push(m[1]);
      said.push(m[2]);
    } else said.push(l);
  };
  const ls = text.split("\n");
  if (kind === "meet_doc") {
    for (const l of ls.slice(ls.indexOf(MEET_DISCLAIMER) + 1)) {
      if (l && !/^Meeting ended after \d\d:\d\d:\d\d$/.test(l)) colon(l);
    }
  } else if (kind === "zoom_vtt" || kind === "teams_vtt") {
    for (const l of ls) {
      if (!l || l === "WEBVTT" || l.includes("-->")) continue;
      if (kind === "zoom_vtt") {
        if (!/^\d+$/.test(l)) colon(l);
      } else {
        const m = /^<v ([^>]+)>(.*)<\/v>$/.exec(l);
        if (m) {
          labels.push(m[1]);
          said.push(m[2]);
        }
      }
    }
  } else if (kind === "zoom_lines") {
    for (const l of ls) if (l) colon(l);
  } else if (kind === "teams_blocks") {
    for (const b of text.split("\n\n")) {
      const bl = b.split("\n").filter(Boolean);
      if (bl.length) {
        labels.push(bl[0]);
        said.push(bl.slice(1).join(" "));
      }
    }
  } else {
    said.push(text);
  }
  return { labels, words: words(said.join(" ")) };
}

const words = (s: string) => s.split(/\s+/).filter(Boolean);

function collapse(xs: (string | null)[]): (string | null)[] {
  return xs.filter((x, i) => i === 0 || x !== xs[i - 1]);
}

function sameList<T>(a: T[], b: T[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** First position where the word lists differ, for a readable summary. */
function firstDiff(a: string[], b: string[]): string {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const show = (xs: string[]) => `"${xs.slice(Math.max(0, i - 3), i + 4).join(" ")}"`;
  return `word ${i + 1}: database ${show(a)}, expected ${show(b)} (${a.length} and ${b.length} words)`;
}

/** misheard: the word is replaced throughout the recording, preserving capitalization. */
function applyMisheard(text: string, pairs: [string, string][]): string {
  let out = text;
  for (const [right, wrong] of pairs) {
    const esc = right.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(
      new RegExp(`(^|[^\\p{L}\\p{N}_])(${esc})(?=[^\\p{L}\\p{N}_]|$)`, "giu"),
      (_all, pre: string, w: string) => {
        if (w.length > 1 && w === w.toUpperCase()) return pre + wrong.toUpperCase();
        if (w[0] === w[0].toUpperCase()) return pre + wrong[0].toUpperCase() + wrong.slice(1);
        return pre + wrong.toLowerCase();
      },
    );
  }
  return out;
}

// ───────── database ─────────

type DbRecording = {
  raw_id: string;
  file_name: string | null;
  tool: string;
  format: string;
  payload: Buffer;
  meta: string | null;
  rec_id: string | null;
  meeting_id: string | null;
  title: string | null;
  organizer_email: string | null;
  organizer_employee_id: string | null;
  started_at: Date | null;
  duration_sec: number | null;
  language: string | null;
  primary_recording_id: string | null;
};
type DbParticipant = {
  recording_id: string;
  display_name: string;
  email: string | null;
  source: string;
  employee_id: string | null;
  contact_id: string | null;
  candidate_id: string | null;
};
type DbTurn = {
  recording_id: string;
  seq: number;
  speaker_name: string | null;
  offset_sec: number | null;
  text: string;
};

const n = (v: string | null) => (v === null ? null : Number(v));
const iso = (ms: number | null) => (ms === null ? "none" : new Date(ms).toISOString().replace(".000Z", "Z"));

async function fingerprint(db: ClientBase): Promise<Map<string, string>> {
  const res = await db.query<{ t: string; rows: string; h: string }>(
    `SELECT 'raw_recordings' AS t, count(*) AS rows,
            md5(coalesce(string_agg(row(id, tool, format, file_name, md5(payload), meta::text,
                                        content_hash, received_at)::text, '|' ORDER BY id), '')) AS h
       FROM mm.raw_recordings
     UNION ALL SELECT 'recordings', count(*), md5(coalesce(string_agg(x::text, '|' ORDER BY id), ''))
       FROM mm.recordings x
     UNION ALL SELECT 'meetings', count(*), md5(coalesce(string_agg(x::text, '|' ORDER BY id), ''))
       FROM mm.meetings x
     UNION ALL SELECT 'participants', count(*), md5(coalesce(string_agg(x::text, '|' ORDER BY id), ''))
       FROM mm.participants x
     UNION ALL SELECT 'turns', count(*), md5(coalesce(string_agg(x::text, '|' ORDER BY id), ''))
       FROM mm.turns x`,
  );
  return new Map(res.rows.map((r) => [r.t, `${r.rows}/${r.h}`]));
}

// ───────── checks ─────────

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const dir = path.resolve(argValue(argv, "--dir") ?? RECORDINGS_DIR);
  const only = argList(argv, "--only");
  const manifest = readManifest(dir);
  const entries = selectEntries(manifest, only);
  const byId = new Map<string, ManifestEntry>(entries.map((e) => [e.id, e]));

  const plan = readJson(fixturePath("meetings.json")) as PlanMeeting[];
  const planRec = new Map<string, { m: PlanMeeting; r: PlanRecording; index: number }>();
  for (const m of plan) m.recordings.forEach((r, index) => planRec.set(r.id, { m, r, index }));
  const { people, linksFor } = readPeople();

  console.log(
    `Checking recordings: ${entries.length}${only.length ? " (--only)" : ""}; ` +
      `files ${shown(dir)}/, expected meetings tests/fixtures/meetings.json`,
  );

  const db = createDbClient();
  await db.connect();
  try {
    const raws = (
      await db.query<DbRecording>(
        `SELECT rr.id AS raw_id, rr.file_name, rr.tool, rr.format, rr.payload, rr.meta::text AS meta,
                r.id AS rec_id, r.meeting_id, r.title, r.organizer_email, r.organizer_employee_id,
                r.started_at, r.duration_sec, r.language, m.primary_recording_id
           FROM mm.raw_recordings rr
           LEFT JOIN mm.recordings r ON r.raw_id = rr.id
           LEFT JOIN mm.meetings m ON m.id = r.meeting_id
          ORDER BY rr.id`,
      )
    ).rows;
    const parts = (
      await db.query<DbParticipant>(
        `SELECT recording_id, display_name, email, source, employee_id, contact_id, candidate_id
           FROM mm.participants ORDER BY recording_id, id`,
      )
    ).rows;
    const turns = (
      await db.query<DbTurn>(
        "SELECT recording_id, seq, speaker_name, offset_sec, text FROM mm.turns ORDER BY recording_id, seq",
      )
    ).rows;
    const counts = (
      await db.query<{ raw: string; rec: string; meet: string; bad_meet: string }>(
        `SELECT (SELECT count(*) FROM mm.raw_recordings) AS raw,
                (SELECT count(*) FROM mm.recordings) AS rec,
                (SELECT count(*) FROM mm.meetings) AS meet,
                (SELECT count(*) FROM mm.meetings m
                  WHERE NOT EXISTS (SELECT 1 FROM mm.recordings r WHERE r.meeting_id = m.id)
                     OR NOT EXISTS (SELECT 1 FROM mm.recordings r
                                     WHERE r.id = m.primary_recording_id AND r.meeting_id = m.id)) AS bad_meet`,
      )
    ).rows[0];

    const partsOf = new Map<string, DbParticipant[]>();
    for (const p of parts) partsOf.set(p.recording_id, [...(partsOf.get(p.recording_id) ?? []), p]);
    const turnsOf = new Map<string, DbTurn[]>();
    for (const t of turns) turnsOf.set(t.recording_id, [...(turnsOf.get(t.recording_id) ?? []), t]);

    const rawsByR = new Map<string, DbRecording[]>();
    for (const r of raws) {
      const rid = (r.file_name ?? "").replace(/\.[^.]*$/, "");
      rawsByR.set(rid, [...(rawsByR.get(rid) ?? []), r]);
    }

    section("1. Raw recordings, recordings, meetings");
    const want = entries.length;
    if (only.length) {
      info(`database totals: raw ${counts.raw}, recordings ${counts.rec}, meetings ${counts.meet}`);
    } else {
      // At most one meeting per recording: after loading each recording has its own,
      // after dedup (npm run db:dedup) recordings of one meeting share it.
      check(
        Number(counts.raw) === want && Number(counts.rec) === want && Number(counts.meet) >= 1 && Number(counts.meet) <= want,
        `raw recordings ${counts.raw}, recordings ${counts.rec}, expected ${want} each; meetings ${counts.meet}, no more than recordings`,
      );
      const extra = [...rawsByR.keys()].filter((k) => !byId.has(k));
      check(extra.length === 0, "no extra raw recordings in the database", extra.map((x) => `extra: ${x || "no file name"}`));
    }
    const missing = entries.filter((e) => (rawsByR.get(e.id) ?? []).length !== 1);
    check(
      missing.length === 0,
      `each of the ${want} recordings is in raw_recordings exactly once`,
      missing.map((e) => `${e.id}: in the database ${(rawsByR.get(e.id) ?? []).length}`),
    );
    const ok = entries
      .filter((e) => (rawsByR.get(e.id) ?? []).length === 1)
      .map((e) => ({ e, row: (rawsByR.get(e.id) as DbRecording[])[0] }));
    const unparsed = ok.filter((x) => x.row.rec_id === null).map((x) => x.e.id);
    check(unparsed.length === 0, "every raw recording has a normalized recording", unparsed.map((x) => `${x}: not parsed`));
    // Holds both before dedup (one meeting per recording) and after.
    check(
      Number(counts.bad_meet) === 0 && ok.every((x) => x.row.rec_id === null || x.row.primary_recording_id !== null),
      "every recording has a meeting, every meeting has recordings, and its primary recording is one of them",
      Number(counts.bad_meet) ? [`broken meetings: ${counts.bad_meet}`] : [],
    );
    const bytes: string[] = [];
    for (const { e, row } of ok) {
      const file = fs.readFileSync(path.join(dir, e.transcriptFile));
      if (!file.equals(row.payload)) bytes.push(`${e.id}: stored file (${row.payload.length} bytes) differs from disk (${file.length})`);
      const meta = e.metaFile ? fs.readFileSync(path.join(dir, e.metaFile), "utf8") : null;
      if (meta !== row.meta) bytes.push(`${e.id}: stored metadata differs from ${e.metaFile}`);
    }
    check(bytes.length === 0, "file and metadata match the disk byte for byte", bytes);
    const fmt: string[] = [];
    for (const { e, row } of ok) {
      const p = planRec.get(e.id);
      if (!p) {
        fmt.push(`${e.id}: not in meetings.json`);
        continue;
      }
      const kind = expectedKind(p.r.tool, parseMess(p.r.mess));
      const wantFormat = kind === "meet_doc" || kind.endsWith("blocks") || kind === "plain_text" || kind === "zoom_lines" ? "txt" : "vtt";
      if (row.tool !== p.r.tool) fmt.push(`${e.id}: tool ${row.tool}, expected ${p.r.tool}`);
      if (row.format !== e.format || row.format !== wantFormat) fmt.push(`${e.id}: format ${row.format}, manifest ${e.format}, expected ${wantFormat}`);
      if (row.file_name !== e.transcriptFile) fmt.push(`${e.id}: file name ${row.file_name}`);
    }
    check(fmt.length === 0, "tool as expected, format and file name as in manifest.json", fmt);

    // From here on: only parsed recordings that are in meetings.json.
    const recs = ok
      .filter((x) => x.row.rec_id !== null && planRec.has(x.e.id))
      .map((x) => {
        const p = planRec.get(x.e.id) as { m: PlanMeeting; r: PlanRecording; index: number };
        const mess = parseMess(p.r.mess);
        return {
          id: x.e.id,
          row: x.row,
          m: p.m,
          tool: p.r.tool,
          index: p.index,
          mess,
          kind: expectedKind(p.r.tool, mess),
          parts: partsOf.get(x.row.rec_id as string) ?? [],
          turns: turnsOf.get(x.row.rec_id as string) ?? [],
          file: fs.readFileSync(path.join(dir, x.e.transcriptFile), "utf8"),
        };
      });

    section("2. Meeting details vs the expected meetings (accounting for defects)");
    const bad = { title: [] as string[], start: [] as string[], dur: [] as string[], lang: [] as string[], org: [] as string[] };
    let glitched = 0;
    let late = 0;
    let untimed = 0;
    for (const r of recs) {
      const { m, mess, row } = r;
      if (row.title !== m.title) bad.title.push(`${r.id}: "${row.title}", expected "${m.title}"`);

      const start = row.started_at === null ? null : row.started_at.getTime();
      if (mess.noTime) {
        untimed++;
        if (start !== null || row.duration_sec !== null) bad.start.push(`${r.id}: expected no time, database ${iso(start)}, ${row.duration_sec} s`);
      } else if (mess.glitch) {
        glitched++;
        if (start !== Date.parse(mess.glitch)) bad.start.push(`${r.id}: glitched time ${mess.glitch}, database ${iso(start)}`);
      } else {
        if (mess.lateMin) late++;
        const base = Date.parse(m.started_at) + mess.lateMin * 60_000;
        const shift = start === null ? null : (start - base) / 1000;
        const okShift = shift !== null && (r.index === 0 ? shift === 0 : shift >= 0 && shift <= 15);
        if (!okShift) bad.start.push(`${r.id}: start ${iso(start)}, expected ${iso(base)}${r.index ? " + 0…15 s" : ""}`);
      }
      if (!mess.noTime) {
        const expected = (m.duration_min - mess.lateMin) * 60;
        const d = row.duration_sec === null ? null : row.duration_sec - expected;
        if (d === null || d < -60 || d > 90) bad.dur.push(`${r.id}: ${row.duration_sec} s, expected about ${expected} s`);
      }

      const lang = mess.wrongLanguage ? (m.language !== "en" ? "en" : "de") : m.language;
      if (row.language !== lang) bad.lang.push(`${r.id}: ${row.language}, expected ${lang}${mess.wrongLanguage ? " (wrong language)" : ""}`);

      const orgEmail = personEmail(m.organizer, mess, people);
      const orgEmp = linksFor(orgEmail).employee;
      if (row.organizer_email !== orgEmail || n(row.organizer_employee_id) !== orgEmp) {
        bad.org.push(`${r.id}: ${row.organizer_email} → ${row.organizer_employee_id}, expected ${orgEmail} → ${orgEmp}`);
      }
    }
    check(bad.title.length === 0, `title as expected: ${recs.length - bad.title.length} of ${recs.length}`, bad.title);
    check(
      bad.start.length === 0,
      `start matches (glitched time ${glitched}, no time ${untimed}, late start ${late}, second copy shifted up to 15 s)`,
      bad.start,
    );
    check(bad.dur.length === 0, "duration as expected (minus a late start; tolerance −60…+90 s)", bad.dur);
    check(bad.lang.length === 0, "transcription language matches (a different one for wrong_language)", bad.lang);
    check(bad.org.length === 0, "organizer email and organizer employee as expected", bad.org);

    section("3. Participants and links to people");
    const listBad: string[] = [];
    const textBad: string[] = [];
    let listRecs = 0;
    let textRecs = 0;
    for (const r of recs) {
      const got = r.parts.map(
        (p) => `${p.display_name} | ${p.email ?? "—"} | ${p.source} | E${p.employee_id ?? "-"} K${p.contact_id ?? "-"} A${p.candidate_id ?? "-"}`,
      );
      let want: string[];
      if (r.mess.noList) {
        textRecs++;
        // Expected: one row per distinct speaker label in the file, in order of appearance.
        const labels = fileSpeech(r.kind, r.file).labels;
        want = [...new Set(labels)].map((l) => `${l} | — | transcript | E- K- A-`);
        if (!sameList(got, want)) textBad.push(`${r.id}: database [${got.join("; ")}], expected [${want.join("; ")}]`);
      } else {
        listRecs++;
        want = expectedList(r.m, r.mess, people).map((v) => {
          const l = linksFor(v.email);
          return `${v.label} | ${v.email ?? "—"} | list | E${l.employee ?? "-"} K${l.contact ?? "-"} A${l.candidate ?? "-"}`;
        });
        const diffs = want.map((w, i) => (got[i] === w ? null : `${r.id}: #${i + 1} database "${got[i] ?? "none"}", expected "${w}"`));
        if (got.length > want.length) diffs.push(`${r.id}: extra participants: ${got.slice(want.length).join("; ")}`);
        listBad.push(...diffs.filter((x): x is string => x !== null));
      }
    }
    check(listBad.length === 0, `participant list, emails and links as expected: recordings with a list ${listRecs}`, listBad);
    check(
      textBad.length === 0,
      `without a participant list: labels from the text, no emails or links: recordings ${textRecs}`,
      textBad,
    );

    const allParts = recs.flatMap((r) => r.parts.map((p) => ({ r, p })));
    const linked = (p: DbParticipant) => p.employee_id !== null || p.contact_id !== null || p.candidate_id !== null;
    const noEmailLinked = allParts.filter(({ p }) => p.email === null && linked(p));
    check(
      noEmailLinked.length === 0,
      `a participant without an email is linked to nobody: such participants ${allParts.filter(({ p }) => p.email === null).length}`,
      noEmailLinked.map(({ r, p }) => `${r.id}: ${p.display_name} linked without an email`),
    );
    const special: string[] = [];
    const specialBad: string[] = [];
    for (const r of recs) {
      for (const [label, kind] of [
        ...[...r.mess.device.values()].map((l) => [l, "device"]),
        ...[...r.mess.phone.values()].map((l) => [l, "phone"]),
        ...[...new Set(r.mess.roomOf.values())].map((l) => [l, "meeting room"]),
      ]) {
        const ps = r.parts.filter((p) => p.display_name === label || p.display_name.endsWith(`(${label})`));
        special.push(`${kind} "${label}" (${r.id}): ${ps.length ? `rows ${ps.length}` : "not among participants"}`);
        if (ps.length === 0 || ps.some((p) => p.email !== null || linked(p))) specialBad.push(`${r.id}: ${kind} "${label}" — ${ps.length ? "has an email or link" : "not found"}`);
      }
    }
    check(specialBad.length === 0, "devices, meeting rooms and phones are among participants and linked to nobody", specialBad.length ? specialBad : special);
    const alt: string[] = [];
    const altBad: string[] = [];
    for (const r of recs) {
      for (const e of r.mess.altEmail) {
        const addr = personEmail(e, r.mess, people);
        const p = r.parts.find((x) => x.email === addr);
        const wantId = testIdToRowId("employees", e);
        const isOrg = r.m.organizer === e;
        const orgOk = !isOrg || (r.row.organizer_email === addr && n(r.row.organizer_employee_id) === wantId);
        const line = `${r.id}: ${addr} → employee ${p?.employee_id ?? "none"}${isOrg ? `, organizer → ${r.row.organizer_employee_id}` : ""}`;
        alt.push(line);
        if (!p || n(p.employee_id) !== wantId || !orgOk) altBad.push(line + `, expected ${wantId}`);
      }
    }
    check(
      altBad.length === 0,
      `a join from an alternate address is linked to the employee${alt.length ? "" : " (no such recordings in the selection)"}`,
      altBad.length ? altBad : alt,
    );
    const both = allParts.filter(({ p }) => p.contact_id !== null && p.candidate_id !== null);
    const bothWant = allParts.filter(({ p }) => {
      const l = linksFor(p.email);
      return l.contact !== null && l.candidate !== null;
    });
    check(
      both.length === bothWant.length,
      `an email in both contacts and candidates gets both links: ${both.length} of ${bothWant.length}`,
      both.map(({ r, p }) => `${r.id}: ${p.display_name} → contact ${p.contact_id}, candidate ${p.candidate_id}`),
    );

    section("4. Turns");
    const t = { none: [] as string[], text: [] as string[], labels: [] as string[], plain: [] as string[], merged: [] as string[], time: [] as string[] };
    for (const r of recs) {
      const ts = r.turns;
      if (ts.length === 0 || ts.some((x, i) => x.seq !== i + 1)) {
        t.none.push(`${r.id}: turns ${ts.length}, numbering is not 1…n`);
        continue;
      }
      const dbWords = words(ts.map((x) => x.text).join(" "));
      const fromFile = fileSpeech(r.kind, r.file);
      if (!sameList(dbWords, fromFile.words)) t.text.push(`${r.id}: ${firstDiff(dbWords, fromFile.words)}`);
      // Unlabelled turns are skipped here; the plain-text check covers them.
      const dbLabels = collapse(ts.map((x) => x.speaker_name).filter((x) => x !== null));
      if (!sameList(dbLabels, collapse(fromFile.labels))) {
        t.labels.push(`${r.id}: label runs in the database ${dbLabels.length}, in the file ${collapse(fromFile.labels).length}`);
      }
      if (r.kind === "plain_text") {
        if (ts.length < 2 || ts.some((x) => x.speaker_name !== null)) t.plain.push(`${r.id}: turns ${ts.length}, labelled ${ts.filter((x) => x.speaker_name !== null).length}`);
      } else if (ts.some((x) => x.speaker_name === null)) {
        t.plain.push(`${r.id}: unlabelled turns ${ts.filter((x) => x.speaker_name === null).length}`);
      }
      if (r.tool !== "meet" && ts.some((x, i) => i > 0 && x.speaker_name !== null && x.speaker_name === ts[i - 1].speaker_name)) {
        t.merged.push(`${r.id}: consecutive chunks from the same speaker`);
      }
      const timed = r.kind === "zoom_vtt" || r.kind === "teams_vtt";
      const offs = ts.map((x) => x.offset_sec);
      if (timed ? offs.some((o, i) => o === null || (i > 0 && o < (offs[i - 1] as number))) : offs.some((o) => o !== null)) {
        t.time.push(`${r.id}: ${timed ? "time missing or going backwards" : "time present although the file has none"}`);
      }
    }
    check(t.none.length === 0, `every recording has turns numbered 1…n; total turns ${recs.reduce((s, r) => s + r.turns.length, 0)}`, t.none);
    check(t.text.length === 0, "concatenated turn text matches the file word for word (nothing lost)", t.text);
    check(t.labels.length === 0, "speaker labels as in the file", t.labels);
    check(t.plain.length === 0, "plain text has turns without labels; everything else has a label on every turn", t.plain);
    check(t.merged.length === 0, "Zoom and Teams chunks are merged: consecutive turns have different speakers", t.merged);
    check(t.time.length === 0, "turn times exist for .vtt and never go backwards; files without times have none", t.time);

    section("5. Key phrases from the expected meetings");
    const factBad: string[] = [];
    const skipped: string[] = [];
    let found = 0;
    for (const r of recs) {
      for (const f of r.m.key_facts ?? []) {
        if (r.mess.wrongLanguage) {
          skipped.push(`${r.id} ${f.id}: wrong language`);
          continue;
        }
        const phrase = applyMisheard(f.text, r.mess.misheard);
        if (r.turns.some((x) => x.text.includes(phrase))) {
          found++;
          if (phrase !== f.text) skipped.push(`${r.id} ${f.id}: found with a misheard word`);
          continue;
        }
        const all = r.turns.map((x) => x.text).join(" ");
        if (r.mess.lateMin && !all.includes(phrase)) {
          skipped.push(`${r.id} ${f.id}: cut off by a late start`);
          continue;
        }
        factBad.push(`${r.id} ${f.id}: ${all.includes(phrase) ? "split across turns" : "not in the text"} — "${phrase.slice(0, 60)}"`);
      }
    }
    check(factBad.length === 0, `each phrase lies entirely inside one turn: found ${found}`, factBad);
    for (const s of skipped) info(s);

    section("6. Reload (in a transaction that is rolled back)");
    await db.query("BEGIN");
    try {
      const before = await fingerprint(db);
      const results = await loadRecordings(db, dir, entries, "savepoint");
      const after = await fingerprint(db);
      const changed = [...before.keys()].filter((k) => before.get(k) !== after.get(k));
      const notSame = results.filter((x) => x.status !== "unchanged" || x.raw !== "existing");
      check(
        changed.length === 0 && notSame.length === 0,
        `rerunning db:load-recordings changes nothing: unchanged ${results.length - notSame.length} of ${results.length}`,
        [
          ...changed.map((k) => `table changed: ${k}`),
          ...notSame.map((x) => `${x.id}: ${x.status}${x.reason ? ` (${x.reason})` : ""}, raw ${x.raw}`),
        ],
      );
    } finally {
      await db.query("ROLLBACK");
    }

    section("7. Overview after loading (whole database; informational, not errors)");
    const s = (
      await db.query<Record<string, string>>(
        `WITH p AS (SELECT *, (employee_id IS NOT NULL OR contact_id IS NOT NULL OR candidate_id IS NOT NULL) AS linked
                      FROM mm.participants)
         SELECT (SELECT count(*) FROM mm.recordings) AS recordings,
                (SELECT count(*) FROM p) AS participants,
                (SELECT count(*) FROM mm.turns) AS turns,
                (SELECT count(*) FROM p WHERE employee_id IS NOT NULL) AS p_emp,
                (SELECT count(*) FROM p WHERE contact_id IS NOT NULL) AS p_con,
                (SELECT count(*) FROM p WHERE candidate_id IS NOT NULL) AS p_cand,
                (SELECT count(*) FROM p WHERE NOT linked) AS p_none,
                (SELECT count(*) FROM p WHERE NOT linked AND email IS NOT NULL) AS p_none_email,
                (SELECT count(*) FROM p WHERE source = 'transcript') AS p_text,
                (SELECT count(*) FROM mm.recordings r
                  WHERE NOT EXISTS (SELECT 1 FROM p WHERE p.recording_id = r.id AND p.source = 'list')) AS no_list,
                (SELECT count(*) FROM mm.recordings WHERE started_at IS NULL) AS no_time,
                (SELECT count(*) FROM mm.recordings WHERE organizer_email IS NULL) AS no_org_email,
                (SELECT count(*) FROM mm.recordings WHERE organizer_employee_id IS NULL) AS no_org_emp,
                (SELECT string_agg(rr.file_name || CASE WHEN r.organizer_employee_id IS NULL THEN '' ELSE '*' END,
                                   ', ' ORDER BY rr.file_name)
                   FROM mm.recordings r JOIN mm.raw_recordings rr ON rr.id = r.raw_id
                  WHERE NOT EXISTS (SELECT 1 FROM p WHERE p.recording_id = r.id AND p.linked)) AS rec_unlinked,
                (SELECT count(*) FROM mm.recordings r
                  WHERE NOT EXISTS (SELECT 1 FROM p WHERE p.recording_id = r.id AND p.linked)) AS rec_unlinked_n`,
      )
    ).rows[0];
    info(`recordings ${s.recordings}, participants ${s.participants} (from text ${s.p_text}), turns ${s.turns}`);
    info(`participants linked: to an employee ${s.p_emp}, a contact ${s.p_con}, a candidate ${s.p_cand}`);
    info(`recordings without a participant list ${s.no_list}, without time ${s.no_time}, without organizer email ${s.no_org_email}, organizer not among employees ${s.no_org_emp}`);
    info(`participants with no link: ${s.p_none} (email not in the lists ${s.p_none_email}, no email ${Number(s.p_none) - Number(s.p_none_email)})`);
    info(`recordings where no participant is linked: ${s.rec_unlinked_n}${s.rec_unlinked ? ` — ${s.rec_unlinked.replace(/\.(txt|vtt)/g, "")} (* organizer found)` : ""}`);
  } finally {
    await db.end().catch(() => undefined);
  }

  console.log(`\nSummary: checks ${total}, errors ${failed}`);
  console.log(failed === 0 ? "ALL MATCH" : "THERE ARE ERRORS");
  if (failed) process.exitCode = 1;
}

main().catch((e: unknown) => {
  console.error("Check did not run:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
