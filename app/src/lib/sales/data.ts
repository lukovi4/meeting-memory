// Data for the sales pages (Customers, customer page, Meetings), read on every
// page load through the read-only chat connection (withChatDb).
//
// The pages are shown as Anna Smith from sales; her id and email are looked up
// by name. There is no separate access check here: every query starts from
// visibleMeetingsSql (dedup/meetings.ts), built on recordingVisibleSql
// (access/visibility.ts). A meeting is visible if any of its recordings is;
// details come from the primary recording if visible, otherwise from a visible
// copy. A closed recording reveals nothing.
//
// A client meeting is a visible meeting whose shown recording is linked to a
// client (mm.recording_companies); internal meetings are left out.
//
// Meeting people are the shown recording's participants:
// - linked by email: an employee is "us", a contact belongs to their company,
//   an address on a client's domain belongs to that client;
// - unlinked but carrying an employee's or contact's full name (ignoring a
//   trailing bracketed note): likewise "us" or the contact's company (unknown
//   side if the name matches contacts of several companies);
// - labels like "Speaker 1 (Acme HQ - Room 4)": unnamed people, counted only;
// - everyone else: named, side unknown ("Others").
//
// Statements (commitments, prices, topics) are used only while fresh, i.e. the
// turns hash still matches (statements/freshness.ts), as in the chat.

import type { ClientBase } from "pg";

import { withChatDb } from "../chat/archive";
import { visibleMeetingsSql } from "../dedup/meetings";
import { turnsHashSql } from "../statements/freshness";

/** The employee the sales pages are shown as. */
export const SALES_PERSON_NAME = "Anna Smith";

export type SalesPerson = { id: number; email: string; name: string; groups: string[] };

export type MeetingPerson = {
  name: string;
  /** "us": an employee; "client": someone from companyId; "other": side unknown. */
  side: "us" | "client" | "other";
  companyId: number | null;
  /** Identifies the same person across meetings: contact, email or name. */
  key: string;
};

export type MeetingPeople = {
  named: MeetingPerson[];
  /** Number of unnamed speakers ("Speaker 1 (…)"). */
  unnamed: number;
  /** Their location when all share one bracketed note, e.g. "Acme HQ - Room 4". */
  unnamedPlace: string | null;
};

export type SalesMeeting = {
  id: number;
  /** Recording the details come from. */
  recordingId: number;
  /** All visible recordings of the meeting. */
  recordingIds: number[];
  title: string;
  /** Start date in Berlin time, YYYY-MM-DD; null when the recording has no time. */
  date: string | null;
  durationSec: number | null;
  /** Clients of the shown recording, by name. */
  clients: { id: number; name: string }[];
  people: MeetingPeople;
};

export type SalesCompany = {
  id: number;
  name: string;
  altNames: string[];
  owner: { id: number; name: string } | null;
  /** Date it disappeared from the CRM (Berlin time); null for a current client. */
  removedOn: string | null;
};

export type SalesData = {
  person: SalesPerson;
  /** Visible client meetings, newest first. */
  meetings: SalesMeeting[];
  /** Companies that have such meetings. */
  companies: Map<number, SalesCompany>;
};

const VM = `vm AS (${visibleMeetingsSql("$1::bigint")})`;
const BERLIN_DATE = (col: string) => `to_char(${col} AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD')`;

/** Loads the sales person (id, email, groups); throws if no such current employee exists. */
async function loadPerson(db: ClientBase): Promise<SalesPerson> {
  const res = await db.query<{ id: string; email: string; name: string; groups: string[] }>(
    `SELECT e.id, e.email, e.full_name AS name,
            coalesce(array_agg(g.group_name ORDER BY g.group_name)
                       FILTER (WHERE g.group_name IS NOT NULL), '{}') AS groups
       FROM mm.employees e
       LEFT JOIN mm.employee_groups g ON g.employee_id = e.id
      WHERE e.full_name = $1 AND e.removed_at IS NULL
      GROUP BY e.id
      ORDER BY e.id
      LIMIT 1`,
    [SALES_PERSON_NAME],
  );
  const row = res.rows[0];
  if (!row) throw new Error(`there is no current employee named ${SALES_PERSON_NAME}`);
  return { id: Number(row.id), email: row.email, name: row.name, groups: row.groups };
}

/** The sales person, for the menu and the chat. */
export function salesPerson(): Promise<SalesPerson> {
  return withChatDb(loadPerson);
}

const UNNAMED = /^speaker\s*\d+\b/i;
const PLACE = /\(([^)]*)\)\s*$/;
const stripNote = (name: string) => name.replace(/\s*\([^)]*\)\s*$/, "").trim();

