// npm run test:db (in app/): checks the database and lists step. Compares schema mm
// with tests/fixtures/db-schema.js and the list rows with data/world/*.json, and checks
// email and domain lookup, hiring, groups and settings, the chat user's privileges and
// reloading. Exit code 0 only if everything matches.
//
// The database is left as it was: trial loads run in transactions that are rolled back.
// Passwords are never printed.

import type { ClientBase } from "pg";

import { createDbClient } from "../src/lib/db";
import { createChatDbClient } from "../src/lib/db/chat-client";
import { loadLists } from "../src/lib/db/load-lists";
import { findCompaniesByEmailDomain, findPeopleByEmail, readSetting } from "../src/lib/db/lookup";
import { readSchemaSpec } from "./lib/schema-spec";
import { type KeyedTable, readWorld, rowIdToTestId, type World } from "../src/lib/db/world";

const EXPECTED_TABLES = 25;

/** Field type in db-schema.js → how PostgreSQL format_type shows it. */
const PG_TYPE: Record<string, string> = {
  bigint: "bigint",
  text: "text",
  "text[]": "text[]",
  timestamptz: "timestamp with time zone",
  bytea: "bytea",
  json: "json",
  int: "integer",
  smallint: "smallint",
  boolean: "boolean",
  // pgvector is installed in schema mm itself, so the type is shown schema-qualified.
  "halfvec(1024)": "mm.halfvec(1024)",
  regconfig: "regconfig",
  tsvector: "tsvector",
};

const LIST_TABLES = [
  "employees",
  "companies",
  "contacts",
  "vacancies",
  "candidates",
  "applications",
  "employee_groups",
  "hiring_team",
  "settings",
] as const;

let total = 0;
let failed = 0;

function section(title: string): void {
  console.log(`\n${title}`);
}

function check(pass: boolean, text: string, details: string[] = []): boolean {
  total++;
  if (!pass) failed++;
  console.log(`  ${pass ? "OK   " : "ERROR"} ${text}`);
  for (const d of details.slice(0, 8)) console.log(`         ${d}`);
  if (details.length > 8) console.log(`         … and ${details.length - 8} more`);
  return pass;
}

function diff(label: string, actual: string[], expected: string[]): string[] {
  const a = new Set(actual);
  const e = new Set(expected);
  return [
    ...expected.filter((x) => !a.has(x)).map((x) => `${label}: missing from the database ${x}`),
    ...actual.filter((x) => !e.has(x)).map((x) => `${label}: extra in the database ${x}`),
  ];
}

