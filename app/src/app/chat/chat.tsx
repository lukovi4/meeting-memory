"use client";

// /chat: a plain chat page for trying the model on the data as any employee.
// The conversation is stored on the server; the browser sends the conversation
// id, person and message and reads the event stream (one JSON line per event).
// A [L…] citation opens the line in the Sources panel; the button under an
// answer lists all cited lines. Turn rendering and helpers are shared with /c.

import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import type {
  ChatEvent,
  ChatPersonView,
  ChatRejectCode,
  FoundLine,
  MeetingRef,
  ToolSummary,
  TurnStats,
} from "@/lib/chat/types";

import { citationIds, Markdown } from "./markdown";
import { count, dayText, SourcePanel, sourcesCount, SplitPanes, type PanelView, type TurnSources } from "./source-panel";
import { ChevronDown, PanelRight } from "lucide-react";

import { Icon } from "@/app/icons";

type CallStep = {
  kind: "call";
  id: string;
  name: string;
  params: Record<string, unknown> | null;
  done: boolean;
  summary?: ToolSummary;
  meetings: MeetingRef[];
  lines: FoundLine[];
  error?: string;
};

/** Model text from a round that ended in a tool call. */
type NoteStep = { kind: "note"; text: string };

type Step = CallStep | NoteStep;

export type Turn = {
  key: number;
  question: string;
  status: "pending" | "done" | "refused" | "error";
  /** Text of the current round; after done, the answer (text of the last round). */
  answer: string;
  /** Notes and tool calls in order. */
  steps: Step[];
  stats?: TurnStats;
  refusal?: { category: string | null; explanation: string | null };
  error?: string;
  errorCode?: ChatRejectCode;
};

const SUGGESTIONS = [
  "What did Acme say about pricing since 2024?",
  "How did Acme react to the 8% price increase?",
  "What’s the status of the Acme integration?",
];

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function thousands(n: number): string {
  return n.toLocaleString("en-US");
}

/** A YYYY-MM-DD tool parameter → "12 Mar 2026"; anything else as is. */
function paramDate(value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? dayText(value) : value;
}

function calls(turn: Turn): CallStep[] {
  return turn.steps.filter((s): s is CallStep => s.kind === "call");
}

/** Orders lines by meeting date, meeting and position in the meeting. */
function byMeetingOrder(a: FoundLine, b: FoundLine): number {
  return (
    (a.meeting_date ?? "").localeCompare(b.meeting_date ?? "") ||
    a.meeting_id.localeCompare(b.meeting_id, undefined, { numeric: true }) ||
    a.n - b.n
  );
}

/** All lines the turn's tools returned, deduplicated, in meeting order. */
function turnLines(turn: Turn): FoundLine[] {
  const byId = new Map<string, FoundLine>();
  for (const c of calls(turn)) for (const l of c.lines) byId.set(l.id, l);
  return [...byId.values()].sort(byMeetingOrder);
}

/** Label of the button under an answer: "Sources: 27 lines from 4 meetings". */
function sourcesLabel(turn: Turn, sources: TurnSources): string {
  const text = sources.cited.length
    ? `Sources: ${sourcesCount(sources.cited)}`
    : sources.uncited.length
      ? `Sources: no citations in the answer · ${count(sources.uncited.length, "line", "lines")} found`
      : sources.missing.length
        ? "Sources: citations without lines"
        : "No lines found";
  const failed = calls(turn).some((c) => c.error) ? " · a call failed" : "";
  return `${text}${failed}`;
}

function shortList(items: unknown[], max: number): string {
  const strings = items.map(String);
  return strings.slice(0, max).join(", ") + (strings.length > max ? "…" : "");
}

/** Date filter from tool parameters: "from 1 Jan 2024 to 31 Dec 2024". */
function dateRange(p: Record<string, unknown>): string {
  const from = typeof p.date_from === "string" ? `from ${paramDate(p.date_from)}` : "";
  const to = typeof p.date_to === "string" ? `to ${paramDate(p.date_to)}` : "";
  return [from, to].filter(Boolean).join(" ");
}

