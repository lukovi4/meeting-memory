// Reads and validates the company's lists from data/world/*.json (keys,
// references, emails) into a shape ready for the mm tables.
//
// Test ids (E01, C01, K01, V01, A01, AP01) become row ids in the database:
// E01 -> mm.employees.id = 1, AP13 -> mm.applications.id = 13. That way the
// expected answers in the tests map to rows unambiguously.

import fs from "node:fs";
import path from "node:path";

import { PROJECT_ROOT } from "../config";

export const WORLD_DIR = path.join(PROJECT_ROOT, "data", "world");

/** Test id prefix for each list table. */
export const TEST_ID_PREFIX = {
  employees: "E",
  companies: "C",
  contacts: "K",
  vacancies: "V",
  candidates: "A",
  applications: "AP",
} as const;

export type KeyedTable = keyof typeof TEST_ID_PREFIX;

/** "E01" -> 1 for employees; throws on a wrong prefix or a non-number. */
export function testIdToRowId(table: KeyedTable, testId: string): number {
  const m = new RegExp(`^${TEST_ID_PREFIX[table]}(\\d+)$`).exec(testId);
  if (!m) throw new Error(`"${testId}" is not a valid ${table} id`);
  return Number(m[1]);
}

/** 1 -> "E01" for employees. */
export function rowIdToTestId(table: KeyedTable, id: number | string): string {
  return TEST_ID_PREFIX[table] + String(id).padStart(2, "0");
}

export type Employee = {
  id: number;
  testId: string;
  externalId: string;
  email: string;
  altEmails: string[];
  fullName: string;
  /** Leaving date (YYYY-MM-DD) or null. */
  removedOn: string | null;
  groups: string[];
};
export type Company = {
  id: number;
  testId: string;
  externalId: string;
  name: string;
  altNames: string[];
  emailDomains: string[];
  ownerEmployeeId: number | null;
  removedOn: string | null;
};
export type Contact = {
  id: number;
  testId: string;
  externalId: string;
  companyId: number;
  email: string | null;
  fullName: string;
  removedOn: string | null;
};
export type Vacancy = {
  id: number;
  testId: string;
  externalId: string;
  title: string;
  removedOn: string | null;
};
export type Candidate = {
  id: number;
  testId: string;
  externalId: string;
  email: string | null;
  fullName: string;
  removedOn: string | null;
};
export type Application = {
  id: number;
  testId: string;
  externalId: string;
  candidateId: number;
  vacancyId: number;
  /** ISO 8601 timestamp with offset, or null. */
  appliedAt: string | null;
  closedAt: string | null;
};
export type Setting = { key: string; value: string };

export type World = {
  /** Company time zone, used to turn plain dates into timestamps. */
  timezone: string;
  /** Upload date (YYYY-MM-DD), written to rows missing from the upload. */
  asOf: string | null;
  employees: Employee[];
  companies: Company[];
  contacts: Contact[];
  vacancies: Vacancy[];
  candidates: Candidate[];
  applications: Application[];
  hiringTeam: { vacancyId: number; employeeId: number }[];
  settings: Setting[];
  /** File content that is not loaded because the schema has no place for it. */
  skipped: string[];
};

/** Rule settings stored in mm.settings. */
export const RULE_SETTINGS = [
  "protected_group",
  "sales_group",
  "use_vacancy",
  "duplicate_threshold",
  "duplicate_hint_threshold",
  "public_email_domains",
] as const;

/** settings.json fields used by the loader but not stored in the table. */
const LOADER_SETTINGS: Record<string, string> = {
  lists_as_of: "upload date: written to removed_at of rows missing from the upload",
  timezone: "time zone for turning plain dates (left_on, removed_on, closed_on) into timestamps",
};

