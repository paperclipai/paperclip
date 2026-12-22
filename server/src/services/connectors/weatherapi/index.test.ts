import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { REST_CONNECTORS, restConnectorFor } from "../rest-registry.js";
import {
  isCurrentWeatherApiCatalogEntry,
  isWeatherApiConnection,
  WEATHERAPI_API_URL,
  WEATHERAPI_METHOD,
  WEATHERAPI_TOOLS,
  weatherapiClient,
  weatherapiRisk,
} from "./index.js";

const TEST_SECRET = "wa_secret_api_key_556677";
const AUTH_HEADERS = { Authorization: `Bearer ${TEST_SECRET}` };

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeConnection(overrides: Record<string, unknown> = {}) {
  return {
    transport: "rest_api",
    config: {
      sourceTemplateKey: "weatherapi",
      connectionMethodKey: WEATHERAPI_METHOD,
      url: WEATHERAPI_API_URL,
      ...overrides,
    },
  };
}

describe("weatherapi REST connector", () => {
  it("registers in REST_CONNECTORS, matches with or without trailing slash, and validates catalog hashes and risk parity", () => {
    const entry = REST_CONNECTORS.find((c) => c.sourceTemplateKey === "weatherapi");
    expect(entry).toBeDefined();
    expect(restConnectorFor(makeConnection())).toBe(entry);
    expect(restConnectorFor(makeConnection({ url: `${WEATHERAPI_API_URL}/` }))).toBe(entry);
    expect(isWeatherApiConnection(makeConnection({ url: "https://evil.example.com" }))).toBe(false);

    expect(WEATHERAPI_TOOLS).toHaveLength(5);
    expect(WEATHERAPI_TOOLS.every((t) => weatherapiRisk(t.name) === "read")).toBe(true);
    expect(weatherapiRisk("weatherapi_unknown")).toBe("destructive");

    for (const tool of WEATHERAPI_TOOLS) {
      const riskLevel = weatherapiRisk(tool.name);
      expect(
        isCurrentWeatherApiCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
  });

  it("moves API key to query param without forwarding Authorization, redacts secrets, and executes all 5 read tools", async () => {
    const calls: string[] = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      calls.push(url);
      const parsed = new URL(url);
      expect(parsed.searchParams.get("key")).toBe(TEST_SECRET);
      expect(new Headers(init.headers).get("Authorization")).toBeNull();

      if (parsed.pathname === "/v1/timezone.json") {
        return jsonResponse({
          location: {
            name: parsed.searchParams.get("q") === "Tokyo" ? "Tokyo" : `London ${TEST_SECRET}`,
            country: parsed.searchParams.get("q") === "Tokyo" ? "Japan" : "United Kingdom",
            tz_id: parsed.searchParams.get("q") === "Tokyo" ? "Asia/Tokyo" : "Europe/London",
            localtime: "2026-12-13 14:15",
            localtime_epoch: 1797171334,
          },
        });
      }
      if (parsed.pathname === "/v1/current.json") {
        expect(parsed.searchParams.get("q")).toBe("London");
        expect(parsed.searchParams.get("aqi")).toBe("yes");
        return jsonResponse({
          location: { name: "London", country: "United Kingdom", tz_id: "Europe/London" },
          current: {
            temp_c: 8.5,
            temp_f: 47.3,
            is_day: 1,
            condition: { text: `Overcast ${TEST_SECRET}`, code: 1009 },
            humidity: 82,
            air_quality: { "us-epa-index": 1 },
          },
        });
      }
      if (parsed.pathname === "/v1/forecast.json") {
        expect(parsed.searchParams.get("days")).toBe("2");
        expect(parsed.searchParams.get("alerts")).toBe("yes");
        return jsonResponse({
          location: { name: "London", country: "United Kingdom" },
          current: { temp_c: 8.5, condition: { text: "Overcast" } },
          forecast: {
            forecastday: [
              {
                date: "2026-12-13",
                day: { maxtemp_c: 10, mintemp_c: 5, avgtemp_c: 8, condition: { text: "Cloudy" }, daily_chance_of_rain: 40 },
                astro: { sunrise: "07:58 AM", sunset: "03:51 PM" },
              },
            ],
          },
          alerts: { alert: [{ headline: "Wind Advisory", severity: "Moderate", event: "Wind" }] },
        });
      }
      if (parsed.pathname === "/v1/search.json") {
        expect(parsed.searchParams.get("q")).toBe("Austin");
        return jsonResponse([
          { id: 2653934, name: "Austin", region: "Texas", country: "United States of America", lat: 30.27, lon: -97.74 },
        ]);
      }
      if (parsed.pathname === "/v1/astronomy.json") {
        expect(parsed.searchParams.get("q")).toBe("London");
        expect(parsed.searchParams.get("dt")).toBe("2026-12-13");
        return jsonResponse({
          location: { name: "London", country: "United Kingdom" },
          astronomy: {
            astro: {
              sunrise: "07:58 AM",
              sunset: "03:51 PM",
              moon_phase: "Waxing Crescent",
              moon_illumination: 13,
              is_moon_up: 1,
              is_sun_up: 1,
            },
          },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    const client = weatherapiClient(AUTH_HEADERS, request);
    const probe = (await client.probe()) as { ok: boolean; location: string; tzId: string };
    expect(probe.ok).toBe(true);
    expect(probe.tzId).toBe("Europe/London");
    expect(probe.location).not.toContain(TEST_SECRET);

    const current = (await client.invoke("weatherapi_get_current", {
      query: "London",
      includeAirQuality: true,
    })) as { current: { tempC: number; condition: string } };
    expect(current.current.tempC).toBe(8.5);
    expect(current.current.condition).not.toContain(TEST_SECRET);

    const forecast = (await client.invoke("weatherapi_get_forecast", {
      query: "London",
      days: 2,
      includeAlerts: true,
    })) as { forecastDays: Array<{ date: string }>; alerts: Array<{ event: string }> };
    expect(forecast.forecastDays[0]?.date).toBe("2026-12-13");
    expect(forecast.alerts[0]?.event).toBe("Wind");

    const search = (await client.invoke("weatherapi_search_locations", { query: "Austin" })) as {
      locations: Array<{ name: string; region: string }>;
    };
    expect(search.locations[0]?.name).toBe("Austin");
    expect(search.locations[0]?.region).toBe("Texas");

    const astro = (await client.invoke("weatherapi_get_astronomy", {
      query: "London",
      date: "2026-12-13",
    })) as { astronomy: { moonPhase: string; isSunUp: boolean } };
    expect(astro.astronomy.moonPhase).toBe("Waxing Crescent");
    expect(astro.astronomy.isSunUp).toBe(true);

    const tz = (await client.invoke("weatherapi_get_timezone", { query: "Tokyo" })) as {
      location: { tzId: string };
    };
    expect(tz.location.tzId).toBe("Asia/Tokyo");
    expect(calls).toHaveLength(6);
  });

  it("rejects missing credentials, invalid dates/queries, and unknown keys for all 5 tools with zero network calls", async () => {
    let calls = 0;
    const request = async (): Promise<Response> => {
      calls += 1;
      return jsonResponse({});
    };

    expect(() => weatherapiClient({}, request)).toThrow(/Reconnect WeatherAPI/);
    const client = weatherapiClient(AUTH_HEADERS, request);
    await expect(client.invoke("weatherapi_unknown", {})).rejects.toMatchObject({ status: 404 });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["weatherapi_get_current", { query: "" }],
      ["weatherapi_get_current", { query: "London", unexpected: true }],
      ["weatherapi_get_forecast", { query: "London", days: 15 }],
      ["weatherapi_get_forecast", { query: "London", unexpected: true }],
      ["weatherapi_search_locations", { query: "   " }],
      ["weatherapi_search_locations", { query: "Austin", unexpected: true }],
      ["weatherapi_get_astronomy", { query: "London", date: "2026-02-30" }],
      ["weatherapi_get_astronomy", { query: "London", unexpected: true }],
      ["weatherapi_get_timezone", { query: "" }],
      ["weatherapi_get_timezone", { query: "Tokyo", unexpected: true }],
    ];

    for (const [toolName, args] of invalidCases) {
      await expect(client.invoke(toolName, args)).rejects.toMatchObject({ status: 400 });
    }
    expect(calls).toBe(0);
  });

  it("handles HTTP 401/403/429/500 without leaking key, malformed lists, 4 MiB output_limit, and active mid-flight abort", async () => {
    for (const status of [401, 403, 429, 500]) {
      const errClient = weatherapiClient(AUTH_HEADERS, async () =>
        jsonResponse({ error: { message: `Denied ${TEST_SECRET}` } }, status),
      );
      await errClient.probe().then(
        () => {
          throw new Error("Expected failure");
        },
        (err: Error & { status?: number }) => {
          expect(err.status).toBe(status === 500 ? 502 : status);
          expect(err.message).not.toContain(TEST_SECRET);
        },
      );
    }

    const badSearch = weatherapiClient(AUTH_HEADERS, async () => jsonResponse([null]));
    await expect(badSearch.invoke("weatherapi_search_locations", { query: "Austin" })).rejects.toMatchObject({
      status: 502,
      details: { code: "weatherapi_invalid_response" },
    });

    const missingAlerts = weatherapiClient(AUTH_HEADERS, async () =>
      jsonResponse({
        location: { name: "London", country: "United Kingdom" },
        current: { temp_c: 8.5, condition: { text: "Overcast" } },
        forecast: { forecastday: [] },
      }),
    );
    await expect(
      missingAlerts.invoke("weatherapi_get_forecast", { query: "London", days: 1, includeAlerts: true }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "weatherapi_invalid_response" },
    });

    const oversized = weatherapiClient(AUTH_HEADERS, async () =>
      jsonResponse({ location: { name: "London", region: "x".repeat(4 * 1024 * 1024 + 64) } }),
    );
    await expect(oversized.invoke("weatherapi_get_timezone", { query: "London" })).rejects.toMatchObject({
      status: 502,
      details: { code: "weatherapi_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    const abortable = weatherapiClient(
      AUTH_HEADERS,
      async (_url, init) => {
        dispatched = true;
        markDispatched();
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      },
      controller.signal,
    );
    const pending = abortable.invoke("weatherapi_get_current", { query: "London" });
    await dispatchedPromise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "weatherapi_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);
  });
});
