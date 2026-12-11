// Duplicate rules, in plain code (no models). Each step answers yes, no, or
// "none" (not applicable):
// 1. Time: the recordings overlap. "No" means different meetings. "None" if
//    either lacks a start time or duration.
// 2. People: both have exactly the same set of employees matched by email.
//    "No" means different meetings. "None" if either has no participant list
//    or no employee matched by email.
// 3. Text: share of the shorter recording's adjacent word pairs found in the
//    longer one (text.ts). At or above the merge threshold: yes; between the
//    thresholds: unsure; below the hint threshold: different meetings.
//
// Verdict for a pair:
// - merge automatically: text says yes and at least one of time or people was
//   applicable and said yes (recordings without a list rely on time and text,
//   undated ones with a list on people and text);
// - hint to a person ("Possibly the same meeting"): text is unsure, or text
//   says yes but neither time nor people applied;
// - otherwise different meetings.
// No model judges doubtful pairs: the hint goes straight to a person.

import type { DedupRecording, Thresholds } from "./data";
import { type TextMatch, textMatch } from "./text";

export type Step = "yes" | "no" | "none";
export type PairVerdict = "merge" | "hint" | "separate";

export type PairCheck = {
  /** Recording ids, a < b. */
  a: number;
  b: number;
  time: Step;
  people: Step;
  /** Text comparison; null when not needed (time or people said "no"). */
  text: TextMatch | null;
  verdict: PairVerdict;
  why: string;
};

export function timeStep(a: DedupRecording, b: DedupRecording): Step {
  if (a.startedAt === null || b.startedAt === null || a.durationSec === null || b.durationSec === null) {
    return "none";
  }
  const aStart = a.startedAt.getTime();
  const bStart = b.startedAt.getTime();
  const aEnd = aStart + a.durationSec * 1000;
  const bEnd = bStart + b.durationSec * 1000;
  return aStart < bEnd && bStart < aEnd ? "yes" : "no";
}

export function peopleStep(a: DedupRecording, b: DedupRecording): Step {
  if (!a.hasList || !b.hasList || a.employees.length === 0 || b.employees.length === 0) return "none";
  return a.employees.join(",") === b.employees.join(",") ? "yes" : "no";
}

const STEP_TEXT: Record<Step, string> = { yes: "yes", no: "no", none: "n/a" };

export function checkPair(x: DedupRecording, y: DedupRecording, t: Thresholds): PairCheck {
  const [a, b] = x.id < y.id ? [x, y] : [y, x];
  const time = timeStep(a, b);
  const people = peopleStep(a, b);
  const base = { a: a.id, b: b.id, time, people };
  const steps = `time: ${STEP_TEXT[time]}, people: ${STEP_TEXT[people]}`;
  if (time === "no" || people === "no") {
    return { ...base, text: null, verdict: "separate", why: `${steps}: different meetings` };
  }
  const text = textMatch(a.pairs, b.pairs);
  const share = text.share.toFixed(3);
  const onlyText = time === "none" && people === "none";
  if (text.share < t.hint) {
    return { ...base, text, verdict: "separate", why: `${steps}, text ${share} below hint threshold ${t.hint}: different meetings` };
  }
  if (text.share < t.merge) {
    return { ...base, text, verdict: "hint", why: `${steps}, text ${share} between thresholds: hint to a person` };
  }
  if (onlyText) {
    return { ...base, text, verdict: "hint", why: `${steps}, text ${share}, but text is the only signal: hint to a person instead of merging` };
  }
  return { ...base, text, verdict: "merge", why: `${steps}, text ${share} at or above threshold ${t.merge}: same meeting` };
}

/**
 * Which copy is more complete (the meeting's primary recording), in order:
 * 1) has a start time, so the meeting can be dated;
 * 2) has a participant list;
 * 3) more spoken words, i.e. more of the conversation recorded;
 * 4) lower recording id, only as a tie-breaker.
 * Negative means a is more complete than b.
 */
export function compareCompleteness(a: DedupRecording, b: DedupRecording): number {
  const hasTime = (r: DedupRecording) => (r.startedAt === null ? 0 : 1);
  const hasList = (r: DedupRecording) => (r.hasList ? 1 : 0);
  return (
    hasTime(b) - hasTime(a) ||
    hasList(b) - hasList(a) ||
    b.wordCount - a.wordCount ||
    a.id - b.id
  );
}
