"use client";

// Conversation state for the sales pages, held in the shared layout so it
// survives navigation. A question from any page starts a new conversation and
// opens /c; New chat clears it. Requests and stream handling match /chat
// (POST /api/chat, applyEvent). A question from a customer page carries the
// customer id, which the server adds to the new conversation's context.

import { useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { ChatEvent, ChatRejectCode } from "@/lib/chat/types";

import { applyEvent, type Turn } from "../chat/chat";
import type { PanelView } from "../chat/source-panel";

export type ChatCustomer = { id: number; name: string };
export type ChatPersonInfo = { id: number; email: string; name: string; groups: string[] };

type ConversationState = {
  turns: Turn[];
  conversationId: string | null;
  /** The person's email once known (needed by the Sources panel). */
  person: string | null;
  /** The customer whose page the conversation was started from. */
  customer: ChatCustomer | null;
  panel: PanelView | null;
  setPanel: (fn: PanelView | null | ((p: PanelView | null) => PanelView | null)) => void;
  busy: boolean;
  /** Starts a new conversation with a question and opens the conversation page. */
  ask: (question: string, customer?: ChatCustomer | null) => void;
  /** Asks the next question in this conversation (or retries turn retryKey). */
  send: (question: string, retryKey?: number) => void;
  reset: () => void;
};

const ConversationContext = createContext<ConversationState | null>(null);

export function useConversation(): ConversationState {
  const value = useContext(ConversationContext);
  if (!value) throw new Error("useConversation is used outside ConversationProvider");
  return value;
}

export const CONVERSATION_PATH = "/c";

export function ConversationProvider({
  personPromise,
  children,
}: {
  personPromise: Promise<ChatPersonInfo>;
  children: ReactNode;
}) {
  const router = useRouter();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [customer, setCustomer] = useState<ChatCustomer | null>(null);
  const [panel, setPanel] = useState<PanelView | null>(null);
  const [person, setPerson] = useState<string | null>(null);

  const conversationRef = useRef<string | null>(null);
  const customerRef = useRef<ChatCustomer | null>(null);
  const sessionRef = useRef(0);
  const nextKeyRef = useRef(1);
  const abortRef = useRef<AbortController | null>(null);
  const turnsRef = useRef<Turn[]>([]);

  useEffect(() => {
    turnsRef.current = turns;
  }, [turns]);

  useEffect(() => {
    let cancelled = false;
    personPromise.then(
      (p) => {
        if (!cancelled) setPerson(p.email);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [personPromise]);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    sessionRef.current++;
    conversationRef.current = null;
    customerRef.current = null;
    turnsRef.current = [];
    setConversationId(null);
    setCustomer(null);
    setTurns([]);
    setPanel(null);
  }, []);

  const start = useCallback(
    async (text: string, retryKey?: number) => {
      const question = text.trim();
      if (!question) return;
      if (retryKey === undefined && turnsRef.current.some((t) => t.status === "pending")) return;
      const key = nextKeyRef.current++;
      const session = sessionRef.current;
      const fresh: Turn = { key, question, status: "pending", answer: "", steps: [] };
      turnsRef.current = [...turnsRef.current.filter((t) => t.key !== retryKey), fresh];
      setTurns(turnsRef.current);
      if (retryKey !== undefined) setPanel((p) => (p?.turnKey === retryKey ? null : p));

      const update = (fn: (t: Turn) => Turn) => {
        if (sessionRef.current !== session) return;
        setTurns((ts) => ts.map((t) => (t.key === key ? fn(t) : t)));
      };

      let email: string;
      try {
        email = (await personPromise).email;
      } catch {
        update((t) => ({ ...t, status: "error", error: "couldn’t read who is asking from the database" }));
        return;
      }
      if (sessionRef.current !== session) return;

      const controller = new AbortController();
      abortRef.current = controller;
      // The customer is sent only with the first question: the server reads it on creation.
      const starting = conversationRef.current === null;
      const pageCustomer = starting ? customerRef.current : null;
      try {
        const response = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            conversationId: conversationRef.current,
            person: email,
            message: question,
            ...(pageCustomer ? { customer: pageCustomer.id } : {}),
          }),
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          const data = (await response.json().catch(() => null)) as { error?: string; code?: ChatRejectCode } | null;
          update((t) => ({
            ...t,
            status: "error",
            error: data?.error ?? `the server returned ${response.status}`,
            errorCode: data?.code,
          }));
          return;
        }
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        let finished = false;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            if (!line.trim()) continue;
            const event = JSON.parse(line) as ChatEvent;
            if (event.type === "start" && sessionRef.current === session) {
              conversationRef.current = event.conversationId;
              setConversationId(event.conversationId);
            }
            if (event.type === "done" || event.type === "refusal" || event.type === "error") finished = true;
            update((t) => applyEvent(t, event));
          }
        }
        if (!finished) {
          update((t) => ({ ...t, status: "error", error: "the connection dropped before the answer was finished" }));
        }
      } catch {
        if (controller.signal.aborted) return;
        update((t) => ({ ...t, status: "error", error: "no connection to the server" }));
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [personPromise],
  );

  const ask = useCallback(
    (question: string, pageCustomer: ChatCustomer | null = null) => {
      if (!question.trim()) return;
      reset();
      customerRef.current = pageCustomer;
      setCustomer(pageCustomer);
      router.push(CONVERSATION_PATH);
      void start(question);
    },
    [reset, router, start],
  );

  const send = useCallback((question: string, retryKey?: number) => void start(question, retryKey), [start]);

  const value = useMemo<ConversationState>(
    () => ({
      turns,
      conversationId,
      person,
      customer,
      panel,
      setPanel,
      busy: turns.some((t) => t.status === "pending"),
      ask,
      send,
      reset,
    }),
    [turns, conversationId, person, customer, panel, ask, send, reset],
  );

  return <ConversationContext.Provider value={value}>{children}</ConversationContext.Provider>;
}
