import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  ROCKET_REACH_API_URL,
  ROCKET_REACH_METHOD,
  ROCKET_REACH_TOOLS,
  isCurrentRocketReachCatalogEntry,
  isRocketReachConnection,
  rocketReachClient,
  rocketReachRisk,
  type RocketReachRequest,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("RocketReach REST connector", () => {
  it("matches only host-pinned RocketReach connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "rocket-reach",
        connectionMethodKey: ROCKET_REACH_METHOD,
        url: ROCKET_REACH_API_URL,
      },
    };
    expect(isRocketReachConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("rocket-reach");
    expect(isRocketReachConnection({
      transport: "rest_api",
      config: { ...valid.config, url: "https://evil.example/api/v2" },
    })).toBe(false);
    expect(isRocketReachConnection({
      transport: "rest_api",
      config: { ...valid.config, url: "https://api.rocketreach.co/api/v1" },
    })).toBe(false);
    expect(isRocketReachConnection({ ...valid, transport: "mcp_remote" })).toBe(false);

    expect(ROCKET_REACH_TOOLS).toHaveLength(6);
    for (const tool of ROCKET_REACH_TOOLS) {
      const risk = rocketReachRisk(tool.name);
      expect(risk).toBe("read");
      expect(tool.inputSchema).toMatchObject({ type: "object" });
      expect(isCurrentRocketReachCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      })).toBe(true);
    }
    expect(rocketReachRisk("rocket_reach_nonexistent")).toBe("destructive");
  });

  it("rewrites Authorization to Api-Key and executes probe plus all 6 RocketReach tools", async () => {
    const calls: Array<{ url: string; method: string; apiKey: string | null; auth: string | null; body: unknown }> = [];
    const request: RocketReachRequest = async (url, init) => {
      const hdrs = new Headers(init.headers);
      const parsedBody = typeof init.body === "string" ? JSON.parse(init.body) : null;
      calls.push({
        url,
        method: init.method ?? "GET",
        apiKey: hdrs.get("Api-Key"),
        auth: hdrs.get("Authorization"),
        body: parsedBody,
      });
      if (url.endsWith("/account")) {
        return jsonResponse({
          id: 42,
          first_name: "Ada",
          last_name: "Lovelace",
          email: "ada@example.com",
          state: "registered",
          credit_usage: [{ credit_type: "standard_lookup", allocated: 5, used: 0, remaining: 5 }],
        });
      }
      if (url.endsWith("/person/search")) {
        return jsonResponse({
          pagination: { start: 1, next: 2, total: 10 },
          profiles: [{
            id: 1001,
            status: "complete",
            name: "Jane Doe",
            current_title: "VP Sales",
            current_employer: "Acme",
            current_employer_domain: "acme.test",
            linkedin_url: "https://www.linkedin.com/in/janedoe",
            location: "Austin, TX",
            country_code: "US",
            teaser: { emails: ["acme.test"] },
          }],
        });
      }
      if (url.endsWith("/searchCompany")) {
        return jsonResponse({
          pagination: { total: 3, thisPage: 1, nextPage: 2, pageSize: 2 },
          companies: [{
            id: 2001,
            name: "Acme Corp",
            email_domain: "acme.test",
            ticker_symbol: null,
            industry_str: "Software",
            city: "Austin",
            region: "Texas",
            country_code: "US",
          }],
        });
      }
      if (url.includes("/person/lookup?")) {
        return jsonResponse({
          id: 1001,
          status: "complete",
          name: "Jane Doe",
          current_title: "VP Sales",
          current_employer: "Acme",
          current_work_email: "jane@acme.test",
          emails: [{ email: "jane@acme.test", smtp_valid: "valid" }],
        });
      }
      if (url.includes("/person/checkStatus?")) {
        return jsonResponse([
          { id: 1001, status: "complete", name: "Jane Doe", current_work_email: "jane@acme.test" },
        ]);
      }
      if (url.includes("/company/lookup?")) {
        return jsonResponse({
          id: 2001,
          name: "Acme Corp",
          domain: "acme.test",
          industry: "Software",
          num_employees: 250,
          founded_year: 2018,
          country_code: "US",
        });
      }
      return jsonResponse({ detail: "not found" }, 404);
    };

    const client = rocketReachClient({ Authorization: "Bearer rr-secret-key" }, request);

    expect(await client.probe()).toEqual({ ok: true, accountId: 42, email: "ada@example.com" });

    const account = await client.invoke("rocket_reach_get_account", {});
    expect(account).toMatchObject({ id: 42, email: "ada@example.com" });

    const people = await client.invoke("rocket_reach_search_people", {
      currentEmployer: ["Acme"],
      currentTitle: ["VP Sales"],
      pageSize: 2,
      start: 1,
      orderBy: "relevance",
    });
    expect(people).toMatchObject({ pagination: { total: 10 }, profiles: [{ id: 1001, name: "Jane Doe" }] });

    const companies = await client.invoke("rocket_reach_search_companies", {
      name: ["Acme"],
      pageSize: 2,
      start: 1,
    });
    expect(companies).toMatchObject({ pagination: { total: 3 }, companies: [{ id: 2001, name: "Acme Corp" }] });

    const person = await client.invoke("rocket_reach_lookup_person", {
      name: "Jane Doe",
      currentEmployer: "Acme",
    });
    expect(person).toMatchObject({ id: 1001, currentWorkEmail: "jane@acme.test" });

    const status = await client.invoke("rocket_reach_check_person_status", { ids: [1001, 1002] });
    expect(status).toMatchObject({ profiles: [{ id: 1001, status: "complete" }] });

    const company = await client.invoke("rocket_reach_lookup_company", { domain: "acme.test" });
    expect(company).toMatchObject({ id: 2001, name: "Acme Corp", numEmployees: 250 });

    expect(calls).toHaveLength(7);
    for (const call of calls) {
      expect(call.apiKey).toBe("rr-secret-key");
      expect(call.auth).toBeNull();
    }
    expect(calls[2]).toMatchObject({
      url: "https://api.rocketreach.co/api/v2/person/search",
      method: "POST",
      body: {
        query: { current_employer: ["Acme"], current_title: ["VP Sales"] },
        start: 1,
        page_size: 2,
        order_by: "relevance",
      },
    });
    expect(calls[3]).toMatchObject({
      url: "https://api.rocketreach.co/api/v2/searchCompany",
      method: "POST",
      body: { query: { name: ["Acme"] }, start: 1, page_size: 2 },
    });
    expect(calls[4].url).toBe("https://api.rocketreach.co/api/v2/person/lookup?name=Jane+Doe&current_employer=Acme");
    expect(calls[5].url).toBe("https://api.rocketreach.co/api/v2/person/checkStatus?ids=1001&ids=1002");
    expect(calls[6].url).toBe("https://api.rocketreach.co/api/v2/company/lookup?domain=acme.test");
  });

  it("rejects invalid and unknown-key inputs across all 6 tools without sending upstream requests", async () => {
    let calls = 0;
    const request: RocketReachRequest = async () => {
      calls += 1;
      return jsonResponse({});
    };
    const client = rocketReachClient({ Authorization: "Bearer rr-secret-key" }, request);

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["rocket_reach_get_account", { extra: true }],
      ["rocket_reach_search_people", {}],
      ["rocket_reach_search_people", { name: ["Ada"], extra: 1 }],
      ["rocket_reach_search_companies", {}],
      ["rocket_reach_search_companies", { name: ["Acme"], extra: 1 }],
      ["rocket_reach_lookup_person", {}],
      ["rocket_reach_lookup_person", { name: "Ada" }],
      ["rocket_reach_lookup_person", { id: 1, extra: true }],
      ["rocket_reach_check_person_status", { ids: [] }],
      ["rocket_reach_check_person_status", { ids: [1], extra: true }],
      ["rocket_reach_lookup_company", {}],
      ["rocket_reach_lookup_company", { domain: "acme.test", extra: true }],
    ];

    for (const [tool, input] of badCases) {
      await expect(client.invoke(tool, input)).rejects.toMatchObject({
        status: 422,
        details: { code: "rocket_reach_arguments_invalid" },
      });
    }
    await expect(client.invoke("rocket_reach_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "rocket_reach_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("rejects malformed 200 payloads, redacts secrets, enforces 4 MiB cap, and preserves search deadlines", async () => {
    const malformed = rocketReachClient(
      { Authorization: "Bearer rr-secret-leak-token" },
      async () => jsonResponse({ detail: "Unavailable" }),
    );
    await expect(malformed.invoke("rocket_reach_search_people", { name: ["Ada"] })).rejects.toMatchObject({
      status: 502,
      details: { code: "rocket_reach_invalid_response" },
    });
    await expect(malformed.invoke("rocket_reach_search_companies", { name: ["Acme"] })).rejects.toMatchObject({
      status: 502,
      details: { code: "rocket_reach_invalid_response" },
    });

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "rocket_reach_unauthorized"],
      [403, 403, "rocket_reach_unauthorized"],
      [404, 404, "rocket_reach_not_found"],
      [429, 429, "rocket_reach_rate_limited"],
      [500, 502, "rocket_reach_request_failed"],
    ] as const) {
      const failing = rocketReachClient(
        { Authorization: "Bearer rr-secret-leak-token" },
        async () => jsonResponse({ detail: `Error rr-secret-leak-token (${status})` }, status),
      );
      const err = await failing.invoke("rocket_reach_get_account", {}).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain("rr-secret-leak-token");
    }

    const huge = rocketReachClient(
      { Authorization: "Bearer rr-secret-key" },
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
    await expect(huge.invoke("rocket_reach_search_people", { name: ["Ada"] })).rejects.toMatchObject({
      status: 502,
      details: { code: "rocket_reach_output_limit" },
    });

    const controller = new AbortController();
    const slow = rocketReachClient(
      { Authorization: "Bearer rr-secret-key" },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
          controller.abort(new DOMException("timeout", "TimeoutError"));
        }),
      controller.signal,
      Date.now() + 5_000,
    );
    await expect(slow.invoke("rocket_reach_search_companies", { name: ["Acme"] })).rejects.toMatchObject({
      status: 504,
      details: { code: "rocket_reach_deadline_exceeded" },
    });
  });
});
