import { lookup } from "node:dns/promises";
import { afterEach, expect, it, vi } from "vitest";
import {
  describePricing,
  formatContextWindow,
  formatPerMillionTokens,
  mergeModelsWithCatalogFacts,
  normalizeOpenRouterModelId,
  parseUnitPrice,
} from "../services/model-catalog-format.js";
import { clearGatewayModelsCache, listGatewayModels } from "../services/gateway-models.js";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
const lookupMock = vi.mocked(lookup);

afterEach(() => {
  vi.unstubAllGlobals();
});

it("quotes price per million tokens, and free as free", () => {
  expect(formatPerMillionTokens(0)).toBe("free");
  expect(formatPerMillionTokens(0.00000002)).toBe("$0.02/M");
  expect(formatPerMillionTokens(0.000001)).toBe("$1.00/M");
  expect(formatPerMillionTokens(0.0000035)).toBe("$3.50/M");
  expect(formatPerMillionTokens(0.0000375)).toBe("$38/M");
  expect(formatPerMillionTokens(undefined)).toBeNull();
  expect(formatPerMillionTokens(-1)).toBeNull();
});

it("reads a catalog price string, and ignores junk", () => {
  expect(parseUnitPrice("0.00000125")).toBe(0.00000125);
  expect(parseUnitPrice(0.5)).toBe(0.5);
  expect(parseUnitPrice("")).toBeNull();
  expect(parseUnitPrice("not-a-number")).toBeNull();
  expect(parseUnitPrice(null)).toBeNull();
});

it("rounds a context window to the unit a person reads", () => {
  expect(formatContextWindow(1_000_000)).toBe("1M ctx");
  expect(formatContextWindow(1_050_000)).toBe("1.1M ctx");
  expect(formatContextWindow(200_000)).toBe("200k ctx");
  expect(formatContextWindow(131_072)).toBe("131k ctx");
  expect(formatContextWindow(512)).toBe("512 ctx");
  expect(formatContextWindow(0)).toBeNull();
});

it("joins only the facts that exist, and nothing when none do", () => {
  expect(describePricing({ inputPerToken: 0.000001, outputPerToken: 0.000002, contextWindow: 200_000 }))
    .toBe("$1.00/M in · $2.00/M out · 200k ctx");
  expect(describePricing({ inputPerToken: 0.000001 })).toBe("$1.00/M in");
  expect(describePricing({ contextWindow: 8_192 })).toBe("8k ctx");
  expect(describePricing({})).toBeUndefined();
});

it("lists a gateway's models with its own facts", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    data: [
      { id: "kimi-k3", display_name: "Kimi K3" },
      { id: "deepseek-v41-flash", model_info: { max_input_tokens: 1_000_000, input_cost_per_token: 0.00000005, output_cost_per_token: 0.00000048 } },
    ],
  }), { status: 200 })));

  const models = await listGatewayModels({ baseUrl: "http://127.0.0.1:4000/", auth: "bearer", apiKey: "sk-test" });
  expect(models).toEqual([
    { id: "deepseek-v41-flash", label: "deepseek-v41-flash", provider: "127.0.0.1:4000",
      detail: "$0.05/M in · $0.48/M out · 1M ctx" },
    { id: "kimi-k3", label: "Kimi K3", provider: "127.0.0.1:4000" },
  ]);
});

it("accepts the other catalog shapes a gateway may answer with", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ models: [{ id: "a" }] }), { status: 200 })));
  await expect(listGatewayModels({ baseUrl: "http://127.0.0.1:4001" }))
    .resolves.toEqual([{ id: "a", label: "a", provider: "127.0.0.1:4001" }]);

  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([{ id: "b" }]), { status: 200 })));
  await expect(listGatewayModels({ baseUrl: "http://127.0.0.1:4002" }))
    .resolves.toEqual([{ id: "b", label: "b", provider: "127.0.0.1:4002" }]);
});

it("returns null so the caller can fall back when the gateway cannot be read", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));
  await expect(listGatewayModels({ baseUrl: "http://127.0.0.1:4003" })).resolves.toBeNull();

  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNREFUSED"); }));
  await expect(listGatewayModels({ baseUrl: "http://127.0.0.1:4004" })).resolves.toBeNull();
});

it("keeps a declared model's place and label, and fills its missing facts", () => {
  const merged = mergeModelsWithCatalogFacts(
    [{ id: "qwen/qwen4-35b-a3b", label: "qwen/qwen4-35b-a3b", provider: "openrouter" }],
    [
      { id: "qwen/qwen4-35b-a3b", label: "Qwen: Qwen4 35B A3B", provider: "openrouter",
        detail: "$0.06/M in · $0.36/M out · 1M ctx" },
      { id: "z-ai/glm-5.3", label: "Z.ai: GLM 5.3", provider: "openrouter", detail: "$0.15/M in" },
    ],
  );

  expect(merged).toEqual([
    { id: "qwen/qwen4-35b-a3b", label: "Qwen: Qwen4 35B A3B", provider: "openrouter",
      detail: "$0.06/M in · $0.36/M out · 1M ctx" },
    { id: "z-ai/glm-5.3", label: "Z.ai: GLM 5.3", provider: "openrouter", detail: "$0.15/M in" },
  ]);
});

