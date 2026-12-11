// One chat turn: the person's question -> Claude (streamed) -> functions ->
// Claude... An explicit tool loop; every call and its result is recorded and
// streamed to the browser as events.
//
// Whose access applies is decided by the server: the person's email is pinned to
// the conversation when it is created, and the functions have no "who is asking"
// parameter. A request from another person in the same conversation is rejected
// before Claude is called.
//
// Text of a round that ends in a function call is a working note, not the
// answer; the answer is the text of the last round. Text is streamed as it
// arrives; when a round ends in a call the server sends a `note` event and the
// page moves that text from the answer into the work log.
//
// A turn enters the conversation history only whole and only after an answer.
// After a refusal or an error the turn is not saved, so the next request is
// sent without it.

import Anthropic from "@anthropic-ai/sdk";

import { safe } from "../checks";
import { createClaudeClient } from "../claude";
import { anthropicApiKey, CLAUDE_MODEL } from "../config";
import { extractCitations } from "./citations";
import { findChatCustomer, findChatPerson } from "./archive";
import { berlinToday, buildSystemPrompt, customerPageLine } from "./prompt";
import { journalRejected, journalTurn, type ChatSource } from "./journal";
import { CHAT_TOOLS, prepareToolCall, runToolCall } from "./tools";
import {
  CHAT_MAX_ROUNDS,
  DEFAULT_CHAT_SETTINGS,
  thinkingParam,
  type ChatSettings,
} from "./settings";
import {
  CHAT_VERSION,
  createConversation,
  getConversation,
  type Conversation,
} from "./store";
import type {
  ChatEvent,
  ChatRejectCode,
  FoundLine,
  MeetingRef,
  ToolSummary,
  TurnStats,
} from "./types";

// The SDK default (10 minutes), as recommended for streaming. In this SDK it
// limits only the wait for the response to start; the stream itself is not cut.
// If the browser goes away, the request is aborted through the signal.
const STREAM_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_QUESTION_LENGTH = 2000;

/** Rejection before Claude is called: invalid input, someone else's conversation, etc. */
export class ChatInputError extends Error {
  constructor(
    message: string,
    readonly code: ChatRejectCode,
    readonly status: number,
  ) {
    super(message);
  }
}

class DataFailure extends Error {}

/** One function call within a turn. */
export type ToolCallRecord = {
  /** tool_use id from the model. */
  id: string;
  /** Round in which the model made the call. */
  round: number;
  /** Function name (exact if recognised). */
  name: string;
  /** Name as the model sent it. */
  requestedName: string;
  /** Parameters as the model sent them. */
  input: unknown;
  /** Validated parameters; null if validation failed. */
  params: Record<string, unknown> | null;
  isError: boolean;
  error?: string;
  summary: ToolSummary;
  meetings: MeetingRef[];
  lines: FoundLine[];
  /** Result text sent to the model. */
  result: string;
};

export type TurnResult = TurnStats & {
  /** Input tokens written to and read from the prompt cache (0 if caching is off). */
  cacheWriteTokens: number;
  cacheReadTokens: number;
  /** The turn completed without a technical error: an answer or a model refusal. */
  ok: boolean;
  /** The model stopped with a refusal (stop_reason: refusal). */
  refused: boolean;
  refusal?: { category: string | null; explanation: string | null };
  /** The turn was saved to the conversation history. */
  saved: boolean;
  conversationId: string;
  person: string;
  question: string;
  model: string;
  /**
   * Text of the last round: the answer. On refusal or error, the partial text of
   * the last round (already sent to the browser).
   */
  answer: string;
  /** Working notes: text of rounds that ended in a function call. */
  notes: string[];
  calls: ToolCallRecord[];
  /** [L...] citations in the answer. */
  citations: string[];
  /** [L...] citations in the notes. */
  noteCitations: string[];
  /** Lines found in the conversation before this turn. */
  foundBefore: string[];
  stopReason: string | null;
  /** Stop reason of each round, in order. */
  stopReasons: (string | null)[];
  /** The model was still calling functions when CHAT_MAX_ROUNDS ran out. */
  roundLimitHit: boolean;
  /** Thinking blocks in the model's responses during the turn. */
  thinkingBlocks: number;
  /** Time to the first text of any round (note or answer); null if there was none. */
  firstAnyTextMs: number | null;
  settings: ChatSettings;
  source: ChatSource;
  error?: string;
};

