import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  POLYGON_IO_API_URL,
  POLYGON_IO_METHOD,
  POLYGON_IO_TOOLS,
  isCurrentPolygonIoCatalogEntry,
  isPolygonIoConnection,
  polygonIoClient,
  polygonIoRisk,
} from "./index.js";

const SECRET_KEY = "poly_secret_api_key_do_not_leak_987654321";
const AUTH_HEADERS = { Authorization: `Bearer ${SECRET_KEY}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Polygon.io reviewed REST connector", () => {
  it("registers in restConnectorFor, validates schemas, and maintains catalog parity", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "polygon-io",
        connectionMethodKey: POLYGON_IO_METHOD,
        url: POLYGON_IO_API_URL,
      },
    };
    const trailingSlashConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "polygon-io",
        connectionMethodKey: POLYGON_IO_METHOD,
        url: `${POLYGON_IO_API_URL}/`,
      },
    };
    expect(isPolygonIoConnection(conn)).toBe(true);
    expect(isPolygonIoConnection(trailingSlashConn)).toBe(true);
    expect(isPolygonIoConnection({ transport: "mcp_remote", config: conn.config })).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("polygon-io");
    expect(restConnectorFor(trailingSlashConn)?.sourceTemplateKey).toBe("polygon-io");

    expect(POLYGON_IO_TOOLS).toHaveLength(7);
    for (const tool of POLYGON_IO_TOOLS) {
      expect(tool.inputSchema?.type).toBe("object");
      const risk = polygonIoRisk(tool.name);
      expect(risk).toBe("read");
      expect(
        isCurrentPolygonIoCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(polygonIoRisk("polygon_io_unknown")).toBe("destructive");
  });

  it("probes /v1/marketstatus/now with Bearer auth and redacts secrets from probe and tool outputs", async () => {
    const seen: Array<{ url: string; method: string; auth: string | null }> = [];
    const client = polygonIoClient(AUTH_HEADERS, async (url, init) => {
      seen.push({
        url,
        method: init.method ?? "GET",
        auth: new Headers(init.headers).get("authorization"),
      });
      if (url === "https://api.polygon.io/v1/marketstatus/now") {
        return jsonResponse({
          market: "closed",
          exchanges: { nasdaq: "closed", leak: SECRET_KEY },
          currencies: { crypto: "open" },
        });
      }
      if (url === "https://api.polygon.io/v3/reference/tickers/AAPL") {
        return jsonResponse({
          results: {
            ticker: "AAPL",
            name: "Apple Inc.",
            description: `Token ${SECRET_KEY}`,
            primary_exchange: "XNAS",
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const probeResult = await client.probe();
    expect(seen[0]).toEqual({
      url: "https://api.polygon.io/v1/marketstatus/now",
      method: "GET",
      auth: `Bearer ${SECRET_KEY}`,
    });
    expect(JSON.stringify(probeResult)).not.toContain(SECRET_KEY);

    const details = await client.invoke("polygon_io_get_ticker_details", { ticker: "aapl" }) as {
      ticker: Record<string, unknown>;
    };
    expect(details.ticker.ticker).toBe("AAPL");
    expect(JSON.stringify(details)).not.toContain(SECRET_KEY);
  });

  it("handles all 7 read endpoints with exact URLs and guards non-array responses", async () => {
    const seen: Array<{ url: string; method: string }> = [];
    const client = polygonIoClient(AUTH_HEADERS, async (url, init) => {
      seen.push({ url, method: init.method ?? "GET" });
      if (url === "https://api.polygon.io/v1/marketstatus/now") {
        return jsonResponse({ market: "closed", afterHours: false, earlyHours: false, exchanges: { nyse: "closed" }, currencies: { crypto: "open" } });
      }
      if (url === "https://api.polygon.io/v1/marketstatus/upcoming") {
        return jsonResponse([{ date: "2026-12-24", exchange: "NYSE", name: "Christmas", status: "early-close" }]);
      }
      if (url === "https://api.polygon.io/v2/aggs/ticker/AAPL/prev?adjusted=true") {
        return jsonResponse({ ticker: "AAPL", adjusted: true, resultsCount: 1, results: [{ T: "AAPL", o: 341.42, h: 342.35, l: 338.15, c: 338.65, v: 41328814, t: 1796954400000 }] });
      }
      if (url === "https://api.polygon.io/v2/aggs/ticker/AAPL/range/1/day/2026-12-01/2026-12-12?sort=asc&limit=2") {
        return jsonResponse({ ticker: "AAPL", adjusted: true, resultsCount: 1, results: [{ o: 350, h: 352, l: 348, c: 351, v: 1000, t: 1796101200000 }] });
      }
      if (url === "https://api.polygon.io/v3/reference/tickers?search=Apple&market=stocks&active=true&limit=2") {
        return jsonResponse({ results: [{ ticker: "AAPL", name: "Apple Inc.", market: "stocks", active: true }] });
      }
      if (url === "https://api.polygon.io/v3/reference/tickers/MSFT?date=2026-12-10") {
        return jsonResponse({ results: { ticker: "MSFT", name: "Microsoft Corp", primary_exchange: "XNAS" } });
      }
      if (url === "https://api.polygon.io/v2/reference/news?ticker=AAPL&limit=1&order=desc") {
        return jsonResponse({
          results: [{ id: "n1", title: "Apple Update", publisher: { name: "Reuters" }, tickers: ["AAPL"], article_url: "https://example.com/n1" }],
        });
      }
      if (url === "https://api.polygon.io/v3/reference/tickers?search=bad") {
        return jsonResponse({ results: "not-an-array" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const status = await client.invoke("polygon_io_get_market_status", {}) as { market: string };
    expect(status.market).toBe("closed");

    const holidays = await client.invoke("polygon_io_list_upcoming_holidays", {}) as { count: number; holidays: Array<Record<string, unknown>> };
    expect(holidays.count).toBe(1);
    expect(holidays.holidays[0]?.name).toBe("Christmas");

    const prev = await client.invoke("polygon_io_get_previous_close", { ticker: "aapl", adjusted: true }) as { results: Array<Record<string, unknown>> };
    expect(prev.results[0]?.close).toBe(338.65);

    const aggs = await client.invoke("polygon_io_get_aggregates", {
      ticker: "aapl",
      multiplier: 1,
      timespan: "day",
      from: "2026-12-01",
      to: "2026-12-12",
      sort: "asc",
      limit: 2,
    }) as { resultsCount: number };
    expect(aggs.resultsCount).toBe(1);

    const tickers = await client.invoke("polygon_io_list_tickers", { search: "Apple", market: "stocks", active: true, limit: 2 }) as { count: number };
    expect(tickers.count).toBe(1);

    const details = await client.invoke("polygon_io_get_ticker_details", { ticker: "msft", date: "2026-12-10" }) as { ticker: Record<string, unknown> };
    expect(details.ticker.ticker).toBe("MSFT");

    const news = await client.invoke("polygon_io_list_news", { ticker: "aapl", limit: 1, order: "desc" }) as { count: number; articles: Array<Record<string, unknown>> };
    expect(news.count).toBe(1);
    expect(news.articles[0]?.publisherName).toBe("Reuters");

    await expect(client.invoke("polygon_io_list_tickers", { search: "bad" })).rejects.toMatchObject({
      status: 502,
      details: { code: "polygon_io_invalid_response" },
    });

    expect(seen.map(s => `${s.method} ${s.url}`)).toEqual([
      "GET https://api.polygon.io/v1/marketstatus/now",
      "GET https://api.polygon.io/v1/marketstatus/upcoming",
      "GET https://api.polygon.io/v2/aggs/ticker/AAPL/prev?adjusted=true",
      "GET https://api.polygon.io/v2/aggs/ticker/AAPL/range/1/day/2026-12-01/2026-12-12?sort=asc&limit=2",
      "GET https://api.polygon.io/v3/reference/tickers?search=Apple&market=stocks&active=true&limit=2",
      "GET https://api.polygon.io/v3/reference/tickers/MSFT?date=2026-12-10",
      "GET https://api.polygon.io/v2/reference/news?ticker=AAPL&limit=1&order=desc",
      "GET https://api.polygon.io/v3/reference/tickers?search=bad",
    ]);
  });

  it("enforces 4 MiB output cap, mid-flight abort cancellation, and per-tool invalid/unknown argument rejection", async () => {
    const oversized = "x".repeat(4 * 1024 * 1024 + 128);
    const bigClient = polygonIoClient(AUTH_HEADERS, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(bigClient.invoke("polygon_io_get_market_status", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "polygon_io_output_limit" },
    });

    const abortController = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    const abortClient = polygonIoClient(
      AUTH_HEADERS,
      async (_url, init) => {
        dispatched = true;
        markDispatched();
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
      abortController.signal,
    );
    const pending = abortClient.invoke("polygon_io_get_market_status", {});
    await dispatchedPromise;
    abortController.abort();
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "polygon_io_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);

    let upstreamCalls = 0;
    const strictClient = polygonIoClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse({});
    });
    const badCases: Array<[string, Record<string, unknown>]> = [
      ["polygon_io_get_market_status", { extra: 1 }],
      ["polygon_io_list_upcoming_holidays", { extra: 1 }],
      ["polygon_io_get_previous_close", { ticker: "../bad" }],
      ["polygon_io_get_previous_close", { ticker: "AAPL", extra: 1 }],
      ["polygon_io_get_aggregates", { ticker: "AAPL", multiplier: 0, timespan: "day", from: "2026-12-01", to: "2026-12-10" }],
      ["polygon_io_get_aggregates", { ticker: "AAPL", multiplier: 1, timespan: "day", from: "bad-date", to: "2026-12-10" }],
      ["polygon_io_get_aggregates", { ticker: "AAPL", multiplier: 1, timespan: "day", from: "2026-02-30", to: "2026-03-01" }],
      ["polygon_io_get_aggregates", { ticker: "AAPL", multiplier: 1, timespan: "day", from: "2026-13-45", to: "2026-12-10" }],
      ["polygon_io_get_aggregates", { ticker: "AAPL", multiplier: 1, timespan: "day", from: "2026-12-15", to: "2026-12-01" }],
      ["polygon_io_get_aggregates", { ticker: "AAPL", multiplier: 1, timespan: "day", from: "2026-12-01", to: "2026-12-10", extra: 1 }],
      ["polygon_io_list_tickers", { market: "bonds" }],
      ["polygon_io_list_tickers", { extra: 1 }],
      ["polygon_io_get_ticker_details", { ticker: "AAPL", date: "12/10/2026" }],
      ["polygon_io_get_ticker_details", { ticker: "AAPL", date: "2026-02-30" }],
      ["polygon_io_get_ticker_details", { ticker: "AAPL", extra: 1 }],
      ["polygon_io_list_news", { limit: 500 }],
      ["polygon_io_list_news", { extra: 1 }],
    ];
    for (const [toolName, args] of badCases) {
      await expect(strictClient.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "polygon_io_invalid_arguments" },
      });
    }
    expect(upstreamCalls).toBe(0);

    for (const badBody of [{}, null]) {
      const malformedClient = polygonIoClient(AUTH_HEADERS, async () => jsonResponse(badBody));
      await expect(malformedClient.probe()).rejects.toMatchObject({
        status: 502,
        details: { code: "polygon_io_invalid_response" },
      });
      await expect(malformedClient.invoke("polygon_io_get_market_status", {})).rejects.toMatchObject({
        status: 502,
        details: { code: "polygon_io_invalid_response" },
      });
    }
  });

  it("maps HTTP 401/403, 404, 429, and 5xx provider failures without leaking the API key", async () => {
    for (const [httpStatus, expectedStatus, pattern] of [
      [401, 401, /rejected this API key/i],
      [403, 403, /rejected this API key/i],
      [404, 404, /could not find/i],
      [429, 429, /rate-limited/i],
      [500, 502, /HTTP 500/i],
    ] as const) {
      const errClient = polygonIoClient(AUTH_HEADERS, async () =>
        new Response(JSON.stringify({ status: "ERROR", error: `Leaked ${SECRET_KEY}` }), {
          status: httpStatus,
          headers: { "content-type": "application/json" },
        }),
      );
      let caught: unknown;
      try {
        await errClient.invoke("polygon_io_get_market_status", {});
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ status: expectedStatus, details: { code: "polygon_io_request_failed" } });
      expect((caught as Error).message).toMatch(pattern);
      expect((caught as Error).message).not.toContain(SECRET_KEY);
    }
  });
});
