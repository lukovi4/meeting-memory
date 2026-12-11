// Splits a transcript into turns. File kinds:
//
//   meet_doc      Meet, .txt: header, "Attendees", "Transcript", lines "Name: text"
//   zoom_vtt      Zoom, .vtt: timed cues, "Name: text"
//   teams_vtt     Teams, .vtt: timed cues, <v Name>text</v>
//   teams_blocks  Teams, .txt without times: speaker line, text below, blocks separated by blank lines
//   plain_text    .txt without names or times: continuous text, split into turns by sentence
//   zoom_lines    Zoom, .txt without times: lines "Name: text" (not present in the sample data)
//
// Zoom and Teams split long utterances into cues: consecutive cues of one
// speaker are joined with a space and take the first cue's time. Text is kept
// verbatim, recognition errors included.

export type TranscriptKind =
  | "meet_doc"
  | "zoom_vtt"
  | "teams_vtt"
  | "teams_blocks"
  | "plain_text"
  | "zoom_lines";

export const KIND_LABEL: Record<TranscriptKind, string> = {
  meet_doc: "Meet document",
  zoom_vtt: "Zoom VTT",
  teams_vtt: "Teams VTT",
  teams_blocks: "Teams blocks",
  plain_text: "plain text",
  zoom_lines: "Zoom lines",
};

export type Turn = {
  /** Speaker label as in the file; null when there is none. */
  speaker: string | null;
  /** Seconds from the start of the recording; null when the file has no times. */
  offsetSec: number | null;
  text: string;
};

/** Unparseable file: only the raw recording is kept and the reason goes to the summary. */
export class ParseError extends Error {}

const MEET_DISCLAIMER = "This editable transcript was computer generated and might contain errors.";
const MEET_ENDED = /^Meeting ended after \d+:\d{2}:\d{2}$/;

function lines(text: string): string[] {
  return text.replace(/^﻿/, "").split(/\r?\n/);
}

function nonEmptyLines(text: string): string[] {
  return lines(text).filter((l) => l.trim() !== "");
}

export function detectKind(tool: string, format: string, text: string): TranscriptKind {
  if (format === "vtt") {
    if (!/^﻿?WEBVTT/.test(text)) throw new ParseError(".vtt file does not start with WEBVTT");
    if (tool === "zoom") return "zoom_vtt";
    if (tool === "teams") return "teams_vtt";
  }
  if (format === "txt") {
    if (tool === "meet") return "meet_doc";
    if (tool === "zoom") return "zoom_lines";
    // Plain text is a single line; Teams blocks have at least two.
    if (tool === "teams") return nonEmptyLines(text).length === 1 ? "plain_text" : "teams_blocks";
  }
  throw new ParseError(`file kind ${tool || "?"}/${format || "?"} is not supported`);
}

/** "Name: text" -> speaker and text; a line without ": " has no speaker. */
function splitColon(line: string): { speaker: string | null; text: string } {
  const i = line.indexOf(": ");
  if (i <= 0) return { speaker: null, text: line.trim() };
  return { speaker: line.slice(0, i).trim(), text: line.slice(i + 2).trim() };
}

/** "<v Name>text</v>" -> speaker and text. */
function splitVoice(payload: string): { speaker: string | null; text: string } {
  const m = /^<v(?:\.[^\s>]+)*\s+([^>]*)>([\s\S]*?)(?:<\/v>)?$/.exec(payload);
  if (!m) return { speaker: null, text: payload.trim() };
  return { speaker: m[1].trim() || null, text: m[2].trim() };
}

/** "00:01:05.932" or "01:05.932" -> seconds. */
function vttSeconds(s: string): number {
  const m = /^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})$/.exec(s.trim());
  if (!m) throw new ParseError(`time "${s.trim()}" is not in HH:MM:SS.mmm format`);
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

