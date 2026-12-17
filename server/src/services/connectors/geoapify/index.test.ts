import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  GEOAPIFY_BASE_URL,
  GEOAPIFY_METHOD,
  GEOAPIFY_TOOLS,
  geoapifyClient,
  geoapifyRisk,
  isCurrentGeoapifyCatalogEntry,
  isGeoapifyConnection,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("geoapify connector", () => {
  it("registers in REST_CONNECTORS with reviewed read-only catalog and descriptor hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "geoapify",
        connectionMethodKey: GEOAPIFY_METHOD,
        url: GEOAPIFY_BASE_URL,
      },
    };
    expect(isGeoapifyConnection(conn)).toBe(true);
    expect(
      isGeoapifyConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "geoapify",
          connectionMethodKey: GEOAPIFY_METHOD,
          url: "https://evil.example",
        },
      }),
    ).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("geoapify");

    expect(GEOAPIFY_TOOLS.map(tool => tool.name)).toEqual([
      "geoapify_geocode_search",
      "geoapify_geocode_reverse",
      "geoapify_autocomplete",
      "geoapify_search_places",
      "geoapify_ip_geolocation",
    ]);
    for (const tool of GEOAPIFY_TOOLS) {
      const risk = geoapifyRisk(tool.name);
      expect(risk).toBe("read");
      expect(
        isCurrentGeoapifyCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(geoapifyRisk("geoapify_unlisted")).toBe("write");
  });

  it("injects apiKey query param (stripping Authorization), handles all 5 read tools, and redacts raw + encoded keys", async () => {
    const secret = "geo_key+123/abc=99";
    const encodedSecret = encodeURIComponent(secret);
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const client = geoapifyClient({ Authorization: `Bearer ${secret}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({ url, method: init.method ?? "GET", auth: headers.get("authorization") });
      if (url.includes("/v1/ipinfo")) {
        return jsonResponse({
          ip: "8.8.8.8",
          city: { name: `Mountain View ${secret}` },
          country: { name: "United States", iso_code: "US" },
          continent: { name: "North America" },
          location: { latitude: 37.4056, longitude: -122.0775 },
        });
      }
      return jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: {
              name: `Berlin ${encodedSecret}`,
              formatted: `Berlin, Germany ${secret}`,
              city: "Berlin",
              country: "Germany",
              country_code: "de",
              lat: 52.517,
              lon: 13.388,
              place_id: "p1",
              categories: ["catering.cafe"],
              distance: 42,
            },
          },
        ],
      });
    });

    expect(await client.probe()).toEqual({ connected: true, sampleCount: 1 });

    const search = (await client.invoke("geoapify_geocode_search", {
      text: "Berlin",
      lang: "en",
      limit: 2,
      filter: "countrycode:de",
    })) as Record<string, unknown>;
    expect(search.count).toBe(1);
    expect(JSON.stringify(search)).not.toContain(secret);
    expect(JSON.stringify(search)).not.toContain(encodedSecret);

    const rev = (await client.invoke("geoapify_geocode_reverse", { lat: 52.517, lon: 13.388, limit: 1 })) as Record<
      string,
      unknown
    >;
    expect(rev.count).toBe(1);

    const ac = (await client.invoke("geoapify_autocomplete", { text: "Berl", limit: 3 })) as Record<string, unknown>;
    expect(ac.count).toBe(1);

    const places = (await client.invoke("geoapify_search_places", {
      categories: "catering.cafe",
      lat: 52.517,
      lon: 13.388,
      radius_meters: 500,
      limit: 5,
      offset: 0,
    })) as Record<string, unknown>;
    expect(places).toMatchObject({ count: 1, offset: 0, limit: 5 });

    const ip = (await client.invoke("geoapify_ip_geolocation", { ip: "8.8.8.8" })) as Record<string, unknown>;
    expect(ip).toMatchObject({ ip: "8.8.8.8", countryCode: "US" });
    expect(JSON.stringify(ip)).not.toContain(secret);

    expect(calls).toHaveLength(6);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.auth).toBeNull();
      expect(new URL(call.url).searchParams.get("apiKey")).toBe(secret);
    }
    const placesUrl = new URL(calls[4]!.url);
    expect(placesUrl.origin + placesUrl.pathname).toBe(`${GEOAPIFY_BASE_URL}/v2/places`);
    expect(placesUrl.searchParams.get("filter")).toBe("circle:13.388,52.517,500");
    expect(placesUrl.searchParams.get("categories")).toBe("catering.cafe");
    const ipUrl = new URL(calls[5]!.url);
    expect(ipUrl.origin + ipUrl.pathname).toBe(`${GEOAPIFY_BASE_URL}/v1/ipinfo`);
    expect(ipUrl.searchParams.get("ip")).toBe("8.8.8.8");
  });

  it("rejects invalid coordinates, bad IPs, invalid categories, and unknown keys with zero upstream calls", async () => {
    const client = geoapifyClient({ Authorization: "Bearer test_key" }, async () => {
      throw new Error("should not call upstream");
    });

    await expect(client.invoke("geoapify_geocode_search", { text: "" })).rejects.toMatchObject({
      status: 422,
      details: { code: "geoapify_invalid_arguments" },
    });
    await expect(client.invoke("geoapify_geocode_search", { text: "Berlin", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "geoapify_invalid_arguments" },
    });
    await expect(client.invoke("geoapify_geocode_reverse", { lat: 95, lon: 13 })).rejects.toMatchObject({
      status: 422,
      details: { code: "geoapify_invalid_arguments" },
    });
    await expect(client.invoke("geoapify_autocomplete", { text: "ok", filter: "bad filter!" })).rejects.toMatchObject({
      status: 422,
      details: { code: "geoapify_invalid_arguments" },
    });
    await expect(
      client.invoke("geoapify_search_places", { categories: "BAD CAT!", lat: 52, lon: 13 }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "geoapify_invalid_arguments" },
    });
    await expect(
      client.invoke("geoapify_search_places", { categories: "catering.cafe", lat: 52, lon: 13, radius_meters: 999999 }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "geoapify_invalid_arguments" },
    });
    await expect(client.invoke("geoapify_ip_geolocation", { ip: "not-an-ip" })).rejects.toMatchObject({
      status: 422,
      details: { code: "geoapify_invalid_arguments" },
    });
    await expect(client.invoke("geoapify_ip_geolocation", { ip: "8.8.8.8", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "geoapify_invalid_arguments" },
    });
    await expect(client.invoke("geoapify_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "geoapify_unknown_tool" },
    });
  });

  it("maps HTTP 401/403/429, guards malformed payloads, enforces 4 MiB cap, stays prototype-safe, and respects AbortSignal", async () => {
    const authFail = geoapifyClient({ Authorization: "Bearer bad" }, async () =>
      jsonResponse({ error: "Unauthorized" }, 401),
    );
    await expect(authFail.probe()).rejects.toMatchObject({
      status: 401,
      details: { code: "geoapify_auth_failed" },
    });

    const forbidden = geoapifyClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ error: "Forbidden" }, 403),
    );
    await expect(forbidden.invoke("geoapify_ip_geolocation", { ip: "8.8.8.8" })).rejects.toMatchObject({
      status: 403,
      details: { code: "geoapify_forbidden" },
    });

    const rateLimited = geoapifyClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ error: "Too many requests" }, 429),
    );
    await expect(rateLimited.invoke("geoapify_geocode_search", { text: "Berlin" })).rejects.toMatchObject({
      status: 429,
      details: { code: "geoapify_rate_limited" },
    });

    const badGeo = geoapifyClient({ Authorization: "Bearer ok" }, async () => jsonResponse({ notFeatures: [] }));
    await expect(badGeo.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "geoapify_invalid_response" },
    });

    const badIp = geoapifyClient({ Authorization: "Bearer ok" }, async () => jsonResponse({}));
    await expect(badIp.invoke("geoapify_ip_geolocation", { ip: "8.8.8.8" })).rejects.toMatchObject({
      status: 502,
      details: { code: "geoapify_invalid_response" },
    });

    const protoSafe = geoapifyClient({ Authorization: "Bearer sec" }, async () =>
      new Response('{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"name":"Berlin","__proto__":{"polluted":true}}}]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await protoSafe.invoke("geoapify_geocode_search", { text: "Berlin" });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const oversized = geoapifyClient({ Authorization: "Bearer ok" }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 64), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(oversized.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "geoapify_output_limit" },
    });

    const controller = new AbortController();
    controller.abort();
    const aborted = geoapifyClient(
      { Authorization: "Bearer ok" },
      async () => jsonResponse({ type: "FeatureCollection", features: [] }),
      controller.signal,
    );
    await expect(aborted.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "geoapify_deadline_exceeded" },
    });
  });
});
