// The model's four chat functions: find_meetings, search_transcripts,
// open_meeting and collect_statements. Declarations, validation of what the
// model sends, stop-word removal, limits, the result text for the model and a
// short summary for the page and the journal. Data comes only through archive.ts.
//
// Parameters are streamed (eager_input_streaming) and not validated by the
// Claude API, so they are validated here. A function or parameter name in a
// different case or slightly misspelled is accepted when the match is
// unambiguous; otherwise the error names the exact expected name.
// The person is never a function parameter: the server supplies their email.

import type Anthropic from "@anthropic-ai/sdk";

import { TOPICS } from "../statements/topics";
import {
  GIST_MEANING,
  mmArchive,
  PER_MEETING_FIRST,
  toFoundLine,
  type MeetingArchive,
  type MeetingInfo,
  type MeetingLine,
  type SearchTranscriptsResult,
  type SelectionNotes,
} from "./archive";
import { FRAGMENT_TARGET_WORDS } from "../search/fragments";
import {
  TOOL_NAMES,
  type FoundLine,
  type MeetingRef,
  type ToolName,
  type ToolSummary,
} from "./types";

/**
 * collect_statements page size. Measured: all pricing statements with one
 * client since 2024 (17 meetings, 128 statements) fit in one call; every
 * statement with that client without a filter (335) takes three pages.
 */
const STATEMENTS_PER_PAGE = 150;
const STATEMENT_MEETINGS_PER_PAGE = 30;

/**
 * Result limits per call. Measured: function results run about 2.5 characters
 * per token; 20 meetings with participants are about 2k tokens, 100 meeting
 * lines 5–7.5k. A smaller meeting page would mean more rounds, and each round
 * costs more than a page. 30 search fragments (about 7 lines and 170 words
 * each, before merging neighbours) are about 10–13k tokens, within the 20–40
 * passages usually recommended for RAG.
 */
export type ToolLimits = {
  meetings: number;
  /** search_transcripts: fragments in the result. */
  fragments: number;
  meetingLines: number;
  /** collect_statements: statements per page. */
  statements: number;
  /** collect_statements: meetings per page. */
  statementMeetings: number;
};
export const TOOL_LIMITS: Readonly<ToolLimits> = {
  meetings: 20,
  fragments: 30,
  meetingLines: 100,
  statements: STATEMENTS_PER_PAGE,
  statementMeetings: STATEMENT_MEETINGS_PER_PAGE,
};

const MAX_WORDS = 20;
const MAX_WORD_LENGTH = 200;

// ---------------------------------------------------------------------------
// Function declarations

const nullable = (schema: Record<string, unknown>) => ({
  anyOf: [schema, { type: "null" }],
});

const WHO_TEXT =
  'Who each person is ("who") comes from the participants of the same recording, identified by email: ' +
  '"employee" works at the company; "former employee" has left it; "client: <company>" is a person from that client (a client contact, or an email on the client\'s domain); ' +
  '"candidate" is a job candidate; "unknown" means the recording gives no email for this person or the email is not linked to anyone, so the system does not say who they are (names alone are not used to guess). ';

const RECORDINGS_TEXT =
  'Some meetings were recorded twice, for example on Meet and on Zoom at once. Such a meeting is always listed once; when both recordings are available to this user it carries `recordings`, e.g. "2 recordings: Meet, Zoom; lines are from the Meet recording": the lines, title and participants come from the recording named first, and the other one is a copy of the same meeting, not a second meeting. ';

const ACCESS_TEXT =
  "Only meetings the current user may see are considered, and everything returned, counts included, is computed over them: a meeting this user may not see gives exactly the same answer as a meeting that does not exist.";

const MEETING_TIME_TEXT =
  "Times are in Europe/Berlin: `weekday`, `start` and `end` (HH:MM; `end` is the start plus the duration, written with its date if it falls on another day) and `duration_min` (whole minutes, rounded) come from the recording shown; if that recording has no time, from the earliest other recording of the same meeting that this user may see. A field is left out when it is not known. " +
  "`organizer` is who scheduled the recording, with who they are; `recorded_with` is the tool of the recording shown: Meet, Zoom or Teams. ";

const LINE_AT_TEXT =
  "A line's `at` is the time from the start of the recording, minutes and seconds (hours too past an hour: 1:02:03); it is left out when the recording gives no timing for lines, as text exports of Meet and Teams do not. ";

// Meeting filters shared by find_meetings and collect_statements (archive.ts, selectMeetings).
const SELECTION_TEXT =
  "`query` — words looked for in the meeting title only, case-insensitively and also as part of a longer word; a meeting passes if its title has at least one of them. Titles are as recorded, in the language of the meeting: a meeting held in Russian usually has a Russian title, so give topic words in the languages the meeting may be held in. Very common words are ignored and listed back in ignored_words. " +
  "`participants` — people who took part, by name. A name matches a participant when each of its words is a whole word of the participant's name as recorded in the meeting, or of the full name of the employee, client contact or candidate the participant is linked to by email. So a first name alone matches everyone with that first name, and a name does not match longer names that merely contain it. Every name given must match someone in the meeting; when a name matches several different people, `participants_matched` names them and meetings with any of them pass. " +
  "`clients` — clients the meeting is linked to, by name, including a client's other names (e.g. \"Acme Corp\"), matched as whole words. The link comes from the company's records (participants' emails, answers of employees), not from the title or from what was said: a meeting with a client passes even when its title does not name the client, and an internal meeting whose title names a client does not. Every client given must be linked; when a name matches several clients (two companies sharing a word in their names), `clients_matched` names them and meetings of any of them pass. " +
  "`date_from`, `date_to` — YYYY-MM-DD, inclusive, by the meeting's day in Europe/Berlin; null means no limit on that side. A meeting without a known date cannot be placed in a date range: when dates are given it is left out, and `undated_left_out` says how many meetings passing the other filters were left out for that reason. ";

export const FIND_MEETINGS_TOOL: Anthropic.Tool = {
  name: "find_meetings",
  description:
    "Find meetings by what is known about the meeting itself: its title, the people who took part, the clients it is linked to, its date. Use it to list or count meetings and to get their ids for the other functions. " +
    "It does not look inside transcripts: to find where something was said, use search_transcripts; to gather what was said across all the meetings it would find (for example, everything a client said about pricing over a year), use collect_statements, which selects meetings the same way without a limit on their number. " +
    "Filters: `query`, `date_from` and `date_to` can be null and `participants` and `clients` empty lists, meaning no filter; the ones given add up, so a meeting is returned only if it passes every one. " +
    SELECTION_TEXT +
    "With no filter given, every meeting available to this user is listed. `found` is the exact number of meetings that pass the filters, over all pages. " +
    `Order: meetings whose title has more of the different query words first, then newest first. Pages of ${TOOL_LIMITS.meetings} meetings: \`page\` and \`pages\` say where you are; when \`next_page\` is not null, call again with the same parameters and that page to get the next meetings. ` +
    "Each meeting has meeting_id, title, date (null if unknown), weekday, start, end, duration_min, language (of its transcript: en, ru, de, fr, es), clients, organizer, participants grouped by who they are, recorded_with, line_count (lines in its transcript), `matched` (what each filter matched in it) and, if recorded twice, `recordings`. " +
    MEETING_TIME_TEXT +
    WHO_TEXT +
    RECORDINGS_TEXT +
    "Coverage: `meetings_available` is how many meetings this user may see in all (and by language), `found` how many of them pass the filters, `shown` how many are on this page. " +
    ACCESS_TEXT,
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    properties: {
      query: {
        ...nullable({ type: "string" }),
        description: "Words to look for in meeting titles, or null for no title filter.",
      },
      // Lists are not nullable (an empty list means no filter): strict tool schemas
      // allow at most 16 union-typed parameters across all tools, and nullable
      // participants and clients would make 18 (the API rejects that with 400).
      participants: {
        type: "array",
        items: { type: "string" },
        description: "Names of people who took part; each must match someone in the meeting. Empty list for no filter.",
      },
      clients: {
        type: "array",
        items: { type: "string" },
        description: "Names of clients the meeting must be linked to (whole words of a client's names, other names included). Empty list for no filter.",
      },
      date_from: {
        ...nullable({ type: "string", format: "date" }),
        description: "First day to include, YYYY-MM-DD, or null for no lower limit.",
      },
      date_to: {
        ...nullable({ type: "string", format: "date" }),
        description: "Last day to include, YYYY-MM-DD, or null for no upper limit.",
      },
      page: {
        ...nullable({ type: "integer" }),
        description: "Page of the result, starting at 1; null means the first page.",
      },
    },
    required: ["query", "participants", "clients", "date_from", "date_to", "page"],
    additionalProperties: false,
  },
};

