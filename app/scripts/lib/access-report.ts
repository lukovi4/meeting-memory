// Shared by the access commands: display labels and a database summary.
// Labels are for people reading the output only; the rules never use them.

import type { ClientBase } from "pg";

export type Labels = {
  recording: Map<number, string>;
  employee: Map<number, string>;
  company: Map<number, string>;
  vacancy: Map<number, string>;
  candidate: Map<number, string>;
};

/** Recording id → file name without extension (R027); people and companies → names. */
export async function loadLabels(db: ClientBase): Promise<Labels> {
  const map = async (sql: string) => {
    const res = await db.query<{ id: string; label: string }>(sql);
    return new Map(res.rows.map((r) => [Number(r.id), r.label]));
  };
  return {
    recording: await map(
      `SELECT r.id, coalesce(regexp_replace(rr.file_name, '\\.[^.]*$', ''), 'recording ' || r.id) AS label
         FROM mm.recordings r JOIN mm.raw_recordings rr ON rr.id = r.raw_id`,
    ),
    employee: await map("SELECT id, email AS label FROM mm.employees"),
    company: await map("SELECT id, name AS label FROM mm.companies"),
    vacancy: await map("SELECT id, title AS label FROM mm.vacancies"),
    candidate: await map("SELECT id, full_name AS label FROM mm.candidates"),
  };
}

const RULE_LABEL: Record<number, string> = {
  1: "1 protected people",
  2: "2 interview",
  3: "3 client",
  4: "4 default",
};

/** Database summary: rules, base audience, groups, client links, questions, manual grants. */
export async function accessTotals(db: ClientBase): Promise<string[]> {
  const q = async (sql: string) => (await db.query<{ k: string; n: string }>(sql)).rows;
  const fmt = (rows: { k: string; n: string }[]) =>
    rows.length ? rows.map((r) => `${r.k} — ${r.n}`).join(", ") : "none";
  const out: string[] = [];
  out.push(
    `Recordings with computed access: ${(await q("SELECT 'all' AS k, count(*)::text AS n FROM mm.recording_access"))[0].n}`,
  );
  const rules = await q(
    "SELECT rule_no::text AS k, count(*)::text AS n FROM mm.recording_access GROUP BY rule_no ORDER BY rule_no",
  );
  out.push(`By rule: ${rules.map((r) => `${RULE_LABEL[Number(r.k)] ?? r.k} — ${r.n}`).join(", ")}`);
  out.push(
    `Always visible to: ${fmt(await q("SELECT base_audience AS k, count(*)::text AS n FROM mm.recording_access GROUP BY 1 ORDER BY 1"))}`,
  );
  out.push(
    `Open beyond participants to: ${fmt(
      await q(`SELECT coalesce(g.group_name, 'hiring team ' || v.external_id) AS k, count(*)::text AS n
                 FROM mm.recording_groups g LEFT JOIN mm.vacancies v ON v.id = g.vacancy_id
                GROUP BY 1 ORDER BY 1`),
    )}`,
  );
  out.push(
    `Client links: ${fmt(await q("SELECT matched_by AS k, count(*)::text AS n FROM mm.recording_companies GROUP BY 1 ORDER BY 1"))}` +
      `; recordings with a link ${(await q("SELECT 'r' AS k, count(DISTINCT recording_id)::text AS n FROM mm.recording_companies"))[0].n}`,
  );
  out.push(
    `Access questions: ${fmt(
      await q(`SELECT kind AS k, count(*)::text || ' (answered ' || count(answer)::text || ')' AS n
                 FROM mm.questions WHERE kind <> 'is_same_meeting' GROUP BY 1 ORDER BY 1`),
    )}`,
  );
  out.push(
    `Manual grants: ${fmt(
      await q(`SELECT coalesce(mg.grantee_group, 'hiring team ' || v.external_id, 'employee') ||
                      CASE WHEN mg.revoked_at IS NULL THEN '' ELSE ' (revoked)' END AS k,
                      count(*)::text AS n
                 FROM mm.manual_grants mg LEFT JOIN mm.vacancies v ON v.id = mg.vacancy_id
                GROUP BY 1 ORDER BY 1`),
    )}`,
  );
  return out;
}
