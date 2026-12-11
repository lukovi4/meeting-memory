// npm run test:statements (in app/): checks the statements table and measures its
// recall against the reference (tests/fixtures/meetings.json). Calls no model and leaves
// the database unchanged (the self-checks modify turns inside a transaction that is
// rolled back).
//
//   npm run test:statements                        database checks + recall of what is in the database
//   ... --md logs/report.md                        write the report to a Markdown file
//   ... --verbose                                  every uncovered fact with the turn text
//
// Checks (exit code 0 only if all pass):
//   1. the topic list in the database matches the code, has 20 to 40 topics and includes other;
//   2. every statement points to existing turns of its recording;
//   3. topic labels reference topics, source is auto or manual, a note only on other;
//   4. every recording has statements;
//   5. the chat user can read the statement tables;
//   6. every summary is fresh: the statements' turns hash matches the recording's current
//      turns (freshness.ts). Self-check: change a turn in a transaction, the check must
//      name that recording, then roll back;
//   7. manual labels survive re-extraction after turns are replaced (in a transaction,
//      rolled back, no model): a statement the model extracts again gets the new hash;
//      one it does not keeps its label, is reported stale and triggers no new re-extraction.
// Measurements (do not affect the result): recall against reference facts — overall,
// sample and held-out, by meeting kind, language and noisy recordings; summary volume.

import fs from "node:fs";

import type { ClientBase } from "pg";

import { createDbClient } from "../src/lib/db";
import { createChatDbClient } from "../src/lib/db/chat-client";
import { currentTurnsHashSql } from "../src/lib/statements/freshness";
import { currentTurnsHash, recordingsDone, replaceRecordingStatements } from "../src/lib/statements/store";
import { OTHER_TOPIC, TOPIC_LIST_VERSION, TOPICS } from "../src/lib/statements/topics";
import { SAMPLE_RECORDINGS } from "../scripts/lib/statements-sample";
import {
  coverage,
  loadDbRecordings,
  loadDbStatements,
  locateFacts,
  median,
  pct,
  readPlanMeetings,
  recallBy,
  table,
  turnsCovered,
  type Coverage,
  type DbRecording,
  type FactPair,
  type StatementRow,
} from "./lib/statements-report";

let total = 0;
let failed = 0;
const out: string[] = [];

function say(line = ""): void {
  console.log(line);
  out.push(line);
}

function check(pass: boolean, text: string, details: string[] = []): void {
  total++;
  if (!pass) failed++;
  say(`  ${pass ? "OK   " : "ERROR"} ${text}`);
  for (const d of details.slice(0, 10)) say(`         ${d}`);
  if (details.length > 10) say(`         … and ${details.length - 10} more`);
}