export const SEARCH_TRANSCRIPTS_TOOL: Anthropic.Tool = {
  name: "search_transcripts",
  description:
    "Search inside meeting transcripts for the passages that best answer a question. Use it to find where something was said: a topic, a figure, a promise, an objection, a name. " +
    "It returns the best passages, not all of them: for a question about everything said on a subject over a period or across many meetings, use collect_statements, which goes through every meeting in a selection. " +
    `How it searches: each transcript is cut into fragments of consecutive whole lines (about ${FRAGMENT_TARGET_WORDS} words each, neighbouring fragments share a line or two), and each fragment is labelled with its meeting's title, date, client and participants. ` +
    "Fragments are found in two ways at once. By meaning, from `question`: this finds lines that say the same thing in other words or in another language. By words, from `words` and the words of `question`: case and word endings do not matter (price, prices, pricing; выгрузка, выгрузки), each fragment is analysed by the rules of its own language, a phrase matches only as these words in this order, parts of words do not match; very common words are ignored and listed back in ignored_words. " +
    `The candidates found both ways are then put in order by a ranking model that reads each fragment against \`question\`. ` +
    "So write `question` as a complete question or statement of what to find that stands on its own: name the client, the person or the subject instead of \"they\" or \"that\". " +
    "Put in `words` the exact names, numbers and terms that matter, with their forms in the other languages the meetings may be held in (meetings are mostly in English, some in Russian, a few in German, French or Spanish); null when `question` already says it all. " +
    "Where: `meeting_ids` limits the search to those meetings; null searches every meeting the current user may see. The fragment label carries the client a meeting is linked to, but to be sure to cover all meetings with a client or a person, get them with find_meetings and pass their ids. " +
    `Result: up to ${TOOL_LIMITS.fragments} fragments, grouped by meeting; meetings are ordered by their best fragment. At most ${PER_MEETING_FIRST} fragments are taken from one meeting before other meetings get their turn; more if there is room. ` +
    "Inside a meeting, fragments are in their order, and fragments that overlap or touch are joined into one passage. Each passage has its lines (id, n — the line's position in the meeting, at, speaker, who, text) and `relevance` from 0 to 1: how well the ranking model thinks it answers the question, comparable only within one result. " +
    "Relevance is an order, not a verdict: the last passages may be off the subject, and a passage that does not look relevant at first may still hold the answer. " +
    "Each meeting group has meeting_id, title, date, weekday, start, end, duration_min, language, clients, organizer, recorded_with, `recordings` if recorded twice, `candidates` (fragments of this meeting among the candidates) and `shown` (how many of them are shown). " +
    MEETING_TIME_TEXT +
    LINE_AT_TEXT +
    WHO_TEXT +
    RECORDINGS_TEXT +
    "Coverage: `searched_meetings` is how many meetings were searched (and by language); `word_matches` how many fragments contain any of the words, in how many meetings; `candidates` how many fragments were put in order, from how many meetings; `shown_fragments` how many are shown. " +
    "`more_candidates_in` lists meetings with candidates that are not shown at all, with their counts: search them with meeting_ids or open them. `meetings_not_indexed` lists meetings that could not be searched because their fragments are not built yet or are out of date: open them with open_meeting if they may matter. To read more around a line, use open_meeting from its position. " +
    "`search` says how the search went: \"words, meaning and ranking\" normally. If the search service is unavailable, it says so: then the order comes from the words alone (\"words only\") or ranking is skipped, and lines said in other words or in another language can be missed, so add synonyms and translations to `words` or open the meetings. " +
    ACCESS_TEXT,
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    properties: {
      question: {
        type: "string",
        description:
          "What to find, as a complete question or statement that stands on its own (names instead of pronouns), in any language.",
      },
      words: {
        ...nullable({ type: "array", items: { type: "string" } }),
        description:
          "Exact names, numbers, terms or short phrases to match as words, with their forms in the languages the meetings may be in; or null.",
      },
      meeting_ids: {
        ...nullable({ type: "array", items: { type: "string" } }),
        description:
          "Meeting ids such as M3 (from find_meetings, search_transcripts or collect_statements) to search in, or null for every meeting the user may see.",
      },
    },
    required: ["question", "words", "meeting_ids"],
    additionalProperties: false,
  },
};

export const OPEN_MEETING_TOOL: Anthropic.Tool = {
  name: "open_meeting",
  description:
    "Read the transcript of one meeting in order. " +
    "Use it when the person asks to see, retell or summarize a meeting, or when you need more context around a line you found. " +
    "`meeting_id` comes from find_meetings, search_transcripts or collect_statements. `from_line` is the position of the first line to return, starting at 1 (each line's n); null starts from the beginning. " +
    `Up to ${TOOL_LIMITS.meetingLines} lines are returned per call; \`range\` says which lines these are out of how many and, if the meeting goes on, which from_line to pass to read on. ` +
    "Returns the meeting (meeting_id, title, date, weekday, start, end, duration_min, language, clients, organizer, participants grouped by who they are, recorded_with, line_count and, if recorded twice, `recordings`), then its lines: id, n, at, speaker, who, text. " +
    MEETING_TIME_TEXT +
    LINE_AT_TEXT +
    WHO_TEXT +
    RECORDINGS_TEXT +
    "If the id is not a meeting the current user may see, the result says that there is no such meeting among the meetings available to this user and contains no lines. " +
    ACCESS_TEXT,
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    properties: {
      meeting_id: {
        type: "string",
        description: "Meeting id such as M3, from find_meetings, search_transcripts or collect_statements.",
      },
      from_line: {
        ...nullable({ type: "integer" }),
        description:
          "Position of the first line to return, starting at 1, or null to start from the beginning.",
      },
    },
    required: ["meeting_id", "from_line"],
    additionalProperties: false,
  },
};

const TOPIC_LIST_TEXT = TOPICS.map((t) => `${t.key} (${t.name})`).join("; ");

