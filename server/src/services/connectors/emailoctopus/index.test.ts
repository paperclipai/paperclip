import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  EMAILOCTOPUS_API_URL,
  EMAILOCTOPUS_METHOD,
  EMAILOCTOPUS_TOOLS,
  emailoctopusClient,
  emailoctopusRisk,
  isCurrentEmailoctopusCatalogEntry,
  isEmailoctopusConnection,
  type EmailoctopusRequest,
} from "./index.js";

const HEADERS = { Authorization: "Bearer eo_secret_api_key_888" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("EmailOctopus REST connector", () => {
  it("registers in REST_CONNECTORS and resolves via restConnectorFor", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "emailoctopus", connectionMethodKey: EMAILOCTOPUS_METHOD, url: EMAILOCTOPUS_API_URL },
    };
    expect(isEmailoctopusConnection(conn)).toBe(true);
    expect(
      isEmailoctopusConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "emailoctopus",
          connectionMethodKey: EMAILOCTOPUS_METHOD,
          url: `${EMAILOCTOPUS_API_URL}/`,
        },
      }),
    ).toBe(true);
    expect(isEmailoctopusConnection({ transport: "remote_mcp", config: conn.config })).toBe(false);
    expect(
      isEmailoctopusConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "emailoctopus",
          connectionMethodKey: EMAILOCTOPUS_METHOD,
          url: "https://evil.example",
        },
      }),
    ).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("emailoctopus");
    expect(registered?.tools).toHaveLength(8);
    expect(EMAILOCTOPUS_TOOLS.map((t) => t.name)).toEqual([
      "emailoctopus_list_lists",
      "emailoctopus_get_list",
      "emailoctopus_list_contacts",
      "emailoctopus_get_contact",
      "emailoctopus_list_tags",
      "emailoctopus_list_campaigns",
      "emailoctopus_create_contact",
      "emailoctopus_update_contact",
    ]);

    const expectedRisks: Record<string, "read" | "write"> = {
      emailoctopus_list_lists: "read",
      emailoctopus_get_list: "read",
      emailoctopus_list_contacts: "read",
      emailoctopus_get_contact: "read",
      emailoctopus_list_tags: "read",
      emailoctopus_list_campaigns: "read",
      emailoctopus_create_contact: "write",
      emailoctopus_update_contact: "write",
    };
    for (const tool of EMAILOCTOPUS_TOOLS) {
      const riskLevel = expectedRisks[tool.name];
      expect(riskLevel).toBeDefined();
      expect(emailoctopusRisk(tool.name)).toBe(riskLevel);
      expect(registered?.risk(tool.name)).toBe(riskLevel);
      expect(
        isCurrentEmailoctopusCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(emailoctopusRisk("emailoctopus_unknown")).toBe("write");
    expect(
      isCurrentEmailoctopusCatalogEntry({
        toolName: "emailoctopus_list_lists",
        versionHash: "wrong",
        schemaHash: null,
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("probes and invokes all 8 tools with exact URLs, cursor pagination round-trip, Bearer auth, and JSON bodies", async () => {
    const captured: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const listId = "b7cecd38-f6f7-11f1-97f0-3bce22146ea3";
    const contactId = "f0d1bc62-f6f7-11f1-8a12-6b81a65201a5";

    const mockReq: EmailoctopusRequest = async (url, init) => {
      const h = new Headers(init.headers);
      captured.push({
        url,
        method: init.method ?? "GET",
        auth: h.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });

      if (url.endsWith(`/lists/${listId}/contacts/${contactId}`) && init.method === "PUT") {
        return jsonResponse({ id: contactId, status: "unsubscribed" });
      }
      if (url.endsWith(`/lists/${listId}/contacts/${contactId}`)) {
        return jsonResponse({ id: contactId, email_address: "paperclip-test@paperclip.ing", status: "subscribed" });
      }
      if (url.endsWith(`/lists/${listId}/contacts`) && init.method === "POST") {
        return jsonResponse({ id: "new-contact-id", email_address: "new@example.com", status: "subscribed" }, 201);
      }
      if (url.includes(`/lists/${listId}/contacts`) && url.includes("starting_after=")) {
        return jsonResponse({ data: [{ id: "contact-page-2" }], paging: { next: { starting_after: null } } });
      }
      if (url.includes(`/lists/${listId}/contacts`)) {
        return jsonResponse({
          data: [{ id: contactId, email_address: "paperclip-test@paperclip.ing" }],
          paging: { next: { starting_after: "cur/2+a=b" } },
        });
      }
      if (url.includes(`/lists/${listId}/tags`)) {
        return jsonResponse({ data: [{ tag: "vip" }], paging: { next: { starting_after: null } } });
      }
      if (url.endsWith(`/lists/${listId}`)) {
        return jsonResponse({ id: listId, name: "Audience" });
      }
      if (url.includes("/lists")) {
        return jsonResponse({ data: [{ id: listId, name: "Audience" }], paging: { next: { starting_after: null } } });
      }
      if (url.includes("/campaigns")) {
        return jsonResponse({ data: [{ id: "camp-1", name: "Launch" }], paging: { next: { starting_after: null } } });
      }
      return jsonResponse({ detail: "unexpected" }, 404);
    };

    const client = emailoctopusClient(HEADERS, mockReq);

    expect(await client.probe()).toEqual({
      ok: true,
      listSampleCount: 1,
      firstList: { id: listId, name: "Audience" },
    });
    expect(await client.invoke("emailoctopus_list_lists", { limit: 10 })).toMatchObject({ count: 1, hasMore: false });
    expect(await client.invoke("emailoctopus_get_list", { listId })).toMatchObject({
      list: { id: listId, name: "Audience" },
    });
    const contactsPage1 = (await client.invoke("emailoctopus_list_contacts", {
      listId,
      limit: 5,
      status: "subscribed",
      tag: "vip",
    })) as { count: number; hasMore: boolean; nextStartingAfter?: string };
    expect(contactsPage1).toMatchObject({ count: 1, hasMore: true, nextStartingAfter: "cur/2+a=b" });
    expect(
      await client.invoke("emailoctopus_list_contacts", { listId, startingAfter: contactsPage1.nextStartingAfter }),
    ).toMatchObject({ count: 1, hasMore: false });
    expect(await client.invoke("emailoctopus_get_contact", { listId, contactId })).toMatchObject({
      contact: { id: contactId },
    });
    expect(await client.invoke("emailoctopus_list_tags", { listId, limit: 10 })).toMatchObject({ count: 1 });
    expect(await client.invoke("emailoctopus_list_campaigns", { limit: 10 })).toMatchObject({ count: 1 });
    expect(
      await client.invoke("emailoctopus_create_contact", {
        listId,
        emailAddress: "new@example.com",
        fields: { FirstName: "Ada" },
        tags: ["vip"],
        status: "subscribed",
      }),
    ).toEqual({ contact: { id: "new-contact-id", email_address: "new@example.com", status: "subscribed" } });
    expect(
      await client.invoke("emailoctopus_update_contact", {
        listId,
        contactId,
        tags: { vip: false },
        status: "unsubscribed",
      }),
    ).toEqual({ contact: { id: contactId, status: "unsubscribed" } });

    expect(captured).toHaveLength(10);
    for (const req of captured) {
      expect(req.auth).toBe("Bearer eo_secret_api_key_888");
    }
    expect(captured[0]!.url).toBe(`${EMAILOCTOPUS_API_URL}/lists?limit=1`);
    expect(captured[3]!.url).toBe(`${EMAILOCTOPUS_API_URL}/lists/${listId}/contacts?limit=5&status=subscribed&tag=vip`);
    expect(captured[4]!.url).toBe(
      `${EMAILOCTOPUS_API_URL}/lists/${listId}/contacts?starting_after=${encodeURIComponent("cur/2+a=b")}`,
    );
    expect(captured[8]).toMatchObject({
      method: "POST",
      url: `${EMAILOCTOPUS_API_URL}/lists/${listId}/contacts`,
      body: { email_address: "new@example.com", fields: { FirstName: "Ada" }, tags: ["vip"], status: "subscribed" },
    });
    expect(captured[9]).toMatchObject({
      method: "PUT",
      url: `${EMAILOCTOPUS_API_URL}/lists/${listId}/contacts/${contactId}`,
      body: { tags: { vip: false }, status: "unsubscribed" },
    });
  });

  it("rejects missing credentials and invalid arguments with zero upstream requests", async () => {
    let calls = 0;
    const noop: EmailoctopusRequest = async () => {
      calls += 1;
      return jsonResponse({ data: [] });
    };

    expect(() => emailoctopusClient({}, noop)).toThrow(/Reconnect EmailOctopus/);
    expect(() => emailoctopusClient({ Authorization: "Bearer   " }, noop)).toThrow(/Reconnect EmailOctopus/);

    const client = emailoctopusClient(HEADERS, noop);
    await expect(client.invoke("emailoctopus_unknown", {})).rejects.toMatchObject({ status: 404 });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["emailoctopus_list_lists", { limit: 0 }],
      ["emailoctopus_list_lists", { unexpected: true }],
      ["emailoctopus_get_list", { listId: ".." }],
      ["emailoctopus_get_list", { listId: "l1", unexpected: true }],
      ["emailoctopus_list_contacts", { listId: "../bad" }],
      ["emailoctopus_list_contacts", { listId: "l1", status: "unknown" }],
      ["emailoctopus_list_contacts", { listId: "l1", unexpected: true }],
      ["emailoctopus_get_contact", { listId: "l1", contactId: "a/b" }],
      ["emailoctopus_get_contact", { listId: "l1", contactId: "c1", unexpected: true }],
      ["emailoctopus_list_tags", { listId: "." }],
      ["emailoctopus_list_tags", { listId: "l1", unexpected: true }],
      ["emailoctopus_list_campaigns", { limit: 101 }],
      ["emailoctopus_list_campaigns", { unexpected: true }],
      ["emailoctopus_create_contact", { listId: "l1", emailAddress: "not-an-email" }],
      ["emailoctopus_create_contact", { listId: "l1", emailAddress: "a@example.com", unexpected: true }],
      ["emailoctopus_update_contact", { listId: "l1", contactId: "c1" }],
      ["emailoctopus_update_contact", { listId: "l1", contactId: "c1", status: "subscribed", unexpected: true }],
    ];

    for (const [toolName, args] of invalidCases) {
      await expect(client.invoke(toolName, args)).rejects.toMatchObject({ status: 422 });
    }
    expect(calls).toBe(0);
  });

  it("handles HTTP errors, redaction, bad lists, incomplete writes, write timeout outcome_unknown, 4 MiB limit, and read abort", async () => {
    const unauthorized = emailoctopusClient(HEADERS, async () => jsonResponse({ detail: "Unauthorized" }, 401));
    await expect(unauthorized.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimited = emailoctopusClient(HEADERS, async () => jsonResponse({ detail: "Too Many Requests" }, 429));
    await expect(rateLimited.probe()).rejects.toMatchObject({ status: 429 });

    const leaky = emailoctopusClient(HEADERS, async () =>
      jsonResponse({ data: [{ id: "l1", name: "Leaked eo_secret_api_key_888" }] }),
    );
    const sanitized = (await leaky.invoke("emailoctopus_list_lists", {})) as { lists: Array<{ name: string }> };
    expect(sanitized.lists[0]!.name).not.toContain("eo_secret_api_key_888");

    const badList = emailoctopusClient(HEADERS, async () => jsonResponse({ data: "not-array" }));
    await expect(badList.invoke("emailoctopus_list_lists", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "emailoctopus_bad_response" },
    });

    for (const badWriteRes of [
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response(null, { status: 204 }),
      () => jsonResponse({ status: "subscribed" }),
    ]) {
      const incomplete = emailoctopusClient(HEADERS, async () => badWriteRes());
      await expect(
        incomplete.invoke("emailoctopus_create_contact", { listId: "l1", emailAddress: "a@example.com" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "emailoctopus_outcome_unknown" } });
    }

    const writeController = new AbortController();
    const writeTimeout = emailoctopusClient(
      HEADERS,
      async (_url, init) => {
        writeController.abort();
        if (init.signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        return jsonResponse({ id: "c1" });
      },
      writeController.signal,
    );
    await expect(
      writeTimeout.invoke("emailoctopus_create_contact", { listId: "l1", emailAddress: "a@example.com" }),
    ).rejects.toMatchObject({ status: 504, details: { code: "emailoctopus_outcome_unknown" } });

    const huge = emailoctopusClient(HEADERS, async () =>
      new Response(JSON.stringify({ data: [{ blob: "a".repeat(4 * 1024 * 1024 + 64) }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(huge.invoke("emailoctopus_list_lists", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "emailoctopus_output_limit" },
    });

    const readController = new AbortController();
    const readAbort = emailoctopusClient(
      HEADERS,
      async (_url, init) => {
        readController.abort();
        if (init.signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        return jsonResponse({ data: [] });
      },
      readController.signal,
    );
    await expect(readAbort.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "emailoctopus_deadline_exceeded" },
    });
  });
});
