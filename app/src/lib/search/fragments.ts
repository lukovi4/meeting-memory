// Search fragments: windows of whole consecutive lines of a recording, with a
// header describing that recording.
//
// A window takes whole lines in order until it holds FRAGMENT_TARGET_WORDS
// words. Neighbouring windows overlap by one line, or by two if the window's
// last line is short (under SHORT_TURN_WORDS words, e.g. "yes", "got it"), so
// that an answer is not separated from its question. A tail shorter than a
// third of a window joins the last window. A single very long line stays one
// window: the embedding model reads up to 32k tokens, and citations always
// point to whole lines.
//
// The window size was chosen by comparing word-based windows on a question
// set; time-based windows of 1–2 minutes would hold only 2–4 lines and 40–80
// words here, since the synthetic transcripts are much sparser than real speech.
//
// The header holds the meeting title, date (Berlin), the recording's clients and
// the participants with their side (as "who" in the chat), so the side is not
// repeated on each line.

/** Words of text per window. */
export const FRAGMENT_TARGET_WORDS = 150;
/** Lines shorter than this are "short": a window ending with one overlaps the next by two lines. */
export const SHORT_TURN_WORDS = 8;
/** Maximum participants listed in a header (the rest become "and N more"). */
const HEADER_MAX_PEOPLE = 12;

export type FragmentTurn = { seq: number; speaker: string | null; offsetSec: number | null; text: string };

export type WindowOptions = {
  /** Words per window. */
  targetWords: number;
  /**
   * If set and lines have timings, a window also closes once this many seconds
   * have passed from its start to the next line (for comparing window sizes;
   * off by default).
   */
  maxSeconds?: number | null;
};

export function wordCount(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

/** Windows as [from, to] indices into `turns`, inclusive. Turns must be sorted by seq. */
export function windowRanges(turns: FragmentTurn[], opts: WindowOptions): [number, number][] {
  const words = turns.map((t) => wordCount(t.text));
  const ranges: [number, number][] = [];
  const n = turns.length;
  let start = 0;
  while (start < n) {
    let end = start; // exclusive
    let w = 0;
    while (end < n) {
      w += words[end];
      end++;
      if (w >= opts.targetWords) break;
      if (opts.maxSeconds && end < n) {
        const a = turns[start].offsetSec;
        const b = turns[end].offsetSec;
        if (a !== null && b !== null && b - a >= opts.maxSeconds) break;
      }
    }
    // A tail shorter than a third of a window joins this window.
    if (end < n) {
      const rest = words.slice(end).reduce((s, x) => s + x, 0);
      if (rest < opts.targetWords / 3) end = n;
    }
    ranges.push([start, end - 1]);
    if (end >= n) break;
    const overlap = words[end - 1] < SHORT_TURN_WORDS && end - 2 > start ? 2 : 1;
    start = Math.max(end - overlap, start + 1);
  }
  return ranges;
}

export type HeaderInfo = {
  title: string;
  /** YYYY-MM-DD in Europe/Berlin; null if unknown. */
  date: string | null;
  clients: string[];
  /** Participants: name (with linked full name) and side. */
  people: { name: string; who: string }[];
};

export function buildHeader(h: HeaderInfo): string {
  const lines = [`Meeting: ${h.title}`];
  if (h.date) lines.push(`Date: ${h.date}`);
  if (h.clients.length) lines.push(`Client: ${h.clients.join(", ")}`);
  if (h.people.length) {
    const shown = h.people.slice(0, HEADER_MAX_PEOPLE).map((p) => `${p.name} (${p.who})`);
    const more = h.people.length - shown.length;
    lines.push(`Participants: ${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}`);
  }
  return lines.join("\n");
}

export function fragmentBody(turns: FragmentTurn[]): string {
  return turns.map((t) => `${t.speaker?.trim() || "Unknown speaker"}: ${t.text.trim()}`).join("\n");
}

const LANGUAGE_CONFIG: Record<string, string> = { en: "english", ru: "russian", de: "german", fr: "french", es: "spanish" };
const CYRILLIC = /[а-яё]/i;

/** Text search config of a fragment: russian if it contains Cyrillic (that config also stems Latin words as English), otherwise by the recording's language. */
export function tsConfigFor(language: string | null, text: string): string {
  if (CYRILLIC.test(text)) return "russian";
  return (language && LANGUAGE_CONFIG[language]) || "simple";
}

export type BuiltFragment = {
  firstSeq: number;
  lastSeq: number;
  header: string;
  text: string;
  tsConfig: string;
  words: number;
  turns: number;
};

/** Fragments of one recording. */
export function buildFragments(turns: FragmentTurn[], header: HeaderInfo, language: string | null, opts: WindowOptions): BuiltFragment[] {
  const head = buildHeader(header);
  return windowRanges(turns, opts).map(([a, b]) => {
    const part = turns.slice(a, b + 1);
    const text = fragmentBody(part);
    return {
      firstSeq: part[0].seq,
      lastSeq: part[part.length - 1].seq,
      header: head,
      text,
      tsConfig: tsConfigFor(language, text),
      words: part.reduce((s, t) => s + wordCount(t.text), 0),
      turns: part.length,
    };
  });
}

/** What goes to the embedding model and the reranker: header and text. */
export function fragmentDocument(header: string, text: string): string {
  return `${header}\n\n${text}`;
}
