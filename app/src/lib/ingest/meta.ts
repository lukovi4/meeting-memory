// Meeting metadata (meta.json) -> common fields. Each tool names them differently:
//
//   field          Meet                    Zoom                     Teams
//   title          title                   topic                    subject
//   organizer      organizer.email         host_email               organizer.upn
//   start          startTime               start_time               startDateTime
//   duration       endTime − startTime     duration (minutes)       endDateTime − startDateTime
//   language       languageCode "en-US"    transcript_language      spokenLanguage "en-US"
//                                          "English"
//   participants   attendees:              participants:            attendanceRecords:
//                  First name + Last name, Name (Original Name),    identity.displayName,
//                  Email ("" = none)       User Email ("" = none)   emailAddress (null = none)
//
// Anything missing from the metadata is null, never an empty string or a guess.
// Emails are lowercased; languages become two-letter codes ("en-US", "English" -> "en").

import { normalizeEmail } from "../db/world";
import { ParseError } from "./transcript";

export type MeetingFields = {
  title: string | null;
  organizerEmail: string | null;
  /** ISO 8601 timestamp in UTC. */
  startedAt: string | null;
  durationSec: number | null;
  language: string | null;
};

export type ListedParticipant = { displayName: string; email: string | null };

export type MetaResult = {
  fields: MeetingFields;
  /** Participant list from the metadata; null when absent or empty. */
  participants: ListedParticipant[] | null;
  warnings: string[];
};

type Obj = Record<string, unknown>;

function obj(v: unknown): Obj | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : null;
}

function at(v: unknown, ...keys: string[]): unknown {
  let cur = v;
  for (const k of keys) cur = obj(cur)?.[k];
  return cur;
}

function text(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s === "" ? null : s;
}

function email(v: unknown): string | null {
  return typeof v === "string" ? normalizeEmail(v) : null;
}

const LANGUAGE_NAMES: Record<string, string> = {
  english: "en",
  russian: "ru",
  german: "de",
  french: "fr",
  spanish: "es",
  italian: "it",
  portuguese: "pt",
  dutch: "nl",
  polish: "pl",
  ukrainian: "uk",
  chinese: "zh",
  japanese: "ja",
};

class Reader {
  warnings: string[] = [];

  time(v: unknown, name: string): string | null {
    const s = text(v);
    if (s === null) return null;
    const ms = Date.parse(s);
    if (!/^\d{4}-\d{2}-\d{2}T/.test(s) || Number.isNaN(ms)) {
      this.warnings.push(`${name} "${s}" is not a timestamp, ignored`);
      return null;
    }
    return new Date(ms).toISOString();
  }

  between(start: string | null, end: string | null): number | null {
    if (start === null || end === null) return null;
    const sec = Math.round((Date.parse(end) - Date.parse(start)) / 1000);
    if (sec < 0) {
      this.warnings.push("meeting ends before it starts, duration ignored");
      return null;
    }
    return sec;
  }

  minutes(v: unknown, name: string): number | null {
    if (v === undefined || v === null || v === "") return null;
    const n = typeof v === "number" ? v : Number(v);
    if (!Number.isFinite(n) || n < 0) {
      this.warnings.push(`${name} "${String(v)}" is not a number of minutes, ignored`);
      return null;
    }
    return Math.round(n * 60);
  }

  language(v: unknown): string | null {
    const s = text(v);
    if (s === null) return null;
    const tag = /^([a-z]{2,3})(?:[-_][a-z0-9]+)*$/i.exec(s);
    if (tag) return tag[1].toLowerCase();
    const byName = LANGUAGE_NAMES[s.toLowerCase()];
    if (byName) return byName;
    this.warnings.push(`language "${s}" not recognized, stored as is`);
    return s;
  }

  participants(
    list: unknown,
    pick: (row: unknown) => { displayName: string | null; email: string | null },
  ): ListedParticipant[] | null {
    if (!Array.isArray(list) || list.length === 0) return null;
    const out: ListedParticipant[] = [];
    list.forEach((row, i) => {
      const p = pick(row);
      if (p.displayName === null) {
        this.warnings.push(`participant #${i + 1} has no name, skipped${p.email ? ` (${p.email})` : ""}`);
      } else {
        out.push({ displayName: p.displayName, email: p.email });
      }
    });
    return out;
  }
}

export function readMeta(tool: string, meta: unknown): MetaResult {
  const r = new Reader();
  const m = obj(meta);
  if (m === null) {
    if (meta !== null && meta !== undefined) r.warnings.push("metadata is not a JSON object, ignored");
    return {
      fields: { title: null, organizerEmail: null, startedAt: null, durationSec: null, language: null },
      participants: null,
      warnings: r.warnings,
    };
  }

  if (tool === "meet") {
    const start = r.time(m.startTime, "startTime");
    const end = r.time(m.endTime, "endTime");
    return {
      fields: {
        title: text(m.title),
        organizerEmail: email(at(m, "organizer", "email")),
        startedAt: start,
        durationSec: r.between(start, end),
        language: r.language(m.languageCode),
      },
      participants: r.participants(m.attendees, (a) => {
        const name = [text(at(a, "First name")), text(at(a, "Last name"))].filter(Boolean).join(" ");
        return { displayName: name || null, email: email(at(a, "Email")) };
      }),
      warnings: r.warnings,
    };
  }

  if (tool === "zoom") {
    return {
      fields: {
        title: text(m.topic),
        organizerEmail: email(m.host_email),
        startedAt: r.time(m.start_time, "start_time"),
        durationSec: r.minutes(m.duration, "duration"),
        language: r.language(m.transcript_language),
      },
      participants: r.participants(m.participants, (p) => ({
        displayName: text(at(p, "Name (Original Name)")),
        email: email(at(p, "User Email")),
      })),
      warnings: r.warnings,
    };
  }

  if (tool === "teams") {
    const start = r.time(m.startDateTime, "startDateTime");
    const end = r.time(m.endDateTime, "endDateTime");
    return {
      fields: {
        title: text(m.subject),
        organizerEmail: email(at(m, "organizer", "upn")),
        startedAt: start,
        durationSec: r.between(start, end),
        language: r.language(m.spokenLanguage),
      },
      participants: r.participants(m.attendanceRecords, (p) => ({
        displayName: text(at(p, "identity", "displayName")),
        email: email(at(p, "emailAddress")),
      })),
      warnings: r.warnings,
    };
  }

  throw new ParseError(`tool "${tool}" is not supported`);
}
