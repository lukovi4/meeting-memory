// Loads everything the access rules need from the database (schema mm): rule
// settings, the company's lists, recordings with participants, stored access
// and questions to people.

import type { ClientBase } from "pg";

export type Settings = {
  /** Group whose members are protected (rule 1). */
  protectedGroup: string;
  /** Group that counts as sales (rule 3). */
  salesGroup: string;
  /** Open interviews to the vacancy's hiring team rather than to all hiring teams. */
  useVacancy: boolean;
  /** Public email domains, never treated as a client's domain. */
  publicDomains: Set<string>;
};

export type EmployeeRow = {
  id: number;
  email: string;
  fullName: string;
  removedAt: Date | null;
  groups: Set<string>;
};

export type CompanyRow = {
  id: number;
  /** Main name followed by alternative names. */
  names: string[];
  domains: string[];
  ownerEmployeeId: number | null;
  removedAt: Date | null;
};

export type ContactRow = {
  id: number;
  companyId: number;
  fullName: string;
  removedAt: Date | null;
};

export type CandidateRow = { id: number; fullName: string; removedAt: Date | null };

export type ApplicationRow = {
  id: number;
  candidateId: number;
  vacancyId: number;
  appliedAt: Date | null;
  closedAt: Date | null;
  removedAt: Date | null;
};

export type Lists = {
  settings: Settings;
  employees: Map<number, EmployeeRow>;
  companies: Map<number, CompanyRow>;
  contacts: Map<number, ContactRow>;
  candidates: Map<number, CandidateRow>;
  applicationsByCandidate: Map<number, ApplicationRow[]>;
  /** Hiring team: vacancy -> employees. */
  hiringTeam: Map<number, Set<number>>;
  /** Everyone on at least one vacancy's hiring team. */
  anyHiringTeam: Set<number>;
  /** Suspicious settings, e.g. a configured group with no members. */
  warnings: string[];
};

export type ParticipantRow = {
  id: number;
  displayName: string;
  email: string | null;
  source: "list" | "transcript";
  employeeId: number | null;
  contactId: number | null;
  candidateId: number | null;
};

export type RecordingRow = {
  id: number;
  title: string | null;
  organizerEmployeeId: number | null;
  startedAt: Date | null;
  participants: ParticipantRow[];
};

export type GroupGrant = { groupName: string | null; vacancyId: number | null };
export type CompanyLink = {
  companyId: number;
  matchedBy: "contact_email" | "email_domain" | "answer";
};

export type QuestionRow = {
  id: number;
  kind: string;
  companyId: number | null;
  candidateId: number | null;
  vacancyId: number | null;
  askedEmployeeId: number;
  answer: string | null;
};

/** What is already stored for a recording: access, groups, client links, access questions. */
export type StoredAccess = {
  ruleNo: number | null;
  baseAudience: string | null;
  rulesVersion: string | null;
  groups: GroupGrant[];
  companies: CompanyLink[];
  questions: QuestionRow[];
};

/** Access question kinds; duplicate questions (is_same_meeting) belong to dedup. */
export const ACCESS_QUESTION_KINDS = [
  "is_client_meeting",
  "is_interview",
  "is_interview_for_vacancy",
  "open_to_sales",
  "open_to_hiring_team",
] as const;
export type AccessQuestionKind = (typeof ACCESS_QUESTION_KINDS)[number];

const num = (v: string | number | null): number | null => (v === null ? null : Number(v));

async function readSettings(db: ClientBase): Promise<Settings> {
  const res = await db.query<{ key: string; value: string }>("SELECT key, value FROM mm.settings");
  const map = new Map(res.rows.map((r) => [r.key, r.value.trim()]));
  const need = (key: string): string => {
    const v = map.get(key);
    // Without these, rules 1 and 3 would silently stop working; failing is safer.
    if (!v) throw new Error(`mm.settings has no ${key}: access cannot be computed`);
    return v;
  };
  const useVacancy = (map.get("use_vacancy") ?? "true").toLowerCase();
  if (useVacancy !== "true" && useVacancy !== "false") {
    throw new Error(`use_vacancy must be "true" or "false", got "${useVacancy}"`);
  }
  return {
    protectedGroup: need("protected_group"),
    salesGroup: need("sales_group"),
    useVacancy: useVacancy === "true",
    publicDomains: new Set(
      (map.get("public_email_domains") ?? "")
        .split(",")
        .map((d) => d.trim().toLowerCase())
        .filter(Boolean),
    ),
  };
}

