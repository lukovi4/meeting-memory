// The four access rules and client linking, in plain code (no models).
// Input: a recording with its participants and the lists from the database.
// Output: which rule fired, the base audience, the groups it is open to, the
// linked clients and the questions to ask people.
//
// Principles:
// - only an exact signal opens access: an email found in a list;
// - a name can only close a recording or raise a question to a person;
// - any doubt resolves to "not shown".
//
// Removed list rows still identify people in meetings held before the removal
// and are ignored for later meetings; a recording without a time counts as old.

import {
  type AccessQuestionKind,
  type ApplicationRow,
  type CandidateRow,
  type CompanyLink,
  type EmployeeRow,
  type GroupGrant,
  type Lists,
  type ParticipantRow,
  type RecordingRow,
  type StoredAccess,
} from "./lists";
import { containsName, namesSimilar, words } from "./names";

/** Bump together with the rules code: every recording is then recomputed. */
export const RULES_VERSION = "design-4/2026-12-09";

/** Special recording group: all hiring teams (used when the "use vacancy" setting is off). */
export const HIRING_TEAM_GROUP = "hiring_team";

export type BaseAudience = "participants" | "organizer";

export type QuestionNeed = {
  kind: AccessQuestionKind;
  companyId: number | null;
  candidateId: number | null;
  vacancyId: number | null;
  askedEmployeeId: number;
};

export type Decision = {
  ruleNo: 1 | 2 | 3 | 4;
  baseAudience: BaseAudience;
  groups: GroupGrant[];
  companies: CompanyLink[];
  /** Questions the recording needs now (already asked ones are not asked again). */
  questions: QuestionNeed[];
  /** Rule 1 or 2 kept from a previous run although the current lists would decide otherwise. */
  locked: boolean;
  /** Plain-language explanation. */
  why: string[];
};

export function questionKey(q: {
  kind: string;
  companyId: number | null;
  candidateId: number | null;
  vacancyId: number | null;
  askedEmployeeId: number;
}): string {
  return [q.kind, q.companyId ?? "", q.candidateId ?? "", q.vacancyId ?? "", q.askedEmployeeId].join("|");
}

type Answer = "yes" | "no" | "pending";

/**
 * Combined answer of several people to one question: any "no" wins, then any
 * "yes", otherwise pending. Errs toward "not shown".
 */
function verdict(answers: (string | null | undefined)[]): Answer {
  if (answers.includes("no")) return "no";
  if (answers.includes("yes")) return "yes";
  return "pending";
}

/** A list row applies to a meeting unless removed before it; an undated recording counts as old. */
function usable(removedAt: Date | null, at: Date | null): boolean {
  return removedAt === null || at === null || at.getTime() < removedAt.getTime();
}

type Ctx = {
  rec: RecordingRow;
  lists: Lists;
  at: Date | null;
  hasList: boolean;
  base: BaseAudience;
  /** Distinct participants (by email, or by display name when there is none). */
  people: ParticipantRow[];
  /** Employees matched by email whose list row applies to this meeting. */
  ours: EmployeeRow[];
  /** Those still employed: only they see the recording and get questions. */
  activeOurs: EmployeeRow[];
  /** The organizer, if matched and still employed. */
  organizer: EmployeeRow | null;
  /** Participants without an email: only their names are matched against lists. */
  nameless: ParticipantRow[];
  answers: Map<string, string | null>;
};

function employeeOf(ctx: Ctx, p: ParticipantRow): EmployeeRow | null {
  if (p.employeeId === null) return null;
  const e = ctx.lists.employees.get(p.employeeId);
  return e && usable(e.removedAt, ctx.at) ? e : null;
}

const isProtected = (ctx: Ctx, e: EmployeeRow) => e.groups.has(ctx.lists.settings.protectedGroup);
const isSales = (ctx: Ctx, e: EmployeeRow) => e.groups.has(ctx.lists.settings.salesGroup);
/** A protected person can be asked only while employed and still in the protected group. */
const canAskProtected = (ctx: Ctx, e: EmployeeRow) => e.removedAt === null && isProtected(ctx, e);

