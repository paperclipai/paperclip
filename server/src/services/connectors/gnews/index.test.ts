import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  GNEWS_API_URL,
  GNEWS_TOOLS,
  gnewsClient,
  gnewsRisk,
  isCurrentGnewsCatalogEntry,
  isGnewsConnection,
} from "./index.js";

const SECRET_KEY = "gnews_secret_key_9f8e7d6c5b4a";
const AUTH_HEADERS = { Authorization: `Bearer ${SECRET_KEY}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const SAMPLE_ARTICLES = {
  totalArticles: 42,
  articles: [
    {
      id: "art_1",
      title: "AI Infrastructure Update",
      description: "Weekly news summary.",
      content: "Full article text.",
      url: "https://news.example.com/ai-update",
      image: "https://news.example.com/img.png",
      publishedAt: "2026-12-13T10:00:00Z",
      lang: "en",
      source: { id: "src_1", name: "Example News", url: "https://news.example.com", country: "us" },
    },
  ],
};

describe("GNews reviewed REST connector", () => {
  it("registers in restConnectorFor, validates schemas, and maintains catalog parity", () => {
    expect(GNEWS_TOOLS).toHaveLength(2);
    expect(isGnewsConnection({ transport: "rest_api", config: { sourceTemplateKey: "gnews" } })).toBe(true);
    expect(isGnewsConnection({ transport: "rest_api", config: { url: GNEWS_API_URL } })).toBe(true);
    expect(isGnewsConnection({ transport: "rest_api", config: { serverUrl: `${GNEWS_API_URL}/` } })).toBe(true);
    expect(isGnewsConnection({ transport: "mcp", config: { url: GNEWS_API_URL } })).toBe(false);
    expect(
      restConnectorFor({ transport: "rest_api", config: { url: `${GNEWS_API_URL}/` } })?.sourceTemplateKey,
    ).toBe("gnews");

    for (const tool of GNEWS_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(gnewsRisk(tool.name)).toBe("read");
      expect(
        isCurrentGnewsCatalogEntry({
          toolName: tool.name,
          riskLevel: gnewsRisk(tool.name),
          schemaHash: stableHash(tool.inputSchema),
          versionHash: descriptorHash(tool, gnewsRisk(tool.name)),
        }),
      ).toBe(true);
    }
    expect(gnewsRisk("gnews_unknown")).toBe("write");
    expect(
      isCurrentGnewsCatalogEntry({
        toolName: "gnews_unknown",
        riskLevel: "read",
        schemaHash: null,
        versionHash: "stale",
      }),
    ).toBe(false);
  });

  it("probes via X-Api-Key header without forwarding Authorization and redacts raw + encoded secrets in invoke output", async () => {
    const specialKey = "gn_secret+key/value=123";
    const encodedKey = encodeURIComponent(specialKey);
    const seen: Array<{ url: string; auth: string | null; xApiKey: string | null }> = [];
    const client = gnewsClient({ Authorization: `Bearer ${specialKey}` }, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({ url, auth: h.get("authorization"), xApiKey: h.get("x-api-key") });
      return jsonResponse({
        totalArticles: 1,
        articles: [
          {
            id: "1",
            title: `Headline ${specialKey}`,
            description: `Encoded ${encodedKey}`,
            url: `https://news.example.com/1?token=${encodedKey}`,
            source: { name: `News ${specialKey}`, url: "https://news.example.com" },
          },
        ],
      });
    });

    const probed = await client.probe() as { ok: boolean; totalArticles: number; sampleCount: number };
    expect(probed).toEqual({ ok: true, totalArticles: 1, sampleCount: 1 });

    const searched = await client.invoke("gnews_search_articles", { q: "test" });
    const serialized = JSON.stringify(searched);
    expect(serialized).not.toContain(specialKey);
    expect(serialized).not.toContain(encodedKey);
    expect(serialized).toContain("[REDACTED]");

    expect(seen).toEqual([
      {
        url: "https://gnews.io/api/v4/top-headlines?category=general&lang=en&max=1",
        auth: null,
        xApiKey: specialKey,
      },
      {
        url: "https://gnews.io/api/v4/search?q=test",
        auth: null,
        xApiKey: specialKey,
      },
    ]);

    expect(() => gnewsClient({}, async () => jsonResponse({}))).toThrow(/missing or malformed/i);
  });

  it("handles both read tools with exact URLs and guards malformed responses", async () => {
    const seen: Array<{ method: string; url: string; auth: string | null; xApiKey: string | null }> = [];
    const client = gnewsClient(AUTH_HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({ method: init.method ?? "GET", url, auth: h.get("authorization"), xApiKey: h.get("x-api-key") });
      return jsonResponse(SAMPLE_ARTICLES);
    });

    const search = await client.invoke("gnews_search_articles", {
      q: "paperclip",
      lang: "en",
      country: "us",
      max: 5,
      in: ["title", "description"],
      nullable: ["description", "image"],
      from: "2026-12-01T00:00:00Z",
      to: "2026-12-13T23:59:59Z",
      sortby: "publishedAt",
      page: 2,
    }) as { totalArticles: number; count: number; articles: Array<Record<string, unknown>> };
    expect(search.totalArticles).toBe(42);
    expect(search.count).toBe(1);
    expect((search.articles[0]?.source as Record<string, unknown>).name).toBe("Example News");

    const headlines = await client.invoke("gnews_top_headlines", {
      category: "technology",
      lang: "en",
      country: "us",
      max: 3,
      q: "AI",
      nullable: ["content"],
      from: "2026-12-01T00:00:00Z",
      to: "2026-12-13T23:59:59Z",
      page: 3,
    }) as { count: number };
    expect(headlines.count).toBe(1);

    expect(seen).toEqual([
      {
        method: "GET",
        url: "https://gnews.io/api/v4/search?q=paperclip&lang=en&country=us&max=5&from=2026-12-01T00%3A00%3A00Z&to=2026-12-13T23%3A59%3A59Z&sortby=publishedAt&page=2&in=title%2Cdescription&nullable=description%2Cimage",
        auth: null,
        xApiKey: SECRET_KEY,
      },
      {
        method: "GET",
        url: "https://gnews.io/api/v4/top-headlines?category=technology&lang=en&country=us&max=3&q=AI&from=2026-12-01T00%3A00%3A00Z&to=2026-12-13T23%3A59%3A59Z&page=3&nullable=content",
        auth: null,
        xApiKey: SECRET_KEY,
      },
    ]);

    for (const badBody of [{}, null, { articles: "bad" }, { articles: [null] }, { articles: [{ id: "1" }] }]) {
      const badClient = gnewsClient(AUTH_HEADERS, async () => jsonResponse(badBody));
      await expect(badClient.invoke("gnews_top_headlines", {})).rejects.toMatchObject({
        status: 502,
        details: { code: "gnews_invalid_response" },
      });
    }
  });

  it("enforces 4 MiB output cap, mid-flight abort cancellation, and per-tool invalid/unknown argument rejection", async () => {
    const oversized = "x".repeat(4 * 1024 * 1024 + 128);
    const bigClient = gnewsClient(AUTH_HEADERS, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(bigClient.invoke("gnews_top_headlines", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "gnews_output_limit" },
    });

    const abortController = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>(resolve => {
      markDispatched = resolve;
    });
    const abortClient = gnewsClient(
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
    const pending = abortClient.invoke("gnews_top_headlines", {});
    await dispatchedPromise;
    abortController.abort();
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "gnews_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);

    let upstreamCalls = 0;
    const strictClient = gnewsClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse(SAMPLE_ARTICLES);
    });
    const badCases: Array<[string, Record<string, unknown>]> = [
      ["gnews_search_articles", { q: "" }],
      ["gnews_search_articles", { q: "ai", lang: "english" }],
      ["gnews_search_articles", { q: "ai", from: "2026-02-30T00:00:00Z" }],
      ["gnews_search_articles", { q: "ai", from: "2026-12-15T00:00:00Z", to: "2026-12-01T00:00:00Z" }],
      ["gnews_search_articles", { q: "ai", extra: 1 }],
      ["gnews_top_headlines", { category: "invalid" }],
      ["gnews_top_headlines", { from: "2026-13-01T00:00:00Z" }],
      ["gnews_top_headlines", { from: "2026-12-15T00:00:00Z", to: "2026-12-01T00:00:00Z" }],
      ["gnews_top_headlines", { extra: 1 }],
    ];
    for (const [toolName, args] of badCases) {
      await expect(strictClient.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "gnews_invalid_arguments" },
      });
    }
    expect(upstreamCalls).toBe(0);
  });

  it("maps HTTP 401, 403, 400/422, 429, and 5xx failures without leaking API key and handles Retry-After", async () => {
    for (const [httpStatus, expectedStatus, pattern] of [
      [401, 401, /rejected this API key/i],
      [403, 403, /denied access or daily quota/i],
      [400, 422, /rejected the search query/i],
      [422, 422, /rejected the search query/i],
      [429, 429, /rate-limited/i],
      [500, 502, /HTTP 500/i],
    ] as const) {
      const errClient = gnewsClient(AUTH_HEADERS, async () =>
        new Response(JSON.stringify({ errors: [`Leaked ${SECRET_KEY}`] }), {
          status: httpStatus,
          headers: {
            "content-type": "application/json",
            ...(httpStatus === 429 ? { "retry-after": "0" } : {}),
          },
        }),
      );
      let caught: unknown;
      try {
        await errClient.invoke("gnews_top_headlines", {});
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ status: expectedStatus, details: { code: "gnews_request_failed" } });
      expect((caught as Error).message).toMatch(pattern);
      expect((caught as Error).message).not.toContain(SECRET_KEY);
    }

    let retryAttempts = 0;
    const retryClient = gnewsClient(AUTH_HEADERS, async () => {
      retryAttempts++;
      if (retryAttempts === 1) {
        return new Response(JSON.stringify({ errors: ["Too many requests"] }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": new Date(Date.now() - 1000).toUTCString() },
        });
      }
      return jsonResponse(SAMPLE_ARTICLES);
    });
    const recovered = await retryClient.invoke("gnews_top_headlines", {}) as { count: number };
    expect(retryAttempts).toBe(2);
    expect(recovered.count).toBe(1);

    let longWaitAttempts = 0;
    const longWaitClient = gnewsClient(AUTH_HEADERS, async () => {
      longWaitAttempts++;
      return new Response(JSON.stringify({ errors: ["Too many requests"] }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "60" },
      });
    });
    await expect(longWaitClient.invoke("gnews_top_headlines", {})).rejects.toMatchObject({
      status: 429,
      details: { code: "gnews_request_failed" },
    });
    expect(longWaitAttempts).toBe(1);
  });
});
