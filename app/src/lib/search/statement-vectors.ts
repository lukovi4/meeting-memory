// Embeddings of statement gists: collect_statements uses them to add statements
// close in meaning to the question. A gist never changes after it is written
// (re-extraction creates new rows), so a vector is computed only when missing or
// made by another model.

import type { ClientBase } from "pg";

import { EMBEDDING_MODEL, embedTexts, vectorLiteral, type CallOptions } from "./voyage";

export type GistVectorsResult = { statements: number; tokens: number; requests: number; ms: number };

/**
 * Computes missing gist embeddings (none yet, or from another model), for the
 * given recordings only (null = all). Service errors propagate to the caller.
 */
export async function embedMissingGists(
  db: ClientBase,
  recordingIds: number[] | null,
  opts: CallOptions = { timeoutMs: 60_000, retries: 3 },
): Promise<GistVectorsResult> {
  const started = performance.now();
  const rows = await db.query<{ id: string; gist: string }>(
    `SELECT id, gist FROM mm.statements
      WHERE (gist_embedding IS NULL OR gist_embedding_model IS DISTINCT FROM $1)
        AND ($2::bigint[] IS NULL OR recording_id = ANY ($2::bigint[]))
      ORDER BY id`,
    [EMBEDDING_MODEL, recordingIds],
  );
  if (rows.rows.length === 0) return { statements: 0, tokens: 0, requests: 0, ms: 0 };
  const res = await embedTexts(
    rows.rows.map((r) => r.gist),
    "document",
    opts,
  );
  await db.query(
    `UPDATE mm.statements s
        SET gist_embedding = v.e::mm.halfvec, gist_embedding_model = $3
       FROM unnest($1::bigint[], $2::text[]) AS v(id, e)
      WHERE s.id = v.id`,
    [rows.rows.map((r) => r.id), res.vectors.map(vectorLiteral), EMBEDDING_MODEL],
  );
  return { statements: rows.rows.length, tokens: res.tokens, requests: res.requests, ms: Math.round(performance.now() - started) };
}