function buildCtx(rec: RecordingRow, lists: Lists, stored: StoredAccess): Ctx {
  const at = rec.startedAt;
  const hasList = rec.participants.some((p) => p.source === "list");
  const seen = new Set<string>();
  const people: ParticipantRow[] = [];
  for (const p of rec.participants) {
    const key = p.email ?? `name:${words(p.displayName).join(" ")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    people.push(p);
  }
  const ctx: Ctx = {
    rec,
    lists,
    at,
    hasList,
    base: hasList ? "participants" : "organizer",
    people,
    ours: [],
    activeOurs: [],
    organizer: null,
    nameless: people.filter((p) => p.email === null),
    answers: new Map(stored.questions.map((q) => [questionKey(q), q.answer])),
  };
  const ours = new Map<number, EmployeeRow>();
  for (const p of people) {
    const e = employeeOf(ctx, p);
    if (e) ours.set(e.id, e);
  }
  ctx.ours = [...ours.values()];
  ctx.activeOurs = ctx.ours.filter((e) => e.removedAt === null);
  const org =
    rec.organizerEmployeeId === null ? undefined : lists.employees.get(rec.organizerEmployeeId);
  ctx.organizer = org && org.removedAt === null ? org : null;
  return ctx;
}

const nameOf = (e: EmployeeRow) => e.fullName;
const list = (xs: string[]) => (xs.length ? xs.join(", ") : "—");

/**
 * Who gets a question by default: the organizer if matched by email among the
 * participants, otherwise all employees matched by email. Without a participant
 * list, the organizer.
 */
function defaultAskers(ctx: Ctx): EmployeeRow[] {
  const org = ctx.organizer;
  if (!ctx.hasList) return org ? [org] : [];
  if (org && ctx.activeOurs.some((e) => e.id === org.id)) return [org];
  return ctx.activeOurs;
}

/** Client companies for a participant's email: a CRM contact or a company domain. */
function clientCompaniesOf(
  ctx: Ctx,
  p: ParticipantRow,
): { companyId: number; by: "contact_email" | "email_domain" }[] {
  if (p.email === null || p.employeeId !== null) return [];
  const { contacts, companies, settings } = ctx.lists;
  if (p.contactId !== null) {
    const c = contacts.get(p.contactId);
    const co = c ? companies.get(c.companyId) : undefined;
    if (c && co && usable(c.removedAt, ctx.at) && usable(co.removedAt, ctx.at)) {
      return [{ companyId: co.id, by: "contact_email" }];
    }
  }
  const domain = p.email.slice(p.email.lastIndexOf("@") + 1);
  if (domain === "" || settings.publicDomains.has(domain)) return [];
  const out: { companyId: number; by: "email_domain" }[] = [];
  for (const co of companies.values()) {
    if (co.domains.includes(domain) && usable(co.removedAt, ctx.at)) {
      out.push({ companyId: co.id, by: "email_domain" });
    }
  }
  return out;
}

type FoundCandidate = { cand: CandidateRow; apps: ApplicationRow[] };

function usableApps(ctx: Ctx, candidateId: number): ApplicationRow[] {
  return (ctx.lists.applicationsByCandidate.get(candidateId) ?? []).filter((a) =>
    usable(a.removedAt, ctx.at),
  );
}

/** Candidate by participant email; without applications rule 2 does not fire. */
function candidateOf(ctx: Ctx, p: ParticipantRow): FoundCandidate | null {
  if (p.candidateId === null) return null;
  const cand = ctx.lists.candidates.get(p.candidateId);
  if (!cand || !usable(cand.removedAt, ctx.at)) return null;
  const apps = usableApps(ctx, cand.id);
  return apps.length ? { cand, apps } : null;
}

/** Whether the application was active at the meeting time; no applied date means unknown. */
function activeAt(a: ApplicationRow, at: Date): "yes" | "no" | "unknown" {
  if (a.appliedAt === null) return "unknown";
  if (at.getTime() < a.appliedAt.getTime()) return "no";
  if (a.closedAt !== null && at.getTime() > a.closedAt.getTime()) return "no";
  return "yes";
}

/**
 * Interview vacancy from applications: a single vacancy is taken as is (dates
 * not checked); with several, the one active at the meeting time. Two active,
 * none, unknown, or no meeting date: ambiguous, so ask about each vacancy.
 */
function chooseVacancy(
  apps: ApplicationRow[],
  at: Date | null,
): { vacancyId: number } | { ambiguous: number[] } {
  const all = [...new Set(apps.map((a) => a.vacancyId))];
  if (all.length === 1) return { vacancyId: all[0] };
  if (at === null) return { ambiguous: all };
  const states = apps.map((a) => ({ v: a.vacancyId, s: activeAt(a, at) }));
  const active = [...new Set(states.filter((x) => x.s === "yes").map((x) => x.v))];
  if (active.length === 1 && !states.some((x) => x.s === "unknown")) return { vacancyId: active[0] };
  return { ambiguous: all };
}

function vacanciesToAsk(ctx: Ctx, c: FoundCandidate): (number | null)[] {
  if (!ctx.lists.settings.useVacancy) return [null];
  const r = chooseVacancy(c.apps, ctx.at);
  return "vacancyId" in r ? [r.vacancyId] : r.ambiguous;
}

function hiringGroup(vacancyId: number | null): GroupGrant {
  return vacancyId === null
    ? { groupName: HIRING_TEAM_GROUP, vacancyId: null }
    : { groupName: null, vacancyId };
}

type Draft = Omit<Decision, "companies" | "locked"> & { answerCompanies: number[] };

function decision(
  ctx: Ctx,
  ruleNo: Decision["ruleNo"],
  groups: GroupGrant[],
  questions: QuestionNeed[],
  why: string[],
  answerCompanies: number[] = [],
): Draft {
  return { ruleNo, baseAudience: ctx.base, groups, questions, why, answerCompanies };
}

function ask(
  ctx: Ctx,
  out: QuestionNeed[],
  kind: AccessQuestionKind,
  about: { companyId?: number | null; candidateId?: number | null; vacancyId?: number | null },
  askers: EmployeeRow[],
): Answer {
  const answers: (string | null | undefined)[] = [];
  for (const a of askers) {
    const q: QuestionNeed = {
      kind,
      companyId: about.companyId ?? null,
      candidateId: about.candidateId ?? null,
      vacancyId: about.vacancyId ?? null,
      askedEmployeeId: a.id,
    };
    out.push(q);
    answers.push(ctx.answers.get(questionKey(q)));
  }
  return verdict(answers);
}

// ───────── Rule 1. Protected people ─────────

function rule1(ctx: Ctx): Draft | null {
  if (ctx.people.length !== 2) return null;
  const { employees, settings } = ctx.lists;
  const byEmail = ctx.people.filter((p) => {
    const e = employeeOf(ctx, p);
    return e !== null && isProtected(ctx, e);
  });
  const protectedPeople = [...employees.values()].filter(
    (e) => isProtected(ctx, e) && usable(e.removedAt, ctx.at),
  );
  const byName = ctx.nameless.filter((p) =>
    protectedPeople.some((e) => namesSimilar(p.displayName, e.fullName)),
  );
  if (byEmail.length === 0 && byName.length === 0) return null;

  const why = [
    byEmail.length
      ? `rule 1: two participants; ${list(byEmail.map((p) => nameOf(employeeOf(ctx, p) as EmployeeRow)))} has the email of an employee in group "${settings.protectedGroup}"`
      : `rule 1: two participants; "${list(byName.map((p) => p.displayName))}" has no email and the name resembles a protected person: closed without a question`,
  ];
  const questions: QuestionNeed[] = [];
  for (const p of byEmail) {
    const e = employeeOf(ctx, p) as EmployeeRow;
    const other = ctx.people.find((x) => x !== p) as ParticipantRow;
    if (other.email === null || employeeOf(ctx, other) !== null) continue;
    if (!canAskProtected(ctx, e)) {
      why.push(`${nameOf(e)} has left or is no longer in the protected group: no question asked`);
      continue;
    }
    const cand = candidateOf(ctx, other);
    if (cand) {
      for (const v of vacanciesToAsk(ctx, cand)) {
        ask(ctx, questions, "open_to_hiring_team", { candidateId: cand.cand.id, vacancyId: v }, [e]);
      }
      why.push(`the other participant is a candidate: ${nameOf(e)} is asked "Open the recording to the hiring team?"`);
      continue;
    }
    const clients = clientCompaniesOf(ctx, other);
    if (clients.length) {
      const companyId = Math.min(...clients.map((c) => c.companyId));
      ask(ctx, questions, "open_to_sales", { companyId }, [e]);
      why.push(`the other participant is a client: ${nameOf(e)} is asked "Open the recording to sales?"`);
    }
  }
  return decision(ctx, 1, [], questions, why);
}

// ───────── Rule 2. Interviews ─────────

function rule2ByEmail(ctx: Ctx): Draft | null {
  const found = new Map<number, FoundCandidate>();
  for (const p of ctx.people) {
    const c = candidateOf(ctx, p);
    if (c) found.set(c.cand.id, c);
  }
  if (found.size === 0) return null;
  const names = list([...found.values()].map((c) => c.cand.fullName));
  if (!ctx.lists.settings.useVacancy) {
    return decision(ctx, 2, [hiringGroup(null)], [], [
      `rule 2: candidate email (${names}); vacancy not used: open to all hiring teams`,
    ]);
  }
  const questions: QuestionNeed[] = [];
  const vacancies = new Set<number>();
  let unresolved = false;
  const why = [`rule 2: candidate email (${names})`];
  for (const c of found.values()) {
    const r = chooseVacancy(c.apps, ctx.at);
    if ("vacancyId" in r) {
      vacancies.add(r.vacancyId);
      continue;
    }
    const askers = defaultAskers(ctx);
    const confirmed: number[] = [];
    for (const v of r.ambiguous) {
      const a = ask(ctx, questions, "is_interview_for_vacancy", { candidateId: c.cand.id, vacancyId: v }, askers);
      if (a === "yes") confirmed.push(v);
    }
    why.push(
      `${c.cand.fullName}: the vacancy cannot be chosen from applications (${ctx.at ? "two or none were active on the meeting day" : "the recording has no date"}); ` +
        (askers.length
          ? `${list(askers.map(nameOf))} is asked "Is this an interview for this vacancy?"`
          : "nobody to ask"),
    );
    if (confirmed.length === 1) vacancies.add(confirmed[0]);
    else unresolved = true;
  }
  if (vacancies.size === 1 && !unresolved) {
    return decision(ctx, 2, [hiringGroup([...vacancies][0])], questions, why);
  }
  if (vacancies.size > 1) why.push("candidates for different vacancies: open to participants only");
  return decision(ctx, 2, [], questions, why);
}

/**
 * Question by name: no candidate email, a participant's name resembles a
 * candidate, and someone from that vacancy's hiring team attended. Returns a
 * decision (confirmed or still pending), or null when everyone said "no" or
 * there is nobody to ask, so the recording moves on to the next rules.
 */
function rule2ByName(ctx: Ctx, carried: QuestionNeed[]): Draft | null {
  const { candidates, hiringTeam, anyHiringTeam, settings } = ctx.lists;
  const matched = new Map<number, FoundCandidate>();
  for (const p of ctx.nameless) {
    for (const cand of candidates.values()) {
      if (!usable(cand.removedAt, ctx.at) || !namesSimilar(p.displayName, cand.fullName)) continue;
      const apps = usableApps(ctx, cand.id);
      if (apps.length) matched.set(cand.id, { cand, apps });
    }
  }
  if (matched.size === 0) return null;
  // Employees present, matched by email; without a participant list, the organizer.
  const present = ctx.hasList ? ctx.activeOurs : ctx.organizer ? [ctx.organizer] : [];
  const questions: QuestionNeed[] = [];
  const confirmed = new Set<number | null>();
  let pending = false;
  const why: string[] = [];
  for (const c of matched.values()) {
    for (const v of vacanciesToAsk(ctx, c)) {
      const team = v === null || !settings.useVacancy ? anyHiringTeam : (hiringTeam.get(v) ?? new Set());
      const members = present.filter((e) => team.has(e.id));
      if (members.length === 0) continue;
      const a = ask(ctx, questions, "is_interview", { candidateId: c.cand.id, vacancyId: v }, members);
      why.push(
        `no candidate email, a participant's name resembles ${c.cand.fullName}; ${list(members.map(nameOf))} is asked "Is this an interview with the candidate?"`,
      );
      if (a === "yes") confirmed.add(v);
      if (a === "pending") pending = true;
    }
  }
  if (questions.length === 0) return null;
  if (confirmed.size > 0) {
    const groups = confirmed.size === 1 ? [hiringGroup([...confirmed][0])] : [];
    return decision(ctx, 2, groups, questions, [...why, 'answer "yes": open to the hiring team']);
  }
  if (pending) {
    return decision(ctx, 2, [], questions, [...why, "no answer yet: participants only"]);
  }
  carried.push(...questions);
  return null;
}

