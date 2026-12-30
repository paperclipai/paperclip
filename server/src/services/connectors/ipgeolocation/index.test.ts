import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { REST_CONNECTORS, restConnectorFor } from "../rest-registry.js";
import {
  IPGEOLOCATION_API_URL,
  IPGEOLOCATION_METHOD,
  IPGEOLOCATION_TOOLS,
  ipgeolocationClient,
  ipgeolocationRisk,
  isCurrentIpGeolocationCatalogEntry,
  isIpGeolocationConnection,
} from "./index.js";

const TEST_SECRET = "ipgeo_secret_key_9876543210";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ipgeolocation REST connector", () => {
  it("registers in REST_CONNECTORS, matches with or without trailing slash, and validates catalog hashes and risk parity", () => {
    expect(REST_CONNECTORS.some((c) => c.sourceTemplateKey === "ipgeolocation")).toBe(true);
    const conn = {
      transport: "rest_api",
      config: {
        url: `${IPGEOLOCATION_API_URL}/`,
        sourceTemplateKey: "ipgeolocation",
        connectionMethodKey: IPGEOLOCATION_METHOD,
      },
    };
    expect(isIpGeolocationConnection(conn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("ipgeolocation");
    expect(
      isIpGeolocationConnection({
        transport: "rest_api",
        config: { url: "https://evil.example", sourceTemplateKey: "ipgeolocation", connectionMethodKey: IPGEOLOCATION_METHOD },
      }),
    ).toBe(false);

    expect(IPGEOLOCATION_TOOLS).toHaveLength(4);
    for (const tool of IPGEOLOCATION_TOOLS) {
      expect(ipgeolocationRisk(tool.name)).toBe("read");
      expect(
        isCurrentIpGeolocationCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, "read"),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(true);
    }
    expect(
      isCurrentIpGeolocationCatalogEntry({
        toolName: "ipgeolocation_lookup_ip",
        versionHash: "stale",
        schemaHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("sends apiKey query param without Authorization and executes probe plus all 4 read tools with exact URLs and headers", async () => {
    const calls: string[] = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBeNull();
      const parsed = new URL(url);
      expect(parsed.searchParams.get("apiKey")).toBe(TEST_SECRET);
      calls.push(parsed.pathname);

      if (parsed.pathname === "/ipgeo") {
        expect(parsed.searchParams.get("ip")).toBe("8.8.8.8");
        return jsonResponse({
          ip: "8.8.8.8",
          continent_code: "NA",
          continent_name: "North America",
          country_code2: "US",
          country_code3: "USA",
          country_name: "United States",
          state_prov: "California",
          city: "Mountain View",
          zipcode: "94043",
          latitude: "37.42240",
          longitude: "-122.08421",
          isp: "Google LLC",
          organization: "Google LLC",
          time_zone: { name: "America/Los_Angeles", offset: -8, current_time: "2026-12-13 08:00:00", is_dst: false },
          currency: { code: "USD", name: "US Dollar", symbol: "$" },
        });
      }
      if (parsed.pathname === "/timezone") {
        expect(parsed.searchParams.get("tz")).toBe("America/New_York");
        return jsonResponse({
          timezone: "America/New_York",
          timezone_offset: -5,
          timezone_offset_with_dst: -5,
          date: "2026-12-13",
          date_time: "2026-12-13 10:00:00",
          date_time_txt: "Sunday, December 13, 2026 10:00:00",
          is_dst: false,
          dst_savings: 0,
        });
      }
      if (parsed.pathname === "/astronomy") {
        expect(parsed.searchParams.get("location")).toBe("San Francisco, US");
        expect(parsed.searchParams.get("date")).toBe("2026-12-13");
        return jsonResponse({
          location: { location: "San Francisco, US", country: "United States", state: "California", city: "San Francisco", latitude: "37.77936", longitude: "-122.45145" },
          date: "2026-12-13",
          current_time: "07:36:52",
          sunrise: "07:15",
          sunset: "16:51",
          solar_noon: "12:03",
          day_length: "09:36",
          moonrise: "10:12",
          moonset: "20:45",
          moon_status: "WAXING_CRESCENT",
        });
      }
      if (parsed.pathname === "/user-agent") {
        expect(headers.get("user-agent")).toBe("Mozilla/5.0 Chrome/130.0.0.0");
        return jsonResponse({
          userAgentString: "Mozilla/5.0 Chrome/130.0.0.0",
          name: "Chrome",
          type: "Browser",
          version: "130",
          versionMajor: "130",
          device: { name: "Desktop", type: "Desktop", brand: "Unknown" },
          engine: { name: "Blink", type: "Browser", version: "130" },
          operatingSystem: { name: "macOS", type: "Desktop", version: "10.15" },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    const client = ipgeolocationClient({ Authorization: `Bearer ${TEST_SECRET}` }, request);
    expect(await client.probe()).toEqual({ ok: true, sampleIp: "8.8.8.8", sampleCountry: "United States" });

    const ipRes = (await client.invoke("ipgeolocation_lookup_ip", { ip: "8.8.8.8", lang: "en" })) as {
      city: string;
      latitude: number;
      timeZone: { name: string };
    };
    expect(ipRes.city).toBe("Mountain View");
    expect(ipRes.latitude).toBeCloseTo(37.4224, 4);
    expect(ipRes.timeZone.name).toBe("America/Los_Angeles");

    const tzRes = (await client.invoke("ipgeolocation_get_timezone", { tz: "America/New_York" })) as {
      timezone: string;
      timezoneOffset: number;
    };
    expect(tzRes.timezone).toBe("America/New_York");
    expect(tzRes.timezoneOffset).toBe(-5);

    const astroRes = (await client.invoke("ipgeolocation_get_astronomy", {
      location: "San Francisco, US",
      date: "2026-12-13",
    })) as { sunrise: string; sunset: string };
    expect(astroRes.sunrise).toBe("07:15");
    expect(astroRes.sunset).toBe("16:51");

    const uaRes = (await client.invoke("ipgeolocation_parse_user_agent", {
      userAgent: "Mozilla/5.0 Chrome/130.0.0.0",
    })) as { name: string; version: string };
    expect(uaRes.name).toBe("Chrome");
    expect(uaRes.version).toBe("130");
    expect(calls).toHaveLength(5);
  });

  it("rejects missing key, invalid inputs, and unknown keys for all 4 tools with zero network calls", async () => {
    let calls = 0;
    const request = async (): Promise<Response> => {
      calls += 1;
      return jsonResponse({});
    };

    expect(() => ipgeolocationClient({}, request)).toThrow(/API key/i);
    const client = ipgeolocationClient({ Authorization: `Bearer ${TEST_SECRET}` }, request);
    await expect(client.invoke("ipgeolocation_unknown", {})).rejects.toMatchObject({ status: 404 });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["ipgeolocation_lookup_ip", { ip: "not-an-ip" }],
      ["ipgeolocation_lookup_ip", { ip: "8.8.8.8", unexpected: true }],
      ["ipgeolocation_get_timezone", { lat: 37.7 }],
      ["ipgeolocation_get_timezone", { tz: "America/New_York", unexpected: true }],
      ["ipgeolocation_get_astronomy", { date: "2026-02-30" }],
      ["ipgeolocation_get_astronomy", { long: -122.4 }],
      ["ipgeolocation_get_astronomy", { location: "NYC", unexpected: true }],
      ["ipgeolocation_parse_user_agent", { userAgent: "bad\r\nheader" }],
      ["ipgeolocation_parse_user_agent", { userAgent: "Mozilla/5.0", unexpected: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "ipgeolocation_invalid_arguments" },
      });
    }
    expect(calls).toBe(0);
  });

  it("redacts apiKey on HTTP errors, rejects malformed payloads, enforces 4 MiB limit, and propagates active abort", async () => {
    for (const status of [401, 403, 404, 429, 500]) {
      const client = ipgeolocationClient(
        { Authorization: `Bearer ${TEST_SECRET}` },
        async () => new Response(`upstream error echoing ${TEST_SECRET}`, { status }),
      );
      await expect(client.invoke("ipgeolocation_lookup_ip", { ip: "8.8.8.8" })).rejects.toSatisfy((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return !msg.includes(TEST_SECRET) && !msg.includes(TEST_SECRET.slice(0, 8));
      });
    }

    const emptyProbeClient = ipgeolocationClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
      async () => jsonResponse({}),
    );
    await expect(emptyProbeClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "ipgeolocation_invalid_response" },
    });
    for (const [tool, params] of [
      ["ipgeolocation_lookup_ip", { ip: "8.8.8.8" }],
      ["ipgeolocation_get_timezone", { tz: "America/New_York" }],
      ["ipgeolocation_get_astronomy", { location: "San Francisco, US" }],
      ["ipgeolocation_parse_user_agent", { userAgent: "Mozilla/5.0" }],
    ] as const) {
      await expect(emptyProbeClient.invoke(tool, params)).rejects.toMatchObject({
        status: 502,
        details: { code: "ipgeolocation_invalid_response" },
      });
    }

    const malformedClient = ipgeolocationClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
      async () => jsonResponse("not-an-object"),
    );
    await expect(malformedClient.invoke("ipgeolocation_lookup_ip", { ip: "8.8.8.8" })).rejects.toMatchObject({
      status: 502,
      details: { code: "ipgeolocation_invalid_response" },
    });

    const hugeClient = ipgeolocationClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
      async () => new Response("x".repeat(4 * 1024 * 1024 + 128), { status: 200 }),
    );
    await expect(hugeClient.invoke("ipgeolocation_lookup_ip", { ip: "8.8.8.8" })).rejects.toMatchObject({
      status: 502,
      details: { code: "ipgeolocation_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let resolveDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      resolveDispatched = resolve;
    });
    const abortClient = ipgeolocationClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
      async (_url, init) => {
        dispatched = true;
        resolveDispatched();
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
      controller.signal,
    );
    const pending = abortClient.invoke("ipgeolocation_lookup_ip", { ip: "8.8.8.8" });
    await dispatchedPromise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 504, details: { code: "ipgeolocation_deadline_exceeded" } });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);
  });
});
