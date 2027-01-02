import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("lists and caches public Boundless harness models without sending credentials and excludes non-tool-use or non-serving entries", async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      currency: "USD",
      data: [
        { id: "deepseek/deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017", serving: true, supports: ["text", "reasoning", "tool-use"] },
        { id: "z-ai/glm-5.3-flash", name: "GLM-5.3 Flash", serving: true, supports: ["text", "tool-use"] },
        { id: "convaiinnovations/laya", name: "Laya", serving: true, supports: ["text"] },
        { id: "retired/model", name: "Retired", serving: false, supports: ["text", "tool-use"] },
        { id: "no-slash-id", name: "Bad", serving: true, supports: ["tool-use"] },
        { id: 42 },
      ],
    }),
  });
  vi.stubGlobal("fetch", fetchMock);
  const { listBoundlessModels } = await import("./boundless-models.js");
  expect(await listBoundlessModels()).toEqual([
    { id: "deepseek/deepseek-v4.1-flash-1017", label: "DeepSeek V4.1 Flash 1017" },
    { id: "z-ai/glm-5.3-flash", label: "GLM-5.3 Flash" },
  ]);
  await listBoundlessModels();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledWith("https://inference.boundless.network/api/catalog", {
    redirect: "error",
    signal: expect.any(AbortSignal),
  });
  await listBoundlessModels(true);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("preserves non-empty access gating metadata from the Boundless catalog", async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      currency: "USD",
      data: [
        {
          id: "boundless/deepseek-v4.1-flash-1214-abliterated",
          name: "DeepSeek V4.1 Flash 1214 Abliterated",
          serving: true,
          supports: ["text", "reasoning", "tool-use"],
          access: "apply",
          contextTokens: 1048576,
        },
        {
          id: "deepseek/deepseek-v4.1-flash-1017",
          name: "DeepSeek V4.1 Flash 1017",
          serving: true,
          supports: ["text", "tool-use"],
        },
        {
          id: "z-ai/glm-5.3-flash",
          name: "GLM-5.3 Flash",
          serving: true,
          supports: ["text", "tool-use"],
          access: "   ",
        },
      ],
    }),
  });
  vi.stubGlobal("fetch", fetchMock);
  const { listBoundlessModels, getCachedBoundlessModelContextTokens } = await import("./boundless-models.js");
  expect(await listBoundlessModels()).toEqual([
    {
      id: "boundless/deepseek-v4.1-flash-1214-abliterated",
      label: "DeepSeek V4.1 Flash 1214 Abliterated",
      access: "apply",
    },
    {
      id: "deepseek/deepseek-v4.1-flash-1017",
      label: "DeepSeek V4.1 Flash 1017",
    },
    {
      id: "z-ai/glm-5.3-flash",
      label: "GLM-5.3 Flash",
    },
  ]);
  expect(getCachedBoundlessModelContextTokens("boundless/deepseek-v4.1-flash-1214-abliterated")).toBe(1048576);
  expect(getCachedBoundlessModelContextTokens("paperclip/boundless/deepseek-v4.1-flash-1214-abliterated")).toBe(1048576);
  expect(getCachedBoundlessModelContextTokens("deepseek/deepseek-v4.1-flash-1017")).toBeUndefined();
});

it("marks network, timeout, rate-limit, and server failures as unavailable catalog errors without reporting contract bugs as outages", async () => {
  const { HttpError } = await import("../errors.js");
  vi.stubGlobal(
    "fetch",
    vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: false, status: 429 })
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: null }) }),
  );
  const { listBoundlessModels, isBoundlessCatalogUnavailable } = await import("./boundless-models.js");
  const serverErr = await listBoundlessModels().catch((err: unknown) => err);
  expect(serverErr).toMatchObject({ status: 503, details: { code: "boundless_catalog_unavailable" } });
  expect(isBoundlessCatalogUnavailable(serverErr)).toBe(true);

  const rateLimited = await listBoundlessModels().catch((err: unknown) => err);
  expect(rateLimited).toMatchObject({ status: 503, details: { code: "boundless_catalog_unavailable" } });
  expect(isBoundlessCatalogUnavailable(rateLimited)).toBe(true);

  const notFound = await listBoundlessModels().catch((err: unknown) => err);
  expect(notFound).toMatchObject({ status: 502, details: { code: "boundless_catalog_error", status: 404 } });
  expect(isBoundlessCatalogUnavailable(notFound)).toBe(false);

  await expect(listBoundlessModels()).rejects.toThrow("Boundless returned an invalid model catalog.");
  expect(
    isBoundlessCatalogUnavailable(
      new HttpError(503, "Could not load Boundless models. Retry or enter a model ID manually.", {
        code: "boundless_catalog_unavailable",
      }),
    ),
  ).toBe(false);
});
