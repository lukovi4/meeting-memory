// Extracts statements from a recording with Claude.
//
// A recording is read in overlapping windows of whole turns. Each window is one
// request: the cached instructions with the topic list, plus the meeting details
// and the window's turns with their numbers (seq). The model returns rows (first
// and last turn, an English gist, topics). Turn numbers are validated: a row
// pointing outside the recording or the window is dropped and counted. Speaker
// and text are taken from mm.turns, not from the model.
//
// A row belongs to the window in whose half of the overlap it starts, so a
// statement seen by two windows is stored once while every statement still
// gets a few turns of context on both sides.
//
// Calls use messages.stream(...).finalMessage() and retry with backoff on 429,
// 529 and other transient errors. If the primary model refuses (Haiku 5.5's
// safety classifier occasionally misfires on garbled speech recognition), the
// window is read once by the fallback model; each row records which model
// produced it.

import Anthropic from "@anthropic-ai/sdk";

import { safe } from "../checks";
import {
  buildStatementsSystemPrompt,
  buildWindowMessage,
  STATEMENTS_SCHEMA,
  type PromptLine,
} from "./prompt";
import { OTHER_TOPIC, TOPIC_KEYS } from "./topics";

// ───────── Windows ─────────

/** Characters of turn text per window (about 3–4 thousand tokens). */
export const WINDOW_MAX_CHARS = 14_000;
/** Turns repeated at the start of the next window. */
export const WINDOW_OVERLAP_TURNS = 8;

export type Turn = { seq: number; speaker: string | null; text: string };

export type Window = {
  part: number;
  parts: number;
  turns: Turn[];
  /** A row belongs to this window if its first turn is in [ownFrom, ownTo]. */
  ownFrom: number;
  ownTo: number;
};

/** Splits a recording's turns (ascending seq) into overlapping windows of whole turns. */
export function makeWindows(turns: Turn[], maxChars = WINDOW_MAX_CHARS, overlap = WINDOW_OVERLAP_TURNS): Window[] {
  const ranges: [number, number][] = [];
  let start = 0;
  while (start < turns.length) {
    let end = start;
    let chars = 0;
    while (end < turns.length && (end === start || chars + turns[end].text.length <= maxChars)) {
      chars += turns[end].text.length;
      end++;
    }
    ranges.push([start, end]);
    if (end >= turns.length) break;
    // The next window starts `overlap` turns before this one ends, but always moves forward.
    start = Math.max(end - overlap, start + 1);
  }
  return ranges.map(([s, e], i) => {
    // Ownership switches in the middle of the overlap with the neighbouring window.
    const prev = i > 0 ? ranges[i - 1] : null;
    const next = i < ranges.length - 1 ? ranges[i + 1] : null;
    const ownFromIdx = prev ? s + Math.floor((prev[1] - s) / 2) : s;
    const ownToIdx = next ? next[0] + Math.floor((e - next[0]) / 2) - 1 : e - 1;
    return {
      part: i + 1,
      parts: ranges.length,
      turns: turns.slice(s, e),
      ownFrom: turns[ownFromIdx].seq,
      ownTo: turns[ownToIdx].seq,
    };
  });
}

// ───────── Prices and usage ─────────

/** USD per million tokens (Anthropic price list, November 2026). */
type Price = { input: number; output: number; cacheWrite: number; cacheRead: number };

export const PRICES: Record<string, Price> = {
  // Haiku 5.5, requests under 100k tokens; 5-minute cache write 1.25x, cache read 0.1x.
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  // Sonnet 5.5: cache read $0.10; 5-minute cache write 1.25x.
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
};

export type Usage = {
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
};

export function emptyUsage(): Usage {
  return { inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    thinkingTokens: a.thinkingTokens + b.thinkingTokens,
  };
}