export type PreparedTurn = {
  conversation: Conversation;
  message: string;
  key: string;
  settings: ChatSettings;
  source: ChatSource;
};

/** For server-side callers (check scenarios); the page does not pass them. */
export type TurnOptions = {
  /** Journal label; defaults to chat. */
  source?: ChatSource;
};

// Claude requests made by this process: checks use it to confirm that Claude
// was not called when the server rejected a request.
const counter = globalThis as typeof globalThis & {
  __chatClaudeRequests?: number;
  __chatConversationSettings?: WeakMap<Conversation, ChatSettings>;
};
export function claudeRequestsMade(): number {
  return counter.__chatClaudeRequests ?? 0;
}

// Settings pinned to a conversation. Kept on globalThis, like the conversation
// store, to survive module reloads in development; a WeakMap so entries go away
// with their conversation.
const pinnedSettings = (counter.__chatConversationSettings ??= new WeakMap());

/**
 * Validates the input and finds (or creates) the conversation. Anything
 * rejected here is rejected before Claude is called, and the rejection is
 * journaled. The person must be a current employee (by email or full name).
 */
export async function prepareTurn(
  input: {
    conversationId: unknown;
    person: unknown;
    message: unknown;
    /** Optional id of the client whose page the conversation was started from. */
    customer?: unknown;
  },
  options: TurnOptions = {},
): Promise<PreparedTurn> {
  const source = options.source ?? "chat";
  try {
    let person;
    try {
      person = await findChatPerson(input.person);
    } catch (e) {
      throw new ChatInputError(`the list of employees could not be read from the database: ${safe(e)}`, "people_unavailable", 503);
    }
    const customer = person ? await resolveCustomer(person.id, input) : null;
    return checkTurn(person, input, source, customer);
  } catch (e) {
    if (e instanceof ChatInputError) journalRejected(input, e.code, e.message, source);
    throw e;
  }
}

/**
 * The client a new conversation is started from (later turns keep the pinned
 * system prompt). Missing -> null. A non-integer id or a client the person
 * cannot see is rejected before Claude is called.
 */
async function resolveCustomer(
  personId: number,
  input: { conversationId: unknown; customer?: unknown },
): Promise<string | null> {
  const starting = input.conversationId === null || input.conversationId === undefined;
  if (!starting || input.customer === undefined || input.customer === null) return null;
  const id = input.customer;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new ChatInputError("the customer must be a positive whole number", "bad_request", 400);
  }
  let name;
  try {
    name = await findChatCustomer(personId, id);
  } catch (e) {
    throw new ChatInputError(`the customer could not be read from the database: ${safe(e)}`, "people_unavailable", 503);
  }
  if (!name) throw new ChatInputError("there is no such customer among the meetings this person can see", "bad_request", 400);
  return name;
}

function checkTurn(
  person: { email: string; name: string } | null,
  input: {
    conversationId: unknown;
    person: unknown;
    message: unknown;
  },
  source: ChatSource,
  customer: string | null,
): PreparedTurn {
  if (!person) {
    throw new ChatInputError(
      "there is no such current employee: you can ask on behalf of an employee from the list on the page",
      "unknown_person",
      400,
    );
  }
  const message = typeof input.message === "string" ? input.message.trim() : "";
  if (!message || message.length > MAX_QUESTION_LENGTH) {
    throw new ChatInputError(
      `a message is needed: a non-empty string of up to ${MAX_QUESTION_LENGTH} characters`,
      "bad_request",
      400,
    );
  }
  const key = anthropicApiKey();
  if (!key) throw new ChatInputError("no API key", "no_key", 500);

  let conversation: Conversation;
  let settings: ChatSettings;
  if (input.conversationId === null || input.conversationId === undefined) {
    settings = { ...DEFAULT_CHAT_SETTINGS };
    const system = buildSystemPrompt(person.name, berlinToday());
    conversation = createConversation(
      person,
      // A client page adds one line of context at the end of the system prompt.
      customer ? `${system}\n${customerPageLine(customer)}` : system,
    );
    pinnedSettings.set(conversation, settings);
  } else {
    if (typeof input.conversationId !== "string") {
      throw new ChatInputError("the conversation id must be a string", "bad_request", 400);
    }
    const found = getConversation(input.conversationId);
    if (!found) {
      throw new ChatInputError(
        "the server does not remember this conversation (it may have restarted). Start a new conversation",
        "conversation_not_found",
        404,
      );
    }
    if (found.person !== person.email) {
      throw new ChatInputError(
        "this conversation belongs to another person. Changing the person starts a new conversation",
        "person_mismatch",
        403,
      );
    }
    if (found.chatVersion !== CHAT_VERSION) {
      throw new ChatInputError(
        "this conversation was started on an earlier version of the chat; start a new one",
        "conversation_outdated",
        409,
      );
    }
    conversation = found;
    settings = pinnedSettings.get(found) ?? { ...DEFAULT_CHAT_SETTINGS };
  }
  if (conversation.busy) {
    throw new ChatInputError(
      "an answer is still in progress in this conversation",
      "busy",
      409,
    );
  }
  conversation.busy = true;
  conversation.lastUsed = Date.now();
  return { conversation, message, key, settings, source };
}

