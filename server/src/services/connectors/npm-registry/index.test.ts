import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  NPM_DOWNLOADS_BASE_URL,
  NPM_REGISTRY_BASE_URL,
  NPM_REGISTRY_METHOD,
  NPM_REGISTRY_TOOLS,
  isCurrentNpmRegistryCatalogEntry,
  isNpmRegistryConnection,
  npmRegistryClient,
  npmRegistryRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("npm-registry connector", () => {
  it("registers in REST_CONNECTORS with reviewed read-only catalog and descriptor hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "npm-registry",
        connectionMethodKey: NPM_REGISTRY_METHOD,
        url: NPM_REGISTRY_BASE_URL,
      },
    };
    expect(isNpmRegistryConnection(conn)).toBe(true);
    expect(
      isNpmRegistryConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "npm-registry",
          connectionMethodKey: NPM_REGISTRY_METHOD,
          url: "https://evil.example",
        },
      }),
    ).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("npm-registry");

    expect(NPM_REGISTRY_TOOLS.map(tool => tool.name)).toEqual([
      "npm_registry_search_packages",
      "npm_registry_get_package_version",
      "npm_registry_get_dist_tags",
      "npm_registry_get_downloads_point",
      "npm_registry_get_downloads_range",
    ]);
    for (const tool of NPM_REGISTRY_TOOLS) {
      const risk = npmRegistryRisk(tool.name);
      expect(risk).toBe("read");
      expect(
        isCurrentNpmRegistryCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(npmRegistryRisk("npm_registry_unlisted")).toBe("write");
  });

  it("strips Authorization and handles all 5 read-only tools across registry and downloads origins including scoped packages", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const client = npmRegistryClient({}, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({ url, method: init.method ?? "GET", auth: headers.get("authorization") });
      if (url.includes("/-/v1/search")) {
        return jsonResponse({
          total: 25,
          objects: [
            {
              searchScore: 1000,
              downloads: { weekly: 291590219, monthly: 1188429332 },
              package: { name: "react", version: "19.3.1", description: "React UI library", keywords: ["react"] },
            },
          ],
        });
      }
      if (url.includes("/dist-tags")) {
        return jsonResponse({ latest: "26.6.12", next: "26.7.0-rc.1" });
      }
      if (url.includes("/downloads/point/")) {
        return jsonResponse({ downloads: 735492274, start: "2026-12-06", end: "2026-12-12", package: "@types/node" });
      }
      if (url.includes("/downloads/range/")) {
        return jsonResponse({
          package: "react",
          start: "2026-12-11",
          end: "2026-12-12",
          downloads: [
            { day: "2026-12-11", downloads: 100 },
            { day: "2026-12-12", downloads: 200 },
          ],
        });
      }
      return jsonResponse({
        name: "@types/node",
        version: "26.6.12",
        description: "TypeScript definitions for node",
        license: "MIT",
        repository: { url: "https://github.com/DefinitelyTyped/DefinitelyTyped.git" },
        dependencies: { undici: "^7.0.0" },
        dist: { tarball: "https://registry.npmjs.org/@types/node/-/node-26.6.12.tgz", fileCount: 109 },
      });
    });

    expect(await client.probe()).toEqual({ connected: true, registry: NPM_REGISTRY_BASE_URL, sampleCount: 1 });

    const search = (await client.invoke("npm_registry_search_packages", { text: "react", size: 1, from: 0 })) as Record<
      string,
      unknown
    >;
    expect(search).toMatchObject({ count: 1, total: 25, from: 0, hasMore: true, nextFrom: 1 });

    const pkg = (await client.invoke("npm_registry_get_package_version", { package_name: "@types/node" })) as Record<
      string,
      unknown
    >;
    expect(pkg).toMatchObject({ name: "@types/node", version: "26.6.12", license: "MIT" });

    const tags = (await client.invoke("npm_registry_get_dist_tags", { package_name: "@types/node" })) as Record<
      string,
      unknown
    >;
    expect(tags).toEqual({ package: "@types/node", distTags: { latest: "26.6.12", next: "26.7.0-rc.1" } });

    const point = (await client.invoke("npm_registry_get_downloads_point", {
      package_name: "@types/node",
      period: "last-week",
    })) as Record<string, unknown>;
    expect(point).toMatchObject({ package: "@types/node", downloads: 735492274 });

    const range = (await client.invoke("npm_registry_get_downloads_range", {
      package_name: "react",
      period: "2026-12-11:2026-12-12",
    })) as Record<string, unknown>;
    expect(range).toMatchObject({ package: "react", dayCount: 2, totalDownloads: 300 });

    expect(calls).toHaveLength(6);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.auth).toBeNull();
    }
    expect(calls[2]!.url).toBe(`${NPM_REGISTRY_BASE_URL}/%40types%2Fnode/latest`);
    expect(calls[3]!.url).toBe(`${NPM_REGISTRY_BASE_URL}/-/package/%40types%2Fnode/dist-tags`);
    expect(calls[4]!.url).toBe(`${NPM_DOWNLOADS_BASE_URL}/downloads/point/last-week/@types/node`);
    expect(calls[5]!.url).toBe(`${NPM_DOWNLOADS_BASE_URL}/downloads/range/2026-12-11:2026-12-12/react`);
  });

  it("rejects invalid package names, periods, pagination, and unknown keys with zero upstream calls", async () => {
    const client = npmRegistryClient({}, async () => {
      throw new Error("should not call upstream");
    });

    await expect(client.invoke("npm_registry_search_packages", { text: "" })).rejects.toMatchObject({
      status: 422,
      details: { code: "npm_registry_invalid_arguments" },
    });
    await expect(client.invoke("npm_registry_search_packages", { text: "ok", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "npm_registry_invalid_arguments" },
    });
    await expect(client.invoke("npm_registry_get_package_version", { package_name: "../etc/passwd" })).rejects.toMatchObject({
      status: 422,
      details: { code: "npm_registry_invalid_arguments" },
    });
    await expect(client.invoke("npm_registry_get_package_version", { package_name: "react", version: "../bad" })).rejects.toMatchObject({
      status: 422,
      details: { code: "npm_registry_invalid_arguments" },
    });
    await expect(client.invoke("npm_registry_get_dist_tags", { package_name: "react", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "npm_registry_invalid_arguments" },
    });
    await expect(client.invoke("npm_registry_get_downloads_point", { package_name: "react", period: "forever" })).rejects.toMatchObject({
      status: 422,
      details: { code: "npm_registry_invalid_arguments" },
    });
    await expect(client.invoke("npm_registry_get_downloads_range", { package_name: "react", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "npm_registry_invalid_arguments" },
    });
    await expect(client.invoke("npm_registry_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "npm_registry_unknown_tool" },
    });
  });

  it("maps HTTP 404/429, guards malformed payloads, handles offset cap at 10000, enforces 4 MiB cap, and respects AbortSignal", async () => {
    const notFound = npmRegistryClient({}, async () => jsonResponse({ error: "Not found" }, 404));
    await expect(notFound.invoke("npm_registry_get_package_version", { package_name: "does-not-exist-xyz" })).rejects.toMatchObject({
      status: 404,
      details: { code: "npm_registry_not_found" },
    });

    const rateLimited = npmRegistryClient({}, async () => jsonResponse({ error: "Rate limited" }, 429));
    await expect(rateLimited.invoke("npm_registry_search_packages", { text: "react" })).rejects.toMatchObject({
      status: 429,
      details: { code: "npm_registry_rate_limited" },
    });

    const atCap = npmRegistryClient({}, async () =>
      jsonResponse({ total: 20000, objects: [{ package: { name: "react", version: "19.0.0" } }] }),
    );
    const capRes = (await atCap.invoke("npm_registry_search_packages", { text: "react", from: 10000, size: 1 })) as Record<
      string,
      unknown
    >;
    expect(capRes.nextFrom).toBeNull();
    expect(capRes.hasMore).toBe(false);

    const emptyPage = npmRegistryClient({}, async () => jsonResponse({ total: 500, objects: [] }));
    const emptyRes = (await emptyPage.invoke("npm_registry_search_packages", {
      text: "react",
      from: 20,
      size: 20,
    })) as Record<string, unknown>;
    expect(emptyRes).toMatchObject({ count: 0, total: 500, from: 20, hasMore: false, nextFrom: null });

    const badSearch = npmRegistryClient({}, async () => jsonResponse({ notObjects: [] }));
    await expect(badSearch.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "npm_registry_invalid_response" },
    });

    const badTags = npmRegistryClient({}, async () => jsonResponse({ latest: 123 }));
    await expect(badTags.invoke("npm_registry_get_dist_tags", { package_name: "react" })).rejects.toMatchObject({
      status: 502,
      details: { code: "npm_registry_invalid_response" },
    });

    const oversized = npmRegistryClient({}, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 64), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(oversized.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "npm_registry_output_limit" },
    });

    const controller = new AbortController();
    controller.abort();
    const aborted = npmRegistryClient({}, async () => jsonResponse({ objects: [] }), controller.signal);
    await expect(aborted.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "npm_registry_deadline_exceeded" },
    });
  });
});