/** "anna.smith@lumen.example" → "Anna.Smith@LUMEN.example", to check that lookup ignores case. */
function mangleCase(email: string): string {
  const [local, domain] = email.split("@");
  const loc = local
    .split(".")
    .map((p) => (p ? p[0].toUpperCase() + p.slice(1) : p))
    .join(".");
  const dom = domain
    .split(".")
    .map((p, i) => (i === 0 ? p.toUpperCase() : p))
    .join(".");
  return `${loc}@${dom}`;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function tid(table: KeyedTable, id: number): string {
  return rowIdToTestId(table, id);
}

// ───────── 1. Schema ─────────

async function checkSchema(db: ClientBase): Promise<void> {
  section("1. Schema mm vs tests/fixtures/db-schema.js");
  const spec = readSchemaSpec();

  const tables = await db.query<{ name: string; comment: string | null }>(
    `SELECT c.relname AS name, obj_description(c.oid, 'pg_class') AS comment
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'mm' AND c.relkind IN ('r', 'p')`,
  );
  const dbTables = tables.rows.map((r) => r.name);
  const specTables = spec.tables.map((t) => t.name);
  check(
    dbTables.length === EXPECTED_TABLES &&
      specTables.length === EXPECTED_TABLES &&
      diff("table", dbTables, specTables).length === 0,
    `tables in the database ${dbTables.length}, in the spec ${specTables.length}, expected ${EXPECTED_TABLES}; names match`,
    diff("table", dbTables, specTables),
  );

  const cols = await db.query<{
    tbl: string;
    col: string;
    nullable: boolean;
    type: string;
    comment: string | null;
  }>(
    `SELECT c.relname AS tbl, a.attname AS col, NOT a.attnotnull AS nullable,
            format_type(a.atttypid, a.atttypmod) AS type,
            col_description(c.oid, a.attnum) AS comment
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'mm' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`,
  );
  const dbCols = new Map(cols.rows.map((r) => [`${r.tbl}.${r.col}`, r]));
  const specFields = spec.tables.flatMap((t) =>
    t.fields.map((f) => ({ key: `${t.name}.${f.name}`, f })),
  );
  const nameDiff = diff(
    "column",
    [...dbCols.keys()],
    specFields.map((x) => x.key),
  );
  check(
    nameDiff.length === 0,
    `columns in the database ${dbCols.size}, in the spec ${specFields.length}; names match`,
    nameDiff,
  );

  const nullDiff: string[] = [];
  const typeDiff: string[] = [];
  for (const { key, f } of specFields) {
    const c = dbCols.get(key);
    if (!c) continue;
    if (c.nullable !== Boolean(f.nullable)) {
      nullDiff.push(
        `${key}: spec ${f.nullable ? "nullable" : "not null"}, database ${
          c.nullable ? "nullable" : "not null"
        }`,
      );
    }
    if (PG_TYPE[f.type] !== c.type) {
      typeDiff.push(`${key}: spec ${f.type}, expected ${PG_TYPE[f.type] ?? "?"}, database ${c.type}`);
    }
  }
  const optional = specFields.filter((x) => x.f.nullable).length;
  check(
    nullDiff.length === 0,
    `nullability matches: not null ${specFields.length - optional}, nullable ${optional}`,
    nullDiff,
  );
  check(
    typeDiff.length === 0,
    "types as in the spec (vectors are mm.halfvec(1024): pgvector lives in schema mm)",
    typeDiff,
  );

  const pks = await db.query<{ tbl: string; cols: string[] }>(
    `SELECT c.relname AS tbl, array_agg(a.attname::text ORDER BY a.attname) AS cols
       FROM pg_constraint k
       JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY(k.conkey)
      WHERE n.nspname = 'mm' AND k.contype = 'p'
      GROUP BY c.relname`,
  );
  const dbPk = pks.rows.map((r) => `${r.tbl}(${r.cols.join(", ")})`);
  const specPk = spec.tables.map(
    (t) =>
      `${t.name}(${t.fields
        .filter((f) => f.pk)
        .map((f) => f.name)
        .sort()
        .join(", ")})`,
  );
  const pkDiff = diff("primary key", dbPk, specPk);
  check(pkDiff.length === 0, `primary keys match: ${dbPk.length}`, pkDiff);

  const fks = await db.query<{ link: string; ncols: number }>(
    `SELECT c.relname || '.' || a.attname || ' → ' || rn.nspname || '.' || rc.relname || '.' || ra.attname AS link,
            array_length(k.conkey, 1) AS ncols
       FROM pg_constraint k
       JOIN pg_namespace n ON n.oid = k.connamespace
       JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_class rc ON rc.oid = k.confrelid
       JOIN pg_namespace rn ON rn.oid = rc.relnamespace
       JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
       JOIN pg_attribute ra ON ra.attrelid = k.confrelid AND ra.attnum = k.confkey[1]
      WHERE n.nspname = 'mm' AND k.contype = 'f'`,
  );
  const dbFk = fks.rows.map((r) => r.link);
  const specFk = specFields
    .filter((x) => x.f.fk)
    .map((x) => {
      const [rt, rc] = (x.f.fk as string).split(".");
      return `${x.key} → mm.${rt}.${rc}`;
    });
  const fkDiff = [
    ...diff("foreign key", dbFk, specFk),
    ...fks.rows.filter((r) => r.ncols !== 1).map((r) => `composite foreign key ${r.link}`),
  ];
  check(
    fkDiff.length === 0,
    `foreign keys match: database ${dbFk.length}, spec ${specFk.length}`,
    fkDiff,
  );

  const noComment = [
    ...tables.rows.filter((r) => !r.comment).map((r) => `table ${r.name}`),
    ...cols.rows.filter((r) => !r.comment).map((r) => `column ${r.tbl}.${r.col}`),
  ];
  check(
    noComment.length === 0,
    "every table and column has a comment",
    noComment.map((x) => `no comment: ${x}`),
  );
}

// ───────── 2. List rows ─────────

async function rowsAsJson(db: ClientBase, sql: string, params: unknown[] = []): Promise<string[]> {
  const res = await db.query<Record<string, unknown>>(sql, params);
  return res.rows.map((r) => JSON.stringify(Object.values(r)));
}

const at = (d: string | null) => (d === null ? null : `${d} 00:00:00`);
const epoch = (t: string | null) => (t === null ? null : Date.parse(t) / 1000);

async function checkRows(db: ClientBase, world: World): Promise<void> {
  section("2. List rows vs data/world/*.json");
  const expectedCount: Record<(typeof LIST_TABLES)[number], number> = {
    employees: world.employees.length,
    companies: world.companies.length,
    contacts: world.contacts.length,
    vacancies: world.vacancies.length,
    candidates: world.candidates.length,
    applications: world.applications.length,
    employee_groups: world.employees.reduce((n, e) => n + e.groups.length, 0),
    hiring_team: world.hiringTeam.length,
    settings: world.settings.length,
  };
  const countLine: string[] = [];
  const countDiff: string[] = [];
  for (const t of LIST_TABLES) {
    const res = await db.query<{ n: string }>(`SELECT count(*) AS n FROM mm.${t}`);
    const n = Number(res.rows[0].n);
    countLine.push(`${t} ${n}`);
    if (n !== expectedCount[t]) countDiff.push(`${t}: database ${n}, JSON ${expectedCount[t]}`);
  }
  check(countDiff.length === 0, "row counts equal the JSON", [
    countLine.join(", "),
    ...countDiff,
  ]);

  // Contents: row id = number in the test id; key and every field as in the JSON.
  const tz = [world.timezone];
  const removed = "to_char(removed_at AT TIME ZONE $1, 'YYYY-MM-DD HH24:MI:SS')";
  const content: [string, string[], string[]][] = [
    [
      "employees",
      await rowsAsJson(
        db,
        `SELECT id::int, external_id, email, alt_emails, full_name, ${removed} FROM mm.employees`,
        tz,
      ),
      world.employees.map((e) =>
        JSON.stringify([e.id, e.externalId, e.email, e.altEmails, e.fullName, at(e.removedOn)]),
      ),
    ],
    [
      "companies",
      await rowsAsJson(
        db,
        `SELECT id::int, external_id, name, alt_names, email_domains, owner_employee_id::int, ${removed}
           FROM mm.companies`,
        tz,
      ),
      world.companies.map((c) =>
        JSON.stringify([
          c.id,
          c.externalId,
          c.name,
          c.altNames,
          c.emailDomains,
          c.ownerEmployeeId,
          at(c.removedOn),
        ]),
      ),
    ],
    [
      "contacts",
      await rowsAsJson(
        db,
        `SELECT id::int, external_id, company_id::int, email, full_name, ${removed} FROM mm.contacts`,
        tz,
      ),
      world.contacts.map((c) =>
        JSON.stringify([c.id, c.externalId, c.companyId, c.email, c.fullName, at(c.removedOn)]),
      ),
    ],
    [
      "vacancies",
      await rowsAsJson(db, `SELECT id::int, external_id, title, ${removed} FROM mm.vacancies`, tz),
      world.vacancies.map((v) => JSON.stringify([v.id, v.externalId, v.title, at(v.removedOn)])),
    ],
    [
      "candidates",
      await rowsAsJson(
        db,
        `SELECT id::int, external_id, email, full_name, ${removed} FROM mm.candidates`,
        tz,
      ),
      world.candidates.map((c) =>
        JSON.stringify([c.id, c.externalId, c.email, c.fullName, at(c.removedOn)]),
      ),
    ],
    [
      "applications",
      await rowsAsJson(
        db,
        `SELECT id::int, external_id, candidate_id::int, vacancy_id::int,
                extract(epoch FROM applied_at)::float8 AS applied,
                extract(epoch FROM closed_at)::float8 AS closed, removed_at
           FROM mm.applications`,
      ),
      world.applications.map((a) =>
        JSON.stringify([
          a.id,
          a.externalId,
          a.candidateId,
          a.vacancyId,
          epoch(a.appliedAt),
          epoch(a.closedAt),
          null,
        ]),
      ),
    ],
    [
      "employee_groups",
      await rowsAsJson(db, "SELECT employee_id::int, group_name FROM mm.employee_groups"),
      world.employees.flatMap((e) => e.groups.map((g) => JSON.stringify([e.id, g]))),
    ],
    [
      "hiring_team",
      await rowsAsJson(db, "SELECT vacancy_id::int, employee_id::int FROM mm.hiring_team"),
      world.hiringTeam.map((h) => JSON.stringify([h.vacancyId, h.employeeId])),
    ],
    [
      "settings",
      await rowsAsJson(db, "SELECT key, value FROM mm.settings"),
      world.settings.map((s) => JSON.stringify([s.key, s.value])),
    ],
  ];
  const contentDiff = content.flatMap(([t, actual, expected]) => diff(t, actual, expected));
  check(
    contentDiff.length === 0,
    "row contents match the JSON (source key, every loaded field, dates)",
    contentDiff,
  );

  // Test id → table by its letter, row by its number; the source key must match.
  const keyedRows: [KeyedTable, { testId: string; externalId: string }[]][] = [
    ["employees", world.employees],
    ["companies", world.companies],
    ["contacts", world.contacts],
    ["vacancies", world.vacancies],
    ["candidates", world.candidates],
    ["applications", world.applications],
  ];
  const idDiff: string[] = [];
  let ids = 0;
  for (const [t, rows] of keyedRows) {
    const res = await db.query<{ id: string; external_id: string }>(
      `SELECT id, external_id FROM mm.${t}`,
    );
    const byId = new Map(res.rows.map((r) => [rowIdToTestId(t, r.id), r.external_id]));
    for (const r of rows) {
      ids++;
      const ext = byId.get(r.testId);
      if (ext !== r.externalId) idDiff.push(`${r.testId}: expected ${r.externalId}, database ${ext ?? "no row"}`);
    }
  }
  const e01 = world.employees[0];
  const lastApp = world.applications.at(-1);
  check(
    idDiff.length === 0,
    `test ids resolve unambiguously: ${ids - idDiff.length} of ${ids} ` +
      "(table by letter, row id is the number in the test id)",
    [
      ...(e01 && lastApp
        ? [
            `e.g. ${e01.testId} → mm.employees.id = ${e01.id} (${e01.externalId}), ` +
              `${lastApp.testId} → mm.applications.id = ${lastApp.id} (${lastApp.externalId})`,
          ]
        : []),
      ...idDiff,
    ],
  );

  const lower = await db.query<{ bad: string }>(
    `SELECT 'employees.' || external_id AS bad FROM mm.employees
      WHERE email <> lower(email) OR email = ''
         OR EXISTS (SELECT 1 FROM unnest(alt_emails) x WHERE x <> lower(x) OR x = '')
     UNION ALL SELECT 'contacts.' || external_id FROM mm.contacts WHERE email <> lower(email) OR email = ''
     UNION ALL SELECT 'candidates.' || external_id FROM mm.candidates WHERE email <> lower(email) OR email = ''
     UNION ALL SELECT 'companies.' || external_id FROM mm.companies
      WHERE EXISTS (SELECT 1 FROM unnest(email_domains) x WHERE x <> lower(x) OR x = '')`,
  );
  check(
    lower.rowCount === 0,
    "emails and domains are stored lowercase, no empty strings",
    lower.rows.map((r) => r.bad),
  );
}

// ───────── 3–4. Lookup by email and domain ─────────

async function checkLookups(db: ClientBase, world: World): Promise<void> {
  section("3. Lookup by email (case-insensitive)");

  const withAlt = world.employees.find((e) => e.altEmails.length > 0);
  if (check(withAlt !== undefined, "the lists have an employee with an alternate address") && withAlt) {
    for (const [label, address, by] of [
      ["employee by primary address", withAlt.email, "email"],
      ["employee by alternate address", withAlt.altEmails[0], "alt_email"],
    ] as const) {
      const asked = mangleCase(address);
      const found = await findPeopleByEmail(db, asked);
      check(
        found.length === 1 &&
          found[0].kind === "employee" &&
          found[0].id === withAlt.id &&
          found[0].matchedBy === by,
        `${label}: ${asked} → ${found
          .map((f) => `${f.kind} ${tid("employees", f.id)} ${f.fullName} (${f.matchedBy})`)
          .join(", ") || "not found"}`,
      );
    }
  }

  const candidateEmails = new Set(world.candidates.map((c) => c.email));
  const contact = world.contacts.find((c) => c.email && !candidateEmails.has(c.email));
  if (contact?.email) {
    const asked = mangleCase(contact.email);
    const found = await findPeopleByEmail(db, asked);
    const company = world.companies.find((c) => c.id === contact.companyId);
    check(
      found.length === 1 && found[0].kind === "contact" && found[0].id === contact.id &&
        found[0].companyId === contact.companyId,
      `client contact: ${asked} → ${found
        .map((f) => `${f.kind} ${tid("contacts", f.id)} ${f.fullName}`)
        .join(", ") || "not found"}, company ${company?.testId} ${company?.name}`,
    );
  } else {
    check(false, "the lists have no contact with an email");
  }

  const contactEmails = new Set(world.contacts.map((c) => c.email));
  const candidate = world.candidates.find((c) => c.email && !contactEmails.has(c.email));
  if (candidate?.email) {
    const asked = mangleCase(candidate.email);
    const found = await findPeopleByEmail(db, asked);
    check(
      found.length === 1 && found[0].kind === "candidate" && found[0].id === candidate.id,
      `candidate: ${asked} → ${found
        .map((f) => `${f.kind} ${tid("candidates", f.id)} ${f.fullName}`)
        .join(", ") || "not found"}`,
    );
  } else {
    check(false, "the lists have no candidate with an email");
  }

  // An address in both contacts and candidates finds both rows.
  const both = world.candidates.find((c) => c.email && contactEmails.has(c.email));
  if (both?.email) {
    const found = await findPeopleByEmail(db, mangleCase(both.email));
    check(
      found.some((f) => f.kind === "candidate") && found.some((f) => f.kind === "contact"),
      `address of both a contact and a candidate: ${both.email} → ${found
        .map((f) => `${f.kind} ${tid(f.kind === "contact" ? "contacts" : "candidates", f.id)}`)
        .join(" and ")}`,
    );
  }

  const nobody = await findPeopleByEmail(db, "nobody.here@lumen.example");
  check(nobody.length === 0, "unknown address nobody.here@lumen.example finds nobody");

  section("4. Companies by email domain");
  const domainDiff: string[] = [];
  let domains = 0;
  for (const c of world.companies) {
    for (const d of c.emailDomains) {
      domains++;
      const found = await findCompaniesByEmailDomain(db, `someone@${d.toUpperCase()}`);
      if (found.length !== 1 || found[0].id !== c.id) {
        domainDiff.push(`${d}: expected ${c.testId}, found ${found.map((f) => f.id).join(", ") || "nothing"}`);
      }
    }
  }
  check(domainDiff.length === 0, `every company domain leads to that company: ${domains} domains`, domainDiff);

  const twoDomains = world.companies.find((c) => c.emailDomains.length > 1);
  if (twoDomains) {
    const asked = mangleCase(`someone@${twoDomains.emailDomains[1]}`);
    const found = await findCompaniesByEmailDomain(db, asked);
    check(
      found.length === 1 && found[0].id === twoDomains.id,
      `second company domain: ${asked} → ${found
        .map((f) => `${tid("companies", f.id)} ${f.name}`)
        .join(", ") || "nothing"}`,
    );
  }

  const publicValue = (await readSetting(db, "public_email_domains")) ?? "";
  const publicDomains = publicValue.split(",").filter(Boolean);
  check(publicDomains.length > 0, `public email domains from settings: ${publicDomains.join(", ")}`);
  for (const d of publicDomains) {
    const asked = `Someone@${d.toUpperCase()}`;
    const found = await findCompaniesByEmailDomain(db, asked);
    check(
      found.length === 0,
      `public domain ${asked} leads to no company` +
        (found.length ? `: found ${found.map((f) => f.name).join(", ")}` : ""),
    );
  }
  const onPublic = world.contacts.find((c) => c.email && publicDomains.some((d) => c.email?.endsWith(`@${d}`)));
  if (onPublic?.email) {
    const person = await findPeopleByEmail(db, onPublic.email);
    const company = await findCompaniesByEmailDomain(db, onPublic.email);
    check(
      person.some((p) => p.kind === "contact" && p.id === onPublic.id) && company.length === 0,
      `contact on a public domain ${onPublic.email}: found as contact ${onPublic.testId}, ` +
        `and the domain leads to no company`,
    );
  }
}

// ───────── 5–7. Departed employees, hiring, groups and settings ─────────

async function groupsOf(db: ClientBase, employeeId: number): Promise<string[]> {
  const res = await db.query<{ group_name: string }>(
    "SELECT group_name FROM mm.employee_groups WHERE employee_id = $1 ORDER BY group_name",
    [employeeId],
  );
  return res.rows.map((r) => r.group_name);
}

async function checkPeopleAndHiring(db: ClientBase, world: World): Promise<void> {
  section("5. Departed employees");
  const left = world.employees.filter((e) => e.removedOn !== null);
  check(left.length > 0, `departed in the lists: ${left.length}`);
  for (const e of left) {
    const found = await findPeopleByEmail(db, mangleCase(e.email));
    const row = found.find((f) => f.kind === "employee" && f.id === e.id);
    const when = await db.query<{ d: string | null }>(
      "SELECT to_char(removed_at AT TIME ZONE $2, 'YYYY-MM-DD') AS d FROM mm.employees WHERE id = $1",
      [e.id, world.timezone],
    );
    const groups = await groupsOf(db, e.id);
    check(
      row !== undefined && row.removedAt !== null && when.rows[0]?.d === e.removedOn &&
        JSON.stringify(groups) === JSON.stringify([...e.groups].sort()),
      `${e.testId} ${e.fullName}: found by email, marked departed ${when.rows[0]?.d ?? "—"}, ` +
        `groups as of departure kept: ${groups.join(", ") || "none"}`,
    );
  }

  section("6. Hiring");
  const teamDiff: string[] = [];
  const empty: string[] = [];
  for (const v of world.vacancies) {
    const res = await db.query<{ id: string }>(
      "SELECT employee_id AS id FROM mm.hiring_team WHERE vacancy_id = $1 ORDER BY employee_id",
      [v.id],
    );
    const actual = res.rows.map((r) => Number(r.id));
    const expected = world.hiringTeam
      .filter((h) => h.vacancyId === v.id)
      .map((h) => h.employeeId)
      .sort((a, b) => a - b);
    if (actual.length === 0) empty.push(v.testId);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      teamDiff.push(`${v.testId}: database ${actual.join(", ")}, JSON ${expected.join(", ")}`);
    }
  }
  check(
    empty.length === 0 && teamDiff.length === 0,
    `every vacancy has a hiring team as in the JSON: ${world.vacancies.length} vacancies`,
    [...empty.map((v) => `${v}: no team`), ...teamDiff],
  );
  const first = world.vacancies[0];
  if (first) {
    const res = await db.query<{ id: string; full_name: string }>(
      `SELECT e.id, e.full_name FROM mm.hiring_team h JOIN mm.employees e ON e.id = h.employee_id
        WHERE h.vacancy_id = $1 ORDER BY e.id`,
      [first.id],
    );
    check(
      res.rowCount !== null && res.rowCount > 0,
      `${first.testId} ${first.title}: ${res.rows
        .map((r) => `${tid("employees", Number(r.id))} ${r.full_name}`)
        .join(", ")}`,
    );
  }

  const perCandidate = new Map<number, typeof world.applications>();
  for (const a of world.applications) {
    perCandidate.set(a.candidateId, [...(perCandidate.get(a.candidateId) ?? []), a]);
  }
  const multi = [...perCandidate.entries()].filter(([, apps]) => apps.length >= 2);
  check(multi.length > 0, `candidates with two or more applications: ${multi.length}`);
  for (const [candidateId, apps] of multi) {
    const res = await db.query<{
      id: string;
      vacancy_id: string;
      title: string;
      applied: number | null;
      closed: number | null;
      applied_d: string | null;
      closed_d: string | null;
    }>(
      `SELECT a.id, a.vacancy_id, v.title,
              extract(epoch FROM a.applied_at)::float8 AS applied,
              extract(epoch FROM a.closed_at)::float8 AS closed,
              to_char(a.applied_at AT TIME ZONE $2, 'YYYY-MM-DD') AS applied_d,
              to_char(a.closed_at AT TIME ZONE $2, 'YYYY-MM-DD') AS closed_d
         FROM mm.applications a JOIN mm.vacancies v ON v.id = a.vacancy_id
        WHERE a.candidate_id = $1 ORDER BY a.applied_at, a.id`,
      [candidateId, world.timezone],
    );
    const actual = res.rows.map((r) =>
      JSON.stringify([Number(r.id), Number(r.vacancy_id), r.applied, r.closed]),
    );
    const expected = apps.map((a) =>
      JSON.stringify([a.id, a.vacancyId, epoch(a.appliedAt), epoch(a.closedAt)]),
    );
    const cand = world.candidates.find((c) => c.id === candidateId);
    check(
      diff("application", actual, expected).length === 0 && res.rows.every((r) => r.applied !== null),
      `${cand?.testId} ${cand?.fullName}: ${res.rowCount} applications with dates`,
      [
        ...res.rows.map(
          (r) =>
            `${tid("applications", Number(r.id))} → ${tid("vacancies", Number(r.vacancy_id))} ${r.title}: ` +
            `from ${r.applied_d ?? "—"} to ${r.closed_d ?? "open"}`,
        ),
        ...diff("application", actual, expected),
      ],
    );
  }

  section("7. Groups and settings");
  const multiGroup = world.employees.filter((e) => e.groups.length >= 2);
  check(multiGroup.length > 0, `employees in two or more groups: ${multiGroup.length}`);
  for (const e of multiGroup) {
    const groups = await groupsOf(db, e.id);
    check(
      JSON.stringify(groups) === JSON.stringify([...e.groups].sort()),
      `${e.testId} ${e.fullName}: in groups ${groups.join(", ")}`,
    );
  }
  for (const key of ["protected_group", "sales_group"]) {
    const value = await readSetting(db, key);
    const expected = world.settings.find((s) => s.key === key)?.value ?? null;
    const members = await db.query<{ id: string; full_name: string; removed: boolean }>(
      `SELECT e.id, e.full_name, e.removed_at IS NOT NULL AS removed
         FROM mm.employee_groups g JOIN mm.employees e ON e.id = g.employee_id
        WHERE g.group_name = $1 ORDER BY e.id`,
      [value],
    );
    check(
      value !== null && value === expected && (members.rowCount ?? 0) > 0,
      `${key} read from settings: "${value ?? "none"}", members ${members.rowCount}: ` +
        members.rows
          .map((m) => `${tid("employees", Number(m.id))} ${m.full_name}${m.removed ? " (departed)" : ""}`)
          .join(", "),
    );
  }
}