function arg(argv: string[], name: string): string | null {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

// ───────── Database checks ─────────

type StaleRecording = { name: string; recording_id: string; auto_rows: string; manual_rows: string };

/** Recordings with a stale summary: the statements' turns hash differs from the current one. */
async function staleRecordings(db: ClientBase): Promise<StaleRecording[]> {
  return (
    await db.query<StaleRecording>(
      `WITH cur AS (${currentTurnsHashSql()})
       SELECT regexp_replace(rr.file_name, '\\.[^.]*$', '') AS name, s.recording_id,
              count(*) FILTER (WHERE NOT m.manual) AS auto_rows,
              count(*) FILTER (WHERE m.manual) AS manual_rows
         FROM mm.statements s
         JOIN mm.recordings r ON r.id = s.recording_id
         JOIN mm.raw_recordings rr ON rr.id = r.raw_id
         LEFT JOIN cur ON cur.recording_id = s.recording_id
         CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM mm.statement_topics st
                                             WHERE st.statement_id = s.id AND st.source = 'manual') AS manual) m
        WHERE cur.turns_hash IS DISTINCT FROM s.turns_hash
        GROUP BY 1, 2
        ORDER BY 1`,
    )
  ).rows;
}

async function checkDb(db: ClientBase, recs: Map<string, DbRecording>): Promise<void> {
  say("## Database checks\n");
  const topics = (
    await db.query<{ key: string; name: string; description: string; keywords_en: string[]; keywords_ru: string[] }>(
      "SELECT key, name, description, keywords_en, keywords_ru FROM mm.topics WHERE list_version = $1 ORDER BY id",
      [TOPIC_LIST_VERSION],
    )
  ).rows;
  const inDb = new Map(topics.map((t) => [t.key, t]));
  const diff: string[] = [];
  for (const t of TOPICS) {
    const d = inDb.get(t.key);
    if (!d) diff.push(`missing from the database: ${t.key}`);
    else if (
      d.name !== t.name ||
      d.description !== t.description ||
      JSON.stringify(d.keywords_en) !== JSON.stringify(t.keywordsEn) ||
      JSON.stringify(d.keywords_ru) !== JSON.stringify(t.keywordsRu)
    )
      diff.push(`differs from the code: ${t.key}`);
  }
  for (const k of inDb.keys()) if (!TOPICS.some((t) => t.key === k)) diff.push(`extra in the database: ${k}`);
  check(
    diff.length === 0 && TOPICS.length >= 20 && TOPICS.length <= 40 && inDb.has(OTHER_TOPIC),
    `topic list ${TOPIC_LIST_VERSION}: ${TOPICS.length} in code, ${topics.length} in the database, identical; includes ${OTHER_TOPIC}`,
    diff,
  );

  const bad = (
    await db.query<{ id: string; name: string; first_turn_seq: number; last_turn_seq: number }>(
      `SELECT s.id, regexp_replace(rr.file_name, '\\.[^.]*$', '') AS name, s.first_turn_seq, s.last_turn_seq
         FROM mm.statements s
         JOIN mm.recordings r ON r.id = s.recording_id
         JOIN mm.raw_recordings rr ON rr.id = r.raw_id
        WHERE s.first_turn_seq > s.last_turn_seq
           OR NOT EXISTS (SELECT 1 FROM mm.turns t WHERE t.recording_id = s.recording_id AND t.seq = s.first_turn_seq)
           OR NOT EXISTS (SELECT 1 FROM mm.turns t WHERE t.recording_id = s.recording_id AND t.seq = s.last_turn_seq)`,
    )
  ).rows;
  const n = Number((await db.query<{ n: string }>("SELECT count(*) AS n FROM mm.statements")).rows[0].n);
  check(
    bad.length === 0,
    `statements ${n}; each points to existing turns of its recording, first not after last`,
    bad.map((b) => `${b.name}: statement ${b.id}, turns ${b.first_turn_seq}–${b.last_turn_seq}`),
  );

  const labels = (
    await db.query<{ source: string; key: string | null; note: string | null; n: string }>(
      `SELECT st.source, t.key, st.note, count(*) AS n
         FROM mm.statement_topics st LEFT JOIN mm.topics t ON t.id = st.topic_id
        GROUP BY 1, 2, 3`,
    )
  ).rows;
  const labelIssues = labels
    .filter((l) => l.key === null || !["auto", "manual"].includes(l.source) || (l.note !== null && l.key !== OTHER_TOPIC))
    .map((l) => `${l.source} ${l.key ?? "(no topic)"} ${l.note ?? ""}: ${l.n}`);
  const bySource = new Map<string, number>();
  for (const l of labels) bySource.set(l.source, (bySource.get(l.source) ?? 0) + Number(l.n));
  check(
    labelIssues.length === 0,
    `topic labels: ${[...bySource].map(([s, k]) => `${s} ${k}`).join(", ") || "none"}; all reference topics, a note only on ${OTHER_TOPIC}`,
    labelIssues,
  );

  const per = new Map(
    (await db.query<{ recording_id: string; n: string }>("SELECT recording_id, count(*) AS n FROM mm.statements GROUP BY 1")).rows.map(
      (r) => [Number(r.recording_id), Number(r.n)],
    ),
  );
  const missing = [...recs.values()].filter((r) => !per.has(r.id)).map((r) => r.name).sort();
  const versions = (
    await db.query<{ model: string; prompt_version: string; recs: string; n: string }>(
      "SELECT model, prompt_version, count(DISTINCT recording_id) AS recs, count(*) AS n FROM mm.statements GROUP BY 1, 2 ORDER BY 1, 2",
    )
  ).rows;
  check(
    missing.length === 0,
    `${per.size} of ${recs.size} recordings have statements; models and versions: ${versions.map((v) => `${v.model} / ${v.prompt_version} — recordings ${v.recs}, rows ${v.n}`).join("; ") || "none"}`,
    missing.length ? [`no statements: ${missing.join(", ")}`] : [],
  );

  const stale = await staleRecordings(db);
  check(
    stale.length === 0,
    "every summary is fresh: turns have not changed since (hash matches)",
    stale.map(
      (r) =>
        `${r.name}: stale statements ${Number(r.auto_rows) + Number(r.manual_rows)}` +
        (Number(r.manual_rows) ? `, of them with manual labels ${r.manual_rows} — needs human review` : "") +
        " — re-extract: npm run db:extract-statements",
    ),
  );

  // Self-check: change one turn's text in a transaction; the check must name that
  // recording. Then roll back, leaving the database unchanged.
  const probe = (
    await db.query<{ id: string; recording_id: string }>(
      "SELECT t.id, t.recording_id FROM mm.turns t WHERE t.recording_id IN (SELECT recording_id FROM mm.statements) ORDER BY t.id LIMIT 1",
    )
  ).rows[0];
  let caught = false;
  let others = 0;
  if (probe) {
    await db.query("BEGIN");
    try {
      await db.query("UPDATE mm.turns SET text = text || ' (edit)' WHERE id = $1", [probe.id]);
      const after = await staleRecordings(db);
      caught = after.some((r) => r.recording_id === probe.recording_id);
      others = after.filter((r) => r.recording_id !== probe.recording_id && !stale.some((x) => x.recording_id === r.recording_id)).length;
    } finally {
      await db.query("ROLLBACK");
    }
  }
  check(
    !!probe && caught && others === 0,
    "self-check: after one turn's text is changed (in a transaction, rolled back) that recording is reported stale and no other",
    probe ? [] : ["no turns for the self-check"],
  );

  // Manual labels across re-extraction after turns are replaced (transaction, rolled back).
  const manualIssues: string[] = [];
  await db.query("BEGIN");
  try {
    const pick = (
      await db.query<{ recording_id: string }>(
        `SELECT recording_id FROM mm.statements GROUP BY recording_id
          HAVING count(DISTINCT (first_turn_seq, last_turn_seq)) >= 3 ORDER BY recording_id LIMIT 1`,
      )
    ).rows[0];
    const rec = Number(pick.recording_id);
    const sts = (
      await db.query<{ id: string; first_turn_seq: number; last_turn_seq: number }>(
        `SELECT DISTINCT ON (first_turn_seq, last_turn_seq) id, first_turn_seq, last_turn_seq
           FROM mm.statements WHERE recording_id = $1 ORDER BY first_turn_seq, last_turn_seq, id LIMIT 2`,
        [rec],
      )
    ).rows;
    const [again, notAgain] = sts.map((x) => ({ id: Number(x.id), first: x.first_turn_seq, last: x.last_turn_seq }));
    const topicIds = new Map(
      (await db.query<{ key: string; id: string }>("SELECT key, id FROM mm.topics WHERE list_version = $1", [TOPIC_LIST_VERSION])).rows.map(
        (t) => [t.key, Number(t.id)],
      ),
    );
    const manualTopic = topicIds.get("commitments")!;
    for (const st of [again, notAgain]) {
      await db.query(
        `INSERT INTO mm.statement_topics (statement_id, topic_id, source) VALUES ($1, $2, 'manual')
         ON CONFLICT (statement_id, topic_id) DO UPDATE SET source = 'manual'`,
        [st.id, manualTopic],
      );
    }
    await db.query("UPDATE mm.turns SET text = text || ' (edit)' WHERE recording_id = $1 AND seq = $2", [rec, again.first]);
    const hash = (await currentTurnsHash(db, rec))!;
    // Re-extraction: the model extracts the first statement's turns again plus one new statement.
    await replaceRecordingStatements(
      db,
      rec,
      [
        { model: "check", first: again.first, last: again.last, gist: "re-extracted", topics: ["price_level"], otherNote: null },
        { model: "check", first: notAgain.last + 1, last: notAgain.last + 1, gist: "new", topics: ["strategy"], otherNote: null },
      ],
      topicIds,
      { promptVersion: "self-check", createdAt: new Date(), turnsHash: hash },
    );
    const manual = (
      await db.query<{ statement_id: string; turns_hash: string }>(
        `SELECT st.statement_id, s.turns_hash FROM mm.statement_topics st JOIN mm.statements s ON s.id = st.statement_id
          WHERE s.recording_id = $1 AND st.source = 'manual'`,
        [rec],
      )
    ).rows.map((r) => ({ id: Number(r.statement_id), fresh: r.turns_hash === hash }));
    const a = manual.find((m) => m.id === again.id);
    const b = manual.find((m) => m.id === notAgain.id);
    if (!a || !b) manualIssues.push(`manual labels lost: ${JSON.stringify(manual)}`);
    if (a && !a.fresh) manualIssues.push("a re-extracted statement with a manual label did not get the new hash");
    if (b && b.fresh) manualIssues.push("a statement with a manual label that was not re-extracted is considered fresh");
    const staleNow = (await staleRecordings(db)).find((r) => Number(r.recording_id) === rec);
    if (!staleNow || Number(staleNow.manual_rows) !== 1 || Number(staleNow.auto_rows) !== 0) manualIssues.push(`stale: ${JSON.stringify(staleNow ?? null)}`);
    if (!(await recordingsDone(db, "self-check")).has(rec)) manualIssues.push("the recording would be re-extracted again because of the manual statement");
  } catch (e) {
    manualIssues.push(`self-check crashed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    await db.query("ROLLBACK");
  }
  check(
    manualIssues.length === 0,
    "manual label self-check (in a transaction, rolled back): re-extraction after replaced turns keeps them; re-extracted is fresh, not re-extracted is stale and reported, no new re-extraction",
    manualIssues,
  );

  const chat = createChatDbClient();
  const chatErrors: string[] = [];
  try {
    await chat.connect();
    for (const t of ["topics", "statements", "statement_topics"]) {
      try {
        await chat.query(`SELECT count(*) FROM mm.${t}`);
      } catch (e) {
        chatErrors.push(`${t}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } catch (e) {
    chatErrors.push(`connection: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    await chat.end().catch(() => undefined);
  }
  check(chatErrors.length === 0, "the chat user can read topics, statements, statement_topics", chatErrors);
}

// ───────── Measurements ─────────

function langOf(c: FactPair): string {
  return c.mess.includes("wrong_language") ? `${c.language} (transcribed in the wrong language)` : c.language;
}

function recallSection(title: string, cov: Coverage[], verbose: boolean): void {
  const counted = cov.filter((c) => c.how !== "absent" && c.processed);
  const absent = cov.filter((c) => c.how === "absent");
  const unprocessed = cov.filter((c) => c.how !== "absent" && !c.processed);
  const ok = counted.filter((c) => c.covered).length;
  say(`### ${title}\n`);
  say(
    `Fact × recording pairs: ${cov.length}; counted ${counted.length} ` +
      `(fact absent from the recording: ${absent.length}; recording not processed: ${unprocessed.length}). ` +
      `**Covered ${ok} of ${counted.length} (${pct(ok, counted.length)}).** ` +
      `Fact located verbatim: ${counted.filter((c) => c.how === "exact").length}, approximately: ${counted.filter((c) => c.how === "approx").length}.\n`,
  );
  say(table(["", "pairs", "covered", "share"], recallBy(counted, (c) => `part: ${c.sample ? "small sample" : "held-out"}`)));
  say("");
  say(table(["meeting kind", "pairs", "covered", "share"], recallBy(counted, (c) => c.kind)));
  say("");
  say(table(["language", "pairs", "covered", "share"], recallBy(counted, langOf)));
  say("");
  say(table(["recording", "pairs", "covered", "share"], recallBy(counted, (c) => (c.noisy ? "noisy" : "clean"))));
  say("");
  const missed = counted.filter((c) => !c.covered);
  if (missed.length) {
    say(`Uncovered facts (${missed.length}):\n`);
    say(
      table(
        ["fact", "recording", "part", "located", "turn", "statement nearby", "recording defects", ...(verbose ? ["fact text", "turn text"] : [])],
        missed.map((c) => [
          c.factId,
          c.recName,
          c.sample ? "sample" : "held-out",
          c.how === "exact" ? "verbatim" : `≈${c.share.toFixed(2)}`,
          c.seqs.join("+"),
          c.near ? "yes (±1)" : "no",
          c.mess.join(", ") || "—",
          ...(verbose ? [c.text, c.turnText.replace(/\|/g, "/")] : []),
        ]),
      ),
    );
    say("");
  }
  if (absent.length && verbose) {
    say(`Fact absent from the recording (not counted): ${absent.map((c) => `${c.factId} in ${c.recName} (best match ${c.share.toFixed(2)})`).join("; ")}\n`);
  }
}

function volumeSection(title: string, statements: Map<number, StatementRow[]>, recs: Map<string, DbRecording>, plan: ReturnType<typeof readPlanMeetings>): void {
  const kindOf = new Map<string, string>();
  for (const m of plan) for (const r of m.recordings) kindOf.set(r.id, m.kind);
  const items = [...recs.values()]
    .filter((r) => statements.has(r.id))
    .map((r) => {
      const rows = statements.get(r.id) ?? [];
      return { r, n: rows.length, turns: r.turns.length, covered: turnsCovered(r, rows), kind: kindOf.get(r.name) ?? "?" };
    });
  if (items.length === 0) return;
  const sum = (f: (x: (typeof items)[number]) => number, xs = items) => xs.reduce((s, x) => s + f(x), 0);
  say(`### ${title}\n`);
  const row = (label: string, xs: typeof items) => [
    label,
    String(xs.length),
    String(sum((x) => x.n, xs)),
    (sum((x) => x.n, xs) / xs.length).toFixed(1),
    String(median(xs.map((x) => x.n))),
    String(Math.max(...xs.map((x) => x.n))),
    pct(sum((x) => x.n, xs), sum((x) => x.turns, xs)),
    pct(sum((x) => x.covered, xs), sum((x) => x.turns, xs)),
  ];
  const kinds = [...new Set(items.map((x) => x.kind))].sort();
  say(
    table(
      ["", "recordings", "statements", "per recording, mean", "median", "max", "statements per 100 turns", "turns inside statements"],
      [row("all", items), ...kinds.map((k) => row(k, items.filter((x) => x.kind === k)))],
    ),
  );
  const topicCount = new Map<string, number>();
  for (const rows of statements.values()) for (const s of rows) for (const t of s.topics.length ? s.topics : ["(no topic)"]) topicCount.set(t, (topicCount.get(t) ?? 0) + 1);
  const lens = [...statements.values()].flat().map((s) => s.last - s.first + 1);
  say("");
  say(
    `Statement length in turns: 1 — ${lens.filter((l) => l === 1).length}, 2 — ${lens.filter((l) => l === 2).length}, ` +
      `3–5 — ${lens.filter((l) => l >= 3 && l <= 5).length}, more than 5 — ${lens.filter((l) => l > 5).length}.`,
  );
  say(`Topics: ${[...topicCount].sort((a, b) => b[1] - a[1]).map(([t, k]) => `${t} ${k}`).join(", ")}.\n`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const verbose = argv.includes("--verbose");
  const mdFile = arg(argv, "--md");
  const db = createDbClient();
  await db.connect();
  try {
    say(`# Statements table: checks and measurements (${new Date().toISOString().slice(0, 16)})\n`);
    const recs = await loadDbRecordings(db);
    await checkDb(db, recs);
    say(`\nChecks ${total}, errors ${failed}\n`);

    const plan = readPlanMeetings();
    const pairs = locateFacts(plan, recs);
    const sampleSet = new Set<string>(SAMPLE_RECORDINGS);

    say("## Recall against the reference: database contents\n");
    const dbStatements = await loadDbStatements(db);
    const dbCov = coverage(pairs, dbStatements);
    recallSection("All recordings", dbCov, verbose);
    volumeSection("Summary volume: all recordings in the database", dbStatements, recs, plan);
    volumeSection(
      "Summary volume: small sample",
      new Map([...dbStatements].filter(([id]) => sampleSet.has([...recs.values()].find((r) => r.id === id)?.name ?? ""))),
      recs,
      plan,
    );
  } finally {
    await db.end().catch(() => undefined);
  }
  say(failed === 0 ? "CHECKS PASSED" : `ERRORS: ${failed}`);
  if (mdFile) fs.writeFileSync(mdFile, `${out.join("\n")}\n`);
  if (failed) process.exitCode = 1;
}

main().catch((e: unknown) => {
  console.error("Check did not run:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