export async function runPreparedTurn(
  prepared: PreparedTurn,
  emit: (event: ChatEvent) => void,
  signal?: AbortSignal,
): Promise<TurnResult> {
  const { conversation, message, settings } = prepared;
  const thinking = thinkingParam(settings.thinking);

  const result: TurnResult = {
    ok: false,
    refused: false,
    saved: false,
    conversationId: conversation.id,
    person: conversation.person,
    question: message,
    model: CLAUDE_MODEL,
    answer: "",
    notes: [],
    calls: [],
    citations: [],
    noteCitations: [],
    foundBefore: [...conversation.found.keys()].sort(),
    rounds: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    elapsedMs: 0,
    firstTextMs: null,
    firstAnyTextMs: null,
    stopReason: null,
    stopReasons: [],
    roundLimitHit: false,
    thinkingBlocks: 0,
    settings,
    source: prepared.source,
  };

  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);

  emit({ type: "start", conversationId: conversation.id, person: conversation.person });

  const claude = createClaudeClient(prepared.key);
  const turnMessages: Anthropic.MessageParam[] = [
    { role: "user", content: message },
  ];
  const turnFound = new Map<string, FoundLine>();

  async function runTool(
    call: Anthropic.ToolUseBlock,
    round: number,
  ): Promise<Anthropic.ToolResultBlockParam> {
    const preparedCall = prepareToolCall(call.name, call.input);
    const startParams = preparedCall.ok ? { ...preparedCall.params } : null;
    emit({ type: "tool_started", id: call.id, name: preparedCall.name, params: startParams });
    let outcome;
    try {
      // The email comes from the server-side conversation, never from the model.
      outcome = await runToolCall(conversation.person, preparedCall);
    } catch (e) {
      throw new DataFailure(safe(e));
    }
    for (const line of outcome.lines) turnFound.set(line.id, line);
    result.calls.push({
      id: call.id,
      round,
      name: outcome.name,
      requestedName: call.name,
      input: call.input,
      params: outcome.params,
      isError: outcome.isError,
      ...(outcome.error ? { error: outcome.error } : {}),
      summary: outcome.summary,
      meetings: outcome.meetings,
      lines: outcome.lines,
      result: outcome.content,
    });
    emit({
      type: "tool_done",
      id: call.id,
      name: outcome.name,
      params: outcome.params,
      summary: outcome.summary,
      meetings: outcome.meetings,
      lines: outcome.lines,
      ...(outcome.error ? { error: outcome.error } : {}),
    });
    return {
      type: "tool_result",
      tool_use_id: call.id,
      content: outcome.content,
      ...(outcome.isError ? { is_error: true } : {}),
    };
  }

  try {
    let round = 0;
    let reissued = false;
    while (true) {
      round++;
      counter.__chatClaudeRequests = claudeRequestsMade() + 1;
      const stream = claude.messages.stream(
        {
          model: CLAUDE_MODEL,
          // Thinking counts towards max_tokens (settings.ts).
          max_tokens: settings.maxTokens,
          output_config: { effort: settings.effort },
          ...(thinking ? { thinking } : {}),
          system: conversation.system,
          tools: CHAT_TOOLS,
          messages: [...conversation.messages, ...turnMessages],
        },
        { signal, timeout: STREAM_TIMEOUT_MS },
      );

      let roundText = "";
      let roundFirstTextMs: number | null = null;
      let response: Anthropic.Message;
      try {
        for await (const event of stream) {
          if (
            event.type === "content_block_delta" &&
            event.delta.type === "text_delta" &&
            event.delta.text
          ) {
            if (roundFirstTextMs === null) roundFirstTextMs = elapsed();
            if (result.firstAnyTextMs === null) result.firstAnyTextMs = roundFirstTextMs;
            roundText += event.delta.text;
            result.answer = roundText;
            emit({ type: "text", text: event.delta.text });
          }
        }
        response = await stream.finalMessage();
      } catch (e) {
        // If the SDK could not parse a function's parameters (or the stream
        // broke), the round is retried once. API errors are not retried. If
        // this round's text already reached the browser, a retry would
        // duplicate it, so that is a turn error instead.
        if (
          !(e instanceof Anthropic.APIError) &&
          !reissued &&
          !roundText &&
          !signal?.aborted
        ) {
          reissued = true;
          round--;
          continue;
        }
        throw e;
      }

      result.rounds = round;
      result.inputTokens += response.usage.input_tokens;
      result.outputTokens += response.usage.output_tokens;
      result.cacheWriteTokens += response.usage.cache_creation_input_tokens ?? 0;
      result.cacheReadTokens += response.usage.cache_read_input_tokens ?? 0;
      result.stopReason = response.stop_reason;
      result.stopReasons.push(response.stop_reason);
      result.thinkingBlocks += response.content.filter((b) => b.type === "thinking").length;
      const calls = response.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
      );

      if (response.stop_reason === "refusal") {
        // A refusal is the model's decision, not a failure. Calls from this
        // response are not run, and the partial text is not an answer.
        result.refused = true;
        result.refusal = {
          category: response.stop_details?.category ?? null,
          explanation: response.stop_details?.explanation ?? null,
        };
        result.ok = true;
        break;
      }
      if (calls.length > 0 && response.stop_reason === "max_tokens") {
        // Truncated parameters may look valid: do not run them.
        result.error = "a function call was cut off: the model's reply hit the length limit";
        break;
      }
      if (response.stop_reason === "tool_use" && calls.length > 0) {
        // This round's text is a working note, not the answer.
        if (roundText.trim()) {
          result.notes.push(roundText.trim());
          emit({ type: "note", text: roundText });
        }
        result.answer = "";
        if (round >= CHAT_MAX_ROUNDS) {
          result.roundLimitHit = true;
          result.error = `the model gave no answer within ${CHAT_MAX_ROUNDS} rounds`;
          break;
        }
        // The model's turn is sent back whole, including thinking blocks.
        turnMessages.push({ role: "assistant", content: response.content });
        // All calls of the round run; their results go back in one message.
        const toolResults: Anthropic.ToolResultBlockParam[] = [];
        for (const call of calls) toolResults.push(await runTool(call, round));
        turnMessages.push({ role: "user", content: toolResults });
        continue;
      }
      if (response.stop_reason === "end_turn" && roundText.trim()) {
        turnMessages.push({ role: "assistant", content: response.content });
        result.answer = roundText;
        result.firstTextMs = roundFirstTextMs;
        result.ok = true;
        break;
      }
      result.error = `the answer is empty or cut off (stop reason: ${response.stop_reason})`;
      break;
    }

    if (result.ok && !result.refused) {
      conversation.messages.push(...turnMessages);
      for (const [id, line] of turnFound) conversation.found.set(id, line);
      result.saved = true;
    }
  } catch (e) {
    if (e instanceof Anthropic.APIUserAbortError || signal?.aborted) {
      result.error = "the request was interrupted: the browser closed the connection";
    } else if (e instanceof DataFailure) {
      result.error = `the data could not be read: ${e.message}`;
    } else if (e instanceof Anthropic.APIError) {
      result.error = `Claude error${e.status ? ` (status ${e.status})` : ""}: ${safe(e.apiMessage ?? e.message)}`;
    } else {
      result.error = `error: ${safe(e)}`;
    }
  } finally {
    conversation.busy = false;
    conversation.lastUsed = Date.now();
  }

  result.elapsedMs = elapsed();
  result.citations = extractCitations(result.answer);
  result.noteCitations = extractCitations(result.notes.join("\n"));
  const stats: TurnStats = {
    rounds: result.rounds,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    elapsedMs: result.elapsedMs,
    firstTextMs: result.firstTextMs,
  };
  if (result.refused) {
    emit({
      type: "refusal",
      category: result.refusal?.category ?? null,
      explanation: result.refusal?.explanation ?? null,
      ...stats,
    });
  } else if (result.ok) {
    emit({ type: "done", citations: result.citations, ...stats });
  } else {
    emit({ type: "error", message: result.error ?? "unknown error" });
  }
  journalTurn(result);
  return result;
}