export function costUsd(model: string, u: Usage): number {
  const p = PRICES[model];
  if (!p) throw new Error(`no price for model ${model}`);
  return (
    (u.inputTokens * p.input + u.cacheWriteTokens * p.cacheWrite + u.cacheReadTokens * p.cacheRead + u.outputTokens * p.output) /
    1_000_000
  );
}

/** Cost of the same tokens without caching: all cached input billed as regular input. */
export function costWithoutCacheUsd(model: string, u: Usage): number {
  return costUsd(model, {
    ...u,
    inputTokens: u.inputTokens + u.cacheWriteTokens + u.cacheReadTokens,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
  });
}

// ───────── Response rows ─────────

export type DropReason = "no_such_line" | "outside_window" | "reversed" | "not_integer" | "empty_gist";

export type RawRow = {
  first_line: unknown;
  last_line: unknown;
  gist: unknown;
  topics: unknown;
  other_note: unknown;
};

export type AcceptedRow = {
  /** Model that produced the row (the fallback if the primary refused). */
  model: string;
  first: number;
  last: number;
  gist: string;
  topics: string[];
  otherNote: string | null;
};

export type DroppedRow = { reason: DropReason; row: RawRow };

export type WindowResult = {
  /** Model whose answer was accepted (the fallback if the primary refused). */
  model: string;
  part: number;
  parts: number;
  first: number;
  last: number;
  ok: boolean;
  error?: string;
  stopReason: string | null;
  usage: Usage;
  /** Window cost in USD, including the primary model's refusal if any. */
  usd: number;
  /** Cost of the same tokens without caching. */
  usdWithoutCache: number;
  /** The primary model refused (stop_reason: refusal) and the fallback read the window. */
  refused?: { model: string; category: string | null; usage: Usage };
  ms: number;
  retries: number;
  /** Rows in the model's response. */
  returned: number;
  accepted: AcceptedRow[];
  /** Valid rows left to the neighbouring window (they start in its half of the overlap). */
  handedOver: number;
  dropped: DroppedRow[];
};

function toInt(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}

/** Validates a window's rows: turn numbers, order, gist, topics. */
export function checkRows(
  rows: RawRow[],
  window: Window,
  recordingSeqs: Set<number>,
  model: string,
): { accepted: AcceptedRow[]; dropped: DroppedRow[]; handedOver: number } {
  const inWindow = new Set(window.turns.map((t) => t.seq));
  const accepted: AcceptedRow[] = [];
  const dropped: DroppedRow[] = [];
  let handedOver = 0;
  const known = new Set(TOPIC_KEYS);
  for (const row of rows) {
    const first = toInt(row.first_line);
    const last = toInt(row.last_line);
    if (first === null || last === null) {
      dropped.push({ reason: "not_integer", row });
      continue;
    }
    if (!recordingSeqs.has(first) || !recordingSeqs.has(last)) {
      dropped.push({ reason: "no_such_line", row });
      continue;
    }
    if (!inWindow.has(first) || !inWindow.has(last)) {
      dropped.push({ reason: "outside_window", row });
      continue;
    }
    if (first > last) {
      dropped.push({ reason: "reversed", row });
      continue;
    }
    const gist = typeof row.gist === "string" ? row.gist.trim() : "";
    if (!gist) {
      dropped.push({ reason: "empty_gist", row });
      continue;
    }
    if (first < window.ownFrom || first > window.ownTo) {
      handedOver++;
      continue;
    }
    const topics = [...new Set(Array.isArray(row.topics) ? row.topics.filter((t): t is string => typeof t === "string" && known.has(t)) : [])];
    const note = typeof row.other_note === "string" && row.other_note.trim() ? row.other_note.trim() : null;
    accepted.push({ model, first, last, gist, topics, otherNote: topics.includes(OTHER_TOPIC) ? note : null });
  }
  return { accepted, dropped, handedOver };
}

