import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  OPEN_LIBRARY_API_URL,
  OPEN_LIBRARY_METHOD,
  OPEN_LIBRARY_TOOLS,
  isCurrentOpenLibraryCatalogEntry,
  isOpenLibraryConnection,
  openLibraryClient,
  openLibraryRisk,
  type OpenLibraryRequest,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Open Library REST connector", () => {
  it("matches only host-pinned Open Library connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "open-library",
        connectionMethodKey: OPEN_LIBRARY_METHOD,
        url: OPEN_LIBRARY_API_URL,
      },
    };
    expect(isOpenLibraryConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("open-library");
    expect(isOpenLibraryConnection({
      transport: "rest_api",
      config: { ...valid.config, url: "https://evil.example" },
    })).toBe(false);
    expect(isOpenLibraryConnection({ ...valid, transport: "mcp_remote" })).toBe(false);

    expect(OPEN_LIBRARY_TOOLS).toHaveLength(7);
    for (const tool of OPEN_LIBRARY_TOOLS) {
      const risk = openLibraryRisk(tool.name);
      expect(risk).toBe("read");
      expect(tool.inputSchema).toMatchObject({ type: "object" });
      expect(isCurrentOpenLibraryCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      })).toBe(true);
    }
    expect(openLibraryRisk("open_library_nonexistent")).toBe("destructive");
  });

  it("strips Authorization, sends descriptive User-Agent, and executes probe plus all 7 tools", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; ua: string | null }> = [];
    const request: OpenLibraryRequest = async (url, init) => {
      const hdrs = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: hdrs.get("Authorization"),
        ua: hdrs.get("User-Agent"),
      });
      if (url.includes("/search/authors.json?")) {
        return jsonResponse({
          numFound: 104,
          start: 0,
          docs: [{ key: "OL79034A", name: "Frank Herbert", top_work: "Dune", work_count: 148, top_subjects: ["Sci-Fi"] }],
        });
      }
      if (url.includes("/search.json?")) {
        return jsonResponse({
          numFound: 48711,
          start: 0,
          docs: [{
            key: "/works/OL893414W",
            title: "Dune",
            author_name: ["Frank Herbert"],
            author_key: ["OL79034A"],
            first_publish_year: 1965,
            edition_count: 155,
          }],
        });
      }
      if (url.endsWith("/works/OL893414W.json")) {
        return jsonResponse({
          key: "/works/OL893414W",
          title: "Dune",
          description: { value: "Set on the desert planet Arrakis." },
          subjects: ["Science Fiction"],
        });
      }
      if (url.includes("/authors/OL79034A/works.json")) {
        return jsonResponse({
          size: 148,
          entries: [{ key: "/works/OL893414W", title: "Dune" }],
        });
      }
      if (url.endsWith("/authors/OL79034A.json")) {
        return jsonResponse({
          key: "/authors/OL79034A",
          name: "Frank Herbert",
          birth_date: "1920",
          death_date: "1986",
          bio: "American science-fiction author.",
          links: [{ title: "Official", url: "https://dunenovels.com" }],
        });
      }
      if (url.includes("/api/books?")) {
        return jsonResponse({
          "ISBN:9780441013593": {
            key: "/books/OL62694654M",
            title: "Dune",
            url: "https://openlibrary.org/books/OL62694654M/Dune",
            authors: [{ name: "Frank Herbert" }],
            publishers: [{ name: "Ace" }],
            publish_date: "2005",
            number_of_pages: 896,
          },
        });
      }
      if (url.includes("/subjects/science_fiction.json")) {
        return jsonResponse({
          key: "/subjects/science_fiction",
          name: "science fiction",
          work_count: 21344,
          works: [{
            key: "/works/OL893414W",
            title: "Dune",
            edition_count: 155,
            first_publish_year: 1965,
            authors: [{ key: "/authors/OL79034A", name: "Frank Herbert" }],
          }],
        });
      }
      return jsonResponse({ error: "Not Found" }, 404);
    };

    const client = openLibraryClient({}, request);

    expect(await client.probe()).toEqual({ ok: true, sampleNumFound: 48711 });

    expect(await client.invoke("open_library_search_books", {
      query: "dune",
      author: "Frank Herbert",
      page: 1,
      limit: 5,
      sort: "editions",
    })).toMatchObject({ numFound: 48711, docs: [{ key: "/works/OL893414W", title: "Dune" }] });

    expect(await client.invoke("open_library_search_authors", {
      query: "Frank Herbert",
      offset: 0,
      limit: 3,
    })).toMatchObject({ numFound: 104, docs: [{ key: "OL79034A", name: "Frank Herbert" }] });

    expect(await client.invoke("open_library_get_work", { workId: "OL893414W" })).toMatchObject({
      key: "/works/OL893414W",
      title: "Dune",
      description: "Set on the desert planet Arrakis.",
    });

    expect(await client.invoke("open_library_get_author", { authorId: "OL79034A" })).toMatchObject({
      key: "/authors/OL79034A",
      name: "Frank Herbert",
    });

    expect(await client.invoke("open_library_list_author_works", {
      authorId: "OL79034A",
      limit: 5,
      offset: 10,
    })).toMatchObject({ size: 148, entries: [{ key: "/works/OL893414W" }] });

    expect(await client.invoke("open_library_lookup_isbn", { isbn: "978-0-441-01359-3" })).toMatchObject({
      isbn: "9780441013593",
      title: "Dune",
      numberOfPages: 896,
    });

    expect(await client.invoke("open_library_get_subject", {
      subject: "science_fiction",
      limit: 2,
      offset: 0,
    })).toMatchObject({ name: "science fiction", workCount: 21344, works: [{ title: "Dune" }] });

    expect(calls).toHaveLength(8);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.auth).toBeNull();
      expect(call.ua).toContain("Paperclip");
    }
    expect(calls[1].url).toBe("https://openlibrary.org/search.json?q=dune&author=Frank+Herbert&page=1&limit=5&sort=editions");
    expect(calls[2].url).toBe("https://openlibrary.org/search/authors.json?q=Frank+Herbert&offset=0&limit=3");
    expect(calls[3].url).toBe("https://openlibrary.org/works/OL893414W.json");
    expect(calls[4].url).toBe("https://openlibrary.org/authors/OL79034A.json");
    expect(calls[5].url).toBe("https://openlibrary.org/authors/OL79034A/works.json?limit=5&offset=10");
    expect(calls[6].url).toBe("https://openlibrary.org/api/books?bibkeys=ISBN%3A9780441013593&format=json&jscmd=data");
    expect(calls[7].url).toBe("https://openlibrary.org/subjects/science_fiction.json?limit=2&offset=0");
  });

  it("rejects invalid and unknown-key inputs across all 7 tools without sending upstream requests", async () => {
    let calls = 0;
    const request: OpenLibraryRequest = async () => {
      calls += 1;
      return jsonResponse({});
    };
    const client = openLibraryClient({}, request);

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["open_library_search_books", {}],
      ["open_library_search_books", { query: "dune", extra: true }],
      ["open_library_search_authors", {}],
      ["open_library_search_authors", { query: "frank", extra: true }],
      ["open_library_get_work", { workId: "bad-id" }],
      ["open_library_get_work", { workId: "OL893414W", extra: true }],
      ["open_library_get_author", { authorId: "OL893414W" }],
      ["open_library_get_author", { authorId: "OL79034A", extra: true }],
      ["open_library_list_author_works", { authorId: "bad" }],
      ["open_library_list_author_works", { authorId: "OL79034A", extra: true }],
      ["open_library_lookup_isbn", { isbn: "12345" }],
      ["open_library_lookup_isbn", { isbn: "9780441013593", extra: true }],
      ["open_library_get_subject", { subject: "../bad" }],
      ["open_library_get_subject", { subject: "science_fiction", extra: true }],
    ];

    for (const [tool, input] of badCases) {
      await expect(client.invoke(tool, input)).rejects.toMatchObject({
        status: 422,
        details: { code: "open_library_arguments_invalid" },
      });
    }
    await expect(client.invoke("open_library_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "open_library_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("handles unknown ISBN, malformed lists, HTTP errors, 4 MiB cap, and active mid-flight aborts", async () => {
    const emptyIsbn = openLibraryClient({}, async () => jsonResponse({}));
    await expect(emptyIsbn.invoke("open_library_lookup_isbn", { isbn: "9780441013593" })).rejects.toMatchObject({
      status: 404,
      details: { code: "open_library_not_found" },
    });

    const nullList = openLibraryClient({}, async () => jsonResponse({ numFound: 1, docs: [null] }));
    await expect(nullList.invoke("open_library_search_books", { query: "dune" })).rejects.toMatchObject({
      status: 502,
      details: { code: "open_library_invalid_response" },
    });

    for (const [status, expectedStatus, expectedCode] of [
      [404, 404, "open_library_not_found"],
      [429, 429, "open_library_rate_limited"],
      [500, 502, "open_library_request_failed"],
    ] as const) {
      const failing = openLibraryClient({}, async () => jsonResponse({ error: "fail" }, status));
      const err = await failing.invoke("open_library_get_work", { workId: "OL893414W" }).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
    }

    const huge = openLibraryClient(
      {},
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
    await expect(huge.invoke("open_library_search_books", { query: "dune" })).rejects.toMatchObject({
      status: 502,
      details: { code: "open_library_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    const slow = openLibraryClient(
      {},
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          dispatched = true;
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
          markDispatched();
        }),
      controller.signal,
      Date.now() + 5_000,
    );
    const pending = slow.invoke("open_library_search_books", { query: "dune" });
    await dispatchedPromise;
    controller.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "open_library_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);
  });

  it("publishes hyphen-friendly ISBN JSON schema and applies default limits when omitted", async () => {
    const isbnTool = OPEN_LIBRARY_TOOLS.find((tool) => tool.name === "open_library_lookup_isbn");
    expect(isbnTool).toBeDefined();
    const isbnProp = (isbnTool!.inputSchema.properties as Record<string, { pattern?: string }>).isbn;
    expect(isbnProp?.pattern).toBeDefined();
    expect(new RegExp(isbnProp!.pattern!).test("978-0-441-01359-3")).toBe(true);
    expect(new RegExp(isbnProp!.pattern!).test("978 0 441 01359 3")).toBe(true);
    expect(new RegExp(isbnProp!.pattern!).test("9780441013593")).toBe(true);

    const urls: string[] = [];
    const client = openLibraryClient({}, async (url) => {
      urls.push(url);
      if (url.includes("/search/authors.json")) {
        return jsonResponse({ numFound: 0, start: 0, docs: [] });
      }
      if (url.includes("/search.json")) {
        return jsonResponse({ numFound: 0, start: 0, docs: [] });
      }
      if (url.includes("/works.json")) {
        return jsonResponse({ size: 0, entries: [] });
      }
      if (url.includes("/subjects/")) {
        return jsonResponse({ key: "/subjects/science_fiction", name: "Science fiction", work_count: 0, works: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await client.invoke("open_library_search_books", { query: "dune" });
    await client.invoke("open_library_search_authors", { query: "Frank Herbert" });
    await client.invoke("open_library_list_author_works", { authorId: "OL79034A" });
    await client.invoke("open_library_get_subject", { subject: "science_fiction" });

    expect(urls).toEqual([
      "https://openlibrary.org/search.json?q=dune&limit=10",
      "https://openlibrary.org/search/authors.json?q=Frank+Herbert&limit=10",
      "https://openlibrary.org/authors/OL79034A/works.json?limit=20",
      "https://openlibrary.org/subjects/science_fiction.json?limit=12",
    ]);
  });
});
