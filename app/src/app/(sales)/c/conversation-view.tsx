"use client";

// Conversation page inside the sales frame: messages and an inline ask field;
// a citation opens the Sources panel on the right (shared with /chat).

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import type { PanelView } from "../../chat/source-panel";

import { foundLineIn, lineSourceIn, sourcesOfIn, TurnView } from "../../chat/chat";
import { SourcePanel } from "../../chat/source-panel";
import { AskBox } from "../ask-bar";
import { useConversation } from "../conversation";
import { ArrowLeft, X } from "lucide-react";

import { Icon } from "@/app/icons";

/** Sources panel close animation, ms (matches the width transition in sales.css). */
const CLOSE_MS = 320;

const NEW_CHAT_SUGGESTIONS = [
  "Prepare me for my next meeting",
  "Summarize a customer",
  "What did we promise customers this month?",
  "What did customers say about pricing?",
];

export function ConversationView() {
  const { turns, conversationId, person, customer, panel, setPanel, busy, send, reset } = useConversation();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);

  // Follow the streaming answer unless the user has scrolled up.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [turns]);

  // Keep the panel content rendered while it slides closed.
  const [closing, setClosing] = useState<PanelView | null>(null);
  const closeTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
  }, []);
  function closePanel() {
    if (!panel) return;
    setClosing(panel);
    setPanel(null);
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setClosing(null), CLOSE_MS);
  }
  const shown = panel ?? closing;

  const lastKey = turns.length ? turns[turns.length - 1].key : null;
  const panelIndex = shown ? turns.findIndex((t) => t.key === shown.turnKey) : -1;
  const title = turns[0]?.question ?? "New chat";
  // The Sources button opens the latest turn that has sources.
  const lastWithSources = [...turns.keys()]
    .reverse()
    .find((i) => {
      const s = sourcesOfIn(turns, i);
      return s.cited.length + s.uncited.length + s.missing.length > 0;
    });
  const panelOpen = panel !== null;

  const panelContent =
    shown && panelIndex >= 0 && person
      ? (
          <SourcePanel
            view={shown}
            sources={sourcesOfIn(turns, panelIndex)}
            conversationId={conversationId}
            person={person}
            fallback={shown.kind === "line" ? foundLineIn(turns, shown.lineId, panelIndex) : null}
            narrow={false}
            onOpenLine={(lineId) => setPanel({ kind: "line", turnKey: shown.turnKey, lineId })}
            onShowList={() => setPanel({ kind: "list", turnKey: shown.turnKey })}
            onClose={closePanel}
            bare
          />
        )
      : null;

  return (
    <div className={`sheet convo${panelOpen ? " is-wide" : ""}`}>
      <header className="pagebar convo-bar">
        <div className="convo-bar-side">
          <Link
            className="back"
            href={customer ? `/customers/${customer.id}` : "/customers"}
            aria-label={customer ? `Back to ${customer.name}` : "Back to Customers"}
            title={customer ? `Back to ${customer.name}` : "Back to Customers"}
          >
            <Icon icon={ArrowLeft} size={20} className="icon" />
          </Link>
          {customer && <span className="convo-bar-customer">{customer.name}</span>}
        </div>
        <span className="bar-title" title={turns.length ? title : undefined}>
          {title}
        </span>
        <div className="convo-bar-side convo-bar-end">
          {(panelOpen || lastWithSources !== undefined) && (
            <button
              type="button"
              className={`sources-toggle${panelOpen ? " is-open" : ""}`}
              aria-expanded={panelOpen}
              aria-controls={panelOpen ? "chat-source-panel" : undefined}
              title={panelOpen ? "Close Sources" : "Open Sources"}
              onClick={() =>
                panelOpen
                  ? closePanel()
                  : lastWithSources !== undefined && setPanel({ kind: "list", turnKey: turns[lastWithSources].key })
              }
            >
              Sources
              {panelOpen && <Icon icon={X} size={16} />}
            </button>
          )}
        </div>
      </header>

      {/* The panel opens by growing its width while its content keeps a fixed
          width, so neither the panel nor the conversation re-wraps text
          during the animation. */}
      <div className="convo-row">
        <div className="convo-col">
          <div
            ref={scrollRef}
            className="convo-scroll"
            onScroll={(e) => {
              const el = e.currentTarget;
              stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
            }}
          >
            <div className="convo-main">
              {turns.length === 0 ? (
                <div className="convo-empty">
                  <h1>Ask about your customers and meetings</h1>
                  <p>Answers come from the meetings you can see, with links to what was said.</p>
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
                      collapseSteps
                      onRetry={() => send(turn.question, turn.key)}
                      onNewConversation={reset}
                      showStats={false}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>

          <AskBox
            inline
            placeholder={turns.length ? "Ask a follow-up…" : "Ask about your customers…"}
            label={turns.length ? "Ask a follow-up" : "Ask about your customers"}
            suggestions={turns.length ? [] : NEW_CHAT_SUGGESTIONS}
            disabled={busy}
            onAsk={(question) => {
              stickRef.current = true;
              send(question);
            }}
          />
        </div>
        <aside id="chat-source-panel" className="convo-panel" aria-label="Sources" aria-hidden={!panelOpen}>
          <div className="convo-panel-inner">{panelContent}</div>
        </aside>
      </div>
    </div>
  );
}
