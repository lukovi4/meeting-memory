// Stores statements: mm.topics, mm.statements, mm.statement_topics.
//
// A statement points to a range of turns (recording_id, first and last seq);
// it holds no transcript text. Client, meeting type and access are not copied
// into the row: they come via the recording, whose access the statement inherits.
//
// Manual labels (source = 'manual') take precedence and survive a recompute:
// only automatic labels, and statements left without manual ones, are deleted.
// A statement with a manual label stays; if the model lists the same turns
// again, the automatic topics attach to it rather than to a new row.
//
// Turns hash (freshness.ts): each statement remembers the hash of the turns it
// was extracted from. A manually labelled statement gets the new hash only if
// the model lists the same turns again (positions confirmed); otherwise it stays
// stale, the chat hides it and test:statements reports it for human review.

import type { ClientBase } from "pg";

import type { AcceptedRow } from "./extract";
import { turnsHashSql } from "./freshness";
import { OTHER_TOPIC, TOPIC_LIST_VERSION, TOPICS } from "./topics";

/** Upserts the current topic list (TOPIC_LIST_VERSION); returns key -> id. */
export async function syncTopics(db: ClientBase): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  for (const t of TOPICS) {
    const res = await db.query<{ id: string }>(
      `INSERT INTO mm.topics (key, name, description, keywords_en, keywords_ru, list_version)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (list_version, key) DO UPDATE
         SET name = EXCLUDED.name, description = EXCLUDED.description,
             keywords_en = EXCLUDED.keywords_en, keywords_ru = EXCLUDED.keywords_ru
       RETURNING id`,
      [t.key, t.name, t.description, t.keywordsEn, t.keywordsRu, TOPIC_LIST_VERSION],
    );
    ids.set(t.key, Number(res.rows[0].id));
  }
  return ids;
}

export type WriteSummary = { inserted: number; keptManual: number; deleted: number };

/** Replaces a recording's automatic statements; the caller owns the per-recording transaction. */
export async function replaceRecordingStatements(
  db: ClientBase,
  recordingId: number,
  rows: AcceptedRow[],
  topicIds: Map<string, number>,
  /** turnsHash: hash of the turns the model read (freshness.ts). */
  meta: { promptVersion: string; createdAt: Date; turnsHash: string },
): Promise<WriteSummary> {
  await db.query(
    `DELETE FROM mm.statement_topics st USING mm.statements s
      WHERE st.statement_id = s.id AND s.recording_id = $1 AND st.source = 'auto'`,
    [recordingId],
  );
  const del = await db.query(
    `DELETE FROM mm.statements s
      WHERE s.recording_id = $1
        AND NOT EXISTS (SELECT 1 FROM mm.statement_topics st WHERE st.statement_id = s.id)`,
    [recordingId],
  );
  const kept = await db.query<{ id: string; first_turn_seq: number; last_turn_seq: number }>(
    "SELECT id, first_turn_seq, last_turn_seq FROM mm.statements WHERE recording_id = $1",
    [recordingId],
  );
  const keptByRange = new Map(kept.rows.map((k) => [`${k.first_turn_seq}:${k.last_turn_seq}`, Number(k.id)]));

  let inserted = 0;
  for (const r of rows) {
    let id = keptByRange.get(`${r.first}:${r.last}`);
    if (id === undefined) {
      const res = await db.query<{ id: string }>(
        `INSERT INTO mm.statements (recording_id, first_turn_seq, last_turn_seq, gist, model, prompt_version, created_at, turns_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [recordingId, r.first, r.last, r.gist, r.model, meta.promptVersion, meta.createdAt, meta.turnsHash],
      );
      id = Number(res.rows[0].id);
      inserted++;
    } else {
      // A manually labelled statement whose turns the model listed again.
      await db.query("UPDATE mm.statements SET turns_hash = $2 WHERE id = $1", [id, meta.turnsHash]);
    }
    for (const key of r.topics) {
      const topicId = topicIds.get(key);
      if (topicId === undefined) throw new Error(`topic ${key} is not in mm.topics`);
      // A manual label for the same topic wins; no automatic duplicate is added.
      await db.query(
        `INSERT INTO mm.statement_topics (statement_id, topic_id, source, note)
         VALUES ($1, $2, 'auto', $3)
         ON CONFLICT (statement_id, topic_id) DO NOTHING`,
        [id, topicId, key === OTHER_TOPIC ? r.otherNote : null],
      );
    }
  }
  return { inserted, keptManual: kept.rowCount ?? 0, deleted: del.rowCount ?? 0 };
}

/**
 * Recordings that already have fresh statements for this prompt version (from
 * any model, since the fallback may produce some rows): at least one statement
 * of this version matches the current turns hash and no automatic statement is
 * stale. A recording whose turns changed afterwards is excluded, so a normal
 * run redoes it. A stale statement with only manual labels does not trigger a
 * redo; it is left for human review (test:statements reports it). To rerun
 * the same recordings with another model, use --from-scratch.
 */
export async function recordingsDone(db: ClientBase, promptVersion: string): Promise<Set<number>> {
  const res = await db.query<{ recording_id: string }>(
    `WITH cur AS (
       SELECT t.recording_id, ${turnsHashSql("t")} AS turns_hash
         FROM mm.turns t
        WHERE t.recording_id IN (SELECT recording_id FROM mm.statements)
        GROUP BY t.recording_id
     )
     SELECT cur.recording_id
       FROM cur
      WHERE EXISTS (SELECT 1 FROM mm.statements s
                     WHERE s.recording_id = cur.recording_id AND s.prompt_version = $1 AND s.turns_hash = cur.turns_hash)
        AND NOT EXISTS (SELECT 1 FROM mm.statements s
                         WHERE s.recording_id = cur.recording_id AND s.turns_hash <> cur.turns_hash
                           AND NOT EXISTS (SELECT 1 FROM mm.statement_topics st
                                            WHERE st.statement_id = s.id AND st.source = 'manual'))`,
    [promptVersion],
  );
  return new Set(res.rows.map((r) => Number(r.recording_id)));
}

/** Hash of the recording's current turns (freshness.ts); null when it has none. */
export async function currentTurnsHash(db: ClientBase, recordingId: number): Promise<string | null> {
  const res = await db.query<{ turns_hash: string | null }>(
    `SELECT ${turnsHashSql("t")} AS turns_hash FROM mm.turns t WHERE t.recording_id = $1`,
    [recordingId],
  );
  return res.rows[0]?.turns_hash ?? null;
}
