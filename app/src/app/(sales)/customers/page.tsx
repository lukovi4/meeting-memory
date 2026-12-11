// Customers the signed-in person has visible meetings with, most recent
// meeting first. Customers without visible meetings are not listed.

import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";

import { loadSalesData } from "@/lib/sales/data";
import { avatarColor, dayText, initial } from "@/lib/sales/format";
import { customerRows, type CustomerRow } from "@/lib/sales/views";

import { AskBar } from "../ask-bar";
import { ListWithSearch, SearchField } from "../list-search";
import { ArrowDown } from "lucide-react";

import { Icon } from "@/app/icons";

export default function CustomersPage() {
  return (
    <>
      <main className="sheet">
        <Suspense fallback={<Loading />}>
          <Customers />
        </Suspense>
      </main>
      <AskBar
        placeholder="Ask about your customers…"
        label="Ask about your customers"
        suggestions={[
          "Prepare me for my next meeting",
          "Summarize a customer",
          "What did we promise customers this month?",
          "What did customers say about pricing?",
        ]}
      />
    </>
  );
}

function Loading() {
  return (
    <div className="page page-list">
      <header className="pagebar">
        <SearchField label="Search customers by name" placeholder="Search by name" disabled />
      </header>
      <p className="loading">Loading…</p>
    </div>
  );
}

const HEAD = (
  <>
    <caption className="visually-hidden">Customers, newest last meeting first</caption>
    <colgroup>
      <col style={{ width: "24%" }} />
      <col style={{ width: "11%" }} />
      <col style={{ width: "16%" }} />
      <col style={{ width: "18%" }} />
      <col />
    </colgroup>
    <thead>
      <tr>
        <th scope="col">Customer</th>
        <th scope="col" className="num">
          Meetings
        </th>
        <th scope="col" aria-sort="descending" title="Newest first">
          <span className="sort">
            Last meeting
            <Icon icon={ArrowDown} size={12} />
          </span>
        </th>
        <th scope="col">Owner</th>
        <th scope="col">Their people</th>
      </tr>
    </thead>
  </>
);

async function Customers() {
  await connection();
  const data = await loadSalesData();
  const rows = customerRows(data);
  return (
    <ListWithSearch
      className="page-customers"
      searchLabel="Search customers by name"
      placeholder="Search by name"
      head={HEAD}
      emptyText="No customers match this search."
      rows={rows.map((r) => ({ key: r.id, text: [r.name, ...r.altNames].join(" "), row: <CustomerTableRow row={r} /> }))}
    />
  );
}

function CustomerTableRow({ row }: { row: CustomerRow }) {
  const former = row.removedOn !== null;
  const nameTitle = former
    ? `Former customer, removed from CRM on ${dayText(row.removedOn ?? "")}`
    : row.altNames.length
      ? `Also known as ${row.altNames.join(", ")}`
      : undefined;
  const shown = row.theirPeople.slice(0, 2);
  const more = row.theirPeople.length - shown.length;
  return (
    <tr className={former ? "is-former" : undefined}>
      <td>
        <span className="customer">
          <Link className="customer-name" href={`/customers/${row.id}`} title={nameTitle}>
            {row.name}
          </Link>
          {former && <span className="tag tag-former">Former</span>}
        </span>
      </td>
      <td className="num">
        <span className="count" title={row.firstDate ? `First meeting ${dayText(row.firstDate)}` : undefined}>
          {row.meetings}
        </span>
      </td>
      <td>{row.lastDate && <time dateTime={row.lastDate}>{dayText(row.lastDate)}</time>}</td>
      <td>
        {row.owner && (
          <span className="person">
            <span className={`avatar ${avatarColor(row.owner.id)}`} aria-hidden="true">
              {initial(row.owner.name)}
            </span>
            {row.owner.name}
          </span>
        )}
      </td>
      <td>
        {shown.length > 0 && (
          <span
            className="people"
            title={`By meetings attended:\n${row.theirPeople.map((p) => `${p.name} ${p.meetings}`).join("\n")}`}
          >
            {shown.map((p) => p.name).join(", ")}
            {more > 0 && <span className="tag more">+{more}</span>}
          </span>
        )}
      </td>
    </tr>
  );
}
