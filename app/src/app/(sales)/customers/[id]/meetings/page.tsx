// Customer page, Meetings tab: the customer's visible meetings, newest first,
// with key points. Each meeting has an m-<id> anchor that the Overview tab and
// the Meetings table link to.

import { Suspense } from "react";

import { CustomerAskBar, CustomerHeader, CustomerLoading, loadCustomer, MeetingItem } from "../customer-parts";

export default function CustomerMeetingsPage({ params }: { params: Promise<{ id: string }> }) {
  return (
    <div className="sheet">
      <Suspense fallback={<CustomerLoading />}>
        <Meetings params={params} />
      </Suspense>
    </div>
  );
}

async function Meetings({ params }: { params: Promise<{ id: string }> }) {
  const customer = await loadCustomer(params);
  const { data, company, meetings } = customer;
  return (
    <>
      <main className="page">
        <CustomerHeader customer={customer} tab="meetings" />
        <section className="block" aria-label={`Meetings with ${company.name}, newest first`}>
          <ol className="rows rows-meetings">
            {meetings.map((m) => (
              <MeetingItem key={m.id} meeting={m} data={data} id={`m-${m.id}`} />
            ))}
          </ol>
        </section>
      </main>
      <CustomerAskBar company={company} />
    </>
  );
}
