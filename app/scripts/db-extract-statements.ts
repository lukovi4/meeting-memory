// npm run db:extract-statements (in app/): the statements table — a summary of each
// recording written by a fast Claude model.
//
//   npm run db:extract-statements                         every recording without a fresh summary for the
//                                                         current prompt version: no statements yet, or stale
//                                                         ones (turns replaced after the summary); runs after
//                                                         db:load-recordings
//   npm run db:extract-statements -- --recordings R007,R031   selected recordings (file name without extension)
//   npm run db:extract-statements -- --sample             small sample of 10 recordings (no Acme meetings)
//   npm run db:extract-statements -- --held-out           everything except the sample (held-out check)
//   npm run db:extract-statements -- --all                all 125 recordings
//   ... --model claude-sonnet-5-5                         model (default claude-haiku-5-5)
//   ... --fallback-model claude-sonnet-5-5                model for a window the main model refused
//                                                         (default claude-sonnet-5-5; none to disable)
//   ... --effort low|medium|high                          thinking effort (default medium)
//   ... --from-scratch                                    also redo recordings that already have statements
//   ... --no-write                                        do not write to the database, only the run file (model comparison)
//   ... --concurrency 5                                   concurrent requests (4–6)
//
// Writes mm.topics (the current topic list), mm.statements and mm.statement_topics,
// then the gist embeddings of new statements (Voyage). Manual labels are kept. One
// transaction per recording: if any window of a recording fails, the recording stays
// as it was. Each statement stores the hash of the turns the model read
// (statements/freshness.ts); if a recording's turns changed during the run, it is not written.
//
// Run file: logs/statements-run-<model>-<time>.json with per-request usage and the
// accepted and dropped rows. Spend across runs accumulates in logs/statements-spend.jsonl;
// a run starts no new requests once it reaches SPEND_LIMIT_USD together with earlier runs.
// The API key is never printed or written to files.

import fs from "node:fs";
import path from "node:path";

import { safe } from "../src/lib/checks";
import { createClaudeClient } from "../src/lib/claude";
import { anthropicApiKey } from "../src/lib/config";
import { createDbClient } from "../src/lib/db";
import {
  collectRecording,
  DEFAULT_MAX_TOKENS,
  emptyUsage,
  addUsage,
  extractWindow,
  makeWindows,
  PRICES,
  runPool,
  type ExtractSettings,
  type RecordingInput,
  type RecordingResult,
  type Window,
  type WindowResult,
} from "../src/lib/statements/extract";
import { PROMPT_VERSION } from "../src/lib/statements/prompt";
import { turnsHashSql } from "../src/lib/statements/freshness";
import { currentTurnsHash, recordingsDone, replaceRecordingStatements, syncTopics } from "../src/lib/statements/store";
import { embedMissingGists } from "../src/lib/search/statement-vectors";
import { TOPIC_LIST_VERSION } from "../src/lib/statements/topics";
import { SAMPLE_RECORDINGS } from "./lib/statements-sample";

/** Claude spend limit across all extraction runs (budget $5, with headroom). */
const SPEND_LIMIT_USD = 4.5;
const LOG_DIR = path.join(process.cwd(), "logs");
const SPEND_FILE = path.join(LOG_DIR, "statements-spend.jsonl");

