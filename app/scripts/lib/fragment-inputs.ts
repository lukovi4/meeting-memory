// Inputs for db:build-fragments: recordings, header details, turns and their hash.

import type { ClientBase } from "pg";

import { whoOf } from "../../src/lib/chat/who";
import { buildFragments, type BuiltFragment, type FragmentTurn, type HeaderInfo } from "../../src/lib/search/fragments";
import { turnsHashSql } from "../../src/lib/statements/freshness";

export type Rec = { id: number; name: string; title: string; date: string | null; language: string | null };

export async function loadRecordings(db: ClientBase, names: string[] | null): Promise<Rec[]> {
  const res = await db.query<{ id: string; name: string; title: string | null; date: string | null; language: string | null }>(
    `SELECT r.id, regexp_replace(rr.file_name, '\\.[^.]*$', '') AS name, r.title, r.language,
            to_char(r.started_at AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD') AS date
       FROM mm.recordings r JOIN mm.raw_recordings rr ON rr.id = r.raw_id
      ORDER BY r.id`,
  );
  const all = res.rows.map((r) => ({ id: Number(r.id), name: r.name, title: r.title ?? "(no title)", date: r.date, language: r.language }));
  if (!names) return all;
  const byName = new Map(all.map((r) => [r.name, r]));
  const missing = names.filter((n) => !byName.has(n));
  if (missing.length) throw new Error(`no such recordings: ${missing.join(", ")}`);
  return names.map((n) => byName.get(n)!);
}

/** Header details from the recording itself: clients and participants with their side. */
async function loadHeaders(db: ClientBase, ids: number[]): Promise<Map<number, { clients: string[]; people: { name: string; who: string }[] }>> {
  const out = new Map<number, { clients: string[]; people: { name: string; who: string }[] }>();
  for (const id of ids) out.set(id, { clients: [], people: [] });
  const clients = await db.query<{ recording_id: string; name: string }>(
    `SELECT rc.recording_id, c.name FROM mm.recording_companies rc JOIN mm.companies c ON c.id = rc.company_id
      WHERE rc.recording_id = ANY ($1::bigint[]) ORDER BY rc.recording_id, c.name`,
    [ids],
  );
  for (const c of clients.rows) out.get(Number(c.recording_id))?.clients.push(c.name);
  // Same participant side as the chat uses (archive.ts, loadMeetings).
  const people = await db.query<{
    recording_id: string;
    display_name: string;
    linked_name: string | null;
    is_employee: boolean;
    employee_left: boolean;
    company: string | null;
    is_candidate: boolean;
  }>(
    `SELECT p.recording_id, p.display_name,
            coalesce(e.full_name, k.full_name, ca.full_name) AS linked_name,
            e.id IS NOT NULL AS is_employee, e.removed_at IS NOT NULL AS employee_left,
            coalesce(kc.name, dc.name) AS company, ca.id IS NOT NULL AS is_candidate
       FROM mm.participants p
       LEFT JOIN mm.employees e ON e.id = p.employee_id
       LEFT JOIN mm.contacts k ON k.id = p.contact_id
       LEFT JOIN mm.companies kc ON kc.id = k.company_id
       LEFT JOIN mm.candidates ca ON ca.id = p.candidate_id
       LEFT JOIN LATERAL (
         SELECT c.name FROM mm.companies c
          WHERE p.employee_id IS NULL AND p.contact_id IS NULL AND p.candidate_id IS NULL
            AND p.email IS NOT NULL AND split_part(p.email, '@', 2) = ANY (c.email_domains)
          ORDER BY c.id LIMIT 1) dc ON true
      WHERE p.recording_id = ANY ($1::bigint[])
      ORDER BY p.recording_id, p.id`,
    [ids],
  );
  for (const p of people.rows) {
    const entry = out.get(Number(p.recording_id));
    if (!entry) continue;
    const linked = p.linked_name && p.linked_name.toLowerCase() !== p.display_name.toLowerCase() ? p.linked_name : null;
    const name = linked ? `${p.display_name} (${linked})` : p.display_name;
    if (!entry.people.some((x) => x.name === name)) entry.people.push({ name, who: whoOf(p) });
  }
  return out;
}

async function loadTurns(db: ClientBase, ids: number[]): Promise<{ turns: Map<number, FragmentTurn[]>; hashes: Map<number, string> }> {
  const turns = new Map<number, FragmentTurn[]>();
  const res = await db.query<{ recording_id: string; seq: number; speaker_name: string | null; offset_sec: number | null; text: string }>(
    "SELECT recording_id, seq, speaker_name, offset_sec, text FROM mm.turns WHERE recording_id = ANY ($1::bigint[]) ORDER BY recording_id, seq",
    [ids],
  );
  for (const t of res.rows) {
    const id = Number(t.recording_id);
    if (!turns.has(id)) turns.set(id, []);
    turns.get(id)!.push({ seq: t.seq, speaker: t.speaker_name, offsetSec: t.offset_sec, text: t.text });
  }
  const h = await db.query<{ recording_id: string; turns_hash: string }>(
    `SELECT t.recording_id, ${turnsHashSql("t")} AS turns_hash FROM mm.turns t WHERE t.recording_id = ANY ($1::bigint[]) GROUP BY t.recording_id`,
    [ids],
  );
  return { turns, hashes: new Map(h.rows.map((r) => [Number(r.recording_id), r.turns_hash])) };
}

/** Fragments per recording with the turns hash; recordings without turns are skipped. */
export async function planFragments(
  db: ClientBase,
  recs: Rec[],
  opts: { targetWords: number; maxSeconds?: number | null },
): Promise<{ rec: Rec; turnsHash: string; fragments: BuiltFragment[] }[]> {
  const ids = recs.map((r) => r.id);
  const headers = await loadHeaders(db, ids);
  const { turns, hashes } = await loadTurns(db, ids);
  const out: { rec: Rec; turnsHash: string; fragments: BuiltFragment[] }[] = [];
  for (const rec of recs) {
    const t = turns.get(rec.id) ?? [];
    if (t.length === 0) continue;
    const h = headers.get(rec.id)!;
    const info: HeaderInfo = { title: rec.title, date: rec.date, clients: h.clients, people: h.people };
    out.push({ rec, turnsHash: hashes.get(rec.id)!, fragments: buildFragments(t, info, rec.language, { targetWords: opts.targetWords, maxSeconds: opts.maxSeconds ?? null }) });
  }
  return out;
}