/** Loaded fields per file; anything else is reported in skipped. */
const LOADED_FIELDS: Record<string, string[]> = {
  "employees.json": ["id", "external_id", "email", "alt_emails", "full_name", "groups", "left_on"],
  "companies.json": [
    "id",
    "external_id",
    "name",
    "alt_names",
    "email_domains",
    "owner_employee",
    "removed_on",
  ],
  "contacts.json": ["id", "external_id", "company", "email", "full_name", "removed_on"],
  "vacancies.json": ["id", "external_id", "title", "closed_on"],
  "candidates.json": ["id", "external_id", "email", "full_name", "removed_on"],
  "applications.json": ["id", "external_id", "candidate", "vacancy", "applied_at", "closed_at"],
  "hiring_team.json": ["vacancy", "employee"],
};

type Row = Record<string, unknown>;

function fail(where: string, what: string): never {
  throw new Error(`${where}: ${what}`);
}

function readJson(dir: string, file: string): unknown {
  const full = path.join(dir, file);
  if (!fs.existsSync(full)) fail(file, "file not found");
  try {
    return JSON.parse(fs.readFileSync(full, "utf8"));
  } catch (e) {
    fail(file, `not valid JSON (${e instanceof Error ? e.message : e})`);
  }
}

function readRows(dir: string, file: string): Row[] {
  const data = readJson(dir, file);
  if (!Array.isArray(data)) fail(file, "expected an array of rows");
  return data.map((r, i) => {
    if (typeof r !== "object" || r === null || Array.isArray(r)) {
      fail(`${file}[${i}]`, "row must be an object");
    }
    return r as Row;
  });
}

function where(file: string, r: Row, i: number): string {
  return `${file} ${typeof r.id === "string" ? r.id : `[${i}]`}`;
}

function str(file: string, r: Row, i: number, key: string): string {
  const v = r[key];
  if (typeof v !== "string" || v.trim() === "") fail(where(file, r, i), `missing field ${key}`);
  return v.trim();
}

function optStr(file: string, r: Row, i: number, key: string): string | null {
  const v = r[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") fail(where(file, r, i), `field ${key} must be a string`);
  return v.trim() === "" ? null : v.trim();
}

function strList(file: string, r: Row, i: number, key: string): string[] {
  const v = r[key];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    fail(where(file, r, i), `field ${key} must be a list of strings`);
  }
  return (v as string[]).map((x) => x.trim()).filter((x) => x !== "");
}

function date(file: string, r: Row, i: number, key: string): string | null {
  const v = optStr(file, r, i, key);
  if (v !== null && !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    fail(where(file, r, i), `field ${key} must be a YYYY-MM-DD date`);
  }
  return v;
}

function timestamp(file: string, r: Row, i: number, key: string): string | null {
  const v = optStr(file, r, i, key);
  if (v !== null && (!/^\d{4}-\d{2}-\d{2}T.*([+-]\d{2}:\d{2}|Z)$/.test(v) || isNaN(Date.parse(v)))) {
    fail(where(file, r, i), `field ${key} must be an ISO 8601 timestamp with offset`);
  }
  return v;
}

/** Canonical email: trimmed and lowercase; empty becomes null. */
export function normalizeEmail(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const s = value.trim().toLowerCase();
  return s === "" ? null : s;
}

function email(file: string, r: Row, i: number, key: string, required: true): string;
function email(file: string, r: Row, i: number, key: string, required: false): string | null;
function email(file: string, r: Row, i: number, key: string, required: boolean): string | null {
  const v = normalizeEmail(required ? str(file, r, i, key) : optStr(file, r, i, key));
  if (v !== null && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) {
    fail(where(file, r, i), `field ${key} is not an email address`);
  }
  return v;
}

function uniqueKeys(file: string, rows: { id: number; testId: string; externalId: string }[]): void {
  const ids = new Set<number>();
  const ext = new Set<string>();
  for (const r of rows) {
    // Compare by number: E1 and E01 are the same database row.
    if (ids.has(r.id)) fail(file, `duplicate id ${r.testId}`);
    if (ext.has(r.externalId)) fail(file, `duplicate external_id ${r.externalId}`);
    ids.add(r.id);
    ext.add(r.externalId);
  }
}

function ref(file: string, testId: string, table: KeyedTable, known: Set<number>): number {
  const id = testIdToRowId(table, testId);
  if (!known.has(id)) fail(file, `reference to ${testId}, which is not in the lists`);
  return id;
}

