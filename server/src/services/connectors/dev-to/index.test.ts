import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  DEV_TO_API_KEY_METHOD,
  DEV_TO_API_URL,
  DEV_TO_PUBLIC_METHOD,
  DEV_TO_TOOLS,
  devToClient,
  devToRisk,
  isCurrentDevToCatalogEntry,
  isDevToConnection,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

describe("DEV.to REST connector", () => {
  it("registers in REST_CONNECTORS and matches both rest-public and rest-api-key connections", () => {
    const publicConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "dev-to", connectionMethodKey: DEV_TO_PUBLIC_METHOD, url: DEV_TO_API_URL },
    };
    const keyConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "dev-to", connectionMethodKey: DEV_TO_API_KEY_METHOD, url: `${DEV_TO_API_URL}/` },
    };
    expect(isDevToConnection(publicConn)).toBe(true);
    expect(isDevToConnection(keyConn)).toBe(true);
    expect(restConnectorFor(publicConn)?.sourceTemplateKey).toBe("dev-to");
    expect(restConnectorFor(keyConn)?.sourceTemplateKey).toBe("dev-to");
    expect(restConnectorFor({ transport: "mcp", config: { sourceTemplateKey: "dev-to" } })).toBeUndefined();
    expect(
      isDevToConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "dev-to", connectionMethodKey: "oauth", url: DEV_TO_API_URL },
      }),
    ).toBe(false);

    expect(DEV_TO_TOOLS).toHaveLength(6);
    for (const tool of DEV_TO_TOOLS) {
      expect(devToRisk(tool.name)).toBe("read");
      expect(
        isCurrentDevToCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, "read"),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(true);
      expect(
        isCurrentDevToCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(false);
    }
    expect(devToRisk("dev_to_unknown")).toBe("destructive");
  });

  it("dispatches probe and all 6 read tools with exact URLs, query params, and optional api-key header", async () => {
    const calls: Array<{ url: string; method: string; apiKey: string | null }> = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      calls.push({ url, method: init.method ?? "GET", apiKey: headers.get("api-key") });
      if (url.includes("/articles/5234801")) return jsonResponse({ id: 5234801, title: "TS" });
      if (url.includes("/articles?")) return jsonResponse([{ id: 5234801, title: "TS" }]);
      if (url.includes("/tags?")) return jsonResponse([{ id: 307, name: "ai" }]);
      if (url.includes("/users/by_username?")) return jsonResponse({ id: 1, username: "ben" });
      if (url.includes("/comments?")) return jsonResponse([{ id_code: "3oleo" }]);
      if (url.includes("/podcast_episodes?")) return jsonResponse([{ id: 82680, title: "CodeNewbie" }]);
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const publicClient = devToClient({}, request);
    await expect(publicClient.probe()).resolves.toEqual({ ok: true, sampleTags: 1 });
    await expect(
      publicClient.invoke("dev_to_list_articles", {
        tag: "TypeScript",
        username: "ben",
        state: "rising",
        top: 7,
        page: 2,
        perPage: 5,
      }),
    ).resolves.toMatchObject({ count: 1, page: 2, perPage: 5 });

    const authedClient = devToClient({ "api-key": "secret-devto-key" }, request);
    await expect(authedClient.invoke("dev_to_get_article", { articleId: "5234801" })).resolves.toMatchObject({
      id: 5234801,
    });
    await expect(publicClient.invoke("dev_to_list_tags", { page: 1, perPage: 20 })).resolves.toMatchObject({
      count: 1,
    });
    await expect(publicClient.invoke("dev_to_get_user", { username: "ben" })).resolves.toMatchObject({
      username: "ben",
    });
    await expect(publicClient.invoke("dev_to_list_article_comments", { articleId: "5234801" })).resolves.toMatchObject({
      articleId: "5234801",
      count: 1,
    });
    await expect(
      publicClient.invoke("dev_to_list_podcast_episodes", { username: "codenewbiepod", page: 1, perPage: 5 }),
    ).resolves.toMatchObject({ count: 1 });

    expect(calls).toEqual([
      { url: "https://dev.to/api/tags?page=1&per_page=1", method: "GET", apiKey: null },
      {
        url: "https://dev.to/api/articles?tag=typescript&username=ben&state=rising&top=7&page=2&per_page=5",
        method: "GET",
        apiKey: null,
      },
      { url: "https://dev.to/api/articles/5234801", method: "GET", apiKey: "secret-devto-key" },
      { url: "https://dev.to/api/tags?page=1&per_page=20", method: "GET", apiKey: null },
      { url: "https://dev.to/api/users/by_username?url=ben", method: "GET", apiKey: null },
      { url: "https://dev.to/api/comments?a_id=5234801", method: "GET", apiKey: null },
      { url: "https://dev.to/api/podcast_episodes?username=codenewbiepod&page=1&per_page=5", method: "GET", apiKey: null },
    ]);
  });

  it("rejects invalid inputs, unknown keys, path traversal, unknown tools, and invalid api-key headers", async () => {
    const client = devToClient({}, async () => jsonResponse([]));
    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["dev_to_list_articles", { extra: 1 }],
      ["dev_to_list_articles", { tag: "../etc/passwd" }],
      ["dev_to_list_articles", { state: "bad" }],
      ["dev_to_list_articles", { perPage: 99 }],
      ["dev_to_get_article", { articleId: "../123" }],
      ["dev_to_get_article", { articleId: "abc" }],
      ["dev_to_get_user", { username: "ben/admin" }],
      ["dev_to_list_article_comments", { articleId: "" }],
      ["dev_to_list_tags", { perPage: 0 }],
      ["dev_to_list_podcast_episodes", { username: "../bad" }],
    ];
    for (const [tool, args] of invalidCases) {
      await expect(client.invoke(tool, args)).rejects.toMatchObject({ status: 400, details: { code: "dev_to_invalid_input" } });
    }
    await expect(client.invoke("dev_to_delete_all", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "dev_to_unknown_tool" },
    });
    expect(() => devToClient({ "api-key": "bad\r\nkey" }, async () => jsonResponse([]))).toThrow(/invalid characters/i);
  });

  it("handles HTTP errors, cancels error bodies, redacts api-key, and guards non-array/non-object payloads", async () => {
    const secret = "devto-secret-token-777";
    let errBodyCancelled = false;
    const errStream = new ReadableStream<Uint8Array>({
      cancel() {
        errBodyCancelled = true;
      },
    });
    const client401 = devToClient({ "api-key": secret }, async () => new Response(errStream, { status: 401 }));
    await expect(client401.invoke("dev_to_list_tags", {})).rejects.toMatchObject({
      status: 401,
      details: { code: "dev_to_auth_failed" },
    });
    expect(errBodyCancelled).toBe(true);

    const clientRedaction = devToClient({ "api-key": secret }, async () =>
      jsonResponse({ id: 1, note: `leaked ${secret}` }),
    );
    const sanitized = await clientRedaction.invoke("dev_to_get_article", { articleId: "1" });
    expect(JSON.stringify(sanitized)).not.toContain(secret);

    const client404 = devToClient({}, async () => new Response("nope", { status: 404 }));
    await expect(client404.invoke("dev_to_get_article", { articleId: "1" })).rejects.toMatchObject({
      status: 404,
      details: { code: "dev_to_not_found" },
    });

    const client429 = devToClient({}, async () => new Response("slow down", { status: 429 }));
    await expect(client429.invoke("dev_to_list_articles", {})).rejects.toMatchObject({
      status: 429,
      details: { code: "dev_to_rate_limited" },
    });

    const clientNonArray = devToClient({}, async () => jsonResponse({ not: "array" }));
    await expect(clientNonArray.invoke("dev_to_list_articles", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "dev_to_invalid_response" },
    });

    const clientNonObject = devToClient({}, async () => jsonResponse(["unexpected"]));
    await expect(clientNonObject.invoke("dev_to_get_user", { username: "ben" })).rejects.toMatchObject({
      status: 502,
      details: { code: "dev_to_invalid_response" },
    });
  });

  it("enforces 4 MiB response limit, deadlineAt, AbortSignal, and cancels stalled response streams", async () => {
    let declaredCancelled = false;
    const declaredStream = new ReadableStream<Uint8Array>({
      cancel() {
        declaredCancelled = true;
      },
    });
    const overDeclared = devToClient({}, async () =>
      new Response(declaredStream, {
        status: 200,
        headers: { "content-length": String(5 * 1024 * 1024) },
      }),
    );
    await expect(overDeclared.invoke("dev_to_list_tags", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "dev_to_output_limit" },
    });
    expect(declaredCancelled).toBe(true);

    const expired = devToClient({}, async () => jsonResponse([]), new AbortController().signal, Date.now() - 10);
    await expect(expired.invoke("dev_to_list_tags", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "dev_to_deadline_exceeded" },
    });

    let stalledCancelled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {});
      },
      cancel() {
        stalledCancelled = true;
      },
    });
    const stalledClient = devToClient(
      {},
      async () => new Response(stalledStream, { status: 200 }),
      AbortSignal.timeout(10_000),
      Date.now() + 40,
    );
    await expect(stalledClient.invoke("dev_to_list_tags", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "dev_to_deadline_exceeded" },
    });
    expect(stalledCancelled).toBe(true);

    // Caller AbortSignal aborts mid-stream before deadline after partial JSON chunk was buffered
    let abortCancelled = false;
    const callerAbort = new AbortController();
    let emitCount = 0;
    const partialStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (emitCount === 0) {
          emitCount += 1;
          controller.enqueue(new TextEncoder().encode("[]"));
          return;
        }
        setTimeout(() => callerAbort.abort(), 15);
        return new Promise(() => {});
      },
      cancel() {
        abortCancelled = true;
      },
    });
    const abortedClient = devToClient(
      {},
      async () => new Response(partialStream, { status: 200 }),
      callerAbort.signal,
      Date.now() + 10_000,
    );
    await expect(abortedClient.invoke("dev_to_list_tags", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "dev_to_deadline_exceeded" },
    });
    expect(abortCancelled).toBe(true);

    // Streaming body without content-length exceeding 4 MiB triggers dev_to_output_limit and cancels stream
    let oversizedCancelled = false;
    let chunkIndex = 0;
    const oneMiB = new Uint8Array(1024 * 1024);
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunkIndex < 10) {
          chunkIndex += 1;
          controller.enqueue(oneMiB);
        } else {
          controller.close();
        }
      },
      cancel() {
        oversizedCancelled = true;
      },
    });
    const overStreamClient = devToClient({}, async () => new Response(oversizedStream, { status: 200 }));
    await expect(overStreamClient.invoke("dev_to_list_tags", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "dev_to_output_limit" },
    });
    expect(oversizedCancelled).toBe(true);
  });
});