export async function loadLists(db: ClientBase): Promise<Lists> {
  const settings = await readSettings(db);
  const warnings: string[] = [];

  const emp = await db.query<{
    id: string;
    email: string;
    full_name: string;
    removed_at: Date | null;
    groups: string[] | null;
  }>(
    `SELECT e.id, e.email, e.full_name, e.removed_at,
            array_agg(g.group_name) FILTER (WHERE g.group_name IS NOT NULL) AS groups
       FROM mm.employees e
       LEFT JOIN mm.employee_groups g ON g.employee_id = e.id
      GROUP BY e.id`,
  );
  const employees = new Map<number, EmployeeRow>();
  for (const r of emp.rows) {
    employees.set(Number(r.id), {
      id: Number(r.id),
      email: r.email,
      fullName: r.full_name,
      removedAt: r.removed_at,
      groups: new Set(r.groups ?? []),
    });
  }
  for (const [label, group] of [
    ["protected group", settings.protectedGroup],
    ["sales group", settings.salesGroup],
  ] as const) {
    if (![...employees.values()].some((e) => e.groups.has(group))) {
      warnings.push(`${label} "${group}" is configured but has no employees`);
    }
  }

  const comp = await db.query<{
    id: string;
    name: string;
    alt_names: string[];
    email_domains: string[];
    owner_employee_id: string | null;
    removed_at: Date | null;
  }>("SELECT id, name, alt_names, email_domains, owner_employee_id, removed_at FROM mm.companies");
  const companies = new Map<number, CompanyRow>();
  for (const r of comp.rows) {
    companies.set(Number(r.id), {
      id: Number(r.id),
      names: [r.name, ...r.alt_names],
      domains: r.email_domains.map((d) => d.toLowerCase()),
      ownerEmployeeId: num(r.owner_employee_id),
      removedAt: r.removed_at,
    });
  }

  const con = await db.query<{
    id: string;
    company_id: string;
    full_name: string;
    removed_at: Date | null;
  }>("SELECT id, company_id, full_name, removed_at FROM mm.contacts");
  const contacts = new Map<number, ContactRow>();
  for (const r of con.rows) {
    contacts.set(Number(r.id), {
      id: Number(r.id),
      companyId: Number(r.company_id),
      fullName: r.full_name,
      removedAt: r.removed_at,
    });
  }

  const cand = await db.query<{ id: string; full_name: string; removed_at: Date | null }>(
    "SELECT id, full_name, removed_at FROM mm.candidates",
  );
  const candidates = new Map<number, CandidateRow>();
  for (const r of cand.rows) {
    candidates.set(Number(r.id), {
      id: Number(r.id),
      fullName: r.full_name,
      removedAt: r.removed_at,
    });
  }

  const apps = await db.query<{
    id: string;
    candidate_id: string;
    vacancy_id: string;
    applied_at: Date | null;
    closed_at: Date | null;
    removed_at: Date | null;
  }>(
    `SELECT id, candidate_id, vacancy_id, applied_at, closed_at, removed_at
       FROM mm.applications ORDER BY id`,
  );
  const applicationsByCandidate = new Map<number, ApplicationRow[]>();
  for (const r of apps.rows) {
    const a: ApplicationRow = {
      id: Number(r.id),
      candidateId: Number(r.candidate_id),
      vacancyId: Number(r.vacancy_id),
      appliedAt: r.applied_at,
      closedAt: r.closed_at,
      removedAt: r.removed_at,
    };
    const list = applicationsByCandidate.get(a.candidateId) ?? [];
    list.push(a);
    applicationsByCandidate.set(a.candidateId, list);
  }

  const team = await db.query<{ vacancy_id: string; employee_id: string }>(
    "SELECT vacancy_id, employee_id FROM mm.hiring_team",
  );
  const hiringTeam = new Map<number, Set<number>>();
  const anyHiringTeam = new Set<number>();
  for (const r of team.rows) {
    const v = Number(r.vacancy_id);
    const set = hiringTeam.get(v) ?? new Set<number>();
    set.add(Number(r.employee_id));
    hiringTeam.set(v, set);
    anyHiringTeam.add(Number(r.employee_id));
  }

  return {
    settings,
    employees,
    companies,
    contacts,
    candidates,
    applicationsByCandidate,
    hiringTeam,
    anyHiringTeam,
    warnings,
  };
}

