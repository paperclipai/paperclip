import { describe, expect, it, vi } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  NUMVERIFY_BASE_URL,
  NUMVERIFY_METHOD,
  NUMVERIFY_TOOLS,
  isCurrentNumverifyCatalogEntry,
  isNumverifyConnection,
  numverifyClient,
  numverifyRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("apilayer-numverify connector", () => {
  it("registers in REST_CONNECTORS with reviewed read-only catalog and descriptor hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "apilayer-numverify",
        connectionMethodKey: NUMVERIFY_METHOD,
        url: NUMVERIFY_BASE_URL,
      },
    };
    expect(isNumverifyConnection(conn)).toBe(true);
    expect(
      isNumverifyConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "apilayer-numverify",
          connectionMethodKey: NUMVERIFY_METHOD,
          url: "https://evil.example/api",
        },
      }),
    ).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("apilayer-numverify");

    expect(NUMVERIFY_TOOLS.map(tool => tool.name)).toEqual([
      "numverify_validate_phone",
      "numverify_list_countries",
    ]);
    for (const tool of NUMVERIFY_TOOLS) {
      const risk = numverifyRisk(tool.name);
      expect(risk).toBe("read");
      expect(
        isCurrentNumverifyCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(numverifyRisk("numverify_unlisted")).toBe("write");
  });

  it("injects access_key (stripping Authorization), validates phones, lists/paginates countries, and redacts raw + encoded keys", async () => {
    const secret = "nv_key+123/abc=99";
    const encodedSecret = encodeURIComponent(secret);
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const client = numverifyClient({ Authorization: `Bearer ${secret}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({ url, method: init.method ?? "GET", auth: headers.get("authorization") });
      if (url.includes("/countries")) {
        return jsonResponse({
          US: { country_name: `United States ${secret}`, dialling_code: "+1" },
          GB: { country_name: "United Kingdom", dialling_code: "+44" },
          CA: { country_name: "Canada", dialling_code: "+1" },
        });
      }
      return jsonResponse({
        valid: true,
        number: "14158586273",
        local_format: "4158586273",
        international_format: "+14158586273",
        country_prefix: "+1",
        country_code: "US",
        country_name: "United States of America",
        location: `Novato ${encodedSecret}`,
        carrier: `AT&T Mobility LLC ${secret}`,
        line_type: "mobile",
      });
    });

    const probed = await client.probe();
    expect(probed).toEqual({ connected: true, countryCount: 3 });

    const validated = (await client.invoke("numverify_validate_phone", {
      number: "+1 (415) 858-6273",
      country_code: "us",
    })) as Record<string, unknown>;
    expect(validated.valid).toBe(true);
    expect(JSON.stringify(validated)).not.toContain(secret);
    expect(JSON.stringify(validated)).not.toContain(encodedSecret);

    const page1 = (await client.invoke("numverify_list_countries", {
      query: "united",
      limit: 1,
      offset: 0,
    })) as { totalCount: number; count: number; hasMore: boolean; nextOffset: number | null; countries: Array<Record<string, unknown>> };
    expect(page1.totalCount).toBe(2);
    expect(page1.count).toBe(1);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffset).toBe(1);
    expect(JSON.stringify(page1)).not.toContain(secret);

    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.auth).toBeNull();
      expect(new URL(call.url).searchParams.get("access_key")).toBe(secret);
    }

    const validateUrl = new URL(calls[1]!.url);
    expect(validateUrl.origin + validateUrl.pathname).toBe(`${NUMVERIFY_BASE_URL}/validate`);
    expect(validateUrl.searchParams.get("number")).toBe("14158586273");
    expect(validateUrl.searchParams.get("country_code")).toBe("US");
    expect(validateUrl.searchParams.get("format")).toBe("1");
  });

  it("rejects invalid phone numbers, bad country codes, bad pagination, and unknown keys with zero upstream calls", async () => {
    const client = numverifyClient({ Authorization: "Bearer test_key" }, async () => {
      throw new Error("should not call upstream");
    });

    await expect(client.invoke("numverify_validate_phone", { number: "123" })).rejects.toMatchObject({
      status: 422,
      details: { code: "numverify_invalid_arguments" },
    });
    await expect(client.invoke("numverify_validate_phone", { number: "abc-def-ghij" })).rejects.toMatchObject({
      status: 422,
      details: { code: "numverify_invalid_arguments" },
    });
    await expect(
      client.invoke("numverify_validate_phone", { number: "14158586273", country_code: "USA" }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "numverify_invalid_arguments" },
    });
    await expect(
      client.invoke("numverify_validate_phone", { number: "14158586273", extra: 1 }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "numverify_invalid_arguments" },
    });
    await expect(client.invoke("numverify_list_countries", { offset: -1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "numverify_invalid_arguments" },
    });
    await expect(client.invoke("numverify_list_countries", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "numverify_invalid_arguments" },
    });
    await expect(client.invoke("numverify_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "numverify_unknown_tool" },
    });
  });

  it("handles bounded HTTP 429 retry + fail-fast, APILayer success:false errors, malformed payloads, 4 MiB cap, and AbortSignal", async () => {
    let retryCount = 0;
    const retryClient = numverifyClient({ Authorization: "Bearer ok" }, async () => {
      retryCount++;
      if (retryCount === 1) {
        return jsonResponse({ success: false, error: { code: 106 } }, 429, { "retry-after": "0" });
      }
      return jsonResponse({ US: { country_name: "United States", dialling_code: "+1" } });
    });
    expect(await retryClient.probe()).toEqual({ connected: true, countryCount: 1 });
    expect(retryCount).toBe(2);

    let failFastCalls = 0;
    const failFastClient = numverifyClient({ Authorization: "Bearer ok" }, async () => {
      failFastCalls++;
      return jsonResponse({ success: false, error: { code: 106 } }, 429, { "retry-after": "30" });
    });
    await expect(failFastClient.probe()).rejects.toMatchObject({
      status: 429,
      details: { code: "numverify_rate_limited" },
    });
    expect(failFastCalls).toBe(1);

    vi.useFakeTimers();
    try {
      const baseNow = new Date("2026-12-13T16:00:00.000Z").getTime();
      vi.setSystemTime(baseNow);

      let httpDateCalls = 0;
      const httpDateClient = numverifyClient(
        { Authorization: "Bearer ok" },
        async () => {
          httpDateCalls++;
          if (httpDateCalls === 1) {
            return jsonResponse({ success: false, error: { code: 106 } }, 429, {
              "retry-after": new Date(baseNow + 2000).toUTCString(),
            });
          }
          return jsonResponse({ US: { country_name: "United States", dialling_code: "+1" } });
        },
        undefined,
        baseNow + 30_000,
      );
      const httpDatePromise = httpDateClient.probe();
      await vi.advanceTimersByTimeAsync(2000);
      expect(await httpDatePromise).toEqual({ connected: true, countryCount: 1 });
      expect(httpDateCalls).toBe(2);

      const midWaitController = new AbortController();
      let midWaitCalls = 0;
      const midWaitClient = numverifyClient(
        { Authorization: "Bearer ok" },
        async () => {
          midWaitCalls++;
          return jsonResponse({ success: false, error: { code: 106 } }, 429, { "retry-after": "3" });
        },
        midWaitController.signal,
        baseNow + 30_000,
      );
      const midWaitPromise = midWaitClient.probe();
      const midWaitAssertion = expect(midWaitPromise).rejects.toMatchObject({
        status: 504,
        details: { code: "numverify_deadline_exceeded" },
      });
      await vi.advanceTimersByTimeAsync(500);
      midWaitController.abort();
      await midWaitAssertion;
      expect(midWaitCalls).toBe(1);

      let deadlineFailCalls = 0;
      const deadlineClient = numverifyClient(
        { Authorization: "Bearer ok" },
        async () => {
          deadlineFailCalls++;
          return jsonResponse({ success: false, error: { code: 106 } }, 429, { "retry-after": "3" });
        },
        undefined,
        Date.now() + 2000,
      );
      await expect(deadlineClient.probe()).rejects.toMatchObject({
        status: 429,
        details: { code: "numverify_rate_limited" },
      });
      expect(deadlineFailCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }

    const apiKeyErrClient = numverifyClient({ Authorization: "Bearer bad" }, async () =>
      jsonResponse({ success: false, error: { code: 101, type: "invalid_access_key" } }),
    );
    await expect(apiKeyErrClient.probe()).rejects.toMatchObject({
      status: 401,
      details: { code: "numverify_auth_failed" },
    });

    for (const badBody of [{}, [], { US: "bad" }]) {
      const badClient = numverifyClient({ Authorization: "Bearer ok" }, async () => jsonResponse(badBody));
      await expect(badClient.probe()).rejects.toMatchObject({
        status: 502,
        details: { code: "numverify_invalid_response" },
      });
    }

    const oversized = numverifyClient({ Authorization: "Bearer ok" }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 64), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(oversized.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "numverify_output_limit" },
    });

    const controller = new AbortController();
    controller.abort();
    const aborted = numverifyClient(
      { Authorization: "Bearer ok" },
      async () => jsonResponse({ US: { country_name: "United States", dialling_code: "+1" } }),
      controller.signal,
    );
    await expect(aborted.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "numverify_deadline_exceeded" },
    });
  });
});
