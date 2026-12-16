import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  WHOISXML_API_URL,
  WHOISXML_AVAILABILITY_URL,
  WHOISXML_METHOD,
  WHOISXML_TOOLS,
  WHOISXML_USER_API_URL,
  isCurrentWhoisXmlCatalogEntry,
  isWhoisXmlConnection,
  whoisXmlClient,
  whoisXmlRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const TEST_KEY = "at_whoisxml_secret+key=9876543210";

describe("WhoisXML REST connector", () => {
  it("matches only host-pinned WhoisXML connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "whoisxml",
        connectionMethodKey: WHOISXML_METHOD,
        url: WHOISXML_API_URL,
      },
    };
    expect(isWhoisXmlConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("whoisxml");
    expect(
      isWhoisXmlConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "whoisxml", connectionMethodKey: WHOISXML_METHOD, url: "https://evil.example.com" },
      }),
    ).toBe(false);
    expect(
      isWhoisXmlConnection({
        transport: "mcp_remote",
        config: { sourceTemplateKey: "whoisxml", connectionMethodKey: WHOISXML_METHOD, url: WHOISXML_API_URL },
      }),
    ).toBe(false);

    expect(WHOISXML_TOOLS.map((tool) => tool.name)).toEqual([
      "whoisxml_lookup_whois",
      "whoisxml_lookup_dns",
      "whoisxml_check_availability",
      "whoisxml_get_balance",
    ]);

    for (const tool of WHOISXML_TOOLS) {
      const risk = whoisXmlRisk(tool.name);
      expect(
        isCurrentWhoisXmlCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(whoisXmlRisk("whoisxml_unknown")).toBe("destructive");
  });

  it("strips Authorization, routes across all 3 official hosts with apiKey query param, and executes probe plus all 4 tools", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const client = whoisXmlClient({ Authorization: `Bearer ${TEST_KEY}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({ url, auth: headers.get("authorization") });

      if (url.startsWith(`${WHOISXML_USER_API_URL}/service/account-balance?`)) {
        return jsonResponse({
          data: [
            { product_id: 1, product: { id: 1, name: "WHOIS API" }, credits: 500 },
            { product_id: 26, product: { id: 26, name: "DNS Lookup API" }, credits: 1000 },
          ],
        });
      }
      if (url.startsWith(`${WHOISXML_API_URL}/whoisserver/WhoisService?`)) {
        return jsonResponse({
          WhoisRecord: {
            domainName: "example.com",
            registrarName: "RESERVED-Internet Assigned Numbers Authority",
            createdDate: "1995-08-14T04:00:00Z",
            updatedDate: "2024-08-14T07:01:34Z",
            expiresDate: "2025-08-13T04:00:00Z",
            estimatedDomainAge: 10950,
            status: "clientDeleteProhibited",
            nameServers: { hostNames: ["a.iana-servers.net", "b.iana-servers.net"] },
            registrant: { organization: "IANA", country: "UNITED STATES", countryCode: "US", telephone: "555-0100" },
            rawText: "HUGE RAW TEXT SHOULD NOT APPEAR",
          },
        });
      }
      if (url.startsWith(`${WHOISXML_API_URL}/whoisserver/DNSService?`)) {
        return jsonResponse({
          DNSData: {
            domainName: "example.com",
            dnsTypes: "A,NS",
            dnsRecords: [
              { dnsType: "A", name: "example.com.", ttl: 3600, address: "93.184.216.34" },
              { dnsType: "NS", name: "example.com.", ttl: 86400, target: "a.iana-servers.net." },
            ],
          },
        });
      }
      if (url.startsWith(`${WHOISXML_AVAILABILITY_URL}/api/v1?`)) {
        return jsonResponse({
          DomainInfo: { domainName: "example.com", domainAvailability: "UNAVAILABLE" },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    expect(await client.probe()).toEqual({ ok: true, productCount: 2 });

    expect(await client.invoke("whoisxml_lookup_whois", { domainName: "Example.com" })).toEqual({
      domainName: "example.com",
      registrarName: "RESERVED-Internet Assigned Numbers Authority",
      createdDate: "1995-08-14T04:00:00Z",
      updatedDate: "2024-08-14T07:01:34Z",
      expiresDate: "2025-08-13T04:00:00Z",
      estimatedDomainAge: 10950,
      status: "clientDeleteProhibited",
      nameServers: ["a.iana-servers.net", "b.iana-servers.net"],
      registrantOrganization: "IANA",
      registrantCountry: "UNITED STATES",
      registrantCountryCode: "US",
      dataError: null,
    });

    expect(await client.invoke("whoisxml_lookup_dns", { domainName: "example.com", types: "A,NS", limit: 1, offset: 0 })).toEqual({
      domainName: "example.com",
      dnsTypes: "A,NS",
      totalCount: 2,
      hasMore: true,
      nextOffset: 1,
      records: [{ dnsType: "A", name: "example.com.", ttl: 3600, address: "93.184.216.34", target: null, priority: null, strings: null }],
    });

    expect(await client.invoke("whoisxml_check_availability", { domainName: "example.com" })).toEqual({
      domainName: "example.com",
      domainAvailability: "UNAVAILABLE",
      available: false,
    });

    expect(await client.invoke("whoisxml_get_balance", {})).toEqual({
      count: 2,
      products: [
        { productId: 1, productName: "WHOIS API", credits: 500 },
        { productId: 26, productName: "DNS Lookup API", credits: 1000 },
      ],
    });

    const encodedKey = encodeURIComponent(TEST_KEY);
    expect(calls.every((call) => call.auth === null)).toBe(true);
    expect(calls.map((call) => call.url)).toEqual([
      `${WHOISXML_USER_API_URL}/service/account-balance?apiKey=${encodedKey}`,
      `${WHOISXML_API_URL}/whoisserver/WhoisService?domainName=example.com&outputFormat=JSON&apiKey=${encodedKey}`,
      `${WHOISXML_API_URL}/whoisserver/DNSService?domainName=example.com&type=A%2CNS&outputFormat=JSON&apiKey=${encodedKey}`,
      `${WHOISXML_AVAILABILITY_URL}/api/v1?domainName=example.com&outputFormat=JSON&apiKey=${encodedKey}`,
      `${WHOISXML_USER_API_URL}/service/account-balance?apiKey=${encodedKey}`,
    ]);

    const specialClient = whoisXmlClient({ Authorization: `Bearer ${TEST_KEY}` }, async (url) => {
      if (url.startsWith(`${WHOISXML_API_URL}/whoisserver/DNSService?`)) {
        const parsed = new URL(url);
        return jsonResponse({
          DNSData: {
            domainName: parsed.searchParams.get("domainName"),
            dnsTypes: "SOA,CAA,SRV",
            dnsRecords: [
              {
                dnsType: "SOA",
                name: "example.xn--p1ai.",
                ttl: 3600,
                admin: "hostmaster.example.xn--p1ai.",
                host: "ns1.example.xn--p1ai.",
                serial: 2026121301,
                refresh: 7200,
                retry: 900,
                expire: 1209600,
                minimum: 86400,
              },
              {
                dnsType: "CAA",
                name: "example.xn--p1ai.",
                ttl: 300,
                flags: 0,
                tag: "issue",
                value: "letsencrypt.org",
              },
              {
                dnsType: "SRV",
                name: "_sip._tcp.example.com.",
                ttl: 600,
                priority: 10,
                weight: 60,
                port: 5060,
                target: "sipserver.example.com.",
              },
            ],
          },
        });
      }
      if (url.startsWith(`${WHOISXML_API_URL}/whoisserver/WhoisService?`)) {
        return jsonResponse({ WhoisRecord: { domainName: "example.xn--p1ai", registrarName: "RU-CENTER" } });
      }
      if (url.startsWith(`${WHOISXML_AVAILABILITY_URL}/api/v1?`)) {
        return jsonResponse({ DomainInfo: { domainName: "example.xn--p1ai", domainAvailability: "AVAILABLE" } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    expect(await specialClient.invoke("whoisxml_lookup_whois", { domainName: "example.xn--p1ai" })).toMatchObject({
      domainName: "example.xn--p1ai",
      registrarName: "RU-CENTER",
    });
    expect(await specialClient.invoke("whoisxml_check_availability", { domainName: "example.xn--p1ai" })).toEqual({
      domainName: "example.xn--p1ai",
      domainAvailability: "AVAILABLE",
      available: true,
    });
    expect(
      await specialClient.invoke("whoisxml_lookup_dns", { domainName: "_sip._tcp.example.com", types: "SOA,CAA,SRV" }),
    ).toEqual({
      domainName: "_sip._tcp.example.com",
      dnsTypes: "SOA,CAA,SRV",
      totalCount: 3,
      hasMore: false,
      nextOffset: null,
      records: [
        {
          dnsType: "SOA",
          name: "example.xn--p1ai.",
          ttl: 3600,
          address: null,
          target: null,
          priority: null,
          strings: null,
          admin: "hostmaster.example.xn--p1ai.",
          host: "ns1.example.xn--p1ai.",
          serial: 2026121301,
          refresh: 7200,
          retry: 900,
          expire: 1209600,
          minimum: 86400,
        },
        {
          dnsType: "CAA",
          name: "example.xn--p1ai.",
          ttl: 300,
          address: null,
          target: null,
          priority: null,
          strings: null,
          flags: 0,
          tag: "issue",
          value: "letsencrypt.org",
        },
        {
          dnsType: "SRV",
          name: "_sip._tcp.example.com.",
          ttl: 600,
          address: null,
          target: "sipserver.example.com.",
          priority: 10,
          strings: null,
          port: 5060,
          weight: 60,
        },
      ],
    });
    expect(
      await specialClient.invoke("whoisxml_lookup_dns", { domainName: "_dmarc.example.com", types: "TXT" }),
    ).toMatchObject({ domainName: "_dmarc.example.com" });
  });

  it("rejects invalid and unknown-key arguments across all 4 tools with zero upstream calls", async () => {
    let calls = 0;
    const client = whoisXmlClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => {
      calls += 1;
      return jsonResponse({ data: [] });
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["whoisxml_lookup_whois", { domainName: "." }],
      ["whoisxml_lookup_whois", { domainName: ".." }],
      ["whoisxml_lookup_whois", { domainName: "https://example.com" }],
      ["whoisxml_lookup_whois", { domainName: "example.com", extra: true }],
      ["whoisxml_lookup_dns", { domainName: "example.com", types: "INVALID" }],
      ["whoisxml_lookup_dns", { domainName: "example.com", limit: 0 }],
      ["whoisxml_lookup_dns", { domainName: "example.com", offset: -1 }],
      ["whoisxml_lookup_dns", { domainName: "example.com", extra: true }],
      ["whoisxml_check_availability", { domainName: "not_a_domain" }],
      ["whoisxml_check_availability", { domainName: "example.com", extra: true }],
      ["whoisxml_get_balance", { extra: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "whoisxml_arguments_invalid" },
      });
    }

    await expect(client.invoke("whoisxml_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "whoisxml_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("validates malformed payloads, maps ErrorMessage envelopes, redacts raw and encoded keys, enforces 4 MiB cap, and handles active aborts", async () => {
    const emptyObj = whoisXmlClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => jsonResponse({}));
    await expect(emptyObj.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "whoisxml_invalid_response" },
    });
    await expect(emptyObj.invoke("whoisxml_lookup_whois", { domainName: "example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "whoisxml_invalid_response" },
    });

    const nullDnsEntry = whoisXmlClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({ DNSData: { domainName: "example.com", dnsRecords: [null] } }),
    );
    await expect(nullDnsEntry.invoke("whoisxml_lookup_dns", { domainName: "example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "whoisxml_invalid_response" },
    });

    const leakySuccess = whoisXmlClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({
        WhoisRecord: {
          domainName: "example.com",
          registrarName: `raw ${TEST_KEY} encoded ${encodeURIComponent(TEST_KEY)}`,
        },
      }),
    );
    const sanitized = JSON.stringify(await leakySuccess.invoke("whoisxml_lookup_whois", { domainName: "example.com" }));
    expect(sanitized).not.toContain(TEST_KEY);
    expect(sanitized).not.toContain(encodeURIComponent(TEST_KEY));

    const errEnvelope = whoisXmlClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({ ErrorMessage: { errorCode: "API_KEY_05", msg: `Access restricted for ${TEST_KEY}` } }, 200),
    );
    const envelopeErr = await errEnvelope.invoke("whoisxml_lookup_whois", { domainName: "example.com" }).catch((e: unknown) => e);
    expect(envelopeErr).toBeInstanceOf(HttpError);
    if (!(envelopeErr instanceof HttpError)) throw new Error("Expected HttpError");
    expect(envelopeErr.status).toBe(401);
    expect(envelopeErr.details).toMatchObject({ code: "whoisxml_unauthorized" });
    expect(envelopeErr.message).not.toContain(TEST_KEY);

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "whoisxml_unauthorized"],
      [403, 403, "whoisxml_forbidden"],
      [404, 404, "whoisxml_not_found"],
      [429, 429, "whoisxml_rate_limited"],
      [500, 502, "whoisxml_request_failed"],
    ] as const) {
      const failing = whoisXmlClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
        jsonResponse({ messages: `Rejected apiKey=${encodeURIComponent(TEST_KEY)}` }, status),
      );
      const err = await failing.invoke("whoisxml_get_balance", {}).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(TEST_KEY);
      expect(err.message).not.toContain(encodeURIComponent(TEST_KEY));
    }

    const huge = whoisXmlClient(
      { Authorization: `Bearer ${TEST_KEY}` },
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
    await expect(huge.invoke("whoisxml_get_balance", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "whoisxml_output_limit" },
    });

    const controller = new AbortController();
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    let signalAborted = false;
    const slow = whoisXmlClient(
      { Authorization: `Bearer ${TEST_KEY}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
          markDispatched();
        }),
      controller.signal,
      Date.now() + 5_000,
    );
    const pending = slow.invoke("whoisxml_get_balance", {});
    await dispatchedPromise;
    controller.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "whoisxml_deadline_exceeded" },
    });
    expect(signalAborted).toBe(true);
  });
});
