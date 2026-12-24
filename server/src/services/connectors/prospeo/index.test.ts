import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  PROSPEO_API_URL,
  PROSPEO_METHOD,
  PROSPEO_TOOLS,
  isCurrentProspeoCatalogEntry,
  prospeoClient,
  prospeoRisk,
} from "./index.js";

const SECRET = "prospeo_secret_key_for_unit_tests_987654";
const AUTH_HEADERS = { Authorization: `Bearer ${SECRET}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Prospeo Track B REST connector", () => {
  it("registers in restConnectorFor with exact and trailing-slash URLs and exposes valid tool contracts", () => {
    for (const url of [PROSPEO_API_URL, `${PROSPEO_API_URL}/`]) {
      const connector = restConnectorFor({
        transport: "rest_api",
        config: { sourceTemplateKey: "prospeo", connectionMethodKey: PROSPEO_METHOD, url },
      });
      expect(connector?.sourceTemplateKey).toBe("prospeo");
      expect(connector?.tools).toHaveLength(5);
    }

    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "prospeo", connectionMethodKey: PROSPEO_METHOD, url: "https://evil.example.com" },
    })).toBeUndefined();

    for (const tool of PROSPEO_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(prospeoRisk(tool.name)).toBe("read");
      expect(isCurrentProspeoCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, prospeoRisk(tool.name)),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: prospeoRisk(tool.name),
      })).toBe(true);
    }
    expect(prospeoRisk("prospeo_unknown")).toBe("destructive");
  });

  it("rewrites Authorization Bearer to X-KEY on the wire and exercises probe + all 5 tools", async () => {
    const calls: Array<{ url: string; method: string; xKey: string | null; auth: string | null; body: unknown }> = [];
    const client = prospeoClient(AUTH_HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        xKey: h.get("X-KEY"),
        auth: h.get("Authorization"),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url === `${PROSPEO_API_URL}/account-information`) {
        return jsonResponse({
          error: false,
          response: { current_plan: "FREE", current_team_members: 1, remaining_credits: 100, used_credits: 0, extra: SECRET },
        });
      }
      if (url === `${PROSPEO_API_URL}/enrich-person`) {
        return jsonResponse({
          error: false,
          free_enrichment: false,
          person: { person_id: "p1", full_name: "Jane Doe", current_job_title: `VP ${SECRET}`, email: { email: "jane@acme.com", status: "VERIFIED" } },
          company: { company_id: "c1", name: "Acme", domain: "acme.com" },
        });
      }
      if (url === `${PROSPEO_API_URL}/enrich-company`) {
        return jsonResponse({
          error: false,
          free_enrichment: true,
          company: { company_id: "c2", name: "Stripe", domain: "stripe.com", website: "https://stripe.com" },
        });
      }
      if (url === `${PROSPEO_API_URL}/search-person`) {
        return jsonResponse({
          error: false,
          pagination: { current_page: 1, per_page: 25, total_page: 1, total_count: 1 },
          results: [{ person: { person_id: "p2", full_name: "Alex Smith" }, company: { name: "Beta" } }],
        });
      }
      if (url === `${PROSPEO_API_URL}/search-company`) {
        return jsonResponse({
          error: false,
          pagination: { current_page: 1, per_page: 25, total_page: 1, total_count: 1 },
          results: [{ company: { company_id: "c3", name: "Gamma", domain: "gamma.io" } }],
        });
      }
      return jsonResponse({ error: true }, 404);
    });

    expect(await client.probe()).toEqual({
      current_plan: "FREE",
      current_team_members: 1,
      remaining_credits: 100,
      used_credits: 0,
    });
    expect(await client.invoke("prospeo_get_account", {})).toMatchObject({ remaining_credits: 100 });

    const enrichedPerson = await client.invoke("prospeo_enrich_person", {
      fullName: "Jane Doe",
      companyWebsite: "acme.com",
      onlyVerifiedEmail: true,
    }) as { person: { current_job_title: string } };
    expect(enrichedPerson.person.current_job_title).not.toContain(SECRET);
    expect(enrichedPerson.person.current_job_title).toContain("[REDACTED]");

    expect(await client.invoke("prospeo_enrich_company", { companyWebsite: "stripe.com" })).toMatchObject({
      freeEnrichment: true,
      company: { name: "Stripe", domain: "stripe.com" },
    });
    expect(await client.invoke("prospeo_search_person", { page: 1, filters: { person_job_title: { include: ["CTO"] } } })).toMatchObject({
      results: [{ person: { full_name: "Alex Smith" } }],
    });
    expect(await client.invoke("prospeo_search_company", { page: 1, filters: { company_industry: { include: ["Software"] } } })).toMatchObject({
      results: [{ name: "Gamma", domain: "gamma.io" }],
    });

    expect(calls).toHaveLength(6);
    for (const c of calls) {
      expect(c.xKey).toBe(SECRET);
      expect(c.auth).toBeNull();
    }
    expect(calls[0]).toMatchObject({ url: `${PROSPEO_API_URL}/account-information`, method: "GET" });
    expect(calls[2]).toMatchObject({
      url: `${PROSPEO_API_URL}/enrich-person`,
      method: "POST",
      body: { only_verified_email: true, data: { full_name: "Jane Doe", company_website: "acme.com" } },
    });
    expect(calls[3]).toMatchObject({
      url: `${PROSPEO_API_URL}/enrich-company`,
      method: "POST",
      body: { data: { company_website: "stripe.com" } },
    });
  });

  it("rejects invalid arguments, error envelopes, HTTP errors, 4 MiB responses, and mid-flight abort", async () => {
    expect(() => prospeoClient({}, async () => jsonResponse({}))).toThrow(/Reconnect Prospeo/);

    let upstreamCalls = 0;
    const client = prospeoClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse({ error: true, error_code: "INVALID_API_KEY" }, 401);
    });
    await expect(client.invoke("prospeo_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("prospeo_enrich_person", {})).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("prospeo_enrich_company", {})).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("prospeo_search_person", { filters: {} })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("prospeo_search_company", { filters: {}, extra: 1 })).rejects.toMatchObject({ status: 422 });
    expect(upstreamCalls).toBe(0);
    await expect(client.probe()).rejects.toMatchObject({ status: 401 });

    const apiError = prospeoClient(AUTH_HEADERS, async () =>
      jsonResponse({ error: true, error_code: `NO_MATCH_${SECRET}_${"x".repeat(200)}` }, 200),
    );
    const apiErr = (await apiError.invoke("prospeo_enrich_company", { companyWebsite: "none.invalid" }).catch((e) => e)) as { status?: number; message?: unknown; details?: unknown };
    expect(apiErr).toMatchObject({ status: 422, details: { code: "prospeo_request_failed" } });
    expect(String(apiErr.message)).not.toContain(SECRET);
    expect(String(apiErr.message)).toContain("[REDACTED]");
    expect(String(apiErr.message).length).toBeLessThan(140);

    const malformed = prospeoClient(AUTH_HEADERS, async () => jsonResponse({ message: "Unavailable" }, 200));
    await expect(malformed.invoke("prospeo_enrich_company", { companyWebsite: "stripe.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "prospeo_invalid_response" },
    });

    const oversized = prospeoClient(AUTH_HEADERS, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 1024), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await expect(oversized.invoke("prospeo_enrich_company", { companyWebsite: "stripe.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "prospeo_output_limit" },
    });

    const controller = new AbortController();
    const aborting = prospeoClient(
      AUTH_HEADERS,
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          controller.abort();
        }),
      controller.signal,
    );
    await expect(aborting.invoke("prospeo_enrich_company", { companyWebsite: "stripe.com" })).rejects.toMatchObject({
      status: 504,
      details: { code: "prospeo_deadline_exceeded" },
    });
  });
});