/** Meeting filter from tool parameters: title words, participants, clients. */
function meetingFilter(p: Record<string, unknown>): string {
  const parts = [
    typeof p.query === "string" && p.query ? p.query : "",
    Array.isArray(p.participants) && p.participants.length ? `with ${shortList(p.participants, 4)}` : "",
    Array.isArray(p.clients) && p.clients.length ? `client ${shortList(p.clients, 4)}` : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

/** What a tool call does, in plain words. */
function callLabel(step: CallStep): string {
  const p = step.params ?? {};
  switch (step.name) {
    case "find_meetings": {
      const query = meetingFilter(p) || "all";
      const dates = dateRange(p);
      const page = typeof p.page === "number" && p.page > 1 ? ` · page ${p.page}` : "";
      return `Finding meetings: ${query}${dates ? `, ${dates}` : ""}${page}`;
    }
    case "search_transcripts": {
      const question = typeof p.question === "string" ? p.question : "";
      const words = Array.isArray(p.words) ? p.words : [];
      const ids = Array.isArray(p.meeting_ids) ? ` · in meetings ${shortList(p.meeting_ids, 5)}` : "";
      return `Searching transcripts: ${question || "—"}${words.length ? ` · words: ${shortList(words, 6)}` : ""}${ids}`;
    }
    case "open_meeting": {
      const from = typeof p.from_line === "number" && p.from_line > 1 ? ` from line ${p.from_line}` : "";
      return `Opening meeting: ${typeof p.meeting_id === "string" ? p.meeting_id : "?"}${from}`;
    }
    case "collect_statements": {
      const query = meetingFilter(p) || "all meetings";
      const dates = dateRange(p);
      const topics = Array.isArray(p.topics) && p.topics.length ? ` · topics: ${shortList(p.topics, 6)}` : "";
      const words = Array.isArray(p.words_used) ? p.words_used : Array.isArray(p.words) ? p.words : [];
      const wordsText = words.length ? ` · words: ${shortList(words, 6)}` : "";
      const page = typeof p.page === "number" && p.page > 1 ? ` · page ${p.page}` : "";
      return `Collecting statements: ${query}${dates ? `, ${dates}` : ""}${topics}${wordsText}${topics || wordsText ? "" : " · all statements"}${page}`;
    }
    default:
      return `Calling ${step.name}`;
  }
}

/** What a tool call found. */
function callResult(step: CallStep): string {
  if (!step.done) return "…";
  if (step.error) return ` — ${step.error}`;
  const s = step.summary;
  if (!s) return "";
  switch (step.name) {
    case "find_meetings": {
      const total = s.total ?? 0;
      if (total === 0) return " — nothing found";
      return ` — ${count(total, "meeting", "meetings")}${total > s.meetings ? `, ${s.meetings} shown` : ""}`;
    }
    case "search_transcripts": {
      if (s.lines === 0) return " — nothing found";
      const shown = s.search?.fragmentsShown ?? 0;
      const how = s.search?.mode === "words_only" ? " · words only" : s.search?.mode === "words_meaning" ? " · no reranking" : "";
      return ` — ${count(shown, "passage", "passages")} (${count(s.lines, "line", "lines")}) in ${count(s.meetings, "meeting", "meetings")}${how}`;
    }
    case "open_meeting": {
      const m = step.meetings[0];
      const first = step.lines[0]?.n;
      const last = step.lines[step.lines.length - 1]?.n;
      const range = first ? `lines ${first}–${last} of ${s.total ?? "?"}` : "no more lines";
      return m ? ` — “${m.title}”, ${m.date ? dayText(m.date) : "no date"}, ${range}` : "";
    }
    case "collect_statements": {
      const c = s.coverage;
      if (!c) return "";
      if (c.meetingsInSelection === 0) return " — no meetings found";
      const parts = [
        `${count(c.meetingsInSelection, "meeting", "meetings")} selected`,
        `${c.meetingsWithSummary} with a summary`,
        `matches in ${c.meetingsWithMatches}`,
        c.wholeSummaries
          ? `${count(c.statements, "statement", "statements")} matched, all ${c.statementsShown} shown`
          : `${count(c.statements, "statement", "statements")}${c.statementsShown < c.statements ? `, ${c.statementsShown} shown` : ""}`,
      ];
      if (c.pages > 1) parts.push(`page ${c.page} of ${c.pages}`);
      if (c.undatedLeftOut > 0) parts.push(`${c.undatedLeftOut} without a date left out`);
      return ` — ${parts.join(", ")}`;
    }
    default:
      return "";
  }
}

/**
 * The turn whose tools returned this line: the given turn unless it failed, or
 * the nearest earlier completed turn (only those are saved in the conversation).
 */
export function lineSourceIn(turns: Turn[], lineId: string, turnIndex: number): Turn | null {
  for (let i = turnIndex; i >= 0; i--) {
    const t = turns[i];
    const usable = i === turnIndex ? t.status !== "error" : t.status === "done";
    if (usable && calls(t).some((c) => c.lines.some((l) => l.id === lineId))) return t;
  }
  return null;
}

/** The line as a tool returned it (this turn or an earlier completed one). */
export function foundLineIn(turns: Turn[], lineId: string, turnIndex: number): FoundLine | null {
  const source = lineSourceIn(turns, lineId, turnIndex);
  if (!source) return null;
  for (const c of calls(source)) {
    const line = c.lines.find((l) => l.id === lineId);
    if (line) return line;
  }
  return null;
}

/** Sources of a turn: lines the answer cites, missing citations and other lines found. */
export function sourcesOfIn(turns: Turn[], turnIndex: number): TurnSources {
  const turn = turns[turnIndex];
  const ids = turn.answer && turn.status !== "refused" ? citationIds(turn.answer) : [];
  const cited: FoundLine[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const line = foundLineIn(turns, id, turnIndex);
    if (line) cited.push(line);
    else missing.push(id);
  }
  const citedIds = new Set(cited.map((l) => l.id));
  return {
    question: turn.question,
    cited: cited.sort(byMeetingOrder),
    missing,
    uncited: turnLines(turn).filter((l) => !citedIds.has(l.id)),
  };
}

export function applyEvent(turn: Turn, event: ChatEvent): Turn {
  switch (event.type) {
    case "start":
      return turn;
    case "note":
      // Text of a round that ended in a tool call is a note, not the answer.
      return { ...turn, answer: "", steps: [...turn.steps, { kind: "note", text: event.text.trim() }] };
    case "tool_started":
      return {
        ...turn,
        steps: [
          ...turn.steps,
          { kind: "call", id: event.id, name: event.name, params: event.params, done: false, meetings: [], lines: [] },
        ],
      };
    case "tool_done": {
      const done: CallStep = {
        kind: "call",
        id: event.id,
        name: event.name,
        params: event.params,
        done: true,
        summary: event.summary,
        meetings: event.meetings,
        lines: event.lines,
        error: event.error,
      };
      const index = turn.steps.findIndex((s) => s.kind === "call" && s.id === event.id);
      const steps = [...turn.steps];
      if (index >= 0) steps[index] = done;
      else steps.push(done);
      return { ...turn, steps };
    }
    case "text":
      return { ...turn, answer: turn.answer + event.text };
    case "done":
      return { ...turn, status: "done", stats: event };
    case "refusal":
      return {
        ...turn,
        status: "refused",
        stats: event,
        refusal: { category: event.category, explanation: event.explanation },
      };
    case "error":
      return { ...turn, status: "error", error: event.message };
  }
}

export function Chat() {
  const [people, setPeople] = useState<ChatPersonView[] | null>(null);
  const [peopleError, setPeopleError] = useState<string | null>(null);
  const [person, setPerson] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  /** What the Sources panel shows; null when closed. */
  const [panel, setPanel] = useState<PanelView | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);

  const conversationRef = useRef<string | null>(null);
  const sessionRef = useRef(0);
  const nextKeyRef = useRef(1);
  const abortRef = useRef<AbortController | null>(null);
  const stickRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const busy = turns.some((t) => t.status === "pending");

  useEffect(() => {
    let cancelled = false;
    fetch("/api/chat/people", { cache: "no-store" })
      .then(async (r) => {
        const data = (await r.json().catch(() => null)) as { people?: ChatPersonView[]; error?: string } | null;
        if (cancelled) return;
        if (!r.ok || !data?.people) {
          setPeopleError(data?.error ?? `Couldn’t load the people list: the server returned ${r.status}`);
          return;
        }
        setPeople(data.people);
        setPerson((current) => current || data.people?.[0]?.email || "");
      })
      .catch(() => {
        if (!cancelled) setPeopleError("Couldn’t load the people list: no connection to the server");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Follow the streaming answer unless the user has scrolled up.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [turns]);

  function resetConversation() {
    abortRef.current?.abort();
    abortRef.current = null;
    sessionRef.current++;
    conversationRef.current = null;
    setConversationId(null);
    setTurns([]);
    setPanel(null);
    stickRef.current = true;
  }

  async function send(text: string, retryKey?: number) {
    const question = text.trim();
    if (!question || busy || !person) return;
    const key = nextKeyRef.current++;
    const session = sessionRef.current;
    setTurns((ts) => [
      ...ts.filter((t) => t.key !== retryKey),
      { key, question, status: "pending", answer: "", steps: [] },
    ]);
    if (retryKey !== undefined) setPanel((p) => (p?.turnKey === retryKey ? null : p));
    if (retryKey === undefined) {
      setDraft("");
      if (inputRef.current) inputRef.current.style.height = "";
    }
    stickRef.current = true;

    const update = (fn: (t: Turn) => Turn) => {
      if (sessionRef.current !== session) return;
      setTurns((ts) => ts.map((t) => (t.key === key ? fn(t) : t)));
    };

    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: conversationRef.current,
          person,
          message: question,
        }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        const data = (await response.json().catch(() => null)) as {
          error?: string;
          code?: ChatRejectCode;
        } | null;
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
          if (event.type === "done" || event.type === "refusal" || event.type === "error") {
            finished = true;
          }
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
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!busy) void send(draft);
    }
  }

  const lastKey = turns.length ? turns[turns.length - 1].key : null;
  const panelIndex = panel ? turns.findIndex((t) => t.key === panel.turnKey) : -1;

  const panelContent =
    panel && panelIndex >= 0
      ? (narrow: boolean) => (
          <SourcePanel
            view={panel}
            sources={sourcesOfIn(turns, panelIndex)}
            conversationId={conversationId}
            person={person}
            fallback={panel.kind === "line" ? foundLineIn(turns, panel.lineId, panelIndex) : null}
            narrow={narrow}
            onOpenLine={(lineId) => setPanel({ kind: "line", turnKey: panel.turnKey, lineId })}
            onShowList={() => setPanel({ kind: "list", turnKey: panel.turnKey })}
            onClose={() => setPanel(null)}
          />
        )
      : null;

  return (
    <div
      className="flex h-dvh flex-col overflow-hidden bg-white text-neutral-900 [color-scheme:light]"
      style={{ fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif' }}
    >
      <header className="shrink-0 border-b border-neutral-100 bg-white">
        <div className="flex items-center justify-between gap-4 px-5 py-3">
          <div className="truncate text-[15px] font-medium">
            Meeting memory <span className="font-normal text-neutral-400">· test data</span>
          </div>
          <div className="flex items-center gap-2 text-sm">
            <label className="flex items-center gap-2 text-neutral-500">
              <span className="hidden sm:inline">Asking as</span>
              <select
                value={person}
                disabled={!people}
                onChange={(e) => {
                  setPerson(e.target.value);
                  resetConversation();
                }}
                className="max-w-[16rem] rounded-lg border border-neutral-200 bg-white px-2 py-1.5 text-neutral-900 outline-none focus:border-neutral-400"
              >
                {people ? (
                  people.map((p) => (
                    <option key={p.email} value={p.email}>
                      {p.name}
                      {p.groups.length ? ` · ${p.groups.join(", ")}` : ""}
                    </option>
                  ))
                ) : (
                  <option value="">{peopleError ? "Couldn’t load the list" : "Loading…"}</option>
                )}
              </select>
            </label>
            <button
              type="button"
              onClick={resetConversation}
              className="whitespace-nowrap rounded-lg border border-neutral-200 px-3 py-1.5 text-neutral-700 hover:bg-neutral-50"
            >
              New conversation
            </button>
          </div>
        </div>
      </header>

      <SplitPanes panel={panelContent}>
        {/* Left pane: scrollable messages with the input below. */}
        <div
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
          }}
          className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]"
        >
          <main className="mx-auto max-w-[720px] px-5 pb-10 pt-8">
            {turns.length === 0 ? (
              <div className="pt-[16vh] text-center">
                <h1 className="text-2xl font-normal text-neutral-800">
                  Ask about the meetings you can see
                </h1>
                <p className="mt-2 text-sm text-neutral-400">
                  {peopleError ?? "Answers come from the test meeting archive, with the access rights of the selected employee."}
                </p>
                <div className="mt-8 flex flex-col items-center gap-2">
                  {SUGGESTIONS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => void send(s)}
                      className="rounded-xl border border-neutral-200 px-4 py-2 text-sm text-neutral-700 hover:bg-neutral-50"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="space-y-10">
                {turns.map((turn, index) => (
                  <TurnView
                    key={turn.key}
                    turn={turn}
                    isLast={turn.key === lastKey}
                    sources={sourcesOfIn(turns, index)}
                    listOpen={panel?.kind === "list" && panel.turnKey === turn.key}
                    activeLine={panel?.kind === "line" && panel.turnKey === turn.key ? panel.lineId : null}
                    canCite={(id) => lineSourceIn(turns, id, index) !== null}
                    onCite={(lineId) => setPanel({ kind: "line", turnKey: turn.key, lineId })}
                    onShowSources={() =>
                      setPanel((p) => (p?.kind === "list" && p.turnKey === turn.key ? null : { kind: "list", turnKey: turn.key }))
                    }
                    onRetry={() => void send(turn.question, turn.key)}
                    onNewConversation={resetConversation}
                  />
                ))}
              </div>
            )}
          </main>
        </div>

        <div className="relative shrink-0 px-5 pb-5 pt-2">
          <div className="pointer-events-none absolute inset-x-0 -top-6 h-6 bg-gradient-to-t from-white to-transparent" />
          <div className="mx-auto max-w-[720px]">
            <div className="flex items-end gap-2 rounded-2xl border border-neutral-200 bg-white p-2 shadow-sm focus-within:border-neutral-300">
              <textarea
                ref={inputRef}
                value={draft}
                rows={1}
                placeholder="Ask about meetings…"
                onChange={(e) => {
                  setDraft(e.target.value);
                  e.target.style.height = "auto";
                  e.target.style.height = `${Math.min(e.target.scrollHeight, 200)}px`;
                }}
                onKeyDown={onKeyDown}
                className="max-h-[200px] min-w-0 flex-1 resize-none bg-transparent px-2 py-1.5 leading-6 outline-none placeholder:text-neutral-400"
              />
              <button
                type="button"
                onClick={() => void send(draft)}
                disabled={busy || !draft.trim()}
                className="rounded-xl bg-neutral-900 px-3.5 py-1.5 text-sm text-white disabled:bg-neutral-200 disabled:text-neutral-400"
              >
                Send
              </button>
            </div>
            <p className="mt-2 text-center text-xs text-neutral-400">
              Enter to send, Shift+Enter for a new line
            </p>
          </div>
        </div>
      </SplitPanes>
    </div>
  );
}

