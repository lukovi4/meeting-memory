// Loads the company's lists (the result of readWorld) into schema mm.
//
// - Rows are upserted by the source system's key (external_id); reloading the
//   same data changes nothing.
// - A row missing from the upload is not deleted: it gets removed_at (the
//   upload date) unless already marked.
// - employee_groups and hiring_team have no removed_at. Their contents follow
//   the upload and extra rows are deleted, except for employees who have left
//   (groups stay as on their last day) and closed vacancies (the last hiring
//   team stays).
//
// The caller owns the transaction.

import type { ClientBase } from "pg";

import type { World } from "./world";

export type TableStats = {
  table: string;
  inUpload: number;
  inserted: number;
  updated: number;
  unchanged: number;
  /** Missing from the upload and marked removed in this run. */
  markedRemoved: number;
  /** Rows deleted (only for tables without removed_at). */
  deleted: number;
  total: number;
  /** Rows marked removed in the table; null when the table has no removed_at. */
  removedTotal: number | null;
};

type Col = {
  name: string;
  type: "text" | "text[]" | "bigint" | "timestamptz" | "date";
};

type KeyedRow = { id: number; externalId: string; values: unknown[] };

/** A date without time becomes the start of that day in the company's time zone. */
const dateSql = (p: string, tz: string) => `(${p}::date::timestamp AT TIME ZONE ${tz}::text)`;

async function upsertByExternalId(
  db: ClientBase,
  table: string,
  cols: Col[],
  rows: KeyedRow[],
  timezone: string,
  asOf: string | null,
): Promise<TableStats> {
  const stats: TableStats = {
    table,
    inUpload: rows.length,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    markedRemoved: 0,
    deleted: 0,
    total: 0,
    removedTotal: 0,
  };
  const names = cols.map((c) => c.name);
  for (const row of rows) {
    const params: unknown[] = [row.id, row.externalId];
    const exprs = cols.map((c, i) => {
      params.push(row.values[i]);
      const p = `$${params.length}`;
      if (c.type !== "date") return `${p}::${c.type}`;
      params.push(timezone);
      return dateSql(p, `$${params.length}`);
    });
    const sql = `
      INSERT INTO mm.${table} AS t (id, external_id, ${names.join(", ")})
      VALUES ($1::bigint, $2::text, ${exprs.join(", ")})
      ON CONFLICT (external_id) DO UPDATE
        SET ${names.map((n) => `${n} = excluded.${n}`).join(", ")}
        WHERE (${names.map((n) => `t.${n}`).join(", ")})
          IS DISTINCT FROM (${names.map((n) => `excluded.${n}`).join(", ")})
      RETURNING (xmax = 0) AS inserted`;
    const res = await db.query<{ inserted: boolean }>(sql, params);
    if (res.rowCount === 0) stats.unchanged++;
    else if (res.rows[0].inserted) stats.inserted++;
    else stats.updated++;
  }

  const marked = await db.query(
    `UPDATE mm.${table}
        SET removed_at = COALESCE(${dateSql("$2", "$3")}, now())
      WHERE removed_at IS NULL AND NOT (external_id = ANY($1::text[]))`,
    [rows.map((r) => r.externalId), asOf, timezone],
  );
  stats.markedRemoved = marked.rowCount ?? 0;

  // Rows arrive with ids taken from test ids; advance the sequence so the next
  // row inserted without an id does not collide with them.
  await db.query(
    `SELECT setval(pg_get_serial_sequence('mm.${table}', 'id'),
                   (SELECT COALESCE(max(id), 0) + 1 FROM mm.${table}), false)`,
  );
  return stats;
}

async function countRows(db: ClientBase, s: TableStats): Promise<void> {
  const withRemoved = s.removedTotal !== null;
  const res = await db.query<{ total: string; removed: string | null }>(
    `SELECT count(*) AS total, ${
      withRemoved ? "count(*) FILTER (WHERE removed_at IS NOT NULL)" : "NULL"
    } AS removed FROM mm.${s.table}`,
  );
  s.total = Number(res.rows[0].total);
  s.removedTotal = withRemoved ? Number(res.rows[0].removed) : null;
}

