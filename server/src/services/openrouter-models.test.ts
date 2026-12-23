import { afterEach, expect, it, vi } from "vitest";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

it("lists and caches public OpenRouter models in popularity order without sending credentials", async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [
    { id: "z-ai/glm-5", name: "Z.AI GLM" },
    { id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet" }, { id: 42 },
  ] }) });
  vi.stubGlobal("fetch", fetch);
  const { listOpenRouterModels } = await import("./openrouter-models.js");
  expect(await listOpenRouterModels()).toEqual([
    { id: "openrouter/z-ai/glm-5", label: "Z.AI GLM" },
    { id: "openrouter/anthropic/claude-sonnet-4.5", label: "Claude Sonnet" },
  ]);
  await listOpenRouterModels();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith("https://openrouter.ai/api/v1/models?sort=most-popular", { signal: expect.any(AbortSignal) });
  await listOpenRouterModels(true);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("allows retry after a public catalog failure", async () => {
  const fetch = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, json: async () => ({ data: [] }) });
  vi.stubGlobal("fetch", fetch);
  const { listOpenRouterModels } = await import("./openrouter-models.js");
  await expect(listOpenRouterModels()).rejects.toThrow("Retry or enter a model ID manually");
  await expect(listOpenRouterModels()).resolves.toEqual([]);
});

/** A fetch that only settles when its signal fires, as a stalled upstream does. */
function stalledFetch() {
  return vi.fn((_url: string, init: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason));
  }));
}

function shortCatalogDeadline() {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  return vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(5));
}

it("answers its own catalog deadline as an unavailable provider, not a raw TimeoutError", async () => {
  const deadline = shortCatalogDeadline();
  vi.stubGlobal("fetch", stalledFetch());
  const { listOpenRouterModels, isOpenRouterCatalogUnavailable } = await import("./openrouter-models.js");
  const error = await listOpenRouterModels().catch((err: unknown) => err);
  deadline.mockRestore();
  expect(error).toMatchObject({ status: 503, message: "Could not load OpenRouter models. Retry or enter a model ID manually.",
    details: { code: "openrouter_catalog_unavailable" } });
  expect(isOpenRouterCatalogUnavailable(error)).toBe(true);
});

it.each([
  ["a DNS failure", () => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND openrouter.ai"), { code: "ENOTFOUND" }) }))],
  ["a rate limit", () => Promise.resolve({ ok: false, status: 429 })],
  ["a provider server error", () => Promise.resolve({ ok: false, status: 503 })],
])("marks %s as an unavailable catalog", async (_label, response) => {
  vi.stubGlobal("fetch", vi.fn(response));
  const { listOpenRouterModels, isOpenRouterCatalogUnavailable } = await import("./openrouter-models.js");
  const error = await listOpenRouterModels().catch((err: unknown) => err);
  expect(error).toMatchObject({ status: 503, details: { code: "openrouter_catalog_unavailable" } });
  expect(isOpenRouterCatalogUnavailable(error)).toBe(true);
});

it("keeps contract failures and unrelated errors reportable", async () => {
  const { HttpError } = await import("../errors.js");
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce({ ok: false, status: 404 })
    .mockResolvedValueOnce({ ok: true, json: async () => { throw new SyntaxError("Unexpected token <"); } })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ data: null }) }));
  const { listOpenRouterModels, isOpenRouterCatalogUnavailable } = await import("./openrouter-models.js");
  const notFound = await listOpenRouterModels().catch((err: unknown) => err);
  expect(notFound).toMatchObject({ status: 502, details: { code: "openrouter_catalog_error", status: 404 } });
  expect(isOpenRouterCatalogUnavailable(notFound)).toBe(false);
  const malformed = await listOpenRouterModels().catch((err: unknown) => err);
  expect(malformed).toBeInstanceOf(SyntaxError);
  expect(isOpenRouterCatalogUnavailable(malformed)).toBe(false);
  await expect(listOpenRouterModels()).rejects.toThrow("OpenRouter returned an invalid model catalog.");
  expect(isOpenRouterCatalogUnavailable(new HttpError(503, "Could not load OpenRouter models. Retry or enter a model ID manually.", { code: "openrouter_catalog_unavailable" }))).toBe(false);
});