/** Joins consecutive cues of one speaker into one turn timed at the first cue. */
function mergeConsecutive(cues: Turn[]): Turn[] {
  const out: Turn[] = [];
  for (const c of cues) {
    const last = out[out.length - 1];
    if (last && c.speaker !== null && last.speaker === c.speaker) {
      last.text += " " + c.text;
    } else {
      out.push({ ...c });
    }
  }
  return out;
}

function parseVtt(text: string, voiceTags: boolean): Turn[] {
  const ls = lines(text);
  const cues: Turn[] = [];
  let i = 0;
  while (i < ls.length && ls[i].trim() !== "") i++; // WEBVTT header
  while (i < ls.length) {
    if (ls[i].trim() === "") {
      i++;
      continue;
    }
    const block: string[] = [];
    while (i < ls.length && ls[i].trim() !== "") block.push(ls[i++]);
    const t = block.findIndex((l) => l.includes("-->"));
    if (t < 0) {
      if (/^(NOTE|STYLE|REGION)\b/.test(block[0])) continue;
      throw new ParseError(`cue without timing: "${block[0].slice(0, 60)}"`);
    }
    const start = vttSeconds(block[t].split("-->")[0]);
    const payload = block.slice(t + 1).join(" ").trim();
    if (payload === "") continue;
    const { speaker, text: said } = voiceTags ? splitVoice(payload) : splitColon(payload);
    if (said === "") continue;
    cues.push({ speaker, offsetSec: Math.floor(start), text: said });
  }
  return mergeConsecutive(cues);
}

function parseMeetDoc(text: string): Turn[] {
  const ls = lines(text);
  const header = ls.findIndex((l, i) => i > 0 && l.trim() === "Transcript");
  if (header < 0) throw new ParseError('Meet document has no "Transcript" line');
  let body = ls.slice(header + 1);
  if (body[0]?.trim() === MEET_DISCLAIMER) body = body.slice(1);
  // In a Meet document every line is a separate turn; nothing to join.
  return body
    .map((l) => l.trim())
    .filter((l) => l !== "" && !MEET_ENDED.test(l))
    .map((l) => ({ ...splitColon(l), offsetSec: null }))
    .filter((t) => t.text !== "");
}

function parseTeamsBlocks(text: string): Turn[] {
  const blocks = text
    .replace(/^﻿/, "")
    .split(/\r?\n[ \t]*\r?\n/)
    .map((b) => b.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))
    .filter((b) => b.length > 0);
  const cues = blocks.map((b): Turn => {
    if (b.length < 2) throw new ParseError(`block without text or speaker: "${b[0].slice(0, 60)}"`);
    return { speaker: b[0], offsetSec: null, text: b.slice(1).join(" ") };
  });
  return mergeConsecutive(cues);
}

function parseZoomLines(text: string): Turn[] {
  return mergeConsecutive(
    nonEmptyLines(text).map((l) => ({ ...splitColon(l.trim()), offsetSec: null })),
  );
}

/**
 * Splits continuous text into sentences. A boundary is ".", "?", "!" or "…"
 * (optionally followed by a quote or bracket), then whitespace, then a
 * non-lowercase letter, so "closer... better?" stays whole.
 */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (const m of text.matchAll(/[.!?…]+["'»”)\]]*\s+/gu)) {
    const end = (m.index ?? 0) + m[0].length;
    if (end < text.length && /\p{Ll}/u.test(text[end])) continue;
    out.push(text.slice(start, end).trim());
    start = end;
  }
  out.push(text.slice(start).trim());
  return out.filter((s) => s !== "");
}

export function parseTranscript(kind: TranscriptKind, text: string): Turn[] {
  switch (kind) {
    case "meet_doc":
      return parseMeetDoc(text);
    case "zoom_vtt":
      return parseVtt(text, false);
    case "teams_vtt":
      return parseVtt(text, true);
    case "teams_blocks":
      return parseTeamsBlocks(text);
    case "zoom_lines":
      return parseZoomLines(text);
    case "plain_text":
      return splitSentences(text.replace(/^﻿/, "").trim()).map((s) => ({
        speaker: null,
        offsetSec: null,
        text: s,
      }));
  }
}
