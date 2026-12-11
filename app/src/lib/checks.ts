// Connection checks shared by the `npm run check` script and the server.
// API keys never reach the result: only "found" or "not found", and any key
// inside an error text is replaced with ***.

import Anthropic from "@anthropic-ai/sdk";

import { createClaudeClient } from "./claude";
import { anthropicApiKey, CLAUDE_MODEL, DATABASE_URL, voyageApiKey } from "./config";
import { createDbClient } from "./db";

const EXTENSIONS = ["vector", "pg_textsearch"] as const;
const PROMPT = "Answer in one word: what colour is a clear sky in the daytime?";
// Cyrillic on purpose: the round trip proves the database keeps UTF-8 intact.
const SAMPLE: [string, string] = [
  "Проверка связи: привет, мир",
  "Connection check: hello, world",
];

/** Whether each key is set: Claude (found) and Voyage (voyageFound). */
export type KeyResult = { found: boolean; voyageFound: boolean };

export type DbResult = {
  ok: boolean;
  address: string;
  version?: string;
  roundtrip?: {
    ok: boolean;
    written: [string, string];
    read: [string, string] | null;
  };
  extensions?: { name: string; available: boolean; version: string | null }[];
  error?: string;
  errorText?: string;
};

export type ClaudeResult = {
  ok: boolean;
  model: string;
  skipped?: boolean;
  respondedModel?: string;
  text?: string;
  inputTokens?: number;
  outputTokens?: number;
  elapsedMs?: number;
  stopReason?: string | null;
  error?: string;
  status?: number;
  errorType?: string;
  errorText?: string;
  requestId?: string;
};

/** Masks the Claude and Voyage keys in any text before it is printed. */
export function safe(text: unknown): string {
  let s = text instanceof Error ? text.message : String(text);
  for (const key of [anthropicApiKey(), voyageApiKey()]) if (key) s = s.split(key).join("***");
  return s;
}

export function checkKey(): KeyResult {
  return { found: anthropicApiKey() !== null, voyageFound: voyageApiKey() !== null };
}

export async function checkDb(): Promise<DbResult> {
  const result: DbResult = {
    ok: false,
    address: DATABASE_URL.includes("127.0.0.1:5433")
      ? "127.0.0.1:5433"
      : "from DATABASE_URL",
  };
  const client = createDbClient();
  try {
    await client.connect();
  } catch (e) {
    result.error =
      "could not connect to the database. Is the container running (docker compose up -d)?";
    result.errorText = safe(e).trim();
    return result;
  }
  try {
    const version = await client.query<{ server_version: string }>(
      "SHOW server_version",
    );
    result.version = version.rows[0].server_version;

    await client.query(
      "CREATE TEMP TABLE roundtrip_check (id serial PRIMARY KEY, ru text, en text)",
    );
    const inserted = await client.query<{ id: number }>(
      "INSERT INTO roundtrip_check (ru, en) VALUES ($1, $2) RETURNING id",
      SAMPLE,
    );
    const back = await client.query<{ ru: string; en: string }>(
      "SELECT ru, en FROM roundtrip_check WHERE id = $1",
      [inserted.rows[0].id],
    );
    const row = back.rows[0];
    const read: [string, string] | null = row ? [row.ru, row.en] : null;
    const roundtripOk =
      read !== null && read[0] === SAMPLE[0] && read[1] === SAMPLE[1];
    result.roundtrip = { ok: roundtripOk, written: SAMPLE, read };

    const ext = await client.query<{ name: string; default_version: string }>(
      "SELECT name, default_version FROM pg_available_extensions WHERE name = ANY($1)",
      [[...EXTENSIONS]],
    );
    const found = new Map(ext.rows.map((r) => [r.name, r.default_version]));
    result.extensions = EXTENSIONS.map((name) => ({
      name,
      available: found.has(name),
      version: found.get(name) ?? null,
    }));

    result.ok = roundtripOk;
  } catch (e) {
    const name = e instanceof Error ? e.name : "Error";
    result.error = `database error: ${name}`;
    result.errorText = safe(e).trim();
  } finally {
    await client.end().catch(() => undefined);
  }
  return result;
}

function claudeErrorReason(e: InstanceType<typeof Anthropic.APIError>): string {
  const message = (e.apiMessage ?? e.message ?? "").toLowerCase();
  if (
    e.status === 402 ||
    e.type === "billing_error" ||
    message.includes("credit balance")
  ) {
    return "the account has no credit (top up the balance in the Anthropic console)";
  }
  if (e instanceof Anthropic.AuthenticationError) {
    return "the key was rejected: wrong or revoked key";
  }
  if (e instanceof Anthropic.NotFoundError) {
    return "the model is not available or does not exist";
  }
  if (e instanceof Anthropic.PermissionDeniedError) {
    return "the key has no access (possibly to this model)";
  }
  if (e instanceof Anthropic.RateLimitError) {
    return "rate limit exceeded, try again later";
  }
  if (e instanceof Anthropic.BadRequestError) {
    return "the request was rejected by the service";
  }
  if (typeof e.status === "number" && e.status >= 500) {
    return "error on the service side, try again later";
  }
  return "API error";
}

export async function checkClaude(): Promise<ClaudeResult> {
  const result: ClaudeResult = { ok: false, model: CLAUDE_MODEL };
  const key = anthropicApiKey();
  if (!key) {
    result.skipped = true;
    result.error = "skipped: no key";
    return result;
  }

  const client = createClaudeClient(key);
  const params: Anthropic.MessageCreateParamsNonStreaming = {
    model: CLAUDE_MODEL,
    max_tokens: 64,
    messages: [{ role: "user", content: PROMPT }],
  };
  if (CLAUDE_MODEL.startsWith("claude-sonnet-5-5")) {
    // This is how thinking is turned off on Sonnet 5.5 ("disabled" returns 400).
    params.thinking = { type: "between_tools" };
    params.output_config = { effort: "low" };
  }

  const started = performance.now();
  let response: Anthropic.Message;
  try {
    response = await client.messages.create(params);
  } catch (e) {
    if (e instanceof Anthropic.APIConnectionError) {
      result.error = "no network, or the service did not answer in time";
      result.errorText = safe(e);
    } else if (e instanceof Anthropic.APIError) {
      result.error = claudeErrorReason(e);
      result.status = e.status;
      result.errorType = e.type ?? undefined;
      result.errorText = safe(e.apiMessage ?? e.message);
      result.requestId = e.requestID ?? undefined;
    } else {
      result.error = "unexpected error";
      result.errorText = safe(e);
    }
    return result;
  }
  result.elapsedMs = Math.round(performance.now() - started);

  const text = response.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  result.respondedModel = response.model;
  result.text = text;
  result.inputTokens = response.usage.input_tokens;
  result.outputTokens = response.usage.output_tokens;
  result.stopReason = response.stop_reason;
  result.ok = text.length > 0 && response.stop_reason === "end_turn";
  if (!result.ok) result.error = "the answer is empty or cut off";
  return result;
}
