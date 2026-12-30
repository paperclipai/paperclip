import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  URLSCAN_DEFAULT_URL,
  URLSCAN_METHOD,
  URLSCAN_TOOLS,
  isCurrentUrlscanCatalogEntry,
  urlscanClient,
  urlscanRisk,
} from "./index.js";

const API_KEY = "urlscan_secret_key_test_99887766";
const HEADERS = { Authorization: `Bearer ${API_KEY}` };
const TEST_UUID = "01a2700a-b7c0-77b9-871a-95fd903ec8b0";

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("urlscan.io Track B REST connector", () => {
  it("matches restConnectorFor and exposes 3 valid tools with accurate risk and catalog hashes", () => {
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "urlscan", url: URLSCAN_DEFAULT_URL, connectionMethodKey: URLSCAN_METHOD },
    })?.sourceTemplateKey).toBe("urlscan");
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "urlscan", url: `${URLSCAN_DEFAULT_URL}/`, connectionMethodKey: URLSCAN_METHOD },
    })?.sourceTemplateKey).toBe("urlscan");
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "urlscan", url: "https://example.com", connectionMethodKey: URLSCAN_METHOD },
    })).toBeUndefined();

    expect(URLSCAN_TOOLS).toHaveLength(3);
    const readTools = new Set(["urlscan_search", "urlscan_get_result"]);
    for (const tool of URLSCAN_TOOLS) {
      const expectedRisk = readTools.has(tool.name) ? "read" : "write";
      expect(urlscanRisk(tool.name)).toBe(expectedRisk);
      expect(tool.inputSchema.type).toBe("object");
      expect(isCurrentUrlscanCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, expectedRisk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: expectedRisk,
      })).toBe(true);
      expect(isCurrentUrlscanCatalogEntry({
        toolName: tool.name,
        versionHash: "stale",
        schemaHash: null,
        riskLevel: expectedRisk,
      })).toBe(false);
    }
    expect(urlscanRisk("unknown_tool")).toBe("write");
  });

  it("executes probe and all 3 tools with API-Key header, stripped Authorization, exact URLs, and redaction", async () => {
    const calls: Array<{ method: string; url: string; apiKeyHeader: string | null; authHeader: string | null; body: unknown }> = [];
    const client = urlscanClient(HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      calls.push({
        method: init.method ?? "GET",
        url,
        apiKeyHeader: h.get("api-key"),
        authHeader: h.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v1/search/") {
        const isPage2 = parsed.searchParams.get("search_after") === "1700000000000,cursor_1";
        return jsonResponse({
          total: 10,
          has_more: !isPage2,
          results: [{
            sort: isPage2 ? [1699999999000, "cursor_2"] : [1700000000000, "cursor_1"],
            task: { uuid: TEST_UUID, url: "https://paperclip.ing/", domain: "paperclip.ing", apexDomain: "paperclip.ing", visibility: "public", time: "2026-12-13T10:00:00Z" },
            page: { status: 200, country: "US", ip: "1.2.3.4", server: "cloudflare", title: `Paperclip ${API_KEY}` },
            result: `https://urlscan.io/api/v1/result/${TEST_UUID}/`,
          }],
        });
      }
      if (parsed.pathname === `/api/v1/result/${TEST_UUID}/`) {
        return jsonResponse({
          task: { uuid: TEST_UUID, url: "https://example.com/", domain: "example.com", visibility: "public", time: "2026-12-13T15:34:00Z", screenshotURL: "https://urlscan.io/screenshots/test.png" },
          page: { url: "https://example.com/", domain: "example.com", ip: "93.184.216.34", country: "US", status: 200, title: "Example Domain" },
          verdicts: { overall: { score: 0, malicious: false, categories: [], tags: [] } },
          stats: { uniqIPs: 1, uniqCountries: 1, securePercentage: 100 },
        });
      }
      if (parsed.pathname === "/api/v1/scan/" && init.method === "POST") {
        return jsonResponse({ uuid: TEST_UUID, url: "https://example.com", visibility: "unlisted", message: "Submission successful" });
      }
      return jsonResponse({}, 404);
    });

    expect(await client.probe()).toEqual({ ok: true, sampleCount: 1 });

    const search = await client.invoke("urlscan_search", { q: "domain:paperclip.ing", size: 5 }) as {
      total: number;
      hasMore: boolean;
      nextSearchAfter: string | null;
      results: Array<{ title: string }>;
    };
    expect(search.total).toBe(10);
    expect(search.hasMore).toBe(true);
    expect(search.nextSearchAfter).toBe("1700000000000,cursor_1");
    expect(search.results[0]?.title).not.toContain(API_KEY);

    const searchPage2 = await client.invoke("urlscan_search", {
      q: "domain:paperclip.ing",
      size: 5,
      searchAfter: search.nextSearchAfter!,
    }) as { hasMore: boolean; nextSearchAfter: string | null };
    expect(searchPage2.hasMore).toBe(false);
    expect(searchPage2.nextSearchAfter).toBeNull();

    const res = await client.invoke("urlscan_get_result", { uuid: TEST_UUID }) as { uuid: string; page: { title: string } };
    expect(res.uuid).toBe(TEST_UUID);
    expect(res.page.title).toBe("Example Domain");

    const submitted = await client.invoke("urlscan_submit_scan", { url: "https://192.0.1.1/", visibility: "unlisted", tags: ["qa"] }) as { uuid: string };
    expect(submitted.uuid).toBe(TEST_UUID);

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${URLSCAN_DEFAULT_URL}/search/?q=domain%3Aexample.com&size=1`,
      `GET ${URLSCAN_DEFAULT_URL}/search/?q=domain%3Apaperclip.ing&size=5`,
      `GET ${URLSCAN_DEFAULT_URL}/search/?q=domain%3Apaperclip.ing&size=5&search_after=1700000000000%2Ccursor_1`,
      `GET ${URLSCAN_DEFAULT_URL}/result/${TEST_UUID}/`,
      `POST ${URLSCAN_DEFAULT_URL}/scan/`,
    ]);
    for (const c of calls) {
      expect(c.apiKeyHeader).toBe(API_KEY);
      expect(c.authHeader).toBeNull();
    }
    expect(calls[4]?.body).toEqual({ url: "https://192.0.1.1/", visibility: "unlisted", tags: ["qa"] });
  });

  it("rejects invalid/private/traversal inputs with zero calls and enforces error, 4 MiB, and write-timeout invariants", async () => {
    let calls = 0;
    const guardClient = urlscanClient(HEADERS, async () => {
      calls += 1;
      return jsonResponse({});
    });

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["urlscan_search", { q: "" }],
      ["urlscan_search", { q: "domain:example.com", size: 101 }],
      ["urlscan_search", { q: "domain:example.com", extra: true }],
      ["urlscan_get_result", { uuid: "not-a-uuid" }],
      ["urlscan_get_result", { uuid: "../etc/passwd" }],
      ["urlscan_submit_scan", { url: "http://127.0.0.1/admin" }],
      ["urlscan_submit_scan", { url: "http://169.254.169.254/latest/meta-data" }],
      ["urlscan_submit_scan", { url: "http://198.51.100.1/" }],
      ["urlscan_submit_scan", { url: "http://[2001:db8::1]/" }],
      ["urlscan_submit_scan", { url: "http://[::1]/" }],
      ["urlscan_submit_scan", { url: "https://user:pass@example.com/" }],
      ["urlscan_submit_scan", { url: "file:///etc/passwd" }],
    ];
    for (const [tool, params] of badCases) {
      await expect(guardClient.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "urlscan_invalid_arguments" },
      });
    }
    expect(calls).toBe(0);

    const nullListClient = urlscanClient(HEADERS, async () => jsonResponse({ results: [null] }));
    await expect(nullListClient.invoke("urlscan_search", { q: "domain:example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "urlscan_invalid_response" },
    });

    const emptyClient = urlscanClient(HEADERS, async () => jsonResponse({}));
    await expect(emptyClient.invoke("urlscan_get_result", { uuid: TEST_UUID })).rejects.toMatchObject({
      status: 502,
      details: { code: "urlscan_invalid_response" },
    });
    await expect(emptyClient.invoke("urlscan_submit_scan", { url: "https://example.com" })).rejects.toMatchObject({
      status: 504,
      details: { code: "urlscan_outcome_unknown" },
    });

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "urlscan_auth_failed"],
      [403, 403, "urlscan_auth_failed"],
      [404, 404, "urlscan_not_found"],
      [429, 429, "urlscan_rate_limited"],
      [500, 502, "urlscan_request_failed"],
    ] as const) {
      const errClient = urlscanClient(HEADERS, async () => jsonResponse({ message: `err ${API_KEY}` }, status));
      await errClient.invoke("urlscan_get_result", { uuid: TEST_UUID }).then(
        () => { throw new Error("expected rejection"); },
        (err: { status: number; message: string; details?: { code?: string } }) => {
          expect(err.status).toBe(expectedStatus);
          expect(err.details?.code).toBe(expectedCode);
          expect(err.message).not.toContain(API_KEY);
        },
      );
    }

    const hugeClient = urlscanClient(HEADERS, async () =>
      new Response(Buffer.alloc(4 * 1024 * 1024 + 32, 0x61), { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(hugeClient.invoke("urlscan_search", { q: "domain:example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "urlscan_output_limit" },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    let preDispatched = 0;
    const preClient = urlscanClient(HEADERS, async () => {
      preDispatched += 1;
      return jsonResponse({ uuid: TEST_UUID });
    }, preAborted.signal);
    await expect(preClient.invoke("urlscan_submit_scan", { url: "https://example.com" })).rejects.toMatchObject({
      status: 504,
      details: { code: "urlscan_deadline_exceeded" },
    });
    expect(preDispatched).toBe(0);

    const activeAbort = new AbortController();
    const activeClient = urlscanClient(HEADERS, async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        activeAbort.abort();
      }),
    activeAbort.signal);
    await expect(activeClient.invoke("urlscan_submit_scan", { url: "https://example.com" })).rejects.toMatchObject({
      status: 504,
      details: { code: "urlscan_outcome_unknown" },
    });

    const netFailClient = urlscanClient(HEADERS, async () => {
      throw new TypeError("fetch failed");
    });
    await netFailClient.invoke("urlscan_search", { q: "domain:example.com" }).then(
      () => { throw new Error("expected rejection"); },
      (err: { message: string }) => {
        expect(err.message).not.toContain("duplicate submissions");
      },
    );
    await netFailClient.invoke("urlscan_submit_scan", { url: "https://example.com" }).then(
      () => { throw new Error("expected rejection"); },
      (err: { message: string }) => {
        expect(err.message).toContain("duplicate submissions");
      },
    );
  });
});
