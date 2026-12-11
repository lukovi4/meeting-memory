// Parses one recording (transcript file plus metadata) into meeting fields,
// participants and turns. No database access: the loader links people.

import { type MeetingFields, readMeta } from "./meta";
import { detectKind, ParseError, parseTranscript, type TranscriptKind, type Turn } from "./transcript";

/** Parser version, stored per recording to tell which ones need reparsing. */
export const PARSER_VERSION = "ingest-1";

export type ParsedParticipant = {
  displayName: string;
  email: string | null;
  /** "list": from the metadata participant list; "transcript": from speaker labels. */
  source: "list" | "transcript";
};

export type ParsedRecording = {
  kind: TranscriptKind;
  fields: MeetingFields;
  participants: ParsedParticipant[];
  turns: Turn[];
  warnings: string[];
};

export function parseRecording(
  tool: string,
  format: string,
  payload: Buffer,
  metaText: string | null,
): ParsedRecording {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
  } catch {
    throw new ParseError("file is not UTF-8");
  }
  let meta: unknown = null;
  if (metaText !== null) {
    try {
      meta = JSON.parse(metaText);
    } catch {
      throw new ParseError("metadata is not valid JSON");
    }
  }

  const kind = detectKind(tool, format, text);
  const turns = parseTranscript(kind, text);
  if (turns.length === 0) throw new ParseError("file contains no turns");
  const m = readMeta(tool, meta);

  let participants: ParsedParticipant[];
  if (m.participants !== null) {
    participants = m.participants.map((p) => ({ ...p, source: "list" }));
  } else {
    // No list: participants are the distinct speaker labels, without emails.
    const seen = new Set<string>();
    participants = [];
    for (const t of turns) {
      if (t.speaker === null || seen.has(t.speaker)) continue;
      seen.add(t.speaker);
      participants.push({ displayName: t.speaker, email: null, source: "transcript" });
    }
  }
  return { kind, fields: m.fields, participants, turns, warnings: m.warnings };
}
