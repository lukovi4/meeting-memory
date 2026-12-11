// npm run db:build-fragments (in app/): search fragments — windows of whole turns with
// a header, their full-text words (a stored column computed by the database) and Voyage
// embeddings; plus any missing statement-gist embeddings.
//
//   npm run db:build-fragments                          all recordings: rebuild changed fragments
//                                                       (turns, header, model), leave the rest;
//                                                       the from-scratch order runs it after fixtures:answer-questions
//   npm run db:build-fragments -- --recordings R007,R031 selected recordings (file name without extension)
//   ... --from-scratch                                  rebuild the selected recordings from scratch (new embeddings)
//   ... --target-words 150                              words per window (default FRAGMENT_TARGET_WORDS)
//   ... --max-seconds 120                               also close a window by time (to compare sizes)
//   ... --no-statements                                 skip statement-gist embeddings
//   ... --dry-run                                       only slice and print the numbers: no Voyage, no writes
//
// A rerun with no changes sends nothing to Voyage: a recording whose fragments match the
// stored ones (bounds, header, text, model, turns hash) is skipped; for a changed
// recording only fragments whose text is not among the stored ones are embedded again.
//
// Voyage token usage is printed and appended to logs/voyage-usage.jsonl. The key is never printed.

import fs from "node:fs";
import path from "node:path";

import type { ClientBase } from "pg";

import { safe } from "../src/lib/checks";
import { createDbClient } from "../src/lib/db";
import { FRAGMENT_TARGET_WORDS, fragmentDocument, type BuiltFragment } from "../src/lib/search/fragments";
import { loadRecordings, planFragments, type Rec } from "./lib/fragment-inputs";
import { embedMissingGists } from "../src/lib/search/statement-vectors";
import { EMBEDDING_MODEL, embedTexts, vectorLiteral, voyageReducedLimits } from "../src/lib/search/voyage";

const LOG_DIR = path.join(process.cwd(), "logs");
const USAGE_FILE = path.join(LOG_DIR, "voyage-usage.jsonl");

function parseArgs(argv: string[]) {
  let recordings: string[] | null = null;
  let fromScratch = false;
  let targetWords = FRAGMENT_TARGET_WORDS;
  let maxSeconds: number | null = null;
  let statements = true;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--recordings") recordings = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--from-scratch") fromScratch = true;
    else if (a === "--target-words") targetWords = Number(argv[++i]);
    else if (a === "--max-seconds") maxSeconds = Number(argv[++i]);
    else if (a === "--no-statements") statements = false;
    else if (a === "--dry-run") dryRun = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (!Number.isInteger(targetWords) || targetWords < 10) throw new Error("--target-words must be an integer of at least 10");
  if (maxSeconds !== null && (!Number.isFinite(maxSeconds) || maxSeconds <= 0)) throw new Error("--max-seconds must be a number greater than zero");
  return { recordings, fromScratch, targetWords, maxSeconds, statements, dryRun };
}

type RecordingPlan = {
  rec: Rec;
  turnsHash: string;
  fragments: BuiltFragment[];
  /** Fragments match the stored ones, so the recording is left alone. */
  unchanged: boolean;
};

type ExistingRow = { id: number; first: number; last: number; header: string; text: string; tsConfig: string; model: string; turnsHash: string };

async function loadExisting(db: ClientBase, ids: number[]): Promise<Map<number, ExistingRow[]>> {
  const res = await db.query<{ id: string; recording_id: string; first_turn_seq: number; last_turn_seq: number; header: string; text: string; ts_config: string; embedding_model: string; turns_hash: string }>(
    `SELECT id, recording_id, first_turn_seq, last_turn_seq, header, text, ts_config::text AS ts_config, embedding_model, turns_hash
       FROM mm.fragments WHERE recording_id = ANY ($1::bigint[]) ORDER BY recording_id, first_turn_seq`,
    [ids],
  );
  const out = new Map<number, ExistingRow[]>();
  for (const r of res.rows) {
    const id = Number(r.recording_id);
    if (!out.has(id)) out.set(id, []);
    out.get(id)!.push({ id: Number(r.id), first: r.first_turn_seq, last: r.last_turn_seq, header: r.header, text: r.text, tsConfig: r.ts_config, model: r.embedding_model, turnsHash: r.turns_hash });
  }
  return out;
}