export const COLLECT_STATEMENTS_TOOL: Anthropic.Tool = {
  name: "collect_statements",
  description:
    "Collect what was said on a subject across many meetings at once: go through the summaries of every meeting in a selection and return the matching statements, each with its lines word for word. " +
    "Use it for questions about everything over a period or across meetings: what a client said about pricing this year, how a topic developed over time, every promise made to someone, all feedback on a candidate. " +
    "For a question about one thing said in one place, search_transcripts is enough; to read a meeting as a whole, use open_meeting. " +
    "Summaries: the transcript of each meeting was read in advance by a model, which wrote down the statements made in it. Each statement points to the line or few lines it comes from and has a one-sentence gist in English and topic labels from a fixed list. " +
    "A summary can miss a statement or label it loosely; the lines returned are the transcript itself. " +
    "Which meetings: `query`, `participants`, `clients`, `date_from` and `date_to` select meetings exactly as in find_meetings (`query` — words in the title; `participants` — people who took part, by whole words of their names; `clients` — by the meeting's link to the client, including the client's other names, not by the title; dates by the meeting's day in Europe/Berlin, inclusive; the filters given add up), but without a limit on their number: every selected meeting is gone through. With none of them given (null or an empty list), all meetings available to this user are taken. When a name matches several people or clients, `participants_matched` or `clients_matched` names them and meetings with any of them are taken. " +
    `Which statements: a statement matches if it carries one of \`topics\`, if one of \`words\` occurs in its gist or in its lines, or, when topics or words are given, if its gist is among the ${GIST_MEANING.top} closest in meaning to \`question\` in the selection (and not far from it). ` +
    "Words match as in search_transcripts: forms of a word match, parts of words do not; lines are analysed by the rules of their own language and the gist is in English, so English words also find statements from meetings held in other languages; add the words in the languages of the meetings to match their lines too. " +
    "Topics, words and `question` add up, so give all three: topics catch statements labelled with them, words catch statements labelled otherwise, and `question` catches statements that say it in other words. With neither topics nor words, every statement of the selected meetings is returned and `question` changes nothing. " +
    "When all statements of the selected meetings fit on one page, all of them are returned even if topics or words are given, and the ones that match carry `matched: true`: labels and words miss some statements that matter, so the others are worth reading too. Statements that do not match are left out only when the selection does not fit on one page. " +
    `Topics (key and name): ${TOPIC_LIST_TEXT}. ` +
    "Result: meetings in date order, oldest first, meetings without a known date last. Each has meeting_id, title, date, weekday, start, end, duration_min, language, clients, organizer, recorded_with, `recordings` if recorded twice, `statements_in_summary` (statements in its summary), `matching` (of them, how many matched), `shown` (how many statements are on this page) and `statements`: each with gist, topics, lines (id, n, at, speaker, who, text) and, when all statements are returned, `matched`. " +
    "Give facts with the ids of the lines; the gist is a paraphrase written by the model, not a quote. To read more around a statement, use open_meeting from its line's n. " +
    MEETING_TIME_TEXT +
    LINE_AT_TEXT +
    WHO_TEXT +
    RECORDINGS_TEXT +
    "Coverage: `meetings_in_selection` is how many meetings were selected; `meetings_with_summary` how many of them have a summary that was gone through; `meetings_with_matches` in how many something matched; `statements_in_selection` how many statements their summaries hold, `matching_statements` how many of them matched (`matched_by_meaning_only`: of them, how many matched by meaning alone) and `shown_statements` how many statements are on this page; `whole_summaries` is true when all statements of the selection are returned, matching or not; `undated_left_out` how many meetings passing the other filters were left out by the dates because their date is unknown. " +
    "`meetings_without_summary` lists selected meetings that have no summary (not made yet, or out of date because the transcript changed): nothing from them is included, so open them with open_meeting if they may matter. " +
    "When answering, say what was covered: how many meetings, over which dates, and which ones could not be gone through. " +
    `Pages: up to ${STATEMENTS_PER_PAGE} statements from up to ${STATEMENT_MEETINGS_PER_PAGE} meetings per page; a meeting is split between pages only if it alone has more matching statements than fit. ` +
    "`page` and `pages` say where you are; when `next_page` is not null, call again with the same parameters and that page to get the rest. " +
    ACCESS_TEXT,
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    properties: {
      query: {
        ...nullable({ type: "string" }),
        description: "Words to look for in meeting titles (as in find_meetings), or null for no title filter.",
      },
      participants: {
        type: "array",
        items: { type: "string" },
        description: "Names of people who took part (as in find_meetings); each must match someone in the meeting. Empty list for no filter.",
      },
      clients: {
        type: "array",
        items: { type: "string" },
        description: "Names of clients the meetings must be linked to (as in find_meetings). Empty list for no filter.",
      },
      date_from: {
        ...nullable({ type: "string", format: "date" }),
        description: "First day to include, YYYY-MM-DD, or null for no lower limit.",
      },
      date_to: {
        ...nullable({ type: "string", format: "date" }),
        description: "Last day to include, YYYY-MM-DD, or null for no upper limit.",
      },
      topics: {
        ...nullable({ type: "array", items: { type: "string", enum: TOPICS.map((t) => t.key) } }),
        description: "Topic keys from the list in the description; a statement carrying any of them is returned. Null for no topic filter.",
      },
      words: {
        ...nullable({ type: "array", items: { type: "string" } }),
        description:
          "Whole words or short phrases looked for in the gist and the lines of each statement, in English and in the languages the meetings may be in; null for no word filter.",
      },
      question: {
        ...nullable({ type: "string" }),
        description:
          "What to collect, as a plain question or statement that stands on its own (for example: what Acme said about prices and budgets); with topics or words, statements close to it in meaning also match. Null if there is nothing to add.",
      },
      page: {
        ...nullable({ type: "integer" }),
        description: "Page of the result, starting at 1; null means the first page.",
      },
    },
    required: ["query", "participants", "clients", "date_from", "date_to", "topics", "words", "question", "page"],
    additionalProperties: false,
  },
};

/** All chat functions: declared from the first request and never changed within a conversation. */
export const CHAT_TOOLS: Anthropic.Tool[] = [
  FIND_MEETINGS_TOOL,
  SEARCH_TRANSCRIPTS_TOOL,
  OPEN_MEETING_TOOL,
  COLLECT_STATEMENTS_TOOL,
];

const PARAMS: Record<ToolName, readonly string[]> = {
  find_meetings: ["query", "participants", "clients", "date_from", "date_to", "page"],
  search_transcripts: ["question", "words", "meeting_ids"],
  open_meeting: ["meeting_id", "from_line"],
  collect_statements: ["query", "participants", "clients", "date_from", "date_to", "topics", "words", "question", "page"],
};

// ---------------------------------------------------------------------------
// Stop words

// A short built-in list: articles, pronouns, auxiliaries, common prepositions
// and conjunctions, fillers. Meaningful short words (SSO, API, 1C) are not here.
const STOP_WORDS = new Set(
  [
    // English
    "a", "an", "the", "and", "or", "but", "nor", "of", "to", "in", "on", "at",
    "for", "with", "by", "from", "as", "into", "about",
    "is", "are", "was", "were", "be", "been", "being", "am", "do", "does",
    "did", "has", "have", "had", "will", "would", "can", "could", "shall",
    "should", "may", "might", "must",
    "i", "me", "my", "mine", "we", "us", "our", "ours", "you", "your",
    "yours", "he", "him", "his", "she", "her", "hers", "it", "its", "they",
    "them", "their", "theirs", "this", "that", "these", "those",
    "what", "which", "who", "whom", "whose", "how", "when", "where", "why",
    "there", "here", "then", "than", "so", "if", "not", "no", "yes", "yeah",
    "yep", "ok", "okay", "oh", "um", "uh", "hi", "hello", "please", "thanks",
    "just", "also", "too", "very",
    // Russian
    "и", "а", "но", "или", "да", "нет", "не", "ни", "в", "во", "на", "с",
    "со", "к", "ко", "о", "об", "обо", "от", "до", "по", "за", "из", "у",
    "для", "при", "про", "без", "над", "под",
    "я", "мы", "ты", "вы", "он", "она", "оно", "они", "меня", "мне", "нас",
    "нам", "тебя", "тебе", "вас", "вам", "его", "ему", "её", "ее", "ей",
    "их", "им", "мой", "моя", "моё", "мое", "мои", "наш", "наша", "наше",
    "наши", "ваш", "ваша", "ваше", "ваши", "свой", "это", "этот", "эта",
    "эти", "тот", "та", "те", "то", "что", "как", "где", "когда", "кто",
    "чем", "чтобы", "если", "так", "там", "тут", "здесь", "вот", "ну", "же",
    "ли", "бы", "был", "была", "было", "были", "быть", "есть", "уже", "ещё",
    "еще", "тоже", "также", "очень", "ок", "ага", "угу",
  ],
);

