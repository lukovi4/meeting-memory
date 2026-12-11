// Voyage AI client: embeddings and reranking, server only. Plain fetch, no SDK;
// the key comes from config.ts and goes only into the request header, and error
// messages pass through safe() so it never leaks.
//
// API facts (docs.voyageai.com): POST /v1/embeddings { input, model, input_type,
// output_dimension, output_dtype, truncation } -> { data: [{ embedding, index }],
// usage: { total_tokens } }, up to 1000 texts and 120k tokens per request;
// voyage-4-large defaults to 1024 dimensions. POST /v1/rerank { query, documents,
// model, top_k, truncation } -> { data: [{ index, relevance_score }], usage },
// up to 1000 documents and 600k tokens per request (query tokens x documents +
// document tokens). Rate limiting is HTTP 429.
//
// Reduced limits: until a payment method is added to the Voyage account, the
// service allows 3 requests and 10k tokens per minute and rejects any request
// over 10k tokens outright. So this module keeps its own per-model count of the
// last minute: after such a 429 it splits requests into chunks of up to 3.4k
// estimated tokens and waits for room in the minute before each request. The
// flag expires after REDUCED_TTL_MS and is set again only if the service
// rejects again (a payment method may be added while the dev server keeps
// running). VOYAGE_REDUCED_LIMITS=1 or setVoyageWaitPolicy({ reduced: true })
// turns it on permanently. How long to wait for room is the caller's choice:
// the chat waits a couple of seconds and otherwise does without the service,
// while builds and measurements wait as long as needed.

import { safe } from "../checks";
import { voyageApiKey } from "../config";

export const EMBEDDING_MODEL = "voyage-4-large";
export const EMBEDDING_DIM = 1024;
export const RERANK_MODEL = "rerank-3";

const BASE_URL = "https://api.voyageai.com/v1";
/** Per-request limits for embeddings: texts, and estimated tokens with a safety margin. */
const MAX_BATCH_TEXTS = 1000;
const MAX_BATCH_TOKENS_EST = 90_000;
/** Per-request limits for reranking: documents, and estimated tokens with a margin (the API allows 600k). */
const MAX_RERANK_DOCS = 1000;
const MAX_RERANK_TOKENS_EST = 400_000;
/**
 * Reduced limits (no payment method): 3 requests and 10k tokens per minute.
 * Requests are capped at 3.4k estimated tokens (the estimate runs about a
 * quarter high), so three requests fit in a minute rather than one.
 */
const REDUCED = { rpm: 3, tpm: 9_500, requestTokens: 3_400 };
/** How long the reduced-limits flag lasts after a rejection before normal requests resume. */
export const REDUCED_TTL_MS = 10 * 60_000;

export type VoyageErrorKind = "no_key" | "http" | "rate_limit" | "network" | "timeout" | "bad_response";

