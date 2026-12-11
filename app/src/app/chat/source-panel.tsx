"use client";

// Two-pane chat layout: the conversation on the left and the Sources panel on
// the right, with a draggable separator. The panes never overlap and scroll
// independently; the panel width is a share of the window, kept in
// localStorage.
//
// The Sources panel shows either the list of lines an answer cites or one
// line with its neighbours and meeting details, loaded from GET /api/chat/line.

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";

// Type-only imports: no server code reaches the browser.
import type { LineContext, LineContextLine, LineContextMeeting } from "@/lib/chat/line-context";
import type { FoundLine } from "@/lib/chat/types";
import { X } from "lucide-react";

import { Icon } from "@/app/icons";

// ---------------------------------------------------------------------------
// Two-pane layout

/** Minimum widths of the conversation and the panel, px. */
const MIN_CHAT = 380;
const MIN_PANEL = 320;
/** Separator (drag handle) width, px. */
const SEPARATOR = 9;
/** Default panel width as a share of the row. */
const DEFAULT_RATIO = 0.4;
/** Arrow key step, px (three times larger with Shift). */
const KEY_STEP = 32;
const WIDTH_KEY = "meeting-memory:chat:source-panel-ratio";
/** Too narrow for both panes: the panel replaces the conversation. */
const NARROW_QUERY = `(max-width: ${MIN_CHAT + MIN_PANEL + SEPARATOR - 0.02}px)`;
const PANEL_ID = "chat-source-panel";

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// Read via useSyncExternalStore so the server render (default width) and the
// first client render agree.
const ratioListeners = new Set<() => void>();

function subscribeRatio(onChange: () => void): () => void {
  ratioListeners.add(onChange);
  window.addEventListener("storage", onChange);
  return () => {
    ratioListeners.delete(onChange);
    window.removeEventListener("storage", onChange);
  };
}

function readRatio(): number {
  try {
    const v = Number(window.localStorage.getItem(WIDTH_KEY));
    return v > 0 && v < 1 ? v : DEFAULT_RATIO;
  } catch {
    return DEFAULT_RATIO;
  }
}

/** Stores the width share; null resets to the default. */
function writeRatio(ratio: number | null): void {
  try {
    if (ratio === null) window.localStorage.removeItem(WIDTH_KEY);
    else window.localStorage.setItem(WIDTH_KEY, ratio.toFixed(4));
  } catch {
    // localStorage unavailable: the width lasts until reload
  }
  for (const l of ratioListeners) l();
}