it("keeps a declared label and facts the catalog does not repeat", () => {
  const merged = mergeModelsWithCatalogFacts(
    [{ id: "m", label: "My alias", provider: "gateway", detail: "$1.00/M in" }],
    [{ id: "m", label: "Provider name", provider: "127.0.0.1:4000" }],
  );

  expect(merged).toEqual([{ id: "m", label: "My alias", provider: "gateway", detail: "$1.00/M in" }]);
});

it("keeps a declared model the catalog does not list", () => {
  const merged = mergeModelsWithCatalogFacts(
    [{ id: "only-declared", label: "Only declared", provider: "gateway" }],
    [{ id: "catalog-only", label: "Catalog only", provider: "gateway" }],
  );

  expect(merged.map((model) => model.id)).toEqual(["only-declared", "catalog-only"]);
});

it("normalizes an OpenRouter id for the harness that will send it", () => {
  expect(normalizeOpenRouterModelId("pi_local", "anthropic/claude-sonnet-4"))
    .toBe("openrouter/anthropic/claude-sonnet-4");
  expect(normalizeOpenRouterModelId("opencode_local", "openrouter/anthropic/claude-sonnet-4"))
    .toBe("openrouter/anthropic/claude-sonnet-4");
  expect(normalizeOpenRouterModelId("codex_local", "openrouter/anthropic/claude-sonnet-4"))
    .toBe("anthropic/claude-sonnet-4");
  expect(normalizeOpenRouterModelId("claude_local", "qwen/qwen4-35b-a3b"))
    .toBe("qwen/qwen4-35b-a3b");
});

it("takes the provider display name for a declared model whose label is its normalized id", () => {
  const id = normalizeOpenRouterModelId("pi_local", "anthropic/claude-sonnet-4");
  const merged = mergeModelsWithCatalogFacts(
    [{ id, label: id, provider: "openrouter" }],
    [{ id, label: "Anthropic: Claude Sonnet 4", provider: "openrouter", detail: "$3.00/M in" }],
  );

  expect(merged).toEqual([
    { id: "openrouter/anthropic/claude-sonnet-4", label: "Anthropic: Claude Sonnet 4",
      provider: "openrouter", detail: "$3.00/M in" },
  ]);
});

it("does not serve one credential the models cached for another", async () => {
  const catalog = (ids: string[]) =>
    new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200 });
  const fetchSpy = vi.fn()
    .mockResolvedValueOnce(catalog(["first-key-model"]))
    .mockResolvedValueOnce(catalog(["second-key-model"]));
  vi.stubGlobal("fetch", fetchSpy);
  clearGatewayModelsCache("http://127.0.0.1:4006");

  const first = await listGatewayModels({ baseUrl: "http://127.0.0.1:4006", apiKey: "sk-one-ABCDEF" });
  const second = await listGatewayModels({ baseUrl: "http://127.0.0.1:4006", apiKey: "sk-two-ABCDEF" });

  expect(first?.map((model) => model.id)).toEqual(["first-key-model"]);
  expect(second?.map((model) => model.id)).toEqual(["second-key-model"]);
  expect(fetchSpy).toHaveBeenCalledTimes(2);
});

it("caches a gateway failure, so a repeat request does not wait again", async () => {
  const fetchSpy = vi.fn(async () => new Response("nope", { status: 404 }));
  vi.stubGlobal("fetch", fetchSpy);
  clearGatewayModelsCache("http://127.0.0.1:4007");

  await expect(listGatewayModels({ baseUrl: "http://127.0.0.1:4007" })).resolves.toBeNull();
  await expect(listGatewayModels({ baseUrl: "http://127.0.0.1:4007" })).resolves.toBeNull();
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});

it("does not fetch a name that resolves to a private address", async () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  lookupMock.mockResolvedValueOnce([{ address: "10.4.0.9", family: 4 }] as never);
  clearGatewayModelsCache("https://internal.example");

  await expect(listGatewayModels({ baseUrl: "https://internal.example" })).resolves.toBeNull();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("fetches a public https gateway and never follows a redirect", async () => {
  const fetchSpy = vi.fn(async () =>
    new Response(JSON.stringify({ data: [{ id: "served-model" }] }), { status: 200 }));
  vi.stubGlobal("fetch", fetchSpy);
  lookupMock.mockResolvedValueOnce([{ address: "203.0.113.10", family: 4 }] as never);
  clearGatewayModelsCache("https://gateway.example");

  await expect(listGatewayModels({ baseUrl: "https://gateway.example" })).resolves.toEqual([
    { id: "served-model", label: "served-model", provider: "gateway.example" },
  ]);
  expect(fetchSpy).toHaveBeenCalledWith("https://gateway.example/models",
    expect.objectContaining({ redirect: "error" }));
});

it("refuses a plain-http gateway that is not on this host", async () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  clearGatewayModelsCache("http://gateway.example");

  await expect(listGatewayModels({ baseUrl: "http://gateway.example" })).resolves.toBeNull();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("bounds a slow name lookup with the catalog deadline", async () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  lookupMock.mockImplementationOnce(() => new Promise(() => {}) as never);
  clearGatewayModelsCache("https://slow.example");

  await expect(listGatewayModels({ baseUrl: "https://slow.example", timeoutMs: 40 })).resolves.toBeNull();
  expect(fetchSpy).not.toHaveBeenCalled();
});
