import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  LOOPS_API_URL,
  LOOPS_METHOD,
  LOOPS_TOOLS,
  isCurrentLoopsCatalogEntry,
  isLoopsConnection,
  loopsClient,
  loopsRisk,
  type LoopsRequest,
} from "./index.js";

const HEADERS = { Authorization: "Bearer loops_test_key_123" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Loops REST connector", () => {
  it("registers in REST_CONNECTORS and resolves via restConnectorFor", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "loops", connectionMethodKey: LOOPS_METHOD, url: LOOPS_API_URL },
    };
    expect(isLoopsConnection(conn)).toBe(true);
    expect(isLoopsConnection({ transport: "remote_mcp", config: conn.config })).toBe(false);
    expect(
      isLoopsConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "loops", connectionMethodKey: LOOPS_METHOD, url: "https://evil.example/api/v1" },
      }),
    ).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("loops");
    expect(registered?.tools).toHaveLength(8);
    expect(LOOPS_TOOLS.map((t) => t.name)).toEqual([
      "loops_test_api_key",
      "loops_list_mailing_lists",
      "loops_list_contact_properties",
      "loops_list_transactional_emails",
      "loops_find_contact",
      "loops_create_contact",
      "loops_update_contact",
      "loops_send_event",
    ]);
    expect(loopsRisk("loops_test_api_key")).toBe("read");
    expect(loopsRisk("loops_create_contact")).toBe("write");
    expect(loopsRisk("loops_unknown_tool")).toBe("write");
    expect(
      isCurrentLoopsCatalogEntry({
        toolName: "loops_test_api_key",
        versionHash: "wrong",
        schemaHash: null,
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("probes and invokes all 8 tools with exact URLs, Bearer auth, Idempotency-Key, and decoded JSON bodies", async () => {
    const captured: Array<{
      url: string;
      method: string;
      auth: string | null;
      idempotencyKey: string | null;
      body: unknown;
    }> = [];

    const mockReq: LoopsRequest = async (url, init) => {
      const h = new Headers(init.headers);
      captured.push({
        url,
        method: init.method ?? "GET",
        auth: h.get("authorization"),
        idempotencyKey: h.get("idempotency-key"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });

      if (url.endsWith("/api-key")) return jsonResponse({ success: true, teamName: "Paperclip Labs" });
      if (url.endsWith("/lists")) {
        return jsonResponse([{ id: "list_1", name: "Beta access", description: null, isPublic: false }]);
      }
      if (url.includes("/contacts/properties")) {
        return jsonResponse([{ key: "firstName", label: "First Name", type: "string" }]);
      }
      if (url.includes("/transactional")) {
        return jsonResponse({
          pagination: { totalResults: 1, returnedResults: 1, perPage: 10, totalPages: 1, nextCursor: null },
          data: [{ id: "tx_1", name: "Welcome", lastUpdated: "2026-12-13T00:00:00Z" }],
        });
      }
      if (url.includes("/contacts/find")) {
        return jsonResponse([{ id: "ct_1", email: "ada@example.com", subscribed: true }]);
      }
      if (url.endsWith("/contacts/create")) return jsonResponse({ success: true, id: "ct_2" });
      if (url.endsWith("/contacts/update")) return jsonResponse({ success: true, id: "ct_1" });
      if (url.endsWith("/events/send")) return jsonResponse({ success: true });
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = loopsClient(HEADERS, mockReq);

    expect(await client.probe()).toEqual({ ok: true, teamName: "Paperclip Labs" });
    expect(await client.invoke("loops_test_api_key", {})).toEqual({ ok: true, teamName: "Paperclip Labs" });
    expect(await client.invoke("loops_list_mailing_lists", {})).toMatchObject({ count: 1 });
    expect(await client.invoke("loops_list_contact_properties", { list: "custom" })).toMatchObject({ count: 1 });
    expect(await client.invoke("loops_list_transactional_emails", { perPage: 10, cursor: "cur_1" })).toMatchObject({
      count: 1,
    });
    expect(await client.invoke("loops_find_contact", { email: "ada@example.com" })).toMatchObject({ count: 1 });
    expect(
      await client.invoke("loops_create_contact", {
        email: "new@example.com",
        firstName: "Ada",
        mailingLists: { list_1: true },
        customProperties: { plan: "pro" },
      }),
    ).toEqual({ success: true, id: "ct_2" });
    expect(
      await client.invoke("loops_update_contact", {
        userId: "usr_42",
        subscribed: false,
        customProperties: { tier: 2 },
      }),
    ).toEqual({ success: true, id: "ct_1" });
    expect(
      await client.invoke("loops_send_event", {
        email: "ada@example.com",
        eventName: "trial_started",
        eventProperties: { seats: 5 },
        idempotencyKey: "evt-key-123",
      }),
    ).toEqual({ success: true });

    expect(captured).toHaveLength(9);
    for (const req of captured) {
      expect(req.auth).toBe("Bearer loops_test_key_123");
    }
    expect(captured[0]).toMatchObject({ url: `${LOOPS_API_URL}/api-key`, method: "GET" });
    expect(captured[1]).toMatchObject({ url: `${LOOPS_API_URL}/api-key`, method: "GET" });
    expect(captured[2]).toMatchObject({ url: `${LOOPS_API_URL}/lists`, method: "GET" });
    expect(captured[3]).toMatchObject({ url: `${LOOPS_API_URL}/contacts/properties?list=custom`, method: "GET" });
    expect(captured[4]).toMatchObject({
      url: `${LOOPS_API_URL}/transactional?perPage=10&cursor=cur_1`,
      method: "GET",
    });
    expect(captured[5]).toMatchObject({
      url: `${LOOPS_API_URL}/contacts/find?email=ada%40example.com`,
      method: "GET",
    });
    expect(captured[6]).toMatchObject({
      url: `${LOOPS_API_URL}/contacts/create`,
      method: "POST",
      body: { email: "new@example.com", firstName: "Ada", mailingLists: { list_1: true }, plan: "pro" },
    });
    expect(captured[7]).toMatchObject({
      url: `${LOOPS_API_URL}/contacts/update`,
      method: "PUT",
      body: { userId: "usr_42", subscribed: false, tier: 2 },
    });
    expect(captured[8]).toMatchObject({
      url: `${LOOPS_API_URL}/events/send`,
      method: "POST",
      idempotencyKey: "evt-key-123",
      body: { email: "ada@example.com", eventName: "trial_started", eventProperties: { seats: 5 } },
    });
  });

  it("rejects missing credentials and invalid arguments with zero upstream requests", async () => {
    let calls = 0;
    const noop: LoopsRequest = async () => {
      calls += 1;
      return jsonResponse([]);
    };

    expect(() => loopsClient({}, noop)).toThrow(/Reconnect Loops/);
    expect(() => loopsClient({ Authorization: "Bearer   " }, noop)).toThrow(/Reconnect Loops/);

    const client = loopsClient(HEADERS, noop);
    await expect(client.invoke("loops_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("loops_list_transactional_emails", { perPage: 5 })).rejects.toMatchObject({
      status: 422,
    });
    await expect(client.invoke("loops_find_contact", {})).rejects.toMatchObject({ status: 422 });
    await expect(
      client.invoke("loops_find_contact", { email: "ada@example.com", userId: "u1" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("loops_update_contact", { firstName: "Ada" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("loops_send_event", { eventName: "signup" })).rejects.toMatchObject({ status: 422 });
    await expect(
      client.invoke("loops_create_contact", {
        email: "ada@example.com",
        customProperties: { email: "override@example.com" },
      }),
    ).rejects.toMatchObject({ status: 422 });
    expect(calls).toBe(0);
  });

  it("handles HTTP errors, non-array lists, null/array/empty/incomplete 2xx writes, 4 MiB limit, and deadline exceeded", async () => {
    const unauth = loopsClient(HEADERS, async () => jsonResponse({ success: false, message: "Unauthorized" }, 401));
    await expect(unauth.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimited = loopsClient(HEADERS, async () => jsonResponse({ message: "Too many requests" }, 429));
    await expect(rateLimited.probe()).rejects.toMatchObject({ status: 429 });

    const nonArray = loopsClient(HEADERS, async () => jsonResponse({ not: "array" }, 200));
    await expect(nonArray.invoke("loops_list_mailing_lists", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "loops_invalid_response" },
    });

    const leaky = loopsClient(HEADERS, async () =>
      jsonResponse([{ id: "ct_1", email: "ada@example.com", notes: "leaked loops_test_key_123 in note" }]),
    );
    const sanitizedContact = await leaky.invoke("loops_find_contact", { email: "ada@example.com" });
    expect(JSON.stringify(sanitizedContact)).not.toContain("loops_test_key_123");

    for (const badWriteResponse of [
      () => jsonResponse(null, 200),
      () => jsonResponse([], 200),
      () => new Response(null, { status: 204 }),
      () => jsonResponse({ success: true }, 200),
      () => jsonResponse({ success: false }, 200),
    ]) {
      const client = loopsClient(HEADERS, async () => badWriteResponse());
      await expect(client.invoke("loops_create_contact", { email: "ada@example.com" })).rejects.toMatchObject({
        status: 502,
        details: { code: "loops_outcome_unknown" },
      });
    }

    const emptyEvent = loopsClient(HEADERS, async () => new Response(null, { status: 204 }));
    await expect(
      emptyEvent.invoke("loops_send_event", { email: "ada@example.com", eventName: "ping" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "loops_outcome_unknown" } });

    const oversized = loopsClient(
      HEADERS,
      async () =>
        new Response("x".repeat(4 * 1024 * 1024 + 64), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await expect(oversized.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "loops_output_limit" },
    });

    const expired = loopsClient(
      HEADERS,
      async () => jsonResponse({ success: true, teamName: "Paperclip Labs" }),
      AbortSignal.timeout(30_000),
      Date.now() - 1,
    );
    await expect(expired.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "loops_deadline_exceeded" },
    });
  });
});