const docKey = (header: string, text: string) => `${header}\u0000${text}`;

function sameSet(fr: BuiltFragment[], ex: ExistingRow[], turnsHash: string): boolean {
  if (fr.length !== ex.length) return false;
  return fr.every((f, i) => {
    const e = ex[i];
    return e.first === f.firstSeq && e.last === f.lastSeq && e.header === f.header && e.text === f.text && e.tsConfig === f.tsConfig && e.model === EMBEDDING_MODEL && e.turnsHash === turnsHash;
  });
}

function stats(xs: number[]): string {
  if (!xs.length) return "—";
  const s = [...xs].sort((a, b) => a - b);
  const avg = s.reduce((a, b) => a + b, 0) / s.length;
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return `mean ${avg.toFixed(1)}, median ${q(0.5)}, p10 ${q(0.1)}, p90 ${q(0.9)}, range ${s[0]}–${s[s.length - 1]}`;
}

function logUsage(entry: Record<string, unknown>): void {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.appendFileSync(USAGE_FILE, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const started = performance.now();
  const db = createDbClient();
  await db.connect();
  try {
    const recs = await loadRecordings(db, args.recordings);
    const ids = recs.map((r) => r.id);
    const built = await planFragments(db, recs, { targetWords: args.targetWords, maxSeconds: args.maxSeconds });
    const existing = await loadExisting(db, ids);
    const plans: RecordingPlan[] = built.map((b) => ({
      ...b,
      unchanged: !args.fromScratch && sameSet(b.fragments, existing.get(b.rec.id) ?? [], b.turnsHash),
    }));

    const all = plans.flatMap((p) => p.fragments);
    console.log(
      `Recordings: ${plans.length}; fragments: ${all.length} (window ${args.targetWords} words${args.maxSeconds ? ` or ${args.maxSeconds} s` : ""}, overlap 1–2 turns)`,
    );
    console.log(`  turns per fragment: ${stats(all.map((f) => f.turns))}`);
    console.log(`  text words per fragment: ${stats(all.map((f) => f.words))}`);
    console.log(`  header characters: ${stats(all.map((f) => f.header.length))}`);
    const changed = plans.filter((p) => !p.unchanged);
    console.log(`  unchanged: ${plans.length - changed.length} recordings; to rebuild: ${changed.length}`);
    if (args.dryRun) {
      const sample = all[Math.floor(all.length / 2)];
      if (sample) console.log(`\nSample fragment (middle of the list):\n${fragmentDocument(sample.header, sample.text)}`);
      return;
    }

    // Embed only texts not already among the recording's stored fragments. Recordings
    // are processed in groups and each group is written at once, so an interrupted
    // build resumes where it stopped on the next run.
    let embedTokens = 0;
    let embedRequests = 0;
    let embedMs = 0;
    let waitMs = 0;
    let embedded = 0;
    let reused = 0;
    let written = 0;
    const GROUP = 8;
    if (changed.length) console.log(`\nVoyage embeddings (${EMBEDDING_MODEL})${voyageReducedLimits() ? ", reduced rate limits" : ""}:`);
    for (let g = 0; g < changed.length; g += GROUP) {
      const group = changed.slice(g, g + GROUP);
      const toEmbed: BuiltFragment[] = [];
      const reuse = new Map<BuiltFragment, number>(); // fragment → id of the stored fragment with the same text
      for (const p of group) {
        const prev = args.fromScratch ? [] : (existing.get(p.rec.id) ?? []).filter((e) => e.model === EMBEDDING_MODEL);
        const prevBy = new Map(prev.map((e) => [docKey(e.header, e.text), e.id]));
        for (const f of p.fragments) {
          const old = prevBy.get(docKey(f.header, f.text));
          if (old !== undefined) reuse.set(f, old);
          else toEmbed.push(f);
        }
      }
      const vectorOf = new Map<BuiltFragment, string>();
      if (toEmbed.length) {
        const res = await embedTexts(
          toEmbed.map((f) => fragmentDocument(f.header, f.text)),
          "document",
          { timeoutMs: 120_000, retries: 4, maxWaitMs: 3_600_000 },
        );
        embedTokens += res.tokens;
        embedRequests += res.requests;
        embedMs += res.ms;
        waitMs += res.waitMs;
        toEmbed.forEach((f, i) => vectorOf.set(f, vectorLiteral(res.vectors[i])));
      }
      const reusedIds = [...new Set(reuse.values())];
      const reusedVec = new Map<number, string>();
      if (reusedIds.length) {
        const r = await db.query<{ id: string; e: string }>("SELECT id, embedding::text AS e FROM mm.fragments WHERE id = ANY ($1::bigint[])", [reusedIds]);
        for (const row of r.rows) reusedVec.set(Number(row.id), row.e);
      }
      for (const p of group) {
        const rows = p.fragments.map((f) => {
          const old = reuse.get(f);
          const e = old !== undefined ? reusedVec.get(old) : vectorOf.get(f);
          if (!e) throw new Error(`no embedding for fragment ${p.rec.name}:${f.firstSeq}`);
          return { f, e };
        });
        await db.query("BEGIN");
        try {
          await db.query("DELETE FROM mm.fragments WHERE recording_id = $1", [p.rec.id]);
          await db.query(
            `INSERT INTO mm.fragments (recording_id, first_turn_seq, last_turn_seq, header, text, ts_config, embedding, embedding_model, turns_hash)
             SELECT $1, v.first, v.last, v.header, v.text, v.cfg::regconfig, v.e::mm.halfvec, $8, $9
               FROM unnest($2::int[], $3::int[], $4::text[], $5::text[], $6::text[], $7::text[]) AS v(first, last, header, text, cfg, e)`,
            [
              p.rec.id,
              rows.map((r) => r.f.firstSeq),
              rows.map((r) => r.f.lastSeq),
              rows.map((r) => r.f.header),
              rows.map((r) => r.f.text),
              rows.map((r) => r.f.tsConfig),
              rows.map((r) => r.e),
              EMBEDDING_MODEL,
              p.turnsHash,
            ],
          );
          await db.query("COMMIT");
          written += rows.length;
        } catch (e) {
          await db.query("ROLLBACK").catch(() => undefined);
          throw e;
        }
      }
      embedded += toEmbed.length;
      reused += reuse.size;
      console.log(
        `  recordings ${Math.min(g + GROUP, changed.length)} of ${changed.length}: fragments written ${written}; tokens ${embedTokens}; ` +
          `${((performance.now() - started) / 1000).toFixed(0)} s${waitMs ? ` (of which waiting for rate limits ${(waitMs / 1000).toFixed(0)} s)` : ""}`,
      );
    }
    console.log(
      `Fragments written: ${written} (${changed.length} recordings); newly embedded: ${embedded}, reused: ${reused}; ` +
        `Voyage tokens: ${embedTokens} in ${embedRequests} requests, ${(embedMs / 1000).toFixed(1)} s`,
    );

    let gist = { statements: 0, tokens: 0, requests: 0, ms: 0 };
    if (args.statements) {
      gist = await embedMissingGists(db, args.recordings ? ids : null, { timeoutMs: 120_000, retries: 4, maxWaitMs: 3_600_000 });
      console.log(`Statement-gist embeddings: ${gist.statements} new; Voyage tokens: ${gist.tokens} in ${gist.requests} requests`);
    }
    const total = await db.query<{ n: string; recs: string }>("SELECT count(*) AS n, count(DISTINCT recording_id) AS recs FROM mm.fragments");
    const st = await db.query<{ n: string; with_vec: string }>("SELECT count(*) AS n, count(gist_embedding) AS with_vec FROM mm.statements");
    console.log(`In the database: ${total.rows[0].n} fragments across ${total.rows[0].recs} recordings; statements with a gist embedding ${st.rows[0].with_vec} of ${st.rows[0].n}`);
    if (embedTokens || gist.tokens) {
      logUsage({
        command: "db:build-fragments",
        args: process.argv.slice(2),
        model: EMBEDDING_MODEL,
        fragmentTokens: embedTokens,
        gistTokens: gist.tokens,
        requests: embedRequests + gist.requests,
      });
    }
    console.log(`Done in ${((performance.now() - started) / 1000).toFixed(1)} s`);
  } finally {
    await db.end().catch(() => undefined);
  }
}

main().catch((e: unknown) => {
  console.error("Fragment build crashed:", safe(e));
  process.exitCode = 1;
});