it("serves cached models fresh for 10m, revalidates in background with idle tracking during the 24h stale window, backs off on failure, and skips background work during idle drain", async () => {
  let nowMs = Date.parse("2026-12-16T00:00:00.000Z");
  const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
  let resolveRefresh!: (value: unknown) => void;
  let rejectSecondRefresh!: (reason?: unknown) => void;
  let resolveThirdRefresh!: (value: unknown) => void;
  const fetchMock = vi.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: "org/model-v1", name: "Model V1" }] }) })
    .mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }))
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSecondRefresh = reject; }))
    .mockImplementationOnce(() => new Promise((resolve) => { resolveThirdRefresh = resolve; }))
    .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: "org/model-v4", name: "Model V4" }] }) });
  vi.stubGlobal("fetch", fetchMock);

  const { idleWorkSnapshot, startTaskDrain, stopTaskDrain } = await import("./task-admission.js");

  try {
    const { listOpenRouterModels } = await import("./openrouter-models.js");

    // Cold fetch
    expect(await listOpenRouterModels()).toEqual([{ id: "openrouter/org/model-v1", label: "Model V1" }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 9m later -> still fresh, no extra fetch
    nowMs += 9 * 60_000;
    expect(await listOpenRouterModels()).toEqual([{ id: "openrouter/org/model-v1", label: "Model V1" }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2 hours later (>70m idle, inside 24h SWR window): returns stale immediately,
    // deduplicates to 1 background refresh, and registers it with trackIdleWork
    nowMs += 2 * 60 * 60_000;
    const beforeRefreshActive = idleWorkSnapshot().active;
    const [staleA, staleB] = await Promise.all([listOpenRouterModels(), listOpenRouterModels()]);
    expect(staleA).toEqual([{ id: "openrouter/org/model-v1", label: "Model V1" }]);
    expect(staleB).toEqual([{ id: "openrouter/org/model-v1", label: "Model V1" }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(idleWorkSnapshot().active).toBe(beforeRefreshActive + 1);

    // Complete background refresh -> active idle work returns to baseline and subsequent call gets fresh v2
    resolveRefresh({ ok: true, json: async () => ({ data: [{ id: "org/model-v2", name: "Model V2" }] }) });
    await vi.waitFor(async () => {
      expect(idleWorkSnapshot().active).toBe(beforeRefreshActive);
      expect(await listOpenRouterModels()).toEqual([{ id: "openrouter/org/model-v2", label: "Model V2" }]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Advance into stale window during idle drain -> serves stale immediately without starting background work
    nowMs += 3 * 60 * 60_000;
    startTaskDrain({ purpose: "idle" });
    try {
      expect(await listOpenRouterModels()).toEqual([{ id: "openrouter/org/model-v2", label: "Model V2" }]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(idleWorkSnapshot().active).toBe(beforeRefreshActive);
    } finally {
      stopTaskDrain();
    }

    // Drain cleared -> background refresh starts and fails; cache is NOT poisoned and 30s backoff prevents retry storms
    expect(await listOpenRouterModels()).toEqual([{ id: "openrouter/org/model-v2", label: "Model V2" }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(idleWorkSnapshot().active).toBe(beforeRefreshActive + 1);
    rejectSecondRefresh(new TypeError("network down"));
    await vi.waitFor(() => {
      expect(idleWorkSnapshot().active).toBe(beforeRefreshActive);
    });

    // Repeated calls within 30s backoff serve stale v2 immediately without hammering OpenRouter
    nowMs += 10_000;
    expect(await listOpenRouterModels()).toEqual([{ id: "openrouter/org/model-v2", label: "Model V2" }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // After 30s backoff expires -> next stale call retries background refresh once
    nowMs += 25_000;
    expect(await listOpenRouterModels()).toEqual([{ id: "openrouter/org/model-v2", label: "Model V2" }]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    resolveThirdRefresh({ ok: true, json: async () => ({ data: [{ id: "org/model-v3", name: "Model V3" }] }) });
    await vi.waitFor(async () => {
      expect(idleWorkSnapshot().active).toBe(beforeRefreshActive);
      expect(await listOpenRouterModels()).toEqual([{ id: "openrouter/org/model-v3", label: "Model V3" }]);
    });

    // Past 10m + 24h hard expiry -> blocks synchronously on fresh fetch and returns v4
    nowMs += 25 * 60 * 60_000;
    expect(await listOpenRouterModels()).toEqual([{ id: "openrouter/org/model-v4", label: "Model V4" }]);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  } finally {
    stopTaskDrain();
    dateNowSpy.mockRestore();
  }
});

it("warmOpenRouterModelsCache prewarms cold/stale cache with idle tracking and respects freshness, coalescing, drain, and backoff", async () => {
  let nowMs = Date.parse("2026-12-16T00:00:00.000Z");
  const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
  let resolveWarm!: (value: unknown) => void;
  let rejectWarm!: (reason?: unknown) => void;
  const fetchMock = vi.fn()
    .mockImplementationOnce(() => new Promise((resolve) => { resolveWarm = resolve; }))
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectWarm = reject; }))
    .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: "org/model-w2", name: "Warm V2" }] }) });
  vi.stubGlobal("fetch", fetchMock);

  const { idleWorkSnapshot, startTaskDrain, stopTaskDrain } = await import("./task-admission.js");

  try {
    const { listOpenRouterModels, warmOpenRouterModelsCache } = await import("./openrouter-models.js");
    const baselineActive = idleWorkSnapshot().active;

    // Skips warm while idle drain is active
    startTaskDrain({ purpose: "idle" });
    try {
      warmOpenRouterModelsCache();
      expect(fetchMock).toHaveBeenCalledTimes(0);
      expect(idleWorkSnapshot().active).toBe(baselineActive);
    } finally {
      stopTaskDrain();
    }

    // Cold warm starts 1 tracked fetch and coalesces duplicate warm/list calls
    warmOpenRouterModelsCache();
    warmOpenRouterModelsCache();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(idleWorkSnapshot().active).toBe(baselineActive + 1);

    const inflightList = listOpenRouterModels();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveWarm({ ok: true, json: async () => ({ data: [{ id: "org/model-w1", name: "Warm V1" }] }) });
    expect(await inflightList).toEqual([{ id: "openrouter/org/model-w1", label: "Warm V1" }]);
    await vi.waitFor(() => {
      expect(idleWorkSnapshot().active).toBe(baselineActive);
    });

    // No-op when cache is fresh
    warmOpenRouterModelsCache();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advance past fresh TTL; failed warm triggers 30s backoff without unhandled rejection
    nowMs += 15 * 60_000;
    warmOpenRouterModelsCache();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    rejectWarm(new TypeError("upstream timeout"));
    await vi.waitFor(() => {
      expect(idleWorkSnapshot().active).toBe(baselineActive);
    });

    // Backoff suppresses immediate retry
    nowMs += 5_000;
    warmOpenRouterModelsCache();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // After backoff, warm retries and populates fresh v2
    nowMs += 30_000;
    warmOpenRouterModelsCache();
    await vi.waitFor(async () => {
      expect(idleWorkSnapshot().active).toBe(baselineActive);
      expect(await listOpenRouterModels()).toEqual([{ id: "openrouter/org/model-w2", label: "Warm V2" }]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  } finally {
    stopTaskDrain();
    dateNowSpy.mockRestore();
  }
});
