import { ANTHROPIC_RATE_CARDS } from "./anthropic-pricing.js";

export const MODEL_LIST_PRICES_VERSION = "list-prices-2026-11-24";
export const MODEL_LIST_PRICE_SOURCES = [
  "https://platform.claude.com/docs/en/about-claude/pricing",
  "https://developers.openai.com/api/docs/pricing",
] as const;

export type ListPriceRates = readonly [input: string, cachedInput: string, cacheWrite: string, output: string];

export const MODEL_LIST_PRICES: Readonly<Record<string, ListPriceRates>> = {
  ...Object.fromEntries(Object.entries(ANTHROPIC_RATE_CARDS).map(([model, card]) => [model, card.rates])),
  // The shared card is the conservative rate for prompts over 100,000 tokens.
  // An estimate uses the standard rate instead.
  "claude-haiku-5-5": ["0.1", "0.01", "0.2", "0.5"],
  "gpt-6-astra": ["10", "1", "12.5", "50"],
  "gpt-6-sol": ["2", "0.2", "2.5", "10"],
  "gpt-6.1-sol": ["2", "0.1", "2.5", "10"],
  "gpt-6.1-terra": ["1", "0.05", "1.25", "5"],
  "gpt-6-luna": ["0.1", "0.01", "0.125", "0.5"],
  "gpt-5.6-sol": ["4", "0.4", "5", "20"],
};

const MODEL_ALIASES: Readonly<Record<string, string>> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
};

export function resolveListPriceModel(model: string): string | null {
  const name = model.trim().toLowerCase()
    .replace(/^(anthropic|openai)\//, "")
    .replace(/\[[^\]]*\]$/, "")
    .replace(/-\d{8}$/, "");
  if (!name) return null;
  const resolved = Object.hasOwn(MODEL_ALIASES, name) ? MODEL_ALIASES[name] : name;
  return Object.hasOwn(MODEL_LIST_PRICES, resolved) ? resolved : null;
}

export interface ListPriceTokens {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens?: number;
  outputTokens: number;
}

export function priceAtListPrice(model: string, tokens: ListPriceTokens): number | null {
  const key = resolveListPriceModel(model);
  if (!key) return null;
  const cacheWrite = tokens.cacheWriteTokens ?? 0;
  const counts = [tokens.inputTokens - cacheWrite, tokens.cachedInputTokens, cacheWrite, tokens.outputTokens];
  if (counts.some((count) => !Number.isFinite(count) || count < 0)) return null;
  const rates = MODEL_LIST_PRICES[key];
  return counts.reduce((cents, count, index) => cents + (count * Number(rates[index])) / 10_000, 0);
}
