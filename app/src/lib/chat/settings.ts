// Claude request settings for the chat, in one place. Settings are pinned to a
// conversation when it is created and never change afterwards (the system prompt
// must stay the same within a conversation).
//
// How this works on the chat model (per the Claude API reference):
// - depth is output_config.effort: low | medium | high | xhigh | max;
// - without the thinking parameter the model decides itself whether to think;
// - thinking: { type: "adaptive" } turns it on explicitly;
// - thinking: { type: "between_tools" } turns it off (only with effort up to
//   high); { type: "disabled" } is rejected with 400 on this model;
// - thinking counts towards max_tokens, so variants with thinking need a higher limit.

import type Anthropic from "@anthropic-ai/sdk";

export type ChatEffort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * - model_default: the thinking parameter is not sent (the model decides);
 * - adaptive: thinking is explicitly on;
 * - off: thinking is off (between_tools, only with effort up to high).
 */
export type ChatThinking = "model_default" | "adaptive" | "off";

/** Only one system prompt version is kept; conversations from an older chat version cannot be continued (store.ts). */
export type PromptVersion = 5;

export type ChatSettings = {
  effort: ChatEffort;
  thinking: ChatThinking;
  promptVersion: PromptVersion;
  /** Output limit per round, thinking included. */
  maxTokens: number;
};

/** Maximum rounds (Claude requests) per chat turn. "Find meetings -> open -> refine" does not fit in 4. */
export const CHAT_MAX_ROUNDS = 8;

/** Output limit for variants with thinking: thinking counts towards max_tokens. */
export const THINKING_MAX_TOKENS = 16000;

export const DEFAULT_CHAT_SETTINGS: Readonly<ChatSettings> = {
  effort: "medium",
  thinking: "adaptive",
  promptVersion: 5,
  maxTokens: THINKING_MAX_TOKENS,
};

/** The thinking request parameter; undefined means do not send it. */
export function thinkingParam(
  thinking: ChatThinking,
): Anthropic.ThinkingConfigParam | undefined {
  switch (thinking) {
    case "adaptive":
      return { type: "adaptive" };
    case "off":
      return { type: "between_tools" };
    case "model_default":
      return undefined;
  }
}
