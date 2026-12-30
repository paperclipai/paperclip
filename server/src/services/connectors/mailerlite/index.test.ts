import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  MAILERLITE_API_URL,
  MAILERLITE_METHOD,
  MAILERLITE_TOOLS,
  isCurrentMailerLiteCatalogEntry,
  isMailerLiteConnection,
  mailerLiteClient,
  mailerLiteRisk,
} from "./index.js";

const TEST_TOKEN = "test-mailerlite-token-secret-0001";
const AUTH_HEADERS = { Authorization: `Bearer ${TEST_TOKEN}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: status === 204 ? {} : { "content-type": "application/json" },
  });
}

describe("MailerLite REST connector", () => {
  it("registers in REST_CONNECTORS and matches mailerlite connections", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "mailerlite",
        connectionMethodKey: MAILERLITE_METHOD,
        url: MAILERLITE_API_URL,
      },
    };
    const legacyConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "mailerlite",
        methodKey: MAILERLITE_METHOD,
        url: `${MAILERLITE_API_URL}/`,
      },
    };
    const wrongConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "mailerlite",
        connectionMethodKey: "mcp",
        url: MAILERLITE_API_URL,
      },
    };

    expect(isMailerLiteConnection(conn)).toBe(true);
    expect(isMailerLiteConnection(legacyConn)).toBe(true);
    expect(isMailerLiteConnection(wrongConn)).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("mailerlite");
    expect(restConnectorFor(legacyConn)?.sourceTemplateKey).toBe("mailerlite");
    expect(restConnectorFor(wrongConn)).toBeUndefined();
    expect(MAILERLITE_TOOLS).toHaveLength(10);
    expect(mailerLiteRisk("mailerlite_list_subscribers")).toBe("read");
    expect(mailerLiteRisk("mailerlite_upsert_subscriber")).toBe("write");
    expect(mailerLiteRisk("mailerlite_create_group")).toBe("write");
    expect(mailerLiteRisk("mailerlite_assign_subscriber_to_group")).toBe("write");
    expect(mailerLiteRisk("mailerlite_unassign_subscriber_from_group")).toBe("write");
    expect(mailerLiteRisk("mailerlite_unknown")).toBe("destructive");
    expect(isCurrentMailerLiteCatalogEntry({
      toolName: "mailerlite_list_groups",
      versionHash: "stale",
      schemaHash: "stale",
      riskLevel: "read",
    })).toBe(false);
  });

  it("enforces Bearer auth, probes /groups, and redacts token from responses", async () => {
    expect(() => mailerLiteClient({}, async () => jsonResponse({}))).toThrow(/Reconnect MailerLite/i);

    const calls: Array<{ url: string; method?: string; auth?: string }> = [];
    const client = mailerLiteClient(AUTH_HEADERS, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({ url, method: init.method, auth: headers.get("authorization") ?? undefined });
      if (url.includes("/subscribers/123")) {
        return jsonResponse({ data: { id: "123", email: "a@example.com", note: TEST_TOKEN } });
      }
      return jsonResponse({ data: [{ id: "1", name: "Group A" }] });
    });

    await expect(client.probe()).resolves.toEqual({ status: "ok", groupSampleCount: 1 });
    expect(calls[0]).toEqual({
      url: "https://connect.mailerlite.com/api/groups?limit=1",
      method: "GET",
      auth: `Bearer ${TEST_TOKEN}`,
    });

    const sub = await client.invoke("mailerlite_get_subscriber", { subscriberIdOrEmail: "123" }) as Record<string, unknown>;
    expect(JSON.stringify(sub)).not.toContain(TEST_TOKEN);
  });

  it("invokes all 10 tools with exact URLs, methods, and payloads", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const client = mailerLiteClient(AUTH_HEADERS, async (url, init) => {
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method: init.method ?? "GET", body });
      if (url.endsWith("/subscribers/123/groups/456") && init.method === "POST") {
        return jsonResponse({ data: { id: "456", name: "VIP" } });
      }
      if (url.endsWith("/subscribers/123/groups/456") && init.method === "DELETE") {
        return jsonResponse(null, 204);
      }
      if (url.endsWith("/subscribers") && init.method === "POST") {
        return jsonResponse({ data: { id: "123", email: "ada@example.com" } });
      }
      if (url.includes("/subscribers?")) {
        return jsonResponse({ data: [{ id: "123", email: "ada@example.com" }], meta: { per_page: 10 } });
      }
      if (url.includes("/subscribers/ada%40example.com")) {
        return jsonResponse({ data: { id: "123", email: "ada@example.com" } });
      }
      if (url.endsWith("/groups") && init.method === "POST") {
        return jsonResponse({ data: { id: "456", name: "Beta" } });
      }
      if (url.includes("/groups?")) {
        return jsonResponse({ data: [{ id: "456", name: "Beta" }], meta: { total: 1 } });
      }
      if (url.includes("/campaigns?")) {
        return jsonResponse({ data: [{ id: "c1", name: "Launch" }], meta: { total: 1 } });
      }
      if (url.includes("/fields?")) {
        return jsonResponse({ data: [{ id: "5", key: "city", type: "text" }], meta: { total: 1 } });
      }
      if (url.includes("/automations?")) {
        return jsonResponse({ data: [{ id: "a1", name: "Welcome", enabled: true }], meta: { total: 1 } });
      }
      return jsonResponse({}, 404);
    });

    await expect(client.invoke("mailerlite_list_subscribers", { limit: 10, cursor: "cur_1", status: "active" })).resolves.toMatchObject({
      subscribers: [{ id: "123" }],
    });
    expect(calls[0]).toEqual({
      url: "https://connect.mailerlite.com/api/subscribers?limit=10&cursor=cur_1&filter%5Bstatus%5D=active",
      method: "GET",
      body: undefined,
    });

    await expect(client.invoke("mailerlite_get_subscriber", { subscriberIdOrEmail: "ada@example.com" })).resolves.toMatchObject({ id: "123" });
    expect(calls[1]).toEqual({
      url: "https://connect.mailerlite.com/api/subscribers/ada%40example.com",
      method: "GET",
      body: undefined,
    });

    await expect(client.invoke("mailerlite_upsert_subscriber", {
      email: "ada@example.com",
      fields: { name: "Ada" },
      groups: ["456"],
      status: "active",
    })).resolves.toMatchObject({ id: "123" });
    expect(calls[2]).toEqual({
      url: "https://connect.mailerlite.com/api/subscribers",
      method: "POST",
      body: { email: "ada@example.com", fields: { name: "Ada" }, groups: ["456"], status: "active" },
    });

    await expect(client.invoke("mailerlite_list_groups", { limit: 5, page: 1, name: "Beta", sort: "name" })).resolves.toMatchObject({
      groups: [{ id: "456" }],
    });
    expect(calls[3]).toEqual({
      url: "https://connect.mailerlite.com/api/groups?limit=5&page=1&filter%5Bname%5D=Beta&sort=name",
      method: "GET",
      body: undefined,
    });

    await expect(client.invoke("mailerlite_create_group", { name: "Beta" })).resolves.toMatchObject({ id: "456" });
    expect(calls[4]).toEqual({
      url: "https://connect.mailerlite.com/api/groups",
      method: "POST",
      body: { name: "Beta" },
    });

    await expect(client.invoke("mailerlite_assign_subscriber_to_group", { subscriberId: "123", groupId: "456" })).resolves.toMatchObject({ id: "456" });
    expect(calls[5]).toEqual({
      url: "https://connect.mailerlite.com/api/subscribers/123/groups/456",
      method: "POST",
      body: undefined,
    });

    await expect(client.invoke("mailerlite_unassign_subscriber_from_group", { subscriberId: "123", groupId: "456" })).resolves.toEqual({
      removed: true,
      subscriberId: "123",
      groupId: "456",
    });
    expect(calls[6]).toEqual({
      url: "https://connect.mailerlite.com/api/subscribers/123/groups/456",
      method: "DELETE",
      body: undefined,
    });

    await expect(client.invoke("mailerlite_list_campaigns", { status: "draft", type: "regular" })).resolves.toMatchObject({ campaigns: [{ id: "c1" }] });
    expect(calls[7]).toEqual({
      url: "https://connect.mailerlite.com/api/campaigns?limit=25&page=1&filter%5Bstatus%5D=draft&filter%5Btype%5D=regular",
      method: "GET",
      body: undefined,
    });

    await expect(client.invoke("mailerlite_list_fields", { type: "text", sort: "name" })).resolves.toMatchObject({ fields: [{ id: "5" }] });
    expect(calls[8]).toEqual({
      url: "https://connect.mailerlite.com/api/fields?limit=25&page=1&filter%5Btype%5D=text&sort=name",
      method: "GET",
      body: undefined,
    });

    await expect(client.invoke("mailerlite_list_automations", { enabled: true, name: "Welcome" })).resolves.toMatchObject({ automations: [{ id: "a1" }] });
    expect(calls[9]).toEqual({
      url: "https://connect.mailerlite.com/api/automations?limit=25&page=1&filter%5Benabled%5D=true&filter%5Bname%5D=Welcome",
      method: "GET",
      body: undefined,
    });
  });

  it("rejects invalid arguments, unknown keys, and path traversal across all tools", async () => {
    const client = mailerLiteClient(AUTH_HEADERS, async () => jsonResponse({}));

    await expect(client.invoke("mailerlite_missing", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("mailerlite_list_subscribers", { limit: 0 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailerlite_list_subscribers", { extra: true })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailerlite_get_subscriber", { subscriberIdOrEmail: "../secret" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailerlite_get_subscriber", { subscriberIdOrEmail: "a/b" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailerlite_upsert_subscriber", { email: "not-an-email" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailerlite_upsert_subscriber", { email: "a@b.com", groups: ["abc"] })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailerlite_list_groups", { sort: "bad" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailerlite_create_group", { name: "   " })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailerlite_assign_subscriber_to_group", { subscriberId: "abc", groupId: "1" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailerlite_unassign_subscriber_from_group", { subscriberId: "1", groupId: "../2" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailerlite_list_campaigns", { status: "unknown" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailerlite_list_fields", { type: "boolean" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("mailerlite_list_automations", { page: 0 })).rejects.toMatchObject({ status: 422 });
  });

  it("handles HTTP errors, non-array 502 guards, 4 MiB limit, timeouts, and interrupted streams for reads and writes", async () => {
    const err401 = mailerLiteClient(AUTH_HEADERS, async () => jsonResponse({ message: "Unauthorized" }, 401));
    await expect(err401.invoke("mailerlite_list_groups", {})).rejects.toMatchObject({ status: 401 });

    const err404 = mailerLiteClient(AUTH_HEADERS, async () => jsonResponse({ message: "Not Found" }, 404));
    await expect(err404.invoke("mailerlite_get_subscriber", { subscriberIdOrEmail: "999" })).rejects.toMatchObject({ status: 404 });

    const err429 = mailerLiteClient(AUTH_HEADERS, async () => jsonResponse({ message: "Rate limited" }, 429));
    await expect(err429.invoke("mailerlite_list_campaigns", {})).rejects.toMatchObject({ status: 429 });

    const err500 = mailerLiteClient(AUTH_HEADERS, async () => jsonResponse({ message: "Error" }, 500));
    await expect(err500.invoke("mailerlite_list_fields", {})).rejects.toMatchObject({ status: 502 });

    const nonArray = mailerLiteClient(AUTH_HEADERS, async () => jsonResponse({ data: "not-array" }));
    await expect(nonArray.invoke("mailerlite_list_subscribers", {})).rejects.toMatchObject({ status: 502 });
    await expect(nonArray.invoke("mailerlite_list_groups", {})).rejects.toMatchObject({ status: 502 });
    await expect(nonArray.invoke("mailerlite_list_campaigns", {})).rejects.toMatchObject({ status: 502 });
    await expect(nonArray.invoke("mailerlite_list_fields", {})).rejects.toMatchObject({ status: 502 });
    await expect(nonArray.invoke("mailerlite_list_automations", {})).rejects.toMatchObject({ status: 502 });

    const missingWriteId = mailerLiteClient(AUTH_HEADERS, async () => jsonResponse({ data: {} }, 200));
    await expect(missingWriteId.invoke("mailerlite_create_group", { name: "Test" })).rejects.toMatchObject({
      status: 502,
      details: { code: "mailerlite_outcome_unknown" },
    });
    await expect(missingWriteId.invoke("mailerlite_upsert_subscriber", { email: "ada@example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "mailerlite_outcome_unknown" },
    });

    const huge = mailerLiteClient(AUTH_HEADERS, async () => new Response("x".repeat(4 * 1024 * 1024 + 1), { status: 200 }));
    await expect(huge.invoke("mailerlite_get_subscriber", { subscriberIdOrEmail: "123" })).rejects.toMatchObject({ status: 502 });

    const stalledRead = mailerLiteClient(
      AUTH_HEADERS,
      async (_url, init) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
      AbortSignal.timeout(5_000),
      Date.now() + 50,
    );
    await expect(stalledRead.invoke("mailerlite_get_subscriber", { subscriberIdOrEmail: "123" })).rejects.toMatchObject({ status: 504 });

    const stalledWrite = mailerLiteClient(
      AUTH_HEADERS,
      async (_url, init) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
      AbortSignal.timeout(5_000),
      Date.now() + 50,
    );
    await expect(stalledWrite.invoke("mailerlite_create_group", { name: "Test" })).rejects.toMatchObject({ status: 504 });

    const interruptedRead = mailerLiteClient(AUTH_HEADERS, async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":'));
        controller.error(new Error("reset"));
      },
    }), { status: 200 }));
    await expect(interruptedRead.invoke("mailerlite_get_subscriber", { subscriberIdOrEmail: "123" })).rejects.toMatchObject({ status: 502 });

    const interruptedWrite = mailerLiteClient(AUTH_HEADERS, async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":'));
        controller.error(new Error("reset"));
      },
    }), { status: 200 }));
    await expect(interruptedWrite.invoke("mailerlite_create_group", { name: "Test" })).rejects.toMatchObject({ status: 502 });
  });
});
