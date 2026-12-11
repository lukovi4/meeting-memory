// All customer meetings the signed-in person can see, newest first. Internal
// meetings (no customer) are not listed. A row links to the meeting on its
// customer's Meetings tab.

import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";

import { loadSalesData } from "@/lib/sales/data";
import { dayText, minutesText } from "@/lib/sales/format";
import { meetingRow, type MeetingRow } from "@/lib/sales/views";

import { AskBar } from "../ask-bar";
import { ListWithSearch, SearchField } from "../list-search";
import { ArrowDown } from "lucide-react";

import { Icon } from "@/app/icons";

export default function MeetingsPage() {
  return (
    <>
      <main className="sheet">
        <Suspense fallback={<Loading />}>
          <Meetings />
        </Suspense>
      </main>
      <AskBar
        placeholder="Ask about your meetings…"
        label="Ask about your meetings"
        suggestions={[
          "Summarize my last meeting",
          "What was decided this month?",
          "Which meetings discussed pricing?",
          "What is still open after our meetings?",
        ]}
      />
    </>
  );
}

function Loading() {
  return (
    <div className="page page-list page-meetings">
      <header className="pagebar">
        <SearchField label="Search meetings" placeholder="Search meetings" disabled />
      </header>
      <p className="loading">Loading…</p>
    </div>
  );
}

const HEAD = (
  <>
    <caption className="visually-hidden">Sales meetings, newest first</caption>
    <colgroup>
      <col style={{ width: "38%" }} />
      <col style={{ width: "20%" }} />
      <col style={{ width: "15%" }} />
      <col style={{ width: "10%" }} />
      <col />
    </colgroup>
    <thead>
      <tr>
        <th scope="col">Meeting</th>
        <th scope="col">Customer</th>
        <th scope="col" aria-sort="descending" title="Newest first">
          <span className="sort">
            Date
            <Icon icon={ArrowDown} size={12} />
          </span>
        </th>
        <th scope="col">Length</th>
        <th scope="col">People</th>
      </tr>
    </thead>
  </>
);

async function Meetings() {
  await connection();
  const data = await loadSalesData();
  const rows = data.meetings.map((m) => meetingRow(m, data.companies));
  return (
    <ListWithSearch
      className="page-meetings"
      searchLabel="Search meetings"
      placeholder="Search meetings"
      head={HEAD}
      emptyText="No meetings match this search."
      rows={rows.map((r) => ({
        key: r.id,
        text: [r.title, ...r.clients.map((c) => c.name)].join(" "),
        row: <MeetingTableRow row={r} />,
      }))}
    />
  );
}

function MeetingTableRow({ row }: { row: MeetingRow }) {
  const [client, ...otherClients] = row.clients;
  const more = row.people.first ? row.people.count - 1 : 0;
  return (
    <tr>
      <td>
        <Link className="customer-name" href={`/customers/${client.id}/meetings#m-${row.id}`}>
          {row.title}
        </Link>
      </td>
      <td>
        {otherClients.length > 0 ? (
          <span className="people" title={row.clients.map((c) => c.name).join(", ")}>
            {client.name} <span className="tag more">+{otherClients.length}</span>
          </span>
        ) : (
          client.name
        )}
      </td>
      <td>{row.date && <time dateTime={row.date}>{dayText(row.date)}</time>}</td>
      <td className="num">{row.durationSec !== null ? minutesText(row.durationSec) : ""}</td>
      <td>
        {row.people.count > 0 && (
          <span className="people" title={row.people.title}>
            {row.people.first ?? `${row.people.count} people`}
            {more > 0 && <span className="tag more">+{more}</span>}
          </span>
        )}
      </td>
    </tr>
  );
}
