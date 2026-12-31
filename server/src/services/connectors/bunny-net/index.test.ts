import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  BUNNY_NET_API_BASE_URL,
  BUNNY_NET_MAX_RESPONSE_BYTES,
  BUNNY_NET_METHOD,
  BUNNY_NET_TOOLS,
  bunnyNetClient,
  bunnyNetRisk,
  isBunnyNetConnection,
  isCurrentBunnyNetCatalogEntry,
} from "./index.js";

const SECRET_KEY = "bunny_net_secret_key_9876543210";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sampleStorageZone(overrides: Record<string, unknown> = {}) {
  return {
    Id: 2129793,
    Name: "paperclip-sandbox",
    Password: "super-secret-ftp-password",
    ReadOnlyPassword: "super-secret-readonly-password",
    Region: "NY",
    ReplicationRegions: ["DE"],
    StorageHostname: "ny.storage.bunnycdn.com",
    S3Hostname: "ny-s3.storage.bunnycdn.com",
    StorageUsed: 0,
    FilesStored: 0,
    Deleted: false,
    DateModified: "2026-12-13T16:45:29",
    ZoneTier: 0,
    ...overrides,
  };
}

describe("bunny-net reviewed REST connector", () => {
  it("matches connection shapes, registry lookup, risk levels, and catalog hashes", () => {
    expect(
      isBunnyNetConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "bunny-net",
          connectionMethodKey: BUNNY_NET_METHOD,
          url: BUNNY_NET_API_BASE_URL,
        },
      }),
    ).toBe(true);
    expect(
      isBunnyNetConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "bunny-net",
          methodKey: BUNNY_NET_METHOD,
          serverUrl: `${BUNNY_NET_API_BASE_URL}/`,
        },
      }),
    ).toBe(true);
    expect(
      isBunnyNetConnection({
        transport: "mcp",
        config: {
          sourceTemplateKey: "bunny-net",
          connectionMethodKey: BUNNY_NET_METHOD,
          url: BUNNY_NET_API_BASE_URL,
        },
      }),
    ).toBe(false);
    expect(
      isBunnyNetConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "bunny-net",
          connectionMethodKey: BUNNY_NET_METHOD,
          url: "https://evil.example.com",
        },
      }),
    ).toBe(false);

    const registered = restConnectorFor({
      transport: "rest_api",
      config: {
        sourceTemplateKey: "bunny-net",
        connectionMethodKey: BUNNY_NET_METHOD,
        url: BUNNY_NET_API_BASE_URL,
      },
    });
    expect(registered?.sourceTemplateKey).toBe("bunny-net");
    expect(registered?.tools).toHaveLength(7);

    expect(bunnyNetRisk("bunny_net_list_pull_zones")).toBe("read");
    expect(bunnyNetRisk("bunny_net_list_storage_zones")).toBe("read");
    expect(bunnyNetRisk("bunny_net_get_storage_zone")).toBe("read");
    expect(bunnyNetRisk("bunny_net_list_dns_zones")).toBe("read");
    expect(bunnyNetRisk("bunny_net_list_regions")).toBe("read");
    expect(bunnyNetRisk("bunny_net_purge_pull_zone_cache")).toBe("write");
    expect(bunnyNetRisk("bunny_net_purge_url")).toBe("write");

    for (const tool of BUNNY_NET_TOOLS) {
      const risk = bunnyNetRisk(tool.name);
      const hash = descriptorHash(tool, risk);
      const schemaHash = stableHash(tool.inputSchema);
      expect(
        isCurrentBunnyNetCatalogEntry({
          toolName: tool.name,
          versionHash: hash,
          schemaHash,
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentBunnyNetCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash,
          riskLevel: risk,
        }),
      ).toBe(false);
    }
  });

  it("sends AccessKey header without Authorization, executes probe and all 7 tools, omits FTP passwords, and redacts API key", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; accessKey: string | null }> = [];
    const client = bunnyNetClient(
      { Authorization: `Bearer ${SECRET_KEY}` },
      async (url, init) => {
        const headers = new Headers(init.headers);
        calls.push({
          url,
          method: init.method ?? "GET",
          auth: headers.get("authorization"),
          accessKey: headers.get("accesskey"),
        });
        const parsed = new URL(url);

        if (parsed.pathname === "/pullzone" && parsed.searchParams.get("perPage") === "1") {
          return jsonResponse({ Items: [], CurrentPage: 1, TotalItems: 0, HasMoreItems: false });
        }
        if (parsed.pathname === "/pullzone") {
          return jsonResponse([
            {
              Id: 42,
              Name: `cdn-${SECRET_KEY}`,
              OriginUrl: "https://origin.example.com",
              Enabled: true,
              StorageZoneId: 2129793,
              MonthlyBandwidthUsed: 1024,
              MonthlyBandwidthLimit: 0,
              Hostnames: [{ Value: "cdn.example.com" }],
            },
          ]);
        }
        if (parsed.pathname === "/storagezone") {
          return jsonResponse([sampleStorageZone()]);
        }
        if (parsed.pathname === "/storagezone/2129793") {
          return jsonResponse(sampleStorageZone());
        }
        if (parsed.pathname === "/dnszone") {
          return jsonResponse({
            Items: [
              {
                Id: 99,
                Domain: "example.com",
                Nameserver1: "kiki.bunny.net",
                Nameserver2: "coco.bunny.net",
                RecordsCount: 5,
              },
            ],
            CurrentPage: 1,
            TotalItems: 1,
            HasMoreItems: false,
          });
        }
        if (parsed.pathname === "/region") {
          return jsonResponse([
            {
              Id: 2,
              Name: "NA: New York City, NY",
              RegionCode: "NY",
              ContinentCode: "NA",
              CountryCode: "US",
              PricePerGigabyte: 0.01,
              AllowLatencyRouting: true,
            },
          ]);
        }
        if (parsed.pathname === "/pullzone/42/purgeCache" && init.method === "POST") {
          expect(JSON.parse(String(init.body))).toEqual({ CacheTag: "v1" });
          return new Response(null, { status: 204 });
        }
        if (parsed.pathname === "/purge" && init.method === "POST") {
          expect(parsed.searchParams.get("url")).toBe("https://cdn.example.com/app.js");
          return new Response(null, { status: 204 });
        }
        return jsonResponse({}, 404);
      },
    );

    expect(await client.probe()).toEqual({
      ok: true,
      workspaceLabel: "Bunny.net",
      details: { pullZoneCount: 0 },
    });

    const pullZones = (await client.invoke("bunny_net_list_pull_zones", { page: 2 })) as {
      currentPage: number;
      totalItems: number | null;
      hasMoreItems: boolean | null;
      count: number;
      pullZones: Array<Record<string, unknown>>;
    };
    expect(pullZones.currentPage).toBe(2);
    expect(pullZones.totalItems).toBeNull();
    expect(pullZones.hasMoreItems).toBeNull();
    expect(pullZones.count).toBe(1);
    expect(String(pullZones.pullZones[0]?.name)).not.toContain(SECRET_KEY);

    const storageZones = (await client.invoke("bunny_net_list_storage_zones", {})) as {
      count: number;
      storageZones: Array<Record<string, unknown>>;
    };
    expect(storageZones.count).toBe(1);
    expect(JSON.stringify(storageZones)).not.toContain("super-secret-ftp-password");
    expect(JSON.stringify(storageZones)).not.toContain("super-secret-readonly-password");

    const zoneDetail = (await client.invoke("bunny_net_get_storage_zone", {
      storageZoneId: 2129793,
    })) as { storageZone: Record<string, unknown> };
    expect(zoneDetail.storageZone.name).toBe("paperclip-sandbox");
    expect(JSON.stringify(zoneDetail)).not.toContain("super-secret-ftp-password");

    const dnsZones = (await client.invoke("bunny_net_list_dns_zones", {})) as { count: number };
    expect(dnsZones.count).toBe(1);

    const regions = (await client.invoke("bunny_net_list_regions", {})) as { count: number };
    expect(regions.count).toBe(1);

    expect(
      await client.invoke("bunny_net_purge_pull_zone_cache", { pullZoneId: 42, cacheTag: "v1" }),
    ).toEqual({ purged: true, pullZoneId: 42, cacheTag: "v1" });

    expect(
      await client.invoke("bunny_net_purge_url", { url: "https://cdn.example.com/app.js" }),
    ).toEqual({ purged: true, url: "https://cdn.example.com/app.js" });

    expect(calls.every((c) => c.auth === null && c.accessKey === SECRET_KEY)).toBe(true);
  });

  it("rejects invalid inputs and unknown keys before dispatching any HTTP requests", async () => {
    let calls = 0;
    const client = bunnyNetClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () => {
      calls += 1;
      return jsonResponse({});
    });

    const invalidCases: Array<[string, unknown]> = [
      ["bunny_net_list_pull_zones", { page: 0 }],
      ["bunny_net_list_pull_zones", { extra: true }],
      ["bunny_net_list_storage_zones", { perPage: 2000 }],
      ["bunny_net_get_storage_zone", { storageZoneId: 0 }],
      ["bunny_net_list_dns_zones", { unknown: 1 }],
      ["bunny_net_list_regions", { extra: true }],
      ["bunny_net_purge_pull_zone_cache", { pullZoneId: -1 }],
      ["bunny_net_purge_url", { url: "ftp://example.com/file" }],
      ["bunny_net_purge_url", { url: "https://user:pass@example.com/file" }],
    ];

    for (const [toolName, args] of invalidCases) {
      await expect(client.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "bunny_net_invalid_arguments" },
      });
    }
    await expect(client.invoke("bunny_net_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "bunny_net_unknown_tool" },
    });
    expect(calls).toBe(0);
    expect(() => bunnyNetClient({}, async () => jsonResponse({}))).toThrow(HttpError);
  });

  it("rejects empty payloads, maps HTTP errors, enforces 4 MiB cap, and distinguishes pre-aborted vs in-flight write timeouts", async () => {
    const emptyClient = bunnyNetClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
      jsonResponse({}),
    );
    await expect(emptyClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "bunny_net_invalid_response" },
    });
    await expect(emptyClient.invoke("bunny_net_list_pull_zones", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "bunny_net_invalid_response" },
    });
    await expect(emptyClient.invoke("bunny_net_list_storage_zones", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "bunny_net_invalid_response" },
    });
    await expect(
      emptyClient.invoke("bunny_net_get_storage_zone", { storageZoneId: 1 }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "bunny_net_invalid_response" },
    });
    await expect(emptyClient.invoke("bunny_net_list_dns_zones", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "bunny_net_invalid_response" },
    });
    await expect(emptyClient.invoke("bunny_net_list_regions", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "bunny_net_invalid_response" },
    });

    const statusCases: Array<[number, number, string]> = [
      [401, 401, "bunny_net_auth_failed"],
      [403, 403, "bunny_net_permission_denied"],
      [404, 404, "bunny_net_not_found"],
      [429, 429, "bunny_net_rate_limited"],
      [500, 502, "bunny_net_upstream_failed"],
    ];
    for (const [upstreamStatus, expectedStatus, expectedCode] of statusCases) {
      const errClient = bunnyNetClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
        jsonResponse({ Message: `fail ${SECRET_KEY}` }, upstreamStatus),
      );
      await expect(errClient.invoke("bunny_net_list_pull_zones", {})).rejects.toMatchObject({
        status: expectedStatus,
        details: { code: expectedCode },
      });
    }

    const oversized = "x".repeat(BUNNY_NET_MAX_RESPONSE_BYTES + 1024);
    const largeClient = bunnyNetClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(largeClient.invoke("bunny_net_list_regions", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "bunny_net_response_too_large" },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedClient = bunnyNetClient(
      { Authorization: `Bearer ${SECRET_KEY}` },
      async () => new Response(null, { status: 204 }),
      preAborted.signal,
    );
    await expect(
      preAbortedClient.invoke("bunny_net_purge_pull_zone_cache", { pullZoneId: 1 }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "bunny_net_deadline_exceeded" },
    });

    const inFlightController = new AbortController();
    const inFlightClient = bunnyNetClient(
      { Authorization: `Bearer ${SECRET_KEY}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
          inFlightController.abort();
        }),
      inFlightController.signal,
    );
    await expect(
      inFlightClient.invoke("bunny_net_purge_url", { url: "https://cdn.example.com/a.js" }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "bunny_net_outcome_unknown" },
    });
  });
});
