// Customer page, Overview tab: last meeting, promises, pricing and topics,
// from the customer's meetings the signed-in person can see.

import Link from "next/link";
import { Suspense } from "react";

import { loadCustomerStatements } from "@/lib/sales/data";
import { dayText } from "@/lib/sales/format";
import { pricingRows, promiseRows, topicCounts } from "@/lib/sales/views";

import { CustomerAskBar, CustomerHeader, CustomerLoading, loadCustomer, meetingAnchor, MeetingItem } from "./customer-parts";

export default function CustomerOverviewPage({ params }: { params: Promise<{ id: string }> }) {
  return (
    <div className="sheet">
      <Suspense fallback={<CustomerLoading />}>
        <Overview params={params} />
      </Suspense>
    </div>
  );
}

async function Overview({ params }: { params: Promise<{ id: string }> }) {
  const customer = await loadCustomer(params);
  const { data, company, meetings } = customer;
  const statements = await loadCustomerStatements(data.person.id, company.id);
  const last = meetings[0];
  const promises = promiseRows(statements);
  const pricing = pricingRows(statements);
  const topics = topicCounts(statements);

  return (
    <>
      <main className="page">
        <CustomerHeader customer={customer} tab="overview" />

        <section className="block" aria-labelledby="h-last">
          <div className="block-head">
            <h2 id="h-last">Last meeting</h2>
          </div>
          <ol className="rows">
            <MeetingItem meeting={last} data={data} href={meetingAnchor(company.id, last.id)} />
          </ol>
        </section>

        {promises.length > 0 && (
          <section className="block" aria-labelledby="h-promises">
            <div className="block-head">
              <h2 id="h-promises">Promises</h2>
            </div>
            <ol className="rows rows-promises">
              {promises.map((p, i) => (
                <li key={i}>
                  <Link className="row" href={meetingAnchor(company.id, p.meetingId)} title="Open the meeting">
                    {p.date ? (
                      <time className="src" dateTime={p.date}>
                        {dayText(p.date)}
                      </time>
                    ) : (
                      <span className="src" />
                    )}
                    <span className="promise">
                      {p.who && <span className="promise-who">{p.who}</span>}
                      <span className="promise-text">{p.text}</span>
                    </span>
                  </Link>
                </li>
              ))}
            </ol>
          </section>
        )}

        {pricing.length > 0 && (
          <section className="block" aria-labelledby="h-pricing">
            <div className="block-head">
              <h2 id="h-pricing">Pricing</h2>
            </div>
            <ol className="rows rows-pricing">
              {pricing.map((p) => (
                <li key={p.meetingId}>
                  <Link className="row" href={meetingAnchor(company.id, p.meetingId)} title="Open the meeting">
                    {p.month ? <span className="src">{p.month}</span> : <span className="src" />}
                    <span>{p.text}</span>
                  </Link>
                </li>
              ))}
            </ol>
          </section>
        )}

        {topics.length > 0 && (
          <section className="block" aria-labelledby="h-topics">
            <div className="block-head">
              <h2 id="h-topics">Topics</h2>
            </div>
            <ul className="topics">
              {topics.map((t) => (
                <li key={t.name}>
                  <span className="topic">
                    {t.name} <span className="num">{t.count}</span>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </main>
      <CustomerAskBar company={company} />
    </>
  );
}
