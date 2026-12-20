import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  OPENALEX_DEFAULT_URL,
  OPENALEX_METHOD,
  OPENALEX_TOOLS,
  isCurrentOpenAlexCatalogEntry,
  isOpenAlexConnection,
  openalexClient,
  openalexRisk,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("OpenAlex Track B REST connector", () => {
  it("matches restConnectorFor and exposes 5 read-only tools with accurate annotations and hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "openalex",
        connectionMethodKey: OPENALEX_METHOD,
        url: OPENALEX_DEFAULT_URL,
      },
    };
    expect(isOpenAlexConnection(conn)).toBe(true);
    expect(isOpenAlexConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "openalex", connectionMethodKey: OPENALEX_METHOD, url: `${OPENALEX_DEFAULT_URL}/` },
    })).toBe(true);
    expect(isOpenAlexConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "openalex", connectionMethodKey: OPENALEX_METHOD, url: "https://evil.example.com" },
    })).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("openalex");
    expect(OPENALEX_TOOLS.map((t) => t.name)).toEqual([
      "openalex_search_works",
      "openalex_get_work",
      "openalex_search_authors",
      "openalex_search_institutions",
      "openalex_search_topics",
    ]);

    for (const tool of OPENALEX_TOOLS) {
      expect(openalexRisk(tool.name)).toBe("read");
      expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
      expect(
        isCurrentOpenAlexCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, "read"),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(true);
      expect(
        isCurrentOpenAlexCatalogEntry({
          toolName: tool.name,
          versionHash: "stale-hash",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(false);
    }
  });

  it("executes probe and all 5 tools with stripped Authorization, polite User-Agent, filters, and bounded pagination", async () => {
    const calls: Array<{ method: string; url: string; auth: string | null; ua: string | null }> = [];
    const client = openalexClient({}, async (url, init) => {
      const h = new Headers(init.headers);
      calls.push({
        method: init.method ?? "GET",
        url,
        auth: h.get("authorization"),
        ua: h.get("user-agent"),
      });
      const u = new URL(url);
      if (u.pathname === "/works/W4407759090") {
        return jsonResponse({
          id: "https://openalex.org/W4407759090",
          doi: "https://doi.org/10.52202/085713-0593",
          title: "A-Mem: Agentic Memory for LLM Agents",
          publication_year: 2025,
          cited_by_count: 1857,
          open_access: { is_oa: true, oa_status: "diamond", oa_url: "https://example.org/paper.pdf" },
          primary_location: { source: { display_name: "NeurIPS" } },
          authorships: [{ author: { display_name: "Wujiang Xu" } }],
        });
      }
      if (u.pathname === "/works") {
        return jsonResponse({
          meta: { count: 258002, page: 1, per_page: 1 },
          results: [
            { id: "https://openalex.org/W4407759090", title: "A-Mem", publication_year: 2025, cited_by_count: 1857 },
          ],
        });
      }
      if (u.pathname === "/authors") {
        return jsonResponse({
          meta: { count: 12, page: 1, per_page: 10 },
          results: [
            {
              id: "https://openalex.org/A1",
              orcid: "https://orcid.org/0000-0001-0000-0000",
              display_name: "Geoffrey Hinton",
              works_count: 500,
              cited_by_count: 800000,
              summary_stats: { h_index: 180 },
              last_known_institutions: [{ display_name: "University of Toronto" }],
            },
          ],
        });
      }
      if (u.pathname === "/institutions") {
        return jsonResponse({
          meta: { count: 1, page: 1, per_page: 10 },
          results: [
            {
              id: "https://openalex.org/I1",
              ror: "https://ror.org/00f54p054",
              display_name: "Stanford University",
              country_code: "US",
              type: "education",
              homepage_url: "https://stanford.edu",
              works_count: 500000,
              cited_by_count: 30000000,
            },
          ],
        });
      }
      if (u.pathname === "/topics") {
        return jsonResponse({
          meta: { count: 5, page: 1, per_page: 10 },
          results: [
            {
              id: "https://openalex.org/T1",
              display_name: "Machine Learning",
              description: "Study of algorithms that improve through experience.",
              domain: { display_name: "Physical Sciences" },
              field: { display_name: "Computer Science" },
              subfield: { display_name: "Artificial Intelligence" },
              works_count: 100000,
              cited_by_count: 5000000,
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    });

    expect(await client.probe()).toEqual({ ok: true, worksCount: 258002 });

    const works = await client.invoke("openalex_search_works", {
      search: "llm agents",
      publicationYear: 2025,
      openAccessOnly: true,
      sort: "cited_by_count:desc",
      page: 1,
      perPage: 1,
    }) as { totalCount: number; hasMore: boolean; nextPage: number | null };
    expect(works.totalCount).toBe(258002);
    expect(works.hasMore).toBe(true);
    expect(works.nextPage).toBe(2);

    const page200 = await client.invoke("openalex_search_works", {
      search: "llm agents",
      page: 200,
      perPage: 50,
    }) as { hasMore: boolean; nextPage: number | null };
    expect(page200.hasMore).toBe(false);
    expect(page200.nextPage).toBeNull();

    expect(await client.invoke("openalex_get_work", { workId: "W4407759090" })).toMatchObject({
      title: "A-Mem: Agentic Memory for LLM Agents",
      venue: "NeurIPS",
      isOpenAccess: true,
    });
    expect(await client.invoke("openalex_search_authors", { search: "Geoffrey Hinton" })).toMatchObject({
      totalCount: 12,
      hasMore: true,
      nextPage: 2,
    });
    expect(await client.invoke("openalex_search_institutions", { search: "Stanford", countryCode: "us" })).toMatchObject({
      totalCount: 1,
      hasMore: false,
      nextPage: null,
    });
    expect(await client.invoke("openalex_search_topics", { search: "machine learning" })).toMatchObject({
      totalCount: 5,
      hasMore: false,
      nextPage: null,
    });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${OPENALEX_DEFAULT_URL}/works?per-page=1`,
      `GET ${OPENALEX_DEFAULT_URL}/works?search=llm+agents&filter=publication_year%3A2025%2Cis_oa%3Atrue&sort=cited_by_count%3Adesc&page=1&per-page=1`,
      `GET ${OPENALEX_DEFAULT_URL}/works?search=llm+agents&page=200&per-page=50`,
      `GET ${OPENALEX_DEFAULT_URL}/works/W4407759090`,
      `GET ${OPENALEX_DEFAULT_URL}/authors?search=Geoffrey+Hinton&page=1&per-page=10`,
      `GET ${OPENALEX_DEFAULT_URL}/institutions?search=Stanford&filter=country_code%3AUS&page=1&per-page=10`,
      `GET ${OPENALEX_DEFAULT_URL}/topics?search=machine+learning&page=1&per-page=10`,
    ]);
    for (const c of calls) {
      expect(c.auth).toBeNull();
      expect(c.ua).toContain("PaperclipConnector");
    }
  });

  it("rejects invalid inputs with 0 calls and enforces payload, HTTP 404/429, and 4 MiB guards", async () => {
    let calls = 0;
    const guardClient = openalexClient({}, async () => {
      calls += 1;
      return jsonResponse({});
    });

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["openalex_search_works", { search: "" }],
      ["openalex_search_works", { search: "ai", page: 201 }],
      ["openalex_search_works", { search: "ai", perPage: 0 }],
      ["openalex_search_works", { search: "ai", extra: true }],
      ["openalex_get_work", { workId: "../W123" }],
      ["openalex_get_work", { workId: "A123" }],
      ["openalex_search_institutions", { search: "MIT", countryCode: "USA" }],
    ];
    for (const [tool, params] of badCases) {
      await expect(guardClient.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "openalex_invalid_arguments" },
      });
    }
    expect(calls).toBe(0);

    await expect(guardClient.probe()).rejects.toMatchObject({ status: 502, details: { code: "openalex_invalid_response" } });
    await expect(guardClient.invoke("openalex_get_work", { workId: "W1" })).rejects.toMatchObject({ status: 502, details: { code: "openalex_invalid_response" } });

    const notFoundClient = openalexClient({}, async () => jsonResponse({ error: "not found" }, 404));
    await expect(notFoundClient.invoke("openalex_get_work", { workId: "W999" })).rejects.toMatchObject({
      status: 404,
      details: { code: "openalex_not_found" },
    });

    const rateClient = openalexClient({}, async () => jsonResponse({ error: "rate limited" }, 429));
    await expect(rateClient.invoke("openalex_search_topics", { search: "ai" })).rejects.toMatchObject({
      status: 429,
      details: { code: "openalex_rate_limited" },
    });

    const hugeClient = openalexClient({}, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 128), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(hugeClient.invoke("openalex_search_topics", { search: "ai" })).rejects.toMatchObject({
      status: 502,
      details: { code: "openalex_response_too_large" },
    });
  });
});
