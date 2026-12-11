// Derives what the sales pages show from the loaded data (data.ts). Pure
// computation, no database access.

import pointsJson from "@/data/meeting-points.json";

import type { CustomerStatement, MeetingPeople, SalesCompany, SalesData, SalesMeeting } from "./data";
import { monthText } from "./format";

/**
 * Key points per meeting, written once from the meeting's statements
 * (src/data/meeting-points.json; sources in meeting-points.sources.json).
 * Keyed by mm.meetings.id.
 */
const POINTS = pointsJson as Record<string, string[]>;

export function meetingPoints(meetingId: number): string[] {
  return POINTS[String(meetingId)] ?? [];
}

// ---------------------------------------------------------------------------
// Meeting people

export type PeopleView = {
  /** Number of people, named and unnamed. */
  count: number;
  /** Name shown in the table: an employee, else a client person, else anyone. */
  first: string | null;
  /** Tooltip: "From us: …", "From Acme: …", "Others: …", "3 people in …, names unknown". */
  title: string;
};

const byName = (a: string, b: string) => a.localeCompare(b, "en");

export function peopleView(people: MeetingPeople, clients: { id: number; name: string }[], companies: Map<number, SalesCompany>): PeopleView {
  const us = people.named.filter((p) => p.side === "us").map((p) => p.name).sort(byName);
  const lines: string[] = [];
  if (us.length) lines.push(`From us: ${us.join(", ")}`);
  // The meeting's clients in order, then any other companies people came from.
  const companyIds = clients.map((c) => c.id);
  for (const p of people.named) if (p.side === "client" && p.companyId !== null && !companyIds.includes(p.companyId)) companyIds.push(p.companyId);
  const theirs: string[] = [];
  for (const id of companyIds) {
    const names = people.named.filter((p) => p.side === "client" && p.companyId === id).map((p) => p.name).sort(byName);
    if (!names.length) continue;
    const company = companies.get(id)?.name ?? clients.find((c) => c.id === id)?.name ?? "the customer";
    lines.push(`From ${company}: ${names.join(", ")}`);
    theirs.push(...names);
  }
  const others = people.named.filter((p) => p.side === "other").map((p) => p.name).sort(byName);
  if (others.length) lines.push(`Others: ${others.join(", ")}`);
  if (people.unnamed > 0) {
    const who = people.unnamed === 1 ? "1 person" : `${people.unnamed} people`;
    lines.push(`${who}${people.unnamedPlace ? ` in ${people.unnamedPlace}` : ""}, names unknown`);
  }
  return {
    count: people.named.length + people.unnamed,
    first: us[0] ?? theirs[0] ?? others[0] ?? null,
    title: lines.join("\n"),
  };
}

// ---------------------------------------------------------------------------
// Customers

export type CustomerRow = {
  id: number;
  name: string;
  altNames: string[];
  removedOn: string | null;
  meetings: number;
  firstDate: string | null;
  lastDate: string | null;
  owner: { id: number; name: string } | null;
  /** The client's people, by number of meetings attended. */
  theirPeople: { name: string; meetings: number }[];
};

/** The client's meetings, newest first (as in data.meetings). */
export function customerMeetings(data: SalesData, companyId: number): SalesMeeting[] {
  return data.meetings.filter((m) => m.clients.some((c) => c.id === companyId));
}

export function customerRows(data: SalesData): CustomerRow[] {
  const rows: CustomerRow[] = [];
  for (const company of data.companies.values()) {
    const meetings = customerMeetings(data, company.id);
    if (!meetings.length) continue;
    const dates = meetings.map((m) => m.date).filter((d): d is string => d !== null).sort();
    const people = new Map<string, { name: string; meetings: number }>();
    for (const m of meetings) {
      for (const p of m.people.named) {
        if (p.side !== "client" || p.companyId !== company.id) continue;
        const entry = people.get(p.key) ?? { name: p.name, meetings: 0 };
        entry.meetings++;
        people.set(p.key, entry);
      }
    }
    rows.push({
      id: company.id,
      name: company.name,
      altNames: company.altNames,
      removedOn: company.removedOn,
      meetings: meetings.length,
      firstDate: dates[0] ?? null,
      lastDate: dates[dates.length - 1] ?? null,
      owner: company.owner,
      theirPeople: [...people.values()].sort((a, b) => b.meetings - a.meetings || byName(a.name, b.name)),
    });
  }
  return rows.sort((a, b) => (b.lastDate ?? "").localeCompare(a.lastDate ?? "") || byName(a.name, b.name));
}

