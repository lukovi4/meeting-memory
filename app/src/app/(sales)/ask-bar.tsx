"use client";

// Chat field. Quick questions show above it while it is focused and empty;
// clicking one fills the field. AskBar is pinned to the bottom of list and
// customer pages and starts a new conversation; on the conversation page the
// same AskBox sits inline.

import { useRef, useState, type FormEvent } from "react";

import { useConversation, type ChatCustomer } from "./conversation";
import { ArrowUp } from "lucide-react";

import { Icon } from "@/app/icons";

export function AskBox({
  placeholder,
  label,
  suggestions,
  inline = false,
  disabled = false,
  onAsk,
}: {
  placeholder: string;
  label: string;
  suggestions: string[];
  inline?: boolean;
  /** An answer is streaming: typing is allowed, sending is not. */
  disabled?: boolean;
  onAsk: (question: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  function submit(e: FormEvent) {
    e.preventDefault();
    const question = draft.trim();
    if (!question || disabled) return;
    onAsk(question);
    setDraft("");
  }

  return (
    <form
      className={`askbar${inline ? " is-inline" : ""}`}
      role="search"
      aria-label="Ask"
      autoComplete="off"
      onSubmit={submit}
    >
      <div className="askwrap">
        {suggestions.length > 0 && (
          <ul className="suggest" aria-label="Quick questions">
            {suggestions.map((s) => (
              <li key={s}>
                <button
                  type="button"
                  // Keep focus in the field: the suggestion only fills the text.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setDraft(s);
                    inputRef.current?.focus();
                  }}
                >
                  {s}
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="askbox">
          <input
            ref={inputRef}
            type="text"
            autoComplete="off"
            autoCorrect="off"
            placeholder={placeholder}
            aria-label={label}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <button className="send" type="submit" aria-label="Send" disabled={disabled || !draft.trim()}>
            <Icon icon={ArrowUp} size={16} className="icon" />
          </button>
        </div>
      </div>
    </form>
  );
}

/** Pinned field: a question starts a new conversation, tagged with the customer if given. */
export function AskBar({
  placeholder,
  label,
  suggestions,
  customer = null,
}: {
  placeholder: string;
  label: string;
  suggestions: string[];
  customer?: ChatCustomer | null;
}) {
  const { ask } = useConversation();
  return (
    <AskBox
      placeholder={placeholder}
      label={label}
      suggestions={suggestions}
      onAsk={(question) => ask(question, customer)}
    />
  );
}
