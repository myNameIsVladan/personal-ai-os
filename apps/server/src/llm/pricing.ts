/**
 * USD per 1M tokens (Anthropic first-party list prices, cached 2026-11).
 * Unknown models fall back to the most expensive known Opus-tier price so budgets err on the safe side.
 * Cache writes are billed at 1.25× input (5-minute TTL); cache reads use the listed read price.
 */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
}

export const MODEL_PRICES: Record<string, ModelPrice> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5 },
};

const FALLBACK_PRICE: ModelPrice = { input: 5, output: 25, cacheRead: 0.5 };
export const WEB_SEARCH_USD = 0.01;

export interface UsageTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  webSearches?: number;
}

export function priceFor(model: string): ModelPrice {
  return MODEL_PRICES[model] ?? FALLBACK_PRICE;
}

export function computeCostUsd(model: string, u: UsageTokens): number {
  const p = priceFor(model);
  const cost =
    (u.inputTokens * p.input +
      u.outputTokens * p.output +
      (u.cacheReadTokens ?? 0) * p.cacheRead +
      (u.cacheWriteTokens ?? 0) * p.input * 1.25) /
      1_000_000 +
    (u.webSearches ?? 0) * WEB_SEARCH_USD;
  return Math.round(cost * 1_000_000) / 1_000_000;
}