export type CleanedWords = {
  /** Words to search for. */
  words: string[];
  /** Dropped: stop words, single letters, no letters or digits, too long. */
  ignored: string[];
  /** Beyond the word limit. */
  unused: string[];
};

function isIgnored(word: string): boolean {
  if (word.length > MAX_WORD_LENGTH) return true;
  if (!/[\p{L}\p{N}]/u.test(word)) return true;
  if (/^\p{L}$/u.test(word)) return true;
  return STOP_WORDS.has(word.toLowerCase());
}

/** Trims, drops empties and duplicates (case-insensitive), and sets aside stop words. */
export function cleanWords(raw: string[]): CleanedWords {
  const words: string[] = [];
  const ignored: string[] = [];
  const unused: string[] = [];
  const seen = new Set<string>();
  for (const w of raw) {
    const t = w.trim().replace(/\s+/g, " ");
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    if (isIgnored(t)) ignored.push(t);
    else if (words.length >= MAX_WORDS) unused.push(t);
    else words.push(t);
  }
  return { words, ignored, unused };
}

/** A query string -> words (split on spaces, commas and semicolons; edge punctuation stripped). */
export function splitQuery(query: string): string[] {
  return query
    .split(/[\s,;]+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Fuzzy names

function squash(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length];
}

/**
 * The expected name for a name sent by the model: equal ignoring case and
 * punctuation (find-Meetings, findMeetings) or within edit distance 2 (1 for
 * names of up to 6 letters, so that "date" does not become date_to). The first
 * letter must match, or "date" would become page. null if not unambiguous.
 */
export function matchName(given: string, expected: readonly string[]): string | null {
  const g = squash(given);
  if (!g) return null;
  const scored = expected
    .filter((e) => squash(e)[0] === g[0])
    .map((e) => ({ e, d: editDistance(squash(e), g), max: squash(e).length <= 6 ? 1 : 2 }))
    .filter((x) => x.d <= x.max)
    .sort((a, b) => a.d - b.d);
  if (scored.length === 0) return null;
  if (scored.length > 1 && scored[0].d === scored[1].d) return null;
  return scored[0].e;
}

// ---------------------------------------------------------------------------
// Parameter validation

export type FindParams = {
  query: string | null;
  participants: string[] | null;
  clients: string[] | null;
  date_from: string | null;
  date_to: string | null;
  page: number;
};
export type SearchParams = { question: string; words: string[] | null; meeting_ids: string[] | null };
export type OpenParams = { meeting_id: string; from_line: number | null };
export type CollectParams = {
  query: string | null;
  participants: string[] | null;
  clients: string[] | null;
  date_from: string | null;
  date_to: string | null;
  topics: string[] | null;
  words: string[] | null;
  question: string | null;
  page: number;
};

export type PreparedCall =
  | { ok: true; name: "find_meetings"; params: FindParams }
  | { ok: true; name: "search_transcripts"; params: SearchParams }
  | { ok: true; name: "open_meeting"; params: OpenParams }
  | { ok: true; name: "collect_statements"; params: CollectParams }
  | {
      ok: false;
      /** The function name if recognised, otherwise as the model sent it. */
      name: string;
      /** Text for the model. */
      message: string;
      /** Short reason for people. */
      reason: string;
    };

class ParamError extends Error {
  constructor(
    readonly forModel: string,
    readonly reason: string,
  ) {
    super(forModel);
  }
}

/** Meeting id: "M3", "m3", "3", "M03" -> "M3"; otherwise null. */
export function normalizeMeetingId(value: unknown): string | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return `M${value}`;
  if (typeof value !== "string") return null;
  const m = /^m?\s*0*(\d{1,9})$/i.exec(value.trim());
  if (!m || Number(m[1]) === 0) return null;
  return `M${Number(m[1])}`;
}

/** A real calendar date written as YYYY-MM-DD. */
function validDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

function dateParam(name: string, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new ParamError(
      `\`${name}\` must be a date as YYYY-MM-DD or null; got ${JSON.stringify(value)}.`,
      `${name}: not a date`,
    );
  }
  // The model sometimes wraps the date in extra quotes inside the string: '"2024-01-01"'.
  // The meaning is unambiguous, so one pair of outer quotes is stripped instead of
  // rejecting, which would cost an extra round.
  const t = value.trim().replace(/^(["'“”‘’])\s*(.*?)\s*["'“”‘’]$/, "$2");
  if (!t) return null;
  if (!validDate(t)) {
    throw new ParamError(
      `\`${name}\` must be a real calendar date written as YYYY-MM-DD, or null; got "${t}". No search was made.`,
      `${name}: invalid date "${t}"`,
    );
  }
  return t;
}

function stringList(name: string, value: unknown): string[] {
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || !list.every((w) => typeof w === "string")) {
    throw new ParamError(
      `\`${name}\` must be a list of strings; got ${JSON.stringify(value)}.`,
      `${name}: not a list of strings`,
    );
  }
  return list;
}

/** Maps the model's keys to the expected parameter names. */
function mapParams(tool: ToolName, input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new ParamError(
      JSON.stringify({ INVALID_JSON: JSON.stringify(input) }),
      "parameters could not be read",
    );
  }
  const expected = PARAMS[tool];
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    const name = matchName(key, expected);
    if (!name || Object.hasOwn(out, name)) {
      throw new ParamError(
        `Unknown parameter "${key}" for ${tool}. Its parameters are exactly: ${expected.join(", ")}.`,
        `unknown parameter "${key}"`,
      );
    }
    out[name] = value;
  }
  return out;
}

/** `words`: a list of strings, or null when missing or blank. */
function wordsParam(value: unknown): string[] | null {
  if (value === null || value === undefined) return null;
  const list = stringList("words", value);
  return list.some((w) => w.trim()) ? list : null;
}

/** Names of people or clients without empties and duplicates (case-insensitive); an empty list becomes null. */
function nameList(name: string, value: unknown): string[] | null {
  if (value === null || value === undefined) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of stringList(name, value)) {
    const t = raw.trim().replace(/\s+/g, " ");
    if (!/[\p{L}\p{N}]/u.test(t) || seen.has(t.toLowerCase())) continue;
    if (t.length > MAX_WORD_LENGTH) {
      throw new ParamError(`Each name in \`${name}\` must be at most ${MAX_WORD_LENGTH} characters. No search was made.`, `${name}: name too long`);
    }
    seen.add(t.toLowerCase());
    out.push(t);
  }
  if (out.length > MAX_WORDS) {
    throw new ParamError(`\`${name}\` takes at most ${MAX_WORDS} names; got ${out.length}. No search was made.`, `${name}: too many names`);
  }
  return out.length ? out : null;
}

/** Page number: an integer from 1; null means the first page. */
function pageParam(value: unknown): number {
  if (value === null || value === undefined) return 1;
  const n = typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1) {
    throw new ParamError(`\`page\` must be a whole number starting at 1, or null; got ${JSON.stringify(value)}.`, `invalid page ${JSON.stringify(value)}`);
  }
  return n;
}

function parseFind(raw: Record<string, unknown>): FindParams {
  let query: string | null = null;
  if (raw.query !== null && raw.query !== undefined) {
    if (typeof raw.query !== "string") {
      throw new ParamError(
        `\`query\` must be a string or null; got ${JSON.stringify(raw.query)}.`,
        "query: not a string",
      );
    }
    query = raw.query.trim() || null;
  }
  const participants = nameList("participants", raw.participants);
  const clients = nameList("clients", raw.clients);
  const date_from = dateParam("date_from", raw.date_from);
  const date_to = dateParam("date_to", raw.date_to);
  if (date_from && date_to && date_from > date_to) {
    throw new ParamError(
      `\`date_from\` (${date_from}) is later than \`date_to\` (${date_to}). No search was made.`,
      "date_from is later than date_to",
    );
  }
  return { query, participants, clients, date_from, date_to, page: pageParam(raw.page) };
}

