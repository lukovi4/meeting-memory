// Shared by the duplicate-merge commands: text similarity across all recording pairs,
// threshold margins and short labels. For people reading the output only; the merge
// itself does not use any of this.

import type { ClientBase } from "pg";

import { type DedupRecording, loadDedupRecordings, readThresholds, type Thresholds } from "../../src/lib/dedup/data";
import { checkPair, peopleStep, type PairVerdict, type Step, timeStep } from "../../src/lib/dedup/rules";
import { textMatch } from "../../src/lib/dedup/text";

type PairShare = {
  a: number;
  b: number;
  share: number;
  time: Step;
  people: Step;
  /** Whether the merge itself would compare texts for this pair (neither time nor people say "no"). */
  reachesText: boolean;
  verdict: PairVerdict;
};

/** Share of matching word pairs for every pair of recordings, not only those the merge compares. */
export async function allPairShares(db: ClientBase): Promise<{ pairs: PairShare[]; thresholds: Thresholds; recs: DedupRecording[] }> {
  const thresholds = await readThresholds(db);
  const recs = await loadDedupRecordings(db);
  const pairs: PairShare[] = [];
  for (let i = 0; i < recs.length; i++) {
    for (let j = i + 1; j < recs.length; j++) {
      const a = recs[i];
      const b = recs[j];
      const time = timeStep(a, b);
      const people = peopleStep(a, b);
      pairs.push({
        a: a.id,
        b: b.id,
        share: textMatch(a.pairs, b.pairs).share,
        time,
        people,
        reachesText: time !== "no" && people !== "no",
        verdict: checkPair(a, b, thresholds).verdict,
      });
    }
  }
  return { pairs, thresholds, recs };
}

export const fmt = (x: number) => x.toFixed(3);

/** Histogram with 0.05-wide bins; empty bins are omitted. */
export function histogram(values: number[]): string[] {
  const bins = new Array<number>(20).fill(0);
  for (const v of values) bins[Math.min(19, Math.floor(v * 20 + 1e-9))]++;
  const out: string[] = [];
  bins.forEach((n, i) => {
    if (n) out.push(`${(i / 20).toFixed(2)}–${((i + 1) / 20).toFixed(2)}: ${n}`);
  });
  return out;
}

/** Nearest values below and above a threshold, with the margin to each. */
export function margin(values: number[], t: number): string {
  const below = values.filter((v) => v < t);
  const above = values.filter((v) => v >= t);
  const lo = below.length ? Math.max(...below) : null;
  const hi = above.length ? Math.min(...above) : null;
  const side = (v: number | null, label: string) =>
    v === null ? `${label}: no pairs` : `${label} ${fmt(v)} (margin ${fmt(Math.abs(t - v))})`;
  return `${side(lo, "nearest below")}; ${side(hi, "nearest above")}`;
}

/** Database summary: recordings, meetings, multi-recording meetings, duplicate prompts. */
export async function dedupTotals(db: ClientBase): Promise<string[]> {
  const r = (
    await db.query<{ recs: string; meets: string; multi: string; q: string; yes: string; no: string }>(
      `SELECT (SELECT count(*) FROM mm.recordings) AS recs,
              (SELECT count(*) FROM mm.meetings) AS meets,
              (SELECT count(*) FROM (SELECT meeting_id FROM mm.recordings GROUP BY meeting_id HAVING count(*) > 1) x) AS multi,
              (SELECT count(*) FROM mm.questions WHERE kind = 'is_same_meeting') AS q,
              (SELECT count(*) FROM mm.questions WHERE kind = 'is_same_meeting' AND answer = 'yes') AS yes,
              (SELECT count(*) FROM mm.questions WHERE kind = 'is_same_meeting' AND answer = 'no') AS no`,
    )
  ).rows[0];
  return [
    `Recordings: ${r.recs}, meetings: ${r.meets}, of them with two or more recordings: ${r.multi}`,
    `"Is this the same meeting?" questions: ${r.q} (yes — ${r.yes}, no — ${r.no}, unanswered — ${Number(r.q) - Number(r.yes) - Number(r.no)})`,
  ];
}

export const STEP_LABEL: Record<Step, string> = { yes: "yes", no: "no", none: "—" };
export const VERDICT_LABEL: Record<PairVerdict, string> = {
  merge: "auto-merge",
  hint: "prompt",
  separate: "separate",
};
