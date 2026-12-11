// Reads data/recordings/manifest.json (recording id, tool, format, file names)
// and the CLI argument helpers of the loader scripts.

import fs from "node:fs";
import path from "node:path";

import { PROJECT_ROOT } from "../config";

export const RECORDINGS_DIR = path.join(PROJECT_ROOT, "data", "recordings");

export type ManifestEntry = {
  /** Recording id such as R091; only a label, it does not affect parsing. */
  id: string;
  tool: string;
  format: string;
  transcriptFile: string;
  /** Metadata file; null when the tool provided none. */
  metaFile: string | null;
};

export function readManifest(dir: string = RECORDINGS_DIR): ManifestEntry[] {
  const file = path.join(dir, "manifest.json");
  if (!fs.existsSync(file)) throw new Error(`file not found: ${file}`);
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`manifest.json is not valid JSON (${e instanceof Error ? e.message : e})`);
  }
  if (!Array.isArray(data)) throw new Error("manifest.json: expected an array of recordings");
  return data.map((x, i) => {
    const r = (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>;
    const str = (k: string) => (typeof r[k] === "string" && r[k] !== "" ? (r[k] as string) : null);
    const id = str("id");
    const transcriptFile = str("transcript_file");
    if (!id || !transcriptFile) {
      throw new Error(`manifest.json[${i}]: missing id or transcript_file`);
    }
    // Tool and format are validated by the database; errors show up in the summary.
    return {
      id,
      tool: str("tool") ?? "",
      format: str("format") ?? "",
      transcriptFile,
      metaFile: str("meta_file"),
    };
  });
}

/** Filters entries by --only; an unknown id throws. */
export function selectEntries(entries: ManifestEntry[], only: string[]): ManifestEntry[] {
  if (only.length === 0) return entries;
  const known = new Set(entries.map((e) => e.id));
  const unknown = only.filter((id) => !known.has(id));
  if (unknown.length) throw new Error(`not in manifest.json: ${unknown.join(", ")}`);
  const wanted = new Set(only);
  return entries.filter((e) => wanted.has(e.id));
}

/** Values of an option like "--only R091 R092" or "--only R091,R092", up to the next "--". */
export function argList(argv: string[], name: string): string[] {
  const i = argv.indexOf(name);
  if (i < 0) return [];
  const out: string[] = [];
  for (const v of argv.slice(i + 1)) {
    if (v.startsWith("--")) break;
    out.push(...v.split(",").map((x) => x.trim()).filter(Boolean));
  }
  return out;
}

/** Value of an option like "--dir <folder>", or null. */
export function argValue(argv: string[], name: string): string | null {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
}

/** Folder for display: relative to the project root if inside it, absolute otherwise. */
export function shown(dir: string): string {
  const rel = path.relative(PROJECT_ROOT, dir);
  return rel === "" || rel.startsWith("..") || path.isAbsolute(rel) ? dir : rel;
}
