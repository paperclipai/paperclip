import { describe, expect, it, vi } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  CROSSREF_TOOLS,
  crossrefClient,
  crossrefRisk,
  isCrossrefConnection,
  isCurrentCrossrefCatalogEntry,
} from "./index.js";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Crossref reviewed REST connector", () => {
  it("registers in REST_CONNECTORS with read-only descriptors and annotations", () => {
    const conn = { transport: "rest_api", config: { sourceTemplateKey: "crossref" } };
    expect(isCrossrefConnection(conn)).toBe(true);
    expect(isCrossrefConnection({ transport: "rest_api", config: { serverUrl: "https://api.crossref.org" } })).toBe(true);
    expect(isCrossrefConnection({ transport: "mcp_remote", config: { sourceTemplateKey: "crossref" } })).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered).not.toBeNull();
    expect(registered!.sourceTemplateKey).toBe("crossref");
    expect(CROSSREF_TOOLS).toHaveLength(4);

    for (const tool of CROSSREF_TOOLS) {
      expect(crossrefRisk(tool.name)).toBe("read");
      expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
      expect(
        isCurrentCrossrefCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, "read"),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(true);
    }
  });

  it("probes /works?rows=0, strips Authorization, and executes all four read tools", async () => {
    const seen: Array<{ url: string; auth: string | null; ua: string | null }> = [];
    const client = crossrefClient(
      { Authorization: "Bearer should-be-stripped" },
      async (url, init) => {
        const headers = new Headers(init.headers);
        seen.push({
          url,
          auth: headers.get("authorization"),
          ua: headers.get("user-agent"),
        });

        if (url === "https://api.crossref.org/works?rows=0") {
          return jsonResponse({ status: "ok", message: { "total-results": 160000000, items: [] } });
        }
        if (url.startsWith("https://api.crossref.org/works?query=deep+learning")) {
          return jsonResponse({
            status: "ok",
            message: {
              "total-results": 2,
              items: [
                {
                  DOI: "10.1038/nature14539",
                  title: ["Deep learning"],
                  type: "journal-article",
                  publisher: "Springer Science and Business Media LLC",
                  "container-title": ["Nature"],
                  issued: { "date-parts": [[2015, 5, 27]] },
                  author: [{ given: "Yann", family: "LeCun" }],
                  "is-referenced-by-count": 80000,
                  URL: "https://doi.org/10.1038/nature14539",
                },
              ],
            },
          });
        }
        if (url === "https://api.crossref.org/works/10.1038%2Fnature14539") {
          return jsonResponse({
            status: "ok",
            message: {
              DOI: "10.1038/nature14539",
              title: ["Deep learning"],
              subtitle: ["Review"],
              type: "journal-article",
              publisher: "Nature Portfolio",
              "container-title": ["Nature"],
              published: { "date-parts": [[2015, 5, 27]] },
              author: [{ given: "Yann", family: "LeCun" }],
              ISSN: ["0028-0836"],
              volume: "521",
              issue: "7553",
              page: "436-444",
              "is-referenced-by-count": 80000,
              "references-count": 100,
              URL: "https://doi.org/10.1038/nature14539",
              abstract: "<jats:p>Deep learning allows computational models.</jats:p>",
            },
          });
        }
        if (url === "https://api.crossref.org/journals?query=nature&rows=5") {
          return jsonResponse({
            status: "ok",
            message: {
              "total-results": 1,
              items: [
                {
                  title: "Nature",
                  publisher: "Springer Nature",
                  ISSN: ["0028-0836"],
                  counts: { "total-dois": 400000, "current-dois": 5000, "backfile-dois": 395000 },
                },
              ],
            },
          });
        }
        if (url === "https://api.crossref.org/funders?query=nsf&rows=5") {
          return jsonResponse({
            status: "ok",
            message: {
              "total-results": 1,
              items: [
                {
                  id: "100000001",
                  name: "National Science Foundation",
                  location: "United States",
                  "alt-names": ["NSF"],
                  uri: "https://doi.org/10.13039/100000001",
                },
              ],
            },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    );

    const probe = await client.probe();
    expect(probe).toEqual({ ok: true, totalWorks: 160000000 });

    const works = await client.invoke("crossref_search_works", {
      query: "deep learning",
      rows: 1,
      filter: "type:journal-article",
      sort: "is-referenced-by-count",
      order: "desc",
    });
    expect(works).toEqual({
      totalResults: 2,
      itemsReturned: 1,
      nextOffset: 1,
      works: [
        {
          doi: "10.1038/nature14539",
          title: "Deep learning",
          type: "journal-article",
          publisher: "Springer Science and Business Media LLC",
          containerTitle: "Nature",
          publishedDate: "2015-05-27",
          authors: ["Yann LeCun"],
          authorCount: 1,
          authorsTruncated: false,
          citedByCount: 80000,
          url: "https://doi.org/10.1038/nature14539",
        },
      ],
    });

    const work = await client.invoke("crossref_get_work", {
      doi: "https://doi.org/10.1038/nature14539",
    });
    expect(work).toMatchObject({
      doi: "10.1038/nature14539",
      title: "Deep learning",
      subtitle: "Review",
      volume: "521",
      issue: "7553",
      page: "436-444",
      abstract: "Deep learning allows computational models.",
    });

    const journals = await client.invoke("crossref_search_journals", { query: "nature", rows: 5 });
    expect(journals).toEqual({
      totalResults: 1,
      itemsReturned: 1,
      nextOffset: null,
      journals: [
        {
          title: "Nature",
          publisher: "Springer Nature",
          issn: ["0028-0836"],
          totalDois: 400000,
          currentDois: 5000,
          backfileDois: 395000,
        },
      ],
    });

    const funders = await client.invoke("crossref_search_funders", { query: "nsf", rows: 5 });
    expect(funders).toEqual({
      totalResults: 1,
      itemsReturned: 1,
      nextOffset: null,
      funders: [
        {
          id: "100000001",
          name: "National Science Foundation",
          location: "United States",
          altNames: ["NSF"],
          uri: "https://doi.org/10.13039/100000001",
        },
      ],
    });

    expect(seen).toHaveLength(5);
    for (const req of seen) {
      expect(req.auth).toBeNull();
      expect(req.ua).toContain("Paperclip/1.0");
    }
  });

  it("caps nextOffset at 10000, rejects invalid DOIs and inputs, and enforces HTTP and 4 MiB limits", async () => {
    const client = crossrefClient({}, async (url) => {
      if (url.includes("offset=10000")) {
        return jsonResponse({
          status: "ok",
          message: { "total-results": 50000, items: [{ DOI: "10.1000/test", title: ["Boundary"] }] },
        });
      }
      if (url.includes("query=oversized")) {
        return new Response("x".repeat(4 * 1024 * 1024 + 64), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Resource not found.", { status: 404 });
    });

    const boundary = await client.invoke("crossref_search_works", {
      query: "boundary",
      rows: 1,
      offset: 10000,
    });
    expect((boundary as { nextOffset: number | null }).nextOffset).toBeNull();

    await expect(client.invoke("crossref_get_work", { doi: "10.1038/../etc/passwd" })).rejects.toMatchObject({
      status: 400,
      details: { code: "invalid_input" },
    });
    await expect(client.invoke("crossref_get_work", { doi: "not-a-doi" })).rejects.toMatchObject({
      status: 400,
      details: { code: "invalid_input" },
    });
    await expect(client.invoke("crossref_search_works", { query: "" })).rejects.toMatchObject({
      status: 400,
      details: { code: "invalid_input" },
    });
    await expect(client.invoke("crossref_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "unknown_tool" },
    });
    await expect(client.invoke("crossref_get_work", { doi: "10.1000/missing" })).rejects.toMatchObject({
      status: 404,
    });
    await expect(client.invoke("crossref_search_works", { query: "oversized" })).rejects.toMatchObject({
      status: 502,
      details: { code: "crossref_output_limit" },
    });
  });

  it("reports authorCount and authorsTruncated when a work has more than 10 authors", async () => {
    const elevenAuthors = Array.from({ length: 11 }, (_, idx) => ({
      given: `First${idx + 1}`,
      family: `Last${idx + 1}`,
    }));
    const client = crossrefClient({}, async () =>
      jsonResponse({
        status: "ok",
        message: {
          DOI: "10.1000/many-authors",
          title: ["Collaborative Paper"],
          author: elevenAuthors,
        },
      }),
    );

    const work = (await client.invoke("crossref_get_work", {
      doi: "10.1000/many-authors",
    })) as { authors: string[]; authorCount: number; authorsTruncated: boolean };

    expect(work.authors).toHaveLength(10);
    expect(work.authorCount).toBe(11);
    expect(work.authorsTruncated).toBe(true);
  });

  it("retries transient HTTP 429 responses within the deadline and stops on abort, deadline, or persistent 429", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const client = crossrefClient({}, async () => {
        calls += 1;
        if (calls === 1) {
          return new Response("Rate limit exceeded", {
            status: 429,
            headers: { "Retry-After": "1" },
          });
        }
        return jsonResponse({ status: "ok", message: { "total-results": 42, items: [] } });
      });

      const pending = client.probe();
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await pending;
      expect(calls).toBe(2);
      expect(result).toEqual({ ok: true, totalWorks: 42 });

      const abortController = new AbortController();
      let abortCalls = 0;
      const abortClient = crossrefClient(
        {},
        async () => {
          abortCalls += 1;
          return new Response("Rate limit exceeded", {
            status: 429,
            headers: { "Retry-After": "2" },
          });
        },
        abortController.signal,
        Date.now() + 10_000,
      );
      const abortPending = abortClient.probe();
      const abortCheck = expect(abortPending).rejects.toMatchObject({
        status: 504,
        details: { code: "crossref_deadline_exceeded" },
      });
      await Promise.resolve();
      abortController.abort();
      await vi.advanceTimersByTimeAsync(2_000);
      await abortCheck;
      expect(abortCalls).toBe(1);

      let deadlineCalls = 0;
      const deadlineClient = crossrefClient(
        {},
        async () => {
          deadlineCalls += 1;
          return new Response("Rate limit exceeded", {
            status: 429,
            headers: { "Retry-After": "2" },
          });
        },
        new AbortController().signal,
        Date.now() + 500,
      );
      await expect(deadlineClient.probe()).rejects.toMatchObject({ status: 429 });
      expect(deadlineCalls).toBe(1);

      let persistentCalls = 0;
      const persistentClient = crossrefClient(
        {},
        async () => {
          persistentCalls += 1;
          return new Response("Rate limit exceeded", {
            status: 429,
            headers: { "Retry-After": "1" },
          });
        },
        new AbortController().signal,
        Date.now() + 10_000,
      );
      const persistentPending = persistentClient.probe();
      const persistentCheck = expect(persistentPending).rejects.toMatchObject({ status: 429 });
      await vi.advanceTimersByTimeAsync(3_000);
      await persistentCheck;
      expect(persistentCalls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry early when Retry-After exceeds budget and rejects malformed list payloads", async () => {
    let calls = 0;
    const rateLimited = crossrefClient({}, async () => {
      calls += 1;
      return new Response("Too Many Requests", {
        status: 429,
        headers: { "Retry-After": "30" },
      });
    });
    await expect(rateLimited.probe()).rejects.toMatchObject({ status: 429 });
    expect(calls).toBe(1);

    const malformed = crossrefClient({}, async () => jsonResponse({}));
    await expect(malformed.invoke("crossref_search_works", { query: "test" })).rejects.toMatchObject({
      status: 502,
      details: { code: "crossref_bad_response" },
    });
    await expect(malformed.invoke("crossref_search_journals", { query: "test" })).rejects.toMatchObject({
      status: 502,
      details: { code: "crossref_bad_response" },
    });
    await expect(malformed.invoke("crossref_search_funders", { query: "test" })).rejects.toMatchObject({
      status: 502,
      details: { code: "crossref_bad_response" },
    });
  });
});
