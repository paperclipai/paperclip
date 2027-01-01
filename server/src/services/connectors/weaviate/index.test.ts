import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  WEAVIATE_API_URL,
  WEAVIATE_METHOD,
  WEAVIATE_TOOLS,
  isCurrentWeaviateCatalogEntry,
  isWeaviateConnection,
  resolveWeaviateClusterBaseUrl,
  weaviateClient,
  weaviateRisk,
  type WeaviateRequest,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const TEST_HOST = "sandbox-demo.c0.us-east-1.aws.weaviate.cloud";
const TEST_ID = "11111111-1111-4111-8111-111111111111";

const sampleObject = {
  id: TEST_ID,
  class: "Article",
  properties: { title: "Hello Weaviate" },
  creationTimeUnix: 1700000000000,
  lastUpdateTimeUnix: 1700000000000,
};

describe("Weaviate Cloud REST connector", () => {
  it("matches only host-pinned Weaviate connections, validates cluster hosts, and exposes catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "weaviate",
        connectionMethodKey: WEAVIATE_METHOD,
        url: WEAVIATE_API_URL,
      },
    };
    expect(isWeaviateConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("weaviate");
    expect(isWeaviateConnection({
      transport: "rest_api",
      config: { ...valid.config, url: "https://evil.example/v1" },
    })).toBe(false);
    expect(isWeaviateConnection({ ...valid, transport: "mcp_remote" })).toBe(false);

    expect(resolveWeaviateClusterBaseUrl(TEST_HOST)).toBe(`https://${TEST_HOST}/v1`);
    expect(resolveWeaviateClusterBaseUrl(`https://${TEST_HOST}/`)).toBe(`https://${TEST_HOST}/v1`);
    for (const badHost of [
      "",
      "evil.example",
      "http://sandbox.weaviate.cloud",
      "user:pass@sandbox.weaviate.cloud",
      "sandbox.weaviate.cloud:8443",
      "sandbox.weaviate.cloud/v1",
      "weaviate.cloud",
    ]) {
      expect(() => resolveWeaviateClusterBaseUrl(badHost)).toThrow(HttpError);
    }

    expect(WEAVIATE_TOOLS).toHaveLength(7);
    let reads = 0;
    let writes = 0;
    for (const tool of WEAVIATE_TOOLS) {
      const risk = weaviateRisk(tool.name);
      if (risk === "read") reads += 1;
      if (risk === "write") writes += 1;
      expect(tool.inputSchema).toMatchObject({ type: "object" });
      expect(isCurrentWeaviateCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      })).toBe(true);
    }
    expect(reads).toBe(5);
    expect(writes).toBe(2);
    expect(weaviateRisk("weaviate_nonexistent")).toBe("destructive");
  });

  it("executes probe plus all 7 Weaviate tools against the pinned cluster host", async () => {
    const secret = "wv_secret_api_key_777";
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];

    const request: WeaviateRequest = async (url, init) => {
      const hdrs = new Headers(init.headers);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, method: init.method ?? "GET", auth: hdrs.get("Authorization"), body });
      if (url.endsWith("/meta")) {
        return jsonResponse({
          version: "1.41.4",
          hostname: "http://[::]:8080",
          license: { edition: "enterprise", status: "valid", licenseId: "lic_internal" },
          modules: { "backup-s3": { bucketName: "internal-bucket" }, "text2vec-openai": {} },
        });
      }
      if (url.endsWith("/schema") && init.method === "POST") {
        return jsonResponse({ class: "Article", description: "News", properties: [{ name: "title", dataType: ["text"] }] });
      }
      if (url.endsWith("/schema/Article")) {
        return jsonResponse({ class: "Article", properties: [{ name: "title", dataType: ["text"] }] });
      }
      if (url.endsWith("/schema")) {
        return jsonResponse({ classes: [{ class: "Article", properties: [{ name: "title", dataType: ["text"] }] }] });
      }
      if (url.endsWith("/objects") && init.method === "POST") {
        return jsonResponse(sampleObject, 200);
      }
      if (url.endsWith(`/objects/Article/${TEST_ID}`)) {
        return jsonResponse(sampleObject);
      }
      if (url.includes("/objects?")) {
        return jsonResponse({ totalResults: 1, objects: [sampleObject] });
      }
      return jsonResponse({ error: [{ message: "Not Found" }] }, 404);
    };

    const client = weaviateClient({ Authorization: `Bearer ${secret}` }, request, TEST_HOST);

    const probed = await client.probe() as Record<string, unknown>;
    expect(probed).toEqual({
      ok: true,
      version: "1.41.4",
      edition: "enterprise",
      licenseStatus: "valid",
      moduleNames: ["backup-s3", "text2vec-openai"],
    });
    expect(probed).not.toHaveProperty("hostname");
    expect(probed).not.toHaveProperty("licenseId");

    expect(await client.invoke("weaviate_get_meta", {})).toMatchObject({ version: "1.41.4" });
    expect(await client.invoke("weaviate_list_collections", {})).toMatchObject({
      collections: [{ className: "Article" }],
    });
    expect(await client.invoke("weaviate_get_collection", { className: "Article" })).toMatchObject({
      className: "Article",
    });
    expect(await client.invoke("weaviate_list_objects", {
      className: "Article",
      limit: 10,
      offset: 0,
      after: TEST_ID,
    })).toMatchObject({
      totalResults: 1,
      objects: [{ id: TEST_ID, className: "Article" }],
    });
    expect(await client.invoke("weaviate_get_object", { className: "Article", id: TEST_ID })).toMatchObject({
      id: TEST_ID,
      properties: { title: "Hello Weaviate" },
    });
    expect(await client.invoke("weaviate_create_collection", {
      className: "Article",
      description: "News",
      properties: [{ name: "title", dataType: ["text"] }],
    })).toMatchObject({ className: "Article" });
    expect(await client.invoke("weaviate_create_object", {
      className: "Article",
      properties: { title: "Hello Weaviate" },
      id: TEST_ID,
    })).toMatchObject({ id: TEST_ID });

    expect(calls).toHaveLength(8);
    for (const call of calls) {
      expect(call.auth).toBe(`Bearer ${secret}`);
    }
    expect(calls[4].url).toBe(`https://${TEST_HOST}/v1/objects?class=Article&limit=10&offset=0&after=${TEST_ID}`);
    expect(calls[5].url).toBe(`https://${TEST_HOST}/v1/objects/Article/${TEST_ID}`);
    expect(calls[6]).toMatchObject({
      url: `https://${TEST_HOST}/v1/schema`,
      method: "POST",
      body: { class: "Article", description: "News", properties: [{ name: "title", dataType: ["text"] }] },
    });
    expect(calls[7]).toMatchObject({
      url: `https://${TEST_HOST}/v1/objects`,
      method: "POST",
      body: { class: "Article", properties: { title: "Hello Weaviate" }, id: TEST_ID },
    });
  });

  it("rejects invalid and unknown-key inputs across all 7 tools without sending upstream requests", async () => {
    let calls = 0;
    const request: WeaviateRequest = async () => {
      calls += 1;
      return jsonResponse({});
    };
    const client = weaviateClient({ Authorization: "Bearer wv_key" }, request, TEST_HOST);

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["weaviate_get_meta", { extra: true }],
      ["weaviate_list_collections", { extra: true }],
      ["weaviate_get_collection", { className: "lowercase" }],
      ["weaviate_get_collection", { className: "Article", extra: true }],
      ["weaviate_list_objects", { className: "Article", limit: 0 }],
      ["weaviate_list_objects", { className: "Article", extra: true }],
      ["weaviate_get_object", { className: "Article", id: "not-a-uuid" }],
      ["weaviate_get_object", { className: "Article", id: TEST_ID, extra: true }],
      ["weaviate_create_collection", { className: "bad" }],
      ["weaviate_create_collection", { className: "Article", extra: true }],
      ["weaviate_create_object", { className: "Article" }],
      ["weaviate_create_object", { className: "Article", properties: {}, extra: true }],
    ];

    for (const [tool, input] of badCases) {
      await expect(client.invoke(tool, input)).rejects.toMatchObject({
        status: 422,
        details: { code: "weaviate_arguments_invalid" },
      });
    }
    await expect(client.invoke("weaviate_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "weaviate_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("handles malformed lists, incomplete writes, active vs pre-aborted write timeouts, redaction, and 4 MiB cap", async () => {
    const secret = "wv_secret_redact_999";

    const nullList = weaviateClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ classes: [null] }),
      TEST_HOST,
    );
    await expect(nullList.invoke("weaviate_list_collections", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "weaviate_invalid_response" },
    });

    const incompleteWrite = weaviateClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ ok: true }),
      TEST_HOST,
    );
    await expect(incompleteWrite.invoke("weaviate_create_object", {
      className: "Article",
      properties: { title: "X" },
    })).rejects.toMatchObject({
      status: 502,
      details: { code: "weaviate_outcome_unknown" },
    });

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "weaviate_unauthorized"],
      [403, 403, "weaviate_unauthorized"],
      [404, 404, "weaviate_not_found"],
      [429, 429, "weaviate_rate_limited"],
      [500, 502, "weaviate_request_failed"],
    ] as const) {
      const failing = weaviateClient(
        { Authorization: `Bearer ${secret}` },
        async () => jsonResponse({ error: [{ message: `Err ${secret}` }] }, status),
        TEST_HOST,
      );
      const err = await failing.invoke("weaviate_get_meta", {}).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(secret);
    }

    const huge = weaviateClient(
      { Authorization: `Bearer ${secret}` },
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
      TEST_HOST,
    );
    await expect(huge.invoke("weaviate_list_collections", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "weaviate_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    const slowWrite = weaviateClient(
      { Authorization: `Bearer ${secret}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          dispatched = true;
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
          markDispatched();
        }),
      TEST_HOST,
      controller.signal,
      Date.now() + 5_000,
    );
    const pending = slowWrite.invoke("weaviate_create_object", { className: "Article", properties: { title: "X" } });
    await dispatchedPromise;
    controller.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "weaviate_outcome_unknown" },
    });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);

    let preAbortedCalls = 0;
    const preAborted = new AbortController();
    preAborted.abort(new DOMException("timeout", "TimeoutError"));
    const expiredWrite = weaviateClient(
      { Authorization: `Bearer ${secret}` },
      async () => {
        preAbortedCalls += 1;
        return jsonResponse(sampleObject);
      },
      TEST_HOST,
      preAborted.signal,
      Date.now() + 5_000,
    );
    await expect(expiredWrite.invoke("weaviate_create_object", {
      className: "Article",
      properties: { title: "Never Sent" },
    })).rejects.toMatchObject({
      status: 504,
      details: { code: "weaviate_deadline_exceeded" },
    });
    expect(preAbortedCalls).toBe(0);
  });
});
