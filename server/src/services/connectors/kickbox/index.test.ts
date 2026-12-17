import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  KICKBOX_API_URL,
  KICKBOX_METHOD,
  KICKBOX_OPEN_API_URL,
  KICKBOX_TOOLS,
  isCurrentKickboxCatalogEntry,
  isKickboxConnection,
  kickboxClient,
  kickboxRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

const TEST_KEY = "test_kickbox_secret+key=9876543210";

describe("Kickbox REST connector", () => {
  it("matches only host-pinned Kickbox connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "kickbox",
        connectionMethodKey: KICKBOX_METHOD,
        url: KICKBOX_API_URL,
      },
    };
    expect(isKickboxConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("kickbox");
    expect(isKickboxConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "kickbox", connectionMethodKey: KICKBOX_METHOD, url: "https://evil.example.com" },
    })).toBe(false);
    expect(isKickboxConnection({
      transport: "mcp_remote",
      config: { sourceTemplateKey: "kickbox", connectionMethodKey: KICKBOX_METHOD, url: KICKBOX_API_URL },
    })).toBe(false);

    expect(KICKBOX_TOOLS.map((tool) => tool.name)).toEqual([
      "kickbox_verify_email",
      "kickbox_check_batch_status",
      "kickbox_check_disposable_domain",
    ]);

    for (const tool of KICKBOX_TOOLS) {
      const risk = kickboxRisk(tool.name);
      expect(isCurrentKickboxCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      })).toBe(true);
    }
    expect(kickboxRisk("kickbox_unknown")).toBe("destructive");
  });

  it("strips Authorization, sends apikey query param on api.kickbox.com, omits apikey on open.kickbox.com, and executes probe plus all 3 tools", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const client = kickboxClient({ Authorization: `Bearer ${TEST_KEY}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({ url, auth: headers.get("authorization") });

      if (url.startsWith(`${KICKBOX_API_URL}/v2/verify?`)) {
        const parsed = new URL(url);
        const email = parsed.searchParams.get("email");
        if (!email) {
          return jsonResponse({ message: "No email address defined", success: false }, 400);
        }
        return jsonResponse({
          success: true,
          result: "deliverable",
          reason: "accepted_email",
          role: false,
          free: false,
          disposable: false,
          accept_all: false,
          did_you_mean: null,
          sendex: 0.99,
          email,
          user: email.split("@")[0],
          domain: email.split("@")[1],
        }, 200, { "x-kickbox-balance": "1337" });
      }
      if (url.startsWith(`${KICKBOX_API_URL}/v2/verify-batch/42?`)) {
        return jsonResponse({
          success: true,
          id: 42,
          name: "Q4 List",
          status: "completed",
          created_at: "2026-12-13T15:00:00Z",
          stats: { deliverable: 10, undeliverable: 1, risky: 2, unknown: 0, total: 13 },
        });
      }
      if (url === `${KICKBOX_OPEN_API_URL}/v1/disposable/mailinator.com`) {
        return jsonResponse({ disposable: true });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    expect(await client.probe()).toEqual({ ok: true });

    expect(await client.invoke("kickbox_verify_email", { email: "alice@example.com", timeoutMs: 8000 })).toEqual({
      email: "alice@example.com",
      result: "deliverable",
      reason: "accepted_email",
      role: false,
      free: false,
      disposable: false,
      acceptAll: false,
      didYouMean: null,
      sendex: 0.99,
      user: "alice",
      domain: "example.com",
      balance: 1337,
    });

    expect(await client.invoke("kickbox_check_batch_status", { batchId: 42 })).toEqual({
      id: 42,
      name: "Q4 List",
      status: "completed",
      createdAt: "2026-12-13T15:00:00Z",
      stats: { deliverable: 10, undeliverable: 1, risky: 2, unknown: 0, total: 13 },
    });

    expect(await client.invoke("kickbox_check_disposable_domain", { domain: "Mailinator.com" })).toEqual({
      domain: "mailinator.com",
      disposable: true,
    });

    const encodedKey = encodeURIComponent(TEST_KEY);
    expect(calls.every((call) => call.auth === null)).toBe(true);
    expect(calls.map((call) => call.url)).toEqual([
      `${KICKBOX_API_URL}/v2/verify?apikey=${encodedKey}`,
      `${KICKBOX_API_URL}/v2/verify?email=alice%40example.com&timeout=8000&apikey=${encodedKey}`,
      `${KICKBOX_API_URL}/v2/verify-batch/42?apikey=${encodedKey}`,
      `${KICKBOX_OPEN_API_URL}/v1/disposable/mailinator.com`,
    ]);
  });

  it("rejects invalid and unknown-key inputs across all 3 tools without sending upstream requests", async () => {
    let calls = 0;
    const client = kickboxClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => {
      calls += 1;
      return jsonResponse({ success: true });
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["kickbox_verify_email", { email: "not-an-email" }],
      ["kickbox_verify_email", { email: "alice@example.com", timeoutMs: 500 }],
      ["kickbox_verify_email", { email: "alice@example.com", extra: true }],
      ["kickbox_check_batch_status", { batchId: 0 }],
      ["kickbox_check_batch_status", { batchId: -1 }],
      ["kickbox_check_batch_status", { batchId: 42, extra: true }],
      ["kickbox_check_disposable_domain", { domain: ".." }],
      ["kickbox_check_disposable_domain", { domain: "http://mailinator.com" }],
      ["kickbox_check_disposable_domain", { domain: "mailinator.com", extra: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "kickbox_arguments_invalid" },
      });
    }

    await expect(client.invoke("kickbox_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "kickbox_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("validates malformed payloads, redacts raw and encoded keys in outputs and errors, enforces 4 MiB cap, and handles active mid-flight aborts", async () => {
    const emptyObj = kickboxClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => jsonResponse({}));
    await expect(emptyObj.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "kickbox_invalid_response" },
    });
    await expect(emptyObj.invoke("kickbox_verify_email", { email: "alice@example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "kickbox_invalid_response" },
    });

    const invalidProbeKey = kickboxClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({ success: false, code: "FORBIDDEN", message: "Invalid API key" }, 403),
    );
    await expect(invalidProbeKey.probe()).rejects.toMatchObject({
      status: 403,
      details: { code: "kickbox_forbidden" },
    });

    const missingFields = kickboxClient({ Authorization: `Bearer ${TEST_KEY}` }, async (url) => {
      if (url.startsWith(`${KICKBOX_API_URL}/v2/verify?`)) {
        return jsonResponse({
          success: true,
          result: "unknown",
          email: "alice@example.com",
          role: "false",
          free: 1,
        });
      }
      return jsonResponse({
        success: true,
        id: 42,
        status: "processing",
        stats: { deliverable: "10", total: 10 },
      });
    });
    expect(await missingFields.invoke("kickbox_verify_email", { email: "alice@example.com" })).toEqual({
      email: "alice@example.com",
      result: "unknown",
      reason: null,
      role: null,
      free: null,
      disposable: null,
      acceptAll: null,
      didYouMean: null,
      sendex: null,
      user: null,
      domain: null,
      balance: null,
    });
    expect(await missingFields.invoke("kickbox_check_batch_status", { batchId: 42 })).toEqual({
      id: 42,
      name: null,
      status: "processing",
      createdAt: null,
      stats: {
        deliverable: null,
        undeliverable: null,
        risky: null,
        unknown: null,
        total: 10,
      },
    });

    const leakySuccess = kickboxClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({
        success: true,
        result: "deliverable",
        reason: `raw ${TEST_KEY} encoded ${encodeURIComponent(TEST_KEY)}`,
        email: "alice@example.com",
      }),
    );
    const sanitized = JSON.stringify(await leakySuccess.invoke("kickbox_verify_email", { email: "alice@example.com" }));
    expect(sanitized).not.toContain(TEST_KEY);
    expect(sanitized).not.toContain(encodeURIComponent(TEST_KEY));
    expect(sanitized).not.toContain("test_kickbox_");

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "kickbox_unauthorized"],
      [403, 403, "kickbox_forbidden"],
      [404, 404, "kickbox_not_found"],
      [429, 429, "kickbox_rate_limited"],
      [500, 502, "kickbox_request_failed"],
    ] as const) {
      const failing = kickboxClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
        jsonResponse({ message: `Rejected apikey=${encodeURIComponent(TEST_KEY)} (${TEST_KEY})` }, status),
      );
      const err = await failing.invoke("kickbox_verify_email", { email: "alice@example.com" }).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(TEST_KEY);
      expect(err.message).not.toContain(encodeURIComponent(TEST_KEY));
    }

    const huge = kickboxClient(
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
    await expect(huge.invoke("kickbox_verify_email", { email: "alice@example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "kickbox_output_limit" },
    });

    const controller = new AbortController();
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    let signalAborted = false;
    const slow = kickboxClient(
      { Authorization: `Bearer ${TEST_KEY}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
          markDispatched();
        }),
      controller.signal,
      Date.now() + 5_000,
    );
    const pending = slow.invoke("kickbox_verify_email", { email: "alice@example.com" });
    await dispatchedPromise;
    controller.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "kickbox_deadline_exceeded" },
    });
    expect(signalAborted).toBe(true);
  });
});
