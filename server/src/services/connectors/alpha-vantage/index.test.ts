import { describe, expect, it } from "vitest";
import { ToolGatewayHttpError } from "../../tool-gateway.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  ALPHA_VANTAGE_API_URL,
  ALPHA_VANTAGE_METHOD,
  ALPHA_VANTAGE_TOOLS,
  alphaVantageClient,
  alphaVantageRisk,
  isAlphaVantageConnection,
  isCurrentAlphaVantageCatalogEntry,
  type AlphaVantageRequest,
} from "./index.js";

const HEADERS = { Authorization: "Bearer av_test_key_999" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Alpha Vantage REST connector", () => {
  it("registers in REST_CONNECTORS and resolves via restConnectorFor", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "alpha-vantage",
        connectionMethodKey: ALPHA_VANTAGE_METHOD,
        url: ALPHA_VANTAGE_API_URL,
      },
    };
    expect(isAlphaVantageConnection(conn)).toBe(true);
    expect(isAlphaVantageConnection({ transport: "remote_mcp", config: conn.config })).toBe(false);
    expect(
      isAlphaVantageConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "alpha-vantage",
          connectionMethodKey: ALPHA_VANTAGE_METHOD,
          url: "https://evil.example",
        },
      }),
    ).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("alpha-vantage");
    expect(registered?.tools).toHaveLength(7);
    expect(ALPHA_VANTAGE_TOOLS.map((t) => t.name)).toEqual([
      "alpha_vantage_get_quote",
      "alpha_vantage_search_symbols",
      "alpha_vantage_get_daily_series",
      "alpha_vantage_get_company_overview",
      "alpha_vantage_get_fx_rate",
      "alpha_vantage_get_news_sentiment",
      "alpha_vantage_get_market_status",
    ]);
    expect(alphaVantageRisk("alpha_vantage_get_quote")).toBe("read");
    expect(alphaVantageRisk("alpha_vantage_unknown")).toBe("write");
    expect(
      isCurrentAlphaVantageCatalogEntry({
        toolName: "alpha_vantage_get_quote",
        versionHash: "wrong",
        schemaHash: null,
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("probes and invokes all 7 tools with exact /query URLs, apikey query param, and no Authorization header on wire", async () => {
    const captured: Array<{ url: string; method: string; auth: string | null }> = [];
    const mockReq: AlphaVantageRequest = async (url, init) => {
      const h = new Headers(init.headers);
      captured.push({ url, method: init.method ?? "GET", auth: h.get("authorization") });
      const u = new URL(url);
      const fn = u.searchParams.get("function");
      if (fn === "GLOBAL_QUOTE") {
        return jsonResponse({ "Global Quote": { "01. symbol": u.searchParams.get("symbol"), "05. price": "275.3000" } });
      }
      if (fn === "SYMBOL_SEARCH") {
        return jsonResponse({ bestMatches: [{ "1. symbol": "MSFT", "2. name": "Microsoft Corporation" }] });
      }
      if (fn === "TIME_SERIES_DAILY") {
        return jsonResponse({
          "Meta Data": { "2. Symbol": "IBM" },
          "Time Series (Daily)": { "2026-12-12": { "4. close": "275.30" } },
        });
      }
      if (fn === "OVERVIEW") {
        return jsonResponse({ Symbol: "IBM", Name: "International Business Machines", Sector: "TECHNOLOGY" });
      }
      if (fn === "CURRENCY_EXCHANGE_RATE") {
        return jsonResponse({
          "Realtime Currency Exchange Rate": { "1. From_Currency Code": "USD", "5. Exchange Rate": "0.92" },
        });
      }
      if (fn === "NEWS_SENTIMENT") {
        return jsonResponse({ items: "1", feed: [{ title: "IBM beats estimates" }] });
      }
      if (fn === "MARKET_STATUS") {
        return jsonResponse({ endpoint: "Global Market Open & Close Status", markets: [{ market_type: "Equity" }] });
      }
      return jsonResponse({ "Error Message": "Unexpected function" }, 200);
    };

    const client = alphaVantageClient(HEADERS, mockReq);

    expect(await client.probe()).toMatchObject({ ok: true });
    expect(await client.invoke("alpha_vantage_get_quote", { symbol: "ibm" })).toEqual({
      quote: { "01. symbol": "IBM", "05. price": "275.3000" },
    });
    expect(await client.invoke("alpha_vantage_search_symbols", { keywords: "microsoft" })).toMatchObject({ count: 1 });
    expect(
      await client.invoke("alpha_vantage_get_daily_series", { symbol: "ibm", outputsize: "compact" }),
    ).toMatchObject({ metaData: { "2. Symbol": "IBM" } });
    expect(await client.invoke("alpha_vantage_get_company_overview", { symbol: "ibm" })).toMatchObject({
      Symbol: "IBM",
    });
    expect(
      await client.invoke("alpha_vantage_get_fx_rate", { fromCurrency: "usd", toCurrency: "eur" }),
    ).toMatchObject({ exchangeRate: { "1. From_Currency Code": "USD" } });
    expect(
      await client.invoke("alpha_vantage_get_news_sentiment", { tickers: "IBM", sort: "LATEST", limit: 5 }),
    ).toMatchObject({ items: "1" });
    expect(await client.invoke("alpha_vantage_get_market_status", {})).toMatchObject({ count: 1 });

    expect(captured).toHaveLength(8);
    for (const req of captured) {
      expect(req.method).toBe("GET");
      expect(req.auth).toBeNull();
      const u = new URL(req.url);
      expect(u.origin).toBe(ALPHA_VANTAGE_API_URL);
      expect(u.pathname).toBe("/query");
      expect(u.searchParams.get("apikey")).toBe("av_test_key_999");
    }
    expect(new URL(captured[1]!.url).searchParams.get("symbol")).toBe("IBM");
    expect(new URL(captured[2]!.url).searchParams.get("keywords")).toBe("microsoft");
    expect(new URL(captured[3]!.url).searchParams.get("outputsize")).toBe("compact");
    expect(new URL(captured[5]!.url).searchParams.get("from_currency")).toBe("USD");
    expect(new URL(captured[5]!.url).searchParams.get("to_currency")).toBe("EUR");
    expect(new URL(captured[6]!.url).searchParams.get("limit")).toBe("5");
  });

  it("rejects missing credentials and invalid arguments with zero upstream calls", async () => {
    let calls = 0;
    const noop: AlphaVantageRequest = async () => {
      calls += 1;
      return jsonResponse({});
    };

    expect(() => alphaVantageClient({}, noop)).toThrow(/Reconnect Alpha Vantage/);
    expect(() => alphaVantageClient({ Authorization: "Bearer   " }, noop)).toThrow(/Reconnect Alpha Vantage/);

    const client = alphaVantageClient(HEADERS, noop);
    await expect(client.invoke("alpha_vantage_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("alpha_vantage_get_quote", { symbol: ".." })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("alpha_vantage_get_quote", { symbol: "IBM&apikey=leak" })).rejects.toMatchObject({
      status: 422,
    });
    await expect(client.invoke("alpha_vantage_get_news_sentiment", { limit: 100 })).rejects.toMatchObject({
      status: 422,
    });
    expect(calls).toBe(0);
  });

  it("handles HTTP errors, Alpha Vantage 200 error/rate-limit envelopes, 4 MiB limit, and deadline exceeded", async () => {
    const rateLimited200 = alphaVantageClient(HEADERS, async () =>
      jsonResponse({ Information: "Thank you for using Alpha Vantage! Our standard API rate limit is 25 requests per day." }),
    );
    await expect(rateLimited200.probe()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ToolGatewayHttpError &&
        err.status === 429 &&
        err.reasonCode === "rate_limited" &&
        err.details.code === "alpha_vantage_rate_limited",
    );

    const rateLimited429 = alphaVantageClient(HEADERS, async () => jsonResponse({ error: "too many" }, 429));
    await expect(rateLimited429.probe()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ToolGatewayHttpError &&
        err.status === 429 &&
        err.reasonCode === "rate_limited" &&
        err.details.code === "alpha_vantage_rate_limited",
    );

    let burstAttempts = 0;
    const burstRecover = alphaVantageClient(
      HEADERS,
      async () => {
        burstAttempts += 1;
        if (burstAttempts === 1) {
          return jsonResponse({
            Information:
              "Thank you for using Alpha Vantage! Please consider spreading out your free API requests more sparingly (1 request per second).",
          });
        }
        return jsonResponse({ "Global Quote": { "01. symbol": "IBM", "05. price": "275.3000" } });
      },
      undefined,
      undefined,
      10,
    );
    expect(await burstRecover.probe()).toMatchObject({ ok: true });
    expect(burstAttempts).toBe(2);

    const badCall200 = alphaVantageClient(HEADERS, async () =>
      jsonResponse({ "Error Message": "Invalid API call. Please retry or visit the documentation." }),
    );
    await expect(badCall200.invoke("alpha_vantage_get_quote", { symbol: "BAD" })).rejects.toMatchObject({
      status: 400,
      details: { code: "alpha_vantage_bad_request" },
    });

    const leaky = alphaVantageClient(HEADERS, async () =>
      jsonResponse({
        Symbol: "IBM",
        Description: "Debug echo av_test_key_999 inside response",
      }),
    );
    const sanitizedOverview = await leaky.invoke("alpha_vantage_get_company_overview", { symbol: "IBM" });
    expect(JSON.stringify(sanitizedOverview)).not.toContain("av_test_key_999");

    const unauth = alphaVantageClient(HEADERS, async () => jsonResponse({ error: "unauthorized" }, 401));
    await expect(unauth.probe()).rejects.toMatchObject({ status: 401 });

    const oversized = alphaVantageClient(
      HEADERS,
      async () =>
        new Response("x".repeat(4 * 1024 * 1024 + 64), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await expect(oversized.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "alpha_vantage_output_limit" },
    });

    const expired = alphaVantageClient(
      HEADERS,
      async () => jsonResponse({ "Global Quote": { "01. symbol": "IBM" } }),
      AbortSignal.timeout(30_000),
      Date.now() - 1,
    );
    await expect(expired.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "alpha_vantage_deadline_exceeded" },
    });
  });
});