function parseSearch(raw: Record<string, unknown>): SearchParams {
  if (typeof raw.question !== "string" || !raw.question.trim()) {
    throw new ParamError(
      "`question` is required: what to find, as a complete question or statement.",
      "question is missing",
    );
  }
  const question = raw.question.trim().replace(/\s+/g, " ");
  const words = wordsParam(raw.words);
  let meeting_ids: string[] | null = null;
  if (raw.meeting_ids !== null && raw.meeting_ids !== undefined) {
    const ids = stringList("meeting_ids", raw.meeting_ids);
    const bad = ids.filter((id) => normalizeMeetingId(id) === null);
    if (bad.length) {
      throw new ParamError(
        `Each meeting id must look like "M12", as returned by find_meetings or search_transcripts; got ${bad.map((b) => JSON.stringify(b)).join(", ")}. No search was made.`,
        `invalid meeting id ${bad.map((b) => `"${b}"`).join(", ")}`,
      );
    }
    const normalized = [...new Set(ids.map((id) => normalizeMeetingId(id)!))];
    // An empty list means the same as null: all meetings.
    meeting_ids = normalized.length ? normalized : null;
  }
  return { question, words, meeting_ids };
}

function parseOpen(raw: Record<string, unknown>): OpenParams {
  if (raw.meeting_id === undefined || raw.meeting_id === null) {
    throw new ParamError(
      "`meeting_id` is required: a meeting id such as M3 from find_meetings or search_transcripts.",
      "meeting_id is missing",
    );
  }
  const meeting_id = normalizeMeetingId(raw.meeting_id);
  if (!meeting_id) {
    throw new ParamError(
      `\`meeting_id\` must look like "M12", as returned by find_meetings or search_transcripts; got ${JSON.stringify(raw.meeting_id)}.`,
      `invalid meeting id "${String(raw.meeting_id)}"`,
    );
  }
  let from_line: number | null = null;
  const f = raw.from_line;
  if (f !== null && f !== undefined) {
    const n = typeof f === "string" && /^\s*\d+\s*$/.test(f) ? Number(f) : f;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1) {
      throw new ParamError(
        `\`from_line\` must be a whole number starting at 1, or null; got ${JSON.stringify(f)}.`,
        `invalid from_line ${JSON.stringify(f)}`,
      );
    }
    from_line = n;
  }
  return { meeting_id, from_line };
}

const TOPIC_KEYS = TOPICS.map((t) => t.key);

function parseCollect(raw: Record<string, unknown>): CollectParams {
  const { query, participants, clients, date_from, date_to, page } = parseFind(raw);
  let topics: string[] | null = null;
  if (raw.topics !== null && raw.topics !== undefined) {
    const given = stringList("topics", raw.topics).map((t) => t.trim()).filter(Boolean);
    const keys: string[] = [];
    const unknown: string[] = [];
    for (const t of given) {
      const key = TOPIC_KEYS.includes(t) ? t : matchName(t, TOPIC_KEYS);
      if (key) {
        if (!keys.includes(key)) keys.push(key);
      } else unknown.push(t);
    }
    if (unknown.length) {
      throw new ParamError(
        `Unknown topic ${unknown.map((u) => JSON.stringify(u)).join(", ")}. Topics are exactly: ${TOPIC_KEYS.join(", ")}. Nothing was collected.`,
        `unknown topic ${unknown.map((u) => `"${u}"`).join(", ")}`,
      );
    }
    topics = keys.length ? keys : null;
  }
  const words = wordsParam(raw.words);
  let question: string | null = null;
  if (raw.question !== null && raw.question !== undefined) {
    if (typeof raw.question !== "string") {
      throw new ParamError(`\`question\` must be a string or null; got ${JSON.stringify(raw.question)}.`, "invalid question");
    }
    question = raw.question.trim().replace(/\s+/g, " ") || null;
  }
  return { query, participants, clients, date_from, date_to, topics, words, question, page };
}

