// Chat types shared by the server and the browser. No server code here: the
// /chat page imports this file.

/** The model's function names. */
export const TOOL_NAMES = ["find_meetings", "search_transcripts", "open_meeting", "collect_statements"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/**
 * A line returned by a function (search_transcripts, open_meeting or
 * collect_statements) with its meeting details. n is the line's position in the
 * meeting, 1-based; meeting_date is null if the recording has no date. who is
 * the speaker's side (employee, client: Acme, candidate, unknown...); it may be
 * missing in older journal records.
 */
export type FoundLine = {
  id: string;
  meeting_id: string;
  meeting_title: string;
  meeting_date: string | null;
  n: number;
  speaker: string;
  who?: string;
  text: string;
};

/** A meeting returned by a function; date is null if unknown. */
export type MeetingRef = { meeting_id: string; title: string; date: string | null };

/** A person one can ask as. */
export type ChatPersonView = { name: string; email: string; groups: string[] };

/** Short summary of a function call. */
export type ToolSummary = {
  /** Meetings in the result (shown to the model). */
  meetings: number;
  /** Lines in the result (shown to the model). */
  lines: number;
  /**
   * Total found: meetings (find_meetings), candidate fragments
   * (search_transcripts), lines in the meeting (open_meeting), matching
   * statements (collect_statements). null if the call failed or there is no such meeting.
   */
  total: number | null;
  /** collect_statements only. */
  coverage?: CollectCoverage;
  /** search_transcripts only. */
  search?: SearchStats;
};

/** search_transcripts: search mode, step timings (ms) and Voyage tokens. */
export type SearchStats = {
  /** words_meaning_rerank: keywords, meaning and rerank; words_meaning: no rerank; words_only: keywords only. */
  mode: "words_meaning_rerank" | "words_meaning" | "words_only";
  /** Why the search was partial; missing if everything worked. */
  degraded?: string;
  embedMs: number | null;
  dbMs: number;
  rerankMs: number | null;
  /** Time waiting for Voyage rate-limit room; included in embedMs and rerankMs. */
  waitMs: number;
  totalMs: number;
  voyageTokens: { embed: number; rerank: number };
  /** Fragments shown and candidates in total. */
  fragmentsShown: number;
  candidates: number;
};

/** collect_statements coverage: what was collected out of the selection. */
export type CollectCoverage = {
  /** Meetings in the selection. */
  meetingsInSelection: number;
  /** Of them, with a summary. */
  meetingsWithSummary: number;
  /** Of them, with matching statements. */
  meetingsWithMatches: number;
  /** Matching statements in total. */
  statements: number;
  /** Shown on this page (with wholeSummaries, all statements of the selection, not only matching ones). */
  statementsShown: number;
  /** Topics or words were given, but the whole selection fit: all statements shown, matching ones marked. */
  wholeSummaries?: boolean;
  /** Meetings that passed the other filters but were dropped by dates because they have no date. */
  undatedLeftOut: number;
  page: number;
  pages: number;
  /** Matched by meaning only, when semantic matching was used. */
  byMeaningOnly?: number;
  /** Why semantic matching failed. */
  meaningDegraded?: string;
};

/** Server rejection before Claude is called. */
export type ChatRejectCode =
  | "bad_request"
  | "unknown_person"
  | "people_unavailable"
  | "conversation_not_found"
  | "conversation_outdated"
  | "person_mismatch"
  | "busy"
  | "no_key";

/**
 * Event stream of one turn (one JSON line per event), ending with exactly one
 * of done, refusal or error.
 *
 * Text arrives in chunks (text). If a model round ends in a function call, its
 * text is a working note rather than the answer: the server sends `note` with
 * that text and the page moves it from the answer to the work log. The answer
 * is the text of the last round.
 */
export type ChatEvent =
  | { type: "start"; conversationId: string; person: string }
  /** The model called a function (params is null if they could not be parsed). */
  | {
      type: "tool_started";
      id: string;
      name: string;
      params: Record<string, unknown> | null;
    }
  /** The function finished: summary, meetings and lines found, error. */
  | {
      type: "tool_done";
      id: string;
      name: string;
      params: Record<string, unknown> | null;
      summary: ToolSummary;
      meetings: MeetingRef[];
      lines: FoundLine[];
      error?: string;
    }
  /** Text of a round that ended in a function call: a note, not the answer. */
  | { type: "note"; text: string }
  | { type: "text"; text: string }
  /** The answer is complete. */
  | ({ type: "done"; citations: string[] } & TurnStats)
  /** The model refused. The turn is not saved to the history. */
  | ({
      type: "refusal";
      category: string | null;
      explanation: string | null;
    } & TurnStats)
  /** An error. The turn is not saved and can be retried. */
  | { type: "error"; message: string };

export type TurnStats = {
  rounds: number;
  inputTokens: number;
  outputTokens: number;
  elapsedMs: number;
  /** Time to the first chunk of the answer (last round's text); null if there was none. */
  firstTextMs: number | null;
};
