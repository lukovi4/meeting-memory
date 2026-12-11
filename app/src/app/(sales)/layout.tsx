// Frame of the sales pages: menu on the left, page sheet on the right. The
// conversation state lives here, so it survives navigation between pages.
// The signed-in person (Anna Smith) is read from the database per request;
// the promise is passed to the client: the menu shows the name, the chat uses
// the email.

import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense, type ReactNode } from "react";

import { salesPerson } from "@/lib/sales/data";

import { ConversationProvider } from "./conversation";
import { Me, SideNav, SideNavFallback } from "./side-menu";
import "./sales.css";

export const metadata: Metadata = {
  title: "Meeting Memory",
  description: "Customers, meetings and a chat about them",
};

async function currentPerson() {
  await connection();
  return salesPerson();
}

export default function SalesLayout({ children }: { children: ReactNode }) {
  const personPromise = currentPerson();
  return (
    <div className="mm">
      <ConversationProvider personPromise={personPromise}>
        <div className="app">
          <aside className="side">
            <div className="brand">
              <span className="brand-mark" aria-hidden="true">
                M
              </span>
              <span>Meeting Memory</span>
            </div>
            <Suspense fallback={<SideNavFallback />}>
              <SideNav />
            </Suspense>
            <Suspense fallback={null}>
              <Me personPromise={personPromise} />
            </Suspense>
          </aside>
          {children}
        </div>
      </ConversationProvider>
    </div>
  );
}
