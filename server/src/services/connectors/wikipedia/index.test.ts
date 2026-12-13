import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  WIKIPEDIA_DEFAULT_URL,
  WIKIPEDIA_METHOD,
  WIKIPEDIA_TOOLS,
  isCurrentWikipediaCatalogEntry,
  isWikipediaConnection,
  wikipediaClient,
  wikipediaRisk,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Wikipedia Track B REST connector", () => {
  it("matches restConnectorFor and exposes 4 read-only tools with accurate annotations and hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "wikipedia",
        connectionMethodKey: WIKIPEDIA_METHOD,
        url: WIKIPEDIA_DEFAULT_URL,
      },
    };
    expect(isWikipediaConnection(conn)).toBe(true);
    expect(isWikipediaConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "wikipedia", connectionMethodKey: WIKIPEDIA_METHOD, url: `${WIKIPEDIA_DEFAULT_URL}/` },
    })).toBe(true);
    expect(isWikipediaConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "wikipedia", connectionMethodKey: WIKIPEDIA_METHOD, url: "https://evil.example.com" },
    })).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("wikipedia");
    expect(WIKIPEDIA_TOOLS.map((t) => t.name)).toEqual([
      "wikipedia_search_pages",
      "wikipedia_get_page_summary",
      "wikipedia_get_page_extract",
      "wikipedia_get_on_this_day",
    ]);

    for (const tool of WIKIPEDIA_TOOLS) {
      expect(wikipediaRisk(tool.name)).toBe("read");
      expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
      expect(
        isCurrentWikipediaCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, "read"),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(true);
      expect(
        isCurrentWikipediaCatalogEntry({
          toolName: tool.name,
          versionHash: "stale-hash",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(false);
    }
  });

  it("executes probe and all 4 tools with stripped Authorization, descriptive User-Agent, HTML stripping, and pagination", async () => {
    const calls: Array<{ method: string; url: string; auth: string | null; ua: string | null }> = [];
    const client = wikipediaClient({ Authorization: "Bearer caller-secret", authorization: "Bearer caller-secret-2" }, async (url, init) => {
      const h = new Headers(init.headers);
      calls.push({
        method: init.method ?? "GET",
        url,
        auth: h.get("authorization"),
        ua: h.get("user-agent"),
      });
      if (url.includes("/api/rest_v1/page/summary/Wikipedia")) {
        return jsonResponse({ pageid: 5043734, title: "Wikipedia", extract: "Free encyclopedia." });
      }
      if (url.includes("/api/rest_v1/page/summary/Paper_clip")) {
        return jsonResponse({
          pageid: 51873,
          title: "Paper clip",
          type: "standard",
          description: "Device used to hold sheets of paper together",
          extract: "A paper clip is a tool.",
          wikibase_item: "Q8353",
          titles: { canonical: "Paper_clip" },
          content_urls: { desktop: { page: "https://en.wikipedia.org/wiki/Paper_clip" } },
          thumbnail: { source: "https://upload.wikimedia.org/clip.jpg" },
        });
      }
      if (url.includes("/api/rest_v1/page/summary/AC%2FDC")) {
        return jsonResponse({ pageid: 19001, title: "AC/DC", type: "standard", extract: "Australian rock band." });
      }
      if (url.includes("/api/rest_v1/page/summary/...And_Justice_for_All_(album)")) {
        return jsonResponse({ pageid: 19002, title: "...And Justice for All (album)", type: "standard", extract: "Fourth studio album by Metallica." });
      }
      if (url.includes("list=search")) {
        return jsonResponse({
          continue: { sroffset: 2 },
          query: {
            searchinfo: { totalhits: 1851 },
            search: [
              {
                pageid: 255090,
                title: "Operation Paperclip",
                snippet: "Operation <span class=\"searchmatch\">Paperclip</span> &amp; scientists",
                wordcount: 6889,
                size: 62694,
                timestamp: "2026-12-09T19:16:39Z",
              },
            ],
          },
        });
      }
      if (url.includes("prop=extracts")) {
        return jsonResponse({
          query: {
            pages: [
              {
                pageid: 51873,
                title: "Paper clip",
                fullurl: "https://en.wikipedia.org/wiki/Paper_clip",
                extract: "A paper clip is a tool used to hold sheets of paper together...",
              },
            ],
          },
        });
      }
      if (url.includes("/api/rest_v1/feed/onthisday/selected/12/13")) {
        return jsonResponse({
          selected: [
            { text: "Event 1", year: 2019, pages: [{ title: "Page_1", description: "Desc 1", content_urls: { desktop: { page: "https://en.wikipedia.org/wiki/Page_1" } } }] },
            { text: "Event 2", year: 2003, pages: [] },
          ],
        });
      }
      return jsonResponse({}, 404);
    });

    expect(await client.probe()).toEqual({ ok: true, title: "Wikipedia", pageId: 5043734 });

    const search = await client.invoke("wikipedia_search_pages", { query: "Paperclip", offset: 0, limit: 2 }) as {
      totalHits: number;
      hasMore: boolean;
      nextOffset: number | null;
      results: Array<{ snippet: string }>;
    };
    expect(search.totalHits).toBe(1851);
    expect(search.hasMore).toBe(true);
    expect(search.nextOffset).toBe(2);
    expect(search.results[0]?.snippet).toBe("Operation Paperclip & scientists");

    const summary = await client.invoke("wikipedia_get_page_summary", { title: "Paper clip" }) as {
      pageId: number;
      wikibaseItem: string;
    };
    expect(summary.pageId).toBe(51873);
    expect(summary.wikibaseItem).toBe("Q8353");

    expect(await client.invoke("wikipedia_get_page_summary", { title: "AC/DC" })).toMatchObject({ pageId: 19001, title: "AC/DC" });
    expect(await client.invoke("wikipedia_get_page_summary", { title: "...And Justice for All (album)" })).toMatchObject({
      pageId: 19002,
      title: "...And Justice for All (album)",
    });

    const extract = await client.invoke("wikipedia_get_page_extract", { title: "Paper clip", introOnly: true, maxChars: 500 }) as {
      pageId: number;
      truncated: boolean;
    };
    expect(extract.pageId).toBe(51873);
    expect(extract.truncated).toBe(true);

    const otd = await client.invoke("wikipedia_get_on_this_day", { type: "selected", month: 12, day: 13, offset: 0, limit: 1 }) as {
      totalCount: number;
      hasMore: boolean;
      nextOffset: number | null;
      items: Array<{ text: string; year: number }>;
    };
    expect(otd.totalCount).toBe(2);
    expect(otd.hasMore).toBe(true);
    expect(otd.nextOffset).toBe(1);
    expect(otd.items[0]?.text).toBe("Event 1");

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${WIKIPEDIA_DEFAULT_URL}/api/rest_v1/page/summary/Wikipedia`,
      `GET ${WIKIPEDIA_DEFAULT_URL}/w/api.php?action=query&list=search&srsearch=Paperclip&srlimit=2&sroffset=0&format=json&formatversion=2`,
      `GET ${WIKIPEDIA_DEFAULT_URL}/api/rest_v1/page/summary/Paper_clip`,
      `GET ${WIKIPEDIA_DEFAULT_URL}/api/rest_v1/page/summary/AC%2FDC`,
      `GET ${WIKIPEDIA_DEFAULT_URL}/api/rest_v1/page/summary/...And_Justice_for_All_(album)`,
      `GET ${WIKIPEDIA_DEFAULT_URL}/w/api.php?action=query&prop=extracts%7Cinfo&inprop=url&explaintext=1&exintro=1&exchars=500&titles=Paper+clip&redirects=1&format=json&formatversion=2`,
      `GET ${WIKIPEDIA_DEFAULT_URL}/api/rest_v1/feed/onthisday/selected/12/13`,
    ]);
    for (const c of calls) {
      expect(c.auth).toBeNull();
      expect(c.ua).toContain("PaperclipConnector");
    }
  });

  it("rejects invalid inputs with 0 calls and enforces missing-page, invalid-payload, HTTP 404/429, and 4 MiB guards", async () => {
    let calls = 0;
    const guardClient = wikipediaClient({}, async () => {
      calls += 1;
      return jsonResponse({});
    });

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["wikipedia_search_pages", { query: "" }],
      ["wikipedia_search_pages", { query: "test", limit: 0 }],
      ["wikipedia_search_pages", { query: "test", extra: true }],
      ["wikipedia_get_page_summary", { title: "." }],
      ["wikipedia_get_page_summary", { title: ".." }],
      ["wikipedia_get_page_summary", { title: "bad\ntitle" }],
      ["wikipedia_get_page_extract", { title: "Paper", maxChars: 50 }],
      ["wikipedia_get_on_this_day", { month: 2, day: 30 }],
      ["wikipedia_get_on_this_day", { month: 13, day: 1 }],
    ];
    for (const [tool, params] of badCases) {
      await expect(guardClient.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "wikipedia_invalid_arguments" },
      });
    }
    expect(calls).toBe(0);

    // Invalid {} payloads -> 502 wikipedia_invalid_response
    await expect(guardClient.probe()).rejects.toMatchObject({ status: 502, details: { code: "wikipedia_invalid_response" } });
    await expect(guardClient.invoke("wikipedia_search_pages", { query: "test" })).rejects.toMatchObject({ status: 502, details: { code: "wikipedia_invalid_response" } });

    // Missing article -> 404 wikipedia_not_found
    const missingClient = wikipediaClient({}, async () =>
      jsonResponse({ query: { pages: [{ title: "Nonexistent", missing: true }] } }),
    );
    await expect(missingClient.invoke("wikipedia_get_page_extract", { title: "Nonexistent" })).rejects.toMatchObject({
      status: 404,
      details: { code: "wikipedia_not_found" },
    });

    // HTTP 429
    const rateClient = wikipediaClient({}, async () => jsonResponse({ detail: "Too many requests" }, 429));
    await expect(rateClient.invoke("wikipedia_get_page_summary", { title: "Wikipedia" })).rejects.toMatchObject({
      status: 429,
      details: { code: "wikipedia_rate_limited" },
    });

    // Pending-request abort -> 504 wikipedia_deadline_exceeded
    const abortController = new AbortController();
    const abortClient = wikipediaClient(
      {},
      async () => {
        abortController.abort();
        return new Promise<Response>(() => {});
      },
      abortController.signal,
    );
    await expect(abortClient.invoke("wikipedia_get_page_summary", { title: "Wikipedia" })).rejects.toMatchObject({
      status: 504,
      details: { code: "wikipedia_deadline_exceeded" },
    });

    // 4 MiB cap
    const hugeClient = wikipediaClient({}, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 128), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(hugeClient.invoke("wikipedia_get_page_summary", { title: "Wikipedia" })).rejects.toMatchObject({
      status: 502,
      details: { code: "wikipedia_response_too_large" },
    });
  });
});
