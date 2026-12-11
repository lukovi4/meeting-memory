// Lookups in the company's lists (schema mm): a person by email, a company by
// domain. Emails are stored lowercase and inputs are normalized the same way,
// so case does not matter. Removed rows are returned too, since they still
// identify older meetings; the caller decides what to do via removed_at.

import type { ClientBase } from "pg";

import { normalizeEmail } from "./world";

export type PersonMatch = {
  kind: "employee" | "contact" | "candidate";
  id: number;
  fullName: string;
  email: string | null;
  /** "email": primary address; "alt_email": an employee's alternative address. */
  matchedBy: "email" | "alt_email";
  removedAt: Date | null;
  /** The contact's company; null for employees and candidates. */
  companyId: number | null;
};

/** All list rows with this address: employee, client contact, candidate. */
export async function findPeopleByEmail(db: ClientBase, address: string): Promise<PersonMatch[]> {
  const email = normalizeEmail(address);
  if (email === null) return [];
  const res = await db.query<{
    kind: PersonMatch["kind"];
    id: string;
    full_name: string;
    email: string | null;
    matched_by: PersonMatch["matchedBy"];
    removed_at: Date | null;
    company_id: string | null;
  }>(
    `SELECT 'employee' AS kind, id, full_name, email,
            CASE WHEN email = $1 THEN 'email' ELSE 'alt_email' END AS matched_by,
            removed_at, NULL::bigint AS company_id
       FROM mm.employees WHERE email = $1 OR $1 = ANY(alt_emails)
     UNION ALL
     SELECT 'contact', id, full_name, email, 'email', removed_at, company_id
       FROM mm.contacts WHERE email = $1
     UNION ALL
     SELECT 'candidate', id, full_name, email, 'email', removed_at, NULL
       FROM mm.candidates WHERE email = $1
     ORDER BY 1, 2`,
    [email],
  );
  return res.rows.map((r) => ({
    kind: r.kind,
    id: Number(r.id),
    fullName: r.full_name,
    email: r.email,
    matchedBy: r.matched_by,
    removedAt: r.removed_at,
    companyId: r.company_id === null ? null : Number(r.company_id),
  }));
}

/** Lowercase domain of an email address, or the domain itself. */
export function emailDomain(addressOrDomain: string): string | null {
  const s = normalizeEmail(addressOrDomain);
  if (s === null) return null;
  const at = s.lastIndexOf("@");
  const domain = at >= 0 ? s.slice(at + 1) : s;
  return domain === "" ? null : domain;
}

export type CompanyMatch = { id: number; name: string; removedAt: Date | null };

/**
 * Companies with this email domain. Public domains from the
 * public_email_domains setting never match a company.
 */
export async function findCompaniesByEmailDomain(
  db: ClientBase,
  addressOrDomain: string,
): Promise<CompanyMatch[]> {
  const domain = emailDomain(addressOrDomain);
  if (domain === null) return [];
  const res = await db.query<{ id: string; name: string; removed_at: Date | null }>(
    `SELECT c.id, c.name, c.removed_at
       FROM mm.companies c
      WHERE $1 = ANY(c.email_domains)
        AND NOT EXISTS (
              SELECT 1 FROM mm.settings s
               WHERE s.key = 'public_email_domains'
                 AND $1 = ANY(string_to_array(s.value, ',')))
      ORDER BY c.id`,
    [domain],
  );
  return res.rows.map((r) => ({ id: Number(r.id), name: r.name, removedAt: r.removed_at }));
}

/** A rule setting's value, or null when it is not set. */
export async function readSetting(db: ClientBase, key: string): Promise<string | null> {
  const res = await db.query<{ value: string }>("SELECT value FROM mm.settings WHERE key = $1", [
    key,
  ]);
  return res.rows[0]?.value ?? null;
}
