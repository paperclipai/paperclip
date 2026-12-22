import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  OPENCAGE_BASE_URL,
  OPENCAGE_METHOD,
  OPENCAGE_TOOLS,
  isCurrentOpenCageCatalogEntry,
  isOpenCageConnection,
  openCageClient,
  openCageRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("opencage connector", () => {
  it("registers in REST_CONNECTORS with reviewed read-only catalog and descriptor hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "opencage",
        connectionMethodKey: OPENCAGE_METHOD,
        url: OPENCAGE_BASE_URL,
      },
    };
    expect(isOpenCageConnection(conn)).toBe(true);
    expect(
      isOpenCageConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "opencage",
          connectionMethodKey: OPENCAGE_METHOD,
          url: "https://evil.example",
        },
      }),
    ).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("opencage");

    expect(OPENCAGE_TOOLS.map(tool => tool.name)).toEqual([
      "opencage_forward_geocode",
      "opencage_reverse_geocode",
      "opencage_get_rate_limit",
    ]);
    for (const tool of OPENCAGE_TOOLS) {
      const risk = openCageRisk(tool.name);
      expect(risk).toBe("read");
      expect(
        isCurrentOpenCageCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(openCageRisk("opencage_unlisted")).toBe("write");
  });

  it("injects key query param (stripping Authorization), handles all 3 read tools, and redacts raw + encoded keys", async () => {
    const secret = "oc_key+123/abc=99";
    const encodedSecret = encodeURIComponent(secret);
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const client = openCageClient({ Authorization: `Bearer ${secret}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({ url, method: init.method ?? "GET", auth: headers.get("authorization") });
      const parsed = new URL(url);
      if (!parsed.searchParams.has("q")) {
        return jsonResponse(
          {
            rate: { limit: 2500, remaining: 2498, reset: 1797206400 },
            results: [],
            status: { code: 400, message: "missing or bad query" },
          },
          400,
        );
      }
      return jsonResponse({
        total_results: 1,
        rate: { limit: 2500, remaining: 2498, reset: 1797206400 },
        results: [
          {
            formatted: `Berlin, Germany ${secret} ${encodedSecret}`,
            confidence: 9,
            geometry: { lat: 52.517, lng: 13.388 },
            components: { city: "Berlin", country: "Germany", country_code: "de", postcode: "10117" },
            annotations: { timezone: { name: "Europe/Berlin" }, currency: { iso_code: "EUR" } },
          },
        ],
      });
    });

    expect(await client.probe()).toEqual({
      connected: true,
      rateLimit: 2500,
      rateRemaining: 2498,
    });

    const fwd = (await client.invoke("opencage_forward_geocode", {
      query: "Berlin",
      countrycode: "DE",
      language: "en",
      limit: 2,
      no_annotations: true,
    })) as Record<string, unknown>;
    expect(fwd.count).toBe(1);
    expect(JSON.stringify(fwd)).not.toContain(secret);
    expect(JSON.stringify(fwd)).not.toContain(encodedSecret);

    const rev = (await client.invoke("opencage_reverse_geocode", {
      lat: 52.517,
      lng: 13.388,
      language: "en",
      limit: 1,
    })) as { results: Array<{ timezone: string; currencyCode: string }> };
    expect(rev.results[0]).toMatchObject({ timezone: "Europe/Berlin", currencyCode: "EUR" });

    const rate = (await client.invoke("opencage_get_rate_limit", {})) as Record<string, unknown>;
    expect(rate).toEqual({ limit: 2500, remaining: 2498, reset: 1797206400 });

    expect(calls).toHaveLength(4);
    expect(new URL(calls[0]!.url).searchParams.has("q")).toBe(false);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.auth).toBeNull();
      expect(new URL(call.url).searchParams.get("key")).toBe(secret);
      expect(new URL(call.url).origin + new URL(call.url).pathname).toBe(`${OPENCAGE_BASE_URL}/json`);
    }
    const fwdUrl = new URL(calls[1]!.url);
    expect(fwdUrl.searchParams.get("q")).toBe("Berlin");
    expect(fwdUrl.searchParams.get("countrycode")).toBe("de");
    expect(fwdUrl.searchParams.get("language")).toBe("en");
    expect(fwdUrl.searchParams.get("no_annotations")).toBe("1");
    const revUrl = new URL(calls[2]!.url);
    expect(revUrl.searchParams.get("q")).toBe("52.517,13.388");
    expect(revUrl.searchParams.get("no_annotations")).toBe("0");
  });

  it("rejects invalid coordinates, bad country codes, and unknown keys with zero upstream calls", async () => {
    const client = openCageClient({ Authorization: "Bearer test_key" }, async () => {
      throw new Error("should not call upstream");
    });

    await expect(client.invoke("opencage_forward_geocode", { query: "" })).rejects.toMatchObject({
      status: 422,
      details: { code: "opencage_invalid_arguments" },
    });
    await expect(client.invoke("opencage_forward_geocode", { query: "Berlin", countrycode: "INVALID" })).rejects.toMatchObject({
      status: 422,
      details: { code: "opencage_invalid_arguments" },
    });
    await expect(client.invoke("opencage_forward_geocode", { query: "Berlin", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "opencage_invalid_arguments" },
    });
    await expect(client.invoke("opencage_reverse_geocode", { lat: 95, lng: 13 })).rejects.toMatchObject({
      status: 422,
      details: { code: "opencage_invalid_arguments" },
    });
    await expect(client.invoke("opencage_reverse_geocode", { lat: 52, lng: 13, extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "opencage_invalid_arguments" },
    });
    await expect(client.invoke("opencage_get_rate_limit", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "opencage_invalid_arguments" },
    });
    await expect(client.invoke("opencage_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "opencage_unknown_tool" },
    });
  });

  it("maps HTTP 401/402/403/429, guards malformed payloads, enforces 4 MiB cap, stays prototype-safe, and respects AbortSignal", async () => {
    const authFail = openCageClient({ Authorization: "Bearer bad" }, async () =>
      jsonResponse({ status: { code: 401 } }, 401),
    );
    await expect(authFail.probe()).rejects.toMatchObject({
      status: 401,
      details: { code: "opencage_auth_failed" },
    });

    const quota = openCageClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ status: { code: 402 } }, 402),
    );
    await expect(quota.invoke("opencage_forward_geocode", { query: "Berlin" })).rejects.toMatchObject({
      status: 402,
      details: { code: "opencage_quota_exceeded" },
    });

    const forbidden = openCageClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ status: { code: 403 } }, 403),
    );
    await expect(forbidden.invoke("opencage_get_rate_limit", {})).rejects.toMatchObject({
      status: 403,
      details: { code: "opencage_forbidden" },
    });

    const rateLimited = openCageClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ status: { code: 429 } }, 429),
    );
    await expect(rateLimited.invoke("opencage_forward_geocode", { query: "Berlin" })).rejects.toMatchObject({
      status: 429,
      details: { code: "opencage_rate_limited" },
    });

    const badPayload = openCageClient({ Authorization: "Bearer ok" }, async () => jsonResponse({}));
    await expect(badPayload.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "opencage_invalid_response" },
    });

    const missingRate = openCageClient({ Authorization: "Bearer ok" }, async () => jsonResponse({ results: [] }));
    await expect(missingRate.invoke("opencage_get_rate_limit", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "opencage_invalid_response" },
    });

    const protoSafe = openCageClient({ Authorization: "Bearer sec" }, async () =>
      new Response('{"results":[{"formatted":"Berlin","__proto__":{"polluted":true}}]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await protoSafe.invoke("opencage_forward_geocode", { query: "Berlin" });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const oversizedProbe = openCageClient({ Authorization: "Bearer ok" }, async () =>
      new Response("x".repeat(65 * 1024), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(oversizedProbe.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "opencage_output_limit" },
    });

    const oversized = openCageClient({ Authorization: "Bearer ok" }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 64), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(oversized.invoke("opencage_forward_geocode", { query: "Berlin" })).rejects.toMatchObject({
      status: 502,
      details: { code: "opencage_output_limit" },
    });

    const controller = new AbortController();
    controller.abort();
    const aborted = openCageClient(
      { Authorization: "Bearer ok" },
      async () => jsonResponse({ results: [] }),
      controller.signal,
    );
    await expect(aborted.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "opencage_deadline_exceeded" },
    });
  });
});