// ---------------------------------------------------------------------------
// Meetings

export type MeetingRow = {
  id: number;
  title: string;
  date: string | null;
  durationSec: number | null;
  clients: { id: number; name: string }[];
  people: PeopleView;
  points: string[];
};

export function meetingRow(m: SalesMeeting, companies: Map<number, SalesCompany>): MeetingRow {
  return {
    id: m.id,
    title: m.title,
    date: m.date,
    durationSec: m.durationSec,
    clients: m.clients,
    people: peopleView(m.people, m.clients, companies),
    points: meetingPoints(m.id),
  };
}

// ---------------------------------------------------------------------------
// Customer page: commitments, prices, topics

export type PromiseRow = { meetingId: number; date: string | null; who: string | null; text: string };

/** Commitments: statements with the commitments topic, newest first. */
export function promiseRows(statements: CustomerStatement[], limit = 5): PromiseRow[] {
  return statements
    .filter((s) => s.topicKeys.includes("commitments"))
    .slice(0, limit)
    .map((s) => ({ meetingId: s.meetingId, date: s.date, who: s.speaker, text: s.gist }));
}

export type PricingRow = { meetingId: number; month: string | null; text: string };

const PRICE_TOPICS = ["price_level", "discounts"];
/** Two statements are joined only if together they fit in this many characters. */
const PRICING_JOIN_MAX = 260;

/**
 * Pricing: statements on price_level and discounts, one row per meeting,
 * newest meetings first. A row is the meeting's most informative statement
 * (more price topics, contains numbers, longer); the runner-up is appended if
 * the two fit together. Joined statements keep meeting order.
 */
export function pricingRows(statements: CustomerStatement[], limit = 5): PricingRow[] {
  const byMeeting = new Map<number, CustomerStatement[]>();
  for (const s of statements) {
    if (!s.topicKeys.some((k) => PRICE_TOPICS.includes(k))) continue;
    const list = byMeeting.get(s.meetingId) ?? [];
    list.push(s);
    byMeeting.set(s.meetingId, list);
  }
  const score = (s: CustomerStatement) =>
    s.topicKeys.filter((k) => PRICE_TOPICS.includes(k)).length * 2 +
    (/\d/.test(s.gist) ? 2 : 0) +
    Math.min(s.gist.length / 100, 2);
  const rows: PricingRow[] = [];
  // Map keeps insertion order, so meetings stay newest first like the statements.
  for (const [meetingId, list] of byMeeting) {
    if (rows.length >= limit) break;
    const ranked = [...list].sort((a, b) => score(b) - score(a) || a.seq - b.seq);
    const chosen = [ranked[0]];
    if (ranked[1] && ranked[0].gist.length + ranked[1].gist.length + 1 <= PRICING_JOIN_MAX) chosen.push(ranked[1]);
    chosen.sort((a, b) => a.seq - b.seq || a.id - b.id);
    rows.push({
      meetingId,
      month: list[0].date ? monthText(list[0].date) : null,
      text: chosen.map((s) => s.gist.trim()).join(" "),
    });
  }
  return rows;
}

export type TopicCount = { name: string; count: number };

// "other" is not a real topic; commitments have their own block on the page.
const NOT_TOPICS = ["other", "commitments"];

/** The client's topics by number of statements, most frequent first. */
export function topicCounts(statements: CustomerStatement[], limit = 8): TopicCount[] {
  const counts = new Map<string, number>();
  for (const s of statements) {
    s.topicKeys.forEach((key, i) => {
      if (NOT_TOPICS.includes(key)) return;
      const name = s.topicNames[i];
      counts.set(name, (counts.get(name) ?? 0) + 1);
    });
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || byName(a.name, b.name))
    .slice(0, limit);
}
