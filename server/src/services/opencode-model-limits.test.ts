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

it("probes and caches custom OpenAI-compatible gateway /models limits with auth and redirect: error", async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      data: [
        { id: "vllm/llama-4-maverick", max_model_len: 524288, max_output_tokens: 32768 },
      ],
    }),
  });
  const first = await resolveOpenCodeModelLimits({
    route: {
      kind: "gateway",
      protocol: "chat",
      baseUrl: "https://gateway.example/v1",
      auth: "bearer",
      models: [],
    },
    baseUrl: "https://gateway.example/v1",
    credential: "fixture-gateway-key",
    model: "paperclip/vllm/llama-4-maverick",
    fetchImpl: fetchMock as unknown as typeof fetch,
  });
  expect(first).toEqual({ contextWindow: 524288, outputLimit: 32768 });
  expect(fetchMock).toHaveBeenCalledWith("https://gateway.example/v1/models", {
    redirect: "error",
    headers: { Authorization: "Bearer fixture-gateway-key" },
    signal: expect.any(AbortSignal),
  });

  const second = await resolveOpenCodeModelLimits({
    route: {
      kind: "gateway",
      protocol: "chat",
      baseUrl: "https://gateway.example/v1",
      auth: "bearer",
      models: [],
    },
    baseUrl: "https://gateway.example/v1",
    credential: "fixture-gateway-key",
    model: "paperclip/vllm/llama-4-maverick",
    fetchImpl: fetchMock as unknown as typeof fetch,
  });
  expect(second).toEqual({ contextWindow: 524288, outputLimit: 32768 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("falls back cleanly to undefined when a gateway /models probe fails or times out", async () => {
  const fetchMock = vi.fn().mockRejectedValue(new TypeError("network unreachable"));
  const limits = await resolveOpenCodeModelLimits({
    route: {
      kind: "gateway",
      protocol: "chat",
      baseUrl: "https://unreachable.example/v1",
      auth: "none",
      models: [],
    },
    baseUrl: "https://unreachable.example/v1",
    credential: "",
    model: "paperclip/unknown/model",
    fetchImpl: fetchMock as unknown as typeof fetch,
  });
  expect(limits).toBeUndefined();
});
