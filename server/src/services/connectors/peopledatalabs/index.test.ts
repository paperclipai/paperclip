import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  PEOPLEDATALABS_API_URL,
  PEOPLEDATALABS_METHOD,
  PEOPLEDATALABS_TOOLS,
  isCurrentPeopledatalabsCatalogEntry,
  isPeopledatalabsConnection,
  peopledatalabsClient,
  peopledatalabsRisk,
} from "./index.js";

const SECRET_KEY = "pdl_secret_api_key_do_not_leak_0123456789abcdef";
const AUTH_HEADERS = { "X-Api-Key": SECRET_KEY };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("People Data Labs reviewed REST connector", () => {
  it("registers in restConnectorFor, validates schemas, and maintains catalog parity", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "peopledatalabs",
        connectionMethodKey: PEOPLEDATALABS_METHOD,
        url: PEOPLEDATALABS_API_URL,
      },
    };
    const trailingSlashConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "peopledatalabs",
        connectionMethodKey: PEOPLEDATALABS_METHOD,
        url: `${PEOPLEDATALABS_API_URL}/`,
      },
    };
    expect(isPeopledatalabsConnection(conn)).toBe(true);
    expect(isPeopledatalabsConnection(trailingSlashConn)).toBe(true);
    expect(isPeopledatalabsConnection({ transport: "mcp_remote", config: conn.config })).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("peopledatalabs");
    expect(restConnectorFor(trailingSlashConn)?.sourceTemplateKey).toBe("peopledatalabs");

    expect(PEOPLEDATALABS_TOOLS).toHaveLength(7);
    for (const tool of PEOPLEDATALABS_TOOLS) {
      expect(tool.inputSchema?.type).toBe("object");
      const risk = peopledatalabsRisk(tool.name);
      expect(risk).toBe("read");
      expect(
        isCurrentPeopledatalabsCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(peopledatalabsRisk("peopledatalabs_unknown")).toBe("destructive");
  });

  it("probes /autocomplete with X-Api-Key only and redacts secrets from probe and tool outputs", async () => {
    const seen: Array<{ url: string; method: string; apiKey: string | null; auth: string | null }> = [];
    const client = peopledatalabsClient(AUTH_HEADERS, async (url, init) => {
      const hdrs = new Headers(init.headers);
      seen.push({
        url,
        method: init.method ?? "GET",
        apiKey: hdrs.get("x-api-key"),
        auth: hdrs.get("authorization"),
      });
      if (url === "https://api.peopledatalabs.com/v5/autocomplete?field=company&text=google&size=1") {
        return jsonResponse({ data: [{ name: "google", count: 100, meta: { leak: SECRET_KEY } }] });
      }
      if (url === "https://api.peopledatalabs.com/v5/company/clean?name=google") {
        return jsonResponse({
          id: "comp_1",
          name: "google",
          industry: `software ${SECRET_KEY}`,
          founded: 1998,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const probeResult = await client.probe();
    expect(seen[0]).toEqual({
      url: "https://api.peopledatalabs.com/v5/autocomplete?field=company&text=google&size=1",
      method: "GET",
      apiKey: SECRET_KEY,
      auth: null,
    });
    expect(JSON.stringify(probeResult)).not.toContain(SECRET_KEY);

    const companyResult = await client.invoke("peopledatalabs_clean_company", { name: "google" }) as {
      company: Record<string, unknown>;
    };
    expect(companyResult.company.id).toBe("comp_1");
    expect(JSON.stringify(companyResult)).not.toContain(SECRET_KEY);
  });

  it("handles clean, autocomplete, and enrichment endpoints with exact URLs and guards non-array data", async () => {
    const seen: Array<{ url: string; method: string }> = [];
    const client = peopledatalabsClient(AUTH_HEADERS, async (url, init) => {
      seen.push({ url, method: init.method ?? "GET" });
      if (url === "https://api.peopledatalabs.com/v5/autocomplete?field=skill&text=py&size=2") {
        return jsonResponse({ data: "not-an-array" });
      }
      if (url === "https://api.peopledatalabs.com/v5/location/clean?location=san+francisco") {
        return jsonResponse({ name: "san francisco, california, united states", locality: "san francisco" });
      }
      if (url === "https://api.peopledatalabs.com/v5/school/clean?name=stanford") {
        return jsonResponse({ id: "sch_1", name: "stanford university", type: "post-secondary institution" });
      }
      if (url === "https://api.peopledatalabs.com/v5/person/enrich?email=sean%40peopledatalabs.com&min_likelihood=5") {
        return jsonResponse({
          likelihood: 6,
          data: { id: "per_1", full_name: "sean thorne", job_company_name: "people data labs" },
        });
      }
      if (url === "https://api.peopledatalabs.com/v5/company/enrich?website=peopledatalabs.com") {
        return jsonResponse({
          likelihood: 9,
          id: "comp_pdl",
          name: "people data labs",
          website: "peopledatalabs.com",
        });
      }
      if (url === "https://api.peopledatalabs.com/v5/job_title/enrich?job_title=software+engineer") {
        return jsonResponse({
          data: { id: "software engineer", relevant_skills: ["python"], similar_job_titles: ["backend engineer"] },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(
      client.invoke("peopledatalabs_autocomplete", { field: "skill", text: "py", size: 2 }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "peopledatalabs_invalid_response" },
    });

    const loc = await client.invoke("peopledatalabs_clean_location", { location: "san francisco" }) as {
      location: Record<string, unknown>;
    };
    expect(loc.location.locality).toBe("san francisco");

    const school = await client.invoke("peopledatalabs_clean_school", { name: "stanford" }) as {
      school: Record<string, unknown>;
    };
    expect(school.school.id).toBe("sch_1");

    const person = await client.invoke("peopledatalabs_enrich_person", {
      email: "sean@peopledatalabs.com",
      minLikelihood: 5,
    }) as { likelihood: number; person: Record<string, unknown> };
    expect(person.likelihood).toBe(6);
    expect(person.person.id).toBe("per_1");

    const comp = await client.invoke("peopledatalabs_enrich_company", { website: "peopledatalabs.com" }) as {
      likelihood: number;
      company: Record<string, unknown>;
    };
    expect(comp.likelihood).toBe(9);
    expect(comp.company.id).toBe("comp_pdl");

    const title = await client.invoke("peopledatalabs_enrich_job_title", { jobTitle: "software engineer" }) as {
      jobTitle: Record<string, unknown>;
    };
    expect(title.jobTitle.id).toBe("software engineer");

    expect(seen.map(s => `${s.method} ${s.url}`)).toEqual([
      "GET https://api.peopledatalabs.com/v5/autocomplete?field=skill&text=py&size=2",
      "GET https://api.peopledatalabs.com/v5/location/clean?location=san+francisco",
      "GET https://api.peopledatalabs.com/v5/school/clean?name=stanford",
      "GET https://api.peopledatalabs.com/v5/person/enrich?email=sean%40peopledatalabs.com&min_likelihood=5",
      "GET https://api.peopledatalabs.com/v5/company/enrich?website=peopledatalabs.com",
      "GET https://api.peopledatalabs.com/v5/job_title/enrich?job_title=software+engineer",
    ]);
  });

  it("enforces 4 MiB output cap, abort cancellation, missing-key rejection, and per-tool invalid/unknown arguments", async () => {
    expect(() => peopledatalabsClient({}, async () => jsonResponse({}))).toThrowError(
      /Reconnect People Data Labs/,
    );

    const oversized = "x".repeat(4 * 1024 * 1024 + 128);
    const bigClient = peopledatalabsClient(AUTH_HEADERS, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(bigClient.invoke("peopledatalabs_clean_location", { location: "sf" })).rejects.toMatchObject({
      status: 502,
      details: { code: "peopledatalabs_output_limit" },
    });

    const abortController = new AbortController();
    const abortClient = peopledatalabsClient(
      AUTH_HEADERS,
      async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          abortController.abort();
        }),
      abortController.signal,
    );
    await expect(abortClient.invoke("peopledatalabs_clean_location", { location: "sf" })).rejects.toMatchObject({
      status: 504,
      details: { code: "peopledatalabs_deadline_exceeded" },
    });

    let upstreamCalls = 0;
    const strictClient = peopledatalabsClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse({});
    });
    const badCases: Array<[string, Record<string, unknown>]> = [
      ["peopledatalabs_autocomplete", { field: "invalid", text: "a" }],
      ["peopledatalabs_autocomplete", { field: "company", text: "a", extra: 1 }],
      ["peopledatalabs_clean_company", {}],
      ["peopledatalabs_clean_company", { name: "google", extra: 1 }],
      ["peopledatalabs_clean_location", { location: "" }],
      ["peopledatalabs_clean_location", { location: "sf", extra: 1 }],
      ["peopledatalabs_clean_school", {}],
      ["peopledatalabs_clean_school", { name: "mit", extra: 1 }],
      ["peopledatalabs_enrich_person", { name: "Only Name" }],
      ["peopledatalabs_enrich_person", { email: "a@b.com", extra: 1 }],
      ["peopledatalabs_enrich_company", {}],
      ["peopledatalabs_enrich_company", { name: "acme", extra: 1 }],
      ["peopledatalabs_enrich_job_title", { jobTitle: "" }],
      ["peopledatalabs_enrich_job_title", { jobTitle: "ceo", extra: 1 }],
    ];
    for (const [toolName, args] of badCases) {
      await expect(strictClient.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "peopledatalabs_invalid_arguments" },
      });
    }
    expect(upstreamCalls).toBe(0);
  });

  it("maps HTTP 401/403, 402, 429, and 5xx provider failures without leaking the API key", async () => {
    for (const [httpStatus, expectedStatus, pattern] of [
      [401, 401, /rejected this API key/i],
      [403, 403, /rejected this API key/i],
      [402, 402, /credits are exhausted/i],
      [429, 429, /rate-limited/i],
      [500, 502, /HTTP 500/i],
    ] as const) {
      const errClient = peopledatalabsClient(AUTH_HEADERS, async () =>
        new Response(JSON.stringify({ status: httpStatus, error: { message: `Leaked ${SECRET_KEY}` } }), {
          status: httpStatus,
          headers: { "content-type": "application/json" },
        }),
      );
      let caught: unknown;
      try {
        await errClient.invoke("peopledatalabs_clean_location", { location: "sf" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ status: expectedStatus, details: { code: "peopledatalabs_request_failed" } });
      expect((caught as Error).message).toMatch(pattern);
      expect((caught as Error).message).not.toContain(SECRET_KEY);
    }
  });
});
