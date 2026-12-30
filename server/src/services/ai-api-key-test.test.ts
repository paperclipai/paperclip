import { beforeEach, describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../middleware/logger.js", () => ({ logger: { warn } }));

const { validateAiApiKey } = await import("./ai-api-key-test.js");

const KEY = "sk-ant-api03-fixture-key-0123456789";

function respond(status: number, body: unknown = "") {
  return vi.fn().mockResolvedValue(new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
}

async function failure(
  request: typeof fetch,
  provider: Parameters<typeof validateAiApiKey>[0] = "anthropic",
  options?: Parameters<typeof validateAiApiKey>[3],
) {
  const error = await validateAiApiKey(provider, KEY, request, options).then(() => null, (thrown: unknown) => thrown);
  expect(error).not.toBeNull();
  const { status, message, details } = error as { status: number; message: string; details: { code: string; reason?: string } };
  return { status, message, code: details.code, ...(details.reason ? { reason: details.reason } : {}) };
}

describe("validateAiApiKey", () => {
  beforeEach(() => warn.mockReset());

  it("accepts a key the provider verifies", async () => {
    await expect(validateAiApiKey("anthropic", KEY, respond(200, { data: [] }))).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([401, 403])("keeps rejecting the key on %s", async status => {
    expect(await failure(respond(status, `{"error":{"type":"authentication_error","message":"invalid x-api-key ${KEY}"}}`)))
      .toEqual({ status: 422, code: "ai_connection_api_key_rejected", message: "The provider rejected this API key." });
  });

  it.each([
    ["a 400", 400, { error: { type: "invalid_request_error" } }, "ai_connection_verification_failed"],
    ["a 402", 402, { error: { code: 402, message: "Insufficient credits" } }, "ai_connection_billing_required"],
    ["an Anthropic billing error", 400, { type: "error", error: { type: "billing_error" } }, "ai_connection_billing_required"],
    ["an OpenAI quota error on 429", 429, { error: { type: "insufficient_quota", code: "insufficient_quota" } }, "ai_connection_billing_required"],
    ["a quota code behind another error type on 429", 429, { error: { type: "invalid_request_error", code: "insufficient_quota" } }, "ai_connection_billing_required"],
    ["a 429", 429, { error: { type: "rate_limit_error" } }, "ai_connection_rate_limited"],
    ["a 500", 500, { error: { type: "api_error" } }, "ai_connection_provider_unavailable"],
    ["an Anthropic overload", 529, { error: { type: "overloaded_error" } }, "ai_connection_provider_unavailable"],
  ])("gives %s its own code", async (_label, status, body, code) => {
    const result = await failure(respond(status, body));
    expect(result.code).toBe(code);
    expect(result.status).toBe(422);
  });

  it("gives each failure its own message", async () => {
    const messages = new Set<string>();
    for (const [status, body] of [[400, {}], [402, {}], [429, {}], [500, {}]] as const) {
      messages.add((await failure(respond(status, body))).message);
    }
    expect(messages.size).toBe(4);
  });

  it("logs the status and the provider's error type without the key or the response text", async () => {
    await failure(respond(429, { error: { type: "rate_limit_error", message: `slow down ${KEY}` } }));

    expect(warn).toHaveBeenCalledWith(
      { provider: "anthropic", status: 429, providerErrorType: "rate_limit_error", failure: "ai_connection_rate_limited" },
      "AI provider did not verify an API key",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(KEY);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("slow down");
  });

  it("logs the billing field when the error type and code differ", async () => {
    await failure(respond(429, { error: { type: "invalid_request_error", code: "insufficient_quota" } }));

    expect(warn.mock.calls[0]![0]).toMatchObject({ providerErrorType: "insufficient_quota", failure: "ai_connection_billing_required" });
  });

  it("logs only known provider error types", async () => {
    await failure(respond(500, { error: { type: KEY } }));
    await failure(respond(500, { error: { type: `${KEY}_suffix` } }));
    await failure(respond(500, { error: { type: "fixture" } }), "openai");
    await failure(respond(429, { error: { type: "custom_upstream_type", code: "rate_limit_exceeded" } }), "openai");
    await failure(respond(503, { error: { status: "UNAVAILABLE" } }), "google");
    await failure(respond(500, "<html>upstream error</html>"));

    expect(warn.mock.calls.map(([fields]) => fields.providerErrorType))
      .toEqual([null, null, null, "rate_limit_exceeded", "UNAVAILABLE", null]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(KEY);
  });

  it("reads at most a bounded part of a large error body", async () => {
    const body = `{"error":{"type":"api_error"},"padding":"${"x".repeat(64 * 1024)}"}`;
    const result = await failure(respond(500, body));
    expect(result.code).toBe("ai_connection_provider_unavailable");
    expect(warn.mock.calls[0]![0].providerErrorType).toBeNull();
  });

  it("separates a timeout from an unreachable provider", async () => {
    const timedOut = await failure(vi.fn().mockRejectedValue(new DOMException("The operation timed out.", "TimeoutError")));
    expect(timedOut.code).toBe("ai_connection_verification_timeout");

    const unreachable = await failure(vi.fn().mockRejectedValue(new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } })));
    expect(unreachable.code).toBe("ai_connection_provider_unreachable");

    expect(warn.mock.calls.map(([fields]) => fields.networkError)).toEqual(["timeout", "ENOTFOUND"]);
  });

  it("classifies Boundless 402 budget errors with actionable Team vs Member key guidance", async () => {
    const teamEmpty = await failure(
      respond(402, { error: { type: "budget_exceeded", code: "member_credits_exhausted", message: "Team credits empty" } }),
      "boundless",
    );
    expect(teamEmpty).toMatchObject({
      status: 422,
      code: "ai_connection_billing_required",
      reason: "boundless_team_credits_empty",
    });
    expect(teamEmpty.message).toMatch(/Team keys/i);
    expect(teamEmpty.message).toMatch(/Member key/i);

    const keyCap = await failure(
      respond(402, { error: { type: "budget_exceeded", code: "key_budget_exhausted", message: "Key cap hit" } }),
      "boundless",
    );
    expect(keyCap).toMatchObject({
      status: 422,
      code: "ai_connection_billing_required",
      reason: "boundless_key_budget_exhausted",
    });
    expect(keyCap.message).toMatch(/spending limit/i);
    const devEmpty = await failure(
      respond(402, { error: { type: "budget_exceeded", code: "development_credits_exhausted", message: "Dev credits empty" } }),
      "boundless",
    );
    expect(devEmpty).toMatchObject({
      status: 422,
      code: "ai_connection_billing_required",
      reason: "boundless_credits_exhausted",
    });
  });

  it("rejects a Boundless key with $0 balance on /v1/credits and distinguishes Team keys, key caps, and seat plans", async () => {
    const mockBoundless = (creditsStatus: number, creditsBody: unknown) =>
      vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
        .mockResolvedValueOnce(new Response(typeof creditsBody === "string" ? creditsBody : JSON.stringify(creditsBody), { status: creditsStatus }));

    const teamKey = await failure(
      mockBoundless(200, { object: "credits", currency: "usd", balance: 0, total_credits: 0, total_spent: 0, key: { spent: 0, limit: null }, plan: null }),
      "boundless",
      { region: "us" },
    );
    expect(teamKey).toMatchObject({
      status: 422,
      code: "ai_connection_billing_required",
      reason: "boundless_team_credits_empty",
    });

    const teamKeyWithNonSeatPlanAndPositiveBalance = await failure(
      mockBoundless(200, { object: "credits", currency: "usd", balance: "25", total_credits: "0", total_spent: "0", key: { spent: 0, limit: null }, plan: { name: "Starter" } }),
      "boundless",
    );
    expect(teamKeyWithNonSeatPlanAndPositiveBalance).toMatchObject({
      status: 422,
      code: "ai_connection_billing_required",
      reason: "boundless_team_credits_empty",
    });

    const cappedKey = await failure(
      mockBoundless(200, { object: "credits", currency: "usd", balance: 25, total_credits: 25, total_spent: 0, key: { spent: 5, limit: 5 }, plan: { name: "Starter", left: 25 } }),
      "boundless",
    );
    expect(cappedKey).toMatchObject({
      status: 422,
      code: "ai_connection_billing_required",
      reason: "boundless_key_budget_exhausted",
    });

    const emptySeat = await failure(
      mockBoundless(200, { object: "credits", currency: "usd", balance: "0", total_credits: 0, total_spent: 0, key: { spent: 25, limit: null }, plan: { name: "Starter", left: 0 } }),
      "boundless",
    );
    expect(emptySeat).toMatchObject({
      status: 422,
      code: "ai_connection_billing_required",
      reason: "boundless_credits_exhausted",
    });
  });

  it("accepts Boundless keys with available balance, unlimited plans, null balance, or non-402 /v1/credits errors", async () => {
    const erroredCreditsResponse = () => {
      const body = new ReadableStream({
        start(controller) {
          controller.error(new Error("stream reset"));
        },
      });
      return new Response(body, { status: 500 });
    };
    const cases: Array<() => typeof fetch> = [
      () => vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ balance: 25, key: { spent: 0, limit: null }, plan: { name: "Starter", left: 25 } }), { status: 200 })),
      () => vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ balance: 0, key: { spent: 0, limit: null }, plan: { name: "Unlimited", left: 0 } }), { status: 200 })),
      () => vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ balance: 0, key: { spent: 0, limit: null }, plan: { tier: "unlimited" } }), { status: 200 })),
      () => vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ balance: null, key: { spent: 0, limit: null }, plan: null }), { status: 200 })),
      () => vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
        .mockResolvedValueOnce(new Response("forbidden", { status: 403 })),
      () => vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
        .mockResolvedValueOnce(erroredCreditsResponse()),
      () => vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
        .mockRejectedValueOnce(new TypeError("fetch failed")),
    ];

    for (const makeFetch of cases) {
      await expect(validateAiApiKey("boundless", KEY, makeFetch())).resolves.toBeUndefined();
    }
  });
});
