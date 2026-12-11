// Recall of the statements table against the reference.
//
// Reference: tests/fixtures/meetings.json, where each meeting has key_facts (id,
// speaker, phrase). A fact is located in the turn whose normalized text contains it.
// In a noisy copy the fact is often garbled; then the turn (or two adjacent turns)
// with the most fact words is taken if at least 60% match, marked "approx". Otherwise
// the fact is absent from that recording (e.g. the recording started later); such
// pairs are excluded from recall and listed separately.
//
// Recall is computed per fact × recording pair: statements are extracted per recording,
// and a person may have access to only one copy. A fact is covered if its turn lies
// inside at least one statement of the recording (first_turn_seq ≤ seq ≤ last_turn_seq).

import fs from "node:fs";

import type { ClientBase } from "pg";

import { SAMPLE_RECORDINGS } from "../../scripts/lib/statements-sample";
import { fixturePath } from "./fixtures";

/** Normalizes text for comparison: case, whitespace, quotes, dashes, markdown emphasis. */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[—–]/g, "-")
    .replace(/[*_`]/g, "")
    .replace(/\s+%/g, "%")
    .replace(/\s+/g, " ")
    .trim();
}

type PlanFact = { id: string; speaker: string; text: string };
type PlanRecording = { id: string; tool: string; mess: string[] };
export type PlanMeeting = {
  id: string;
  kind: string;
  title: string;
  language: string;
  key_facts: PlanFact[];
  recordings: PlanRecording[];
};

export function readPlanMeetings(): PlanMeeting[] {
  return JSON.parse(fs.readFileSync(fixturePath("meetings.json"), "utf8")) as PlanMeeting[];
}

function isNoisy(mess: string[]): boolean {
  return mess.some((m) => m.startsWith("asr_noise") || m.startsWith("misheard") || m === "wrong_language");
}

export type DbTurn = { seq: number; speaker: string | null; text: string };
export type DbRecording = { id: number; name: string; meetingId: number; turns: DbTurn[] };

export async function loadDbRecordings(db: ClientBase): Promise<Map<string, DbRecording>> {
  const recs = (
    await db.query<{ id: string; name: string; meeting_id: string }>(
      `SELECT r.id, regexp_replace(rr.file_name, '\\.[^.]*$', '') AS name, r.meeting_id
         FROM mm.recordings r JOIN mm.raw_recordings rr ON rr.id = r.raw_id`,
    )
  ).rows;
  const byId = new Map<number, DbRecording>();
  for (const r of recs) byId.set(Number(r.id), { id: Number(r.id), name: r.name, meetingId: Number(r.meeting_id), turns: [] });
  for (const t of (
    await db.query<{ recording_id: string; seq: number; speaker_name: string | null; text: string }>(
      "SELECT recording_id, seq, speaker_name, text FROM mm.turns ORDER BY recording_id, seq",
    )
  ).rows) {
    byId.get(Number(t.recording_id))?.turns.push({ seq: t.seq, speaker: t.speaker_name, text: t.text });
  }
  return new Map([...byId.values()].map((r) => [r.name, r]));
}

// ───────── Locating facts in turns ─────────

const words = (s: string) =>
  normalize(s)
    .replace(/[^\p{L}\p{N}%]+/gu, " ")
    .split(" ")
    .filter((w) => w.length >= 3);

export type FactPair = {
  factId: string;
  meeting: string;
  kind: string;
  language: string;
  title: string;
  speaker: string;
  text: string;
  recName: string;
  recId: number;
  mess: string[];
  noisy: boolean;
  sample: boolean;
  /** exact: verbatim; approx: by most of the words; absent: not in this recording. */
  how: "exact" | "approx" | "absent";
  /** The fact's turns (one, or two adjacent). */
  seqs: number[];
  /** Share of the fact's words found in the turn (for approx). */
  share: number;
  turnText: string;
};

export function locateFacts(plan: PlanMeeting[], recs: Map<string, DbRecording>): FactPair[] {
  const sample = new Set<string>(SAMPLE_RECORDINGS);
  const out: FactPair[] = [];
  for (const m of plan) {
    for (const f of m.key_facts) {
      for (const pr of m.recordings) {
        const rec = recs.get(pr.id);
        if (!rec) continue;
        const base = {
          factId: f.id,
          meeting: m.id,
          kind: m.kind,
          language: m.language,
          title: m.title,
          speaker: f.speaker,
          text: f.text,
          recName: rec.name,
          recId: rec.id,
          mess: pr.mess,
          noisy: isNoisy(pr.mess),
          sample: sample.has(rec.name),
        };
        const needle = normalize(f.text);
        const exact = rec.turns.find((t) => normalize(t.text).includes(needle));
        if (exact) {
          out.push({ ...base, how: "exact", seqs: [exact.seq], share: 1, turnText: exact.text });
          continue;
        }
        const fw = [...new Set(words(f.text))];
        let best: { seqs: number[]; share: number; text: string } = { seqs: [], share: 0, text: "" };
        for (let i = 0; i < rec.turns.length; i++) {
          const one = rec.turns[i];
          const cands: { seqs: number[]; text: string }[] = [{ seqs: [one.seq], text: one.text }];
          if (i + 1 < rec.turns.length) {
            const two = rec.turns[i + 1];
            cands.push({ seqs: [one.seq, two.seq], text: `${one.text} ${two.text}` });
          }
          for (const c of cands) {
            const tw = new Set(words(c.text));
            const share = fw.length ? fw.filter((w) => tw.has(w)).length / fw.length : 0;
            // Two turns win only if they match noticeably better than one.
            if (share > best.share + (c.seqs.length > 1 ? 0.1 : 0)) best = { seqs: c.seqs, share, text: c.text };
          }
        }
        if (best.share >= 0.6) out.push({ ...base, how: "approx", seqs: best.seqs, share: best.share, turnText: best.text });
        else out.push({ ...base, how: "absent", seqs: [], share: best.share, turnText: best.text });
      }
    }
  }
  return out;
}

// ───────── Statements and coverage ─────────

export type StatementRow = { first: number; last: number; gist: string; topics: string[] };

/** Statements from the database: recording id → rows. */
export async function loadDbStatements(db: ClientBase): Promise<Map<number, StatementRow[]>> {
  const res = await db.query<{ recording_id: string; first_turn_seq: number; last_turn_seq: number; gist: string; topics: string[] | null }>(
    `SELECT s.recording_id, s.first_turn_seq, s.last_turn_seq, s.gist,
            array_remove(array_agg(t.key ORDER BY t.key), NULL) AS topics
       FROM mm.statements s
       LEFT JOIN mm.statement_topics st ON st.statement_id = s.id
       LEFT JOIN mm.topics t ON t.id = st.topic_id
      GROUP BY s.id
      ORDER BY s.recording_id, s.first_turn_seq, s.id`,
  );
  const out = new Map<number, StatementRow[]>();
  for (const r of res.rows) {
    const rec = Number(r.recording_id);
    out.set(rec, [...(out.get(rec) ?? []), { first: r.first_turn_seq, last: r.last_turn_seq, gist: r.gist, topics: r.topics ?? [] }]);
  }
  return out;
}

export type Coverage = FactPair & {
  /** The recording has statements. */
  processed: boolean;
  covered: boolean;
  /** Not covered, but a statement touches an adjacent turn (±1). */
  near: boolean;
  covering: StatementRow[];
};

export function coverage(pairs: FactPair[], statements: Map<number, StatementRow[]>): Coverage[] {
  return pairs.map((p) => {
    const rows = statements.get(p.recId);
    const processed = rows !== undefined && rows.length > 0;
    const covering = (rows ?? []).filter((s) => p.seqs.some((q) => s.first <= q && q <= s.last));
    const near =
      covering.length === 0 && (rows ?? []).some((s) => p.seqs.some((q) => s.first <= q + 1 && q - 1 <= s.last));
    return { ...p, processed, covered: covering.length > 0, near, covering };
  });
}

// ───────── Tables ─────────

export function pct(a: number, b: number): string {
  return b === 0 ? "—" : `${((100 * a) / b).toFixed(0)}%`;
}

/** Recall table rows by group: group | facts | covered | share. */
export function recallBy(cov: Coverage[], key: (c: Coverage) => string): string[][] {
  const groups = new Map<string, Coverage[]>();
  for (const c of cov) groups.set(key(c), [...(groups.get(key(c)) ?? []), c]);
  return [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([g, cs]) => {
      const n = cs.length;
      const ok = cs.filter((c) => c.covered).length;
      return [g, String(n), String(ok), pct(ok, n)];
    });
}

export function table(head: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [line(head), line(head.map(() => "---")), ...rows.map(line)].join("\n");
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Number of the recording's turns that fall inside at least one statement. */
export function turnsCovered(rec: DbRecording, rows: StatementRow[]): number {
  const seqs = new Set(rec.turns.map((t) => t.seq));
  const hit = new Set<number>();
  for (const s of rows) for (let q = s.first; q <= s.last; q++) if (seqs.has(q)) hit.add(q);
  return hit.size;
}