export function TurnView({
  turn,
  isLast,
  sources,
  listOpen,
  activeLine,
  canCite,
  onCite,
  onShowSources,
  onRetry,
  onNewConversation,
  showStats = true,
  collapseSteps = false,
}: {
  turn: Turn;
  isLast: boolean;
  sources: TurnSources;
  /** The panel shows this answer's cited lines. */
  listOpen: boolean;
  /** The line opened in the panel from this turn. */
  activeLine: string | null;
  /** Whether a tool in the conversation returned the line (otherwise the citation is red). */
  canCite: (id: string) => boolean;
  onCite: (lineId: string) => void;
  onShowSources: () => void;
  onRetry: () => void;
  onNewConversation: () => void;
  /** Show rounds, tokens and timing under the answer. */
  showStats?: boolean;
  /** Collapse the tool steps into one expandable line (used on /c). */
  collapseSteps?: boolean;
}) {
  const [stepsOpen, setStepsOpen] = useState(false);
  const pending = turn.status === "pending";
  const lastStep = turn.steps[turn.steps.length - 1];
  const hasCalls = turn.steps.some((s) => s.kind === "call");
  const hasSources = sources.cited.length + sources.uncited.length + sources.missing.length > 0;

  // A running call shows its own progress in the steps; this covers the gaps
  // between calls.
  let progress: string | null = null;
  if (pending && !turn.answer) {
    if (!lastStep) progress = "Thinking…";
    else if (lastStep.kind === "call" && lastStep.done) progress = "Reading the results and writing the answer…";
  }

  const renderCitation = (id: string, key: string) => {
    const found = canCite(id);
    const active = found && activeLine === id;
    return (
      <button
        key={key}
        type="button"
        onClick={() => found && onCite(id)}
        aria-pressed={found ? active : undefined}
        title={found ? "Open this line in Sources" : "No function in this conversation returned this line"}
        className={`mx-0.5 inline-block rounded-md px-1.5 align-[1px] text-xs font-medium leading-5 transition-colors ${
          active
            ? "bg-amber-100 text-amber-900 ring-1 ring-amber-300"
            : found
              ? "bg-neutral-100 text-neutral-600 hover:bg-neutral-200"
              : "cursor-default bg-red-50 text-red-700"
        }`}
      >
        {id}
      </button>
    );
  };

  return (
    <section>
      <div className="flex justify-end">
        <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl bg-neutral-100 px-4 py-2.5 leading-7">
          {turn.question}
        </div>
      </div>

      <div className="mt-6">
        {collapseSteps && turn.steps.length > 0 && (
          <button
            type="button"
            onClick={() => setStepsOpen((o) => !o)}
            aria-expanded={stepsOpen}
            className="-ml-2 mb-3 inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-left text-sm text-neutral-500 transition-colors hover:bg-neutral-50 hover:text-neutral-800"
          >
            <span className={pending && !turn.answer ? "animate-pulse" : ""}>
              {pending && !turn.answer
                ? "Searching the meetings…"
                : `Searched the meetings · ${count(turn.steps.filter((s) => s.kind === "call").length, "step", "steps")}`}
            </span>
            <Icon
              icon={ChevronDown}
              size={14}
              className={`shrink-0 text-neutral-400 transition-transform ${stepsOpen ? "rotate-180" : ""}`}
            />
          </button>
        )}

        {turn.steps.length > 0 && (!collapseSteps || stepsOpen) && (
          <div className="mb-4 space-y-1 border-l border-neutral-100 pl-4 text-sm leading-6 text-neutral-400">
            {turn.steps.map((step, i) =>
              step.kind === "note" ? (
                <div key={`note-${i}`} className="text-neutral-500">
                  <Markdown text={step.text} renderCitation={renderCitation} />
                </div>
              ) : (
                <div key={step.id} className={step.done ? "" : "animate-pulse"}>
                  {callLabel(step)}
                  {callResult(step)}
                </div>
              ),
            )}
          </div>
        )}

        {/* A refusal hides the partial text; an error dims it, since the turn
            is not saved in the conversation. */}
        {turn.answer && turn.status !== "refused" && (
          <div className={turn.status === "error" ? "mb-3 text-neutral-400" : ""}>
            <Markdown text={turn.answer} renderCitation={renderCitation} />
          </div>
        )}

        {progress && <p className="animate-pulse text-sm text-neutral-400">{progress}</p>}

        {turn.status === "refused" && (
          <div className="rounded-xl bg-neutral-50 px-4 py-3 text-sm leading-6 text-neutral-600">
            Claude declined to answer this message, so it isn’t saved in the conversation.
            The conversation goes on — you can ask in a different way.
            {turn.refusal?.category && (
              <span className="text-neutral-400"> (refusal category: {turn.refusal.category})</span>
            )}
          </div>
        )}

        {turn.status === "error" && (
          <div className="rounded-xl bg-red-50 px-4 py-3 text-sm leading-6 text-red-800">
            Couldn’t get an answer: {turn.error}
            {isLast && (
              <div className="mt-2">
                {turn.errorCode === "conversation_not_found" ||
                turn.errorCode === "conversation_outdated" ? (
                  <button
                    type="button"
                    onClick={onNewConversation}
                    className="rounded-lg border border-red-200 bg-white px-3 py-1 text-red-800 hover:bg-red-100"
                  >
                    New conversation
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={onRetry}
                    className="rounded-lg border border-red-200 bg-white px-3 py-1 text-red-800 hover:bg-red-100"
                  >
                    Retry
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {hasCalls && !(pending && !turn.answer) && (
          <div className="mt-4">
            {hasSources ? (
              <button
                type="button"
                onClick={onShowSources}
                aria-expanded={listOpen}
                aria-controls={listOpen ? "chat-source-panel" : undefined}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2 py-1 -ml-2 text-left text-sm transition-colors ${
                  listOpen ? "bg-neutral-100 text-neutral-900" : "text-neutral-500 hover:bg-neutral-50 hover:text-neutral-800"
                }`}
              >
                <Icon icon={PanelRight} size={14} className="shrink-0 text-neutral-400" />
                {sourcesLabel(turn, sources)}
              </button>
            ) : (
              <p className="text-sm text-neutral-400">{sourcesLabel(turn, sources)}</p>
            )}
          </div>
        )}

        {showStats && turn.stats && turn.status !== "error" && (
          <p className="mt-3 text-xs text-neutral-300">
            {count(turn.stats.rounds, "round", "rounds")} ·{" "}
            {thousands(turn.stats.inputTokens)} → {thousands(turn.stats.outputTokens)} tokens
            {turn.stats.firstTextMs !== null && ` · first text ${seconds(turn.stats.firstTextMs)}`} ·
            total {seconds(turn.stats.elapsedMs)}
          </p>
        )}
      </div>
    </section>
  );
}
