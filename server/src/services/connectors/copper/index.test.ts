import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  COPPER_BASE_URL,
  COPPER_METHOD,
  COPPER_TOOLS,
  copperClient,
  copperRisk,
  isCopperConnection,
  isCurrentCopperCatalogEntry,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

describe("copper connector", () => {
  it("registers in REST_CONNECTORS with reviewed read/write catalog and descriptor hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "copper",
        connectionMethodKey: COPPER_METHOD,
        url: COPPER_BASE_URL,
      },
    };
    expect(isCopperConnection(conn)).toBe(true);
    expect(
      isCopperConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "copper",
          connectionMethodKey: COPPER_METHOD,
          url: "https://evil.example",
        },
      }),
    ).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("copper");

    expect(COPPER_TOOLS.map(tool => tool.name)).toEqual([
      "copper_get_account",
      "copper_search_companies",
      "copper_get_company",
      "copper_search_people",
      "copper_get_person",
      "copper_search_opportunities",
      "copper_search_tasks",
      "copper_create_task",
      "copper_create_company",
    ]);
    for (const tool of COPPER_TOOLS) {
      const risk = copperRisk(tool.name);
      expect(risk).toBe(tool.name.startsWith("copper_create_") ? "write" : "read");
      expect(
        isCurrentCopperCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(copperRisk("copper_unlisted")).toBe("write");
  });

  it("sends Copper auth headers (stripping Authorization), rewrites read-only POST searches, handles all 9 tools, and redacts secrets", async () => {
    const email = "ops@example.com";
    const apiKey = "cp_key+123/abc=99";
    const encodedKey = encodeURIComponent(apiKey);
    const rawCredential = `${email}:${apiKey}`;
    const calls: Array<{
      url: string;
      method: string;
      auth: string | null;
      token: string | null;
      app: string | null;
      userEmail: string | null;
      searchHeader: string | null;
      body: string | null;
    }> = [];

    const client = copperClient({ Authorization: `Bearer ${rawCredential}` }, async (url, init) => {
      const h = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: h.get("authorization"),
        token: h.get("x-pw-accesstoken"),
        app: h.get("x-pw-application"),
        userEmail: h.get("x-pw-useremail"),
        searchHeader: h.get("x-paperclip-copper-search-id"),
        body:
          typeof init.body === "string"
            ? init.body
            : init.body instanceof Uint8Array
              ? new TextDecoder().decode(init.body)
              : null,
      });
      if (url.endsWith("/account")) {
        return jsonResponse({
          id: 624353,
          name: `Acme CRM ${apiKey}`,
          primary_timezone: "America/Los_Angeles",
        });
      }
      if (url.endsWith("/companies/search")) {
        return jsonResponse([{ id: 101, name: `Beta Corp ${encodedKey}` }], 200, { "x-pw-total": "3" });
      }
      if (url.endsWith("/companies/101")) {
        return jsonResponse({ id: 101, name: "Beta Corp", details: rawCredential });
      }
      if (url.endsWith("/people/search")) {
        return jsonResponse([{ id: 202, name: "José Silva" }], 200);
      }
      if (url.endsWith("/people/202")) {
        return jsonResponse({ id: 202, name: "José Silva" });
      }
      if (url.endsWith("/opportunities/search")) {
        return jsonResponse([{ id: 303, name: "Enterprise Deal" }], 200, { "x-pw-total": "1" });
      }
      if (url.endsWith("/tasks/search")) {
        return jsonResponse([{ id: 404, name: "Follow up" }], 200, { "x-pw-total": "1" });
      }
      if (url.endsWith("/tasks")) {
        return jsonResponse({ id: 505, name: "Send deck" }, 200);
      }
      return jsonResponse({ id: 606, name: "New Co" }, 200);
    });

    expect(await client.probe()).toEqual({
      connected: true,
      accountId: 624353,
      accountName: "Acme CRM [REDACTED]",
      primaryTimezone: "America/Los_Angeles",
    });

    const account = (await client.invoke("copper_get_account", {})) as Record<string, unknown>;
    expect(account.id).toBe(624353);
    expect(JSON.stringify(account)).not.toContain(apiKey);

    const companies = (await client.invoke("copper_search_companies", {
      name: "Beta",
      page_number: 1,
      page_size: 1,
      sort_by: "name",
      sort_direction: "asc",
    })) as Record<string, unknown>;
    expect(companies).toMatchObject({ count: 1, totalCount: 3, pageNumber: 1, pageSize: 1, hasMore: true });
    expect(JSON.stringify(companies)).not.toContain(encodedKey);

    const company = (await client.invoke("copper_get_company", { company_id: 101 })) as Record<string, unknown>;
    expect(company.id).toBe(101);
    expect(JSON.stringify(company)).not.toContain(apiKey);

    const people = (await client.invoke("copper_search_people", {
      name: "José",
      company_id: 101,
    })) as Record<string, unknown>;
    expect(people).toMatchObject({ count: 1, totalCount: null, hasMore: null });

    const person = (await client.invoke("copper_get_person", { person_id: 202 })) as Record<string, unknown>;
    expect(person.id).toBe(202);

    const opps = (await client.invoke("copper_search_opportunities", {
      status: "Open",
      company_id: 101,
    })) as Record<string, unknown>;
    expect(opps).toMatchObject({ count: 1, totalCount: 1, hasMore: false });

    const tasks = (await client.invoke("copper_search_tasks", {
      statuses: ["Open"],
    })) as Record<string, unknown>;
    expect(tasks).toMatchObject({ count: 1, totalCount: 1, hasMore: false });

    const createdTask = (await client.invoke("copper_create_task", {
      name: "Send deck",
      priority: "High",
      related_resource: { id: 101, type: "company" },
    })) as Record<string, unknown>;
    expect(createdTask.id).toBe(505);

    const createdCo = (await client.invoke("copper_create_company", {
      name: "New Co",
      email_domain: "NEWCO.COM",
      tags: ["vip"],
    })) as Record<string, unknown>;
    expect(createdCo.id).toBe(606);

    expect(calls).toHaveLength(10);
    for (const call of calls) {
      expect(call.auth).toBeNull();
      expect(call.token).toBe(apiKey);
      expect(call.app).toBe("developer_api");
      expect(call.userEmail).toBe(email);
      expect(call.searchHeader).toBeNull();
    }
    expect(calls[2]!.url).toBe(`${COPPER_BASE_URL}/companies/search`);
    expect(calls[2]!.method).toBe("POST");
    expect(JSON.parse(calls[2]!.body!)).toEqual({
      page_number: 1,
      page_size: 1,
      name: "Beta",
      sort_by: "name",
      sort_direction: "asc",
    });
    expect(calls[4]!.method).toBe("POST");
    expect(JSON.parse(calls[4]!.body!)).toEqual({
      page_number: 1,
      page_size: 20,
      name: "José",
      company_id: 101,
    });
    expect(calls[8]!.url).toBe(`${COPPER_BASE_URL}/tasks`);
    expect(calls[8]!.method).toBe("POST");
    expect(JSON.parse(calls[8]!.body!)).toEqual({
      name: "Send deck",
      priority: "High",
      related_resource: { id: 101, type: "company" },
    });
    expect(calls[9]!.url).toBe(`${COPPER_BASE_URL}/companies`);
    expect(calls[9]!.method).toBe("POST");
    expect(JSON.parse(calls[9]!.body!)).toEqual({
      name: "New Co",
      email_domain: "newco.com",
      tags: ["vip"],
    });
  });

  it("rejects malformed credentials, invalid inputs, and unknown keys with zero upstream calls", async () => {
    expect(() => copperClient({ Authorization: "Bearer missing-colon" })).toThrowError();
    expect(() => copperClient({ Authorization: "Bearer not-an-email:secret" })).toThrowError();

    const client = copperClient({ Authorization: "Bearer ops@example.com:secret" }, async () => {
      throw new Error("should not call upstream");
    });

    await expect(client.invoke("copper_get_account", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "copper_invalid_arguments" },
    });
    await expect(client.invoke("copper_search_companies", { page_size: 500 })).rejects.toMatchObject({
      status: 422,
      details: { code: "copper_invalid_arguments" },
    });
    await expect(client.invoke("copper_search_companies", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "copper_invalid_arguments" },
    });
    await expect(client.invoke("copper_get_company", { company_id: 0 })).rejects.toMatchObject({
      status: 422,
      details: { code: "copper_invalid_arguments" },
    });
    await expect(client.invoke("copper_search_people", { sort_direction: "sideways" })).rejects.toMatchObject({
      status: 422,
      details: { code: "copper_invalid_arguments" },
    });
    await expect(client.invoke("copper_get_person", { person_id: "abc" })).rejects.toMatchObject({
      status: 422,
      details: { code: "copper_invalid_arguments" },
    });
    await expect(client.invoke("copper_search_opportunities", { status: "Bogus" })).rejects.toMatchObject({
      status: 422,
      details: { code: "copper_invalid_arguments" },
    });
    await expect(client.invoke("copper_search_tasks", { statuses: ["Pending"] })).rejects.toMatchObject({
      status: 422,
      details: { code: "copper_invalid_arguments" },
    });
    await expect(client.invoke("copper_create_task", { name: "" })).rejects.toMatchObject({
      status: 422,
      details: { code: "copper_invalid_arguments" },
    });
    await expect(
      client.invoke("copper_create_task", { name: "Ok", related_resource: { id: 1, type: "invalid" } }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "copper_invalid_arguments" },
    });
    await expect(
      client.invoke("copper_create_company", { name: "Ok", email_domain: "https://bad" }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "copper_invalid_arguments" },
    });
    await expect(client.invoke("copper_create_company", { name: "Ok", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "copper_invalid_arguments" },
    });
    await expect(client.invoke("copper_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "copper_unknown_tool" },
    });
  });

  it("maps HTTP 401/403/404/429, guards malformed payloads, enforces 4 MiB cap, respects AbortSignal, and stays prototype-safe", async () => {
    const authFail = copperClient({ Authorization: "Bearer ops@example.com:bad" }, async () =>
      jsonResponse({ error: "Unauthorized" }, 401),
    );
    await expect(authFail.probe()).rejects.toMatchObject({
      status: 401,
      details: { code: "copper_auth_failed" },
    });

    const forbidden = copperClient({ Authorization: "Bearer ops@example.com:ok" }, async () =>
      jsonResponse({ error: "Forbidden" }, 403),
    );
    await expect(forbidden.invoke("copper_get_company", { company_id: 1 })).rejects.toMatchObject({
      status: 403,
      details: { code: "copper_forbidden" },
    });

    const notFound = copperClient({ Authorization: "Bearer ops@example.com:ok" }, async () =>
      jsonResponse({ error: "Not found" }, 404),
    );
    await expect(notFound.invoke("copper_get_person", { person_id: 999 })).rejects.toMatchObject({
      status: 404,
      details: { code: "copper_not_found" },
    });

    const rateLimited = copperClient({ Authorization: "Bearer ops@example.com:ok" }, async () =>
      jsonResponse({ error: "Rate limit" }, 429),
    );
    await expect(rateLimited.invoke("copper_search_companies", {})).rejects.toMatchObject({
      status: 429,
      details: { code: "copper_rate_limited" },
    });

    const badSearch = copperClient({ Authorization: "Bearer ops@example.com:ok" }, async () =>
      jsonResponse({ not: "an-array" }),
    );
    await expect(badSearch.invoke("copper_search_companies", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "copper_invalid_response" },
    });

    const badWrite = copperClient({ Authorization: "Bearer ops@example.com:ok" }, async () =>
      jsonResponse({ unexpected: true }),
    );
    await expect(badWrite.invoke("copper_create_task", { name: "Test" })).rejects.toMatchObject({
      status: 502,
      details: { code: "copper_outcome_unknown" },
    });

    const protoSafe = copperClient({ Authorization: "Bearer ops@example.com:sec" }, async () =>
      new Response('{"id":1,"name":"Safe","__proto__":{"polluted":true}}', {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const out = (await protoSafe.invoke("copper_get_account", {})) as Record<string, unknown>;
    expect(out.id).toBe(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const oversized = copperClient({ Authorization: "Bearer ops@example.com:ok" }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 64), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(oversized.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "copper_output_limit" },
    });

    const networkErrorClient = copperClient({ Authorization: "Bearer ops@example.com:ok" }, async () => {
      throw new Error("socket hang up");
    });
    let readErrMsg = "";
    try {
      await networkErrorClient.invoke("copper_get_account", {});
    } catch (err) {
      expect(err).toMatchObject({ status: 502, details: { code: "copper_outcome_unknown" } });
      readErrMsg = (err as Error).message;
    }
    expect(readErrMsg).toContain("read request failed");
    expect(readErrMsg).not.toContain("write failed");

    let writeErrMsg = "";
    try {
      await networkErrorClient.invoke("copper_create_task", { name: "Test" });
    } catch (err) {
      expect(err).toMatchObject({ status: 502, details: { code: "copper_outcome_unknown" } });
      writeErrMsg = (err as Error).message;
    }
    expect(writeErrMsg).toContain("write failed");

    const controller = new AbortController();
    controller.abort();
    const aborted = copperClient(
      { Authorization: "Bearer ops@example.com:ok" },
      async () => jsonResponse({ id: 1, name: "Ok" }),
      controller.signal,
    );
    await expect(aborted.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "copper_deadline_exceeded" },
    });
  });
});