function skippedFields(file: string, rows: Row[]): string | null {
  const loaded = new Set(LOADED_FIELDS[file]);
  const extra = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) if (!loaded.has(k)) extra.add(k);
  return extra.size ? `${file}: ${[...extra].join(", ")}` : null;
}

function settingValue(key: string, v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
    // Lists are stored comma-separated: "mail.example,inbox.example".
    return (v as string[]).map((x) => x.trim().toLowerCase()).filter(Boolean).join(",");
  }
  fail("settings.json", `setting ${key} has an unsupported value`);
}

/** Reads and validates all lists; invalid data throws with a readable message. */
export function readWorld(dir: string = WORLD_DIR): World {
  const skipped: string[] = [];

  // Settings
  const rawSettings = readJson(dir, "settings.json");
  if (typeof rawSettings !== "object" || rawSettings === null || Array.isArray(rawSettings)) {
    fail("settings.json", "expected an object");
  }
  const s = rawSettings as Row;
  const settings: Setting[] = [];
  for (const key of RULE_SETTINGS) {
    if (s[key] !== undefined && s[key] !== null) {
      settings.push({ key, value: settingValue(key, s[key]) });
    }
  }
  const timezone = typeof s.timezone === "string" && s.timezone ? s.timezone : "Europe/Berlin";
  const asOf = typeof s.lists_as_of === "string" && s.lists_as_of ? s.lists_as_of : null;
  if (asOf !== null && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
    fail("settings.json", "lists_as_of must be a YYYY-MM-DD date");
  }
  for (const key of Object.keys(s)) {
    if ((RULE_SETTINGS as readonly string[]).includes(key)) continue;
    skipped.push(
      `settings.json: ${key}` + (LOADER_SETTINGS[key] ? ` (${LOADER_SETTINGS[key]})` : ""),
    );
  }
  const publicDomains = new Set(
    (settings.find((x) => x.key === "public_email_domains")?.value ?? "")
      .split(",")
      .filter(Boolean),
  );

  // Employees
  const empRows = readRows(dir, "employees.json");
  const employees: Employee[] = empRows.map((r, i) => {
    const f = "employees.json";
    const testId = str(f, r, i, "id");
    return {
      id: testIdToRowId("employees", testId),
      testId,
      externalId: str(f, r, i, "external_id"),
      email: email(f, r, i, "email", true),
      altEmails: strList(f, r, i, "alt_emails").map((x) => normalizeEmail(x) as string),
      fullName: str(f, r, i, "full_name"),
      removedOn: date(f, r, i, "left_on"),
      groups: [...new Set(strList(f, r, i, "groups"))],
    };
  });
  uniqueKeys("employees.json", employees);
  const seenEmails = new Map<string, string>();
  for (const e of employees) {
    for (const addr of [e.email, ...e.altEmails]) {
      const other = seenEmails.get(addr);
      if (other && other !== e.testId) {
        fail("employees.json", `address ${addr} belongs to both ${other} and ${e.testId}`);
      }
      seenEmails.set(addr, e.testId);
    }
  }
  const empIds = new Set(employees.map((e) => e.id));

  // Companies
  const compRows = readRows(dir, "companies.json");
  const companies: Company[] = compRows.map((r, i) => {
    const f = "companies.json";
    const testId = str(f, r, i, "id");
    const owner = optStr(f, r, i, "owner_employee");
    const domains = strList(f, r, i, "email_domains").map((d) => d.toLowerCase());
    for (const d of domains) {
      if (publicDomains.has(d)) fail(where(f, r, i), `public email domain ${d} listed as a company domain`);
    }
    return {
      id: testIdToRowId("companies", testId),
      testId,
      externalId: str(f, r, i, "external_id"),
      name: str(f, r, i, "name"),
      altNames: strList(f, r, i, "alt_names"),
      emailDomains: domains,
      ownerEmployeeId: owner === null ? null : ref(f, owner, "employees", empIds),
      removedOn: date(f, r, i, "removed_on"),
    };
  });
  uniqueKeys("companies.json", companies);
  const compIds = new Set(companies.map((c) => c.id));

  // Contacts
  const contRows = readRows(dir, "contacts.json");
  const contacts: Contact[] = contRows.map((r, i) => {
    const f = "contacts.json";
    const testId = str(f, r, i, "id");
    return {
      id: testIdToRowId("contacts", testId),
      testId,
      externalId: str(f, r, i, "external_id"),
      companyId: ref(f, str(f, r, i, "company"), "companies", compIds),
      email: email(f, r, i, "email", false),
      fullName: str(f, r, i, "full_name"),
      removedOn: date(f, r, i, "removed_on"),
    };
  });
  uniqueKeys("contacts.json", contacts);

  // Vacancies
  const vacRows = readRows(dir, "vacancies.json");
  const vacancies: Vacancy[] = vacRows.map((r, i) => {
    const f = "vacancies.json";
    const testId = str(f, r, i, "id");
    return {
      id: testIdToRowId("vacancies", testId),
      testId,
      externalId: str(f, r, i, "external_id"),
      title: str(f, r, i, "title"),
      removedOn: date(f, r, i, "closed_on"),
    };
  });
  uniqueKeys("vacancies.json", vacancies);
  const vacIds = new Set(vacancies.map((v) => v.id));

  // Candidates
  const candRows = readRows(dir, "candidates.json");
  const candidates: Candidate[] = candRows.map((r, i) => {
    const f = "candidates.json";
    const testId = str(f, r, i, "id");
    return {
      id: testIdToRowId("candidates", testId),
      testId,
      externalId: str(f, r, i, "external_id"),
      email: email(f, r, i, "email", false),
      fullName: str(f, r, i, "full_name"),
      removedOn: date(f, r, i, "removed_on"),
    };
  });
  uniqueKeys("candidates.json", candidates);
  const candIds = new Set(candidates.map((c) => c.id));

  // Applications
  const appRows = readRows(dir, "applications.json");
  const applications: Application[] = appRows.map((r, i) => {
    const f = "applications.json";
    const testId = str(f, r, i, "id");
    return {
      id: testIdToRowId("applications", testId),
      testId,
      externalId: str(f, r, i, "external_id"),
      candidateId: ref(f, str(f, r, i, "candidate"), "candidates", candIds),
      vacancyId: ref(f, str(f, r, i, "vacancy"), "vacancies", vacIds),
      appliedAt: timestamp(f, r, i, "applied_at"),
      closedAt: timestamp(f, r, i, "closed_at"),
    };
  });
  uniqueKeys("applications.json", applications);

  // Hiring team
  const teamRows = readRows(dir, "hiring_team.json");
  const teamSeen = new Set<string>();
  const hiringTeam = teamRows.map((r, i) => {
    const f = "hiring_team.json";
    const pair = {
      vacancyId: ref(f, str(f, r, i, "vacancy"), "vacancies", vacIds),
      employeeId: ref(f, str(f, r, i, "employee"), "employees", empIds),
    };
    const key = `${pair.vacancyId}/${pair.employeeId}`;
    if (teamSeen.has(key)) fail(f, `duplicate pair ${r.vacancy} / ${r.employee}`);
    teamSeen.add(key);
    return pair;
  });

  const files: [string, Row[]][] = [
    ["employees.json", empRows],
    ["companies.json", compRows],
    ["contacts.json", contRows],
    ["vacancies.json", vacRows],
    ["candidates.json", candRows],
    ["applications.json", appRows],
    ["hiring_team.json", teamRows],
  ];
  for (const [file, rows] of files) {
    const line = skippedFields(file, rows);
    if (line) skipped.push(line);
  }
  skipped.sort();
  for (const file of fs.readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
    if (file !== "settings.json" && !LOADED_FIELDS[file]) {
      skipped.push(`${file}: whole file (no table for it in the schema)`);
    }
  }

  return {
    timezone,
    asOf,
    employees,
    companies,
    contacts,
    vacancies,
    candidates,
    applications,
    hiringTeam,
    settings,
    skipped,
  };
}
