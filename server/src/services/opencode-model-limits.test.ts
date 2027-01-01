import { afterEach, expect, it, vi } from "vitest";
import { resetBoundlessModelsCacheForTest } from "./boundless-models.js";
import { resetOpenRouterModelsCacheForTest } from "./openrouter-models.js";
import {
  resetGatewayModelLimitsCacheForTest,
  resolveOpenCodeModelLimits,
} from "./opencode-model-limits.js";

afterEach(() => {
  resetBoundlessModelsCacheForTest();
  resetOpenRouterModelsCacheForTest();
  resetGatewayModelLimitsCacheForTest();
  vi.unstubAllGlobals();
});

it("loads real Boundless contextTokens even on a cold cache", async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      data: [
        {
          id: "boundless/deepseek-v4.1-flash-1214-abliterated",
          name: "DeepSeek V4.1 Flash 1214 Abliterated",
          serving: true,
          supports: ["text", "tool-use"],
          contextTokens: 1048576,
        },
      ],
    }),
  });
  vi.stubGlobal("fetch", fetchMock);
  const limits = await resolveOpenCodeModelLimits({
    route: { kind: "boundless", protocol: "chat", auth: "bearer", region: "us", models: [] },
    baseUrl: "https://api.inference.boundless.network/v1",
    credential: "fixture-key",
    model: "paperclip/boundless/deepseek-v4.1-flash-1214-abliterated",
  });
  expect(limits).toEqual({ contextWindow: 1048576 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("loads real OpenRouter context_length and max_completion_tokens on a cold cache", async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      data: [
        {
          id: "openai/gpt-6.2-cyber",
          name: "GPT 6.2 Cyber",
          context_length: 1050000,
          top_provider: { context_length: 1050000, max_completion_tokens: 128000 },
        },
      ],
    }),
  });
  vi.stubGlobal("fetch", fetchMock);
  const limits = await resolveOpenCodeModelLimits({
    route: { kind: "openrouter", protocol: "chat", auth: "bearer", models: [] },
    baseUrl: "https://openrouter.ai/api/v1",
    credential: "fixture-key",
    model: "openrouter/openai/gpt-6.2-cyber",
  });
  expect(limits).toEqual({ contextWindow: 1050000, outputLimit: 128000 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("probes and caches custom OpenAI-compatible gateway /models limits per credential scope", async () => {
  const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    const context = auth === "Bearer account-a-key" ? 524288 : 131072;
    return Promise.resolve({
      ok: true,
      json: async () => ({
        data: [
          { id: "vllm/llama-4-maverick", max_model_len: context, max_output_tokens: 32768 },
        ],
      }),
    });
  });
  const route = {
    kind: "gateway" as const,
    protocol: "chat" as const,
    baseUrl: "https://gateway.example/v1",
    auth: "bearer" as const,
    models: [],
  };
  const accountA = await resolveOpenCodeModelLimits({
    route,
    baseUrl: "https://gateway.example/v1",
    credential: "account-a-key",
    model: "paperclip/vllm/llama-4-maverick",
    fetchImpl: fetchMock as unknown as typeof fetch,
  });
  expect(accountA).toEqual({ contextWindow: 524288, outputLimit: 32768 });
  expect(fetchMock).toHaveBeenCalledWith("https://gateway.example/v1/models", {
    redirect: "error",
    headers: { Authorization: "Bearer account-a-key" },
    signal: expect.any(AbortSignal),
  });

  const accountACached = await resolveOpenCodeModelLimits({
    route,
    baseUrl: "https://gateway.example/v1",
    credential: "account-a-key",
    model: "paperclip/vllm/llama-4-maverick",
    fetchImpl: fetchMock as unknown as typeof fetch,
  });
  expect(accountACached).toEqual({ contextWindow: 524288, outputLimit: 32768 });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  const accountB = await resolveOpenCodeModelLimits({
    route,
    baseUrl: "https://gateway.example/v1",
    credential: "account-b-key",
    model: "paperclip/vllm/llama-4-maverick",
    fetchImpl: fetchMock as unknown as typeof fetch,
  });
  expect(accountB).toEqual({ contextWindow: 131072, outputLimit: 32768 });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("aborts a stalled gateway /models probe at its deadline and backs off repeated launches", async () => {
  let observedSignal: AbortSignal | undefined;
  const stalledFetch = vi.fn((_url: string, init?: RequestInit) => {
    observedSignal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      observedSignal?.addEventListener("abort", () => reject(observedSignal?.reason));
    });
  });
  const route = {
    kind: "gateway" as const,
    protocol: "chat" as const,
    baseUrl: "https://stalled.example/v1",
    auth: "none" as const,
    models: [],
  };
  const first = await resolveOpenCodeModelLimits({
    route,
    baseUrl: "https://stalled.example/v1",
    credential: "",
    model: "paperclip/unknown/model",
    fetchImpl: stalledFetch as unknown as typeof fetch,
    timeoutMs: 25,
  });
  expect(first).toBeUndefined();
  expect(observedSignal?.aborted).toBe(true);
  expect(stalledFetch).toHaveBeenCalledTimes(1);

  const second = await resolveOpenCodeModelLimits({
    route,
    baseUrl: "https://stalled.example/v1",
    credential: "",
    model: "paperclip/unknown/model",
    fetchImpl: stalledFetch as unknown as typeof fetch,
    timeoutMs: 25,
  });
  expect(second).toBeUndefined();
  expect(stalledFetch).toHaveBeenCalledTimes(1);
});