/** Validates the function name and parameters sent by the model. Does not touch the database. */
export function prepareToolCall(name: string, input: unknown): PreparedCall {
  const tool = matchName(name, TOOL_NAMES) as ToolName | null;
  if (!tool) {
    return {
      ok: false,
      name,
      message: `Unknown function "${name}". The functions are exactly: ${TOOL_NAMES.join(", ")}.`,
      reason: `unknown function "${name}"`,
    };
  }
  try {
    const raw = mapParams(tool, input);
    switch (tool) {
      case "find_meetings":
        return { ok: true, name: tool, params: parseFind(raw) };
      case "search_transcripts":
        return { ok: true, name: tool, params: parseSearch(raw) };
      case "open_meeting":
        return { ok: true, name: tool, params: parseOpen(raw) };
      case "collect_statements":
        return { ok: true, name: tool, params: parseCollect(raw) };
    }
  } catch (e) {
    if (e instanceof ParamError) {
      return { ok: false, name: tool, message: e.forModel, reason: e.reason };
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Execution

export type ToolOutcome = {
  /** Function name (exact if recognised). */
  name: string;
  /** Validated parameters; null if validation failed. */
  params: Record<string, unknown> | null;
  isError: boolean;
  /** Result text for the model. */
  content: string;
  /** Short reason for people, on error. */
  error?: string;
  summary: ToolSummary;
  meetings: MeetingRef[];
  /** Lines the model saw (search_transcripts, open_meeting, collect_statements). */
  lines: FoundLine[];
};

export type RunOptions = {
  archive?: MeetingArchive;
  limits?: Partial<ToolLimits>;
};

const NO_SUMMARY: ToolSummary = { meetings: 0, lines: 0, total: null };

function quoted(words: string[]): string {
  return words.map((w) => JSON.stringify(w)).join(", ");
}

function refOf(m: MeetingInfo): MeetingRef {
  return { meeting_id: m.meeting_id, title: m.title, date: m.date };
}

function errorOutcome(name: string, params: Record<string, unknown> | null, content: string, reason: string): ToolOutcome {
  return { name, params, isError: true, content, error: reason, summary: NO_SUMMARY, meetings: [], lines: [] };
}

function nothingToSearch(name: string, params: Record<string, unknown>, ignored: string[]): ToolOutcome {
  return errorOutcome(
    name,
    params,
    ignored.length
      ? `All the words were ignored as too common to search for: ${quoted(ignored)}. No search was made. Give content words: topics, names, numbers, terms.`
      : "No words to search for were given. No search was made. Give content words: topics, names, numbers, terms.",
    "no words left to search for",
  );
}

const LANGUAGE_NAMES: Record<string, string> = { en: "English", ru: "Russian", de: "German", fr: "French", es: "Spanish" };
const CYRILLIC = /\p{Script=Cyrillic}/u;
const LATIN = /\p{Script=Latin}/u;

/**
 * Script hint: words are matched against text as written, without translation,
 * so meetings in a language whose script none of the words uses can match only
 * on names.
 */
function alphabetNote(words: string[], byLanguage: Record<string, number>, kind: "titles" | "lines"): string | undefined {
  const what = kind === "titles" ? "meetings available to this user" : "searched meetings";
  const notes: string[] = [];
  const say = (count: number, languages: string, alphabet: string) => {
    const one = count === 1;
    const effect =
      kind === "titles"
        ? `so ${one ? "its title" : "their titles"}, usually written in ${languages}, cannot match`
        : alphabet === "Cyrillic"
          ? `so in ${one ? "its" : "their"} lines only Latin-script words such as names can match`
          : `so nothing can match in ${one ? "its" : "their"} lines`;
    notes.push(
      `${count} of the ${what} ${one ? "is" : "are"} held in ${languages}, and none of the words is written in ${alphabet}, ${effect}. To include ${one ? "it" : "them"}, add the words in ${languages}.`,
    );
  };
  const ru = byLanguage.ru ?? 0;
  if (ru > 0 && !words.some((w) => CYRILLIC.test(w))) say(ru, "Russian", "Cyrillic");
  const latin = Object.entries(byLanguage).filter(([l, n]) => l !== "ru" && l in LANGUAGE_NAMES && n > 0);
  const latinCount = latin.reduce((n, [, c]) => n + c, 0);
  if (latinCount > 0 && !words.some((w) => LATIN.test(w))) say(latinCount, latin.map(([l]) => LANGUAGE_NAMES[l]).join(", "), "Latin script");
  return notes.length ? notes.join(" ") : undefined;
}

function joinNotes(notes: (string | undefined | null | false)[]): string | undefined {
  const text = notes.filter(Boolean).join(" ");
  return text || undefined;
}

/** Meeting details for search and collect groups: without participants and line count (open_meeting gives those). */
function meetingHead(m: MeetingInfo): Omit<MeetingInfo, "participants" | "line_count"> {
  const { participants: _p, line_count: _l, ...head } = m;
  void _p;
  void _l;
  return head;
}

function lineOut(l: MeetingLine) {
  return { id: l.id, n: l.n, ...(l.at ? { at: l.at } : {}), speaker: l.speaker, who: l.who, text: l.text };
}

/** The meeting filters in words, for the "nothing matched" note. */
function selectionWhat(f: { words: string[] | null; participants: string[] | null; clients: string[] | null; date_from: string | null; date_to: string | null }): string {
  const what: string[] = [];
  if (f.words) what.push(`title words ${quoted(f.words)}`);
  if (f.participants) what.push(`${f.participants.length === 1 ? "participant" : "participants"} ${quoted(f.participants)}`);
  if (f.clients) what.push(`${f.clients.length === 1 ? "client" : "clients"} ${quoted(f.clients)}`);
  if (f.date_from || f.date_to) {
    what.push(`dates ${f.date_from ? `from ${f.date_from}` : ""}${f.date_from && f.date_to ? " " : ""}${f.date_to ? `to ${f.date_to}` : ""}`);
  }
  return what.join("; ");
}

/** Notes about the meeting selection, shared by find_meetings and collect_statements. */
function selectionNotes(sel: SelectionNotes, verb: "see" | "include"): (string | false)[] {
  const n = sel.undatedLeftOut;
  const nameParts: string[] = [];
  if (sel.queryNames.clients.length) {
    nameParts.push(`${quoted(sel.queryNames.clients)} ${sel.queryNames.clients.length === 1 ? "is the name of a client" : "are names of clients"}`);
  }
  if (sel.queryNames.people.length) {
    nameParts.push(`${quoted(sel.queryNames.people)} ${sel.queryNames.people.length === 1 ? "is the name of a person" : "are names of people"} in meetings available to this user`);
  }
  return [
    sel.unmatched.participants.length > 0 &&
      `No participant of the meetings available to this user matches ${quoted(sel.unmatched.participants)}.`,
    sel.unmatched.clients.length > 0 &&
      `None of the meetings available to this user is linked to a client named ${quoted(sel.unmatched.clients)}.`,
    ...sel.ambiguous.map(
      (a) => `The name "${a.word}" matches ${a.clients.length} different clients: ${a.clients.join(", ")}; meetings of any of them are included.`,
    ),
    ...sel.ambiguousPeople.map(
      (a) => `The name "${a.word}" matches ${a.people.length} different people: ${a.people.join(", ")}; meetings with any of them are included.`,
    ),
    n > 0 &&
      `${n} meeting${n === 1 ? "" : "s"} passing the other filters ${n === 1 ? "has" : "have"} no known date and ${n === 1 ? "was" : "were"} left out by the date limits; call again without dates to ${verb} ${n === 1 ? "it" : "them"}.`,
    nameParts.length > 0 &&
      `query looks only at meeting titles, and in it ${nameParts.join("; ")}. To select meetings linked to a client or with a person, pass the name in clients or participants.`,
  ];
}

async function runFind(person: string, p: FindParams, archive: MeetingArchive, limits: ToolLimits): Promise<ToolOutcome> {
  let words: string[] | null = null;
  let ignored: string[] = [];
  let unused: string[] = [];
  if (p.query !== null) {
    const cleaned = cleanWords(splitQuery(p.query));
    if (cleaned.words.length === 0 && !p.participants && !p.clients) return nothingToSearch("find_meetings", { ...p }, cleaned.ignored);
    words = cleaned.words.length ? cleaned.words : null;
    ({ ignored, unused } = cleaned);
  }
  const params = { ...p, ...(ignored.length ? { ignored_words: ignored } : {}) };
  const found = await archive.findMeetings(person, {
    words,
    participants: p.participants,
    clients: p.clients,
    dateFrom: p.date_from,
    dateTo: p.date_to,
    page: p.page,
    limit: limits.meetings,
  });
  const { total, meetings } = found;
  const nextPage = found.page < found.pages ? found.page + 1 : null;
  const first = (found.page - 1) * limits.meetings + 1;

  const what = selectionWhat({ ...p, words });
  const note = joinNotes([
    total === 0 &&
      (what
        ? `No meeting available to this user passes the filters (${what}). Only meetings this user may see were searched.`
        : "There are no meetings available to this user."),
    total > 0 &&
      meetings.length === 0 &&
      `There ${found.pages === 1 ? "is only 1 page" : `are only ${found.pages} pages`}; page ${found.page} is empty.`,
    nextPage !== null &&
      `This is page ${found.page} of ${found.pages}: meetings ${first}–${first + meetings.length - 1} of ${total} found, in the order described. Call again with the same parameters and page ${nextPage} for the next ones.`,
    ...selectionNotes(found, "see"),
    unused.length > 0 && `Only the first ${MAX_WORDS} words were used; not used: ${quoted(unused)}.`,
    words && alphabetNote(words, found.availableByLanguage, "titles"),
  ]);

  const body = {
    query: p.query,
    participants: p.participants,
    clients: p.clients,
    date_from: p.date_from,
    date_to: p.date_to,
    ...(ignored.length ? { ignored_words: ignored } : {}),
    meetings_available: found.available,
    meetings_available_by_language: found.availableByLanguage,
    found: total,
    shown: meetings.length,
    page: found.page,
    pages: found.pages,
    next_page: nextPage,
    ...(found.undatedLeftOut ? { undated_left_out: found.undatedLeftOut } : {}),
    ...(found.ambiguous.length ? { clients_matched: found.ambiguous } : {}),
    ...(found.ambiguousPeople.length ? { participants_matched: found.ambiguousPeople } : {}),
    meetings,
    ...(note ? { note } : {}),
  };
  return {
    name: "find_meetings",
    params,
    isError: false,
    content: JSON.stringify(body),
    summary: { meetings: meetings.length, lines: 0, total },
    meetings: meetings.map(refOf),
    lines: [],
  };
}

const SEARCH_MODE_TEXT: Record<SearchTranscriptsResult["mode"], string> = {
  words_meaning_rerank: "words, meaning and ranking",
  words_meaning: "words and meaning, without ranking",
  words_only: "words only",
};

async function runSearch(person: string, p: SearchParams, archive: MeetingArchive, limits: ToolLimits): Promise<ToolOutcome> {
  // Keyword search uses the model's words plus the words of the question itself.
  const given = cleanWords(p.words ?? []);
  const fromQuestion = cleanWords(splitQuery(p.question));
  const merged = cleanWords([...given.words, ...fromQuestion.words, ...given.unused]);
  const words = merged.words;
  const ignored = given.ignored;
  const unused = merged.unused;
  const params = { question: p.question, words: p.words, meeting_ids: p.meeting_ids };

  const res = await archive.searchTranscripts(person, {
    question: p.question,
    words,
    meetingIds: p.meeting_ids,
    limit: limits.fragments,
  });
  const lineCount = res.groups.reduce((n, g) => n + g.passages.reduce((k, x) => k + x.lines.length, 0), 0);
  const searchText = res.degraded
    ? `${SEARCH_MODE_TEXT[res.mode]} (${res.degraded})`
    : SEARCH_MODE_TEXT[res.mode];

  const where = p.meeting_ids
    ? `${res.searched} of the requested meetings`
    : `all ${res.searched} meetings available to this user`;
  const note = joinNotes([
    res.notAvailable.length > 0 &&
      `There ${res.notAvailable.length === 1 ? "is no meeting" : "are no meetings"} ${res.notAvailable.join(", ")} among the meetings available to this user; ${res.notAvailable.length === 1 ? "it was" : "they were"} not searched.`,
    res.mode === "words_only" &&
      res.degraded &&
      `Search by meaning and ranking were not available (${res.degraded}), so this result is by words only: fragments with more of the words come first. Lines that say it in other words or in another language can be missed: add synonyms and translations to words, or open the meetings.`,
    res.mode === "words_meaning" &&
      res.degraded &&
      `Ranking was not available (${res.degraded}), so the order comes from the word and meaning searches combined, without the ranking model; relevance is not given.`,
    res.unusable.length > 0 && `These words carry no searchable content and were not used: ${quoted(res.unusable)}.`,
    res.searched > 0 && res.shownFragments === 0 && res.notIndexed.length < res.searched &&
      (res.mode !== "words_only"
        ? `Nothing was found. Searched: ${where}.`
        : words.length
          ? `No fragment contains any of the words ${quoted(words)}. Searched: ${where}.`
          : `Nothing could be searched: search by meaning is not available and neither question nor words has a searchable word. Searched: ${where}.`),
    res.notIndexed.length > 0 &&
      `${res.notIndexed.length} of the searched meetings ${res.notIndexed.length === 1 ? "has" : "have"} no up-to-date fragments and could not be searched; ${res.notIndexed.length === 1 ? "it is" : "they are"} listed in meetings_not_indexed and can be read with open_meeting.`,
    res.candidates.fragments > res.shownFragments &&
      `Showing ${res.shownFragments} of ${res.candidates.fragments} candidate fragments, best first.` +
        (res.more.length ? " Meetings in more_candidates_in have candidates that are not shown; search them with meeting_ids or open them." : ""),
    unused.length > 0 && `Only the first ${MAX_WORDS} words were used; not used: ${quoted(unused)}.`,
    res.mode === "words_only" && words.length > 0 && alphabetNote(words, res.searchedByLanguage, "lines"),
  ]);

  const body = {
    question: p.question,
    words,
    ...(ignored.length ? { ignored_words: ignored } : {}),
    meeting_ids: p.meeting_ids,
    search: searchText,
    searched_meetings: res.searched,
    searched_meetings_by_language: res.searchedByLanguage,
    word_matches: res.wordMatches,
    candidates: res.candidates,
    shown_fragments: res.shownFragments,
    meetings: res.groups.map((g) => ({
      ...meetingHead(g.meeting),
      candidates: g.candidates,
      shown: g.shown,
      passages: g.passages.map((x) => ({
        ...(x.relevance !== null ? { relevance: Math.round(x.relevance * 100) / 100 } : {}),
        lines: x.lines.map(lineOut),
      })),
    })),
    ...(res.more.length ? { more_candidates_in: res.more } : {}),
    ...(res.notIndexed.length ? { meetings_not_indexed: res.notIndexed } : {}),
    ...(note ? { note } : {}),
  };
  return {
    name: "search_transcripts",
    params: { ...params, words_used: words, ...(ignored.length ? { ignored_words: ignored } : {}) },
    isError: false,
    content: JSON.stringify(body),
    summary: {
      meetings: res.groups.length,
      lines: lineCount,
      total: res.candidates.fragments,
      search: {
        mode: res.mode,
        ...(res.degraded ? { degraded: res.degraded } : {}),
        embedMs: res.timing.embedMs,
        dbMs: res.timing.dbMs,
        rerankMs: res.timing.rerankMs,
        waitMs: res.timing.waitMs,
        totalMs: res.timing.totalMs,
        voyageTokens: res.voyageTokens,
        fragmentsShown: res.shownFragments,
        candidates: res.candidates.fragments,
      },
    },
    meetings: res.groups.map((g) => refOf(g.meeting)),
    lines: res.groups.flatMap((g) => g.passages.flatMap((x) => x.lines.map((l) => toFoundLine(g.meeting, l)))),
  };
}

/** "No such meeting" text: identical for a missing and a hidden meeting, apart from the id. */
export function meetingNotAvailableText(meetingId: string): string {
  return `There is no meeting ${meetingId} among the meetings available to this user. No lines are returned.`;
}

function rangeText(meeting: MeetingInfo, from: number, lines: MeetingLine[]): string {
  const count = meeting.line_count;
  if (lines.length === 0) {
    return `This meeting has ${count} lines; there are none from position ${from}.`;
  }
  const first = lines[0].n;
  const last = lines[lines.length - 1].n;
  if (first === 1 && last === count) return `Lines 1–${count} of ${count}: the whole meeting.`;
  if (last < count) return `Lines ${first}–${last} of ${count}. To read on, call open_meeting with from_line ${last + 1}.`;
  return `Lines ${first}–${last} of ${count}: the end of the meeting.`;
}

async function runOpen(person: string, p: OpenParams, archive: MeetingArchive, limits: ToolLimits): Promise<ToolOutcome> {
  const params = { ...p };
  const from = p.from_line ?? 1;
  const opened = await archive.openMeeting(person, {
    meetingId: p.meeting_id,
    fromLine: from,
    limit: limits.meetingLines,
  });
  if (!opened) {
    return errorOutcome("open_meeting", params, meetingNotAvailableText(p.meeting_id), "meeting not available");
  }
  const { meeting, lines } = opened;
  const body = {
    meeting,
    lines: lines.map(lineOut),
    range: rangeText(meeting, from, lines),
  };
  return {
    name: "open_meeting",
    params,
    isError: false,
    content: JSON.stringify(body),
    summary: { meetings: 1, lines: lines.length, total: meeting.line_count },
    meetings: [refOf(meeting)],
    lines: lines.map((l) => toFoundLine(meeting, l)),
  };
}

async function runCollect(person: string, p: CollectParams, archive: MeetingArchive, limits: ToolLimits): Promise<ToolOutcome> {
  let selectWords: string[] | null = null;
  let ignored: string[] = [];
  let unused: string[] = [];
  if (p.query !== null) {
    const cleaned = cleanWords(splitQuery(p.query));
    if (cleaned.words.length === 0 && !p.participants && !p.clients) return nothingToSearch("collect_statements", { ...p }, cleaned.ignored);
    selectWords = cleaned.words.length ? cleaned.words : null;
    ({ ignored, unused } = cleaned);
  }
  let textWords: string[] | null = null;
  let ignoredText: string[] = [];
  let unusedText: string[] = [];
  if (p.words !== null) {
    const cleaned = cleanWords(p.words);
    if (cleaned.words.length === 0 && p.topics === null) return nothingToSearch("collect_statements", { ...p }, cleaned.ignored);
    textWords = cleaned.words.length ? cleaned.words : null;
    ignoredText = cleaned.ignored;
    unusedText = cleaned.unused;
  }
  const allIgnored = [...ignored, ...ignoredText];
  const params = {
    ...p,
    ...(textWords ? { words_used: textWords } : {}),
    ...(allIgnored.length ? { ignored_words: allIgnored } : {}),
  };
  const res = await archive.collectStatements(person, {
    words: selectWords,
    participants: p.participants,
    clients: p.clients,
    dateFrom: p.date_from,
    dateTo: p.date_to,
    topics: p.topics,
    textWords,
    question: p.question,
    page: p.page,
    pageStatements: limits.statements,
    pageMeetings: limits.statementMeetings,
  });
  const shown = res.groups.reduce((n, g) => n + g.rows.length, 0);

  const what = selectionWhat({ ...p, words: selectWords });
  const filter = [
    p.topics && `the topics ${p.topics.join(", ")}`,
    textWords && `the words ${quoted(textWords)}`,
    res.meaning.used && "a gist close in meaning to the question",
  ]
    .filter(Boolean)
    .join(" or ");
  // Statement words that repeat the meeting filter (e.g. a project or client
  // name) match only statements where the word is actually said.
  const selectLower = new Set([
    ...(selectWords ?? []).map((w) => w.toLowerCase()),
    ...[...(p.participants ?? []), ...(p.clients ?? [])].flatMap((n) => n.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []),
  ]);
  const repeated = (textWords ?? []).filter((w) => selectLower.has(w.toLowerCase()));
  const lastShownGroup = res.groups[res.groups.length - 1];
  const nextPage = res.page < res.pages ? res.page + 1 : null;
  const note = joinNotes([
    res.meetingsInSelection === 0 &&
      (what
        ? `No meeting available to this user passes the filters (${what}). Only meetings this user may see were considered.`
        : "There are no meetings available to this user."),
    res.meetingsInSelection > 0 &&
      res.statementsTotal === 0 &&
      res.meetingsWithSummary > 0 &&
      (res.wholeSummaries
        ? `None of the ${res.statementsInSelection} statements in the summaries of the ${res.meetingsWithSummary} selected meetings with a summary has ${filter}; they fit on one page, so all of them are returned, none marked as matched.`
        : `None of the ${res.statementsInSelection} statements in the summaries of the ${res.meetingsWithSummary} selected meetings with a summary has ${filter}. Try other topics or words, or search the transcripts with search_transcripts.`),
    res.wholeSummaries &&
      res.statementsTotal > 0 &&
      `All ${res.statementsInSelection} statements of the ${res.meetingsWithSummary} selected meetings with a summary fit on one page, so all of them are returned, not only the ${res.statementsTotal} that match ${filter}; those carry matched: true.`,
    res.statementsTotal > 0 &&
      res.page > res.pages &&
      `There ${res.pages === 1 ? "is only 1 page" : `are only ${res.pages} pages`}; page ${res.page} is empty.`,
    nextPage !== null &&
      `This is page ${res.page} of ${res.pages}: ${shown} of ${res.statementsTotal} matching statements. Call again with the same parameters and page ${nextPage} for the rest.`,
    lastShownGroup && lastShownGroup.rows.length < lastShownGroup.matching && nextPage !== null &&
      `Meeting ${lastShownGroup.meeting.meeting_id} continues on page ${nextPage}.`,
    res.withoutSummary.length > 0 &&
      `${res.withoutSummary.length} selected meeting${res.withoutSummary.length === 1 ? " has" : "s have"} no summary, so nothing from ${res.withoutSummary.length === 1 ? "it" : "them"} is included; ${res.withoutSummary.length === 1 ? "it is" : "they are"} listed in meetings_without_summary and can be read with open_meeting.`,
    ...selectionNotes(res, "include"),
    repeated.length > 0 &&
      !res.wholeSummaries &&
      res.statementsTotal < res.statementsInSelection &&
      `The words ${quoted(repeated)} were also used to select the meetings. As a statement filter they match only the statements that contain them: ${res.statementsTotal} of the ${res.statementsInSelection} statements of the selected meetings matched. To get every statement of these meetings, call again with words and topics null.`,
    res.meaning.degraded !== null &&
      `Matching by meaning was not available (${res.meaning.degraded}), so statements matched by topics and words only; statements that say it in other words can be missed: add synonyms to words or call again without topics and words to get every statement.`,
    unused.length > 0 && `Only the first ${MAX_WORDS} words of query were used; not used: ${quoted(unused)}.`,
    unusedText.length > 0 && `Only the first ${MAX_WORDS} words were used; not used: ${quoted(unusedText)}.`,
  ]);

  const body = {
    query: p.query,
    participants: p.participants,
    clients: p.clients,
    date_from: p.date_from,
    date_to: p.date_to,
    topics: p.topics,
    words: textWords,
    question: p.question,
    ...(allIgnored.length ? { ignored_words: allIgnored } : {}),
    meetings_in_selection: res.meetingsInSelection,
    meetings_with_summary: res.meetingsWithSummary,
    meetings_with_matches: res.meetingsWithMatches,
    statements_in_selection: res.statementsInSelection,
    matching_statements: res.statementsTotal,
    ...(res.meaning.used ? { matched_by_meaning_only: res.meaning.onlyByMeaning } : {}),
    shown_statements: shown,
    ...(res.wholeSummaries ? { whole_summaries: true } : {}),
    ...(res.undatedLeftOut ? { undated_left_out: res.undatedLeftOut } : {}),
    ...(res.ambiguous.length ? { clients_matched: res.ambiguous } : {}),
    ...(res.ambiguousPeople.length ? { participants_matched: res.ambiguousPeople } : {}),
    ...(res.withoutSummary.length ? { meetings_without_summary: res.withoutSummary } : {}),
    page: res.page,
    pages: res.pages,
    next_page: nextPage,
    meetings: res.groups.map((g) => ({
      ...meetingHead(g.meeting),
      statements_in_summary: g.statements,
      matching: g.matching,
      shown: g.rows.length,
      statements: g.rows.map((r) => ({
        gist: r.gist,
        topics: r.topics,
        ...(res.wholeSummaries ? { matched: r.matched } : {}),
        lines: r.lines.map(lineOut),
      })),
    })),
    ...(note ? { note } : {}),
  };
  const lines = res.groups.flatMap((g) => g.rows.flatMap((r) => r.lines.map((l) => toFoundLine(g.meeting, l))));
  return {
    name: "collect_statements",
    params,
    isError: false,
    content: JSON.stringify(body),
    summary: {
      meetings: res.groups.length,
      lines: lines.length,
      total: res.statementsTotal,
      coverage: {
        meetingsInSelection: res.meetingsInSelection,
        meetingsWithSummary: res.meetingsWithSummary,
        meetingsWithMatches: res.meetingsWithMatches,
        statements: res.statementsTotal,
        statementsShown: shown,
        ...(res.wholeSummaries ? { wholeSummaries: true } : {}),
        undatedLeftOut: res.undatedLeftOut,
        page: res.page,
        pages: res.pages,
        ...(res.meaning.used ? { byMeaningOnly: res.meaning.onlyByMeaning } : {}),
        ...(res.meaning.degraded ? { meaningDegraded: res.meaning.degraded } : {}),
      },
    },
    meetings: res.groups.map((g) => refOf(g.meeting)),
    lines,
  };
}

/**
 * Runs a validated call on behalf of a person (email supplied by the server).
 * Database failures are not turned into a result for the model: they propagate.
 */
export async function runToolCall(
  person: string,
  call: PreparedCall,
  options: RunOptions = {},
): Promise<ToolOutcome> {
  if (!call.ok) return errorOutcome(call.name, null, call.message, call.reason);
  const archive = options.archive ?? mmArchive;
  const limits: ToolLimits = { ...TOOL_LIMITS, ...options.limits };
  switch (call.name) {
    case "find_meetings":
      return runFind(person, call.params, archive, limits);
    case "search_transcripts":
      return runSearch(person, call.params, archive, limits);
    case "open_meeting":
      return runOpen(person, call.params, archive, limits);
    case "collect_statements":
      return runCollect(person, call.params, archive, limits);
  }
}

/** Validate and run in one call (for checks without the model). */
export async function executeTool(
  person: string,
  name: string,
  input: unknown,
  options: RunOptions = {},
): Promise<ToolOutcome> {
  return runToolCall(person, prepareToolCall(name, input), options);
}
