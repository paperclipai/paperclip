import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  NTFY_API_URL,
  NTFY_METHOD,
  NTFY_TOOLS,
  isCurrentNtfyCatalogEntry,
  isNtfyConnection,
  ntfyClient,
  ntfyRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ntfy REST connector", () => {
  it("matches only host-pinned ntfy connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "ntfy",
        connectionMethodKey: NTFY_METHOD,
        url: NTFY_API_URL,
      },
    };
    expect(isNtfyConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("ntfy");
    expect(
      isNtfyConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "ntfy", connectionMethodKey: NTFY_METHOD, url: "https://evil.example.com" },
      }),
    ).toBe(false);
    expect(
      isNtfyConnection({
        transport: "mcp_remote",
        config: { sourceTemplateKey: "ntfy", connectionMethodKey: NTFY_METHOD, url: NTFY_API_URL },
      }),
    ).toBe(false);

    expect(NTFY_TOOLS.map((tool) => tool.name)).toEqual([
      "ntfy_check_health",
      "ntfy_poll_messages",
      "ntfy_publish_message",
    ]);

    for (const tool of NTFY_TOOLS) {
      const risk = ntfyRisk(tool.name);
      expect(
        isCurrentNtfyCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(ntfyRisk("ntfy_unknown")).toBe("destructive");
  });

  it("strips Authorization, executes probe and all 3 tools, and paginates NDJSON poll results", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const client = ntfyClient({}, async (url, init) => {
      const headers = new Headers(init.headers);
      const parsedBody = typeof init.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, method: init.method ?? "GET", auth: headers.get("authorization"), body: parsedBody });

      if (url === `${NTFY_API_URL}/v1/health`) {
        return jsonResponse({ healthy: true, role: "active" });
      }
      if (url.startsWith(`${NTFY_API_URL}/alerts-prod/json?`)) {
        const ndjson = [
          JSON.stringify({ id: "m1", time: 1700000001, expires: 1700043201, event: "message", topic: "alerts-prod", title: "First", message: "Body 1", priority: 3, tags: ["warning"] }),
          JSON.stringify({ id: "m2", time: 1700000002, expires: 1700043202, event: "message", topic: "alerts-prod", title: "Second", message: "Body 2", priority: 5, tags: ["rotating_light"], click: "https://example.com/run/2" }),
          JSON.stringify({ id: "k1", time: 1700000003, event: "keepalive", topic: "alerts-prod" }),
        ].join("\n");
        return new Response(ndjson, { status: 200, headers: { "content-type": "application/x-ndjson" } });
      }
      if (url === `${NTFY_API_URL}/empty-topic/json?poll=1&since=all`) {
        return new Response("", { status: 200, headers: { "content-type": "application/x-ndjson" } });
      }
      if (url === `${NTFY_API_URL}/` && init.method === "POST") {
        return jsonResponse({
          id: "pub123",
          time: 1700000010,
          expires: 1700043210,
          event: "message",
          topic: "alerts-prod",
          title: "Deploy Complete",
          message: "v2.4.1 rolled out",
          priority: 4,
          tags: ["rocket"],
          click: "https://example.com/deploys/241",
        });
      }
      throw new Error(`Unexpected request: ${init.method} ${url}`);
    });

    expect(await client.probe()).toEqual({ ok: true, healthy: true, role: "active" });
    expect(await client.invoke("ntfy_check_health", {})).toEqual({ healthy: true, role: "active" });

    expect(
      await client.invoke("ntfy_poll_messages", {
        topic: "alerts-prod",
        since: "1h",
        limit: 1,
        offset: 0,
        title: "First",
        tags: "warning",
        priority: "high,urgent",
      }),
    ).toEqual({
      topic: "alerts-prod",
      since: "1h",
      totalCount: 2,
      hasMore: true,
      nextOffset: 1,
      messages: [
        {
          id: "m1",
          time: 1700000001,
          expires: 1700043201,
          event: "message",
          topic: "alerts-prod",
          title: "First",
          message: "Body 1",
          priority: 3,
          tags: ["warning"],
          click: null,
        },
      ],
    });

    expect(await client.invoke("ntfy_poll_messages", { topic: "alerts-prod", limit: 1, offset: 1 })).toEqual({
      topic: "alerts-prod",
      since: "all",
      totalCount: 2,
      hasMore: false,
      nextOffset: null,
      messages: [
        {
          id: "m2",
          time: 1700000002,
          expires: 1700043202,
          event: "message",
          topic: "alerts-prod",
          title: "Second",
          message: "Body 2",
          priority: 5,
          tags: ["rotating_light"],
          click: "https://example.com/run/2",
        },
      ],
    });

    expect(await client.invoke("ntfy_poll_messages", { topic: "empty-topic" })).toEqual({
      topic: "empty-topic",
      since: "all",
      totalCount: 0,
      hasMore: false,
      nextOffset: null,
      messages: [],
    });

    expect(
      await client.invoke("ntfy_publish_message", {
        topic: "alerts-prod",
        message: "v2.4.1 rolled out",
        title: "Deploy Complete",
        priority: 4,
        tags: ["rocket"],
        click: "https://example.com/deploys/241",
        markdown: true,
      }),
    ).toEqual({
      id: "pub123",
      time: 1700000010,
      expires: 1700043210,
      event: "message",
      topic: "alerts-prod",
      title: "Deploy Complete",
      message: "v2.4.1 rolled out",
      priority: 4,
      tags: ["rocket"],
      click: "https://example.com/deploys/241",
    });

    expect(calls.every((call) => call.auth === null)).toBe(true);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${NTFY_API_URL}/v1/health`,
      `GET ${NTFY_API_URL}/v1/health`,
      `GET ${NTFY_API_URL}/alerts-prod/json?poll=1&since=1h&title=First&tags=warning&priority=high%2Curgent`,
      `GET ${NTFY_API_URL}/alerts-prod/json?poll=1&since=all`,
      `GET ${NTFY_API_URL}/empty-topic/json?poll=1&since=all`,
      `POST ${NTFY_API_URL}/`,
    ]);
    expect(calls[5]?.body).toEqual({
      topic: "alerts-prod",
      message: "v2.4.1 rolled out",
      title: "Deploy Complete",
      priority: 4,
      tags: ["rocket"],
      click: "https://example.com/deploys/241",
      markdown: true,
    });
  });

  it("rejects invalid and unknown-key arguments across all 3 tools with zero upstream calls", async () => {
    let calls = 0;
    const client = ntfyClient({}, async () => {
      calls += 1;
      return jsonResponse({ healthy: true });
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["ntfy_check_health", { extra: true }],
      ["ntfy_poll_messages", { topic: "." }],
      ["ntfy_poll_messages", { topic: ".." }],
      ["ntfy_poll_messages", { topic: "bad/topic" }],
      ["ntfy_poll_messages", { topic: "alerts-prod", limit: 0 }],
      ["ntfy_poll_messages", { topic: "alerts-prod", offset: -1 }],
      ["ntfy_poll_messages", { topic: "alerts-prod", priority: "invalid" }],
      ["ntfy_poll_messages", { topic: "alerts-prod", extra: true }],
      ["ntfy_publish_message", { topic: "..", message: "hello" }],
      ["ntfy_publish_message", { topic: "alerts-prod", message: "" }],
      ["ntfy_publish_message", { topic: "alerts-prod", message: "hello", priority: 6 }],
      ["ntfy_publish_message", { topic: "alerts-prod", message: "hello", click: "javascript:alert(1)" }],
      ["ntfy_publish_message", { topic: "alerts-prod", message: "hello", extra: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "ntfy_arguments_invalid" },
      });
    }

    await expect(client.invoke("ntfy_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "ntfy_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("validates malformed payloads, HTTP errors, 4 MiB output cap, and pre-aborted vs in-flight write timeouts", async () => {
    const emptyObj = ntfyClient({}, async () => jsonResponse({}));
    await expect(emptyObj.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "ntfy_invalid_response" },
    });
    await expect(emptyObj.invoke("ntfy_check_health", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "ntfy_invalid_response" },
    });
    await expect(emptyObj.invoke("ntfy_publish_message", { topic: "alerts", message: "hi" })).rejects.toMatchObject({
      status: 502,
      details: { code: "ntfy_outcome_unknown" },
    });

    const malformedNdjson = ntfyClient({}, async () => new Response("null\n", { status: 200 }));
    await expect(malformedNdjson.invoke("ntfy_poll_messages", { topic: "alerts" })).rejects.toMatchObject({
      status: 502,
      details: { code: "ntfy_invalid_response" },
    });

    const badJsonLine = ntfyClient({}, async () => new Response("{broken\n", { status: 200 }));
    await expect(badJsonLine.invoke("ntfy_poll_messages", { topic: "alerts" })).rejects.toMatchObject({
      status: 502,
      details: { code: "ntfy_invalid_response" },
    });

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "ntfy_unauthorized"],
      [403, 403, "ntfy_forbidden"],
      [404, 404, "ntfy_not_found"],
      [429, 429, "ntfy_rate_limited"],
      [500, 502, "ntfy_request_failed"],
    ] as const) {
      const failing = ntfyClient({}, async () => jsonResponse({ error: "fail" }, status));
      const err = await failing.invoke("ntfy_check_health", {}).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
    }

    const hugePoll = ntfyClient(
      {},
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 64));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "application/x-ndjson" } },
        ),
    );
    await expect(hugePoll.invoke("ntfy_poll_messages", { topic: "alerts" })).rejects.toMatchObject({
      status: 502,
      details: { code: "ntfy_output_limit" },
    });

    const preAborted = new AbortController();
    preAborted.abort(new DOMException("timeout", "TimeoutError"));
    let preAbortedCalls = 0;
    const preAbortedClient = ntfyClient(
      {},
      async () => {
        preAbortedCalls += 1;
        return jsonResponse({ id: "x", topic: "alerts" });
      },
      preAborted.signal,
      Date.now() + 5_000,
    );
    await expect(
      preAbortedClient.invoke("ntfy_publish_message", { topic: "alerts", message: "hello" }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "ntfy_deadline_exceeded" },
    });
    expect(preAbortedCalls).toBe(0);

    const writeController = new AbortController();
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    let signalAborted = false;
    const slowWrite = ntfyClient(
      {},
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
          markDispatched();
        }),
      writeController.signal,
      Date.now() + 5_000,
    );
    const pendingWrite = slowWrite.invoke("ntfy_publish_message", { topic: "alerts", message: "hello" });
    await dispatchedPromise;
    writeController.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pendingWrite).rejects.toMatchObject({
      status: 504,
      details: { code: "ntfy_outcome_unknown" },
    });
    expect(signalAborted).toBe(true);
  });
});
