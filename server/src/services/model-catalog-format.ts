import type { AdapterModel } from "@paperclipai/adapter-utils";

export function formatPerMillionTokens(usdPerToken: number | null | undefined): string | null {
  if (typeof usdPerToken !== "number" || !Number.isFinite(usdPerToken) || usdPerToken < 0) return null;
  if (usdPerToken === 0) return "free";
  const perMillion = usdPerToken * 1_000_000;
  if (perMillion < 0.01) return `$${perMillion.toFixed(4)}/M`;
  if (perMillion < 1) return `$${perMillion.toFixed(2)}/M`;
  return `$${perMillion.toFixed(perMillion < 10 ? 2 : 0)}/M`;
}

export function parseUnitPrice(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function formatContextWindow(tokens: number | null | undefined): string | null {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1))}M ctx`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k ctx`;
  return `${Math.round(tokens)} ctx`;
}

export function describeModelFacts(facts: Array<string | null | undefined>): string | undefined {
  const present = facts.filter((fact): fact is string => Boolean(fact));
  return present.length > 0 ? present.join(" · ") : undefined;
}

export function describePricing(input: {
  inputPerToken?: number | null;
  outputPerToken?: number | null;
  contextWindow?: number | null;
}): string | undefined {
  const inputPrice = formatPerMillionTokens(input.inputPerToken);
  const outputPrice = formatPerMillionTokens(input.outputPerToken);
  const price = inputPrice && outputPrice
    ? `${inputPrice} in · ${outputPrice} out`
    : inputPrice ? `${inputPrice} in` : outputPrice ? `${outputPrice} out` : null;
  return describeModelFacts([price, formatContextWindow(input.contextWindow)]);
}

export function normalizeOpenRouterModelId(harness: string, id: string): string {
  const keepsPrefix = harness === "opencode_local" || harness === "pi_local";
  if (keepsPrefix) return id.startsWith("openrouter/") ? id : `openrouter/${id}`;
  return id.replace(/^openrouter\//, "");
}

export function mergeModelsWithCatalogFacts(
  declared: AdapterModel[],
  catalog: AdapterModel[],
): AdapterModel[] {
  const byId = new Map(catalog.map((model) => [model.id, model]));
  const declaredIds = new Set(declared.map((model) => model.id));
  const merged = declared.map((model) => {
    const match = byId.get(model.id);
    if (!match) return model;
    const filled: AdapterModel = {
      ...model,
      label: model.label === model.id && match.label !== match.id ? match.label : model.label,
    };
    if (!filled.detail && match.detail) filled.detail = match.detail;
    if (!filled.provider && match.provider) filled.provider = match.provider;
    return filled;
  });
  return [...merged, ...catalog.filter((model) => !declaredIds.has(model.id))];
}
