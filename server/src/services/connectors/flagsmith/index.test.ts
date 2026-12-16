import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  FLAGSMITH_API_URL,
  FLAGSMITH_CATALOG_TOOLS,
  FLAGSMITH_METHOD,
  FLAGSMITH_TOOLS,
  flagsmithClient,
  flagsmithRisk,
  isCurrentFlagsmithCatalogEntry,
  isFlagsmithConnection,
} from "./index.js";

const ORG_ID = 43485;
const PROJ_ID = 59011;
const ENV_KEY = "env_test_key_123456";
const FEAT_ID = 320902;
const STATE_ID = 1952106;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Flagsmith REST connector", () => {
  it("registers in restConnectorFor, checks transport/template/method/url, and validates risk + catalog currency for all 8 tools", () => {
    const validConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "flagsmith", connectionMethodKey: FLAGSMITH_METHOD, url: FLAGSMITH_API_URL },
    };
    const registered = restConnectorFor(validConn);
    expect(registered?.sourceTemplateKey).toBe("flagsmith");
    expect(isFlagsmithConnection(validConn)).toBe(true);
    expect(isFlagsmithConnection({ transport: "mcp", config: validConn.config })).toBe(false);
    expect(
      isFlagsmithConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "flagsmith", connectionMethodKey: FLAGSMITH_METHOD, url: "https://evil.example/api/v1" },
      }),
    ).toBe(false);

    for (const tool of FLAGSMITH_CATALOG_TOOLS) {
      const riskLevel = flagsmithRisk(tool.name);
      expect(registered!.risk(tool.name)).toBe(riskLevel);
      expect(tool.inputSchema.type).toBe("object");
      expect(
        isCurrentFlagsmithCatalogEntry({
          toolName: tool.name,
          schemaHash: stableHash(tool.inputSchema),
          versionHash: descriptorHash(tool, riskLevel),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(flagsmithRisk("flagsmith_unknown")).toBe("destructive");
    expect(
      isCurrentFlagsmithCatalogEntry({
        toolName: FLAGSMITH_CATALOG_TOOLS[0]!.name,
        schemaHash: "stale",
        versionHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("invokes all 8 tools with exact URLs, methods, decoded POST/PATCH bodies, Api-Key header, and secret redaction", async () => {
    const seen: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const method = (init.method ?? "GET").toUpperCase();
      seen.push({
        url,
        method,
        headers,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });

      if (
        (url === "https://api.flagsmith.com/api/v1/organisations/" ||
          url === "https://api.flagsmith.com/api/v1/organisations/?page=2&page_size=10") &&
        method === "GET"
      ) {
        return jsonResponse({
          count: 15,
          next: url.includes("page=2") ? null : "https://api.flagsmith.com/api/v1/organisations/?page=2",
          results: [{ id: ORG_ID, uuid: "org-uuid", name: "Paperclip", role: "ADMIN", subscription: { plan: "free", max_api_calls: 50000 } }],
        });
      }
      if (url === `https://api.flagsmith.com/api/v1/projects/?organisation=${ORG_ID}` && method === "GET") {
        return jsonResponse([{ id: PROJ_ID, uuid: "proj-uuid", name: "My first project", organisation: ORG_ID }]);
      }
      if (url === `https://api.flagsmith.com/api/v1/environments/?project=${PROJ_ID}&page=1&page_size=10` && method === "GET") {
        return jsonResponse({
          count: 12,
          next: `https://api.flagsmith.com/api/v1/environments/?project=${PROJ_ID}&page=2&page_size=10`,
          results: [{ id: 125675, uuid: "env-uuid", name: "Development", api_key: ENV_KEY, project: PROJ_ID }],
        });
      }
      if (url === `https://api.flagsmith.com/api/v1/projects/${PROJ_ID}/features/?search=demo&page=1&page_size=10` && method === "GET") {
        return jsonResponse({
          count: 1,
          results: [{ id: FEAT_ID, name: "show_demo_button", type: "MULTIVARIATE", default_enabled: false, initial_value: "control", description: "leaks flagsmith_secret_999" }],
        });
      }
      if (url === `https://api.flagsmith.com/api/v1/environments/${ENV_KEY}/featurestates/?feature=${FEAT_ID}&page=1&page_size=10` && method === "GET") {
        return jsonResponse({
          count: 1,
          results: [{ id: STATE_ID, uuid: "fs-uuid", feature: FEAT_ID, environment: 125675, enabled: false, feature_state_value: "control", version: 1 }],
        });
      }
      if (url === `https://api.flagsmith.com/api/v1/projects/${PROJ_ID}/segments/?page=1&page_size=10` && method === "GET") {
        return jsonResponse({
          count: 1,
          results: [{ id: 77, uuid: "seg-uuid", name: "Beta Users", project: PROJ_ID }],
        });
      }
      if (url === `https://api.flagsmith.com/api/v1/projects/${PROJ_ID}/features/` && method === "POST") {
        return jsonResponse({ id: 320999, name: "new_checkout", type: "STANDARD", default_enabled: true, initial_value: "v2" }, 201);
      }
      if (url === `https://api.flagsmith.com/api/v1/environments/${ENV_KEY}/featurestates/${STATE_ID}/` && method === "PATCH") {
        return jsonResponse({ id: STATE_ID, feature: FEAT_ID, environment: 125675, enabled: true, feature_state_value: "variant" }, 200);
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const client = flagsmithClient({ Authorization: "Bearer flagsmith_secret_999" }, request);
    await expect(client.probe()).resolves.toEqual({ connected: true, organisationCount: 1 });

    const orgs = await client.invoke("flagsmith_list_organisations", { page: 2, pageSize: 10 });
    const projects = await client.invoke("flagsmith_list_projects", { organisationId: ORG_ID });
    const envs = await client.invoke("flagsmith_list_environments", { projectId: PROJ_ID, page: 1, pageSize: 10 });
    const features = await client.invoke("flagsmith_list_features", { projectId: PROJ_ID, search: "demo", pageSize: 10 });
    const states = await client.invoke("flagsmith_list_feature_states", { environmentKey: ENV_KEY, featureId: FEAT_ID, pageSize: 10 });
    const segments = await client.invoke("flagsmith_list_segments", { projectId: PROJ_ID, pageSize: 10 });
    const created = await client.invoke("flagsmith_create_feature", {
      projectId: PROJ_ID,
      name: "new_checkout",
      description: "New checkout flow",
      defaultEnabled: true,
      initialValue: "v2",
      type: "STANDARD",
    });
    const updated = await client.invoke("flagsmith_update_feature_state", {
      environmentKey: ENV_KEY,
      featureStateId: STATE_ID,
      enabled: true,
      featureStateValue: "variant",
    });

    expect(orgs).toMatchObject({ page: 2, pageSize: 10, hasNext: false, count: 15, organisations: [expect.objectContaining({ id: ORG_ID, name: "Paperclip", plan: "free" })] });
    expect(projects).toMatchObject({ count: 1, projects: [expect.objectContaining({ id: PROJ_ID, name: "My first project" })] });
    expect(envs).toMatchObject({ page: 1, pageSize: 10, hasNext: true, count: 12, environments: [expect.objectContaining({ name: "Development", environmentKey: ENV_KEY })] });
    expect(JSON.stringify(features)).not.toContain("flagsmith_secret_999");
    expect(states).toMatchObject({ count: 1, featureStates: [expect.objectContaining({ id: STATE_ID, enabled: false })] });
    expect(segments).toMatchObject({ count: 1, segments: [expect.objectContaining({ name: "Beta Users" })] });
    expect(created).toMatchObject({ id: 320999, name: "new_checkout" });
    expect(updated).toMatchObject({ id: STATE_ID, enabled: true, featureStateValue: "variant" });

    const createPost = seen.find((c) => c.method === "POST");
    expect(createPost?.body).toEqual({
      name: "new_checkout",
      description: "New checkout flow",
      default_enabled: true,
      initial_value: "v2",
      type: "STANDARD",
    });
    const patchCall = seen.find((c) => c.method === "PATCH");
    expect(patchCall?.body).toEqual({
      enabled: true,
      feature_state_value: "variant",
    });

    for (const call of seen) {
      expect(call.headers.Authorization).toBe("Api-Key flagsmith_secret_999");
    }
  });

  it("rejects invalid inputs, missing creds, incomplete writes (null/array/empty), HTTP errors, 4 MiB cap, and mid-flight AbortSignal", async () => {
    expect(() => flagsmithClient({}, vi.fn(async () => jsonResponse({ results: [] })))).toThrow(/Flagsmith Organisation Admin API key is missing/);

    const client = flagsmithClient({ Authorization: "Api-Key fs_test_key" }, vi.fn(async () => jsonResponse({ results: [] })));
    const invalidCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["flagsmith_list_organisations", { extra: true }, { extra: 1 }],
      ["flagsmith_list_projects", { organisationId: 0 }, { extra: true }],
      ["flagsmith_list_environments", { projectId: -1 }, { projectId: PROJ_ID, extra: true }],
      ["flagsmith_list_features", { projectId: PROJ_ID, pageSize: 500 }, { projectId: PROJ_ID, extra: true }],
      ["flagsmith_list_feature_states", { environmentKey: "../etc" }, { environmentKey: ENV_KEY, extra: true }],
      ["flagsmith_list_segments", { projectId: 0 }, { projectId: PROJ_ID, extra: true }],
      ["flagsmith_create_feature", { projectId: PROJ_ID, name: "bad name!" }, { projectId: PROJ_ID, name: "ok", extra: true }],
      ["flagsmith_update_feature_state", { environmentKey: ENV_KEY, featureStateId: STATE_ID }, { environmentKey: ENV_KEY, featureStateId: STATE_ID, enabled: true, extra: true }],
    ];
    expect(invalidCases.map(([n]) => n).sort()).toEqual(FLAGSMITH_TOOLS.map((t) => t.name).sort());
    for (const [toolName, invalidArgs, unknownKeyArgs] of invalidCases) {
      await expect(client.invoke(toolName, invalidArgs)).rejects.toMatchObject({ status: 422 });
      await expect(client.invoke(toolName, unknownKeyArgs)).rejects.toMatchObject({ status: 422 });
    }
    await expect(client.invoke("flagsmith_unknown", {})).rejects.toMatchObject({ status: 404 });

    for (const badBody of [null, [], { ok: true }]) {
      const incompleteWrite = flagsmithClient({ Authorization: "Api-Key fs_test_key" }, vi.fn(async () => jsonResponse(badBody)));
      await expect(incompleteWrite.invoke("flagsmith_create_feature", { projectId: PROJ_ID, name: "ok_flag" })).rejects.toMatchObject({
        status: 502,
        details: { code: "flagsmith_outcome_unknown" },
      });
      await expect(
        incompleteWrite.invoke("flagsmith_update_feature_state", { environmentKey: ENV_KEY, featureStateId: STATE_ID, enabled: true }),
      ).rejects.toMatchObject({ status: 502, details: { code: "flagsmith_outcome_unknown" } });
    }

    const unauthClient = flagsmithClient({ Authorization: "Api-Key bad" }, vi.fn(async () => new Response("Unauthorized", { status: 401 })));
    await expect(unauthClient.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimitedClient = flagsmithClient({ Authorization: "Api-Key k" }, vi.fn(async () => new Response("Too Many Requests", { status: 429 })));
    await expect(rateLimitedClient.probe()).rejects.toMatchObject({ status: 429 });

    const hugeClient = flagsmithClient(
      { Authorization: "Api-Key k" },
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(hugeClient.invoke("flagsmith_list_organisations", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "flagsmith_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let fetchSignalAborted = false;
    const inflightClient = flagsmithClient(
      { Authorization: "Api-Key k" },
      vi.fn((_url: string, init: RequestInit) => {
        dispatched = true;
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            fetchSignalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
          controller.abort();
        });
      }),
      controller.signal,
    );
    await expect(inflightClient.probe()).rejects.toMatchObject({ status: 504, details: { code: "flagsmith_deadline_exceeded" } });
    expect(dispatched).toBe(true);
    expect(fetchSignalAborted).toBe(true);
  });
});
