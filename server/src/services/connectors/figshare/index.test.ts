import { describe, expect, it, vi } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  FIGSHARE_METHOD,
  FIGSHARE_TOOLS,
  figshareClient,
  figshareRisk,
  isCurrentFigshareCatalogEntry,
  isFigshareConnection,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Figshare REST connector", () => {
  it("registers in restConnectorFor, checks methodKey, and validates risk + catalog currency", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "figshare", connectionMethodKey: FIGSHARE_METHOD },
    };
    expect(isFigshareConnection(conn)).toBe(true);
    expect(isFigshareConnection({ transport: "rest_api", config: { sourceTemplateKey: "figshare" } })).toBe(true);
    expect(
      isFigshareConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "figshare", connectionMethodKey: "mcp-oauth" },
      }),
    ).toBe(false);
    expect(
      isFigshareConnection({
        transport: "mcp_remote",
        config: { sourceTemplateKey: "figshare", connectionMethodKey: FIGSHARE_METHOD },
      }),
    ).toBe(false);

    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("figshare");
    expect(FIGSHARE_TOOLS).toHaveLength(6);

    for (const tool of FIGSHARE_TOOLS) {
      expect(figshareRisk(tool.name)).toBe("read");
      const versionHash = descriptorHash(tool, "read");
      const schemaHash = stableHash(tool.inputSchema);
      expect(
        isCurrentFigshareCatalogEntry({
          toolName: tool.name,
          versionHash,
          schemaHash,
          riskLevel: "read",
        }),
      ).toBe(true);
      expect(
        isCurrentFigshareCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash,
          riskLevel: "read",
        }),
      ).toBe(false);
    }
    expect(figshareRisk("unknown_tool")).toBe("write");
  });

  it("invokes all 6 tools with exact URLs, methods, bodies, zero Authorization header, and preserves public text", async () => {
    const seen: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];

    const request = vi.fn(async (url: string, init: RequestInit) => {
      const hdrs = (init.headers ?? {}) as Record<string, string>;
      const parsedBody = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      seen.push({ url, method: init.method ?? "GET", headers: hdrs, body: parsedBody });

      if (url === "https://api.figshare.com/v2/articles/search" && init.method === "POST") {
        return jsonResponse([
          {
            id: 35306856,
            title: "Public Machine Learning Dataset",
            doi: "10.6084/m9.figshare.35306856.v1",
            url_public_html: "https://figshare.com/articles/dataset/35306856",
            defined_type_name: "dataset",
            published_date: "2026-12-13T04:00:00Z",
          },
        ]);
      }
      if (url.startsWith("https://api.figshare.com/v2/articles?")) {
        return jsonResponse([
          {
            id: 35306878,
            title: "Public Research Dataset",
            doi: "10.6084/m9.figshare.35306878.v1",
            url_public_html: "https://figshare.com/articles/dataset/35306878",
            defined_type_name: "dataset",
          },
        ]);
      }
      if (url === "https://api.figshare.com/v2/articles/35306878") {
        return jsonResponse({
          id: 35306878,
          title: "Public Research Dataset",
          doi: "10.6084/m9.figshare.35306878.v1",
          url_public_html: "https://figshare.com/articles/dataset/35306878",
          citation: "Author (2026).",
          defined_type_name: "dataset",
          license: { name: "CC BY 4.0", url: "https://creativecommons.org/licenses/by/4.0/" },
          authors: [{ full_name: "Ada Lovelace", orcid_id: "0000-0001" }],
          categories: [{ id: 1, title: "Computer Science" }],
          tags: ["ml"],
          files: [{ id: 99, name: "data.csv", size: 1024, download_url: "https://ndownloader.figshare.com/files/99" }],
        });
      }
      if (url.startsWith("https://api.figshare.com/v2/collections?")) {
        return jsonResponse([
          {
            id: 8905689,
            title: "KORA-age Collection",
            doi: "10.6084/m9.figshare.c.8905689.v1",
            articles_count: 1,
          },
        ]);
      }
      if (url === "https://api.figshare.com/v2/collections/8905689") {
        return jsonResponse({
          id: 8905689,
          title: "KORA-age Collection",
          doi: "10.6084/m9.figshare.c.8905689.v1",
          articles_count: 1,
          authors: [{ full_name: "Sebastian Martini" }],
          categories: [{ id: 10, title: "Medicine" }],
        });
      }
      if (url === "https://api.figshare.com/v2/categories") {
        return jsonResponse([
          { id: 23815, title: "Agricultural biotechnology", parent_id: 23812, path: "/23812/23815" },
          { id: 23818, title: "Machine learning", parent_id: 23810, path: "/23810/23818" },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const client = figshareClient({}, request);
    await expect(client.probe()).resolves.toEqual({ connected: true, sampleCount: 1 });

    const searched = await client.invoke("figshare_search_articles", {
      searchFor: "machine learning",
      itemType: 3,
      order: "published_date",
      orderDirection: "desc",
      page: 1,
      pageSize: 5,
    });
    const listed = await client.invoke("figshare_list_articles", {
      page: 1,
      pageSize: 2,
      publishedSince: "2026-01-01",
    });
    const article = await client.invoke("figshare_get_article", { articleId: 35306878 });
    const collections = await client.invoke("figshare_list_collections", { page: 1, pageSize: 2 });
    const collection = await client.invoke("figshare_get_collection", { collectionId: 8905689 });
    const categories = await client.invoke("figshare_list_categories", { search: "machine" });

    expect(searched).toMatchObject({
      count: 1,
      articles: [expect.objectContaining({ id: 35306856, title: "Public Machine Learning Dataset" })],
    });
    expect(listed).toMatchObject({ count: 1, articles: [expect.objectContaining({ id: 35306878 })] });
    expect(article).toMatchObject({
      id: 35306878,
      title: "Public Research Dataset",
      license: { name: "CC BY 4.0" },
      authors: [{ fullName: "Ada Lovelace", orcidId: "0000-0001" }],
    });
    expect(collections).toMatchObject({ count: 1, collections: [expect.objectContaining({ id: 8905689 })] });
    expect(collection).toMatchObject({ id: 8905689, articlesCount: 1, authors: ["Sebastian Martini"] });
    expect(categories).toMatchObject({
      totalCount: 2,
      matchedCount: 1,
      categories: [expect.objectContaining({ id: 23818, title: "Machine learning" })],
    });

    for (const call of seen) {
      expect(Object.keys(call.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
    }

    expect(seen.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
      { url: "https://api.figshare.com/v2/articles?page_size=1", method: "GET", body: undefined },
      {
        url: "https://api.figshare.com/v2/articles/search",
        method: "POST",
        body: {
          page: 1,
          page_size: 5,
          search_for: "machine learning",
          item_type: 3,
          order: "published_date",
          order_direction: "desc",
        },
      },
      { url: "https://api.figshare.com/v2/articles?page=1&page_size=2&published_since=2026-01-01", method: "GET", body: undefined },
      { url: "https://api.figshare.com/v2/articles/35306878", method: "GET", body: undefined },
      { url: "https://api.figshare.com/v2/collections?page=1&page_size=2", method: "GET", body: undefined },
      { url: "https://api.figshare.com/v2/collections/8905689", method: "GET", body: undefined },
      { url: "https://api.figshare.com/v2/categories", method: "GET", body: undefined },
    ]);
  });

  it("rejects invalid inputs and unknown keys for all 6 tools, non-array payloads, HTTP errors, 4 MiB cap, and AbortSignal", async () => {
    const client = figshareClient({}, vi.fn(async () => jsonResponse([])));

    const invalidCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["figshare_search_articles", {}, { searchFor: "ml", extra: true }],
      ["figshare_list_articles", { publishedSince: "bad-date" }, { page: 1, extra: true }],
      ["figshare_get_article", { articleId: 0 }, { articleId: 1, extra: true }],
      ["figshare_list_collections", { pageSize: 100 }, { page: 1, extra: true }],
      ["figshare_get_collection", { collectionId: -5 }, { collectionId: 1, extra: true }],
      ["figshare_list_categories", { search: "" }, { search: "bio", extra: true }],
    ];
    expect(invalidCases.map(([n]) => n).sort()).toEqual(FIGSHARE_TOOLS.map((t) => t.name).sort());
    for (const [toolName, invalidArgs, unknownKeyArgs] of invalidCases) {
      await expect(client.invoke(toolName, invalidArgs)).rejects.toMatchObject({ status: 422 });
      await expect(client.invoke(toolName, unknownKeyArgs)).rejects.toMatchObject({ status: 422 });
    }
    await expect(client.invoke("figshare_unknown", {})).rejects.toMatchObject({ status: 404 });

    const abortController = new AbortController();
    abortController.abort();
    const abortedClient = figshareClient({}, vi.fn(async () => jsonResponse([])), abortController.signal);
    await expect(abortedClient.probe()).rejects.toMatchObject({ status: 504 });

    const badListClient = figshareClient({}, vi.fn(async () => jsonResponse({ notArray: true })));
    await expect(badListClient.invoke("figshare_list_articles", {})).rejects.toMatchObject({ status: 502 });
    await expect(badListClient.invoke("figshare_list_categories", {})).rejects.toMatchObject({ status: 502 });

    const notFoundClient = figshareClient({}, vi.fn(async () => new Response("Not Found", { status: 404 })));
    await expect(notFoundClient.invoke("figshare_get_article", { articleId: 999999999 })).rejects.toMatchObject({ status: 404 });

    const rateLimitedClient = figshareClient({}, vi.fn(async () => new Response("Too Many Requests", { status: 429 })));
    await expect(rateLimitedClient.probe()).rejects.toMatchObject({ status: 429 });

    const hugeClient = figshareClient(
      {},
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(hugeClient.invoke("figshare_list_articles", {})).rejects.toThrow(/4 MiB/);
    await expect(hugeClient.invoke("figshare_search_articles", { searchFor: "ml" })).rejects.toMatchObject({
      status: 502,
      details: { code: "figshare_output_limit" },
    });

    const searchAbort = new AbortController();
    const abortingSearchClient = figshareClient(
      {},
      vi.fn(async (_url, init) => {
        expect(init.method).toBe("POST");
        searchAbort.abort();
        throw new DOMException("Aborted", "AbortError");
      }),
      searchAbort.signal,
    );
    await expect(abortingSearchClient.invoke("figshare_search_articles", { searchFor: "ml" })).rejects.toMatchObject({
      status: 504,
      details: { code: "figshare_deadline_exceeded" },
    });
  });
});
