// Shared parts of the customer page tabs: data loading, header with tabs,
// meeting row and the customer-tagged chat field.

import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";

import { loadSalesData, type SalesCompany, type SalesData, type SalesMeeting } from "@/lib/sales/data";
import { avatarColor, dayText, initial, minutesText } from "@/lib/sales/format";
import { meetingRow, type MeetingRow } from "@/lib/sales/views";

import { AskBar } from "../../ask-bar";
import { Users, X } from "lucide-react";

import { Icon } from "@/app/icons";

export type CustomerData = { data: SalesData; company: SalesCompany; meetings: SalesMeeting[] };

/**
 * The customer from the URL and its visible meetings (newest first). 404 if
 * the customer does not exist or the person has no visible meetings with it.
 */
export async function loadCustomer(params: Promise<{ id: string }>): Promise<CustomerData> {
  const { id } = await params;
  await connection();
  if (!/^\d{1,12}$/.test(id)) notFound();
  const data = await loadSalesData();
  const company = data.companies.get(Number(id));
  if (!company) notFound();
  const meetings = data.meetings.filter((m) => m.clients.some((c) => c.id === company.id));
  if (!meetings.length) notFound();
  return { data, company, meetings };
}

export const meetingAnchor = (companyId: number, meetingId: number) => `/customers/${companyId}/meetings#m-${meetingId}`;

const CloseIcon = () => <Icon icon={X} size={20} className="icon" />;

/** Top bar shown while the data loads: only the close button. */
export function CustomerLoading() {
  return (
    <main className="page">
      <header className="pagebar">
        <Link className="back" href="/customers" aria-label="Close and go back to Customers" title="Close">
          <CloseIcon />
        </Link>
      </header>
      <p className="loading">Loading…</p>
    </main>
  );
}

export function CustomerHeader({ customer, tab }: { customer: CustomerData; tab: "overview" | "meetings" }) {
  const { company, meetings } = customer;
  return (
    <>
      <header className="pagebar">
        <Link className="back" href="/customers" aria-label="Close and go back to Customers" title="Close">
          <CloseIcon />
        </Link>
        <span className="bar-title" aria-hidden="true">
          {company.name}
        </span>
        {company.owner && (
          <p className="owner">
            <span className="label">Owner</span>
            <span className="person">
              <span className={`avatar ${avatarColor(company.owner.id)}`} aria-hidden="true">
                {initial(company.owner.name)}
              </span>
              {company.owner.name}
            </span>
          </p>
        )}
      </header>

      <header className="head">
        <h1>{company.name}</h1>
        {company.altNames.length > 0 && <p className="aka">Also known as {company.altNames.join(", ")}</p>}
        {company.removedOn && <p className="aka">Former customer, removed from CRM on {dayText(company.removedOn)}</p>}
      </header>

      <nav className="tabbar" aria-label="Customer sections">
        <ul className="tabs">
          <li>
            <Link className="tab" href={`/customers/${company.id}`} aria-current={tab === "overview" ? "page" : undefined}>
              Overview
            </Link>
          </li>
          <li>
            <Link
              className="tab"
              href={`/customers/${company.id}/meetings`}
              aria-current={tab === "meetings" ? "page" : undefined}
            >
              Meetings <span className="count num">{meetings.length}</span>
            </Link>
          </li>
          <li>
            <span className="tab is-soon" aria-disabled="true">
              People
            </span>
          </li>
          <li>
            <span className="tab is-soon" aria-disabled="true">
              Chats
            </span>
          </li>
        </ul>
      </nav>
    </>
  );
}

const PeopleIcon = () => <Icon icon={Users} size={16} className="icon" />;

function MeetingBody({ row }: { row: MeetingRow }) {
  return (
    <>
      {row.date ? (
        <time className="src" dateTime={row.date}>
          {dayText(row.date)}
        </time>
      ) : (
        <span className="src" />
      )}
      <span className="meeting">
        <span className="meeting-line">
          <span className="meeting-title">{row.title}</span>
          {row.durationSec !== null && <span className="mm-item">{minutesText(row.durationSec)}</span>}
          {row.people.count > 0 && (
            <span className="mm-item mm-people" title={row.people.title}>
              <PeopleIcon />
              <span className="num">{row.people.count}</span>
              <span className="visually-hidden"> people</span>
            </span>
          )}
        </span>
        {row.points.length > 0 && (
          <ul className="points">
            {row.points.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        )}
      </span>
    </>
  );
}

/** Meeting row: date; title, length and people; key points. With href the row is a link. */
export function MeetingItem({
  meeting,
  data,
  href,
  id,
}: {
  meeting: SalesMeeting;
  data: SalesData;
  href?: string;
  id?: string;
}) {
  const row = meetingRow(meeting, data.companies);
  return (
    <li id={id}>
      {href ? (
        <Link className="row" href={href} title="Open the meeting">
          <MeetingBody row={row} />
        </Link>
      ) : (
        <div className="row">
          <MeetingBody row={row} />
        </div>
      )}
    </li>
  );
}

export function CustomerAskBar({ company }: { company: SalesCompany }) {
  return (
    <AskBar
      placeholder={`Ask about ${company.name}…`}
      label={`Ask about ${company.name}`}
      suggestions={[
        "Prepare me for the next meeting",
        `Summarize ${company.name}`,
        `What did we promise ${company.name}?`,
        "How did pricing change?",
      ]}
      customer={{ id: company.id, name: company.name }}
    />
  );
}