export async function loadLists(db: ClientBase, world: World): Promise<TableStats[]> {
  const tz = world.timezone;
  const asOf = world.asOf;
  const out: TableStats[] = [];

  out.push(
    await upsertByExternalId(
      db,
      "employees",
      [
        { name: "email", type: "text" },
        { name: "alt_emails", type: "text[]" },
        { name: "full_name", type: "text" },
        { name: "removed_at", type: "date" },
      ],
      world.employees.map((e) => ({
        id: e.id,
        externalId: e.externalId,
        values: [e.email, e.altEmails, e.fullName, e.removedOn],
      })),
      tz,
      asOf,
    ),
  );

  out.push(
    await upsertByExternalId(
      db,
      "companies",
      [
        { name: "name", type: "text" },
        { name: "alt_names", type: "text[]" },
        { name: "email_domains", type: "text[]" },
        { name: "owner_employee_id", type: "bigint" },
        { name: "removed_at", type: "date" },
      ],
      world.companies.map((c) => ({
        id: c.id,
        externalId: c.externalId,
        values: [c.name, c.altNames, c.emailDomains, c.ownerEmployeeId, c.removedOn],
      })),
      tz,
      asOf,
    ),
  );

  out.push(
    await upsertByExternalId(
      db,
      "contacts",
      [
        { name: "company_id", type: "bigint" },
        { name: "email", type: "text" },
        { name: "full_name", type: "text" },
        { name: "removed_at", type: "date" },
      ],
      world.contacts.map((c) => ({
        id: c.id,
        externalId: c.externalId,
        values: [c.companyId, c.email, c.fullName, c.removedOn],
      })),
      tz,
      asOf,
    ),
  );

  out.push(
    await upsertByExternalId(
      db,
      "vacancies",
      [
        { name: "title", type: "text" },
        { name: "removed_at", type: "date" },
      ],
      world.vacancies.map((v) => ({
        id: v.id,
        externalId: v.externalId,
        values: [v.title, v.removedOn],
      })),
      tz,
      asOf,
    ),
  );

  out.push(
    await upsertByExternalId(
      db,
      "candidates",
      [
        { name: "email", type: "text" },
        { name: "full_name", type: "text" },
        { name: "removed_at", type: "date" },
      ],
      world.candidates.map((c) => ({
        id: c.id,
        externalId: c.externalId,
        values: [c.email, c.fullName, c.removedOn],
      })),
      tz,
      asOf,
    ),
  );

  // The applications upload has no removal date: a row present in the upload
  // is active (removed_at cleared) even if it went missing before.
  out.push(
    await upsertByExternalId(
      db,
      "applications",
      [
        { name: "candidate_id", type: "bigint" },
        { name: "vacancy_id", type: "bigint" },
        { name: "applied_at", type: "timestamptz" },
        { name: "closed_at", type: "timestamptz" },
        { name: "removed_at", type: "timestamptz" },
      ],
      world.applications.map((a) => ({
        id: a.id,
        externalId: a.externalId,
        values: [a.candidateId, a.vacancyId, a.appliedAt, a.closedAt, null],
      })),
      tz,
      asOf,
    ),
  );

  // Employee groups
  const groupEmp = world.employees.flatMap((e) => e.groups.map(() => e.id));
  const groupName = world.employees.flatMap((e) => e.groups);
  const groups: TableStats = {
    table: "employee_groups",
    inUpload: groupEmp.length,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    markedRemoved: 0,
    deleted: 0,
    total: 0,
    removedTotal: null,
  };
  const gIns = await db.query(
    `INSERT INTO mm.employee_groups (employee_id, group_name)
     SELECT * FROM unnest($1::bigint[], $2::text[])
     ON CONFLICT DO NOTHING`,
    [groupEmp, groupName],
  );
  groups.inserted = gIns.rowCount ?? 0;
  groups.unchanged = groups.inUpload - groups.inserted;
  const gDel = await db.query(
    `DELETE FROM mm.employee_groups g
      USING mm.employees e
      WHERE e.id = g.employee_id
        AND e.removed_at IS NULL
        AND (g.employee_id, g.group_name) NOT IN
            (SELECT * FROM unnest($1::bigint[], $2::text[]))`,
    [groupEmp, groupName],
  );
  groups.deleted = gDel.rowCount ?? 0;
  out.push(groups);

  // Hiring team
  const team: TableStats = {
    table: "hiring_team",
    inUpload: world.hiringTeam.length,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    markedRemoved: 0,
    deleted: 0,
    total: 0,
    removedTotal: null,
  };
  const teamVac = world.hiringTeam.map((h) => h.vacancyId);
  const teamEmp = world.hiringTeam.map((h) => h.employeeId);
  const tIns = await db.query(
    `INSERT INTO mm.hiring_team (vacancy_id, employee_id)
     SELECT * FROM unnest($1::bigint[], $2::bigint[])
     ON CONFLICT DO NOTHING`,
    [teamVac, teamEmp],
  );
  team.inserted = tIns.rowCount ?? 0;
  team.unchanged = team.inUpload - team.inserted;
  const tDel = await db.query(
    `DELETE FROM mm.hiring_team h
      USING mm.vacancies v
      WHERE v.id = h.vacancy_id
        AND v.removed_at IS NULL
        AND (h.vacancy_id, h.employee_id) NOT IN
            (SELECT * FROM unnest($1::bigint[], $2::bigint[]))`,
    [teamVac, teamEmp],
  );
  team.deleted = tDel.rowCount ?? 0;
  out.push(team);

  // Rule settings: updated_at changes only when the value does.
  const settings: TableStats = {
    table: "settings",
    inUpload: world.settings.length,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    markedRemoved: 0,
    deleted: 0,
    total: 0,
    removedTotal: null,
  };
  for (const s of world.settings) {
    const res = await db.query<{ inserted: boolean }>(
      `INSERT INTO mm.settings AS t (key, value, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE
         SET value = excluded.value, updated_at = excluded.updated_at
         WHERE t.value IS DISTINCT FROM excluded.value
       RETURNING (xmax = 0) AS inserted`,
      [s.key, s.value],
    );
    if (res.rowCount === 0) settings.unchanged++;
    else if (res.rows[0].inserted) settings.inserted++;
    else settings.updated++;
  }
  out.push(settings);

  // Group-name settings are checked against actual groups so a typo cannot
  // silently leave the protected group empty.
  const named = await db.query<{ key: string; value: string; members: string }>(
    `SELECT s.key, s.value,
            (SELECT count(*) FROM mm.employee_groups g WHERE g.group_name = s.value) AS members
       FROM mm.settings s
      WHERE s.key IN ('protected_group', 'sales_group')`,
  );
  for (const r of named.rows) {
    if (Number(r.members) === 0) {
      throw new Error(`setting ${r.key} = "${r.value}": no employee is in this group`);
    }
  }

  for (const s of out) await countRows(db, s);
  return out;
}
