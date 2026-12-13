import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  IPSTACK_API_URL,
  IPSTACK_METHOD,
  IPSTACK_TOOLS,
  ipstackClient,
  ipstackRisk,
  isCurrentIpstackCatalogEntry,
  isIpstackConnection,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const TEST_KEY = "ipstack_secret+key=9876543210";

describe("ipstack REST connector", () => {
  it("matches only host-pinned ipstack connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "ipstack",
        connectionMethodKey: IPSTACK_METHOD,
        url: IPSTACK_API_URL,
      },
    };
    expect(isIpstackConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("ipstack");
    expect(
      isIpstackConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "ipstack", connectionMethodKey: IPSTACK_METHOD, url: "https://evil.example.com" },
      }),
    ).toBe(false);
    expect(
      isIpstackConnection({
        transport: "mcp_remote",
        config: { sourceTemplateKey: "ipstack", connectionMethodKey: IPSTACK_METHOD, url: IPSTACK_API_URL },
      }),
    ).toBe(false);

    expect(IPSTACK_TOOLS.map((tool) => tool.name)).toEqual([
      "ipstack_lookup_ip",
      "ipstack_lookup_requester",
      "ipstack_bulk_lookup",
    ]);

    for (const tool of IPSTACK_TOOLS) {
      const risk = ipstackRisk(tool.name);
      expect(
        isCurrentIpstackCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(ipstackRisk("ipstack_unknown")).toBe("destructive");
  });

  it("strips Authorization, sends access_key query param, and executes probe plus all 3 tools", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const client = ipstackClient({ Authorization: `Bearer ${TEST_KEY}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({ url, auth: headers.get("authorization") });

      if (url.startsWith(`${IPSTACK_API_URL}/check?fields=ip%2Ccountry_code&`)) {
        return jsonResponse({ ip: "198.51.100.10", country_code: "US" });
      }
      if (url.startsWith(`${IPSTACK_API_URL}/8.8.8.8?`)) {
        return jsonResponse({
          ip: "8.8.8.8",
          type: "ipv4",
          hostname: "dns.google",
          continent_code: "NA",
          continent_name: "North America",
          country_code: "US",
          country_name: "United States",
          region_code: "CA",
          region_name: "California",
          city: "Mountain View",
          zip: "94043",
          latitude: 37.4056,
          longitude: -122.0775,
          location: {
            capital: "Washington D.C.",
            calling_code: "1",
            is_eu: false,
            country_flag_emoji: "🇺🇸",
            languages: [{ code: "en", name: "English" }],
          },
        });
      }
      if (url.startsWith(`${IPSTACK_API_URL}/check?`)) {
        return jsonResponse({ ip: "198.51.100.10", type: "ipv4", country_code: "US", city: "Austin" });
      }
      if (url.startsWith(`${IPSTACK_API_URL}/8.8.8.8,1.1.1.1?`)) {
        return jsonResponse([
          { ip: "8.8.8.8", type: "ipv4", country_code: "US" },
          { ip: "1.1.1.1", type: "ipv4", country_code: "AU" },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    expect(await client.probe()).toEqual({ ok: true, ip: "198.51.100.10", countryCode: "US" });

    expect(
      await client.invoke("ipstack_lookup_ip", { ip: "8.8.8.8", hostname: true, language: "en" }),
    ).toMatchObject({
      ip: "8.8.8.8",
      type: "ipv4",
      hostname: "dns.google",
      countryCode: "US",
      city: "Mountain View",
      latitude: 37.4056,
      longitude: -122.0775,
      location: { capital: "Washington D.C.", callingCode: "1", isEu: false },
    });

    expect(await client.invoke("ipstack_lookup_requester", {})).toMatchObject({
      ip: "198.51.100.10",
      countryCode: "US",
      city: "Austin",
    });

    expect(await client.invoke("ipstack_bulk_lookup", { ips: ["8.8.8.8", "1.1.1.1"] })).toMatchObject({
      count: 2,
      results: [
        { ip: "8.8.8.8", countryCode: "US" },
        { ip: "1.1.1.1", countryCode: "AU" },
      ],
    });

    const encodedKey = encodeURIComponent(TEST_KEY);
    expect(calls.every((call) => call.auth === null)).toBe(true);
    expect(calls.map((call) => call.url)).toEqual([
      `${IPSTACK_API_URL}/check?fields=ip%2Ccountry_code&access_key=${encodedKey}`,
      `${IPSTACK_API_URL}/8.8.8.8?hostname=1&language=en&access_key=${encodedKey}`,
      `${IPSTACK_API_URL}/check?access_key=${encodedKey}`,
      `${IPSTACK_API_URL}/8.8.8.8,1.1.1.1?access_key=${encodedKey}`,
    ]);
  });

  it("rejects invalid and unknown-key arguments across all 3 tools with zero upstream calls", async () => {
    let calls = 0;
    const client = ipstackClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => {
      calls += 1;
      return jsonResponse({ ip: "8.8.8.8" });
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["ipstack_lookup_ip", { ip: "." }],
      ["ipstack_lookup_ip", { ip: ".." }],
      ["ipstack_lookup_ip", { ip: "not-an-ip" }],
      ["ipstack_lookup_ip", { ip: "8.8.8.8", language: "xx" }],
      ["ipstack_lookup_ip", { ip: "8.8.8.8", extra: true }],
      ["ipstack_lookup_requester", { extra: true }],
      ["ipstack_bulk_lookup", { ips: [] }],
      ["ipstack_bulk_lookup", { ips: ["8.8.8.8", ".."] }],
      ["ipstack_bulk_lookup", { ips: ["8.8.8.8"], extra: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "ipstack_arguments_invalid" },
      });
    }

    await expect(client.invoke("ipstack_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "ipstack_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("validates malformed payloads, maps APILayer error envelopes, redacts raw and encoded keys, enforces 4 MiB cap, and handles active aborts", async () => {
    const emptyObj = ipstackClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => jsonResponse({}));
    await expect(emptyObj.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "ipstack_invalid_response" },
    });
    await expect(emptyObj.invoke("ipstack_lookup_ip", { ip: "8.8.8.8" })).rejects.toMatchObject({
      status: 502,
      details: { code: "ipstack_invalid_response" },
    });

    const nullArray = ipstackClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => jsonResponse([null]));
    await expect(nullArray.invoke("ipstack_bulk_lookup", { ips: ["8.8.8.8"] })).rejects.toMatchObject({
      status: 502,
      details: { code: "ipstack_invalid_response" },
    });

    const leakySuccess = ipstackClient({ Authorization: `Bearer ${TEST_KEY}` }, async () =>
      jsonResponse({
        ip: "8.8.8.8",
        city: `raw ${TEST_KEY} encoded ${encodeURIComponent(TEST_KEY)}`,
      }),
    );
    const sanitized = JSON.stringify(await leakySuccess.invoke("ipstack_lookup_ip", { ip: "8.8.8.8" }));
    expect(sanitized).not.toContain(TEST_KEY);
    expect(sanitized).not.toContain(encodeURIComponent(TEST_KEY));

    const seenFieldsUrls: string[] = [];
    const partialFields = ipstackClient({ Authorization: `Bearer ${TEST_KEY}` }, async (url) => {
      seenFieldsUrls.push(url);
      return jsonResponse({ country_code: "US", city: "Austin" });
    });
    expect(await partialFields.invoke("ipstack_lookup_ip", { ip: "8.8.8.8", fields: "country_code,city" })).toMatchObject({
      ip: null,
      countryCode: "US",
      city: "Austin",
    });
    expect(seenFieldsUrls[0]).toBe(
      `${IPSTACK_API_URL}/8.8.8.8?fields=ip%2Ccountry_code%2Ccity&access_key=${encodeURIComponent(TEST_KEY)}`,
    );

    vi.useFakeTimers();
    try {
      let retryAttempts = 0;
      const transient429 = ipstackClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => {
        retryAttempts += 1;
        if (retryAttempts === 1) {
          return jsonResponse({ success: false, error: { code: 106, type: "rate_limit_reached", info: "Slow down" } }, 429);
        }
        return jsonResponse({ ip: "8.8.8.8", country_code: "US" });
      });
      const probePromise = transient429.probe();
      await vi.advanceTimersByTimeAsync(1100);
      expect(await probePromise).toEqual({ ok: true, ip: "8.8.8.8", countryCode: "US" });
      expect(retryAttempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }

    let usageLimitCalls = 0;
    const exhaustedQuota = ipstackClient({ Authorization: `Bearer ${TEST_KEY}` }, async () => {
      usageLimitCalls += 1;
      return jsonResponse({ success: false, error: { code: 104, type: "usage_limit_reached", info: "Monthly quota exhausted" } }, 200);
    });
    await expect(exhaustedQuota.invoke("ipstack_lookup_requester", {})).rejects.toMatchObject({
      status: 429,
      details: { code: "ipstack_rate_limited" },
    });
    expect(usageLimitCalls).toBe(1);

    const apiLayerErrors: Array<[Record<string, unknown>, number, string]> = [
      [{ success: false, error: { code: 101, type: "invalid_access_key", info: `Bad key ${TEST_KEY}` } }, 401, "ipstack_unauthorized"],
      [{ success: false, error: { code: 303, type: "batch_not_supported_on_plan", info: "Upgrade required" } }, 403, "ipstack_forbidden"],
      [{ success: false, error: { code: 106, type: "rate_limit_reached", info: `Rate limited ${encodeURIComponent(TEST_KEY)}` } }, 429, "ipstack_rate_limited"],
    ];
    for (const [body, expectedStatus, expectedCode] of apiLayerErrors) {
      const apiErrClient = ipstackClient(
        { Authorization: `Bearer ${TEST_KEY}` },
        async () => jsonResponse(body, 200),
        undefined,
        Date.now() + 500,
      );
      const err = await apiErrClient.invoke("ipstack_lookup_requester", {}).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(TEST_KEY);
      expect(err.message).not.toContain(encodeURIComponent(TEST_KEY));
    }

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "ipstack_unauthorized"],
      [403, 403, "ipstack_forbidden"],
      [404, 404, "ipstack_not_found"],
      [429, 429, "ipstack_rate_limited"],
      [500, 502, "ipstack_request_failed"],
    ] as const) {
      const failing = ipstackClient(
        { Authorization: `Bearer ${TEST_KEY}` },
        async () => jsonResponse({ error: { info: `Rejected access_key=${encodeURIComponent(TEST_KEY)}` } }, status),
        undefined,
        Date.now() + 500,
      );
      const err = await failing.invoke("ipstack_lookup_ip", { ip: "8.8.8.8" }).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(TEST_KEY);
      expect(err.message).not.toContain(encodeURIComponent(TEST_KEY));
    }

    const huge = ipstackClient(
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
    await expect(huge.invoke("ipstack_lookup_ip", { ip: "8.8.8.8" })).rejects.toMatchObject({
      status: 502,
      details: { code: "ipstack_output_limit" },
    });

    const controller = new AbortController();
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    let signalAborted = false;
    const slow = ipstackClient(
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
    const pending = slow.invoke("ipstack_lookup_ip", { ip: "8.8.8.8" });
    await dispatchedPromise;
    controller.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "ipstack_deadline_exceeded" },
    });
    expect(signalAborted).toBe(true);
  });
});
