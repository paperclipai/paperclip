import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  ABSTRACTAPI_API_URL,
  ABSTRACTAPI_TOOLS,
  abstractApiClient,
  abstractApiRisk,
  isAbstractApiConnection,
  isCurrentAbstractApiCatalogEntry,
} from "./index.js";

const SECRET_KEY = "abs_live_secret_key_9f8e7d6c5b4a";
const AUTH_HEADERS = { Authorization: `Bearer ${SECRET_KEY}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const SAMPLE_FULL = {
  email_address: "alice@example.com",
  suggested_correction: null,
  email_deliverability: {
    status: "deliverable",
    status_detail: "valid_email",
    is_format_valid: true,
    is_smtp_valid: true,
    is_mx_valid: true,
    mx_records: ["mx1.example.com", "mx2.example.com"],
  },
  email_sender: {
    first_name: "Alice",
    last_name: "Smith",
    email_provider_name: "Google",
    organization_name: "Example Inc",
    organization_type: "commercial",
  },
  email_domain: {
    domain: "example.com",
    domain_age: 10000,
    is_live_site: true,
    registrar: "IANA",
    registrar_url: "https://iana.org",
    date_registered: "1995-08-14",
    date_last_renewed: "2025-08-14",
    date_expires: "2026-08-13",
    is_risky_tld: false,
  },
  email_quality: {
    score: 0.95,
    is_free_email: false,
    is_username_suspicious: false,
    is_disposable: false,
    is_catchall: false,
    is_subaddress: false,
    is_role: false,
    is_dmarc_enforced: true,
    is_spf_strict: true,
    minimum_age: null,
  },
  email_risk: {
    address_risk_status: "low",
    domain_risk_status: "low",
  },
  email_breaches: {
    total_breaches: 1,
    date_first_breached: "2020-01-01",
    date_last_breached: "2020-01-01",
    breached_domains: [{ domain: "oldsite.test", date_breached: "2020-01-01" }],
  },
};

describe("Abstract API reviewed REST connector", () => {
  it("registers in restConnectorFor, validates schemas, and maintains catalog parity", () => {
    expect(ABSTRACTAPI_TOOLS).toHaveLength(5);
    expect(isAbstractApiConnection({ transport: "rest_api", config: { sourceTemplateKey: "abstractapi" } })).toBe(true);
    expect(isAbstractApiConnection({ transport: "rest_api", config: { serverUrl: ABSTRACTAPI_API_URL } })).toBe(true);
    expect(isAbstractApiConnection({ transport: "rest_api", config: { serverUrl: `${ABSTRACTAPI_API_URL}/` } })).toBe(true);
    expect(isAbstractApiConnection({ transport: "mcp", config: { serverUrl: ABSTRACTAPI_API_URL } })).toBe(false);
    expect(
      restConnectorFor({ transport: "rest_api", config: { serverUrl: `${ABSTRACTAPI_API_URL}/` } })?.sourceTemplateKey,
    ).toBe("abstractapi");

    for (const tool of ABSTRACTAPI_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(abstractApiRisk(tool.name)).toBe("read");
      expect(
        isCurrentAbstractApiCatalogEntry({
          toolName: tool.name,
          riskLevel: abstractApiRisk(tool.name),
          schemaHash: stableHash(tool.inputSchema),
          versionHash: descriptorHash(tool, abstractApiRisk(tool.name)),
        }),
      ).toBe(true);
    }
    expect(abstractApiRisk("abstractapi_unknown")).toBe("write");
    expect(
      isCurrentAbstractApiCatalogEntry({
        toolName: "abstractapi_unknown",
        riskLevel: "read",
        schemaHash: null,
        versionHash: "stale",
      }),
    ).toBe(false);
  });

  it("probes via api_key query param without forwarding Authorization and redacts secrets", async () => {
    const seen: Array<{ url: string; method: string; authHeader: string | null }> = [];
    const client = abstractApiClient(AUTH_HEADERS, async (url, init) => {
      const headers = new Headers(init.headers);
      seen.push({ url, method: init.method ?? "GET", authHeader: headers.get("authorization") });
      return jsonResponse({
        email_address: `probe@example.com ${SECRET_KEY}`,
        email_deliverability: { status: "deliverable" },
      });
    });

    const probeResult = await client.probe() as { ok: boolean; email_address: string; deliverability_status: string };
    expect(probeResult.ok).toBe(true);
    expect(probeResult.deliverability_status).toBe("deliverable");
    expect(probeResult.email_address).not.toContain(SECRET_KEY);
    expect(seen).toEqual([
      {
        url: `https://emailreputation.abstractapi.com/v1/?email=probe%40example.com&fields=email_deliverability&api_key=${SECRET_KEY}`,
        method: "GET",
        authHeader: null,
      },
    ]);

    expect(() => abstractApiClient({}, async () => jsonResponse({}))).toThrow(/missing or malformed/i);
  });

  it("handles all 5 read tools with exact URLs and guards malformed payloads", async () => {
    const seen: Array<{ method: string; url: string; authHeader: string | null }> = [];
    const client = abstractApiClient(AUTH_HEADERS, async (url, init) => {
      const headers = new Headers(init.headers);
      seen.push({ method: init.method ?? "GET", url, authHeader: headers.get("authorization") });
      return jsonResponse(SAMPLE_FULL);
    });

    const full = await client.invoke("abstractapi_email_report", {
      email: "alice@example.com",
      fields: ["email_deliverability", "email_risk"],
    }) as Record<string, unknown>;
    expect(full.email_address).toBe("alice@example.com");
    expect((full.email_deliverability as Record<string, unknown>).status).toBe("deliverable");

    const deliverability = await client.invoke("abstractapi_deliverability", {
      email: "alice@example.com",
    }) as Record<string, unknown>;
    expect((deliverability.email_deliverability as Record<string, unknown>).mx_records).toEqual([
      "mx1.example.com",
      "mx2.example.com",
    ]);

    const domain = await client.invoke("abstractapi_email_domain", {
      email: "alice@example.com",
    }) as Record<string, unknown>;
    expect((domain.email_domain as Record<string, unknown>).registrar).toBe("IANA");

    const risk = await client.invoke("abstractapi_email_risk", {
      email: "alice@example.com",
    }) as Record<string, unknown>;
    expect((risk.email_risk as Record<string, unknown>).address_risk_status).toBe("low");
    expect((risk.email_breaches as Record<string, unknown>).total_breaches).toBe(1);

    const sender = await client.invoke("abstractapi_email_sender", {
      email: "alice@example.com",
    }) as Record<string, unknown>;
    expect((sender.email_sender as Record<string, unknown>).organization_name).toBe("Example Inc");

    expect(seen).toEqual([
      {
        method: "GET",
        url: `https://emailreputation.abstractapi.com/v1/?email=alice%40example.com&fields=email_deliverability%2Cemail_risk&api_key=${SECRET_KEY}`,
        authHeader: null,
      },
      {
        method: "GET",
        url: `https://emailreputation.abstractapi.com/v1/?email=alice%40example.com&fields=email_deliverability%2Cemail_quality&api_key=${SECRET_KEY}`,
        authHeader: null,
      },
      {
        method: "GET",
        url: `https://emailreputation.abstractapi.com/v1/?email=alice%40example.com&fields=email_domain&api_key=${SECRET_KEY}`,
        authHeader: null,
      },
      {
        method: "GET",
        url: `https://emailreputation.abstractapi.com/v1/?email=alice%40example.com&fields=email_risk%2Cemail_breaches%2Cemail_quality&api_key=${SECRET_KEY}`,
        authHeader: null,
      },
      {
        method: "GET",
        url: `https://emailreputation.abstractapi.com/v1/?email=alice%40example.com&fields=email_sender&api_key=${SECRET_KEY}`,
        authHeader: null,
      },
    ]);

    for (const badBody of [
      {},
      null,
      { email_address: "alice@example.com", email_deliverability: { mx_records: "not-an-array" } },
      { email_address: "alice@example.com", email_breaches: { breached_domains: [null] } },
    ]) {
      const badClient = abstractApiClient(AUTH_HEADERS, async () => jsonResponse(badBody));
      const tool = "email_breaches" in (badBody ?? {})
        ? "abstractapi_email_risk"
        : "abstractapi_deliverability";
      await expect(badClient.invoke(tool, { email: "alice@example.com" })).rejects.toMatchObject({
        status: 502,
        details: { code: "abstractapi_invalid_response" },
      });
    }
  });

  it("enforces 4 MiB output cap, mid-flight abort cancellation, and per-tool invalid/unknown argument rejection", async () => {
    const oversized = "x".repeat(4 * 1024 * 1024 + 128);
    const bigClient = abstractApiClient(AUTH_HEADERS, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(
      bigClient.invoke("abstractapi_email_report", { email: "alice@example.com" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "abstractapi_output_limit" },
    });

    const abortController = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>(resolve => {
      markDispatched = resolve;
    });
    const abortClient = abstractApiClient(
      AUTH_HEADERS,
      async (_url, init) => {
        dispatched = true;
        markDispatched();
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
      abortController.signal,
    );
    const pending = abortClient.invoke("abstractapi_email_report", { email: "alice@example.com" });
    await dispatchedPromise;
    abortController.abort();
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "abstractapi_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);

    let upstreamCalls = 0;
    const strictClient = abstractApiClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse(SAMPLE_FULL);
    });
    const badCases: Array<[string, Record<string, unknown>]> = [
      ["abstractapi_email_report", { email: "not-an-email" }],
      ["abstractapi_email_report", { email: "alice@example.com", fields: ["unknown_section"] }],
      ["abstractapi_email_report", { email: "alice@example.com", fields: [] }],
      ["abstractapi_email_report", { email: "alice@example.com", extra: 1 }],
      ["abstractapi_deliverability", { email: "bad" }],
      ["abstractapi_deliverability", { email: "alice@example.com", extra: 1 }],
      ["abstractapi_email_domain", { email: "" }],
      ["abstractapi_email_domain", { email: "alice@example.com", extra: 1 }],
      ["abstractapi_email_risk", { email: "no-at-sign" }],
      ["abstractapi_email_risk", { email: "alice@example.com", extra: 1 }],
      ["abstractapi_email_sender", { email: "bad@" }],
      ["abstractapi_email_sender", { email: "alice@example.com", extra: 1 }],
    ];
    for (const [toolName, args] of badCases) {
      await expect(strictClient.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "abstractapi_invalid_arguments" },
      });
    }
    expect(upstreamCalls).toBe(0);
  });

  it("maps HTTP 401/403, 402, 422, 429, and 5xx provider failures without leaking the API key", async () => {
    for (const [httpStatus, expectedStatus, pattern] of [
      [401, 401, /rejected this API key/i],
      [403, 401, /rejected this API key/i],
      [402, 402, /quota or plan limit/i],
      [400, 422, /rejected the request/i],
      [422, 422, /rejected the request/i],
      [429, 429, /rate-limited/i],
      [500, 502, /HTTP 500/i],
    ] as const) {
      const errClient = abstractApiClient(AUTH_HEADERS, async () =>
        new Response(
          JSON.stringify({ error: { message: `Provider error leaking ${SECRET_KEY}` } }),
          {
            status: httpStatus,
            headers: {
              "content-type": "application/json",
              ...(httpStatus === 429 ? { "retry-after": "0" } : {}),
            },
          },
        ),
      );
      let caught: unknown;
      try {
        await errClient.invoke("abstractapi_email_report", { email: "alice@example.com" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ status: expectedStatus, details: { code: "abstractapi_request_failed" } });
      expect((caught as Error).message).toMatch(pattern);
      expect((caught as Error).message).not.toContain(SECRET_KEY);
    }

    let attempts = 0;
    const retryClient = abstractApiClient(AUTH_HEADERS, async () => {
      attempts++;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: { message: "Rate limit" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "0" },
        });
      }
      return jsonResponse(SAMPLE_FULL);
    });
    const recovered = await retryClient.invoke("abstractapi_email_domain", {
      email: "alice@example.com",
    }) as Record<string, unknown>;
    expect(attempts).toBe(2);
    expect((recovered.email_domain as Record<string, unknown>).domain).toBe("example.com");

    let httpDateAttempts = 0;
    const httpDateRetryClient = abstractApiClient(AUTH_HEADERS, async () => {
      httpDateAttempts++;
      if (httpDateAttempts === 1) {
        return new Response(JSON.stringify({ error: { message: "Rate limit" } }), {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": new Date(Date.now() - 1000).toUTCString(),
          },
        });
      }
      return jsonResponse(SAMPLE_FULL);
    });
    const httpDateRecovered = await httpDateRetryClient.invoke("abstractapi_email_domain", {
      email: "alice@example.com",
    }) as Record<string, unknown>;
    expect(httpDateAttempts).toBe(2);
    expect((httpDateRecovered.email_domain as Record<string, unknown>).domain).toBe("example.com");

    let longNumericAttempts = 0;
    const longNumericClient = abstractApiClient(AUTH_HEADERS, async () => {
      longNumericAttempts++;
      return new Response(JSON.stringify({ error: { message: "Rate limit" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "60" },
      });
    });
    await expect(
      longNumericClient.invoke("abstractapi_email_domain", { email: "alice@example.com" }),
    ).rejects.toMatchObject({ status: 429, details: { code: "abstractapi_request_failed" } });
    expect(longNumericAttempts).toBe(1);

    let futureDateAttempts = 0;
    const futureDateClient = abstractApiClient(
      AUTH_HEADERS,
      async () => {
        futureDateAttempts++;
        return new Response(JSON.stringify({ error: { message: "Rate limit" } }), {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": new Date(Date.now() + 60_000).toUTCString(),
          },
        });
      },
      undefined,
      Date.now() + 5_000,
    );
    await expect(
      futureDateClient.invoke("abstractapi_email_domain", { email: "alice@example.com" }),
    ).rejects.toMatchObject({ status: 429, details: { code: "abstractapi_request_failed" } });
    expect(futureDateAttempts).toBe(1);
  });
});
