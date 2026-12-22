import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  HYGRAPH_TOOLS,
  hygraphClient,
  hygraphRisk,
  isCurrentHygraphCatalogEntry,
  isHygraphConnection,
} from "./index.js";

const ENDPOINT = "https://us-west-2.cdn.hygraph.com/content/cmxi1ck6o093a06uzvb2siqie/master";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Hygraph REST/GraphQL connector", () => {
  it("registers in REST_CONNECTORS and matches rest-api-key connections", () => {
    const connection = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "hygraph",
        connectionMethodKey: "rest-api-key",
        methodConfig: { contentEndpoint: ENDPOINT },
      },
    };
    expect(isHygraphConnection(connection)).toBe(true);
    expect(restConnectorFor(connection)?.sourceTemplateKey).toBe("hygraph");
    expect(HYGRAPH_TOOLS).toHaveLength(5);
    expect(hygraphRisk("hygraph_mutate")).toBe("destructive");
    for (const tool of HYGRAPH_TOOLS) {
      const riskLevel = hygraphRisk(tool.name);
      expect(["read", "destructive"]).toContain(riskLevel);
      expect(tool.inputSchema.type).toBe("object");
      expect(
        isCurrentHygraphCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(
      isCurrentHygraphCatalogEntry({
        toolName: "hygraph_unknown",
        versionHash: "bad",
        schemaHash: "bad",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("dispatches probe and all 5 tools with exact URL, POST body, and Bearer auth", async () => {
    const calls: Array<{
      url: string;
      method: string;
      authorization: string | null;
      body: Record<string, unknown> | null;
    }> = [];

    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      calls.push({
        url,
        method: init.method ?? "GET",
        authorization: headers.get("authorization"),
        body,
      });
      const q = String(body?.query ?? "");
      if (q.includes("__schema")) {
        return jsonResponse({
          data: {
            __schema: {
              queryType: { name: "Query", fields: [{ name: "articles" }, { name: "assets" }] },
              mutationType: { fields: [{ name: "createArticle" }] },
            },
          },
        });
      }
      if (q.includes("ListAssets")) return jsonResponse({ data: { assets: [{ id: "asset_1", fileName: "hero.png" }] } });
      if (q.includes("GetAsset")) return jsonResponse({ data: { asset: { id: "asset_1", fileName: "hero.png" } } });
      if (q.startsWith("mutation")) return jsonResponse({ data: { createArticle: { id: "art_99" } } });
      return jsonResponse({ data: { articles: [{ id: "cmm3ji26201nz07vx98g099i9", title: "The Physics of Fast" }] } });
    };

    const client = hygraphClient({ Authorization: "Bearer hg_secret_pat_123" }, request, ENDPOINT);

    await expect(client.probe()).resolves.toEqual({ status: "ok", endpoint: ENDPOINT, queryFieldCount: 2 });
    await expect(client.invoke("hygraph_introspect_schema", {})).resolves.toMatchObject({
      queryFieldCount: 2,
      mutationFieldCount: 1,
    });
    await expect(
      client.invoke("hygraph_query", { query: "{ articles(first: 2) { id title } }" }),
    ).resolves.toMatchObject({ data: { articles: [{ title: "The Physics of Fast" }] } });
    await expect(client.invoke("hygraph_list_assets", { first: 10, stage: "PUBLISHED" })).resolves.toMatchObject({
      count: 1,
    });
    await expect(client.invoke("hygraph_get_asset", { id: "asset_1" })).resolves.toMatchObject({
      asset: { id: "asset_1" },
    });
    await expect(
      client.invoke("hygraph_mutate", { mutation: 'mutation { createArticle(data: { title: "Draft" }) { id } }' }),
    ).resolves.toMatchObject({ data: { createArticle: { id: "art_99" } } });

    expect(calls).toHaveLength(6);
    for (const call of calls) {
      expect(call.url).toBe(ENDPOINT);
      expect(call.method).toBe("POST");
      expect(call.authorization).toBe("Bearer hg_secret_pat_123");
    }
  });

  it("rejects missing credentials, non-hygraph endpoints, mutations in hygraph_query, queries in hygraph_mutate, and unknown tools", async () => {
    expect(() => hygraphClient({}, fetch, ENDPOINT)).toThrow(/missing/i);
    expect(() => hygraphClient({ Authorization: "Bearer hg_pat" }, fetch, "https://evil.example.com/graphql")).toThrow(
      /endpoint/i,
    );

    const client = hygraphClient({ Authorization: "Bearer hg_pat" }, async () => jsonResponse({ data: {} }), ENDPOINT);

    await expect(
      client.invoke("hygraph_query", { query: "mutation { deleteArticle(where: { id: \"1\" }) { id } }" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("hygraph_query", {
        query: 'query Q { assets(where: { fileName: "#" }) { id } }\nmutation M { deleteAsset(where: { id: "1" }) { id } }',
        operationName: "M",
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("hygraph_query", {
        query: "{ articles { id } }",
        variables: { huge: "x".repeat(4 * 1024 * 1024 + 64) },
      }),
    ).rejects.toMatchObject({ status: 413, details: { code: "hygraph_input_too_large" } });
    await expect(
      client.invoke("hygraph_mutate", { mutation: "{ articles { id } }" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("hygraph_get_asset", { id: "../bad" })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("hygraph_list_assets", { extra: true })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("hygraph_nonexistent", {})).rejects.toMatchObject({ status: 404 });
  });

  it("handles HTTP errors, GraphQL errors, empty mutation data, redaction, 4 MiB limit, and mid-flight cancellation", async () => {
    const secret = "hg_super_secret_77";

    const unauth = hygraphClient(
      { Authorization: `Bearer ${secret}` },
      async () => new Response(`denied ${secret}`, { status: 401 }),
      ENDPOINT,
    );
    await expect(unauth.probe()).rejects.toSatisfy((err: { status?: number; message?: string }) => {
      return err.status === 401 && !String(err.message).includes(secret);
    });

    const leakInQuery = hygraphClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ data: { note: `echo ${secret}` } }),
      ENDPOINT,
    );
    const out = await leakInQuery.invoke("hygraph_query", { query: "{ articles { id } }" });
    expect(JSON.stringify(out)).not.toContain(secret);

    const emptyMutation = hygraphClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ data: {} }),
      ENDPOINT,
    );
    await expect(
      emptyMutation.invoke("hygraph_mutate", { mutation: 'mutation { createArticle(data: { title: "x" }) { id } }' }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "hygraph_outcome_unknown" },
    });

    const mutationGqlErr = hygraphClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ errors: [{ message: `failed ${secret}` }] }),
      ENDPOINT,
    );
    await expect(
      mutationGqlErr.invoke("hygraph_mutate", { mutation: 'mutation { createArticle(data: { title: "x" }) { id } }' }),
    ).rejects.toSatisfy((err: { status?: number; message?: string; details?: { code?: string } }) => {
      return (
        err.status === 502 &&
        err.details?.code === "hygraph_outcome_unknown" &&
        !String(err.message).includes(secret)
      );
    });

    const overLimit = hygraphClient(
      { Authorization: `Bearer ${secret}` },
      async () => new Response("x".repeat(4 * 1024 * 1024 + 10), { status: 200 }),
      ENDPOINT,
    );
    await expect(overLimit.invoke("hygraph_query", { query: "{ articles { id } }" })).rejects.toMatchObject({
      status: 502,
      details: { code: "hygraph_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let fetchSignalAborted = false;
    const inFlight = hygraphClient(
      { Authorization: `Bearer ${secret}` },
      async (_url, init) => {
        dispatched = true;
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            fetchSignalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
          controller.abort();
        });
      },
      ENDPOINT,
      controller.signal,
      Date.now() + 5_000,
    );
    await expect(inFlight.invoke("hygraph_query", { query: "{ articles { id } }" })).rejects.toMatchObject({
      status: 504,
      details: { code: "hygraph_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(fetchSignalAborted).toBe(true);
  });
});
