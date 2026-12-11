// Ordering of search results: Reciprocal Rank Fusion of the keyword and semantic
// lists, display order with a per-meeting quota, and merging of overlapping
// fragments into passages. No database, no network.

/** RRF constant: the usual value from Cormack et al. (2009). */
export const RRF_K = 60;

/**
 * Reciprocal Rank Fusion: each item scores the sum of 1 / (k + rank) over the
 * lists it appears in (rank from 1). Returns ids by descending score; ties go to
 * the best rank in any list, then to the id.
 */
export function rrfFuse(lists: number[][], k = RRF_K): { id: number; score: number }[] {
  const score = new Map<number, number>();
  const best = new Map<number, number>();
  for (const list of lists) {
    list.forEach((id, i) => {
      score.set(id, (score.get(id) ?? 0) + 1 / (k + i + 1));
      best.set(id, Math.min(best.get(id) ?? Infinity, i + 1));
    });
  }
  return [...score]
    .map(([id, s]) => ({ id, score: s }))
    .sort((a, b) => b.score - a.score || best.get(a.id)! - best.get(b.id)! || a.id - b.id);
}

/**
 * Display order: at most perMeetingFirst items per meeting come first (in their
 * order), then the rest (also in order). One long meeting cannot crowd out the
 * others, yet is not lost either.
 */
export function selectionOrder<T>(sorted: T[], meetingOf: (x: T) => number, perMeetingFirst: number): T[] {
  const seen = new Map<number, number>();
  const first: T[] = [];
  const rest: T[] = [];
  for (const x of sorted) {
    const m = meetingOf(x);
    const n = seen.get(m) ?? 0;
    seen.set(m, n + 1);
    (n < perMeetingFirst ? first : rest).push(x);
  }
  return [...first, ...rest];
}

export type Range = { first: number; last: number; relevance: number | null };

/**
 * Fragments of one meeting -> passages: overlapping or adjacent fragments are
 * merged (neighbouring windows overlap by a line or two), and a passage keeps
 * the best score of its fragments. In meeting order.
 */
export function mergeRanges(ranges: Range[]): Range[] {
  const sorted = [...ranges].sort((a, b) => a.first - b.first || a.last - b.last);
  const out: Range[] = [];
  for (const r of sorted) {
    const prev = out[out.length - 1];
    if (prev && r.first <= prev.last + 1) {
      prev.last = Math.max(prev.last, r.last);
      if (r.relevance !== null) prev.relevance = prev.relevance === null ? r.relevance : Math.max(prev.relevance, r.relevance);
    } else out.push({ ...r });
  }
  return out;
}
