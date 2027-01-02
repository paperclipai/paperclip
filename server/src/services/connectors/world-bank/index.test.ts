import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  WORLD_BANK_METHOD,
  WORLD_BANK_TOOLS,
  isCurrentWorldBankCatalogEntry,
  isWorldBankConnection,
  worldBankClient,
  worldBankRisk,
  type WorldBankRequest,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("World Bank REST connector", () => {
  it("registers in restConnectorFor and lists 4 read-only tools", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "world-bank", methodId: WORLD_BANK_METHOD },
    };
    expect(isWorldBankConnection(conn)).toBe(true);
    expect(isWorldBankConnection({ transport: "mcp_http", config: { sourceTemplateKey: "world-bank" } })).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("world-bank");
    expect(registered?.tools.map((t) => t.name)).toEqual([
      "world_bank_list_countries",
      "world_bank_get_country",
      "world_bank_list_indicators",
      "world_bank_get_indicator_data",
    ]);
    expect(WORLD_BANK_TOOLS).toHaveLength(4);
    for (const tool of WORLD_BANK_TOOLS) {
      expect(worldBankRisk(tool.name)).toBe("read");
      expect(tool.annotations.readOnlyHint).toBe(true);
    }
    expect(
      isCurrentWorldBankCatalogEntry({
        toolName: "world_bank_get_country",
        versionHash: "stale",
        schemaHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("probes /country/US and invokes all 4 tools without sending Authorization header", async () => {
    const seen: Array<{ url: string; method: string; hasAnyAuthHeader: boolean }> = [];
    const request: WorldBankRequest = async (url, init) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      seen.push({
        url,
        method: init.method ?? "GET",
        hasAnyAuthHeader: Object.keys(headers).some((k) => k.toLowerCase() === "authorization"),
      });
      const parsed = new URL(url);
      if (parsed.pathname === "/v2/country/US") {
        return jsonResponse([
          { page: 1, pages: 1, per_page: "50", total: 1 },
          [
            {
              id: "USA",
              iso2Code: "US",
              name: "United States",
              region: { id: "NAC", value: "North America" },
              incomeLevel: { id: "HIC", value: "High income" },
              lendingType: { id: "LNX", value: "Not classified" },
              capitalCity: "Washington D.C.",
              longitude: "-77.032",
              latitude: "38.8895",
            },
          ],
        ]);
      }
      if (parsed.pathname === "/v2/country") {
        return jsonResponse([
          { page: 1, pages: 10, per_page: "2", total: 20 },
          [
            {
              id: "USA",
              iso2Code: "US",
              name: "United States",
              region: { id: "NAC", value: "North America" },
              incomeLevel: { id: "HIC", value: "High income" },
            },
          ],
        ]);
      }
      if (parsed.pathname === "/v2/indicator/NY.GDP.MKTP.CD") {
        return jsonResponse([
          { page: 1, pages: 1, per_page: "50", total: 1 },
          [
            {
              id: "NY.GDP.MKTP.CD",
              name: "GDP (current US$)",
              source: { id: "2", value: "World Development Indicators" },
              sourceNote: "GDP at purchaser's prices.",
            },
          ],
        ]);
      }
      if (parsed.pathname === "/v2/country/US/indicator/NY.GDP.MKTP.CD") {
        return jsonResponse([
          { page: 1, pages: 2, per_page: 2, total: 4, lastupdated: "2026-11-11" },
          [
            {
              indicator: { id: "NY.GDP.MKTP.CD", value: "GDP (current US$)" },
              country: { id: "US", value: "United States" },
              countryiso3code: "USA",
              date: "2025",
              value: 30769700000000,
            },
          ],
        ]);
      }
      return jsonResponse([{ message: [{ id: "120", key: "Invalid value", value: "Not valid" }] }], 200);
    };

    const client = worldBankClient(
      { Authorization: "Bearer caller-secret", authorization: "Bearer lower-secret" },
      request,
    );
    expect(await client.probe()).toEqual({ ok: true, sampleCountry: "United States" });

    const countriesRes = (await client.invoke("world_bank_list_countries", {
      region: "nac",
      perPage: 2,
    })) as Record<string, unknown>;
    expect(countriesRes.hasMore).toBe(true);
    expect(countriesRes.nextPage).toBe(2);

    const countryRes = (await client.invoke("world_bank_get_country", {
      countryCode: "us",
    })) as Record<string, unknown>;
    expect(countryRes.name).toBe("United States");
    expect(countryRes.latitude).toBeCloseTo(38.8895);

    const indicatorRes = (await client.invoke("world_bank_list_indicators", {
      indicatorId: "NY.GDP.MKTP.CD",
    })) as Record<string, unknown>;
    expect(((indicatorRes.indicators as Array<Record<string, unknown>>)[0]!).id).toBe("NY.GDP.MKTP.CD");

    const seriesRes = (await client.invoke("world_bank_get_indicator_data", {
      countryCode: "us",
      indicatorId: "NY.GDP.MKTP.CD",
      date: "2020:2025",
      perPage: 2,
    })) as Record<string, unknown>;
    expect(seriesRes.lastUpdated).toBe("2026-11-11");
    expect(seriesRes.hasMore).toBe(true);
    expect(((seriesRes.observations as Array<Record<string, unknown>>)[0]!).value).toBe(30769700000000);

    expect(seen).toHaveLength(5);
    for (const req of seen) {
      expect(req.method).toBe("GET");
      expect(req.hasAnyAuthHeader).toBe(false);
      expect(new URL(req.url).searchParams.get("format")).toBe("json");
    }
    expect(new URL(seen[1]!.url).pathname).toBe("/v2/country");
    expect(new URL(seen[1]!.url).searchParams.get("region")).toBe("NAC");
    expect(new URL(seen[4]!.url).pathname).toBe("/v2/country/US/indicator/NY.GDP.MKTP.CD");
    expect(new URL(seen[4]!.url).searchParams.get("date")).toBe("2020:2025");
  });

  it("rejects unknown tools and invalid country/indicator/date inputs", async () => {
    let calls = 0;
    const client = worldBankClient({}, async () => {
      calls += 1;
      return jsonResponse([]);
    });
    await expect(client.invoke("world_bank_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("world_bank_get_country", { countryCode: "INVALID" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.invoke("world_bank_list_indicators", { indicatorId: "." })).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.invoke("world_bank_list_indicators", { indicatorId: ".." })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      client.invoke("world_bank_get_indicator_data", {
        countryCode: "US",
        indicatorId: "..",
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("world_bank_get_indicator_data", {
        countryCode: "US",
        indicatorId: "NY.GDP.MKTP.CD",
        date: "2025:2020",
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("world_bank_get_indicator_data", {
        countryCode: "US",
        indicatorId: "../etc/passwd",
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(calls).toBe(0);
  });

  it("maps HTTP-200 World Bank error envelopes, HTTP errors, and 4 MiB response cap", async () => {
    const envelopeErrClient = worldBankClient({}, async () =>
      jsonResponse([{ message: [{ id: "120", key: "Invalid value", value: "Invalid country" }] }], 200),
    );
    await expect(envelopeErrClient.invoke("world_bank_get_country", { countryCode: "ZZ" })).rejects.toMatchObject({
      status: 400,
    });

    const http500Client = worldBankClient({}, async () => jsonResponse({ error: "boom" }, 500));
    await expect(http500Client.probe()).rejects.toMatchObject({ status: 502 });

    const hugeClient = worldBankClient({}, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 128), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(hugeClient.invoke("world_bank_list_countries", {})).rejects.toMatchObject({ status: 502 });

    const malformedClient = worldBankClient({}, async () => jsonResponse([{}], 200));
    await expect(malformedClient.invoke("world_bank_list_countries", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "world_bank_invalid_response" },
    });

    const noDataClient = worldBankClient({}, async () =>
      jsonResponse([{ page: 1, pages: 0, per_page: 25, total: 0 }, null], 200),
    );
    const noData = (await noDataClient.invoke("world_bank_list_countries", {})) as Record<string, unknown>;
    expect(noData.countries).toEqual([]);
    expect(noData.total).toBe(0);
  });
});