/** Merges identical rows (same turns and gist), combining their topics. */
export function mergeRows(rows: AcceptedRow[]): AcceptedRow[] {
  const byKey = new Map<string, AcceptedRow>();
  for (const r of rows) {
    const key = `${r.first}:${r.last}:${r.gist.toLowerCase()}`;
    const had = byKey.get(key);
    if (had) {
      had.topics = [...new Set([...had.topics, ...r.topics])];
      had.otherNote = had.otherNote ?? r.otherNote;
    } else {
      byKey.set(key, { ...r, topics: [...r.topics] });
    }
  }
  return [...byKey.values()].sort((a, b) => a.first - b.first || a.last - b.last);
}

// ───────── Model calls ─────────

export type ExtractSettings = {
  model: string;
  /**
   * Model for windows the primary refused (stop_reason: refusal). Haiku 5.5 has
   * no server-side fallback and its safety classifier sometimes fires on noisy
   * speech recognition. null disables the fallback.
   */
  fallbackModel: string | null;
  effort: "low" | "medium" | "high";
  maxTokens: number;
};

export const DEFAULT_MAX_TOKENS = 32_000;
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 6;

function retryable(e: unknown): boolean {
  if (e instanceof Anthropic.APIConnectionError) return true;
  if (e instanceof Anthropic.APIError) {
    const s = e.status ?? 0;
    return s === 429 || s === 529 || s === 500 || s === 502 || s === 503 || s === 504;
  }
  return false;
}

function retryDelayMs(e: unknown, attempt: number): number {
  if (e instanceof Anthropic.APIError && e.headers) {
    const after = Number(e.headers.get("retry-after"));
    if (Number.isFinite(after) && after > 0) return Math.min(after * 1000, 60_000);
  }
  return Math.min(2000 * 2 ** attempt, 60_000);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type RecordingInput = {
  recordingId: number;
  title: string | null;
  date: string | null;
  language: string | null;
  turns: Turn[];
};

/**
 * Processes one window: a request to the primary model and, if it refuses, one
 * request to the fallback. Accepted rows are tagged with the model that produced them.
 */
export async function extractWindow(
  claude: Anthropic,
  settings: ExtractSettings,
  rec: RecordingInput,
  window: Window,
): Promise<WindowResult> {
  const primary = await requestWindow(claude, settings.model, settings, rec, window);
  if (primary.stopReason !== "refusal" || !settings.fallbackModel || settings.fallbackModel === settings.model) return primary;
  const second = await requestWindow(claude, settings.fallbackModel, settings, rec, window);
  return {
    ...second,
    usd: primary.usd + second.usd,
    usdWithoutCache: primary.usdWithoutCache + second.usdWithoutCache,
    refused: { model: settings.model, category: primary.refusalCategory ?? null, usage: primary.usage },
    ms: primary.ms + second.ms,
    retries: primary.retries + second.retries,
  };
}

async function requestWindow(
  claude: Anthropic,
  model: string,
  settings: ExtractSettings,
  rec: RecordingInput,
  window: Window,
): Promise<WindowResult & { refusalCategory?: string | null }> {
  const lines: PromptLine[] = window.turns.map((t) => ({ seq: t.seq, speaker: t.speaker, text: t.text }));
  const first = window.turns[0].seq;
  const last = window.turns[window.turns.length - 1].seq;
  const message = buildWindowMessage(
    {
      title: rec.title,
      date: rec.date,
      language: rec.language,
      first,
      last,
      total: rec.turns.length,
      part: window.part,
      parts: window.parts,
    },
    lines,
  );
  const result: WindowResult & { refusalCategory?: string | null } = {
    model,
    part: window.part,
    parts: window.parts,
    first,
    last,
    ok: false,
    stopReason: null,
    usage: emptyUsage(),
    usd: 0,
    usdWithoutCache: 0,
    ms: 0,
    retries: 0,
    returned: 0,
    accepted: [],
    handedOver: 0,
    dropped: [],
  };
  const started = performance.now();
  let response: Anthropic.Message | null = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      response = await claude.messages
        .stream(
          {
            model,
            max_tokens: settings.maxTokens,
            output_config: { effort: settings.effort, format: { type: "json_schema", schema: STATEMENTS_SCHEMA } },
            // Instructions and topics are identical in every call, so they carry the cache breakpoint.
            system: [{ type: "text", text: buildStatementsSystemPrompt(), cache_control: { type: "ephemeral" } }],
            messages: [{ role: "user", content: message }],
          },
          { timeout: REQUEST_TIMEOUT_MS },
        )
        .finalMessage();
      break;
    } catch (e) {
      if (retryable(e) && attempt < MAX_ATTEMPTS - 1) {
        result.retries++;
        await sleep(retryDelayMs(e, attempt));
        continue;
      }
      result.error =
        e instanceof Anthropic.APIError
          ? `Claude error${e.status ? ` (status ${e.status})` : ""}: ${safe(e.apiMessage ?? e.message)}`
          : `error: ${safe(e)}`;
      result.ms = Math.round(performance.now() - started);
      return result;
    }
  }
  result.ms = Math.round(performance.now() - started);
  if (!response) {
    result.error = "no response";
    return result;
  }
  const u = response.usage;
  result.usage = {
    inputTokens: u.input_tokens,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    outputTokens: u.output_tokens,
    thinkingTokens: u.output_tokens_details?.thinking_tokens ?? 0,
  };
  result.usd = costUsd(model, result.usage);
  result.usdWithoutCache = costWithoutCacheUsd(model, result.usage);
  result.stopReason = response.stop_reason;
  if (response.stop_reason === "refusal") {
    result.refusalCategory = response.stop_details?.category ?? null;
    result.error = `model ${model} refused (${result.refusalCategory ?? "no category"})`;
    return result;
  }
  if (response.stop_reason !== "end_turn") {
    result.error = `response cut off (stop reason: ${response.stop_reason})`;
    return result;
  }
  const text = response.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    result.error = "response is not valid JSON";
    return result;
  }
  const rows = (parsed as { statements?: unknown }).statements;
  if (!Array.isArray(rows)) {
    result.error = "response has no statements array";
    return result;
  }
  result.returned = rows.length;
  const checked = checkRows(rows as RawRow[], window, new Set(rec.turns.map((t) => t.seq)), model);
  result.accepted = checked.accepted;
  result.dropped = checked.dropped;
  result.handedOver = checked.handedOver;
  result.ok = true;
  return result;
}