// ───────── Rule 3. Clients ─────────

function clientAskers(ctx: Ctx, companyId: number): EmployeeRow[] {
  const prot = ctx.activeOurs.filter((e) => isProtected(ctx, e));
  if (prot.length) return prot;
  const owner = ctx.lists.companies.get(companyId)?.ownerEmployeeId ?? null;
  const ownerHere = ctx.activeOurs.find((e) => e.id === owner);
  if (ownerHere) return [ownerHere];
  return defaultAskers(ctx);
}

function rule3(ctx: Ctx, carried: QuestionNeed[]): Draft | null {
  const { companies, contacts, settings } = ctx.lists;
  const exact = new Set<number>();
  for (const p of ctx.people) for (const c of clientCompaniesOf(ctx, p)) exact.add(c.companyId);

  if (exact.size > 0) {
    const prot = ctx.ours.filter((e) => isProtected(ctx, e));
    const sales = ctx.ours.filter((e) => isSales(ctx, e));
    if (prot.length > 0 && sales.length === 0) {
      // Exception: a protected person attended and no salespeople did, so it does not open by itself.
      const askers = prot.filter((e) => canAskProtected(ctx, e));
      const questions: QuestionNeed[] = [];
      const companyId = Math.min(...exact);
      const a = ask(ctx, questions, "open_to_sales", { companyId }, askers);
      const why = [
        `rule 3: client email present, but protected ${list(prot.map(nameOf))} attended without salespeople: not opened automatically`,
        askers.length
          ? `${list(askers.map(nameOf))} is asked "Open the recording to sales?"`
          : "nobody to ask: recording closed",
      ];
      if (askers.length && a === "no") {
        carried.push(...questions);
        return null;
      }
      if (a === "yes") why.push('answer "yes": open to sales via a manual grant');
      return decision(ctx, 3, [], questions, why);
    }
    return decision(ctx, 3, [{ groupName: settings.salesGroup, vacancyId: null }], [], [
      `rule 3: client email (contact or company domain): open to group "${settings.salesGroup}"`,
    ]);
  }

  // No exact signal: a similar name or a company name raises a question.
  const signals = new Map<number, string[]>();
  const add = (companyId: number, reason: string) => {
    const r = signals.get(companyId) ?? [];
    if (!r.includes(reason)) r.push(reason);
    signals.set(companyId, r);
  };
  const live = [...companies.values()].filter((co) => usable(co.removedAt, ctx.at));
  for (const p of ctx.nameless) {
    for (const k of contacts.values()) {
      const co = companies.get(k.companyId);
      if (!co || !usable(k.removedAt, ctx.at) || !usable(co.removedAt, ctx.at)) continue;
      if (namesSimilar(p.displayName, k.fullName)) add(co.id, `"${p.displayName}" resembles contact ${k.fullName}`);
    }
    for (const co of live) {
      if (co.names.some((n) => containsName(p.displayName, n))) add(co.id, `client name in display name "${p.displayName}"`);
    }
  }
  const title = ctx.rec.title;
  if (title) {
    for (const co of live) {
      if (co.names.some((n) => containsName(title, n))) add(co.id, "client name in the meeting title");
    }
  }
  if (signals.size === 0) return null;

  const questions: QuestionNeed[] = [];
  const confirmed: number[] = [];
  let pending = false;
  const why: string[] = [];
  for (const companyId of [...signals.keys()].sort((a, b) => a - b)) {
    const askers = clientAskers(ctx, companyId);
    if (askers.length === 0) continue;
    const a = ask(ctx, questions, "is_client_meeting", { companyId }, askers);
    why.push(
      `rule 3, question: no client email, ${list(signals.get(companyId) as string[])}; ${list(askers.map(nameOf))} is asked "Is this a client meeting?"`,
    );
    if (a === "yes") confirmed.push(companyId);
    if (a === "pending") pending = true;
  }
  if (questions.length === 0) return null;
  if (confirmed.length) {
    return decision(
      ctx,
      3,
      [{ groupName: settings.salesGroup, vacancyId: null }],
      questions,
      [...why, `answer "yes": open to group "${settings.salesGroup}"`],
      confirmed,
    );
  }
  if (pending) return decision(ctx, 3, [], questions, [...why, "no answer yet: recording closed"]);
  carried.push(...questions);
  return null;
}

