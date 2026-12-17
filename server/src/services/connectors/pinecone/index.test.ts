import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  isCurrentPineconeCatalogEntry,
  isPineconeConnection,
  PINECONE_API_VERSION,
  PINECONE_TOOLS,
  pineconeClient,
  pineconeRisk,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Pinecone REST connector", () => {
  const apiKey = "pcsk_secret_pinecone_key_12345";
  const indexHost = "paperclip-test-udnxlpu.svc.aped-4627-b74a.pinecone.io";

  it("registers in restConnectorFor and validates risk + catalog currency", () => {
    const conn = { transport: "rest_api", config: { sourceTemplateKey: "pinecone", connectionMethodKey: "rest-api-key" } };
    expect(isPineconeConnection(conn)).toBe(true);
    expect(isPineconeConnection({ transport: "rest_api", config: { sourceTemplateKey: "pinecone", methodKey: "rest-api-key" } })).toBe(true);
    expect(isPineconeConnection({ transport: "rest_api", config: { sourceTemplateKey: "pinecone", connectionMethodKey: "oauth-mcp" } })).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("pinecone");
    expect(PINECONE_TOOLS).toHaveLength(9);

    for (const tool of PINECONE_TOOLS) {
      const risk = pineconeRisk(tool.name);
      expect(["read", "write"]).toContain(risk);
      expect(
        isCurrentPineconeCatalogEntry({
          toolName: tool.name,
          riskLevel: risk,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
        }),
      ).toBe(true);
    }
  });

  it("invokes all 9 tools with Api-Key header, no Authorization header, exact URLs, methods, bodies, and summaries", async () => {
    const seen: Array<{ url: string; method: string; body: unknown; apiKey: string | null; auth: string | null; version: string | null }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      seen.push({
        url,
        method: init.method ?? "GET",
        body,
        apiKey: headers.get("Api-Key"),
        auth: headers.get("Authorization"),
        version: headers.get("X-Pinecone-API-Version"),
      });

      if (url === "https://api.pinecone.io/indexes" && init.method === "POST") {
        return jsonResponse({ name: "new-idx", dimension: 8, metric: "cosine", host: "new-idx-abc.svc.us-east-1.pinecone.io", status: { ready: false, state: "Initializing" } });
      }
      if (url === "https://api.pinecone.io/indexes") {
        return jsonResponse({ indexes: [{ name: "paperclip-test", dimension: 8, metric: "cosine", host: indexHost, status: { ready: true, state: "Ready" } }] });
      }
      if (url === "https://api.pinecone.io/indexes/paperclip-test") {
        return jsonResponse({ name: "paperclip-test", dimension: 8, metric: "cosine", host: indexHost, status: { ready: true, state: "Ready" } });
      }
      if (url === "https://api.pinecone.io/collections") {
        return jsonResponse({ collections: [{ name: "snap-1", size: 1024, status: "Ready", dimension: 8, vector_count: 10, environment: "us-east-1" }] });
      }
      if (url === `https://${indexHost}/describe_index_stats`) {
        return jsonResponse({ dimension: 8, indexFullness: 0, totalVectorCount: 2, namespaces: { "": { vectorCount: 2 } } });
      }
      if (url === `https://${indexHost}/query`) {
        return jsonResponse({ namespace: "", matches: [{ id: "v1", score: 0.99, metadata: { tag: "demo" } }], usage: { readUnits: 1 } });
      }
      if (url.startsWith(`https://${indexHost}/vectors/fetch`)) {
        return jsonResponse({ namespace: "ns1", vectors: { v1: { id: "v1", values: [0.1, 0.2] } }, usage: { readUnits: 1 } });
      }
      if (url === `https://${indexHost}/vectors/upsert`) {
        return jsonResponse({ upsertedCount: 1 });
      }
      if (url === `https://${indexHost}/vectors/update`) {
        return jsonResponse({});
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const client = pineconeClient({ "Api-Key": apiKey }, request);
    await expect(client.probe()).resolves.toEqual({ indexCount: 1, indexes: ["paperclip-test"] });

    const indexes = await client.invoke("pinecone_list_indexes", {});
    const described = await client.invoke("pinecone_describe_index", { indexName: "paperclip-test" });
    const collections = await client.invoke("pinecone_list_collections", {});
    const stats = await client.invoke("pinecone_describe_index_stats", { indexName: "paperclip-test" });
    const query = await client.invoke("pinecone_query_vectors", { indexName: "paperclip-test", vector: [0.1, 0.2], topK: 5 });
    const fetched = await client.invoke("pinecone_fetch_vectors", { indexName: "paperclip-test", ids: ["v1", "v2"], namespace: "ns1" });
    const upserted = await client.invoke("pinecone_upsert_vectors", {
      indexName: "paperclip-test",
      namespace: "ns1",
      vectors: [{ id: "v3", values: [0.3, 0.4], metadata: { kind: "test" } }],
    });
    const updated = await client.invoke("pinecone_update_vector", {
      indexName: "paperclip-test",
      id: "v3",
      namespace: "ns1",
      setMetadata: { kind: "updated" },
    });
    const created = await client.invoke("pinecone_create_serverless_index", {
      name: "new-idx",
      dimension: 8,
      metric: "cosine",
      cloud: "aws",
      region: "us-east-1",
    });

    expect(indexes).toMatchObject({ indexes: [expect.objectContaining({ name: "paperclip-test", host: indexHost, ready: true })] });
    expect(described).toMatchObject({ name: "paperclip-test", dimension: 8, metric: "cosine", host: indexHost });
    expect(collections).toMatchObject({ collections: [expect.objectContaining({ name: "snap-1", vectorCount: 10 })] });
    expect(stats).toMatchObject({ indexName: "paperclip-test", dimension: 8, totalVectorCount: 2 });
    expect(query).toMatchObject({ indexName: "paperclip-test", matches: [expect.objectContaining({ id: "v1", score: 0.99 })] });
    expect(fetched).toMatchObject({ indexName: "paperclip-test", namespace: "ns1", vectors: { v1: { id: "v1" } } });
    expect(upserted).toEqual({ indexName: "paperclip-test", upsertedCount: 1 });
    expect(updated).toEqual({ indexName: "paperclip-test", id: "v3", updated: true });
    expect(created).toMatchObject({ name: "new-idx", dimension: 8, metric: "cosine" });

    for (const call of seen) {
      expect(call.apiKey).toBe(apiKey);
      expect(call.auth).toBeNull();
      expect(call.version).toBe(PINECONE_API_VERSION);
    }

    expect(seen.map((c) => ({ url: c.url, method: c.method, body: c.body }))).toEqual([
      { url: "https://api.pinecone.io/indexes", method: "GET", body: undefined },
      { url: "https://api.pinecone.io/indexes", method: "GET", body: undefined },
      { url: "https://api.pinecone.io/indexes/paperclip-test", method: "GET", body: undefined },
      { url: "https://api.pinecone.io/collections", method: "GET", body: undefined },
      { url: "https://api.pinecone.io/indexes/paperclip-test", method: "GET", body: undefined },
      { url: `https://${indexHost}/describe_index_stats`, method: "POST", body: {} },
      {
        url: `https://${indexHost}/query`,
        method: "POST",
        body: { topK: 5, includeValues: false, includeMetadata: true, vector: [0.1, 0.2] },
      },
      { url: `https://${indexHost}/vectors/fetch?ids=v1&ids=v2&namespace=ns1`, method: "GET", body: undefined },
      {
        url: `https://${indexHost}/vectors/upsert`,
        method: "POST",
        body: { namespace: "ns1", vectors: [{ id: "v3", values: [0.3, 0.4], metadata: { kind: "test" } }] },
      },
      {
        url: `https://${indexHost}/vectors/update`,
        method: "POST",
        body: { id: "v3", namespace: "ns1", setMetadata: { kind: "updated" } },
      },
      {
        url: "https://api.pinecone.io/indexes",
        method: "POST",
        body: { name: "new-idx", dimension: 8, metric: "cosine", spec: { serverless: { cloud: "aws", region: "us-east-1" } } },
      },
    ]);
  });

  it("rejects invalid arguments, untrusted index hosts, non-array responses, HTTP errors, 4 MiB responses, and redacts API key", async () => {
    const okClient = pineconeClient({ "Api-Key": apiKey }, vi.fn(async () => jsonResponse({ indexes: [] })));
    await expect(okClient.invoke("pinecone_describe_index", { indexName: "../bad" })).rejects.toMatchObject({ status: 422 });
    await expect(okClient.invoke("pinecone_query_vectors", { indexName: "paperclip-test", topK: 5 })).rejects.toMatchObject({ status: 422 });
    await expect(okClient.invoke("pinecone_update_vector", { indexName: "paperclip-test", id: "v1" })).rejects.toMatchObject({ status: 422 });
    await expect(okClient.invoke("pinecone_unknown", {})).rejects.toMatchObject({ status: 404 });

    const ssrfClient = pineconeClient(
      { "Api-Key": apiKey },
      vi.fn(async () => jsonResponse({ name: "evil", host: "169.254.169.254" })),
    );
    await expect(ssrfClient.invoke("pinecone_describe_index_stats", { indexName: "evil" })).rejects.toMatchObject({ status: 502 });

    const badListClient = pineconeClient({ "Api-Key": apiKey }, vi.fn(async () => jsonResponse({ indexes: "oops" })));
    await expect(badListClient.invoke("pinecone_list_indexes", {})).rejects.toMatchObject({ status: 502 });

    const deniedClient = pineconeClient({ "Api-Key": apiKey }, vi.fn(async () => new Response("nope", { status: 401 })));
    await expect(deniedClient.probe()).rejects.toMatchObject({ status: 401 });

    const hugeClient = pineconeClient(
      { "Api-Key": apiKey },
      vi.fn(async (url: string) => {
        if (url.includes("/indexes/paperclip-test")) return jsonResponse({ name: "paperclip-test", host: indexHost });
        return new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    await expect(hugeClient.invoke("pinecone_query_vectors", { indexName: "paperclip-test", vector: [0.1], topK: 5 })).rejects.toThrow(/4 MiB/);

    const leakClient = pineconeClient(
      { "Api-Key": apiKey },
      vi.fn(async () => jsonResponse({ indexes: [{ name: `leak-${apiKey}`, host: indexHost }] })),
    );
    const leaked = JSON.stringify(await leakClient.invoke("pinecone_list_indexes", {}));
    expect(leaked).not.toContain(apiKey);
    expect(leaked).toContain("[REDACTED]");
  });
});
