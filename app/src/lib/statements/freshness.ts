// Statement staleness.
//
// A statement points to turns by position (seq). If a recording is reloaded and
// its turns replaced (new parser, corrected file), positions may no longer point
// at the same words. So every statement stores the hash of the turns it was
// extracted from (mm.statements.turns_hash): md5 of the positions, speakers and
// text of all of the recording's turns in order.
//
// Staleness is never stored as a flag: a statement is stale when its hash
// differs from the hash of the current turns, so no code path that changes
// turns can forget to mark it. Used by:
// - the chat, which shows only fresh statements and treats a recording without
//   any as unsummarized (the model can still open the full meeting);
// - db:extract-statements, which by default redoes recordings without fresh
//   statements (manual labels stay, see store.ts);
// - test:statements, which reports recordings with stale statements.
//
// Turn ids (mm.turns.id) are not part of the hash: the loader regenerates them
// on any update (e.g. when only participants changed), while positions, text
// and therefore the statements stay valid.

/**
 * Aggregate expression for a recording's turns hash. `t` is the mm.turns alias;
 * the query must group by recording (GROUP BY t.recording_id).
 */
export function turnsHashSql(t = "t"): string {
  return `md5(string_agg(${t}.seq::text || chr(31) || coalesce(${t}.speaker_name, chr(29)) || chr(31) || ${t}.text, chr(30) ORDER BY ${t}.seq))`;
}

/** Subquery: recording -> hash of its current turns (columns recording_id, turns_hash). */
export function currentTurnsHashSql(): string {
  return `SELECT ch_t.recording_id, ${turnsHashSql("ch_t")} AS turns_hash FROM mm.turns ch_t GROUP BY ch_t.recording_id`;
}