// ───────── Rule 4 and rule order ─────────

function evaluate(ctx: Ctx): Draft {
  const carried: QuestionNeed[] = [];
  const r1 = rule1(ctx);
  if (r1) return r1;
  const r2 = rule2ByEmail(ctx) ?? rule2ByName(ctx, carried);
  if (r2) return r2;
  const r3 = rule3(ctx, carried);
  if (r3) return { ...r3, questions: [...carried, ...r3.questions] };
  const why = [
    ctx.hasList
      ? "rule 4: rules 1-3 did not fire, participants only"
      : "rule 4: no participant list, organizer only",
  ];
  if (carried.length) why.unshift('a question was answered "no": the recording moved on to the next rules');
  return decision(ctx, 4, [], carried, why);
}

/** Client links: contact email, company domain, or a "yes" answer. */
function bindings(ctx: Ctx, answerCompanies: number[]): CompanyLink[] {
  const map = new Map<number, CompanyLink["matchedBy"]>();
  for (const p of ctx.people) {
    for (const c of clientCompaniesOf(ctx, p)) {
      if (!map.has(c.companyId) || c.by === "contact_email") map.set(c.companyId, c.by);
    }
  }
  for (const id of answerCompanies) if (!map.has(id)) map.set(id, "answer");
  return [...map]
    .map(([companyId, matchedBy]) => ({ companyId, matchedBy }))
    .sort((a, b) => a.companyId - b.companyId);
}

