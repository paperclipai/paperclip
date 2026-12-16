import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  MEDIASTACK_API_BASE_URL,
  MEDIASTACK_MAX_RESPONSE_BYTES,
  MEDIASTACK_METHOD,
  MEDIASTACK_TOOLS,
  isCurrentMediastackCatalogEntry,
  isMediastackConnection,
  mediastackClient,
  mediastackRisk,
} from "./index.js";

const SECRET_KEY = "mediastack_secret_key_9876543210";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("mediastack reviewed REST connector", () => {
  it("matches connection shapes, registry lookup, risk levels, and catalog hashes", () => {
    expect(
      isMediastackConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "mediastack",
          connectionMethodKey: MEDIASTACK_METHOD,
          url: MEDIASTACK_API_BASE_URL,
        },
      }),
    ).toBe(true);
    expect(
      isMediastackConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "mediastack",
          methodKey: MEDIASTACK_METHOD,
          serverUrl: `${MEDIASTACK_API_BASE_URL}/`,
        },
      }),
    ).toBe(true);
    expect(
      isMediastackConnection({
        transport: "mcp",
        config: {
          sourceTemplateKey: "mediastack",
          connectionMethodKey: MEDIASTACK_METHOD,
          url: MEDIASTACK_API_BASE_URL,
        },
      }),
    ).toBe(false);
    expect(
      isMediastackConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "mediastack",
          connectionMethodKey: MEDIASTACK_METHOD,
          url: "https://evil.example.com/v1",
        },
      }),
    ).toBe(false);

    const registered = restConnectorFor({
      transport: "rest_api",
      config: {
        sourceTemplateKey: "mediastack",
        connectionMethodKey: MEDIASTACK_METHOD,
        url: MEDIASTACK_API_BASE_URL,
      },
    });
    expect(registered?.sourceTemplateKey).toBe("mediastack");
    expect(registered?.tools.map((t) => t.name)).toEqual([
      "mediastack_search_news",
      "mediastack_list_sources",
    ]);

    expect(mediastackRisk("mediastack_search_news")).toBe("read");
    expect(mediastackRisk("mediastack_list_sources")).toBe("read");

    for (const tool of MEDIASTACK_TOOLS) {
      const risk = mediastackRisk(tool.name);
      const hash = descriptorHash(tool, risk);
      const schemaHash = stableHash(tool.inputSchema);
      expect(
        isCurrentMediastackCatalogEntry({
          toolName: tool.name,
          versionHash: hash,
          schemaHash,
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentMediastackCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash,
          riskLevel: risk,
        }),
      ).toBe(false);
    }
  });

  it("sends access_key query param without Authorization header, executes probe and both read tools, and redacts secrets", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const client = mediastackClient(
      { Authorization: `Bearer ${SECRET_KEY}` },
      async (url, init) => {
        const headers = new Headers(init.headers);
        seen.push({ url, auth: headers.get("authorization") });
        const parsed = new URL(url);
        expect(parsed.searchParams.get("access_key")).toBe(SECRET_KEY);

        if (parsed.pathname === "/v1/news" && parsed.searchParams.get("limit") === "1") {
          return jsonResponse({
            pagination: { limit: 1, offset: 0, count: 1, total: 10000 },
            data: [
              {
                title: "Headline",
                url: "https://example.com/news/1",
                source: "BBC",
                category: "general",
                language: "en",
                country: "gb",
                published_at: "2026-12-13T15:00:00+00:00",
              },
            ],
          });
        }
        if (parsed.pathname === "/v1/news") {
          expect(parsed.searchParams.get("keywords")).toBe("ai agents");
          expect(parsed.searchParams.get("sources")).toBe("bbc,-cnn");
          expect(parsed.searchParams.get("categories")).toBe("technology,business");
          expect(parsed.searchParams.get("countries")).toBe("us,gb");
          expect(parsed.searchParams.get("languages")).toBe("en");
          expect(parsed.searchParams.get("date")).toBe("2026-12-01,2026-12-13");
          expect(parsed.searchParams.get("sort")).toBe("published_desc");
          expect(parsed.searchParams.get("limit")).toBe("2");
          expect(parsed.searchParams.get("offset")).toBe("2");
          return jsonResponse({
            pagination: { limit: 2, offset: 2, count: 2, total: 10 },
            data: [
              {
                author: "Reporter",
                title: `Article echoing ${SECRET_KEY}`,
                description: "Summary",
                url: "https://example.com/a1",
                source: "BBC",
                image: null,
                category: "technology",
                language: "en",
                country: "gb",
                published_at: "2026-12-13T15:30:00+00:00",
              },
              {
                author: null,
                title: "Second Article",
                description: "More news",
                url: "https://example.com/a2",
                source: "BBC",
                image: "https://example.com/img.jpg",
                category: "business",
                language: "en",
                country: "us",
                published_at: "2026-12-13T15:00:00+00:00",
              },
            ],
          });
        }
        if (parsed.pathname === "/v1/sources") {
          expect(parsed.searchParams.get("search")).toBe("bbc");
          expect(parsed.searchParams.get("languages")).toBe("en");
          expect(parsed.searchParams.get("limit")).toBe("2");
          expect(parsed.searchParams.get("offset")).toBe("0");
          return jsonResponse({
            pagination: { limit: 2, offset: 0, count: 2, total: 17 },
            data: [
              {
                code: "bbc",
                name: "BBC News - Health",
                category: "health",
                country: "gb",
                language: "en",
                url: "https://bbc.com/news/health/",
              },
              {
                code: "bbc",
                name: "BBC News - Tech",
                category: "technology",
                country: "gb",
                language: "en",
                url: "https://bbc.com/news/technology/",
              },
            ],
          });
        }
        return jsonResponse({}, 404);
      },
    );

    expect(await client.probe()).toEqual({
      ok: true,
      workspaceLabel: "Mediastack",
      details: { totalAvailableArticles: 10000 },
    });

    const news = (await client.invoke("mediastack_search_news", {
      keywords: "ai agents",
      sources: ["bbc", "-cnn"],
      categories: ["technology", "business"],
      countries: ["US", "GB"],
      languages: ["EN"],
      date: "2026-12-01,2026-12-13",
      sort: "published_desc",
      limit: 2,
      offset: 2,
    })) as { pagination: Record<string, unknown>; articles: Array<Record<string, unknown>> };
    expect(news.pagination).toEqual({
      limit: 2,
      offset: 2,
      count: 2,
      total: 10,
      hasMore: true,
      nextOffset: 4,
    });
    expect(news.articles).toHaveLength(2);
    expect(String(news.articles[0]?.title)).not.toContain(SECRET_KEY);

    const sources = (await client.invoke("mediastack_list_sources", {
      search: "bbc",
      languages: ["en"],
      limit: 2,
      offset: 0,
    })) as { pagination: Record<string, unknown>; sources: Array<Record<string, unknown>> };
    expect(sources.pagination).toEqual({
      limit: 2,
      offset: 0,
      count: 2,
      total: 17,
      hasMore: true,
      nextOffset: 2,
    });
    expect(sources.sources[0]?.code).toBe("bbc");
    expect(seen.every((s) => s.auth === null)).toBe(true);
  });

  it("rejects invalid inputs and unknown keys before dispatching any HTTP requests", async () => {
    let calls = 0;
    const client = mediastackClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () => {
      calls += 1;
      return jsonResponse({});
    });

    const invalidCases: Array<[string, unknown]> = [
      ["mediastack_search_news", { limit: 0 }],
      ["mediastack_search_news", { limit: 101 }],
      ["mediastack_search_news", { offset: -1 }],
      ["mediastack_search_news", { countries: ["USA"] }],
      ["mediastack_search_news", { languages: ["english"] }],
      ["mediastack_search_news", { categories: ["invalid"] }],
      ["mediastack_search_news", { date: "2026-02-30" }],
      ["mediastack_search_news", { date: "2026-12-13,2026-12-01" }],
      ["mediastack_search_news", { unknownField: true }],
      ["mediastack_list_sources", { limit: 0 }],
      ["mediastack_list_sources", { offset: -5 }],
      ["mediastack_list_sources", { extra: 1 }],
    ];

    for (const [tool, args] of invalidCases) {
      await expect(client.invoke(tool, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "mediastack_invalid_arguments" },
      });
    }
    await expect(client.invoke("mediastack_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "mediastack_unknown_tool" },
    });
    expect(calls).toBe(0);
    expect(() => mediastackClient({}, async () => jsonResponse({}))).toThrow(HttpError);
  });

  it("maps JSON and HTTP errors, redacts secrets on errors, rejects malformed payloads, enforces 4 MiB cap, and propagates active abort", async () => {
    const emptyClient = mediastackClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
      jsonResponse({}),
    );
    await expect(emptyClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "mediastack_invalid_response" },
    });
    await expect(emptyClient.invoke("mediastack_search_news", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "mediastack_invalid_response" },
    });
    await expect(emptyClient.invoke("mediastack_list_sources", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "mediastack_invalid_response" },
    });

    const badItemClient = mediastackClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
      jsonResponse({ pagination: { limit: 1, offset: 0, count: 1, total: 1 }, data: [{}] }),
    );
    await expect(badItemClient.invoke("mediastack_search_news", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "mediastack_invalid_response" },
    });
    await expect(badItemClient.invoke("mediastack_list_sources", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "mediastack_invalid_response" },
    });

    const jsonErrorCases: Array<[string, number, string]> = [
      ["invalid_access_key", 401, "mediastack_auth_failed"],
      ["function_access_restricted", 403, "mediastack_permission_denied"],
      ["rate_limit_reached", 429, "mediastack_rate_limited"],
      ["validation_error", 422, "mediastack_invalid_arguments"],
    ];
    for (const [apiCode, expectedStatus, expectedCode] of jsonErrorCases) {
      const errClient = mediastackClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
        jsonResponse({ error: { code: apiCode, message: `failed ${SECRET_KEY}` } }),
      );
      try {
        await errClient.invoke("mediastack_search_news", {});
        expect.unreachable("expected HttpError");
      } catch (err) {
        expect(err).toMatchObject({ status: expectedStatus, details: { code: expectedCode } });
        expect((err as HttpError).message).not.toContain(SECRET_KEY);
      }
    }

    const httpStatusCases: Array<[number, number, string]> = [
      [401, 401, "mediastack_auth_failed"],
      [403, 403, "mediastack_permission_denied"],
      [404, 404, "mediastack_not_found"],
      [429, 429, "mediastack_rate_limited"],
      [500, 502, "mediastack_upstream_failed"],
    ];
    for (const [upstreamStatus, expectedStatus, expectedCode] of httpStatusCases) {
      const errClient = mediastackClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
        jsonResponse({ error: `echo ${SECRET_KEY}` }, upstreamStatus),
      );
      await expect(errClient.invoke("mediastack_list_sources", {})).rejects.toMatchObject({
        status: expectedStatus,
        details: { code: expectedCode },
      });
    }

    const oversized = "x".repeat(MEDIASTACK_MAX_RESPONSE_BYTES + 1024);
    const largeClient = mediastackClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(largeClient.invoke("mediastack_search_news", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "mediastack_response_too_large" },
    });

    const abortController = new AbortController();
    const abortClient = mediastackClient(
      { Authorization: `Bearer ${SECRET_KEY}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
          abortController.abort();
        }),
      abortController.signal,
    );
    await expect(abortClient.invoke("mediastack_search_news", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "mediastack_deadline_exceeded" },
    });

    let probeAttempts = 0;
    const retryProbeClient = mediastackClient(
      { Authorization: `Bearer ${SECRET_KEY}` },
      async () => {
        probeAttempts += 1;
        if (probeAttempts === 1) {
          return jsonResponse({ error: { code: "rate_limit_reached", message: "Slow down" } }, 429);
        }
        return jsonResponse({
          pagination: { limit: 1, offset: 0, count: 1, total: 42 },
          data: [{ title: "OK", url: "https://example.com/ok" }],
        });
      },
      undefined,
      undefined,
      1,
    );
    expect(await retryProbeClient.probe()).toEqual({
      ok: true,
      workspaceLabel: "Mediastack",
      details: { totalAvailableArticles: 42 },
    });
    expect(probeAttempts).toBe(2);

    const zeroCountClient = mediastackClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
      jsonResponse({
        pagination: { limit: 25, offset: 50, count: 0, total: 100 },
        data: [],
      }),
    );
    const zeroPage = (await zeroCountClient.invoke("mediastack_search_news", { offset: 50 })) as {
      pagination: Record<string, unknown>;
      articles: unknown[];
    };
    expect(zeroPage.pagination).toEqual({
      limit: 25,
      offset: 50,
      count: 0,
      total: 100,
      hasMore: false,
      nextOffset: null,
    });
    expect(zeroPage.articles).toEqual([]);

    for (const badPagination of [
      { limit: -1, offset: 0, count: 0, total: 10 },
      { limit: 10, offset: 1.5, count: 0, total: 10 },
      { limit: 10, offset: 0, count: 2, total: 10 },
      { limit: 10, offset: 0, count: 0, total: -5 },
    ]) {
      const badPageClient = mediastackClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
        jsonResponse({ pagination: badPagination, data: [] }),
      );
      await expect(badPageClient.invoke("mediastack_search_news", {})).rejects.toMatchObject({
        status: 502,
        details: { code: "mediastack_invalid_response" },
      });
    }
  });
});
