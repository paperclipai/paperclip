import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  SEMANTIC_SCHOLAR_API_KEY_METHOD,
  SEMANTIC_SCHOLAR_API_URL,
  SEMANTIC_SCHOLAR_PUBLIC_METHOD,
  SEMANTIC_SCHOLAR_TOOLS,
  isCurrentSemanticScholarCatalogEntry,
  isSemanticScholarConnection,
  semanticScholarClient,
  semanticScholarRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("Semantic Scholar REST connector", () => {
  it("registers in REST_CONNECTORS and matches both rest-public and rest-api-key connections", () => {
    const publicConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "semantic-scholar",
        connectionMethodKey: SEMANTIC_SCHOLAR_PUBLIC_METHOD,
        url: SEMANTIC_SCHOLAR_API_URL,
      },
    };
    const keyConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "semantic-scholar",
        methodKey: SEMANTIC_SCHOLAR_API_KEY_METHOD,
        url: `${SEMANTIC_SCHOLAR_API_URL}/`,
      },
    };
    const wrongConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "semantic-scholar",
        connectionMethodKey: "mcp",
        url: SEMANTIC_SCHOLAR_API_URL,
      },
    };

    expect(isSemanticScholarConnection(publicConn)).toBe(true);
    expect(isSemanticScholarConnection(keyConn)).toBe(true);
    expect(isSemanticScholarConnection(wrongConn)).toBe(false);
    expect(restConnectorFor(publicConn)?.sourceTemplateKey).toBe("semantic-scholar");
    expect(restConnectorFor(keyConn)?.sourceTemplateKey).toBe("semantic-scholar");
    expect(restConnectorFor(wrongConn)).toBeUndefined();
    expect(SEMANTIC_SCHOLAR_TOOLS).toHaveLength(8);
    for (const tool of SEMANTIC_SCHOLAR_TOOLS) {
      expect(semanticScholarRisk(tool.name)).toBe("read");
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
    expect(semanticScholarRisk("semantic_scholar_unknown")).toBe("destructive");
    expect(isCurrentSemanticScholarCatalogEntry({
      toolName: "semantic_scholar_search_papers",
      versionHash: "stale",
      schemaHash: "stale",
      riskLevel: "read",
    })).toBe(false);
  });

  it("probes without an API key and forwards optional x-api-key while redacting it from output", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const publicClient = semanticScholarClient({}, async (url, init) => {
      calls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
      return jsonResponse({ data: [{ authorId: "1630664874", name: "A. Vaswani" }] });
    });

    await expect(publicClient.probe()).resolves.toEqual({
      status: "ok",
      authenticated: false,
      sampleCount: 1,
    });
    expect(calls[0]?.url).toBe("https://api.semanticscholar.org/graph/v1/author/search?query=Vaswani&limit=1&fields=authorId%2Cname");
    expect(calls[0]?.headers["x-api-key"]).toBeUndefined();

    const secretKey = "test-s2-key-secret-value";
    const authedClient = semanticScholarClient({ "X-Api-Key": secretKey }, async (url, init) => {
      calls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
      return jsonResponse({
        paperId: "p1",
        title: `Echo ${secretKey}`,
      });
    });

    const paper = await authedClient.invoke("semantic_scholar_get_paper", { paperId: "p1" }) as Record<string, unknown>;
    expect(calls[1]?.headers["x-api-key"]).toBe(secretKey);
    expect(String(paper.title)).not.toContain(secretKey);

    expect(() => semanticScholarClient({ "x-api-key": "bad\r\nheader" }, async () => jsonResponse({}))).toThrow(
      /invalid characters/i,
    );
  });

  it("invokes all 8 tools with exact URLs and query parameters", async () => {
    const seen: string[] = [];
    const client = semanticScholarClient({}, async (url) => {
      seen.push(url);
      if (url.includes("/paper/search?")) {
        return jsonResponse({ total: 1, offset: 0, next: 1, data: [{ paperId: "204e3073870fae3d05bcbc2f6a8e263d9b72e776", title: "Attention Is All You Need" }] });
      }
      if (url.includes("/citations?")) {
        return jsonResponse({ offset: 0, next: 2, data: [{ citingPaper: { paperId: "c1", title: "BERT" } }] });
      }
      if (url.includes("/references?")) {
        return jsonResponse({ offset: 0, next: null, data: [{ citedPaper: { paperId: "r1", title: "Seq2Seq" } }] });
      }
      if (url.includes("/recommendations/v1/papers/forpaper/")) {
        return jsonResponse({ recommendedPapers: [{ paperId: "rec1", title: "Transformer-XL" }] });
      }
      if (url.includes("/author/search?")) {
        return jsonResponse({ total: 1, offset: 0, data: [{ authorId: "1630664874", name: "A. Vaswani" }] });
      }
      if (url.includes("/author/1630664874/papers?")) {
        return jsonResponse({ offset: 0, next: 5, data: [{ paperId: "p1", title: "Attention Is All You Need" }] });
      }
      if (url.includes("/author/1630664874?")) {
        return jsonResponse({ authorId: "1630664874", name: "A. Vaswani", hIndex: 42 });
      }
      if (url.includes("/paper/DOI%3A10.18653%2Fv1%2FN18-3011?")) {
        return jsonResponse({ paperId: "doi-paper", title: "Construction of the Literature Graph" });
      }
      return jsonResponse({}, 404);
    });

    const search = await client.invoke("semantic_scholar_search_papers", {
      query: "attention is all you need",
      limit: 5,
      offset: 0,
      year: "2017-2024",
      fieldsOfStudy: ["Computer Science"],
      publicationTypes: ["Conference"],
      venue: ["NeurIPS"],
      minCitationCount: 100,
      openAccessPdf: true,
    }) as Record<string, unknown>;
    expect(search.total).toBe(1);
    expect(seen[0]).toContain("https://api.semanticscholar.org/graph/v1/paper/search?");
    expect(seen[0]).toContain("query=attention+is+all+you+need");
    expect(seen[0]).toContain("year=2017-2024");
    expect(seen[0]).toContain("fieldsOfStudy=Computer+Science");
    expect(seen[0]).toContain("publicationTypes=Conference");
    expect(seen[0]).toContain("venue=NeurIPS");
    expect(seen[0]).toContain("minCitationCount=100");
    expect(seen[0]).toContain("openAccessPdf=");

    const paper = await client.invoke("semantic_scholar_get_paper", { paperId: "DOI:10.18653/v1/N18-3011" }) as Record<string, unknown>;
    expect(paper.paperId).toBe("doi-paper");
    expect(seen[1]).toContain("https://api.semanticscholar.org/graph/v1/paper/DOI%3A10.18653%2Fv1%2FN18-3011?");

    const cites = await client.invoke("semantic_scholar_get_paper_citations", { paperId: "ARXIV:1706.03762", limit: 2 }) as Record<string, unknown>;
    expect((cites.citations as unknown[]).length).toBe(1);
    expect(seen[2]).toContain("/paper/ARXIV%3A1706.03762/citations?");

    const refs = await client.invoke("semantic_scholar_get_paper_references", { paperId: "ARXIV:1706.03762", limit: 2 }) as Record<string, unknown>;
    expect((refs.references as unknown[]).length).toBe(1);
    expect(seen[3]).toContain("/paper/ARXIV%3A1706.03762/references?");

    const recs = await client.invoke("semantic_scholar_recommend_papers", { paperId: "ARXIV:1706.03762", limit: 3, from: "all-cs" }) as Record<string, unknown>;
    expect((recs.recommendedPapers as unknown[]).length).toBe(1);
    expect(seen[4]).toContain("https://api.semanticscholar.org/recommendations/v1/papers/forpaper/ARXIV%3A1706.03762?");
    expect(seen[4]).toContain("from=all-cs");

    const authors = await client.invoke("semantic_scholar_search_authors", { query: "Ashish Vaswani", limit: 2 }) as Record<string, unknown>;
    expect((authors.authors as unknown[]).length).toBe(1);
    expect(seen[5]).toContain("https://api.semanticscholar.org/graph/v1/author/search?");

    const author = await client.invoke("semantic_scholar_get_author", { authorId: "1630664874" }) as Record<string, unknown>;
    expect(author.hIndex).toBe(42);
    expect(seen[6]).toContain("https://api.semanticscholar.org/graph/v1/author/1630664874?");

    const authorPapers = await client.invoke("semantic_scholar_get_author_papers", { authorId: "1630664874", limit: 5 }) as Record<string, unknown>;
    expect((authorPapers.papers as unknown[]).length).toBe(1);
    expect(seen[7]).toContain("https://api.semanticscholar.org/graph/v1/author/1630664874/papers?");
  });

  it("rejects invalid arguments, unknown keys, and path traversal across all tools", async () => {
    const client = semanticScholarClient({}, async () => jsonResponse({}));

    await expect(client.invoke("semantic_scholar_missing", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("semantic_scholar_search_papers", { query: "   " })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("semantic_scholar_search_papers", { query: "ai", extra: true })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("semantic_scholar_search_papers", { query: "ai", year: "2020..2024" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("semantic_scholar_search_papers", { query: "ai", limit: 101 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("semantic_scholar_get_paper", { paperId: "../secret" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("semantic_scholar_get_paper", { paperId: "abc?foo=bar" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("semantic_scholar_get_paper", { paperId: "abc", extra: 1 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("semantic_scholar_get_paper_citations", { paperId: "abc", limit: 0 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("semantic_scholar_get_paper_references", { paperId: "abc", offset: -1 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("semantic_scholar_recommend_papers", { paperId: "abc", from: "invalid" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("semantic_scholar_search_authors", { query: "" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("semantic_scholar_get_author", { authorId: "../123" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("semantic_scholar_get_author_papers", { authorId: "123", extra: true })).rejects.toMatchObject({ status: 422 });
  });

  it("handles HTTP errors, bounded 429 retries, invalid payloads, 4 MiB cap, timeouts, and interrupted streams", async () => {
    const err403 = semanticScholarClient({}, async () => jsonResponse({ message: "Forbidden" }, 403));
    await expect(err403.invoke("semantic_scholar_get_paper", { paperId: "p1" })).rejects.toMatchObject({ status: 403 });

    const err404 = semanticScholarClient({}, async () => jsonResponse({ message: "Not Found" }, 404));
    await expect(err404.invoke("semantic_scholar_get_author", { authorId: "999" })).rejects.toMatchObject({ status: 404 });

    const err500 = semanticScholarClient({}, async () => jsonResponse({ message: "Boom" }, 500));
    await expect(err500.invoke("semantic_scholar_search_papers", { query: "llm" })).rejects.toMatchObject({ status: 502 });

    let attempts = 0;
    const retry429 = semanticScholarClient({}, async () => {
      attempts += 1;
      if (attempts === 1) return jsonResponse({ message: "Too Many Requests" }, 429, { "retry-after": "0" });
      return jsonResponse({ data: [{ authorId: "1", name: "Test" }] });
    });
    await expect(retry429.probe()).resolves.toMatchObject({ status: "ok", sampleCount: 1 });
    expect(attempts).toBe(2);

    const nonArray = semanticScholarClient({}, async () => jsonResponse({ data: "not-an-array" }));
    await expect(nonArray.invoke("semantic_scholar_search_papers", { query: "llm" })).rejects.toMatchObject({ status: 502 });

    const badRecs = semanticScholarClient({}, async () => jsonResponse({ recommendedPapers: null }));
    await expect(badRecs.invoke("semantic_scholar_recommend_papers", { paperId: "p1" })).rejects.toMatchObject({ status: 502 });

    const huge = semanticScholarClient({}, async () => new Response("x".repeat(4 * 1024 * 1024 + 1), { status: 200 }));
    await expect(huge.invoke("semantic_scholar_get_paper", { paperId: "p1" })).rejects.toMatchObject({ status: 502 });

    const stalled = semanticScholarClient(
      {},
      async (_url, init) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
      AbortSignal.timeout(5_000),
      Date.now() + 50,
    );
    await expect(stalled.invoke("semantic_scholar_get_paper", { paperId: "p1" })).rejects.toMatchObject({ status: 504 });

    let longRetryAttempts = 0;
    const longRetryAfter = semanticScholarClient({}, async () => {
      longRetryAttempts += 1;
      return jsonResponse({ message: "Too Many Requests" }, 429, { "retry-after": "60" });
    });
    await expect(longRetryAfter.probe()).rejects.toMatchObject({ status: 429 });
    expect(longRetryAttempts).toBe(1);

    let readerCancelled = false;
    const stalledBody = semanticScholarClient(
      {},
      async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"paperId":"p1"'));
        },
        cancel() {
          readerCancelled = true;
        },
      }), { status: 200 }),
      AbortSignal.timeout(5_000),
      Date.now() + 60,
    );
    await expect(stalledBody.invoke("semantic_scholar_get_paper", { paperId: "p1" })).rejects.toMatchObject({ status: 504 });
    expect(readerCancelled).toBe(true);

    const interrupted = semanticScholarClient({}, async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"paperId":'));
        controller.error(new Error("connection reset"));
      },
    }), { status: 200 }));
    await expect(interrupted.invoke("semantic_scholar_get_paper", { paperId: "p1" })).rejects.toMatchObject({ status: 502 });
  });
});