const groupKey = (g: GroupGrant) => `${g.groupName ?? ""}|${g.vacancyId ?? ""}`;
function sameGroups(a: GroupGrant[], b: GroupGrant[]): boolean {
  const ka = a.map(groupKey).sort().join(",");
  const kb = b.map(groupKey).sort().join(",");
  return ka === kb;
}

/** The vacancy confirmed by answers to interview questions already asked. */
function confirmedVacancy(stored: StoredAccess): number | null {
  const byVacancy = new Map<number, (string | null)[]>();
  for (const q of stored.questions) {
    if ((q.kind !== "is_interview_for_vacancy" && q.kind !== "is_interview") || q.vacancyId === null) continue;
    const answers = byVacancy.get(q.vacancyId) ?? [];
    answers.push(q.answer);
    byVacancy.set(q.vacancyId, answers);
  }
  const yes = [...byVacancy].filter(([, a]) => verdict(a) === "yes").map(([v]) => v);
  return yes.length === 1 ? yes[0] : null;
}

/**
 * Decision for a recording. Unless ignoreLocks is set, rules 1 and 2 stay
 * locked once fired: if the current lists would decide otherwise, the previous
 * decision and interview vacancy are kept. Answers come from questions already asked.
 */
export function decide(
  rec: RecordingRow,
  lists: Lists,
  stored: StoredAccess,
  ignoreLocks = false,
): Decision {
  const ctx = buildCtx(rec, lists, stored);
  const fresh = evaluate(ctx);
  const companies = bindings(ctx, fresh.answerCompanies);
  const result: Decision = {
    ruleNo: fresh.ruleNo,
    baseAudience: fresh.baseAudience,
    groups: fresh.groups,
    companies,
    questions: fresh.questions,
    locked: false,
    why: fresh.why,
  };
  if (ignoreLocks || stored.ruleNo === null) return result;

  const storedBase: BaseAudience = stored.baseAudience === "organizer" ? "organizer" : "participants";
  if (stored.ruleNo === 1 && fresh.ruleNo !== 1) {
    return {
      ruleNo: 1,
      baseAudience: storedBase,
      groups: [],
      companies,
      questions: [],
      locked: true,
      why: ["rule 1 is locked by a previous run and a recompute does not lift it", ...fresh.why.map((w) => `(would now be: ${w})`)],
    };
  }
  // Rule 2 waiting for an answer to a question by name has not fired yet, so it is not locked.
  const pendingByName =
    stored.ruleNo === 2 && stored.groups.length === 0 && stored.questions.some((q) => q.kind === "is_interview");
  if (stored.ruleNo === 2 && !pendingByName) {
    const storedHiring = stored.groups.filter((g) => g.vacancyId !== null || g.groupName === HIRING_TEAM_GROUP);
    // A vacancy chosen by answers follows the answers (people may change their
    // minds), not the lists. Otherwise the previous run's vacancy stays.
    const byAnswers = stored.questions.some(
      (q) => q.kind === "is_interview_for_vacancy" || q.kind === "is_interview",
    );
    const v = confirmedVacancy(stored);
    const target: GroupGrant[] | null = byAnswers
      ? v !== null
        ? [hiringGroup(v)]
        : []
      : storedHiring.length
        ? storedHiring
        : null;
    const freshAgrees = fresh.ruleNo === 2 && (target === null || sameGroups(fresh.groups, target));
    if (!freshAgrees) {
      return {
        ruleNo: 2,
        baseAudience: storedBase,
        groups: target ?? [],
        companies,
        questions: [],
        locked: true,
        why: ["rule 2 is locked by a previous run: the interview stays with its hiring team", ...fresh.why.map((w) => `(would now be: ${w})`)],
      };
    }
  }
  return result;
}
