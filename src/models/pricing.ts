// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { Price } from "../config/schema.js";
import type { ModelInfo, Usage } from "./types.js";

/**
 * First-party Anthropic list prices in USD per 1M tokens, as published on
 * 2026-12-10. Treated as data, not architecture: override any entry with
 * `pricing:` in config.yaml. Other providers report cost themselves
 * (OpenRouter) or advertise it in their model list; otherwise cost is unknown
 * and Mendit shows tokens only rather than guessing.
 */
const ANTHROPIC_PRICES: Record<string, Price> = {
  "claude-fable-5-2": { input: 8, output: 40, cache_read: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50, cache_read: 0.25 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-opus-5-6": { input: 4, output: 20, cache_read: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cache_read: 0.2 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-sonnet-5-6": { input: 2, output: 10, cache_read: 0.1 },
  "claude-sonnet-5-5": { input: 2, output: 10, cache_read: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  // Requests above 100K tokens cost five times as much, so long sessions are underestimated.
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-haiku-4-5": { input: 1, output: 5 },
};
export const PRICES_AS_OF = "2026-12-10";

export function priceFor(model: string, overrides: Record<string, Price>, info?: ModelInfo): Price | undefined {
  if (overrides[model]) return overrides[model];
  if (ANTHROPIC_PRICES[model]) return ANTHROPIC_PRICES[model];
  if (info?.pricing) return { input: info.pricing.input, output: info.pricing.output };
  return undefined;
}

/** Estimated cost in USD, or undefined when the price is unknown. */
export function estimateCost(usage: Usage, price: Price | undefined): number | undefined {
  if (usage.reportedCostUsd !== undefined) return usage.reportedCostUsd;
  if (!price) return undefined;
  const cacheRead = price.cache_read ?? price.input * 0.1;
  const cacheWrite = price.cache_write ?? price.input * 1.25;
  return (
    (usage.inputTokens * price.input +
      usage.outputTokens * price.output +
      (usage.cacheReadTokens ?? 0) * cacheRead +
      (usage.cacheWriteTokens ?? 0) * cacheWrite) /
    1_000_000
  );
}
