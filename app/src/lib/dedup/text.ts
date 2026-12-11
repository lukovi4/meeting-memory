// Text comparison of two recordings, in plain code (no models):
//
// 1. Keep only spoken words. The parser already moved speaker labels and
//    timestamps into separate fields (turns.speaker_name, turns.offset_sec); a
//    timestamp left in the text ("00:12:34") is stripped. Punctuation is
//    dropped and letters lowercased.
// 2. Split the text into adjacent word pairs.
// 3. Measure the share of the shorter recording's pairs found in the longer
//    one. The shorter one is the base because the other copy may have started
//    later or ended earlier.
//
// Pairs are distinct: the share is how many distinct pairs of the shorter
// recording (the one with fewer distinct pairs) occur in the longer one.

import { words } from "../access/names";

/** Timestamps such as 12:34, 01:02:03, 00:01:02.500 are not spoken words. */
const TIMESTAMP = /\b\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?\b/g;

/** Spoken words of the turns: no timestamps or punctuation, lowercase. */
export function spokenWords(texts: string[]): string[] {
  const out: string[] = [];
  for (const t of texts) out.push(...words(t.replace(TIMESTAMP, " ")));
  return out;
}

/** Distinct adjacent word pairs; turns run on into each other as in the conversation. */
export function wordPairs(ws: string[]): Set<string> {
  const pairs = new Set<string>();
  for (let i = 1; i < ws.length; i++) pairs.add(`${ws[i - 1]} ${ws[i]}`);
  return pairs;
}

export type TextMatch = {
  /** Share of the shorter recording's pairs found in the longer one, 0 to 1. */
  share: number;
  /** Distinct pair counts of the shorter and the longer recording. */
  shortPairs: number;
  longPairs: number;
};

export function textMatch(a: Set<string>, b: Set<string>): TextMatch {
  const [short, long] = a.size <= b.size ? [a, b] : [b, a];
  if (short.size === 0) return { share: 0, shortPairs: 0, longPairs: long.size };
  let found = 0;
  for (const p of short) if (long.has(p)) found++;
  return { share: found / short.size, shortPairs: short.size, longPairs: long.size };
}
