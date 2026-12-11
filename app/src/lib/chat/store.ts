// Conversations live in the server process memory and are lost on restart
// (an accepted simplification).

import Anthropic from "@anthropic-ai/sdk";

import type { FoundLine } from "./types";

/**
 * Chat version a conversation was started on. A conversation from another
 * version cannot be continued: functions are declared with the first request
 * and never change within a conversation, and ids in earlier results may no
 * longer match. Bump it whenever function declarations, ids or the system
 * prompt change.
 */
export const CHAT_VERSION = 7;

export type Conversation = {
  id: string;
  /** The person's email. Pinned at creation and never changed. */
  person: string;
  personName: string;
  /** System prompt for the whole conversation (with the date at creation). */
  system: string;
  /** History for Claude: questions, model turns with function calls, results. */
  messages: Anthropic.MessageParam[];
  /** Lines returned by functions in this conversation (saved turns only). */
  found: Map<string, FoundLine>;
  /** A turn is in progress: a second concurrent turn is rejected. */
  busy: boolean;
  lastUsed: number;
  /** Chat version at creation; missing is treated as outdated. */
  chatVersion?: number;
};

const MAX_CONVERSATIONS = 200;

// Modules reload on edits in development; the store on globalThis survives a
// module reload, but not a process restart.
const holder = globalThis as typeof globalThis & {
  __chatConversations?: Map<string, Conversation>;
};
const conversations = (holder.__chatConversations ??= new Map());

export function createConversation(
  person: { email: string; name: string },
  system: string,
): Conversation {
  if (conversations.size >= MAX_CONVERSATIONS) {
    const oldest = [...conversations.values()]
      .filter((c) => !c.busy)
      .sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (oldest) conversations.delete(oldest.id);
  }
  const conversation: Conversation = {
    id: crypto.randomUUID(),
    person: person.email,
    personName: person.name,
    system,
    messages: [],
    found: new Map(),
    busy: false,
    lastUsed: Date.now(),
    chatVersion: CHAT_VERSION,
  };
  conversations.set(conversation.id, conversation);
  return conversation;
}

export function getConversation(id: string): Conversation | null {
  return conversations.get(id) ?? null;
}