// ───────── 8. Chat database user ─────────

async function checkChatUser(world: World): Promise<void> {
  section("8. Chat database user (CHAT_DATABASE_URL)");
  const spec = readSchemaSpec();
  const chat = createChatDbClient();
  try {
    await chat.connect();
  } catch (e) {
    check(false, "connect as the chat user", [
      errorText(e),
      "The user is created by npm run db:setup",
    ]);
    return;
  }
  try {
    const who = await chat.query<{
      name: string;
      rolsuper: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT current_user AS name, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
         FROM pg_roles WHERE rolname = current_user`,
    );
    const r = who.rows[0];
    check(
      !r.rolsuper && !r.rolcreatedb && !r.rolcreaterole && !r.rolbypassrls,
      `connected as ${r.name}; not a superuser, cannot create databases or roles`,
    );

    const readErrors: string[] = [];
    for (const t of spec.tables) {
      try {
        await chat.query(`SELECT count(*) FROM mm.${t.name}`);
      } catch (e) {
        readErrors.push(`${t.name}: ${errorText(e)}`);
      }
    }
    const employees = await chat
      .query<{ n: string }>("SELECT count(*) AS n FROM mm.employees")
      .then((x) => Number(x.rows[0].n))
      .catch(() => -1);
    check(
      readErrors.length === 0 && employees === world.employees.length,
      `reads all ${spec.tables.length} tables of schema mm (e.g. employees: ${employees})`,
      readErrors,
    );

    const attempts: [string, string][] = [
      ["insert", "INSERT INTO mm.settings (key, value, updated_at) VALUES ('chat_probe', 'x', now())"],
      ["update", "UPDATE mm.employees SET full_name = full_name WHERE id = 1"],
      ["delete", "DELETE FROM mm.contacts WHERE id = 1"],
      ["truncate", "TRUNCATE mm.search_log"],
      ["create table in mm", "CREATE TABLE mm.chat_probe (x int)"],
      ["create table in public", "CREATE TABLE public.chat_probe (x int)"],
    ];
    for (const [label, sql] of attempts) {
      let code: string | undefined;
      let message = "succeeded without an error";
      await chat.query("BEGIN");
      try {
        await chat.query(sql);
      } catch (e) {
        code = (e as { code?: string }).code;
        message = errorText(e);
      } finally {
        await chat.query("ROLLBACK").catch(() => undefined);
      }
      check(code === "42501", `${label}: denied — ${message}`);
    }
  } finally {
    await chat.end().catch(() => undefined);
  }
}

// ───────── 9. Reload ─────────

type Snapshot = Record<string, { n: number; hash: string }>;

async function snapshot(db: ClientBase): Promise<Snapshot> {
  const out: Snapshot = {};
  for (const t of LIST_TABLES) {
    const res = await db.query<{ n: string; hash: string }>(
      `SELECT count(*) AS n, md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS hash
         FROM mm.${t} t`,
    );
    out[t] = { n: Number(res.rows[0].n), hash: res.rows[0].hash };
  }
  return out;
}

function snapshotDiff(before: Snapshot, after: Snapshot): string[] {
  return LIST_TABLES.filter((t) => before[t].hash !== after[t].hash).map(
    (t) => `${t}: was ${before[t].n} rows, now ${after[t].n}${before[t].n === after[t].n ? ", contents changed" : ""}`,
  );
}

async function checkReload(db: ClientBase, world: World): Promise<void> {
  section("9. Reload (in a transaction that is rolled back)");
  const before = await snapshot(db);

  await db.query("BEGIN");
  try {
    const stats = await loadLists(db, world);
    const after = await snapshot(db);
    const changed = stats.filter((s) => s.inserted + s.updated + s.markedRemoved + s.deleted > 0);
    check(
      changed.length === 0 && snapshotDiff(before, after).length === 0,
      "rerunning db:load-lists changes neither row counts nor contents",
      [
        LIST_TABLES.map((t) => `${t} ${before[t].n}→${after[t].n}`).join(", "),
        ...changed.map((s) => `${s.table}: inserted ${s.inserted}, updated ${s.updated}`),
        ...snapshotDiff(before, after),
      ],
    );
  } finally {
    await db.query("ROLLBACK");
  }

  // An export with some rows missing: those rows are marked removed, not deleted.
  const openVacancies = new Set(world.vacancies.filter((v) => !v.removedOn).map((v) => v.id));
  const goneEmp = world.employees.filter((e) => !e.removedOn && e.groups.length > 0).at(-1);
  const shrunk = world.employees.filter((e) => !e.removedOn && e.groups.length >= 2).at(-1);
  const goneContact = world.contacts.find((c) => !c.removedOn);
  const goneApp = world.applications[0];
  const goneTeam = world.hiringTeam.find((h) => openVacancies.has(h.vacancyId));
  const keptTeam = world.hiringTeam.find((h) => !openVacancies.has(h.vacancyId));
  if (!goneEmp || !shrunk || !goneContact || !goneApp || !goneTeam || !keptTeam) {
    check(false, "the lists have no rows for the \"row missing from export\" test");
    return;
  }
  const dropped = shrunk.groups.at(-1) as string;
  const smaller: World = {
    ...world,
    employees: world.employees
      .filter((e) => e.id !== goneEmp.id)
      .map((e) => (e.id === shrunk.id ? { ...e, groups: e.groups.slice(0, -1) } : e)),
    contacts: world.contacts.filter((c) => c.id !== goneContact.id),
    applications: world.applications.filter((a) => a.id !== goneApp.id),
    hiringTeam: world.hiringTeam.filter((h) => h !== goneTeam && h !== keptTeam),
  };

  await db.query("BEGIN");
  try {
    const stats = await loadLists(db, smaller);
    const by = new Map(stats.map((s) => [s.table, s]));
    const q = await db.query<{
      emp: string | null;
      emp_groups: string;
      contact: string | null;
      app: string | null;
      has_dropped: boolean;
      gone_team: boolean;
      kept_team: boolean;
    }>(
      `SELECT
         (SELECT to_char(removed_at AT TIME ZONE $8, 'YYYY-MM-DD') FROM mm.employees WHERE id = $1) AS emp,
         (SELECT count(*) FROM mm.employee_groups WHERE employee_id = $1) AS emp_groups,
         (SELECT to_char(removed_at AT TIME ZONE $8, 'YYYY-MM-DD') FROM mm.contacts WHERE id = $2) AS contact,
         (SELECT to_char(removed_at AT TIME ZONE $8, 'YYYY-MM-DD') FROM mm.applications WHERE id = $3) AS app,
         EXISTS (SELECT 1 FROM mm.employee_groups WHERE employee_id = $4 AND group_name = $5) AS has_dropped,
         EXISTS (SELECT 1 FROM mm.hiring_team WHERE vacancy_id = $6 AND employee_id = $7) AS gone_team,
         EXISTS (SELECT 1 FROM mm.hiring_team WHERE vacancy_id = $9 AND employee_id = $10) AS kept_team`,
      [
        goneEmp.id,
        goneContact.id,
        goneApp.id,
        shrunk.id,
        dropped,
        goneTeam.vacancyId,
        goneTeam.employeeId,
        world.timezone,
        keptTeam.vacancyId,
        keptTeam.employeeId,
      ],
    );
    const r = q.rows[0];
    const asOf = world.asOf;
    const sameTotals = ["employees", "contacts", "applications"].every((t) => {
      const s = by.get(t);
      return s !== undefined && s.total === s.inUpload + 1 && s.markedRemoved === 1;
    });
    check(
      sameTotals && r.emp === asOf && r.contact === asOf && r.app === asOf,
      `missing rows are not deleted but marked removed as of the export date ${asOf}: ` +
        `${goneEmp.testId}, ${goneContact.testId}, ${goneApp.testId}`,
    );
    check(
      Number(r.emp_groups) === goneEmp.groups.length && !r.has_dropped,
      `groups of departed ${goneEmp.testId} kept (${r.emp_groups}); ` +
        `group ${dropped} removed from active ${shrunk.testId}`,
    );
    check(
      !r.gone_team && r.kept_team,
      `missing ${rowIdToTestId("employees", goneTeam.employeeId)} removed from the team of open vacancy ` +
        `${rowIdToTestId("vacancies", goneTeam.vacancyId)}; closed vacancy ` +
        `${rowIdToTestId("vacancies", keptTeam.vacancyId)} keeps its last team`,
    );
  } finally {
    await db.query("ROLLBACK");
  }
  const end = await snapshot(db);
  check(snapshotDiff(before, end).length === 0, "after the check the database is the same as before", snapshotDiff(before, end));
}

async function main(): Promise<number> {
  console.log("Checking the database and lists step");
  const world = readWorld();
  const db = createDbClient();
  await db.connect();
  try {
    const mm = await db.query<{ found: boolean }>("SELECT to_regnamespace('mm') IS NOT NULL AS found");
    const found = mm.rows[0].found;
    if (!check(found, "schema mm exists", found ? [] : ["Run npm run db:setup and npm run db:load-lists first"])) {
      return 1;
    }
    await checkSchema(db);
    await checkRows(db, world);
    await checkLookups(db, world);
    await checkPeopleAndHiring(db, world);
    await checkChatUser(world);
    await checkReload(db, world);
  } finally {
    await db.end().catch(() => undefined);
  }
  console.log();
  console.log(`Summary: checks ${total}, errors ${failed}`);
  console.log(failed === 0 ? "ALL MATCH" : "THERE ARE ERRORS");
  return failed === 0 ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error("Check crashed:", errorText(e));
    process.exitCode = 1;
  },
);
