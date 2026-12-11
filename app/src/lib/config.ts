// Server-only settings (this module reads API keys). Loads .env from the
// project root, one level above app/; variables already set in the
// environment take precedence.

import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

if (typeof window !== "undefined") {
  throw new Error("config.ts must only be imported on the server");
}

// The server and all scripts run from app/.
export const PROJECT_ROOT = path.resolve(process.cwd(), "..");

function loadRootEnv(): void {
  const file = path.join(PROJECT_ROOT, ".env");
  if (!fs.existsSync(file)) return;
  const values = parseEnv(fs.readFileSync(file, "utf8"));
  for (const [name, value] of Object.entries(values)) {
    if (process.env[name] === undefined && value !== undefined) {
      process.env[name] = value;
    }
  }
}

loadRootEnv();

export const CLAUDE_MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
export const DATABASE_URL =
  process.env.DATABASE_URL ||
  "postgresql://meetmem:meetmem@127.0.0.1:5433/meetmem";
/** Read-only database role for the chat (schema mm); created by `npm run db:setup`. */
export const CHAT_DATABASE_URL =
  process.env.CHAT_DATABASE_URL ||
  "postgresql://meetmem_chat:meetmem_chat@127.0.0.1:5433/meetmem";

export function anthropicApiKey(): string | null {
  return process.env.ANTHROPIC_API_KEY || null;
}

/**
 * Voyage AI key (embeddings and rerank). .env is read once at module load, so
 * a key added after the server started is not seen until a restart; search
 * then falls back to keyword matching.
 */
export function voyageApiKey(): string | null {
  return process.env.VOYAGE_API_KEY || null;
}
