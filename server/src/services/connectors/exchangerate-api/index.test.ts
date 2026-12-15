import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  EXCHANGERATE_API_URL,
  EXCHANGERATE_METHOD,
  EXCHANGERATE_TOOLS,
  exchangerateClient,
  exchangerateRisk,
  isCurrentExchangerateCatalogEntry,
  isExchangerateConnection,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const TEST_KEY = "fx_live_secret_key_9876543210";

describe("ExchangeRate-API REST connector", () => {
  it("matches only host-pinned ExchangeRate-API connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "exchangerate-api",
        connectionMethodKey: EXCHANGERATE_METHOD,
        url: EXCHANGERATE_API_URL,
      },
    };
    expect(isExchangerateConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("exchangerate-api");
    expect(isExchangerateConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "exchangerate-api", connectionMethodKey: EXCHANGERATE_METHOD, url: "https://evil.example.com" },
    })).toBe(false);
    expect(isExchangerateConnection({
      transport: "mcp_remote",
      config: { sourceTemplateKey: "exchangerate-api", connectionMethodKey: EXCHANGERATE_METHOD, url: EXCHANGERATE_API_URL },
    })).toBe(false);

    expect(EXCHANGERATE_TOOLS.map((tool) => tool.name)).toEqual([
      "exchangerate_get_latest_rates",
      "exchangerate_convert_pair",
      "exchangerate_list_supported_codes",
      "exchangerate_get_quota",
    ]);

    for (const tool of EXCHANGERATE_TOOLS) {
      const risk = exchangerateRisk(tool.name);
      expect(isCurrentExchangerateCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      })).toBe(true);
    }
    expect(exchangerateRisk("exchangerate_unknown")).toBe("destructive");
  });

  it("sends Bearer authorization and executes probe plus all 4 read tools", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const client = exchangerateClient({ Authorization: `Bearer ${TEST_KEY}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({ url, auth: headers.get("authorization") });

      if (url === `${EXCHANGERATE_API_URL}/v6/quota`) {
        return jsonResponse({
          result: "success",
          plan_quota: 1500,
          requests_remaining: 1498,
          refresh_day_of_month: 13,
        });
      }
      if (url === `${EXCHANGERATE_API_URL}/v6/latest/USD`) {
        return jsonResponse({
          result: "success",
          base_code: "USD",
          time_last_update_utc: "Sun, 13 Dec 2026 00:00:02 +0000",
          time_next_update_utc: "Mon, 14 Dec 2026 00:00:02 +0000",
          conversion_rates: { USD: 1, EUR: 0.9265, GBP: 0.785, JPY: 151.2 },
        });
      }
      if (url === `${EXCHANGERATE_API_URL}/v6/pair/USD/EUR/100`) {
        return jsonResponse({
          result: "success",
          base_code: "USD",
          target_code: "EUR",
          conversion_rate: 0.9265,
          conversion_result: 92.65,
          time_last_update_utc: "Sun, 13 Dec 2026 00:00:02 +0000",
          time_next_update_utc: "Mon, 14 Dec 2026 00:00:02 +0000",
        });
      }
      if (url === `${EXCHANGERATE_API_URL}/v6/pair/USD/EUR`) {
        return jsonResponse({
          result: "success",
          base_code: "USD",
          target_code: "EUR",
          conversion_rate: 0.9265,
        });
      }
      if (url === `${EXCHANGERATE_API_URL}/v6/codes`) {
        return jsonResponse({
          result: "success",
          supported_codes: [["USD", "United States Dollar"], ["EUR", "Euro"]],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    expect(await client.probe()).toEqual({ ok: true, planQuota: 1500, requestsRemaining: 1498 });

    expect(await client.invoke("exchangerate_get_latest_rates", { baseCode: "usd", symbols: ["eur", "jpy"] })).toEqual({
      baseCode: "USD",
      lastUpdateUtc: "Sun, 13 Dec 2026 00:00:02 +0000",
      nextUpdateUtc: "Mon, 14 Dec 2026 00:00:02 +0000",
      rateCount: 2,
      rates: { EUR: 0.9265, JPY: 151.2 },
    });

    expect(await client.invoke("exchangerate_convert_pair", { baseCode: "usd", targetCode: "eur", amount: 100 })).toEqual({
      baseCode: "USD",
      targetCode: "EUR",
      conversionRate: 0.9265,
      amount: 100,
      conversionResult: 92.65,
      lastUpdateUtc: "Sun, 13 Dec 2026 00:00:02 +0000",
      nextUpdateUtc: "Mon, 14 Dec 2026 00:00:02 +0000",
    });

    expect(await client.invoke("exchangerate_convert_pair", { baseCode: "USD", targetCode: "EUR" })).toEqual({
      baseCode: "USD",
      targetCode: "EUR",
      conversionRate: 0.9265,
      lastUpdateUtc: null,
      nextUpdateUtc: null,
    });

    expect(await client.invoke("exchangerate_list_supported_codes", {})).toEqual({
      count: 2,
      codes: [
        { code: "USD", name: "United States Dollar" },
        { code: "EUR", name: "Euro" },
      ],
    });

    expect(await client.invoke("exchangerate_get_quota", {})).toEqual({
      planQuota: 1500,
      requestsRemaining: 1498,
      refreshDayOfMonth: 13,
    });

    expect(calls.every((call) => call.auth === `Bearer ${TEST_KEY}`)).toBe(true);
    expect(calls.map((call) => call.url)).toEqual([
      `${EXCHANGERATE_API_URL}/v6/quota`,
      `${EXCHANGERATE_API_URL}/v6/latest/USD`,
      `${EXCHANGERATE_API_URL}/v6/pair/USD/EUR/100`,
      `${EXCHANGERATE_API_URL}/v6/pair/USD/EUR`,
      `${EXCHANGERATE_API_URL}/v6/codes`,
      `${EXCHANGERATE_API_URL}/v6/quota`,
    ]);
  });

  it("rejects invalid and unknown-key inputs across all 4 tools without sending upstream requests", async () => {
    let calls = 0;
    const client = exchangerateClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => {
      calls += 1;
      return jsonResponse({ result: "success" });
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["exchangerate_get_latest_rates", { baseCode: "US" }],
      ["exchangerate_get_latest_rates", { baseCode: "USD", symbols: [] }],
      ["exchangerate_get_latest_rates", { baseCode: "USD", extra: true }],
      ["exchangerate_convert_pair", { baseCode: "USD", targetCode: "EURO" }],
      ["exchangerate_convert_pair", { baseCode: "USD", targetCode: "EUR", amount: 0 }],
      ["exchangerate_convert_pair", { baseCode: "USD", targetCode: "EUR", amount: -10 }],
      ["exchangerate_convert_pair", { baseCode: "USD", targetCode: "EUR", extra: true }],
      ["exchangerate_list_supported_codes", { extra: true }],
      ["exchangerate_get_quota", { extra: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "exchangerate_arguments_invalid" },
      });
    }

    await expect(client.invoke("exchangerate_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "exchangerate_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("validates malformed payloads, maps API/HTTP errors with redaction, enforces 4 MiB cap, and handles active mid-flight aborts", async () => {
    const badCodes = exchangerateClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({ result: "success", supported_codes: [null] }),
    );
    await expect(badCodes.invoke("exchangerate_list_supported_codes", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "exchangerate_invalid_response" },
    });

    const badRates = exchangerateClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({ result: "success", conversion_rates: { USD: "not-a-number" } }),
    );
    await expect(badRates.invoke("exchangerate_get_latest_rates", { baseCode: "USD" })).rejects.toMatchObject({
      status: 502,
      details: { code: "exchangerate_invalid_response" },
    });

    for (const [errorType, expectedStatus, expectedCode] of [
      ["invalid-key", 401, "exchangerate_unauthorized"],
      ["quota-reached", 429, "exchangerate_rate_limited"],
      ["unsupported-code", 422, "exchangerate_arguments_invalid"],
    ] as const) {
      const apiErr = exchangerateClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
        jsonResponse({ result: "error", "error-type": errorType }),
      );
      await expect(apiErr.invoke("exchangerate_get_latest_rates", { baseCode: "USD" })).rejects.toMatchObject({
        status: expectedStatus,
        details: { code: expectedCode },
      });
    }

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "exchangerate_unauthorized"],
      [403, 403, "exchangerate_forbidden"],
      [404, 404, "exchangerate_not_found"],
      [429, 429, "exchangerate_rate_limited"],
      [500, 502, "exchangerate_request_failed"],
    ] as const) {
      const failing = exchangerateClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
        jsonResponse({ message: `Rejected Bearer ${TEST_KEY}` }, status),
      );
      const err = await failing.invoke("exchangerate_get_quota", {}).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(TEST_KEY);
      expect(err.message).not.toContain("fx_live_");
    }

    const huge = exchangerateClient(
      { Authorization: `Bearer ${TEST_KEY}` },
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 64));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    await expect(huge.invoke("exchangerate_get_latest_rates", { baseCode: "USD" })).rejects.toMatchObject({
      status: 502,
      details: { code: "exchangerate_output_limit" },
    });

    const controller = new AbortController();
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    let signalAborted = false;
    const slow = exchangerateClient(
      { Authorization: `Bearer ${TEST_KEY}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
          markDispatched();
        }),
      controller.signal,
      Date.now() + 5_000,
    );
    const pending = slow.invoke("exchangerate_get_quota", {});
    await dispatchedPromise;
    controller.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "exchangerate_deadline_exceeded" },
    });
    expect(signalAborted).toBe(true);

    const leakySuccess = exchangerateClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({
        result: "success",
        supported_codes: [["USD", `Dollar echoed Bearer ${TEST_KEY}`]],
      }),
    );
    const sanitized = JSON.stringify(await leakySuccess.invoke("exchangerate_list_supported_codes", {}));
    expect(sanitized).not.toContain(TEST_KEY);
    expect(sanitized).not.toContain("fx_live_");
  });
});
