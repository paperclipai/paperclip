import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  URLBOX_API_URL,
  URLBOX_METHOD,
  URLBOX_TOOLS,
  isCurrentUrlboxCatalogEntry,
  isUrlboxConnection,
  urlboxClient,
  urlboxRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const TEST_KEY = "urlbox_secret+key=9876543210";
const SAMPLE_UUID = "11111111-2222-4333-8444-555555555555";

describe("Urlbox REST connector", () => {
  it("matches only host-pinned Urlbox connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "urlbox",
        connectionMethodKey: URLBOX_METHOD,
        url: URLBOX_API_URL,
      },
    };
    expect(isUrlboxConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("urlbox");
    expect(
      isUrlboxConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "urlbox", connectionMethodKey: URLBOX_METHOD, url: "https://evil.example.com" },
      }),
    ).toBe(false);
    expect(
      isUrlboxConnection({
        transport: "mcp_remote",
        config: { sourceTemplateKey: "urlbox", connectionMethodKey: URLBOX_METHOD, url: URLBOX_API_URL },
      }),
    ).toBe(false);

    expect(URLBOX_TOOLS.map((tool) => tool.name)).toEqual([
      "urlbox_render_sync",
      "urlbox_get_render",
      "urlbox_render_async",
    ]);

    for (const tool of URLBOX_TOOLS) {
      const risk = urlboxRisk(tool.name);
      expect(
        isCurrentUrlboxCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(urlboxRisk("urlbox_unknown")).toBe("destructive");
  });

  it("authenticates zero-cost probe and executes all 3 tools with wire POST rewrite on sync render", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const client = urlboxClient({ Authorization: `Bearer ${TEST_KEY}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, method: init.method ?? "GET", auth: headers.get("authorization"), body });

      if (url === `${URLBOX_API_URL}/v1/render/00000000-0000-0000-0000-000000000000`) {
        return jsonResponse({ renderId: "00000000-0000-0000-0000-000000000000", status: "not-found" }, 404);
      }
      if (url === `${URLBOX_API_URL}/v1/render/sync` && init.method === "POST") {
        return jsonResponse({
          renderId: SAMPLE_UUID,
          status: "succeeded",
          renderUrl: "https://renders.urlbox.com/abc.webp",
          size: 42100,
          metadata: { title: "Example Domain" },
        });
      }
      if (url === `${URLBOX_API_URL}/v1/render/${SAMPLE_UUID}` && init.method === "GET") {
        return jsonResponse({
          renderId: SAMPLE_UUID,
          status: "succeeded",
          renderUrl: "https://renders.urlbox.com/abc.webp",
          size: 42100,
        });
      }
      if (url === `${URLBOX_API_URL}/v1/render/async` && init.method === "POST") {
        return jsonResponse({
          renderId: SAMPLE_UUID,
          status: "created",
          statusUrl: `${URLBOX_API_URL}/v1/render/${SAMPLE_UUID}`,
        });
      }
      throw new Error(`Unexpected request: ${init.method} ${url}`);
    });

    expect(await client.probe()).toEqual({ ok: true });

    expect(
      await client.invoke("urlbox_render_sync", {
        url: "https://192.0.1.1/page",
        thumbWidth: 320,
        darkMode: true,
        metadata: true,
      }),
    ).toEqual({
      renderId: SAMPLE_UUID,
      status: "succeeded",
      renderUrl: "https://renders.urlbox.com/abc.webp",
      size: 42100,
      metadata: { title: "Example Domain" },
    });

    expect(await client.invoke("urlbox_get_render", { renderId: SAMPLE_UUID })).toEqual({
      renderId: SAMPLE_UUID,
      status: "succeeded",
      renderUrl: "https://renders.urlbox.com/abc.webp",
      size: 42100,
      metadata: null,
    });

    expect(await client.invoke("urlbox_render_async", { url: "https://example.com", format: "pdf", fullPage: true })).toEqual({
      renderId: SAMPLE_UUID,
      status: "created",
      statusUrl: `${URLBOX_API_URL}/v1/render/${SAMPLE_UUID}`,
    });

    expect(calls.every((call) => call.auth === `Bearer ${TEST_KEY}`)).toBe(true);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${URLBOX_API_URL}/v1/render/00000000-0000-0000-0000-000000000000`,
      `POST ${URLBOX_API_URL}/v1/render/sync`,
      `GET ${URLBOX_API_URL}/v1/render/${SAMPLE_UUID}`,
      `POST ${URLBOX_API_URL}/v1/render/async`,
    ]);
    expect(calls[1]?.body).toEqual({
      url: "https://192.0.1.1/page",
      format: "webp",
      thumb_width: 320,
      dark_mode: true,
      metadata: true,
    });
    expect(calls[3]?.body).toEqual({
      url: "https://example.com",
      format: "pdf",
      full_page: true,
    });
  });

  it("rejects private/reserved URLs, invalid UUIDs, and unknown keys with zero upstream calls", async () => {
    let calls = 0;
    const client = urlboxClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => {
      calls += 1;
      return jsonResponse({ status: "succeeded" });
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["urlbox_render_sync", { url: "http://localhost:3000" }],
      ["urlbox_render_sync", { url: "http://127.0.0.1/admin" }],
      ["urlbox_render_sync", { url: "http://198.51.100.1/test" }],
      ["urlbox_render_sync", { url: "http://[2001:db8::1]/test" }],
      ["urlbox_render_sync", { url: "https://user:pass@example.com" }],
      ["urlbox_render_sync", { url: "file:///etc/passwd" }],
      ["urlbox_render_sync", { url: "https://example.com", extra: true }],
      ["urlbox_get_render", { renderId: "." }],
      ["urlbox_get_render", { renderId: ".." }],
      ["urlbox_get_render", { renderId: "not-a-uuid" }],
      ["urlbox_get_render", { renderId: SAMPLE_UUID, extra: true }],
      ["urlbox_render_async", { url: "http://169.254.169.254/latest/meta-data" }],
      ["urlbox_render_async", { url: "https://example.com", extra: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "urlbox_arguments_invalid" },
      });
    }

    await expect(client.invoke("urlbox_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "urlbox_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("validates malformed payloads, invalid probe keys, secret redaction, 4 MiB cap, and pre-aborted vs in-flight write timeouts", async () => {
    const badKeyProbe = urlboxClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({ error: { code: "ApiKeyNotFound", message: "Api Key does not exist" } }, 400),
    );
    await expect(badKeyProbe.probe()).rejects.toMatchObject({
      status: 401,
      details: { code: "urlbox_unauthorized" },
    });

    const emptyObj = urlboxClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => jsonResponse({}));
    await expect(emptyObj.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "urlbox_invalid_response" },
    });
    await expect(emptyObj.invoke("urlbox_render_sync", { url: "https://example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "urlbox_invalid_response" },
    });
    await expect(emptyObj.invoke("urlbox_render_async", { url: "https://example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "urlbox_outcome_unknown" },
    });

    for (const makeResponse of [
      () => new Response(null, { status: 204 }),
      () => jsonResponse(null, 200),
      () => jsonResponse([], 200),
    ]) {
      const weirdWrite = urlboxClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => makeResponse());
      await expect(weirdWrite.invoke("urlbox_render_async", { url: "https://example.com" })).rejects.toMatchObject({
        status: 502,
        details: { code: "urlbox_outcome_unknown" },
      });
    }

    const leakySuccess = urlboxClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({
        renderId: SAMPLE_UUID,
        status: "succeeded",
        renderUrl: "https://renders.urlbox.com/abc.webp",
        metadata: { title: `raw ${TEST_KEY} encoded ${encodeURIComponent(TEST_KEY)}` },
      }),
    );
    const sanitized = JSON.stringify(await leakySuccess.invoke("urlbox_render_sync", { url: "https://example.com" }));
    expect(sanitized).not.toContain(TEST_KEY);
    expect(sanitized).not.toContain(encodeURIComponent(TEST_KEY));

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "urlbox_unauthorized"],
      [403, 403, "urlbox_forbidden"],
      [404, 404, "urlbox_not_found"],
      [429, 429, "urlbox_rate_limited"],
      [500, 502, "urlbox_request_failed"],
    ] as const) {
      const failing = urlboxClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
        jsonResponse({ error: { message: `Rejected ${TEST_KEY} ${encodeURIComponent(TEST_KEY)}` } }, status),
      );
      const err = await failing.invoke("urlbox_get_render", { renderId: SAMPLE_UUID }).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(TEST_KEY);
      expect(err.message).not.toContain(encodeURIComponent(TEST_KEY));
    }

    const huge = urlboxClient(
      { Authorization: `Bearer ${TEST_KEY}` },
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
    await expect(huge.invoke("urlbox_get_render", { renderId: SAMPLE_UUID })).rejects.toMatchObject({
      status: 502,
      details: { code: "urlbox_output_limit" },
    });

    const preAborted = new AbortController();
    preAborted.abort(new DOMException("timeout", "TimeoutError"));
    let preAbortedCalls = 0;
    const preAbortedClient = urlboxClient(
      { Authorization: `Bearer ${TEST_KEY}` },
      async () => {
        preAbortedCalls += 1;
        return jsonResponse({ renderId: SAMPLE_UUID, status: "created" });
      },
      preAborted.signal,
      Date.now() + 5_000,
    );
    await expect(
      preAbortedClient.invoke("urlbox_render_async", { url: "https://example.com" }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "urlbox_deadline_exceeded" },
    });
    expect(preAbortedCalls).toBe(0);

    const writeController = new AbortController();
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    let signalAborted = false;
    const slowWrite = urlboxClient(
      { Authorization: `Bearer ${TEST_KEY}` },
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
    const pendingWrite = slowWrite.invoke("urlbox_render_async", { url: "https://example.com" });
    await dispatchedPromise;
    writeController.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pendingWrite).rejects.toMatchObject({
      status: 504,
      details: { code: "urlbox_outcome_unknown" },
    });
    expect(signalAborted).toBe(true);
  });
});