function arg(argv: string[], name: string): string | null {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

function spentBefore(): number {
  if (!fs.existsSync(SPEND_FILE)) return 0;
  return fs
    .readFileSync(SPEND_FILE, "utf8")
    .split("\n")
    .filter(Boolean)
    .reduce((s, line) => s + (JSON.parse(line) as { usd: number }).usd, 0);
}

function berlinDate(d: Date | null): string | null {
  return d ? new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(d) : null;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const model = arg(argv, "--model") ?? "claude-haiku-5-5";
  const fallbackArg = arg(argv, "--fallback-model") ?? "claude-sonnet-5-5";
  const fallbackModel = fallbackArg === "none" || fallbackArg === model ? null : fallbackArg;
  const effort = (arg(argv, "--effort") ?? "medium") as ExtractSettings["effort"];
  const concurrency = Number(arg(argv, "--concurrency") ?? 5);
  const fromScratch = argv.includes("--from-scratch");
  const noWrite = argv.includes("--no-write");
  const names = arg(argv, "--recordings")?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
  const selection = argv.includes("--sample")
    ? "sample"
    : argv.includes("--held-out")
      ? "held-out"
      : argv.includes("--all")
        ? "all"
        : names
          ? "list"
          : "missing";
  for (const m of [model, fallbackModel]) {
    if (m && !PRICES[m]) throw new Error(`no price for model ${m}; known: ${Object.keys(PRICES).join(", ")}`);
  }
  if (!["low", "medium", "high"].includes(effort)) throw new Error("--effort: low, medium or high");
  if (!(concurrency >= 1 && concurrency <= 6)) throw new Error("--concurrency: 1 to 6");
  const key = anthropicApiKey();
  if (!key) throw new Error("no API key (ANTHROPIC_API_KEY)");

  const settings: ExtractSettings = { model, fallbackModel, effort, maxTokens: DEFAULT_MAX_TOKENS };
  const db = createDbClient();
  await db.connect();
  try {
    const recs = (
      await db.query<{ id: string; name: string; title: string | null; started_at: Date | null; language: string | null }>(
        `SELECT r.id, regexp_replace(rr.file_name, '\\.[^.]*$', '') AS name, r.title, r.started_at, r.language
           FROM mm.recordings r JOIN mm.raw_recordings rr ON rr.id = r.raw_id
          ORDER BY r.id`,
      )
    ).rows;
    const sample = new Set<string>(SAMPLE_RECORDINGS);
    let chosen = recs;
    if (selection === "sample") chosen = recs.filter((r) => sample.has(r.name));
    if (selection === "held-out") chosen = recs.filter((r) => !sample.has(r.name));
    if (selection === "list") {
      const want = new Set(names);
      chosen = recs.filter((r) => want.has(r.name));
      const unknown = [...want].filter((n) => !recs.some((r) => r.name === n));
      if (unknown.length) throw new Error(`no such recordings: ${unknown.join(", ")}`);
    }
    if (!fromScratch && !noWrite) {
      const done = await recordingsDone(db, PROMPT_VERSION);
      const skipped = chosen.filter((r) => done.has(Number(r.id)));
      chosen = chosen.filter((r) => !done.has(Number(r.id)));
      const withStatements = new Set(
        (await db.query<{ recording_id: string }>("SELECT DISTINCT recording_id FROM mm.statements")).rows.map((r) => Number(r.recording_id)),
      );
      const stale = chosen.filter((r) => withStatements.has(Number(r.id)));
      if (skipped.length) console.log(`Skipped recordings with a fresh summary (${PROMPT_VERSION}): ${skipped.length}. To redo: --from-scratch`);
      if (stale.length) console.log(`Recordings with a stale summary (turns replaced since, or another prompt version): ${stale.length} — ${stale.map((r) => r.name).join(", ")}`);
    }
    if (chosen.length === 0) {
      console.log("Nothing to do.");
      return;
    }

    const inputs: (RecordingInput & { name: string; turnsHash: string })[] = [];
    for (const r of chosen) {
      // Turns and their hash in one query, so both come from the same snapshot.
      const rows = (
        await db.query<{ seq: number; speaker_name: string | null; text: string; turns_hash: string }>(
          `SELECT t.seq, t.speaker_name, t.text,
                  (SELECT ${turnsHashSql("h")} FROM mm.turns h WHERE h.recording_id = $1) AS turns_hash
             FROM mm.turns t WHERE t.recording_id = $1 ORDER BY t.seq`,
          [r.id],
        )
      ).rows;
      if (rows.length === 0) {
        console.log(`  ${r.name}: no turns, skipped`);
        continue;
      }
      inputs.push({
        recordingId: Number(r.id),
        name: r.name,
        title: r.title,
        date: berlinDate(r.started_at),
        language: r.language,
        turns: rows.map((t) => ({ seq: t.seq, speaker: t.speaker_name, text: t.text })),
        turnsHash: rows[0].turns_hash,
      });
    }
    const tasks: { rec: RecordingInput & { name: string }; window: Window }[] = inputs.flatMap((rec) =>
      makeWindows(rec.turns).map((window) => ({ rec, window })),
    );

    const before = spentBefore();
    const chars = inputs.reduce((s, r) => s + r.turns.reduce((n, t) => n + t.text.length, 0), 0);
    console.log(
      `Model ${model} (on refusal: ${fallbackModel ?? "none"}), effort ${effort}, prompt ${PROMPT_VERSION}, topics ${TOPIC_LIST_VERSION}. ` +
        `Recordings ${inputs.length}, windows ${tasks.length}, text characters ${chars}. ` +
        `Spent by earlier runs: $${before.toFixed(4)} of the $${SPEND_LIMIT_USD} limit.`,
    );
    if (before >= SPEND_LIMIT_USD) throw new Error("spend limit reached, run not started");

    const claude = createClaudeClient(key);
    let running = emptyUsage();
    let runningUsd = 0;
    let stopped = false;
    const startedAt = new Date();
    const t0 = performance.now();
    let doneWindows = 0;
    const results = await runPool(
      tasks,
      concurrency,
      async ({ rec, window }) => {
        const res = await extractWindow(claude, settings, rec, window);
        running = addUsage(running, res.refused ? addUsage(res.usage, res.refused.usage) : res.usage);
        runningUsd += res.usd;
        doneWindows++;
        const spent = before + runningUsd;
        if (spent >= SPEND_LIMIT_USD) stopped = true;
        const status =
          (res.refused ? `refused by ${res.refused.model} (${res.refused.category ?? "no category"}), read by ${res.model}: ` : "") +
          (res.ok ? `rows ${res.accepted.length}, dropped ${res.dropped.length}` : `ERROR: ${res.error}`);
        console.log(
          `  [${doneWindows}/${tasks.length}] ${rec.name} window ${window.part}/${window.parts} (turns ${res.first}–${res.last}): ` +
            `${status}; ${(res.ms / 1000).toFixed(1)} s; total $${runningUsd.toFixed(4)}`,
        );
        return res;
      },
      () => stopped,
    );
    const wallMs = Math.round(performance.now() - t0);
    if (stopped) console.log(`STOPPED: spend reached the $${SPEND_LIMIT_USD} limit. Remaining windows skipped.`);

    const byRec = new Map<number, WindowResult[]>();
    tasks.forEach((t, i) => {
      const r = results[i];
      if (r) byRec.set(t.rec.recordingId, [...(byRec.get(t.rec.recordingId) ?? []), r]);
    });
    const recResults: (RecordingResult & { name: string; turnsHash: string })[] = inputs.map((rec) => {
      const windows = byRec.get(rec.recordingId) ?? [];
      const expected = makeWindows(rec.turns).length;
      const r = collectRecording(rec, windows.length === expected ? windows : []);
      return { ...r, name: rec.name, turnsHash: rec.turnsHash, windows };
    });

    let written = 0;
    let writtenRows = 0;
    if (!noWrite) {
      const topicIds = await syncTopics(db);
      for (const r of recResults) {
        if (!r.ok) continue;
        await db.query("BEGIN");
        try {
          // The turns may have changed during the run; then the summary no longer matches them.
          await db.query("SELECT 1 FROM mm.recordings WHERE id = $1 FOR UPDATE", [r.recordingId]);
          if ((await currentTurnsHash(db, r.recordingId)) !== r.turnsHash) {
            await db.query("ROLLBACK");
            console.log(`  ${r.name}: turns changed during the run — not written, run again`);
            process.exitCode = 1;
            continue;
          }
          const s = await replaceRecordingStatements(db, r.recordingId, r.rows, topicIds, {
            promptVersion: PROMPT_VERSION,
            createdAt: startedAt,
            turnsHash: r.turnsHash,
          });
          await db.query("COMMIT");
          written++;
          writtenRows += s.inserted;
          if (s.keptManual) console.log(`  ${r.name}: statements with manual labels kept: ${s.keptManual}`);
        } catch (e) {
          await db.query("ROLLBACK").catch(() => undefined);
          throw e;
        }
      }
      // Gist embeddings of new statements, for semantic selection in collect_statements.
      // If Voyage is unavailable the summary is still written; npm run db:build-fragments
      // fills in the missing embeddings later.
      const ids = recResults.filter((r) => r.ok).map((r) => r.recordingId);
      if (ids.length) {
        try {
          const g = await embedMissingGists(db, ids, { timeoutMs: 120_000, retries: 4, maxWaitMs: 3_600_000 });
          console.log(`Statement-gist embeddings: ${g.statements}; Voyage tokens: ${g.tokens}`);
        } catch (e) {
          console.log(`Gist embeddings not computed (${safe(e)}); npm run db:build-fragments will fill them in`);
        }
      }
    }

    const usage = recResults.reduce((u, r) => addUsage(u, r.usage), emptyUsage());
    const usd = runningUsd;
    const usdWithoutCache = recResults.reduce((s, r) => s + r.windows.reduce((m, w) => m + w.usdWithoutCache, 0), 0);
    const fallbacks = recResults.flatMap((r) => r.windows.filter((w) => w.refused).map((w) => `${r.name} window ${w.part}`));
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(
      SPEND_FILE,
      `${JSON.stringify({ at: startedAt.toISOString(), model, effort, selection, recordings: inputs.length, usd })}\n`,
    );
    const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
    const runFile = path.join(LOG_DIR, `statements-run-${model}-${stamp}.json`);
    const failed = recResults.filter((r) => !r.ok);
    const dropped = recResults.flatMap((r) => r.windows.flatMap((w) => w.dropped));
    fs.writeFileSync(
      runFile,
      JSON.stringify(
        {
          startedAt: startedAt.toISOString(),
          settings: { ...settings, concurrency, promptVersion: PROMPT_VERSION, topicListVersion: TOPIC_LIST_VERSION },
          selection,
          written: !noWrite,
          wallMs,
          usage: running,
          usd,
          usdWithoutCache,
          fallbacks,
          recordings: recResults.map((r) => ({
            recordingId: r.recordingId,
            name: r.name,
            turns: r.turns,
            ok: r.ok,
            usage: r.usage,
            windows: r.windows.map((w) => ({ ...w, accepted: w.accepted.length })),
            rows: r.rows,
          })),
        },
        null,
        1,
      ),
    );

    const calls = recResults.reduce((n, r) => n + r.windows.length, 0);
    const callMs = recResults.reduce((n, r) => n + r.windows.reduce((m, w) => m + w.ms, 0), 0);
    console.log("\nRun summary");
    console.log(`  recordings: ${inputs.length}, succeeded ${inputs.length - failed.length}${failed.length ? `, failed: ${failed.map((r) => r.name).join(", ")}` : ""}`);
    console.log(`  statements: ${recResults.reduce((n, r) => n + r.rows.length, 0)}${noWrite ? " (not written: --no-write)" : `; recordings written ${written}, new rows ${writtenRows}`}`);
    console.log(`  dropped rows: ${dropped.length} (${["no_such_line", "outside_window", "reversed", "not_integer", "empty_gist"].map((k) => `${k} ${dropped.filter((d) => d.reason === k).length}`).join(", ")})`);
    console.log(
      `  tokens: input ${usage.inputTokens}, cache write ${usage.cacheWriteTokens}, cache read ${usage.cacheReadTokens}, ` +
        `output ${usage.outputTokens} (of which thinking ${usage.thinkingTokens})`,
    );
    console.log(`  requests ${calls}, retries ${recResults.reduce((n, r) => n + r.windows.reduce((m, w) => m + w.retries, 0), 0)}`);
    console.log(`  time: ${(wallMs / 1000).toFixed(1)} s wall, ${(callMs / 1000).toFixed(1)} s summed over requests`);
    if (fallbacks.length) console.log(`  main model refused, window read by ${fallbackModel}: ${fallbacks.join(", ")}`);
    console.log(`  cost: $${usd.toFixed(4)} (without cache $${usdWithoutCache.toFixed(4)}); all runs $${(before + usd).toFixed(4)}`);
    console.log(`  run file: ${path.relative(process.cwd(), runFile)}`);
    if (failed.length) process.exitCode = 1;
  } finally {
    await db.end().catch(() => undefined);
  }
}

main().catch((e: unknown) => {
  console.error("Failed:", safe(e));
  process.exitCode = 1;
});
