import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  COURIER_API_URL,
  COURIER_METHOD,
  COURIER_TOOLS,
  courierClient,
  courierRisk,
  isCourierConnection,
  isCurrentCourierCatalogEntry,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const TEST_KEY = "pk_prod_courier_secret_9876543210";

describe("Courier REST connector", () => {
  it("matches only host-pinned Courier connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "courier",
        connectionMethodKey: COURIER_METHOD,
        url: COURIER_API_URL,
      },
    };
    expect(isCourierConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("courier");
    expect(isCourierConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "courier", connectionMethodKey: COURIER_METHOD, url: "https://evil.example.com" },
    })).toBe(false);
    expect(isCourierConnection({
      transport: "mcp_remote",
      config: { sourceTemplateKey: "courier", connectionMethodKey: COURIER_METHOD, url: COURIER_API_URL },
    })).toBe(false);

    expect(COURIER_TOOLS.map((tool) => tool.name)).toEqual([
      "courier_list_notifications",
      "courier_list_messages",
      "courier_get_message",
      "courier_get_profile",
      "courier_list_lists",
      "courier_upsert_profile",
      "courier_send_message",
    ]);

    for (const tool of COURIER_TOOLS) {
      const risk = courierRisk(tool.name);
      expect(isCurrentCourierCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      })).toBe(true);
    }
    expect(courierRisk("courier_unknown")).toBe("destructive");
  });

  it("sends Bearer authorization and executes probe plus all 7 read and write tools", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const client = courierClient({ Authorization: `Bearer ${TEST_KEY}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      const parsedBody = typeof init.body === "string" && init.body ? JSON.parse(init.body) : null;
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: headers.get("authorization"),
        body: parsedBody,
      });

      if (url.startsWith(`${COURIER_API_URL}/notifications`)) {
        return jsonResponse({
          paging: { more: true, cursor: "cur_next_1" },
          results: [{ id: "nt_1", name: "Welcome", state: "PUBLISHED", tags: ["email"], created: 1000, updated: 2000 }],
        });
      }
      if (url.startsWith(`${COURIER_API_URL}/messages/msg_1`)) {
        return jsonResponse({ id: "msg_1", status: "DELIVERED", recipient: "user_1", notification: "nt_1", enqueued: 10, delivered: 20 });
      }
      if (url.startsWith(`${COURIER_API_URL}/messages`)) {
        return jsonResponse({
          paging: { more: false },
          results: [{ id: "msg_1", status: "DELIVERED", recipient: "user_1", notification: "nt_1" }],
        });
      }
      if (url === `${COURIER_API_URL}/profiles/user_1`) {
        if (init.method === "POST") {
          return jsonResponse({ status: "SUCCESS" });
        }
        return jsonResponse({ preferences: { categories: {} }, profile: { email: "test@example.com", name: "Test User" } });
      }
      if (url.startsWith(`${COURIER_API_URL}/lists`)) {
        return jsonResponse({
          paging: { more: false },
          items: [{ id: "list_alpha", name: "Alpha List", created: 100, updated: 200 }],
        });
      }
      if (url === `${COURIER_API_URL}/send` && init.method === "POST") {
        return jsonResponse({ requestId: "req_12345" }, 202);
      }
      throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
    });

    expect(await client.probe()).toEqual({ ok: true, notificationCount: 1 });

    expect(await client.invoke("courier_list_notifications", { cursor: "cur_0" })).toEqual({
      paging: { more: true, cursor: "cur_next_1" },
      results: [{ id: "nt_1", name: "Welcome", state: "PUBLISHED", tags: ["email"], created: 1000, updated: 2000 }],
    });

    expect(await client.invoke("courier_list_messages", {
      recipient: "user_1",
      status: "DELIVERED",
      notification: "nt_1",
      list: "list_alpha",
      cursor: "cur_m",
    })).toEqual({
      paging: { more: false, cursor: null },
      results: [{
        id: "msg_1",
        status: "DELIVERED",
        recipient: "user_1",
        notification: "nt_1",
        event: null,
        enqueued: null,
        sent: null,
        delivered: null,
        opened: null,
        clicked: null,
        error: null,
      }],
    });

    expect(await client.invoke("courier_get_message", { messageId: "msg_1" })).toMatchObject({
      id: "msg_1",
      status: "DELIVERED",
      recipient: "user_1",
      enqueued: 10,
      delivered: 20,
    });

    expect(await client.invoke("courier_get_profile", { userId: "user_1" })).toEqual({
      userId: "user_1",
      profile: { email: "test@example.com", name: "Test User" },
      preferences: { categories: {} },
    });

    expect(await client.invoke("courier_list_lists", { cursor: "cur_l", pattern: "alpha.*" })).toEqual({
      paging: { more: false, cursor: null },
      items: [{ id: "list_alpha", name: "Alpha List", created: 100, updated: 200 }],
    });

    expect(await client.invoke("courier_upsert_profile", {
      userId: "user_1",
      profile: { email: "new@example.com", name: "Updated User" },
    })).toEqual({ userId: "user_1", status: "SUCCESS" });

    expect(await client.invoke("courier_send_message", {
      to: { user_id: "user_1" },
      title: "Hello",
      body: "World",
      data: { plan: "free" },
    })).toEqual({ requestId: "req_12345" });

    expect(calls.every((call) => call.auth === `Bearer ${TEST_KEY}`)).toBe(true);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${COURIER_API_URL}/notifications`,
      `GET ${COURIER_API_URL}/notifications?cursor=cur_0`,
      `GET ${COURIER_API_URL}/messages?cursor=cur_m&recipient=user_1&status=DELIVERED&notification=nt_1&list=list_alpha`,
      `GET ${COURIER_API_URL}/messages/msg_1`,
      `GET ${COURIER_API_URL}/profiles/user_1`,
      `GET ${COURIER_API_URL}/lists?cursor=cur_l&pattern=alpha.*`,
      `POST ${COURIER_API_URL}/profiles/user_1`,
      `POST ${COURIER_API_URL}/send`,
    ]);
    expect(calls[6]?.body).toEqual({ profile: { email: "new@example.com", name: "Updated User" } });
    expect(calls[7]?.body).toEqual({
      message: {
        to: { user_id: "user_1" },
        content: { title: "Hello", body: "World" },
        data: { plan: "free" },
      },
    });
  });

  it("rejects invalid and unknown-key inputs across all 7 tools without sending upstream requests", async () => {
    let calls = 0;
    const client = courierClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => {
      calls += 1;
      return jsonResponse({});
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["courier_list_notifications", { extra: true }],
      ["courier_list_messages", { status: "BOGUS" }],
      ["courier_list_messages", { extra: true }],
      ["courier_get_message", { messageId: "../bad" }],
      ["courier_get_message", { messageId: "." }],
      ["courier_get_message", { messageId: ".." }],
      ["courier_get_message", { messageId: "msg_1", extra: true }],
      ["courier_get_profile", { userId: "" }],
      ["courier_get_profile", { userId: "." }],
      ["courier_get_profile", { userId: ".." }],
      ["courier_get_profile", { userId: "user_1", extra: true }],
      ["courier_list_lists", { extra: true }],
      ["courier_upsert_profile", { userId: "user_1", profile: {} }],
      ["courier_upsert_profile", { userId: "user_1", profile: { name: "ok" }, extra: true }],
      ["courier_send_message", { to: {} }],
      ["courier_send_message", { to: { user_id: "user_1" } }],
      ["courier_send_message", { to: { user_id: "user_1" }, title: "Only title" }],
      ["courier_send_message", { to: { user_id: "user_1" }, template: "nt_1", extra: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "courier_arguments_invalid" },
      });
    }

    await expect(client.invoke("courier_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "courier_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("validates malformed lists, redacts keys on HTTP errors, enforces 4 MiB cap, and distinguishes pre-aborted vs in-flight write timeouts", async () => {
    const badNotifications = courierClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({ paging: { more: false }, results: [null] }),
    );
    await expect(badNotifications.invoke("courier_list_notifications", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "courier_invalid_response" },
    });

    const badLists = courierClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({ paging: { more: false }, items: [{ name: "missing-id" }] }),
    );
    await expect(badLists.invoke("courier_list_lists", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "courier_invalid_response" },
    });

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "courier_unauthorized"],
      [403, 403, "courier_forbidden"],
      [404, 404, "courier_not_found"],
      [400, 422, "courier_arguments_invalid"],
      [422, 422, "courier_arguments_invalid"],
      [429, 429, "courier_rate_limited"],
      [500, 502, "courier_request_failed"],
    ] as const) {
      const failing = courierClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
        jsonResponse({ message: `Rejected Bearer ${TEST_KEY}` }, status),
      );
      const err = await failing.invoke("courier_get_profile", { userId: "user_1" }).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(TEST_KEY);
      expect(err.message).not.toContain("pk_prod_");
    }

    const huge = courierClient(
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
    await expect(huge.invoke("courier_list_notifications", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "courier_output_limit" },
    });

    const preAborted = new AbortController();
    preAborted.abort(new DOMException("timeout", "TimeoutError"));
    let preAbortedCalls = 0;
    const preAbortedClient = courierClient(
      { Authorization: `Bearer ${TEST_KEY}` },
      async () => {
        preAbortedCalls += 1;
        return jsonResponse({ requestId: "req_never" });
      },
      preAborted.signal,
      Date.now() + 5_000,
    );
    await expect(preAbortedClient.invoke("courier_send_message", {
      to: { user_id: "user_1" },
      template: "nt_1",
    })).rejects.toMatchObject({
      status: 504,
      details: { code: "courier_deadline_exceeded" },
    });
    expect(preAbortedCalls).toBe(0);

    const writeAbort = new AbortController();
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    let signalAborted = false;
    const slowWrite = courierClient(
      { Authorization: `Bearer ${TEST_KEY}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
          markDispatched();
        }),
      writeAbort.signal,
      Date.now() + 5_000,
    );
    const pendingWrite = slowWrite.invoke("courier_send_message", {
      to: { user_id: "user_1" },
      template: "nt_1",
    });
    await dispatchedPromise;
    writeAbort.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pendingWrite).rejects.toMatchObject({
      status: 504,
      details: { code: "courier_outcome_unknown" },
    });
    expect(signalAborted).toBe(true);

    const weirdSend = courierClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({ ok: true }, 202),
    );
    await expect(weirdSend.invoke("courier_send_message", {
      to: { user_id: "user_1" },
      template: "nt_1",
    })).rejects.toMatchObject({
      status: 502,
      details: { code: "courier_outcome_unknown" },
    });

    const weirdProfile = courierClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({ ok: true }, 200),
    );
    await expect(weirdProfile.invoke("courier_upsert_profile", {
      userId: "user_1",
      profile: { name: "Test" },
    })).rejects.toMatchObject({
      status: 502,
      details: { code: "courier_outcome_unknown" },
    });
  });

  it("redacts echoed API keys from successful JSON responses", async () => {
    const client = courierClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({ profile: { email: "user@example.com", note: `leaked ${TEST_KEY}` } }),
    );
    const result = await client.invoke("courier_get_profile", { userId: "user_1" });
    expect(JSON.stringify(result)).not.toContain(TEST_KEY);
  });
});