function subscribeNarrow(onChange: () => void): () => void {
  const mq = window.matchMedia(NARROW_QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

const readNarrow = () => window.matchMedia(NARROW_QUERY).matches;

/**
 * The conversation (children) next to the Sources panel. panel renders the
 * panel content (narrow: the panel replaces the conversation); null closes it.
 */
export function SplitPanes({
  children,
  panel,
}: {
  children: ReactNode;
  panel: ((narrow: boolean) => ReactNode) | null;
}) {
  const stored = useSyncExternalStore(subscribeRatio, readRatio, () => DEFAULT_RATIO);
  const narrow = useSyncExternalStore(subscribeNarrow, readNarrow, () => false);
  /** Width share while dragging; null when not dragging. */
  const [drag, setDrag] = useState<number | null>(null);
  const [rowWidth, setRowWidth] = useState(0);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  /** Grab offset from the panel edge, so the separator does not jump to the pointer. */
  const grabRef = useRef(0);

  const open = panel !== null;
  const split = open && !narrow;
  const ratio = drag ?? stored;

  useEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const observer = new ResizeObserver((entries) => setRowWidth(entries[0]?.contentRect.width ?? 0));
    observer.observe(row);
    return () => observer.disconnect();
  }, []);

  function measure(): { width: number; right: number; current: number; max: number } | null {
    const row = rowRef.current;
    const aside = panelRef.current;
    if (!row || !aside) return null;
    const rect = row.getBoundingClientRect();
    return {
      width: rect.width,
      right: rect.right,
      current: aside.getBoundingClientRect().width,
      max: rect.width - MIN_CHAT - SEPARATOR,
    };
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    const m = measure();
    if (!m || m.max < MIN_PANEL) return;
    e.preventDefault(); // no text selection
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus();
    grabRef.current = m.right - e.clientX - m.current;
    setDrag(m.current / m.width);
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    if (drag === null) return;
    const m = measure();
    if (!m || m.max < MIN_PANEL) return;
    setDrag(clamp(m.right - e.clientX - grabRef.current, MIN_PANEL, m.max) / m.width);
  }

  function finishDrag() {
    if (drag === null) return;
    writeRatio(drag);
    setDrag(null);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const m = measure();
    if (!m || m.max < MIN_PANEL) return;
    const step = e.shiftKey ? KEY_STEP * 3 : KEY_STEP;
    let px: number;
    switch (e.key) {
      case "ArrowLeft": // separator left = wider panel
        px = m.current + step;
        break;
      case "ArrowRight":
        px = m.current - step;
        break;
      case "Home":
        px = MIN_PANEL;
        break;
      case "End":
        px = m.max;
        break;
      case "Enter": // same as double-click: reset to default
        e.preventDefault();
        writeRatio(null);
        return;
      default:
        return;
    }
    e.preventDefault();
    writeRatio(clamp(px, MIN_PANEL, m.max) / m.width);
  }

  // Separator value for screen readers: panel width in percent and its bounds.
  const maxPanel = Math.max(MIN_PANEL, rowWidth - MIN_CHAT - SEPARATOR);
  const percent = (px: number) => (rowWidth > 0 ? Math.round((px / rowWidth) * 100) : 0);
  const panelPx = rowWidth > 0 ? clamp(ratio * rowWidth, MIN_PANEL, maxPanel) : 0;
  const valueNow = rowWidth > 0 ? percent(panelPx) : Math.round(ratio * 100);

  return (
    <div ref={rowRef} className="flex min-h-0 flex-1 overflow-hidden">
      <div className={`${open && narrow ? "hidden" : "flex"} min-w-0 flex-1 flex-col`}>{children}</div>
      {split && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-controls={PANEL_ID}
          aria-label="Resize the Sources panel"
          aria-valuenow={valueNow}
          aria-valuemin={rowWidth > 0 ? percent(MIN_PANEL) : 0}
          aria-valuemax={rowWidth > 0 ? percent(maxPanel) : 100}
          aria-valuetext={`Sources panel: ${valueNow}% of the width`}
          tabIndex={0}
          title="Drag to resize. Double-click to reset."
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onLostPointerCapture={finishDrag}
          onDoubleClick={() => writeRatio(null)}
          onKeyDown={onKeyDown}
          className="group relative shrink-0 cursor-col-resize touch-none select-none outline-none"
          style={{ width: SEPARATOR }}
        >
          <div
            className={`absolute inset-y-0 left-1/2 -translate-x-1/2 transition-[width,background-color] duration-150 ${
              drag !== null
                ? "w-[3px] bg-neutral-400"
                : "w-px bg-neutral-200 group-hover:w-[3px] group-hover:bg-neutral-300 group-focus-visible:w-[3px] group-focus-visible:bg-blue-500"
            }`}
          />
          <div
            className={`absolute left-1/2 top-1/2 h-9 w-[5px] -translate-x-1/2 -translate-y-1/2 rounded-full transition-opacity duration-150 ${
              drag !== null ? "bg-neutral-500 opacity-100" : "bg-neutral-400 opacity-0 group-hover:opacity-100"
            }`}
          />
        </div>
      )}
      {open && (
        <aside
          ref={panelRef}
          id={PANEL_ID}
          aria-label="Sources"
          className={`flex min-h-0 flex-col bg-neutral-50 ${narrow ? "min-w-0 flex-1" : "shrink-0"}`}
          style={
            narrow
              ? undefined
              : { width: `${ratio * 100}%`, minWidth: MIN_PANEL, maxWidth: `calc(100% - ${MIN_CHAT + SEPARATOR}px)` }
          }
        >
          {panel(narrow)}
        </aside>
      )}
      {/* While dragging: col-resize cursor everywhere and no text selection. */}
      {drag !== null && <div aria-hidden="true" className="fixed inset-0 z-50 cursor-col-resize select-none" />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sources panel

export type PanelView =
  /** Lines cited by the answer of turn turnKey. */
  | { kind: "list"; turnKey: number }
  /** Line lineId with its neighbours, opened from turn turnKey. */
  | { kind: "line"; turnKey: number; lineId: string };

export type TurnSources = {
  question: string;
  /** Lines the answer cites that a tool returned, in meeting order. */
  cited: FoundLine[];
  /** Cited ids that no tool in the conversation returned. */
  missing: string[];
  /** Lines found by this turn's tools but not cited. */
  uncited: FoundLine[];
};

const AROUND = 3;
const MORE_STEP = 10;

/** "1 line", "4 lines". */
export function count(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** "27 lines from 4 meetings". */
export function sourcesCount(lines: FoundLine[]): string {
  const meetings = new Set(lines.map((l) => l.meeting_id)).size;
  return `${count(lines.length, "line", "lines")} from ${count(meetings, "meeting", "meetings")}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-03-12" → "12 Mar 2026". */
export function dayText(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}` : date;
}

/** Meeting start, in Berlin time as the server returns it: "12 Mar 2026, 15:00 (Berlin)". */
function startText(m: LineContextMeeting): string {
  if (m.started_at) {
    const time = m.started_at.slice(11, 16);
    return `${dayText(m.started_at)}${time ? `, ${time} (Berlin)` : ""}`;
  }
  return m.date ? dayText(m.date) : "No date";
}

/**
 * Seconds from the start of the recording → "00:04:12". Hours are always shown,
 * as in Zoom and Teams transcripts: "12:46" would read as a time of day.
 */
function clock(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

/** Speaker side: "employee", "Acme (client)", "candidate"; empty if unknown. */
function whoText(who: string | undefined): string {
  if (!who || who === "unknown") return "";
  return who
    .split(" and ")
    .map((part) => (part.startsWith("client: ") ? `${part.slice("client: ".length)} (client)` : part))
    .join(", ");
}

/** Participant group heading: "Employees", "Acme (client)", "Unidentified". */
function groupText(who: string): string {
  if (who === "employee") return "Employees";
  if (who === "former employee") return "Former employees";
  if (who === "candidate") return "Candidates";
  if (who === "unknown") return "Unidentified";
  return whoText(who);
}

type MeetingGroup = { meeting_id: string; title: string; date: string | null; lines: FoundLine[] };

function groupByMeeting(lines: FoundLine[]): MeetingGroup[] {
  const groups: MeetingGroup[] = [];
  for (const l of lines) {
    let g = groups.find((x) => x.meeting_id === l.meeting_id);
    if (!g) {
      g = { meeting_id: l.meeting_id, title: l.meeting_title, date: l.meeting_date, lines: [] };
      groups.push(g);
    }
    g.lines.push(l);
  }
  return groups;
}

export function SourcePanel({
  view,
  sources,
  conversationId,
  person,
  fallback,
  narrow,
  onOpenLine,
  onShowList,
  onClose,
  bare = false,
}: {
  view: PanelView;
  sources: TurnSources;
  conversationId: string | null;
  person: string;
  /** The line as a tool returned it, shown while loading or on error. */
  fallback: FoundLine | null;
  narrow: boolean;
  onOpenLine: (lineId: string) => void;
  onShowList: () => void;
  onClose: () => void;
  /** No own header or "All sources" link: the page bar controls the panel (/c). */
  bare?: boolean;
}) {
  return (
    <>
      {!bare && (
        <div className="flex shrink-0 items-center gap-3 border-b border-neutral-200 bg-white px-4 py-2.5">
          {narrow && (
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-neutral-200 px-2.5 py-1 text-sm text-neutral-700 hover:bg-neutral-50"
            >
              ← Back to chat
            </button>
          )}
          <h2 className="flex-1 truncate text-[15px] font-medium text-neutral-800">Sources</h2>
          {!narrow && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Sources"
              title="Close"
              className="rounded-lg p-1.5 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700"
            >
              <Icon icon={X} size={16} />
            </button>
          )}
        </div>
      )}
      {view.kind === "list" ? (
        <SourcesList key={view.turnKey} sources={sources} onOpenLine={onOpenLine} />
      ) : (
        <LineContextView
          key={`${conversationId ?? ""}|${view.lineId}`}
          conversationId={conversationId}
          person={person}
          lineId={view.lineId}
          fallback={fallback}
          onShowList={onShowList}
          showBack={!bare}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Cited lines list

function SourcesList({ sources, onOpenLine }: { sources: TurnSources; onOpenLine: (lineId: string) => void }) {
  const cited = groupByMeeting(sources.cited);
  const uncited = groupByMeeting(sources.uncited);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
      <div className="px-4 py-4">
        <p className="text-xs text-neutral-400">Question</p>
        <p className="mt-0.5 line-clamp-3 text-sm leading-6 text-neutral-700">{sources.question}</p>
        <p className="mt-3 text-sm font-medium text-neutral-800">
          {sources.cited.length ? `The answer cites ${sourcesCount(sources.cited)}` : "The answer cites no lines"}
        </p>

        {cited.map((g) => (
          <MeetingLines key={g.meeting_id} group={g} onOpenLine={onOpenLine} />
        ))}

        {sources.missing.length > 0 && (
          <p className="mt-5 rounded-lg bg-red-50 px-3 py-2 text-sm leading-6 text-red-800">
            Citations without a line: {sources.missing.join(", ")}. No function in this conversation returned them.
          </p>
        )}

        {sources.uncited.length > 0 && (
          <details className="group mt-6" open={sources.cited.length === 0}>
            <summary className="cursor-pointer list-none text-sm text-neutral-500 hover:text-neutral-800">
              <span className="mr-1 inline-block transition-transform group-open:rotate-90">›</span>
              Also found, but not cited: {sourcesCount(sources.uncited)}
            </summary>
            {uncited.map((g) => (
              <MeetingLines key={g.meeting_id} group={g} onOpenLine={onOpenLine} />
            ))}
          </details>
        )}
      </div>
    </div>
  );
}

function MeetingLines({
  group,
  onOpenLine,
}: {
  group: MeetingGroup;
  onOpenLine: (lineId: string) => void;
}) {
  return (
    <section className="mt-5">
      <h3 className="text-sm font-medium leading-6 text-neutral-800">{group.title}</h3>
      <p className="text-xs text-neutral-400">
        {group.date ? dayText(group.date) : "No date"} · {group.meeting_id}
      </p>
      <ul className="mt-1.5 space-y-1">
        {group.lines.map((line) => {
          const who = whoText(line.who);
          return (
            <li key={line.id}>
              <button
                type="button"
                onClick={() => onOpenLine(line.id)}
                className="w-full rounded-lg px-3 py-2 text-left transition-colors hover:bg-white hover:shadow-sm"
              >
                <span className="flex flex-wrap items-baseline gap-x-2 text-xs text-neutral-400">
                  <span className="rounded bg-neutral-200/70 px-1.5 font-medium text-neutral-600">{line.id}</span>
                  <span className="font-medium text-neutral-600">{line.speaker || "Unnamed"}</span>
                  {who && <span>{who}</span>}
                  <span className="ml-auto tabular-nums">line {line.n}</span>
                </span>
                <span className="mt-0.5 line-clamp-3 block text-sm leading-6 text-neutral-800">{line.text}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Line in context

type Loaded = { ok: true; data: LineContext } | { ok: false; gone: boolean; message: string };

type LoadState = { status: "loading" } | { status: "ok"; data: LineContext } | { status: "failed"; gone: boolean; message: string };

/** Fetches a line's neighbours. gone: the server answered 404 (no such line). */
async function fetchContext(
  q: { conversationId: string; person: string; lineId: string; before: number; after: number },
  signal: AbortSignal,
): Promise<Loaded> {
  const params = new URLSearchParams({
    conversation: q.conversationId,
    line: q.lineId,
    before: String(q.before),
    after: String(q.after),
    person: q.person,
  });
  try {
    const response = await fetch(`/api/chat/line?${params}`, { cache: "no-store", signal });
    if (response.status === 404) return { ok: false, gone: true, message: "" };
    const data = (await response.json().catch(() => null)) as (LineContext & { error?: string }) | null;
    if (!response.ok || !data || !Array.isArray(data.lines)) {
      return { ok: false, gone: false, message: data?.error ?? `the server returned ${response.status}` };
    }
    return { ok: true, data };
  } catch (e) {
    if (signal.aborted) throw e;
    return { ok: false, gone: false, message: "no connection to the server" };
  }
}

function LineContextView({
  conversationId,
  person,
  lineId,
  fallback,
  onShowList,
  showBack = true,
}: {
  conversationId: string | null;
  person: string;
  lineId: string;
  fallback: FoundLine | null;
  onShowList: () => void;
  showBack?: boolean;
}) {
  const [state, setState] = useState<LoadState>(() =>
    conversationId ? { status: "loading" } : { status: "failed", gone: true, message: "" },
  );
  const [attempt, setAttempt] = useState(0);
  const [more, setMore] = useState<"before" | "after" | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const targetRef = useRef<HTMLLIElement | null>(null);
  const centeredRef = useRef(false);
  /** Scroll height and position before prepending earlier lines, to keep the view still. */
  const anchorRef = useRef<{ height: number; top: number } | null>(null);

  useEffect(() => {
    if (!conversationId) return;
    const controller = new AbortController();
    fetchContext({ conversationId, person, lineId, before: AROUND, after: AROUND }, controller.signal).then(
      (r) => setState(r.ok ? { status: "ok", data: r.data } : { status: "failed", gone: r.gone, message: r.message }),
      () => undefined, // aborted: the panel closed or another line was opened
    );
    return () => controller.abort();
  }, [conversationId, person, lineId, attempt]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || state.status !== "ok") return;
    const anchor = anchorRef.current;
    if (anchor) {
      el.scrollTop = anchor.top + (el.scrollHeight - anchor.height);
      anchorRef.current = null;
      return;
    }
    // First load: centre the target line in the panel.
    const target = targetRef.current;
    if (!centeredRef.current && target) {
      centeredRef.current = true;
      const c = el.getBoundingClientRect();
      const t = target.getBoundingClientRect();
      el.scrollTop += t.top - c.top - (c.height - t.height) / 2;
    }
  }, [state]);

  async function loadMore(dir: "before" | "after") {
    if (state.status !== "ok" || more || !conversationId) return;
    const lines = state.data.lines;
    const edge = dir === "before" ? lines[0] : lines[lines.length - 1];
    setMore(dir);
    setMoreError(null);
    const r = await fetchContext(
      {
        conversationId,
        person,
        lineId: edge.id,
        before: dir === "before" ? MORE_STEP : 0,
        after: dir === "after" ? MORE_STEP : 0,
      },
      new AbortController().signal,
    );
    setMore(null);
    if (!r.ok) {
      setMoreError(r.gone ? "the server no longer returns these lines (it may have restarted)" : r.message);
      return;
    }
    if (dir === "before") {
      const el = scrollRef.current;
      if (el) anchorRef.current = { height: el.scrollHeight, top: el.scrollTop };
    }
    setState((s) => {
      if (s.status !== "ok") return s;
      const cur = s.data.lines;
      if (dir === "before") {
        const earlier = r.data.lines.filter((l) => l.n < cur[0].n);
        return { status: "ok", data: { ...s.data, lines: [...earlier, ...cur], has_before: r.data.has_before } };
      }
      const later = r.data.lines.filter((l) => l.n > cur[cur.length - 1].n);
      return { status: "ok", data: { ...s.data, lines: [...cur, ...later], has_after: r.data.has_after } };
    });
  }

  const back = showBack ? (
    <button type="button" onClick={onShowList} className="text-sm text-neutral-500 hover:text-neutral-800">
      ← All sources
    </button>
  ) : null;

  if (state.status !== "ok") {
    const failed = state.status === "failed";
    return (
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        <div className="px-4 py-4">
          {back}
          {failed ? (
            <div className="mt-3 rounded-xl bg-neutral-100 px-4 py-3 text-sm leading-6 text-neutral-600">
              {state.gone
                ? "Couldn’t load the surrounding lines: the server didn’t find this line in the conversation. If the server restarted, the conversation is lost. Start a new one."
                : `Couldn’t load the surrounding lines: ${state.message}.`}
              {!state.gone && (
                <button
                  type="button"
                  onClick={() => {
                    setState({ status: "loading" });
                    setAttempt((a) => a + 1);
                  }}
                  className="ml-2 rounded-lg border border-neutral-300 bg-white px-2.5 py-0.5 text-neutral-700 hover:bg-neutral-50"
                >
                  Retry
                </button>
              )}
            </div>
          ) : (
            <p className="mt-3 animate-pulse text-sm text-neutral-400">Loading the line and its context…</p>
          )}
          {fallback && (
            <div className="mt-4">
              <div className="rounded-xl border border-neutral-200 bg-white px-4 py-3">
                <p className="font-medium leading-6 text-neutral-900">{fallback.meeting_title}</p>
                <p className="mt-0.5 text-sm text-neutral-500">
                  {fallback.meeting_date ? dayText(fallback.meeting_date) : "No date"} · {fallback.meeting_id}
                </p>
              </div>
              <ol className="mt-3">
                <LineRow
                  line={{ id: fallback.id, n: fallback.n, speaker: fallback.speaker, who: fallback.who ?? "unknown", offset_sec: null, text: fallback.text }}
                  target
                />
              </ol>
            </div>
          )}
        </div>
      </div>
    );
  }

  const { data } = state;
  const m = data.meeting;
  const participants = Object.entries(m.participants);
  return (
    <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
      <div className="px-4 py-4">
        {back}
        <div className="mt-3 rounded-xl border border-neutral-200 bg-white px-4 py-3 text-sm leading-6">
          <p className="text-[15px] font-medium text-neutral-900">{m.title}</p>
          <p className="text-neutral-500">
            {startText(m)} · {m.meeting_id}
          </p>
          {m.clients.length > 0 && (
            <p className="mt-2">
              <span className="text-neutral-400">{m.clients.length > 1 ? "Clients" : "Client"}: </span>
              {m.clients.join(", ")}
            </p>
          )}
          {participants.length > 0 && (
            <div className="mt-2">
              <p className="text-neutral-400">Participants</p>
              {participants.map(([who, names]) => (
                <p key={who}>
                  <span className="text-neutral-400">{groupText(who)}: </span>
                  {names.join(", ")}
                </p>
              ))}
            </div>
          )}
          <p className="mt-2 text-xs text-neutral-400">
            {count(m.line_count, "line", "lines")} in the recording
            {m.recordings.length > 1 &&
              ` · recorded ${m.recordings.length === 2 ? "twice" : `${m.recordings.length} times`} (${m.recordings.join(", ")}), lines from the ${m.recordings[0]} recording`}
          </p>
        </div>

        <div className="mt-4">
          {data.has_before ? (
            <MoreButton label="Show earlier" busy={more === "before"} onClick={() => void loadMore("before")} />
          ) : (
            <p className="px-3 pb-1 text-xs text-neutral-400">Start of the recording</p>
          )}
          <ol className="space-y-0.5">
            {data.lines.map((line) => (
              <LineRow
                key={line.id}
                line={line}
                target={line.id === data.line_id}
                targetRef={line.id === data.line_id ? targetRef : undefined}
              />
            ))}
          </ol>
          {data.has_after ? (
            <MoreButton label="Show later" busy={more === "after"} onClick={() => void loadMore("after")} />
          ) : (
            <p className="px-3 pt-1 text-xs text-neutral-400">End of the recording</p>
          )}
          {moreError && <p className="mt-2 px-3 text-sm text-red-700">Couldn’t load more: {moreError}.</p>}
        </div>
      </div>
    </div>
  );
}

function MoreButton({ label, busy, onClick }: { label: string; busy: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className="my-1 w-full rounded-lg border border-dashed border-neutral-300 px-3 py-1.5 text-sm text-neutral-500 hover:border-neutral-400 hover:bg-white hover:text-neutral-800 disabled:animate-pulse"
    >
      {busy ? "Loading…" : label}
    </button>
  );
}

function LineRow({
  line,
  target,
  targetRef,
}: {
  line: LineContextLine;
  target: boolean;
  targetRef?: RefObject<HTMLLIElement | null>;
}) {
  const who = whoText(line.who);
  return (
    <li
      ref={targetRef}
      aria-current={target ? "true" : undefined}
      className={`rounded-lg px-3 py-2 ${target ? "bg-amber-50 ring-1 ring-amber-200" : ""}`}
    >
      <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-neutral-400">
        <span className="text-[13px] font-medium text-neutral-700">{line.speaker || "Unnamed"}</span>
        {who && <span>{who}</span>}
        {line.offset_sec !== null && (
          <span className="tabular-nums" title="Time from the start of the recording">
            {clock(line.offset_sec)}
          </span>
        )}
        <span className="ml-auto tabular-nums">
          {target && <span className="mr-1.5 rounded bg-amber-100 px-1.5 font-medium text-amber-800">{line.id}</span>}
          line {line.n}
        </span>
      </div>
      <div className="mt-0.5 whitespace-pre-wrap text-sm leading-6 text-neutral-800">{line.text}</div>
    </li>
  );
}