/** All sales page data over one connection. */
export async function loadSalesData(): Promise<SalesData> {
  return withChatDb(async (db) => {
    const person = await loadPerson(db);
    const params = [person.id];

    const meetingsRes = await db.query<{
      meeting_id: string;
      recording_id: string;
      recording_ids: string[];
      title: string | null;
      date: string | null;
      duration_sec: number | null;
      clients: { id: number; name: string }[];
    }>(
      `WITH ${VM}
       SELECT vm.meeting_id, vm.recording_id, vm.recording_ids, r.title,
              ${BERLIN_DATE("r.started_at")} AS date, r.duration_sec,
              (SELECT json_agg(json_build_object('id', c.id, 'name', c.name) ORDER BY c.name, c.id)
                 FROM mm.recording_companies rc
                 JOIN mm.companies c ON c.id = rc.company_id
                WHERE rc.recording_id = vm.recording_id) AS clients
         FROM vm
         JOIN mm.recordings r ON r.id = vm.recording_id
        WHERE EXISTS (SELECT 1 FROM mm.recording_companies rc WHERE rc.recording_id = vm.recording_id)
        ORDER BY r.started_at DESC NULLS LAST, vm.meeting_id DESC`,
      params,
    );

    const peopleRes = await db.query<{
      meeting_id: string;
      display_name: string;
      email: string | null;
      employee_id: string | null;
      employee_name: string | null;
      contact_id: string | null;
      contact_name: string | null;
      contact_company: string | null;
      is_candidate: boolean;
    }>(
      `WITH ${VM}
       SELECT vm.meeting_id, p.display_name, p.email,
              e.id AS employee_id, e.full_name AS employee_name,
              k.id AS contact_id, k.full_name AS contact_name, k.company_id AS contact_company,
              p.candidate_id IS NOT NULL AS is_candidate
         FROM vm
         JOIN mm.participants p ON p.recording_id = vm.recording_id
         LEFT JOIN mm.employees e ON e.id = p.employee_id
         LEFT JOIN mm.contacts k ON k.id = p.contact_id
        WHERE EXISTS (SELECT 1 FROM mm.recording_companies rc WHERE rc.recording_id = vm.recording_id)
        ORDER BY vm.meeting_id, p.id`,
      params,
    );

    const companiesRes = await db.query<{
      id: string;
      name: string;
      alt_names: string[];
      email_domains: string[];
      owner_id: string | null;
      owner_name: string | null;
      removed_on: string | null;
    }>(
      `SELECT c.id, c.name, c.alt_names, c.email_domains,
              o.id AS owner_id, o.full_name AS owner_name,
              ${BERLIN_DATE("c.removed_at")} AS removed_on
         FROM mm.companies c
         LEFT JOIN mm.employees o ON o.id = c.owner_employee_id
        ORDER BY c.id`,
    );

    // Full names of employees and contacts, for participants without a link.
    const employeesRes = await db.query<{ id: string; name: string }>(
      "SELECT id, full_name AS name FROM mm.employees",
    );
    const contactsRes = await db.query<{ id: string; name: string; company_id: string }>(
      "SELECT id, full_name AS name, company_id FROM mm.contacts",
    );

    const employeesByName = new Map<string, { id: number; name: string }[]>();
    for (const e of employeesRes.rows) {
      const list = employeesByName.get(e.name.toLowerCase()) ?? [];
      list.push({ id: Number(e.id), name: e.name });
      employeesByName.set(e.name.toLowerCase(), list);
    }
    const contactsByName = new Map<string, { id: number; name: string; companyId: number }[]>();
    for (const k of contactsRes.rows) {
      const list = contactsByName.get(k.name.toLowerCase()) ?? [];
      list.push({ id: Number(k.id), name: k.name, companyId: Number(k.company_id) });
      contactsByName.set(k.name.toLowerCase(), list);
    }
    const domainCompany = new Map<string, number>();
    for (const c of companiesRes.rows) {
      for (const d of c.email_domains ?? []) if (!domainCompany.has(d)) domainCompany.set(d, Number(c.id));
    }

    const people = new Map<number, MeetingPeople>();
    for (const p of peopleRes.rows) {
      const meetingId = Number(p.meeting_id);
      const entry = people.get(meetingId) ?? { named: [], unnamed: 0, unnamedPlace: null };
      people.set(meetingId, entry);
      const add = (person: MeetingPerson) => {
        if (!entry.named.some((x) => x.key === person.key)) entry.named.push(person);
      };
      if (p.employee_id) {
        add({ name: p.employee_name ?? p.display_name, side: "us", companyId: null, key: `employee:${p.employee_id}` });
        continue;
      }
      if (p.contact_id) {
        add({ name: p.contact_name ?? p.display_name, side: "client", companyId: Number(p.contact_company), key: `contact:${p.contact_id}` });
        continue;
      }
      const domain = p.email ? p.email.split("@")[1] : undefined;
      const byDomain = !p.is_candidate && domain ? domainCompany.get(domain) : undefined;
      if (byDomain !== undefined) {
        add({ name: p.display_name, side: "client", companyId: byDomain, key: `email:${p.email}` });
        continue;
      }
      if (!p.is_candidate && UNNAMED.test(p.display_name)) {
        const place = PLACE.exec(p.display_name)?.[1]?.trim() ?? null;
        entry.unnamedPlace = entry.unnamed === 0 ? place : entry.unnamedPlace === place ? place : null;
        entry.unnamed++;
        continue;
      }
      const plain = stripNote(p.display_name).toLowerCase();
      const employees = p.is_candidate ? [] : (employeesByName.get(plain) ?? []);
      const contacts = p.is_candidate ? [] : (contactsByName.get(plain) ?? []);
      const contactCompanies = new Set(contacts.map((k) => k.companyId));
      if (employees.length === 1 && contacts.length === 0) {
        add({ name: employees[0].name, side: "us", companyId: null, key: `employee:${employees[0].id}` });
      } else if (employees.length === 0 && contacts.length > 0 && contactCompanies.size === 1) {
        const k = contacts[0];
        add({ name: k.name, side: "client", companyId: k.companyId, key: contacts.length === 1 ? `contact:${k.id}` : `name:${plain}` });
      } else {
        add({ name: p.display_name, side: "other", companyId: null, key: p.email ? `email:${p.email}` : `name:${plain}` });
      }
    }

    const meetings: SalesMeeting[] = meetingsRes.rows.map((m) => ({
      id: Number(m.meeting_id),
      recordingId: Number(m.recording_id),
      recordingIds: m.recording_ids.map(Number),
      title: m.title ?? "Untitled meeting",
      date: m.date,
      durationSec: m.duration_sec,
      clients: (m.clients ?? []).map((c) => ({ id: Number(c.id), name: c.name })),
      people: people.get(Number(m.meeting_id)) ?? { named: [], unnamed: 0, unnamedPlace: null },
    }));

    const used = new Set(meetings.flatMap((m) => m.clients.map((c) => c.id)));
    const companies = new Map<number, SalesCompany>();
    for (const c of companiesRes.rows) {
      if (!used.has(Number(c.id))) continue;
      companies.set(Number(c.id), {
        id: Number(c.id),
        name: c.name,
        altNames: c.alt_names ?? [],
        owner: c.owner_id ? { id: Number(c.owner_id), name: c.owner_name ?? "" } : null,
        removedOn: c.removed_on,
      });
    }

    return { person, meetings, companies };
  });
}

