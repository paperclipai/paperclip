import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  KIT_API_URL,
  KIT_METHOD,
  KIT_TOOLS,
  isCurrentKitCatalogEntry,
  isKitConnection,
  kitClient,
  kitRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

describe("Kit REST connector", () => {
  it("registers in REST_CONNECTORS and matches rest-api-key connections", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "kit", connectionMethodKey: KIT_METHOD, url: KIT_API_URL },
    };
    const trailingSlashConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "kit", connectionMethodKey: KIT_METHOD, url: `${KIT_API_URL}/` },
    };
    expect(isKitConnection(conn)).toBe(true);
    expect(isKitConnection(trailingSlashConn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("kit");
    expect(restConnectorFor({ transport: "mcp", config: { sourceTemplateKey: "kit" } })).toBeUndefined();
    expect(
      isKitConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "kit", connectionMethodKey: "oauth", url: KIT_API_URL },
      }),
    ).toBe(false);

    expect(KIT_TOOLS).toHaveLength(10);
    expect(KIT_TOOLS.filter((t) => kitRisk(t.name) === "read")).toHaveLength(7);
    expect(KIT_TOOLS.filter((t) => kitRisk(t.name) === "write").map((t) => t.name)).toEqual([
      "kit_upsert_subscriber",
      "kit_create_tag",
      "kit_tag_subscriber",
    ]);

    for (const tool of KIT_TOOLS) {
      const risk = kitRisk(tool.name);
      expect(
        isCurrentKitCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentKitCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(false);
    }
    expect(kitRisk("kit_unknown")).toBe("destructive");
  });

  it("dispatches probe and all 10 tools with exact URLs, query params, methods, bodies, and X-Kit-Api-Key header", async () => {
    const calls: Array<{
      url: string;
      method: string;
      kitKey: string | null;
      authorization: string | null;
      body: unknown;
    }> = [];

    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        kitKey: headers.get("x-kit-api-key"),
        authorization: headers.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      if (url.endsWith("/account")) return jsonResponse({ user: { id: 1 }, account: { id: 3049762, name: "Paperclip Sandbox" } });
      if (url.endsWith("/tags/10/subscribers/4436129107") && init.method === "POST") return jsonResponse({ subscriber: { id: 4436129107 } });
      if (url.endsWith("/subscribers/4436129107")) return jsonResponse({ subscriber: { id: 4436129107, state: "active" } });
      if (url.includes("/subscribers") && init.method === "POST") return jsonResponse({ subscriber: { id: 4436129108, state: "active" } }, 201);
      if (url.includes("/subscribers")) return jsonResponse({ subscribers: [{ id: 4436129107 }], pagination: {} });
      if (url.includes("/tags") && init.method === "POST") return jsonResponse({ tag: { id: 10, name: "vip" } }, 201);
      if (url.includes("/tags")) return jsonResponse({ tags: [{ id: 10, name: "vip" }], pagination: {} });
      if (url.includes("/forms")) return jsonResponse({ forms: [{ id: 10325870, name: "Newsletter site" }], pagination: {} });
      if (url.includes("/sequences")) return jsonResponse({ sequences: [], pagination: {} });
      if (url.includes("/broadcasts")) return jsonResponse({ broadcasts: [], pagination: {} });
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = kitClient({ "X-Kit-Api-Key": "kit_secret_key_123" }, request);
    await expect(client.probe()).resolves.toMatchObject({ status: "ok", accountId: 3049762 });
    await expect(client.invoke("kit_get_account", {})).resolves.toMatchObject({ account: { id: 3049762 } });
    await expect(
      client.invoke("kit_list_subscribers", { status: "active", emailAddress: "ada@example.com", perPage: 10, after: "cur1" }),
    ).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("kit_get_subscriber", { subscriberId: "4436129107" })).resolves.toMatchObject({ id: 4436129107 });
    await expect(client.invoke("kit_list_tags", { perPage: 25 })).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("kit_list_forms", { status: "active", type: "embed", perPage: 20 })).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("kit_list_sequences", { perPage: 15 })).resolves.toMatchObject({ count: 0 });
    await expect(client.invoke("kit_list_broadcasts", { perPage: 15 })).resolves.toMatchObject({ count: 0 });
    await expect(
      client.invoke("kit_upsert_subscriber", {
        emailAddress: "ada@example.com",
        firstName: "Ada",
        state: "active",
        fields: { role: "eng" },
      }),
    ).resolves.toMatchObject({ id: 4436129108 });
    await expect(client.invoke("kit_create_tag", { name: "vip" })).resolves.toMatchObject({ id: 10 });
    await expect(client.invoke("kit_tag_subscriber", { tagId: "10", subscriberId: "4436129107" })).resolves.toMatchObject({ id: 4436129107 });

    expect(calls).toEqual([
      { url: "https://api.kit.com/v4/account", method: "GET", kitKey: "kit_secret_key_123", authorization: null, body: null },
      { url: "https://api.kit.com/v4/account", method: "GET", kitKey: "kit_secret_key_123", authorization: null, body: null },
      { url: "https://api.kit.com/v4/subscribers?status=active&email_address=ada%40example.com&per_page=10&after=cur1", method: "GET", kitKey: "kit_secret_key_123", authorization: null, body: null },
      { url: "https://api.kit.com/v4/subscribers/4436129107", method: "GET", kitKey: "kit_secret_key_123", authorization: null, body: null },
      { url: "https://api.kit.com/v4/tags?per_page=25", method: "GET", kitKey: "kit_secret_key_123", authorization: null, body: null },
      { url: "https://api.kit.com/v4/forms?status=active&type=embed&per_page=20", method: "GET", kitKey: "kit_secret_key_123", authorization: null, body: null },
      { url: "https://api.kit.com/v4/sequences?per_page=15", method: "GET", kitKey: "kit_secret_key_123", authorization: null, body: null },
      { url: "https://api.kit.com/v4/broadcasts?per_page=15", method: "GET", kitKey: "kit_secret_key_123", authorization: null, body: null },
      {
        url: "https://api.kit.com/v4/subscribers",
        method: "POST",
        kitKey: "kit_secret_key_123",
        authorization: null,
        body: { email_address: "ada@example.com", first_name: "Ada", state: "active", fields: { role: "eng" } },
      },
      {
        url: "https://api.kit.com/v4/tags",
        method: "POST",
        kitKey: "kit_secret_key_123",
        authorization: null,
        body: { name: "vip" },
      },
      {
        url: "https://api.kit.com/v4/tags/10/subscribers/4436129107",
        method: "POST",
        kitKey: "kit_secret_key_123",
        authorization: null,
        body: {},
      },
    ]);
  });

  it("rejects missing credentials, invalid inputs, unknown keys, path traversal, and unknown tools", async () => {
    expect(() => kitClient({}, async () => jsonResponse({}))).toThrow(/Reconnect Kit/i);
    expect(() => kitClient({ "X-Kit-Api-Key": "bad\r\nkey" }, async () => jsonResponse({}))).toThrow(/Reconnect Kit/i);

    const client = kitClient({ "X-Kit-Api-Key": "kit_key" }, async () => jsonResponse({}));
    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["kit_get_account", { extra: true }],
      ["kit_list_subscribers", { status: "bogus" }],
      ["kit_list_subscribers", { emailAddress: "not-an-email" }],
      ["kit_get_subscriber", { subscriberId: "../123" }],
      ["kit_list_tags", { perPage: 999 }],
      ["kit_list_forms", { type: "popup" }],
      ["kit_upsert_subscriber", { emailAddress: "bad" }],
      ["kit_create_tag", { name: "" }],
      ["kit_tag_subscriber", { tagId: "../1", subscriberId: "2" }],
    ];
    for (const [tool, args] of invalidCases) {
      await expect(client.invoke(tool, args)).rejects.toMatchObject({ status: 422, details: { code: "kit_arguments_invalid" } });
    }
    await expect(client.invoke("kit_delete_subscriber", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "kit_tool_not_found" },
    });
  });

  it("handles HTTP errors, incomplete 2xx writes, redaction, 4 MiB limit, and timeouts", async () => {
    const secret = "kit_ultra_secret_999";
    const client401 = kitClient({ "X-Kit-Api-Key": secret }, async () => new Response("unauthorized", { status: 401 }));
    await expect(client401.invoke("kit_get_account", {})).rejects.toMatchObject({
      status: 401,
      details: { code: "kit_request_failed" },
    });

    const clientRedaction = kitClient({ "X-Kit-Api-Key": secret }, async () =>
      jsonResponse({ account: { id: 1, name: `leaked ${secret}` } }),
    );
    const out = await clientRedaction.invoke("kit_get_account", {});
    expect(JSON.stringify(out)).not.toContain(secret);

    const clientBadList = kitClient({ "X-Kit-Api-Key": secret }, async () =>
      jsonResponse({ subscribers: { not: "array" } }),
    );
    await expect(clientBadList.invoke("kit_list_subscribers", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "kit_invalid_response" },
    });

    const clientIncompleteWrite = kitClient({ "X-Kit-Api-Key": secret }, async () =>
      jsonResponse({ tag: {} }),
    );
    await expect(clientIncompleteWrite.invoke("kit_create_tag", { name: "vip" })).rejects.toMatchObject({
      status: 502,
      details: { code: "kit_outcome_unknown" },
    });

    const overLimit = kitClient({ "X-Kit-Api-Key": secret }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 10), { status: 200 }),
    );
    await expect(overLimit.invoke("kit_get_account", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "kit_output_limit" },
    });

    const expired = kitClient({ "X-Kit-Api-Key": secret }, async () => jsonResponse({}), new AbortController().signal, Date.now() - 10);
    await expect(expired.invoke("kit_get_account", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "kit_deadline_exceeded" },
    });
  });
});
