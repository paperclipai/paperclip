import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  MEILISEARCH_DEFAULT_URL,
  MEILISEARCH_METHOD,
  MEILISEARCH_TOOLS,
  isCurrentMeilisearchCatalogEntry,
  meilisearchClient,
  meilisearchRisk,
  resolveMeilisearchBaseUrl,
} from "./index.js";

const SECRET = "meilisearch_secret_key_for_unit_tests_123";
const AUTH_HEADERS = { Authorization: `Bearer ${SECRET}` };
const HOST = "ms-243aee1eb067-57343.nyc.meilisearch.io";
const BASE = `https://${HOST}`;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Meilisearch Track B REST connector", () => {
  it("registers in restConnectorFor, pins hosts to *.meilisearch.io, and exposes valid tool contracts", () => {
    const connector = restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "meilisearch", connectionMethodKey: MEILISEARCH_METHOD, url: MEILISEARCH_DEFAULT_URL, methodConfig: { projectHost: HOST } },
    });
    expect(connector?.sourceTemplateKey).toBe("meilisearch");
    expect(connector?.tools).toHaveLength(8);

    expect(resolveMeilisearchBaseUrl(HOST)).toBe(BASE);
    expect(resolveMeilisearchBaseUrl(`https://${HOST}/`)).toBe(BASE);
    for (const badHost of ["", "evil.example.com", "http://ms-1.nyc.meilisearch.io", `https://user:pass@${HOST}`, `https://${HOST}:7700`, `https://${HOST}/v1`, "169.254.169.254"]) {
      expect(() => resolveMeilisearchBaseUrl(badHost)).toThrow(/meilisearch\.io/i);
    }

    const expectedRisk: Record<string, "read" | "write"> = {
      meilisearch_get_version: "read",
      meilisearch_list_indexes: "read",
      meilisearch_get_index_stats: "read",
      meilisearch_list_documents: "read",
      meilisearch_search: "read",
      meilisearch_list_tasks: "read",
      meilisearch_create_index: "write",
      meilisearch_add_documents: "write",
    };
    for (const tool of MEILISEARCH_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(meilisearchRisk(tool.name)).toBe(expectedRisk[tool.name]);
      expect(isCurrentMeilisearchCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, meilisearchRisk(tool.name)),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: meilisearchRisk(tool.name),
      })).toBe(true);
    }
    expect(meilisearchRisk("meilisearch_unknown")).toBe("destructive");
  });

  it("exercises probe and all 8 tools with exact URLs, methods, bodies, and secret redaction", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const client = meilisearchClient(AUTH_HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      const method = init.method ?? "GET";
      calls.push({ url, method, auth: h.get("Authorization"), body: init.body ? JSON.parse(String(init.body)) : undefined });

      if (url === `${BASE}/version`) return jsonResponse({ pkgVersion: "1.60.0", commitSha: `sha_${SECRET}`, commitDate: "2026-01-01" });
      if (url.startsWith(`${BASE}/indexes`) && method === "GET" && !url.includes("/paperclip_test")) {
        return jsonResponse({ offset: 0, limit: 5, total: 1, results: [{ uid: "paperclip_test", primaryKey: "id" }] });
      }
      if (url === `${BASE}/indexes/paperclip_test/stats`) {
        return jsonResponse({ numberOfDocuments: 1, isIndexing: false, fieldDistribution: { id: 1, title: 1 } });
      }
      if (url.startsWith(`${BASE}/indexes/paperclip_test/documents`) && method === "GET") {
        return jsonResponse({ offset: 0, limit: 5, total: 1, results: [{ id: 1, title: "Paperclip Test Document" }] });
      }
      if (url === `${BASE}/indexes/paperclip_test/search` && method === "POST") {
        return jsonResponse({ hits: [{ id: 1, title: "Paperclip Test Document" }], query: "Paperclip", processingTimeMs: 1, estimatedTotalHits: 1 });
      }
      if (url.startsWith(`${BASE}/tasks`)) {
        return jsonResponse({ total: 1, limit: 3, results: [{ uid: 0, indexUid: "paperclip_test", status: "succeeded", type: "documentAdditionOrUpdate" }] });
      }
      if (url === `${BASE}/indexes` && method === "POST") {
        return jsonResponse({ taskUid: 10, indexUid: "new_idx", status: "enqueued", type: "indexCreation" }, 202);
      }
      if (url.startsWith(`${BASE}/indexes/paperclip_test/documents`) && method === "POST") {
        return jsonResponse({ taskUid: 11, indexUid: "paperclip_test", status: "enqueued", type: "documentAdditionOrUpdate" }, 202);
      }
      return jsonResponse({ message: "not found" }, 404);
    }, HOST);

    const probed = await client.probe() as { commitSha: string };
    expect(probed.commitSha).not.toContain(SECRET);
    expect(probed.commitSha).toContain("[REDACTED]");

    expect(await client.invoke("meilisearch_get_version", {})).toMatchObject({ pkgVersion: "1.60.0" });
    expect(await client.invoke("meilisearch_list_indexes", { offset: 0, limit: 5 })).toMatchObject({ results: [{ uid: "paperclip_test" }] });
    expect(await client.invoke("meilisearch_get_index_stats", { indexUid: "paperclip_test" })).toMatchObject({ numberOfDocuments: 1 });
    expect(await client.invoke("meilisearch_list_documents", { indexUid: "paperclip_test", limit: 5, fields: ["id", "title"] })).toMatchObject({ results: [{ id: 1 }] });
    expect(await client.invoke("meilisearch_search", { indexUid: "paperclip_test", q: "Paperclip", limit: 5 })).toMatchObject({ hits: [{ id: 1 }] });
    expect(await client.invoke("meilisearch_list_tasks", { limit: 3, indexUids: ["paperclip_test"], statuses: ["succeeded"] })).toMatchObject({ results: [{ uid: 0 }] });
    expect(await client.invoke("meilisearch_create_index", { uid: "new_idx", primaryKey: "id" })).toMatchObject({ taskUid: 10 });
    expect(await client.invoke("meilisearch_add_documents", { indexUid: "paperclip_test", documents: [{ id: 2, title: "Doc 2" }], primaryKey: "id" })).toMatchObject({ taskUid: 11 });

    expect(calls).toHaveLength(9);
    for (const c of calls) {
      expect(c.auth).toBe(`Bearer ${SECRET}`);
    }
    expect(calls[4]?.url).toBe(`${BASE}/indexes/paperclip_test/documents?offset=0&limit=5&fields=id%2Ctitle`.replace("offset=0&", ""));
    expect(calls[5]).toMatchObject({ url: `${BASE}/indexes/paperclip_test/search`, method: "POST", body: { q: "Paperclip", limit: 5 } });
    expect(calls[6]?.url).toBe(`${BASE}/tasks?limit=3&indexUids=paperclip_test&statuses=succeeded`);
    expect(calls[7]).toMatchObject({ url: `${BASE}/indexes`, method: "POST", body: { uid: "new_idx", primaryKey: "id" } });
    expect(calls[8]).toMatchObject({ url: `${BASE}/indexes/paperclip_test/documents?primaryKey=id`, method: "POST", body: [{ id: 2, title: "Doc 2" }] });
  });

  it("rejects invalid inputs with 0 upstream calls, malformed lists, HTTP errors, pre-aborted vs active write timeouts, and 4 MiB cap", async () => {
    expect(() => meilisearchClient({}, async () => jsonResponse({}), HOST)).toThrow(/Reconnect Meilisearch/);

    let upstreamCalls = 0;
    const client = meilisearchClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse({ message: `bad ${SECRET}` }, 401);
    }, HOST);

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["meilisearch_get_version", { extra: 1 }],
      ["meilisearch_list_indexes", { limit: 0 }],
      ["meilisearch_get_index_stats", { indexUid: "../evil" }],
      ["meilisearch_list_documents", { indexUid: "paperclip_test", fields: [] }],
      ["meilisearch_search", { indexUid: "paperclip_test", q: "a", extra: true }],
      ["meilisearch_list_tasks", { statuses: ["bogus"] }],
      ["meilisearch_create_index", { uid: "bad/uid" }],
      ["meilisearch_add_documents", { indexUid: "paperclip_test", documents: [] }],
    ];
    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({ status: 422 });
    }
    expect(upstreamCalls).toBe(0);
    await expect(client.probe()).rejects.toMatchObject({ status: 401 });

    const badList = meilisearchClient(AUTH_HEADERS, async () => jsonResponse({ results: [null] }, 200), HOST);
    await expect(badList.invoke("meilisearch_list_indexes", {})).rejects.toMatchObject({ status: 502, details: { code: "meilisearch_invalid_response" } });

    const unconfirmedWrite = meilisearchClient(AUTH_HEADERS, async () => jsonResponse({ ok: true }, 202), HOST);
    await expect(unconfirmedWrite.invoke("meilisearch_create_index", { uid: "x" })).rejects.toMatchObject({ status: 502, details: { code: "meilisearch_outcome_unknown" } });

    const oversized = meilisearchClient(AUTH_HEADERS, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 1024), { status: 200, headers: { "Content-Type": "application/json" } }),
    HOST);
    await expect(oversized.invoke("meilisearch_search", { indexUid: "paperclip_test", q: "big" })).rejects.toMatchObject({
      status: 502,
      details: { code: "meilisearch_output_limit" },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortDispatched = 0;
    const preAbortClient = meilisearchClient(AUTH_HEADERS, async () => {
      preAbortDispatched++;
      return jsonResponse({ taskUid: 1 }, 202);
    }, HOST, preAborted.signal);
    await expect(preAbortClient.invoke("meilisearch_create_index", { uid: "x" })).rejects.toMatchObject({
      status: 504,
      details: { code: "meilisearch_deadline_exceeded" },
    });
    expect(preAbortDispatched).toBe(0);

    const activeAbort = new AbortController();
    const activeClient = meilisearchClient(AUTH_HEADERS, async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        activeAbort.abort();
      }),
    HOST, activeAbort.signal);
    await expect(activeClient.invoke("meilisearch_create_index", { uid: "x" })).rejects.toMatchObject({
      status: 504,
      details: { code: "meilisearch_outcome_unknown" },
    });

    const netFailClient = meilisearchClient(AUTH_HEADERS, async () => {
      throw new TypeError("fetch failed");
    }, HOST);
    await netFailClient.invoke("meilisearch_search", { indexUid: "paperclip_test", q: "Paperclip" }).then(
      () => { throw new Error("expected rejection"); },
      (err: { message: string }) => {
        expect(err.message).not.toContain("/tasks");
        expect(err.message).not.toContain("duplicate writes");
      },
    );
    await netFailClient.invoke("meilisearch_create_index", { uid: "x" }).then(
      () => { throw new Error("expected rejection"); },
      (err: { message: string }) => {
        expect(err.message).toContain("/tasks");
      },
    );
  });
});