// ---------------------------------------------------------------------------
// Customer statements: commitments, prices, topics

export type CustomerStatement = {
  id: number;
  meetingId: number;
  date: string | null;
  seq: number;
  speaker: string | null;
  gist: string;
  topicKeys: string[];
  topicNames: string[];
};

/**
 * Fresh statements with topics from the client's visible meetings (via the
 * shown recording); newest meetings first, latest statements first within one.
 */
export async function loadCustomerStatements(personId: number, companyId: number): Promise<CustomerStatement[]> {
  return withChatDb(async (db) => {
    const res = await db.query<{
      id: string;
      meeting_id: string;
      date: string | null;
      seq: number;
      speaker: string | null;
      gist: string;
      topic_keys: string[];
      topic_names: string[];
    }>(
      `WITH ${VM},
       mine AS (
         SELECT vm.meeting_id, vm.recording_id, r.started_at
           FROM vm
           JOIN mm.recordings r ON r.id = vm.recording_id
           JOIN mm.recording_companies rc ON rc.recording_id = vm.recording_id AND rc.company_id = $2::bigint),
       cur AS (
         SELECT t.recording_id, ${turnsHashSql("t")} AS turns_hash
           FROM mm.turns t
          WHERE t.recording_id IN (SELECT recording_id FROM mine)
          GROUP BY t.recording_id)
       SELECT s.id, mine.meeting_id, ${BERLIN_DATE("mine.started_at")} AS date,
              s.first_turn_seq AS seq,
              (SELECT t.speaker_name FROM mm.turns t
                WHERE t.recording_id = s.recording_id AND t.seq = s.first_turn_seq) AS speaker,
              s.gist,
              array_agg(tp.key ORDER BY tp.key) AS topic_keys,
              array_agg(tp.name ORDER BY tp.key) AS topic_names
         FROM mine
         JOIN cur ON cur.recording_id = mine.recording_id
         JOIN mm.statements s ON s.recording_id = mine.recording_id AND s.turns_hash = cur.turns_hash
         JOIN mm.statement_topics st ON st.statement_id = s.id
         JOIN mm.topics tp ON tp.id = st.topic_id
        GROUP BY s.id, mine.meeting_id, mine.started_at
        ORDER BY mine.started_at DESC NULLS LAST, mine.meeting_id DESC, s.first_turn_seq DESC, s.id DESC`,
      [personId, companyId],
    );
    return res.rows.map((r) => ({
      id: Number(r.id),
      meetingId: Number(r.meeting_id),
      date: r.date,
      seq: r.seq,
      speaker: r.speaker,
      gist: r.gist,
      topicKeys: r.topic_keys,
      topicNames: r.topic_names,
    }));
  });
}