it("ends cold Boundless and OpenRouter catalog waits cleanly at their launch deadline", async () => {
  const stalledCatalogFetch = vi.fn((_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }),
  );
  vi.stubGlobal("fetch", stalledCatalogFetch);

  const boundless = await resolveOpenCodeModelLimits({
    route: { kind: "boundless", protocol: "chat", auth: "bearer", region: "us", models: [] },
    baseUrl: "https://api.inference.boundless.network/v1",
    credential: "fixture-key",
    model: "paperclip/boundless/deepseek-v4.1-flash-1214-abliterated",
    timeoutMs: 25,
  });
  expect(boundless).toBeUndefined();

  const openrouter = await resolveOpenCodeModelLimits({
    route: { kind: "openrouter", protocol: "chat", auth: "bearer", models: [] },
    baseUrl: "https://openrouter.ai/api/v1",
    credential: "fixture-key",
    model: "openrouter/openai/gpt-6.2-cyber",
    timeoutMs: 25,
  });
  expect(openrouter).toBeUndefined();
});

it("coalesces concurrent gateway /models probes for the same cache key", async () => {
  let resolveResponse!: (value: unknown) => void;
  const fetchMock = vi.fn().mockImplementation(
    () => new Promise((resolve) => { resolveResponse = resolve; }),
  );
  const route = {
    kind: "gateway" as const,
    protocol: "chat" as const,
    baseUrl: "https://coalesce.example/v1",
    auth: "bearer" as const,
    models: [],
  };
  const firstPromise = resolveOpenCodeModelLimits({
    route,
    baseUrl: "https://coalesce.example/v1",
    credential: "shared-key",
    model: "paperclip/custom/model-a",
    fetchImpl: fetchMock as unknown as typeof fetch,
  });
  const secondPromise = resolveOpenCodeModelLimits({
    route,
    baseUrl: "https://coalesce.example/v1",
    credential: "shared-key",
    model: "paperclip/custom/model-b",
    fetchImpl: fetchMock as unknown as typeof fetch,
  });
  resolveResponse({
    ok: true,
    json: async () => ({
      data: [
        { id: "custom/model-a", context_length: 262144 },
        { id: "custom/model-b", context_length: 65536 },
      ],
    }),
  });
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  expect(first).toEqual({ contextWindow: 262144 });
  expect(second).toEqual({ contextWindow: 65536 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
