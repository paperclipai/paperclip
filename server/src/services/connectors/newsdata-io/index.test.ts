import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  NEWSDATA_API_URL,
  NEWSDATA_METHOD,
  NEWSDATA_TOOLS,
  isCurrentNewsdataCatalogEntry,
  isNewsdataConnection,
  newsdataClient,
  newsdataRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const TEST_KEY = "pub_newsdata_secret_9876543210";

describe("NewsData.io REST connector", () => {
  it("matches only host-pinned NewsData.io connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "newsdata-io",
        connectionMethodKey: NEWSDATA_METHOD,
        url: NEWSDATA_API_URL,
      },
    };
    expect(isNewsdataConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("newsdata-io");
    expect(isNewsdataConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "newsdata-io", connectionMethodKey: NEWSDATA_METHOD, url: "https://evil.example.com" },
    })).toBe(false);
    expect(isNewsdataConnection({
      transport: "mcp_remote",
      config: { sourceTemplateKey: "newsdata-io", connectionMethodKey: NEWSDATA_METHOD, url: NEWSDATA_API_URL },
    })).toBe(false);

    expect(NEWSDATA_TOOLS.map((tool) => tool.name)).toEqual([
      "newsdata_search_latest",
      "newsdata_search_crypto",
      "newsdata_search_market",
      "newsdata_list_sources",
    ]);

    for (const tool of NEWSDATA_TOOLS) {
      const risk = newsdataRisk(tool.name);
      expect(isCurrentNewsdataCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      })).toBe(true);
    }
    expect(newsdataRisk("newsdata_unknown")).toBe("destructive");
  });

  it("sends X-ACCESS-KEY, strips Authorization, applies default sizes, and executes probe plus all 4 tools", async () => {
    const calls: Array<{ url: string; accessKey: string | null; auth: string | null }> = [];
    const client = newsdataClient({ "X-ACCESS-KEY": TEST_KEY }, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        accessKey: headers.get("x-access-key"),
        auth: headers.get("authorization"),
      });

      if (url.startsWith(`${NEWSDATA_API_URL}/api/1/sources`)) {
        return jsonResponse({
          status: "success",
          totalResults: 1,
          results: [{
            id: "techcrunch",
            name: "TechCrunch",
            url: "https://techcrunch.com",
            description: "Startup and tech news",
            priority: 100,
            category: ["technology"],
            language: ["english"],
            country: ["united states of america"],
            total_article: 5000,
            last_fetch: "2026-12-13 10:00:00",
          }],
        });
      }
      if (url.startsWith(`${NEWSDATA_API_URL}/api/1/latest`)
        || url.startsWith(`${NEWSDATA_API_URL}/api/1/crypto`)
        || url.startsWith(`${NEWSDATA_API_URL}/api/1/market`)) {
        return jsonResponse({
          status: "success",
          totalResults: 42,
          nextPage: "page_2_token",
          results: [{
            article_id: "art_1",
            title: "Headline",
            link: "https://example.com/news/1",
            description: "Summary",
            pubDate: "2026-12-13 10:00:00",
            source_id: "techcrunch",
            source_name: "TechCrunch",
            language: "english",
            country: ["united states of america"],
            category: ["technology"],
            keywords: ["ai", "news"],
          }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    expect(await client.probe()).toEqual({ ok: true, sourceCount: 1 });

    expect(await client.invoke("newsdata_search_latest", {
      query: "ai",
      queryInTitle: "openai",
      country: "us",
      category: "technology",
      language: "en",
      domain: "techcrunch.com",
      size: 5,
      page: "p1",
    })).toEqual({
      totalResults: 42,
      nextPage: "page_2_token",
      results: [{
        articleId: "art_1",
        title: "Headline",
        link: "https://example.com/news/1",
        description: "Summary",
        pubDate: "2026-12-13 10:00:00",
        sourceId: "techcrunch",
        sourceName: "TechCrunch",
        language: "english",
        country: ["united states of america"],
        category: ["technology"],
        keywords: ["ai", "news"],
      }],
    });

    await client.invoke("newsdata_search_latest", { query: "default-size" });
    await client.invoke("newsdata_search_crypto", { query: "bitcoin", coin: "btc", language: "en", page: "c1" });
    await client.invoke("newsdata_search_market", {
      query: "earnings",
      symbol: "AAPL",
      organization: "Apple",
      country: "us",
      language: "en",
      size: 3,
      page: "m1",
    });
    expect(await client.invoke("newsdata_list_sources", {
      country: "us",
      category: "technology",
      language: "en",
      priorityDomain: "top",
    })).toEqual({
      totalResults: 1,
      results: [{
        id: "techcrunch",
        name: "TechCrunch",
        url: "https://techcrunch.com",
        description: "Startup and tech news",
        priority: 100,
        category: ["technology"],
        language: ["english"],
        country: ["united states of america"],
        totalArticles: 5000,
        lastFetch: "2026-12-13 10:00:00",
      }],
    });

    expect(calls.every((call) => call.accessKey === TEST_KEY && call.auth === null)).toBe(true);
    expect(calls.map((call) => call.url)).toEqual([
      `${NEWSDATA_API_URL}/api/1/sources?language=en`,
      `${NEWSDATA_API_URL}/api/1/latest?size=5&q=ai&qInTitle=openai&country=us&category=technology&language=en&domain=techcrunch.com&page=p1`,
      `${NEWSDATA_API_URL}/api/1/latest?size=10&q=default-size`,
      `${NEWSDATA_API_URL}/api/1/crypto?size=10&q=bitcoin&coin=btc&language=en&page=c1`,
      `${NEWSDATA_API_URL}/api/1/market?size=3&q=earnings&symbol=AAPL&organization=Apple&country=us&language=en&page=m1`,
      `${NEWSDATA_API_URL}/api/1/sources?country=us&category=technology&language=en&prioritydomain=top`,
    ]);
  });

  it("rejects invalid and unknown-key inputs across all 4 tools without sending upstream requests", async () => {
    let calls = 0;
    const client = newsdataClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => {
      calls += 1;
      return jsonResponse({ status: "success", results: [] });
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["newsdata_search_latest", { size: 11 }],
      ["newsdata_search_latest", { country: "us;drop" }],
      ["newsdata_search_latest", { extra: true }],
      ["newsdata_search_crypto", { size: 0 }],
      ["newsdata_search_crypto", { coin: "btc bad" }],
      ["newsdata_search_crypto", { extra: true }],
      ["newsdata_search_market", { symbol: "AAPL/BAD" }],
      ["newsdata_search_market", { extra: true }],
      ["newsdata_list_sources", { priorityDomain: "ultra" }],
      ["newsdata_list_sources", { extra: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "newsdata_arguments_invalid" },
      });
    }

    await expect(client.invoke("newsdata_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "newsdata_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("validates malformed lists, redacts keys on HTTP errors, enforces 4 MiB cap, and handles active mid-flight aborts", async () => {
    const badList = newsdataClient({ "X-ACCESS-KEY": TEST_KEY }, async () =>
      jsonResponse({ status: "success", totalResults: 1, results: [null] }),
    );
    await expect(badList.invoke("newsdata_search_latest", { query: "tech" })).rejects.toMatchObject({
      status: 502,
      details: { code: "newsdata_invalid_response" },
    });

    const badStatus = newsdataClient({ "X-ACCESS-KEY": TEST_KEY }, async () =>
      jsonResponse({ status: "error", results: { message: "bad" } }),
    );
    await expect(badStatus.invoke("newsdata_list_sources", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "newsdata_invalid_response" },
    });

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "newsdata_unauthorized"],
      [403, 403, "newsdata_forbidden"],
      [404, 404, "newsdata_not_found"],
      [400, 422, "newsdata_arguments_invalid"],
      [422, 422, "newsdata_arguments_invalid"],
      [429, 429, "newsdata_rate_limited"],
      [500, 502, "newsdata_request_failed"],
    ] as const) {
      const failing = newsdataClient({ "X-ACCESS-KEY": TEST_KEY }, async () =>
        jsonResponse({ message: `Rejected X-ACCESS-KEY: ${TEST_KEY} apikey=${TEST_KEY}` }, status),
      );
      const err = await failing.invoke("newsdata_search_latest", { query: "tech" }).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(TEST_KEY);
      expect(err.message).not.toContain("pub_newsdata");
    }

    const huge = newsdataClient(
      { "X-ACCESS-KEY": TEST_KEY },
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
    await expect(huge.invoke("newsdata_search_latest", { query: "tech" })).rejects.toMatchObject({
      status: 502,
      details: { code: "newsdata_output_limit" },
    });

    const controller = new AbortController();
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    let signalAborted = false;
    const slow = newsdataClient(
      { "X-ACCESS-KEY": TEST_KEY },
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
    const pending = slow.invoke("newsdata_search_latest", { query: "tech" });
    await dispatchedPromise;
    controller.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "newsdata_deadline_exceeded" },
    });
    expect(signalAborted).toBe(true);

    const leakySuccess = newsdataClient({ "X-ACCESS-KEY": TEST_KEY }, async () =>
      jsonResponse({
        status: "success",
        totalResults: 1,
        results: [{
          article_id: "art_leak",
          title: `Breaking news X-ACCESS-KEY: ${TEST_KEY}`,
          link: `https://example.com/news?apikey=${TEST_KEY}`,
          description: `Echoed ${TEST_KEY}`,
          source_name: `Source ${TEST_KEY}`,
        }],
      }),
    );
    const sanitized = JSON.stringify(await leakySuccess.invoke("newsdata_search_latest", { query: "leak" }));
    expect(sanitized).not.toContain(TEST_KEY);
    expect(sanitized).not.toContain("pub_newsdata");
  });
});
