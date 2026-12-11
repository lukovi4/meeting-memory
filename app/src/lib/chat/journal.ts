// Chat journal: every finished turn (answer, model refusal, error, or server
// rejection before Claude) is one JSON line in logs/chat-YYYY-MM-DD.jsonl
// (Berlin date, under the server's working directory).
//
// Writing never breaks a turn: it runs in the background and failures are only
// logged. Only turn fields are written, and the whole line also goes through
// safe(), so API keys and environment values never reach the journal.
// `source` separates people's conversations from check runs: chat (the chat
// page), scenario (check scenarios in tests/chat-check-tools.ts).

import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

import { safe } from "../checks";
import type { ChatSettings } from "./settings";
import type { ChatRejectCode, FoundLine, MeetingRef, ToolSummary } from "./types";

export type ChatSource = "chat" | "scenario";

/** What the journal takes from a turn result (a subset of TurnResult in turn.ts). */
export type JournalTurn = {
  source: ChatSource;
  settings: ChatSettings;
  conversationId: string;
  person: string;
  question: string;
  model: string;
  ok: boolean;
  refused: boolean;
  refusal?: { category: string | null; explanation: string | null };
  saved: boolean;
  notes: string[];
  answer: string;
  calls: {
    round: number;
    name: string;
    params: Record<string, unknown> | null;
    isError: boolean;
    error?: string;
    summary: ToolSummary;
    meetings: MeetingRef[];
    lines: FoundLine[];
  }[];
  citations: string[];
  rounds: number;
  inputTokens: number;
  outputTokens: number;
  firstTextMs: number | null;
  elapsedMs: number;
  stopReason: string | null;
  stopReasons: (string | null)[];
  error?: string;
};

const MAX_RAW_LENGTH = 2000;

function logDir(): string {
  return path.join(process.cwd(), "logs");
}

function berlinDate(now: Date): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function clip(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.length > MAX_RAW_LENGTH
    ? `${value.slice(0, MAX_RAW_LENGTH)}… [cut, ${value.length} in all]`
    : value;
}

function write(entry: Record<string, unknown>): void {
  const now = new Date();
  const line = safe(JSON.stringify({ at: now.toISOString(), ...entry })) + "\n";
  const file = path.join(logDir(), `chat-${berlinDate(now)}.jsonl`);
  void mkdir(logDir(), { recursive: true })
    .then(() => appendFile(file, line, "utf8"))
    .catch((e: unknown) => {
      console.error(`[chat journal] writing failed: ${safe(e)}`);
    });
}

/** A turn that reached Claude: answer, model refusal or error. */
export function journalTurn(t: JournalTurn): void {
  try {
    write({
      outcome: t.refused ? "refusal" : t.ok ? "answer" : "error",
      source: t.source,
      conversationId: t.conversationId,
      person: t.person,
      question: t.question,
      calls: t.calls.map((c) => ({
        round: c.round,
        name: c.name,
        params: c.params,
        summary: c.summary,
        meetingIds: c.meetings.map((m) => m.meeting_id),
        lineIds: c.lines.map((l) => l.id),
        ...(c.isError ? { error: c.error ?? "error" } : {}),
      })),
      notes: t.notes,
      answer: t.answer,
      citations: t.citations,
      rounds: t.rounds,
      inputTokens: t.inputTokens,
      outputTokens: t.outputTokens,
      firstTextMs: t.firstTextMs,
      elapsedMs: t.elapsedMs,
      ...(t.refused ? { refusal: t.refusal ?? null } : {}),
      ...(t.error ? { error: t.error } : {}),
      saved: t.saved,
      stopReason: t.stopReason,
      stopReasons: t.stopReasons,
      model: t.model,
      settings: t.settings,
    });
  } catch (e) {
    console.error(`[chat journal] writing failed: ${safe(e)}`);
  }
}

/** A server rejection before Claude was called (someone else's conversation, invalid input...). */
export function journalRejected(
  input: { conversationId: unknown; person: unknown; message: unknown },
  code: ChatRejectCode,
  message: string,
  source: ChatSource = "chat",
): void {
  try {
    write({
      outcome: "rejected",
      source,
      conversationId: clip(input.conversationId),
      person: clip(input.person),
      question: clip(input.message),
      rejectCode: code,
      error: message,
    });
  } catch (e) {
    console.error(`[chat journal] writing failed: ${safe(e)}`);
  }
}