/** Recordings with participants; all recordings when no ids are given. */
export async function loadRecordings(
  db: ClientBase,
  recordingIds?: number[],
): Promise<RecordingRow[]> {
  const filter = recordingIds ? "WHERE r.id = ANY($1::bigint[])" : "";
  const params = recordingIds ? [recordingIds] : [];
  const recs = await db.query<{
    id: string;
    title: string | null;
    organizer_employee_id: string | null;
    started_at: Date | null;
  }>(
    `SELECT r.id, r.title, r.organizer_employee_id, r.started_at
       FROM mm.recordings r ${filter} ORDER BY r.id`,
    params,
  );
  const parts = await db.query<{
    id: string;
    recording_id: string;
    display_name: string;
    email: string | null;
    source: "list" | "transcript";
    employee_id: string | null;
    contact_id: string | null;
    candidate_id: string | null;
  }>(
    `SELECT p.id, p.recording_id, p.display_name, p.email, p.source,
            p.employee_id, p.contact_id, p.candidate_id
       FROM mm.participants p
       ${recordingIds ? "WHERE p.recording_id = ANY($1::bigint[])" : ""}
      ORDER BY p.recording_id, p.id`,
    params,
  );
  const byRec = new Map<number, ParticipantRow[]>();
  for (const p of parts.rows) {
    const rid = Number(p.recording_id);
    const list = byRec.get(rid) ?? [];
    list.push({
      id: Number(p.id),
      displayName: p.display_name,
      email: p.email,
      source: p.source,
      employeeId: num(p.employee_id),
      contactId: num(p.contact_id),
      candidateId: num(p.candidate_id),
    });
    byRec.set(rid, list);
  }
  return recs.rows.map((r) => ({
    id: Number(r.id),
    title: r.title,
    organizerEmployeeId: num(r.organizer_employee_id),
    startedAt: r.started_at,
    participants: byRec.get(Number(r.id)) ?? [],
  }));
}

/** Stored access, groups, client links and access questions per recording. */
export async function loadStored(
  db: ClientBase,
  recordingIds: number[],
): Promise<Map<number, StoredAccess>> {
  const out = new Map<number, StoredAccess>();
  for (const id of recordingIds) {
    out.set(id, {
      ruleNo: null,
      baseAudience: null,
      rulesVersion: null,
      groups: [],
      companies: [],
      questions: [],
    });
  }
  const ids = [recordingIds];
  const acc = await db.query<{
    recording_id: string;
    rule_no: number;
    base_audience: string;
    rules_version: string;
  }>(
    `SELECT recording_id, rule_no, base_audience, rules_version
       FROM mm.recording_access WHERE recording_id = ANY($1::bigint[])`,
    ids,
  );
  for (const r of acc.rows) {
    const s = out.get(Number(r.recording_id));
    if (!s) continue;
    s.ruleNo = r.rule_no;
    s.baseAudience = r.base_audience;
    s.rulesVersion = r.rules_version;
  }
  const grp = await db.query<{
    recording_id: string;
    group_name: string | null;
    vacancy_id: string | null;
  }>(
    `SELECT recording_id, group_name, vacancy_id FROM mm.recording_groups
      WHERE recording_id = ANY($1::bigint[]) ORDER BY id`,
    ids,
  );
  for (const r of grp.rows) {
    out.get(Number(r.recording_id))?.groups.push({
      groupName: r.group_name,
      vacancyId: num(r.vacancy_id),
    });
  }
  const cmp = await db.query<{ recording_id: string; company_id: string; matched_by: string }>(
    `SELECT recording_id, company_id, matched_by FROM mm.recording_companies
      WHERE recording_id = ANY($1::bigint[]) ORDER BY company_id`,
    ids,
  );
  for (const r of cmp.rows) {
    out.get(Number(r.recording_id))?.companies.push({
      companyId: Number(r.company_id),
      matchedBy: r.matched_by as CompanyLink["matchedBy"],
    });
  }
  const q = await db.query<{
    id: string;
    recording_id: string;
    kind: string;
    company_id: string | null;
    candidate_id: string | null;
    vacancy_id: string | null;
    asked_employee_id: string;
    answer: string | null;
  }>(
    `SELECT id, recording_id, kind, company_id, candidate_id, vacancy_id, asked_employee_id, answer
       FROM mm.questions
      WHERE recording_id = ANY($1::bigint[]) AND kind = ANY($2::text[])
      ORDER BY id`,
    [recordingIds, [...ACCESS_QUESTION_KINDS]],
  );
  for (const r of q.rows) {
    out.get(Number(r.recording_id))?.questions.push({
      id: Number(r.id),
      kind: r.kind,
      companyId: num(r.company_id),
      candidateId: num(r.candidate_id),
      vacancyId: num(r.vacancy_id),
      askedEmployeeId: Number(r.asked_employee_id),
      answer: r.answer,
    });
  }
  return out;
}