export class VoyageError extends Error {
  constructor(
    message: string,
    readonly kind: VoyageErrorKind,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

/** Short reason for people and the model why the service failed, without the key or request details. */
export function voyageFailureText(e: unknown): string {
  if (e instanceof VoyageError) {
    switch (e.kind) {
      case "no_key":
        return "the search service is not configured";
      case "rate_limit":
        return "the search service is busy (rate limit)";
      case "timeout":
        return "the search service did not answer in time";
      case "network":
        return "the search service could not be reached";
      default:
        return "the search service returned an error";
    }
  }
  return "the search service failed";
}

export type CallOptions = {
  /** Timeout per request, ms. */
  timeoutMs?: number;
  /** Retries on 429 and 5xx. */
  retries?: number;
  /** Maximum wait for rate-limit room under reduced limits; defaults to setVoyageWaitPolicy. */
  maxWaitMs?: number;
  signal?: AbortSignal;
};

type Kind = "embed" | "rerank";

type VoyageState = {
  tokens: { embed: number; rerank: number; requests: number };
  window: Record<Kind, { at: number; tokens: number }[]>;
  /** Reduced limits apply until this time (ms) after a rejection; 0 = not in effect. */
  reducedUntil: number;
  /** Reduced limits were set explicitly and do not expire. */
  forced: boolean;
  maxWaitMs: number;
};

/**
 * Process state: token usage, the per-minute window, limit mode and wait
 * policy. Kept on globalThis to survive module reloads in the dev server.
 */
const state = globalThis as typeof globalThis & { __voyageLimits?: VoyageState };
function freshState(): VoyageState {
  return {
    tokens: { embed: 0, rerank: 0, requests: 0 },
    window: { embed: [], rerank: [] },
    reducedUntil: 0,
    forced: process.env.VOYAGE_REDUCED_LIMITS === "1",
    maxWaitMs: 2000,
  };
}
function st(): VoyageState {
  return (state.__voyageLimits ??= freshState());
}

/** Clock and sleep; checks replace them to avoid waiting for minutes. */
let clock: () => number = () => Date.now();
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let sleep: (ms: number) => Promise<void> = realSleep;

/** Whether reduced limits apply now; clears an expired flag. */
function reducedNow(): boolean {
  const s = st();
  if (s.forced) return true;
  if (s.reducedUntil === 0) return false;
  if (clock() < s.reducedUntil) return true;
  s.reducedUntil = 0;
  debug("reduced limits expired: back to normal requests");
  return false;
}

/** The service rejected a request under reduced limits: set (or extend) the flag. */
function markReduced(): void {
  st().reducedUntil = clock() + REDUCED_TTL_MS;
}

/** For checks only (scripts/chat-check-tools.ts): replace the clock and sleep, reset the state. */
export const voyageStateForChecks = {
  setClock(fn: (() => number) | null, sleepFn: ((ms: number) => Promise<void>) | null = null): void {
    clock = fn ?? (() => Date.now());
    sleep = sleepFn ?? realSleep;
  },
  reset(): void {
    state.__voyageLimits = freshState();
  },
  reducedUntil(): number {
    return st().reducedUntil;
  },
};

/** Voyage tokens used by this process (for run reports). */
export function voyageTokensUsed(): { embed: number; rerank: number; requests: number } {
  return { ...st().tokens };
}

/** Whether reduced limits are in effect (a recent rejection, or set explicitly). */
export function voyageReducedLimits(): boolean {
  return reducedNow();
}

/** How long to wait for rate-limit room before a request; optionally force reduced limits on or off. */
export function setVoyageWaitPolicy(p: { maxWaitMs: number; reduced?: boolean }): void {
  const s = st();
  s.maxWaitMs = p.maxWaitMs;
  if (p.reduced !== undefined) {
    s.forced = p.reduced;
    if (!p.reduced) s.reducedUntil = 0;
  }
}

/** VOYAGE_DEBUG=1 logs each request to stderr: kind, token estimate, status, timing (no key, no text). */
const debug = (text: string) => {
  if (process.env.VOYAGE_DEBUG === "1") console.error(`[voyage ${new Date().toISOString().slice(11, 19)}] ${text}`);
};

/** Waits for room in the minute window (under reduced limits). Returns the wait in ms; throws rate_limit if it would exceed maxWaitMs. */
async function acquire(kind: Kind, estTokens: number, maxWaitMs: number): Promise<number> {
  const s = st();
  // Measure the wait by the clock, not by summing pauses: timers can fire late.
  const started = performance.now();
  const waitedMs = () => Math.round(performance.now() - started);
  for (;;) {
    const now = clock();
    const w = (s.window[kind] = s.window[kind].filter((e) => now - e.at < 60_000));
    if (!reducedNow()) {
      w.push({ at: now, tokens: estTokens });
      return waitedMs();
    }
    const used = w.reduce((n, e) => n + e.tokens, 0);
    if (w.length < REDUCED.rpm && used + estTokens <= REDUCED.tpm) {
      w.push({ at: now, tokens: estTokens });
      return waitedMs();
    }
    // Wait until enough old requests leave the window to make room.
    let free = REDUCED.tpm - used;
    let until = now;
    for (const e of w) {
      until = e.at + 60_000;
      free += e.tokens;
      if (free >= estTokens && w.length - w.indexOf(e) - 1 < REDUCED.rpm) break;
    }
    const pause = Math.max(until - now + 250, 250);
    if (waitedMs() + pause > maxWaitMs) throw new VoyageError(`rate limit: would wait ${Math.round((waitedMs() + pause) / 1000)} s`, "rate_limit", 429);
    await sleep(pause);
  }
}

/** After a response: replace the estimate in the window with actual usage and add to the process total. */
function settle(kind: Kind, estTokens: number, tokens: number): void {
  const s = st();
  const e = [...s.window[kind]].reverse().find((x) => x.tokens === estTokens);
  if (e) e.tokens = Math.max(tokens, 1);
  s.tokens[kind] += tokens;
  s.tokens.requests += 1;
}

async function post(pathName: string, body: unknown, opts: CallOptions, kind: Kind, estTokens: number): Promise<{ json: unknown; waitMs: number }> {
  const key = voyageApiKey();
  if (!key) throw new VoyageError("VOYAGE_API_KEY is not set", "no_key");
  const retries = opts.retries ?? 0;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxWaitMs = opts.maxWaitMs ?? st().maxWaitMs;
  let waitMs = 0;
  for (let attempt = 0; ; attempt++) {
    waitMs += await acquire(kind, estTokens, Math.max(0, maxWaitMs - waitMs));
    let res: Response;
    const sentAt = performance.now();
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      res = await fetch(`${BASE_URL}${pathName}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
      });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      debug(`${kind} est ${estTokens}: ${timedOut ? "timeout" : "network error"} after ${Math.round(performance.now() - sentAt)} ms, attempt ${attempt}`);
      if (attempt < retries && !opts.signal?.aborted) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new VoyageError(timedOut ? `no answer in ${timeoutMs} ms` : `network: ${safe(e)}`, timedOut ? "timeout" : "network");
    }
    debug(`${kind} est ${estTokens}: HTTP ${res.status} in ${Math.round(performance.now() - sentAt)} ms, attempt ${attempt}, waited ${waitMs} ms`);
    if (res.ok) {
      try {
        return { json: await res.json(), waitMs };
      } catch {
        throw new VoyageError("answer is not JSON", "bad_response", res.status);
      }
    }
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    if (res.status === 429 && /reduced rate limits/i.test(detail)) {
      const was = reducedNow();
      markReduced();
      // Just switched to reduced limits: from now on the window is tracked here, and the caller re-splits the request.
      if (!was) throw new VoyageError("reduced rate limits", "rate_limit", 429);
    }
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < retries) {
      const after = Number(res.headers.get("retry-after"));
      const pause = Number.isFinite(after) && after > 0 ? after * 1000 : res.status === 429 && reducedNow() ? 20_000 : 1500 * 2 ** attempt;
      if (waitMs + pause > maxWaitMs && res.status === 429) {
        throw new VoyageError(`HTTP 429: ${safe(detail)}`, "rate_limit", 429);
      }
      const t0 = performance.now();
      await sleep(pause);
      waitMs += Math.round(performance.now() - t0);
      continue;
    }
    throw new VoyageError(`HTTP ${res.status}: ${safe(detail)}`, res.status === 429 ? "rate_limit" : "http", res.status);
  }
}

/** Rough token estimate for splitting requests (with a margin: Cyrillic costs more than Latin). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.2) + 8;
}

/** Estimated-token limit per request: normal or reduced. */
function requestLimit(normal: number): number {
  return reducedNow() ? REDUCED.requestTokens : normal;
}

/**
 * Splits a list into chunks of at most maxItems items and limit() estimated
 * tokens (at least one item per chunk). limit() is read per chunk, so chunks
 * shrink after a switch to reduced limits.
 */
function* chunks(costs: number[], maxItems: number, limit: () => number): Generator<[number, number]> {
  let i = 0;
  while (i < costs.length) {
    const lim = limit();
    let j = i;
    let est = 0;
    while (j < costs.length && j - i < maxItems && (j === i || est + costs[j] <= lim)) {
      est += costs[j];
      j++;
    }
    yield [i, j];
    i = j;
  }
}

/** Sends a request; if the service has just reported reduced limits, throws ReducedSwitch so the caller re-splits and retries. */
async function postAdaptive<T>(build: () => { path: string; body: unknown; est: number }, kind: Kind, opts: CallOptions): Promise<{ json: T; waitMs: number }> {
  const wasReduced = reducedNow();
  const first = build();
  try {
    return (await post(first.path, first.body, opts, kind, first.est)) as { json: T; waitMs: number };
  } catch (e) {
    if (!(e instanceof VoyageError) || e.kind !== "rate_limit" || wasReduced || !reducedNow()) throw e;
    throw new ReducedSwitch();
  }
}
class ReducedSwitch extends Error {}

export type EmbedResult = { vectors: number[][]; tokens: number; ms: number; requests: number; waitMs: number };

/**
 * Embeds texts. inputType: "document" for fragments and gists, "query" for a
 * question. Long lists are split into requests within the limits.
 */
export async function embedTexts(texts: string[], inputType: "query" | "document", opts: CallOptions = {}): Promise<EmbedResult> {
  const started = performance.now();
  const vectors: number[][] = new Array(texts.length);
  const costs = texts.map(estimateTokens);
  let tokens = 0;
  let requests = 0;
  let waitMs = 0;
  let done = 0;
  while (done < texts.length) {
    try {
      const base = done;
      for (const [i, j] of chunks(costs.slice(base), MAX_BATCH_TEXTS, () => requestLimit(MAX_BATCH_TOKENS_EST))) {
        const a = base + i;
        const b = base + j;
        const batch = texts.slice(a, b);
        const est = costs.slice(a, b).reduce((n, c) => n + c, 0);
        const r = await postAdaptive<{ data?: { embedding?: unknown; index?: unknown }[]; usage?: { total_tokens?: unknown } }>(
          () => ({
            path: "/embeddings",
            body: { input: batch, model: EMBEDDING_MODEL, input_type: inputType, output_dimension: EMBEDDING_DIM, output_dtype: "float", truncation: true },
            est,
          }),
          "embed",
          opts,
        );
        const json = r.json;
        waitMs += r.waitMs;
        if (!Array.isArray(json.data) || json.data.length !== batch.length) {
          throw new VoyageError(`expected ${batch.length} vectors, got ${Array.isArray(json.data) ? json.data.length : "none"}`, "bad_response");
        }
        for (const d of json.data) {
          const idx = Number(d.index);
          if (!Number.isInteger(idx) || idx < 0 || idx >= batch.length || !Array.isArray(d.embedding) || d.embedding.length !== EMBEDDING_DIM) {
            throw new VoyageError("vector of unexpected shape", "bad_response");
          }
          vectors[a + idx] = d.embedding as number[];
        }
        const t = Number(json.usage?.total_tokens ?? 0);
        settle("embed", est, t);
        tokens += t;
        requests++;
        done = b;
      }
    } catch (e) {
      if (e instanceof ReducedSwitch) continue; // re-split smaller and resume where we stopped
      throw e;
    }
  }
  return { vectors, tokens, ms: Math.round(performance.now() - started), requests, waitMs };
}

export type RerankResult = {
  /** By descending score: index into the input documents and score 0–1. */
  results: { index: number; score: number }[];
  tokens: number;
  ms: number;
  /** Part of ms spent waiting for rate-limit room. */
  waitMs: number;
  requests: number;
};

/**
 * Reranks documents against a query; every document gets a score. Scores are
 * per query-document pair, so the list can be split into requests and merged by
 * score (which is what happens under reduced limits).
 */
export async function rerankTexts(query: string, documents: string[], opts: CallOptions = {}): Promise<RerankResult> {
  const started = performance.now();
  if (documents.length === 0) return { results: [], tokens: 0, ms: 0, waitMs: 0, requests: 0 };
  const q = estimateTokens(query);
  const costs = documents.map((d) => estimateTokens(d) + q);
  const results: { index: number; score: number }[] = [];
  let tokens = 0;
  let waitMs = 0;
  let requests = 0;
  let done = 0;
  while (done < documents.length) {
    try {
      const base = done;
      for (const [i, j] of chunks(costs.slice(base), MAX_RERANK_DOCS, () => requestLimit(MAX_RERANK_TOKENS_EST))) {
        const a = base + i;
        const b = base + j;
        const part = documents.slice(a, b);
        const est = costs.slice(a, b).reduce((n, c) => n + c, 0);
        const r = await postAdaptive<{ data?: { index?: unknown; relevance_score?: unknown }[]; usage?: { total_tokens?: unknown } }>(
          () => ({ path: "/rerank", body: { query, documents: part, model: RERANK_MODEL, truncation: true }, est }),
          "rerank",
          opts,
        );
        waitMs += r.waitMs;
        const json = r.json;
        if (!Array.isArray(json.data)) throw new VoyageError("no results in rerank answer", "bad_response");
        for (const d of json.data) {
          const index = Number(d.index);
          const score = Number(d.relevance_score);
          if (!Number.isInteger(index) || index < 0 || index >= part.length || !Number.isFinite(score)) {
            throw new VoyageError("rerank result of unexpected shape", "bad_response");
          }
          results.push({ index: a + index, score });
        }
        const t = Number(json.usage?.total_tokens ?? 0);
        settle("rerank", est, t);
        tokens += t;
        requests++;
        done = b;
      }
    } catch (e) {
      if (e instanceof ReducedSwitch) continue;
      throw e;
    }
  }
  if (results.length !== documents.length) throw new VoyageError("rerank did not score every document", "bad_response");
  results.sort((a, b) => b.score - a.score);
  return { results, tokens, ms: Math.round(performance.now() - started), waitMs, requests };
}

/** Vector -> pgvector literal "[0.1,0.2,...]" (passed as a parameter and cast to mm.halfvec). */
export function vectorLiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}

/**
 * What search needs from the service: a query embedding and reranking. Checks
 * substitute a fake (no Voyage calls) or a wrapper that records what was sent.
 */
export type SearchModels = {
  embedQuery(text: string): Promise<{ vector: number[]; tokens: number; ms: number; waitMs: number }>;
  rerank(query: string, documents: string[]): Promise<RerankResult>;
};

/** The real Voyage service for the chat: short timeouts, one retry on 429 and 5xx. */
export const voyageModels: SearchModels = {
  async embedQuery(text) {
    const r = await embedTexts([text], "query", { timeoutMs: 8000, retries: 1 });
    return { vector: r.vectors[0], tokens: r.tokens, ms: r.ms, waitMs: r.waitMs };
  },
  rerank: (query, documents) => rerankTexts(query, documents, { timeoutMs: 15_000, retries: 1 }),
};
