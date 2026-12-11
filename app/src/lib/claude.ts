import Anthropic from "@anthropic-ai/sdk";

/** Claude client without retries: one check makes exactly one request. */
export function createClaudeClient(apiKey: string): Anthropic {
  return new Anthropic({ apiKey, maxRetries: 0, timeout: 30_000 });
}
