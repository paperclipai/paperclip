import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  FIXER_DEFAULT_URL,
  FIXER_METHOD,
  FIXER_TOOLS,
  fixerClient,
  fixerRisk,
  isCurrentFixerCatalogEntry,
} from "./index.js";

const ACCESS_KEY = "fixer_secret_access_key_99887766";
const HEADERS = { Authorization: `Bearer ${ACCESS_KEY}` };

const jsonResponse = (body: unknown, status = 200, extraHeaders?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });

describe("Fixer Track B REST connector", () => {
  it("matches restConnectorFor and exposes 4 valid read-only tools with accurate hashes", () => {
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "fixer", url: FIXER_DEFAULT_URL, connectionMethodKey: FIXER_METHOD },
    })?.sourceTemplateKey).toBe("fixer");
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "fixer", url: `${FIXER_DEFAULT_URL}/`, connectionMethodKey: FIXER_METHOD },
    })?.sourceTemplateKey).toBe("fixer");
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "fixer", url: "https://example.com", connectionMethodKey: FIXER_METHOD },
    })).toBeUndefined();

    expect(FIXER_TOOLS).toHaveLength(4);
    for (const tool of FIXER_TOOLS) {
      expect(fixerRisk(tool.name)).toBe("read");
      expect(tool.inputSchema.type).toBe("object");
      expect(isCurrentFixerCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, "read"),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: "read",
      })).toBe(true);
      expect(isCurrentFixerCatalogEntry({
        toolName: tool.name,
        versionHash: "stale",
        schemaHash: null,
        riskLevel: "read",
      })).toBe(false);
    }
    expect(fixerRisk("unknown_tool")).toBe("write");
  });

  it("executes probe and all 4 tools with stripped Authorization, pagination, full-precision cross-rate, and redaction", async () => {
    const calls: Array<{ method: string; url: string; authHeader: string | null }> = [];
    const client = fixerClient(HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      calls.push({ method: init.method ?? "GET", url, authHeader: h.get("authorization") });
      const parsed = new URL(url);
      if (parsed.pathname === "/api/symbols") {
        return jsonResponse({
          success: true,
          symbols: {
            BTC: "Bitcoin",
            EUR: `Euro ${ACCESS_KEY}`,
            GBP: "British Pound Sterling",
            USD: "United States Dollar",
          },
        });
      }
      if (parsed.pathname === "/api/latest") {
        return jsonResponse({
          success: true,
          timestamp: 1765640000,
          base: "EUR",
          date: "2026-12-13",
          rates: { USD: 1.08, GBP: 0.84, BTC: 0.0000108 },
        });
      }
      if (parsed.pathname === "/api/2026-12-01") {
        return jsonResponse({
          success: true,
          historical: true,
          timestamp: 1764633599,
          base: "EUR",
          date: "2026-12-01",
          rates: { USD: 1.05, GBP: 0.83 },
        });
      }
      return jsonResponse({ success: false }, 404);
    });

    expect(await client.probe()).toEqual({ ok: true, symbolCount: 4 });

    const page1 = await client.invoke("fixer_list_symbols", { offset: 0, limit: 2 }) as {
      totalCount: number;
      hasMore: boolean;
      nextOffset: number | null;
      symbols: Array<{ code: string; name: string }>;
    };
    expect(page1.totalCount).toBe(4);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffset).toBe(2);
    expect(page1.symbols[1]?.name).not.toContain(ACCESS_KEY);

    const page2 = await client.invoke("fixer_list_symbols", { offset: 2, limit: 2 }) as {
      hasMore: boolean;
      nextOffset: number | null;
    };
    expect(page2.hasMore).toBe(false);
    expect(page2.nextOffset).toBeNull();

    const latest = await client.invoke("fixer_get_latest_rates", { symbols: ["USD", "GBP", "USD"] }) as {
      base: string;
      rates: Record<string, number>;
    };
    expect(latest.base).toBe("EUR");
    expect(latest.rates.USD).toBe(1.08);

    const hist = await client.invoke("fixer_get_historical_rates", { date: "2026-12-01", symbols: ["USD", "GBP"] }) as {
      historical: boolean;
      date: string;
    };
    expect(hist.historical).toBe(true);
    expect(hist.date).toBe("2026-12-01");

    const converted = await client.invoke("fixer_convert_currency", { from: "USD", to: "BTC", amount: 1 }) as {
      rate: number;
      convertedAmount: number;
    };
    expect(converted.rate).toBeCloseTo(0.00001, 10);
    expect(converted.convertedAmount).toBeCloseTo(0.00001, 10);
    expect(converted.convertedAmount).toBeGreaterThan(0);

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${FIXER_DEFAULT_URL}/symbols?access_key=${ACCESS_KEY}`,
      `GET ${FIXER_DEFAULT_URL}/symbols?access_key=${ACCESS_KEY}`,
      `GET ${FIXER_DEFAULT_URL}/symbols?access_key=${ACCESS_KEY}`,
      `GET ${FIXER_DEFAULT_URL}/latest?symbols=USD%2CGBP&access_key=${ACCESS_KEY}`,
      `GET ${FIXER_DEFAULT_URL}/2026-12-01?symbols=USD%2CGBP&access_key=${ACCESS_KEY}`,
      `GET ${FIXER_DEFAULT_URL}/latest?symbols=USD%2CBTC&access_key=${ACCESS_KEY}`,
    ]);
    for (const c of calls) {
      expect(c.authHeader).toBeNull();
    }
  });

  it("rejects invalid inputs with zero calls, enforces payload/error/4 MiB guards, and bounds 429 retries", async () => {
    let calls = 0;
    const guardClient = fixerClient(HEADERS, async () => {
      calls += 1;
      return jsonResponse({ success: true });
    });

    const tomorrowUtc = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const badCases: Array<[string, Record<string, unknown>]> = [
      ["fixer_list_symbols", { offset: -1 }],
      ["fixer_list_symbols", { limit: 0 }],
      ["fixer_list_symbols", { extra: true }],
      ["fixer_get_latest_rates", { base: "US" }],
      ["fixer_get_latest_rates", { symbols: ["123"] }],
      ["fixer_get_historical_rates", { date: "2025-02-30" }],
      ["fixer_get_historical_rates", { date: "1990-01-01" }],
      ["fixer_get_historical_rates", { date: tomorrowUtc }],
      ["fixer_get_historical_rates", { date: "2099-01-01" }],
      ["fixer_convert_currency", { from: "USD", to: "EUR", amount: 0 }],
      ["fixer_convert_currency", { from: "USD", to: "EUR", amount: -10 }],
    ];
    for (const [tool, params] of badCases) {
      await expect(guardClient.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "fixer_invalid_arguments" },
      });
    }
    expect(calls).toBe(0);

    const emptyClient = fixerClient(HEADERS, async () => jsonResponse({}));
    await expect(emptyClient.probe()).rejects.toMatchObject({ status: 502, details: { code: "fixer_invalid_response" } });
    await expect(emptyClient.invoke("fixer_get_latest_rates", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "fixer_invalid_response" },
    });

    const badRateClient = fixerClient(HEADERS, async () =>
      jsonResponse({ success: true, base: "EUR", date: "2026-12-13", rates: { USD: "broken" } }),
    );
    await expect(badRateClient.invoke("fixer_get_latest_rates", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "fixer_invalid_response" },
    });

    const authErrClient = fixerClient(HEADERS, async () =>
      jsonResponse({ success: false, error: { code: 101, info: `Invalid key ${ACCESS_KEY}` } }),
    );
    await authErrClient.probe().then(
      () => { throw new Error("expected rejection"); },
      (err: { status: number; message: string; details?: { code?: string } }) => {
        expect(err.status).toBe(401);
        expect(err.details?.code).toBe("fixer_auth_failed");
        expect(err.message).not.toContain(ACCESS_KEY);
      },
    );

    let retryAttempts = 0;
    const retryOkClient = fixerClient(HEADERS, async () => {
      retryAttempts += 1;
      if (retryAttempts === 1) {
        return jsonResponse({ success: false, error: { code: 106 } }, 429, { "retry-after": "0" });
      }
      return jsonResponse({ success: true, symbols: { USD: "US Dollar" } });
    });
    expect(await retryOkClient.probe()).toEqual({ ok: true, symbolCount: 1 });
    expect(retryAttempts).toBe(2);

    let failFastAttempts = 0;
    const failFastClient = fixerClient(HEADERS, async () => {
      failFastAttempts += 1;
      return jsonResponse({ success: false, error: { code: 106 } }, 429, { "retry-after": "60" });
    });
    await expect(failFastClient.probe()).rejects.toMatchObject({
      status: 429,
      details: { code: "fixer_rate_limited" },
    });
    expect(failFastAttempts).toBe(1);

    const hugeClient = fixerClient(HEADERS, async () =>
      new Response(Buffer.alloc(4 * 1024 * 1024 + 32, 0x61), { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(hugeClient.invoke("fixer_list_symbols", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "fixer_output_limit" },
    });
  });
});
