import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  OLOSTEP_API_URL,
  OLOSTEP_METHOD,
  OLOSTEP_TOOLS,
  isCurrentOlostepCatalogEntry,
  isOlostepConnection,
  olostepClient,
  olostepRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Olostep REST connector", () => {
  it("matches only host-pinned Olostep connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "olostep",
        connectionMethodKey: OLOSTEP_METHOD,
        url: OLOSTEP_API_URL,
      },
    };
    expect(isOlostepConnection(valid)).toBe(true);
    expect(
      isOlostepConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "olostep",
          connectionMethodKey: OLOSTEP_METHOD,
          url: `${OLOSTEP_API_URL}/`,
        },
      }),
    ).toBe(true);
    expect(
      isOlostepConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "olostep",
          connectionMethodKey: OLOSTEP_METHOD,
          url: "https://evil.example/v1",
        },
      }),
    ).toBe(false);
    expect(isOlostepConnection({ transport: "mcp_remote", config: valid.config })).toBe(false);

    const registered = restConnectorFor(valid);
    expect(registered?.sourceTemplateKey).toBe("olostep");

    expect(OLOSTEP_TOOLS).toHaveLength(7);
    for (const tool of OLOSTEP_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      const riskLevel = olostepRisk(tool.name);
      expect(
        isCurrentOlostepCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(olostepRisk("olostep_start_crawl")).toBe("write");
    expect(olostepRisk("olostep_scrape_url")).toBe("read");
    expect(olostepRisk("olostep_unknown")).toBe("destructive");
  });

  it("probes auth and executes all 7 Olostep tools with exact URLs, headers, and decoded bodies", async () => {
    const calls: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const method = init.method ?? "GET";
      const headers = new Headers(init.headers);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, auth: headers.get("Authorization"), body });

      if (url === `${OLOSTEP_API_URL}/retrieve?retrieve_id=probe_check`) {
        return jsonResponse({ success: true, markdown_content: null, size_exceeded: false });
      }
      if (method === "POST" && url === `${OLOSTEP_API_URL}/scrapes`) {
        return jsonResponse({
          id: "scrape_123",
          url: "https://example.com/",
          retrieve_id: "ret_123",
          created: 1797147745,
          from_cache: false,
          result: { markdown_content: "# Example Domain" },
        });
      }
      if (method === "GET" && url === `${OLOSTEP_API_URL}/scrapes/scrape_123`) {
        return jsonResponse({
          id: "scrape_123",
          url: "https://example.com/",
          retrieve_id: "ret_123",
          result: { markdown_content: "# Example Domain" },
        });
      }
      if (method === "GET" && url === `${OLOSTEP_API_URL}/retrieve?retrieve_id=ret_123&formats=markdown`) {
        return jsonResponse({
          success: true,
          size_exceeded: false,
          markdown_content: "# Example Domain",
        });
      }
      if (method === "POST" && url === `${OLOSTEP_API_URL}/maps`) {
        return jsonResponse({
          id: "map_123",
          urls_count: 2,
          urls: ["https://example.com/", "https://example.com/docs"],
        });
      }
      if (method === "GET" && url === `${OLOSTEP_API_URL}/crawls/crawl_123`) {
        return jsonResponse({
          id: "crawl_123",
          status: "completed",
          start_url: "https://example.com/",
          pages_count: 2,
          max_pages: 10,
        });
      }
      if (method === "GET" && url === `${OLOSTEP_API_URL}/crawls/crawl_123/pages?limit=10&cursor=cur_1`) {
        return jsonResponse({
          pages: [{ id: "p1", url: "https://example.com/", retrieve_id: "ret_1", is_external: false, status: "completed" }],
          cursor: "cur_2",
        });
      }
      if (method === "POST" && url === `${OLOSTEP_API_URL}/crawls`) {
        return jsonResponse({
          id: "crawl_456",
          status: "in_progress",
          start_url: "https://example.com/",
          max_pages: 25,
        });
      }
      return jsonResponse({ detail: "not found" }, 404);
    };

    const client = olostepClient({ Authorization: "Bearer olo_secret_999" }, request);

    expect(await client.probe()).toEqual({ authenticated: true, service: "olostep" });

    const scrape = await client.invoke("olostep_scrape_url", {
      url: "https://example.com",
      formats: ["markdown"],
      country: "us",
      waitBeforeScraping: 500,
    });
    expect(scrape).toMatchObject({
      scrape: { id: "scrape_123", retrieveId: "ret_123", markdownContent: "# Example Domain" },
    });

    const getScrape = await client.invoke("olostep_get_scrape", { scrapeId: "scrape_123" });
    expect(getScrape).toMatchObject({ scrape: { id: "scrape_123" } });

    const retrieved = await client.invoke("olostep_retrieve_content", {
      retrieveId: "ret_123",
      formats: ["markdown"],
    });
    expect(retrieved).toMatchObject({ retrieveId: "ret_123", markdownContent: "# Example Domain" });

    const mapped = await client.invoke("olostep_map_website", {
      url: "https://example.com",
      searchQuery: "docs",
      topN: 10,
      includeSubdomain: false,
    });
    expect(mapped).toEqual({
      id: "map_123",
      urlsCount: 2,
      urls: ["https://example.com/", "https://example.com/docs"],
    });

    const crawl = await client.invoke("olostep_get_crawl", { crawlId: "crawl_123" });
    expect(crawl).toMatchObject({ crawl: { id: "crawl_123", status: "completed" } });

    const pages = await client.invoke("olostep_list_crawl_pages", {
      crawlId: "crawl_123",
      limit: 10,
      cursor: "cur_1",
    });
    expect(pages).toMatchObject({ crawlId: "crawl_123", nextCursor: "cur_2", hasNext: true });

    const started = await client.invoke("olostep_start_crawl", {
      startUrl: "https://example.com",
      maxPages: 25,
      maxDepth: 2,
      includeUrls: ["/docs/*"],
      excludeUrls: ["/admin/*"],
    });
    expect(started).toMatchObject({ crawl: { id: "crawl_456", status: "in_progress" } });

    for (const call of calls) {
      expect(call.auth).toBe("Bearer olo_secret_999");
    }
    expect(calls[1]?.body).toEqual({
      url_to_scrape: "https://example.com",
      formats: ["markdown"],
      country: "US",
      wait_before_scraping: 500,
    });
    expect(calls[4]?.body).toEqual({
      url: "https://example.com",
      search_query: "docs",
      top_n: 10,
      include_subdomain: false,
    });
    expect(calls[7]?.body).toEqual({
      start_url: "https://example.com",
      max_pages: 25,
      max_depth: 2,
      include_urls: ["/docs/*"],
      exclude_urls: ["/admin/*"],
    });
  });

  it("validates inputs, handles incomplete writes, redacts secrets, enforces 4 MiB cap, and aborts on timeout", async () => {
    let upstreamCalls = 0;
    const authFailClient = olostepClient(
      { Authorization: "Bearer olo_super_secret_token" },
      async () => {
        upstreamCalls += 1;
        return jsonResponse({ detail: "Invalid key olo_super_secret_token" }, 401);
      },
    );

    await expect(
      authFailClient.invoke("olostep_scrape_url", { url: "file:///etc/passwd" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      authFailClient.invoke("olostep_get_scrape", { scrapeId: "../etc" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      authFailClient.invoke("olostep_start_crawl", { startUrl: "https://example.com", extra: true }),
    ).rejects.toMatchObject({ status: 422 });
    expect(upstreamCalls).toBe(0);

    await expect(authFailClient.probe()).rejects.toMatchObject({ status: 401 });

    const redactClient = olostepClient(
      { Authorization: "Bearer olo_super_secret_token" },
      async () =>
        jsonResponse({
          id: "scrape_1",
          url: "https://example.com",
          retrieve_id: "ret_1",
          result: { markdown_content: "leaked olo_super_secret_token here" },
        }),
    );
    const sanitized = await redactClient.invoke("olostep_get_scrape", { scrapeId: "scrape_1" });
    expect(JSON.stringify(sanitized)).not.toContain("olo_super_secret_token");

    for (const badBody of [null, [], {}]) {
      const incompleteWrite = olostepClient(
        { Authorization: "Bearer olo_secret" },
        async () => jsonResponse(badBody, 200),
      );
      await expect(
        incompleteWrite.invoke("olostep_start_crawl", { startUrl: "https://example.com" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "olostep_outcome_unknown" } });
    }

    for (const badReadBody of [null, [], {}, { success: false }]) {
      const incompleteRead = olostepClient(
        { Authorization: "Bearer olo_secret" },
        async () => jsonResponse(badReadBody, 200),
      );
      await expect(
        incompleteRead.invoke("olostep_retrieve_content", { retrieveId: "ret_1" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "olostep_invalid_response" } });
    }

    const oversized = olostepClient(
      { Authorization: "Bearer olo_secret" },
      async () =>
        new Response(JSON.stringify({ data: "x".repeat(4 * 1024 * 1024 + 1024) }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await expect(
      oversized.invoke("olostep_get_scrape", { scrapeId: "scrape_big" }),
    ).rejects.toMatchObject({ status: 502 });

    const controller = new AbortController();
    const slow = olostepClient(
      { Authorization: "Bearer olo_secret" },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
          setTimeout(() => controller.abort(), 15);
        }),
      controller.signal,
      Date.now() + 5_000,
    );
    await expect(
      slow.invoke("olostep_get_scrape", { scrapeId: "scrape_slow" }),
    ).rejects.toMatchObject({ status: 504 });
  });
});
