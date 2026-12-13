import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  SALESFLARE_DEFAULT_URL,
  SALESFLARE_METHOD,
  SALESFLARE_TOOLS,
  isCurrentSalesflareCatalogEntry,
  isSalesflareConnection,
  salesflareClient,
  salesflareRisk,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

const API_KEY = "sf_live_secret_token_999";
const HEADERS = { Authorization: `Bearer ${API_KEY}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Salesflare Track B REST connector", () => {
  it("matches restConnectorFor and exposes 8 tools (6R/2W) with accurate annotations and hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "salesflare",
        connectionMethodKey: SALESFLARE_METHOD,
        url: SALESFLARE_DEFAULT_URL,
      },
    };
    expect(isSalesflareConnection(conn)).toBe(true);
    expect(isSalesflareConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "salesflare", connectionMethodKey: SALESFLARE_METHOD, url: `${SALESFLARE_DEFAULT_URL}/` },
    })).toBe(true);
    expect(isSalesflareConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "salesflare", connectionMethodKey: SALESFLARE_METHOD, url: "https://evil.example.com" },
    })).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("salesflare");
    expect(SALESFLARE_TOOLS.map((t) => t.name)).toEqual([
      "salesflare_list_accounts",
      "salesflare_get_account",
      "salesflare_list_contacts",
      "salesflare_list_opportunities",
      "salesflare_list_tasks",
      "salesflare_list_pipelines",
      "salesflare_create_account",
      "salesflare_create_task",
    ]);

    for (const tool of SALESFLARE_TOOLS) {
      const risk = salesflareRisk(tool.name);
      expect(tool.annotations).toEqual({
        readOnlyHint: risk === "read",
        destructiveHint: false,
      });
      expect(
        isCurrentSalesflareCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentSalesflareCatalogEntry({
          toolName: tool.name,
          versionHash: "stale-hash",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(false);
    }
  });

  it("executes probe and all 8 tools with exact URLs, pagination, secret redaction, and PII-free probe", async () => {
    const calls: Array<{ method: string; url: string; body: string | null; writeTokenHeader: string | null }> = [];
    const client = salesflareClient(HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      calls.push({
        method: init.method ?? "GET",
        url,
        body: typeof init.body === "string" ? init.body : null,
        writeTokenHeader: h.get("x-paperclip-salesflare-write-token"),
      });
      const u = new URL(url);
      if (u.pathname === "/me") {
        return jsonResponse({
          id: 291921237,
          email: "private@example.com",
          team: { id: 76431, name: "Paperclip Team" },
        });
      }
      if (u.pathname === "/accounts" && (init.method ?? "GET") === "GET") {
        return jsonResponse([
          { id: 16324690, name: `Acme ${API_KEY}`, domain: "acme.com", website: "https://acme.com", owner: { id: 1, name: "Alice" } },
        ]);
      }
      if (u.pathname === "/accounts/16324690") {
        return jsonResponse({ id: 16324690, name: "Acme", domain: "acme.com" });
      }
      if (u.pathname === "/contacts") {
        return jsonResponse([{ id: 101, name: "Jane Doe", email: "jane@acme.com", account: { id: 16324690, name: "Acme" } }]);
      }
      if (u.pathname === "/opportunities") {
        return jsonResponse([{ id: 202, name: "Enterprise Deal", value: 50000, currency: { iso: "USD" }, stage: { id: 5, name: "Won", probability: 100 } }]);
      }
      if (u.pathname === "/tasks" && (init.method ?? "GET") === "GET") {
        return jsonResponse([{ id: 303, type: "follow_up", description: "Call Jane", completed: false }]);
      }
      if (u.pathname === "/pipelines") {
        return jsonResponse([{ id: 93959, name: "Default", currency: { iso: "USD" }, archived: false, stages: [{ id: 1, name: "Lead", order: 1, probability: 10 }] }]);
      }
      if (u.pathname === "/accounts" && init.method === "POST") {
        return jsonResponse({ id: 999, name: "New Corp", domain: "newcorp.io" }, 201);
      }
      if (u.pathname === "/tasks" && init.method === "POST") {
        return jsonResponse({ id: 888, description: "Send proposal", account: { id: 999 } }, 201);
      }
      return jsonResponse({}, 404);
    });

    const probe = await client.probe() as Record<string, unknown>;
    expect(probe).toEqual({ ok: true, userId: 291921237, teamId: 76431, teamName: "Paperclip Team" });
    expect(JSON.stringify(probe)).not.toContain("private@example.com");

    const accts = await client.invoke("salesflare_list_accounts", { search: "Acme", offset: 0, limit: 1 }) as {
      count: number;
      hasMore: boolean;
      nextOffset: number | null;
      accounts: Array<{ name: string }>;
    };
    expect(accts.count).toBe(1);
    expect(accts.hasMore).toBe(true);
    expect(accts.nextOffset).toBe(1);
    expect(accts.accounts[0]?.name).not.toContain(API_KEY);

    expect(await client.invoke("salesflare_get_account", { accountId: 16324690 })).toMatchObject({ id: 16324690, name: "Acme" });
    expect(await client.invoke("salesflare_list_contacts", { accountId: 16324690 })).toMatchObject({ count: 1, hasMore: false, nextOffset: null });
    expect(await client.invoke("salesflare_list_opportunities", { pipelineId: 93959 })).toMatchObject({ count: 1 });
    expect(await client.invoke("salesflare_list_tasks", { completed: false })).toMatchObject({ count: 1 });
    expect(await client.invoke("salesflare_list_pipelines", {})).toMatchObject({ count: 1 });
    expect(await client.invoke("salesflare_create_account", {
      name: "New Corp",
      domain: "newcorp.io",
      website: "https://newcorp.io",
      description: "B2B SaaS",
      size: 42,
    })).toMatchObject({ id: 999, name: "New Corp" });
    expect(await client.invoke("salesflare_create_task", {
      description: "Send proposal",
      accountId: 999,
      reminderDate: "2099-01-15T10:00:00Z",
    })).toMatchObject({ id: 888, accountId: 999 });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${SALESFLARE_DEFAULT_URL}/me`,
      `GET ${SALESFLARE_DEFAULT_URL}/accounts?search=Acme&offset=0&limit=1`,
      `GET ${SALESFLARE_DEFAULT_URL}/accounts/16324690`,
      `GET ${SALESFLARE_DEFAULT_URL}/contacts?account=16324690&offset=0&limit=20`,
      `GET ${SALESFLARE_DEFAULT_URL}/opportunities?pipeline=93959&offset=0&limit=20`,
      `GET ${SALESFLARE_DEFAULT_URL}/tasks?completed=false&offset=0&limit=20`,
      `GET ${SALESFLARE_DEFAULT_URL}/pipelines`,
      `POST ${SALESFLARE_DEFAULT_URL}/accounts`,
      `POST ${SALESFLARE_DEFAULT_URL}/tasks`,
    ]);
    expect(JSON.parse(calls[7]!.body!)).toEqual({
      name: "New Corp",
      domain: "newcorp.io",
      website: "https://newcorp.io",
      description: "B2B SaaS",
      size: 42,
    });
    expect(JSON.parse(calls[8]!.body!)).toEqual({
      description: "Send proposal",
      account: 999,
      reminder_date: "2099-01-15T10:00:00Z",
    });
    for (const c of calls) {
      expect(c.writeTokenHeader).toBeNull();
    }
  });

  it("rejects invalid inputs with 0 calls and enforces payload, write outcome_unknown, pre-abort, HTTP error, and 4 MiB guards", async () => {
    let calls = 0;
    const guardClient = salesflareClient(HEADERS, async () => {
      calls += 1;
      return jsonResponse({});
    });

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["salesflare_get_account", { accountId: 0 }],
      ["salesflare_get_account", { accountId: -5 }],
      ["salesflare_list_accounts", { limit: 0 }],
      ["salesflare_list_accounts", { extra: true }],
      ["salesflare_create_account", { name: "" }],
      ["salesflare_create_account", { name: "Acme", website: "javascript:alert(1)" }],
      ["salesflare_create_task", { description: "Hi", reminderDate: "not-a-date" }],
    ];
    for (const [tool, params] of badCases) {
      await expect(guardClient.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "salesflare_invalid_arguments" },
      });
    }
    expect(calls).toBe(0);

    // Invalid {} payloads -> 502 salesflare_invalid_response on reads, 502 salesflare_outcome_unknown on writes
    await expect(guardClient.probe()).rejects.toMatchObject({ status: 502, details: { code: "salesflare_invalid_response" } });
    await expect(guardClient.invoke("salesflare_list_accounts", {})).rejects.toMatchObject({ status: 502, details: { code: "salesflare_invalid_response" } });
    await expect(guardClient.invoke("salesflare_create_account", { name: "Acme" })).rejects.toMatchObject({ status: 502, details: { code: "salesflare_outcome_unknown" } });

    // Array with {} -> 502 salesflare_invalid_response
    const badItemClient = salesflareClient(HEADERS, async () => jsonResponse([{}]));
    await expect(badItemClient.invoke("salesflare_list_contacts", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "salesflare_invalid_response" },
    });

    // HTTP 401 and 429
    const authErrClient = salesflareClient(HEADERS, async () => jsonResponse({ message: "Unauthorized" }, 401));
    await expect(authErrClient.probe()).rejects.toMatchObject({ status: 401, details: { code: "salesflare_auth_failed" } });

    const rateErrClient = salesflareClient(HEADERS, async () => jsonResponse({ message: "Too Many Requests" }, 429));
    await expect(rateErrClient.invoke("salesflare_list_pipelines", {})).rejects.toMatchObject({
      status: 429,
      details: { code: "salesflare_rate_limited" },
    });

    // Pre-aborted write -> 504 salesflare_deadline_exceeded with 0 calls
    let abortedCalls = 0;
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortClient = salesflareClient(HEADERS, async () => {
      abortedCalls += 1;
      return jsonResponse({ id: 1, name: "X" });
    }, preAborted.signal);
    await expect(preAbortClient.invoke("salesflare_create_account", { name: "X" })).rejects.toMatchObject({
      status: 504,
      details: { code: "salesflare_deadline_exceeded" },
    });
    expect(abortedCalls).toBe(0);

    // In-flight write abort AFTER dispatch -> 504 salesflare_outcome_unknown, 1 call, internal header stripped
    let inFlightCalls = 0;
    let seenWriteTokenHeader: string | null = "not-checked";
    const inFlightController = new AbortController();
    const inFlightClient = salesflareClient(
      HEADERS,
      async (_url, init) => {
        inFlightCalls += 1;
        seenWriteTokenHeader = new Headers(init.headers).get("x-paperclip-salesflare-write-token");
        inFlightController.abort();
        return new Promise<Response>(() => {});
      },
      inFlightController.signal,
    );
    await expect(inFlightClient.invoke("salesflare_create_task", { description: "In-flight" })).rejects.toMatchObject({
      status: 504,
      details: { code: "salesflare_outcome_unknown" },
    });
    expect(inFlightCalls).toBe(1);
    expect(seenWriteTokenHeader).toBeNull();

    // 4 MiB response cap
    const hugeClient = salesflareClient(HEADERS, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 128), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(hugeClient.invoke("salesflare_list_pipelines", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "salesflare_response_too_large" },
    });
  });
});
