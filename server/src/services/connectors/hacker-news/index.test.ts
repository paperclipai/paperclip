import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  HACKER_NEWS_BASE_URL,
  HACKER_NEWS_METHOD,
  HACKER_NEWS_TOOLS,
  hackerNewsClient,
  hackerNewsRisk,
  isCurrentHackerNewsCatalogEntry,
  isHackerNewsConnection,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("hacker-news connector", () => {
  it("registers in REST_CONNECTORS with reviewed read-only catalog and descriptor hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "hacker-news",
        connectionMethodKey: HACKER_NEWS_METHOD,
        url: HACKER_NEWS_BASE_URL,
      },
    };
    expect(isHackerNewsConnection(conn)).toBe(true);
    expect(
      isHackerNewsConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "hacker-news",
          connectionMethodKey: HACKER_NEWS_METHOD,
          url: "https://evil.example",
        },
      }),
    ).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("hacker-news");

    expect(HACKER_NEWS_TOOLS.map(tool => tool.name)).toEqual([
      "hacker_news_search",
      "hacker_news_search_by_date",
      "hacker_news_get_front_page",
      "hacker_news_get_item",
      "hacker_news_get_user",
    ]);
    for (const tool of HACKER_NEWS_TOOLS) {
      const risk = hackerNewsRisk(tool.name);
      expect(risk).toBe("read");
      expect(
        isCurrentHackerNewsCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(hackerNewsRisk("hacker_news_unlisted")).toBe("write");
  });

  it("strips Authorization and handles all 5 read-only tools with pagination and bounded item trees", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const client = hackerNewsClient({}, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({ url, method: init.method ?? "GET", auth: headers.get("authorization") });
      if (url.includes("/items/1")) {
        return jsonResponse({
          id: 1,
          type: "story",
          author: "pg",
          title: "Y Combinator",
          url: "http://ycombinator.com",
          points: 61,
          created_at: "2006-10-09T18:21:51.000Z",
          children: [
            {
              id: 15,
              type: "comment",
              author: "sama",
              text: "First reply",
              children: [{ id: 17, type: "comment", author: "pg", text: "Deep reply", children: [] }],
            },
            { id: 16, type: "comment", author: "dmon", text: "Second reply", children: [] },
          ],
        });
      }
      if (url.includes("/users/pg")) {
        return jsonResponse({ username: "pg", karma: 157316, about: "Bug fixer." });
      }
      return jsonResponse({
        nbHits: 42,
        page: 0,
        nbPages: 3,
        hitsPerPage: 2,
        hits: [
          {
            objectID: "123",
            title: "Show HN: Paperclip",
            url: "https://paperclip.ing",
            author: "dotta",
            points: 250,
            num_comments: 40,
            created_at: "2026-12-13T10:00:00.000Z",
            _tags: ["story", "show_hn"],
          },
        ],
      });
    });

    expect(await client.probe()).toEqual({ connected: true, frontPageCount: 42 });

    const search = (await client.invoke("hacker_news_search", {
      query: "paperclip",
      tags: "story",
      numeric_filters: "points>100",
      page: 0,
      hits_per_page: 2,
    })) as Record<string, unknown>;
    expect(search).toMatchObject({ count: 1, nbHits: 42, page: 0, nbPages: 3, hasMore: true });

    const byDate = (await client.invoke("hacker_news_search_by_date", {
      query: "ai agents",
      tags: "show_hn",
      hits_per_page: 5,
    })) as Record<string, unknown>;
    expect(byDate.count).toBe(1);

    const frontPage = (await client.invoke("hacker_news_get_front_page", { page: 0, hits_per_page: 5 })) as Record<
      string,
      unknown
    >;
    expect(frontPage.count).toBe(1);

    const item = (await client.invoke("hacker_news_get_item", {
      item_id: 1,
      max_depth: 1,
      max_children: 1,
    })) as { id: number; childCount: number; children: Array<{ id: number; children: unknown[] }> };
    expect(item.id).toBe(1);
    expect(item.childCount).toBe(2);
    expect(item.children).toHaveLength(1);
    expect(item.children[0]!.children).toHaveLength(0);

    const user = (await client.invoke("hacker_news_get_user", { username: "pg" })) as Record<string, unknown>;
    expect(user).toEqual({ username: "pg", karma: 157316, about: "Bug fixer." });

    expect(calls).toHaveLength(6);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.auth).toBeNull();
    }
    const searchUrl = new URL(calls[1]!.url);
    expect(searchUrl.origin + searchUrl.pathname).toBe(`${HACKER_NEWS_BASE_URL}/search`);
    expect(searchUrl.searchParams.get("query")).toBe("paperclip");
    expect(searchUrl.searchParams.get("tags")).toBe("story");
    expect(searchUrl.searchParams.get("numericFilters")).toBe("points>100");
    const byDateUrl = new URL(calls[2]!.url);
    expect(byDateUrl.origin + byDateUrl.pathname).toBe(`${HACKER_NEWS_BASE_URL}/search_by_date`);
    const itemUrl = new URL(calls[4]!.url);
    expect(itemUrl.origin + itemUrl.pathname).toBe(`${HACKER_NEWS_BASE_URL}/items/1`);
    const userUrl = new URL(calls[5]!.url);
    expect(userUrl.origin + userUrl.pathname).toBe(`${HACKER_NEWS_BASE_URL}/users/pg`);
  });

  it("rejects invalid arguments and unknown keys with zero upstream calls", async () => {
    const client = hackerNewsClient({}, async () => {
      throw new Error("should not call upstream");
    });

    await expect(client.invoke("hacker_news_search", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "hacker_news_invalid_arguments" },
    });
    await expect(client.invoke("hacker_news_search", { tags: "story;drop" })).rejects.toMatchObject({
      status: 422,
      details: { code: "hacker_news_invalid_arguments" },
    });
    await expect(client.invoke("hacker_news_search_by_date", { hits_per_page: 500 })).rejects.toMatchObject({
      status: 422,
      details: { code: "hacker_news_invalid_arguments" },
    });
    await expect(client.invoke("hacker_news_get_front_page", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "hacker_news_invalid_arguments" },
    });
    await expect(client.invoke("hacker_news_get_item", { item_id: 0 })).rejects.toMatchObject({
      status: 422,
      details: { code: "hacker_news_invalid_arguments" },
    });
    await expect(client.invoke("hacker_news_get_item", { item_id: 1, max_depth: 9 })).rejects.toMatchObject({
      status: 422,
      details: { code: "hacker_news_invalid_arguments" },
    });
    await expect(client.invoke("hacker_news_get_user", { username: "../etc/passwd" })).rejects.toMatchObject({
      status: 422,
      details: { code: "hacker_news_invalid_arguments" },
    });
    await expect(client.invoke("hacker_news_get_user", { username: "pg", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "hacker_news_invalid_arguments" },
    });
    await expect(client.invoke("hacker_news_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "hacker_news_unknown_tool" },
    });
  });

  it("maps HTTP 404/429, guards malformed payloads, enforces 4 MiB cap, handles transport errors, and respects AbortSignal", async () => {
    const notFound = hackerNewsClient({}, async () => jsonResponse({ error: "Not found" }, 404));
    await expect(notFound.invoke("hacker_news_get_item", { item_id: 999999999 })).rejects.toMatchObject({
      status: 404,
      details: { code: "hacker_news_not_found" },
    });

    const rateLimited = hackerNewsClient({}, async () => jsonResponse({ error: "Rate limited" }, 429));
    await expect(rateLimited.invoke("hacker_news_search", { query: "test" })).rejects.toMatchObject({
      status: 429,
      details: { code: "hacker_news_rate_limited" },
    });

    const badSearch = hackerNewsClient({}, async () => jsonResponse({ notHits: [] }));
    await expect(badSearch.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "hacker_news_invalid_response" },
    });

    const badUser = hackerNewsClient({}, async () => jsonResponse({ karma: 10 }));
    await expect(badUser.invoke("hacker_news_get_user", { username: "pg" })).rejects.toMatchObject({
      status: 502,
      details: { code: "hacker_news_invalid_response" },
    });

    const netErr = hackerNewsClient({}, async () => {
      throw new Error("ECONNRESET");
    });
    await expect(netErr.invoke("hacker_news_get_front_page", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "hacker_news_outcome_unknown" },
    });

    const oversized = hackerNewsClient({}, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 64), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(oversized.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "hacker_news_output_limit" },
    });

    const controller = new AbortController();
    controller.abort();
    const aborted = hackerNewsClient({}, async () => jsonResponse({ hits: [] }), controller.signal);
    await expect(aborted.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "hacker_news_deadline_exceeded" },
    });
  });
});