export type RecordingResult = {
  recordingId: number;
  turns: number;
  windows: WindowResult[];
  ok: boolean;
  rows: AcceptedRow[];
  usage: Usage;
  usd: number;
};

/**
 * Runs tasks with at most `concurrency` in flight. The first task runs alone so
 * it writes the instructions to the cache and the rest read from it.
 */
export async function runPool<T, R>(
  items: T[],
  concurrency: number,
  work: (item: T, index: number) => Promise<R>,
  shouldStop: () => boolean = () => false,
): Promise<(R | null)[]> {
  const out: (R | null)[] = new Array(items.length).fill(null);
  if (items.length === 0) return out;
  out[0] = await work(items[0], 0);
  let next = 1;
  const worker = async () => {
    while (next < items.length && !shouldStop()) {
      const i = next++;
      out[i] = await work(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length - 1) }, worker));
  return out;
}

/** Combines a recording's window results. */
export function collectRecording(rec: RecordingInput, windows: WindowResult[]): RecordingResult {
  const ok = windows.length > 0 && windows.every((w) => w.ok);
  return {
    recordingId: rec.recordingId,
    turns: rec.turns.length,
    windows,
    ok,
    rows: ok ? mergeRows(windows.flatMap((w) => w.accepted)) : [],
    usage: windows.reduce((u, w) => addUsage(u, w.usage), emptyUsage()),
    usd: windows.reduce((s, w) => s + w.usd, 0),
  };
}
