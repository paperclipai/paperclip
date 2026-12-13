import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  OPEN_METEO_METHOD,
  OPEN_METEO_TOOLS,
  isCurrentOpenMeteoCatalogEntry,
  isOpenMeteoConnection,
  openMeteoClient,
  openMeteoRisk,
  type OpenMeteoRequest,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Open-Meteo REST connector", () => {
  it("registers in restConnectorFor and lists 4 read-only tools", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "open-meteo", methodId: OPEN_METEO_METHOD },
    };
    expect(isOpenMeteoConnection(conn)).toBe(true);
    expect(isOpenMeteoConnection({ transport: "mcp_http", config: { sourceTemplateKey: "open-meteo" } })).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("open-meteo");
    expect(registered?.tools.map((t) => t.name)).toEqual([
      "open_meteo_geocode_location",
      "open_meteo_get_forecast",
      "open_meteo_get_air_quality",
      "open_meteo_get_historical_weather",
    ]);
    expect(OPEN_METEO_TOOLS).toHaveLength(4);
    for (const tool of OPEN_METEO_TOOLS) {
      expect(openMeteoRisk(tool.name)).toBe("read");
      expect(tool.annotations.readOnlyHint).toBe(true);
    }
    expect(
      isCurrentOpenMeteoCatalogEntry({
        toolName: "open_meteo_get_forecast",
        versionHash: "stale",
        schemaHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("probes /v1/forecast and executes all 4 tools across Open-Meteo hosts without Authorization", async () => {
    const seen: Array<{ url: string; method: string; authHeader: string | undefined }> = [];
    const request: OpenMeteoRequest = async (url, init) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      seen.push({
        url,
        method: init.method ?? "GET",
        authHeader: headers.Authorization ?? headers.authorization,
      });
      const parsed = new URL(url);
      if (parsed.hostname === "geocoding-api.open-meteo.com") {
        return jsonResponse({
          results: [
            {
              id: 5391959,
              name: "San Francisco",
              latitude: 37.77493,
              longitude: -122.41942,
              elevation: 16,
              country_code: "US",
              country: "United States",
              admin1: "California",
              timezone: "America/Los_Angeles",
              population: 827526,
            },
          ],
        });
      }
      if (parsed.hostname === "air-quality-api.open-meteo.com") {
        return jsonResponse({
          latitude: 37.8,
          longitude: -122.4,
          elevation: 18,
          timezone: "America/Los_Angeles",
          current_units: { us_aqi: "USAQI", pm2_5: "μg/m³" },
          current: { time: "2026-12-13T12:00", us_aqi: 24, pm2_5: 5.2 },
        });
      }
      if (parsed.hostname === "archive-api.open-meteo.com") {
        return jsonResponse({
          latitude: 37.77,
          longitude: -122.42,
          elevation: 18,
          timezone: "America/Los_Angeles",
          daily_units: { temperature_2m_max: "°C" },
          daily: { time: ["2026-12-01"], temperature_2m_max: [15.4] },
        });
      }
      return jsonResponse({
        latitude: 37.76,
        longitude: -122.41,
        elevation: 18,
        timezone: "America/Los_Angeles",
        current_units: { temperature_2m: "°C" },
        current: { time: "2026-12-13T12:00", temperature_2m: 14.2 },
        daily_units: { temperature_2m_max: "°C" },
        daily: { time: ["2026-12-13"], temperature_2m_max: [16.1] },
      });
    };

    const client = openMeteoClient({ Authorization: "Bearer caller-secret", authorization: "Bearer lower-secret" }, request);
    expect(await client.probe()).toEqual({ ok: true, latitude: 37.76, longitude: -122.41 });

    const geoRes = (await client.invoke("open_meteo_geocode_location", {
      name: "San Francisco",
      count: 2,
      countryCode: "us",
    })) as Record<string, unknown>;
    expect(geoRes.count).toBe(1);

    const forecastRes = (await client.invoke("open_meteo_get_forecast", {
      latitude: 37.7749,
      longitude: -122.4194,
      forecastDays: 3,
      temperatureUnit: "fahrenheit",
    })) as Record<string, unknown>;
    expect((forecastRes.current as Record<string, unknown>).temperature_2m).toBe(14.2);

    const airRes = (await client.invoke("open_meteo_get_air_quality", {
      latitude: 37.7749,
      longitude: -122.4194,
    })) as Record<string, unknown>;
    expect((airRes.current as Record<string, unknown>).us_aqi).toBe(24);

    const histRes = (await client.invoke("open_meteo_get_historical_weather", {
      latitude: 37.7749,
      longitude: -122.4194,
      startDate: "2026-12-01",
      endDate: "2026-12-01",
    })) as Record<string, unknown>;
    expect((histRes.daily as Record<string, unknown>).time).toEqual(["2026-12-01"]);

    expect(seen).toHaveLength(5);
    for (const req of seen) {
      expect(req.method).toBe("GET");
      expect(req.authHeader).toBeUndefined();
    }
    const probeUrl = new URL(seen[0]!.url);
    expect(probeUrl.origin + probeUrl.pathname).toBe("https://api.open-meteo.com/v1/forecast");
    expect(Object.fromEntries(probeUrl.searchParams.entries())).toEqual({
      latitude: "0",
      longitude: "0",
      current: "temperature_2m",
      forecast_days: "1",
    });

    const geoUrl = new URL(seen[1]!.url);
    expect(geoUrl.origin + geoUrl.pathname).toBe("https://geocoding-api.open-meteo.com/v1/search");
    expect(Object.fromEntries(geoUrl.searchParams.entries())).toEqual({
      name: "San Francisco",
      count: "2",
      language: "en",
      countryCode: "US",
      format: "json",
    });

    const forecastUrl = new URL(seen[2]!.url);
    expect(forecastUrl.origin + forecastUrl.pathname).toBe("https://api.open-meteo.com/v1/forecast");
    expect(Object.fromEntries(forecastUrl.searchParams.entries())).toEqual({
      latitude: "37.7749",
      longitude: "-122.4194",
      current: "temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m",
      daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max",
      forecast_days: "3",
      temperature_unit: "fahrenheit",
      timezone: "auto",
    });

    const airUrl = new URL(seen[3]!.url);
    expect(airUrl.origin + airUrl.pathname).toBe("https://air-quality-api.open-meteo.com/v1/air-quality");
    expect(Object.fromEntries(airUrl.searchParams.entries())).toEqual({
      latitude: "37.7749",
      longitude: "-122.4194",
      current: "us_aqi,european_aqi,pm10,pm2_5,ozone,nitrogen_dioxide",
      timezone: "auto",
    });

    const histUrl = new URL(seen[4]!.url);
    expect(histUrl.origin + histUrl.pathname).toBe("https://archive-api.open-meteo.com/v1/archive");
    expect(Object.fromEntries(histUrl.searchParams.entries())).toEqual({
      latitude: "37.7749",
      longitude: "-122.4194",
      start_date: "2026-12-01",
      end_date: "2026-12-01",
      daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max",
      timezone: "auto",
    });
  });

  it("rejects unknown tools, out-of-range coordinates, invalid calendar dates, and reversed ranges", async () => {
    const client = openMeteoClient({}, async () => jsonResponse({}));
    await expect(client.invoke("open_meteo_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(
      client.invoke("open_meteo_get_forecast", { latitude: 95, longitude: 0 }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("open_meteo_get_historical_weather", {
        latitude: 37.77,
        longitude: -122.42,
        startDate: "2026-02-30",
        endDate: "2026-03-01",
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("open_meteo_get_historical_weather", {
        latitude: 37.77,
        longitude: -122.42,
        startDate: "2026-12-05",
        endDate: "2026-12-01",
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("handles upstream error payloads, HTTP errors, and 4 MiB response cap", async () => {
    const errClient = openMeteoClient({}, async () =>
      jsonResponse({ error: true, reason: "Invalid coordinate" }, 200),
    );
    await expect(
      errClient.invoke("open_meteo_get_forecast", { latitude: 0, longitude: 0 }),
    ).rejects.toMatchObject({ status: 400 });

    const http500Client = openMeteoClient({}, async () => jsonResponse({ error: true }, 500));
    await expect(http500Client.probe()).rejects.toMatchObject({ status: 502 });

    const hugeClient = openMeteoClient({}, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 128), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(
      hugeClient.invoke("open_meteo_get_forecast", { latitude: 0, longitude: 0 }),
    ).rejects.toMatchObject({ status: 502 });
  });
});
