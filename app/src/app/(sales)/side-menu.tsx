"use client";

// Left menu. Topics and Inbox are placeholders; New chat opens an empty
// conversation. The recent chats list is static mock content.

import Link from "next/link";
import { usePathname } from "next/navigation";
import { use } from "react";

import { avatarColor, initial } from "@/lib/sales/format";

import { CONVERSATION_PATH, useConversation, type ChatPersonInfo } from "./conversation";
import { BriefcaseBusiness, Calendar, Hash, Inbox, Plus } from "lucide-react";

import { Icon } from "@/app/icons";

const RECENT_CHATS = [
  "Acme pricing history",
  "Promises to Acme",
  "Globex expansion",
  "Globex: who decides",
  "Kestrel security review",
];

type Section = "customers" | "meetings" | "chat" | null;

function sectionOf(pathname: string): Section {
  if (pathname === "/customers" || pathname.startsWith("/customers/")) return "customers";
  if (pathname === "/meetings" || pathname.startsWith("/meetings/")) return "meetings";
  if (pathname === CONVERSATION_PATH) return "chat";
  return null;
}

/** Menu with the current section marked (the path is only known at request time). */
export function SideNav() {
  return <Nav section={sectionOf(usePathname())} />;
}

/** The same menu without a mark, while the path is not known yet. */
export function SideNavFallback() {
  return <Nav section={null} />;
}

function Nav({ section }: { section: Section }) {
  const { reset } = useConversation();
  const current = (s: Section) => (section === s ? ("page" as const) : undefined);
  return (
    <nav aria-label="Main">
      <ul className="nav">
        <li>
          <Link className="nav-item" href="/customers" aria-current={current("customers")}>
            <Icon icon={BriefcaseBusiness} size={20} className="icon" />
            Customers
          </Link>
        </li>
        <li>
          <Link className="nav-item" href="/meetings" aria-current={current("meetings")}>
            <Icon icon={Calendar} size={20} className="icon" />
            Meetings
          </Link>
        </li>
        <li>
          <span className="nav-item is-soon" aria-disabled="true">
            <Icon icon={Hash} size={20} className="icon" />
            Topics
          </span>
        </li>
        <li>
          <span className="nav-item is-soon" aria-disabled="true">
            <Icon icon={Inbox} size={20} className="icon" />
            Inbox
          </span>
        </li>
        <li className="sep">
          <Link className="nav-item" href={CONVERSATION_PATH} aria-current={current("chat")} onClick={reset}>
            <Icon icon={Plus} size={20} className="icon" />
            New chat
          </Link>
          <ul className="chats" aria-label="Recent chats">
            {RECENT_CHATS.map((title) => (
              <li key={title}>
                <a className="chat" href="#" onClick={(e) => e.preventDefault()}>
                  {title}
                </a>
              </li>
            ))}
          </ul>
        </li>
      </ul>
    </nav>
  );
}

export function Me({ personPromise }: { personPromise: Promise<ChatPersonInfo> }) {
  const person = use(personPromise);
  return (
    <div className="me">
      <span className={`avatar avatar-lg ${avatarColor(person.id)}`} aria-hidden="true">
        {initial(person.name)}
      </span>
      <span className="me-text">
        <span className="me-name">{person.name}</span>
        {person.groups.length > 0 && <span className="me-role">{person.groups.join(", ")}</span>}
      </span>
    </div>
  );
}
