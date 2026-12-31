import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { REST_CONNECTORS, restConnectorFor } from "../rest-registry.js";
import {
  CURRENCYFREAKS_API_URL,
  CURRENCYFREAKS_METHOD,
  CURRENCYFREAKS_TOOLS,
  currencyfreaksClient,
  currencyfreaksRisk,
  isCurrencyFreaksConnection,
  isCurrentCurrencyFreaksCatalogEntry,
} from "./index.js";

const TEST_SECRET = "cf_secret_key_9876543210+special";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("currencyfreaks REST connector", () => {
  it("registers in REST_CONNECTORS, matches with or without trailing slash, and validates catalog hashes and risk parity", () => {
    expect(REST_CONNECTORS.some((c) => c.sourceTemplateKey === "currencyfreaks")).toBe(true);
    const conn = {
      transport: "rest_api",
      config: {
        url: `${CURRENCYFREAKS_API_URL}/`,
        sourceTemplateKey: "currencyfreaks",
        connectionMethodKey: CURRENCYFREAKS_METHOD,
      },
    };
    expect(isCurrencyFreaksConnection(conn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("currencyfreaks");
    expect(
      isCurrencyFreaksConnection({
        transport: "rest_api",
        config: { url: "https://evil.example", sourceTemplateKey: "currencyfreaks", connectionMethodKey: CURRENCYFREAKS_METHOD },
      }),
    ).toBe(false);

    expect(CURRENCYFREAKS_TOOLS).toHaveLength(4);
    for (const tool of CURRENCYFREAKS_TOOLS) {
      expect(currencyfreaksRisk(tool.name)).toBe("read");
      expect(
        isCurrentCurrencyFreaksCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, "read"),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(true);
    }
    expect(
      isCurrentCurrencyFreaksCatalogEntry({
        toolName: "currencyfreaks_get_latest_rates",
        versionHash: "stale",
        schemaHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("sends apikey query param on rates endpoints without Authorization, redacts outputs, and executes probe plus all 4 read tools", async () => {
    const calls: string[] = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBeNull();
      const parsed = new URL(url);
      calls.push(parsed.pathname);

      if (parsed.pathname === "/v2.0/rates/latest") {
        expect(parsed.searchParams.get("apikey")).toBe(TEST_SECRET);
        return jsonResponse({
          date: "2026-12-12 23:59:00+00",
          base: "USD",
          rates: { EUR: "0.92", GBP: "0.78", JPY: "160.5" },
        });
      }
      if (parsed.pathname === "/v2.0/supported-currencies") {
        expect(parsed.searchParams.get("apikey")).toBeNull();
        return jsonResponse({
          supportedCurrenciesMap: {
            EUR: { currencyCode: "EUR", currencyName: `Euro ${TEST_SECRET}`, countryCode: "EU", countryName: "Eurozone", status: "AVAILABLE" },
            GBP: { currencyCode: "GBP", currencyName: "British Pound", countryCode: "GB", countryName: "United Kingdom", status: "AVAILABLE" },
          },
        });
      }
      if (parsed.pathname === "/v2.0/currency-symbols") {
        expect(parsed.searchParams.get("apikey")).toBeNull();
        return jsonResponse({
          currencySymbols: {
            EUR: "Euro",
            GBP: "British Pound",
            JPY: "Japanese Yen",
          },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    const client = currencyfreaksClient({ Authorization: `Bearer ${TEST_SECRET}` }, request);
    expect(await client.probe()).toEqual({ ok: true, base: "USD", date: "2026-12-12 23:59:00+00" });

    const latest = (await client.invoke("currencyfreaks_get_latest_rates", {
      symbols: ["eur", "EUR", "gbp"],
    })) as { base: string; count: number; rates: Record<string, number> };
    expect(latest.base).toBe("USD");
    expect(latest.count).toBe(3);
    expect(latest.rates.EUR).toBe(0.92);

    const converted = (await client.invoke("currencyfreaks_convert_currency", {
      from: "eur",
      to: "gbp",
      amount: 100,
    })) as { from: string; to: string; rate: number; convertedAmount: number };
    expect(converted.from).toBe("EUR");
    expect(converted.to).toBe("GBP");
    expect(converted.rate).toBe(0.78 / 0.92);
    expect(converted.convertedAmount).toBe(100 * (0.78 / 0.92));

    const smallRateClient = currencyfreaksClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
      async () =>
        jsonResponse({
          date: "2026-12-12 23:59:00+00",
          base: "USD",
          rates: { BTC: "0.000000015" },
        }),
    );
    const btcConverted = (await smallRateClient.invoke("currencyfreaks_convert_currency", {
      from: "USD",
      to: "BTC",
      amount: 1,
    })) as { rate: number; convertedAmount: number };
    expect(btcConverted.rate).toBe(1.5e-8);
    expect(btcConverted.convertedAmount).toBe(1.5e-8);

    const supported = (await client.invoke("currencyfreaks_list_supported_currencies", {
      query: "euro",
      status: "AVAILABLE",
      limit: 5,
    })) as { count: number; totalCount: number; offset: number; hasMore: boolean; nextOffset: number | null; currencies: Array<{ code: string; name: string }> };
    expect(supported.count).toBe(1);
    expect(supported.totalCount).toBe(1);
    expect(supported.offset).toBe(0);
    expect(supported.hasMore).toBe(false);
    expect(supported.nextOffset).toBeNull();
    expect(supported.currencies[0]?.code).toBe("EUR");
    expect(supported.currencies[0]?.name).not.toContain(TEST_SECRET);

    const supportedPage1 = (await client.invoke("currencyfreaks_list_supported_currencies", {
      limit: 1,
      offset: 0,
    })) as unknown as { count: number; totalCount: number; hasMore: boolean; nextOffset: number | null; currencies: Array<{ code: string }> };
    expect(supportedPage1).toMatchObject({ count: 1, totalCount: 2, hasMore: true, nextOffset: 1 });
    expect(supportedPage1.currencies[0]?.code).toBe("EUR");

    const supportedPage2 = (await client.invoke("currencyfreaks_list_supported_currencies", {
      limit: 1,
      offset: 1,
    })) as unknown as { count: number; totalCount: number; hasMore: boolean; nextOffset: number | null; currencies: Array<{ code: string }> };
    expect(supportedPage2).toMatchObject({ count: 1, totalCount: 2, hasMore: false, nextOffset: null });
    expect(supportedPage2.currencies[0]?.code).toBe("GBP");

    const symbolsPage1 = (await client.invoke("currencyfreaks_list_currency_symbols", {
      limit: 2,
      offset: 0,
    })) as { count: number; totalCount: number; hasMore: boolean; nextOffset: number | null; symbols: Array<{ code: string }> };
    expect(symbolsPage1).toMatchObject({ count: 2, totalCount: 3, hasMore: true, nextOffset: 2 });

    const symbolsPage2 = (await client.invoke("currencyfreaks_list_currency_symbols", {
      limit: 2,
      offset: 2,
    })) as { count: number; totalCount: number; hasMore: boolean; nextOffset: number | null; symbols: Array<{ code: string }> };
    expect(symbolsPage2).toMatchObject({ count: 1, totalCount: 3, hasMore: false, nextOffset: null });
    expect(symbolsPage2.symbols[0]?.code).toBe("JPY");
    expect(calls).toHaveLength(8);
  });

  it("rejects missing key, invalid inputs, and unknown keys for all 4 tools with zero network calls", async () => {
    let calls = 0;
    const request = async (): Promise<Response> => {
      calls += 1;
      return jsonResponse({});
    };

    expect(() => currencyfreaksClient({}, request)).toThrow(/API key/i);
    const client = currencyfreaksClient({ Authorization: `Bearer ${TEST_SECRET}` }, request);
    await expect(client.invoke("currencyfreaks_unknown", {})).rejects.toMatchObject({ status: 404 });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["currencyfreaks_get_latest_rates", { base: "U" }],
      ["currencyfreaks_get_latest_rates", { symbols: [] }],
      ["currencyfreaks_get_latest_rates", { unexpected: true }],
      ["currencyfreaks_convert_currency", { from: "USD", to: "EUR", amount: 0 }],
      ["currencyfreaks_convert_currency", { from: "USD", to: "EUR", amount: -10 }],
      ["currencyfreaks_convert_currency", { from: "USD", to: "EUR", amount: 10, unexpected: true }],
      ["currencyfreaks_list_supported_currencies", { status: "UNKNOWN" }],
      ["currencyfreaks_list_supported_currencies", { limit: 0 }],
      ["currencyfreaks_list_supported_currencies", { offset: -1 }],
      ["currencyfreaks_list_supported_currencies", { unexpected: true }],
      ["currencyfreaks_list_currency_symbols", { limit: 500 }],
      ["currencyfreaks_list_currency_symbols", { offset: -1 }],
      ["currencyfreaks_list_currency_symbols", { unexpected: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "currencyfreaks_invalid_arguments" },
      });
    }
    expect(calls).toBe(0);
  });

  it("redacts raw and encoded apikey on HTTP errors, rejects empty payloads across all tools, enforces 4 MiB cap, and propagates active abort", async () => {
    for (const status of [401, 403, 404, 429, 500]) {
      const client = currencyfreaksClient(
        { Authorization: `Bearer ${TEST_SECRET}` },
        async () => new Response(`error echoing ${TEST_SECRET} and ${encodeURIComponent(TEST_SECRET)}`, { status }),
      );
      await expect(client.invoke("currencyfreaks_get_latest_rates", {})).rejects.toSatisfy((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return !msg.includes(TEST_SECRET) && !msg.includes(encodeURIComponent(TEST_SECRET));
      });
    }

    const emptyClient = currencyfreaksClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
      async () => jsonResponse({}),
    );
    await expect(emptyClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "currencyfreaks_invalid_response" },
    });
    for (const [tool, params] of [
      ["currencyfreaks_get_latest_rates", {}],
      ["currencyfreaks_convert_currency", { from: "USD", to: "EUR", amount: 10 }],
      ["currencyfreaks_list_supported_currencies", {}],
      ["currencyfreaks_list_currency_symbols", {}],
    ] as const) {
      await expect(emptyClient.invoke(tool, params)).rejects.toMatchObject({
        status: 502,
        details: { code: "currencyfreaks_invalid_response" },
      });
    }

    const hugeClient = currencyfreaksClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
      async () => new Response("x".repeat(4 * 1024 * 1024 + 128), { status: 200 }),
    );
    await expect(hugeClient.invoke("currencyfreaks_get_latest_rates", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "currencyfreaks_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let resolveDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      resolveDispatched = resolve;
    });
    const abortClient = currencyfreaksClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
      async (_url, init) => {
        dispatched = true;
        resolveDispatched();
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
      controller.signal,
    );
    const pending = abortClient.invoke("currencyfreaks_get_latest_rates", {});
    await dispatchedPromise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 504, details: { code: "currencyfreaks_deadline_exceeded" } });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);
  });
});
