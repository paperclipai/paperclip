import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  HARVEST_API_URL,
  HARVEST_CATALOG_TOOLS,
  HARVEST_METHOD,
  HARVEST_TOOLS,
  harvestClient,
  harvestRisk,
  isCurrentHarvestCatalogEntry,
  isHarvestConnection,
} from "./index.js";

const ACCOUNT_ID = "2275676";
const USER_ID = 5869782;
const CLIENT_ID = 18286752;
const PROJ_ID = 49830433;
const TASK_ID = 27566167;
const ENTRY_ID = 99001122;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Harvest REST connector", () => {
  it("registers in restConnectorFor, checks transport/template/method/url, and validates risk + catalog currency for all 8 tools", () => {
    const validConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "harvest", connectionMethodKey: HARVEST_METHOD, url: HARVEST_API_URL },
    };
    const registered = restConnectorFor(validConn);
    expect(registered?.sourceTemplateKey).toBe("harvest");
    expect(isHarvestConnection(validConn)).toBe(true);
    expect(isHarvestConnection({ transport: "mcp", config: validConn.config })).toBe(false);
    expect(
      isHarvestConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "harvest", connectionMethodKey: HARVEST_METHOD, url: "https://evil.example/v2" },
      }),
    ).toBe(false);

    for (const tool of HARVEST_CATALOG_TOOLS) {
      const riskLevel = harvestRisk(tool.name);
      expect(registered!.risk(tool.name)).toBe(riskLevel);
      expect(tool.inputSchema.type).toBe("object");
      expect(
        isCurrentHarvestCatalogEntry({
          toolName: tool.name,
          schemaHash: stableHash(tool.inputSchema),
          versionHash: descriptorHash(tool, riskLevel),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(harvestRisk("harvest_unknown")).toBe("destructive");
    expect(
      isCurrentHarvestCatalogEntry({
        toolName: HARVEST_CATALOG_TOOLS[0]!.name,
        schemaHash: "stale",
        versionHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("invokes all 8 tools with exact URLs, methods, decoded POST body, Harvest-Account-Id header, and secret redaction", async () => {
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

      if (url === "https://api.harvestapp.com/v2/users/me" && method === "GET") {
        return jsonResponse({ id: USER_ID, first_name: "Dotta", last_name: "Paperclip", email: "dotta@example.com", timezone: "Central Time", is_active: true, roles: ["Admin"] });
      }
      if (url === "https://api.harvestapp.com/v2/company" && method === "GET") {
        return jsonResponse({ name: "Paperclip Sandbox", base_uri: "https://paperclipsandbox.harvestapp.com", full_domain: "paperclipsandbox.harvestapp.com", plan_type: "trial", currency: "USD", is_active: true });
      }
      if (url === "https://api.harvestapp.com/v2/clients?is_active=true&page=1&per_page=10" && method === "GET") {
        return jsonResponse({
          clients: [{ id: CLIENT_ID, name: "Example Client", is_active: true, currency: "USD" }],
          total_entries: 1,
          total_pages: 1,
          next_page: null,
        });
      }
      if (url === `https://api.harvestapp.com/v2/projects?client_id=${CLIENT_ID}&is_active=true&page=1&per_page=10` && method === "GET") {
        return jsonResponse({
          projects: [{ id: PROJ_ID, name: "Example Project", client: { id: CLIENT_ID, name: "Example Client" }, is_active: true, is_billable: true, budget: 50 }],
          total_entries: 1,
          total_pages: 1,
          next_page: null,
        });
      }
      if (url === "https://api.harvestapp.com/v2/tasks?is_active=true&page=1&per_page=10" && method === "GET") {
        return jsonResponse({
          tasks: [{ id: TASK_ID, name: "Project Management", billable_by_default: true, is_default: true, is_active: true }],
          total_entries: 1,
          total_pages: 1,
          next_page: null,
        });
      }
      if (
        url === `https://api.harvestapp.com/v2/time_entries?user_id=${USER_ID}&project_id=${PROJ_ID}&from=2026-12-01&to=2026-12-13&page=1&per_page=10` &&
        method === "GET"
      ) {
        return jsonResponse({
          time_entries: [{ id: ENTRY_ID, spent_date: "2026-12-12", hours: 1.5, is_running: false, notes: "leaks harvest_secret_999" }],
          total_entries: 1,
          total_pages: 1,
          next_page: null,
        });
      }
      if (url === "https://api.harvestapp.com/v2/time_entries" && method === "POST") {
        return jsonResponse({ id: ENTRY_ID, spent_date: "2026-12-13", hours: 1.25, is_running: false, notes: "QA check" }, 201);
      }
      if (url === `https://api.harvestapp.com/v2/time_entries/${ENTRY_ID}/stop` && method === "PATCH") {
        return jsonResponse({ id: ENTRY_ID, spent_date: "2026-12-13", hours: 1.25, is_running: false }, 200);
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const client = harvestClient({ Authorization: "Bearer harvest_secret_999" }, request, ACCOUNT_ID);
    await expect(client.probe()).resolves.toEqual({ connected: true, userId: USER_ID, name: "Dotta Paperclip" });

    const user = await client.invoke("harvest_get_current_user", {});
    const company = await client.invoke("harvest_get_company", {});
    const clients = await client.invoke("harvest_list_clients", { isActive: true, perPage: 10 });
    const projects = await client.invoke("harvest_list_projects", { clientId: CLIENT_ID, isActive: true, perPage: 10 });
    const tasks = await client.invoke("harvest_list_tasks", { isActive: true, perPage: 10 });
    const entries = await client.invoke("harvest_list_time_entries", { userId: USER_ID, projectId: PROJ_ID, from: "2026-12-01", to: "2026-12-13", perPage: 10 });
    const created = await client.invoke("harvest_create_time_entry", {
      projectId: PROJ_ID,
      taskId: TASK_ID,
      spentDate: "2026-12-13",
      hours: 1.25,
      notes: "QA check",
    });
    const stopped = await client.invoke("harvest_stop_time_entry", { timeEntryId: ENTRY_ID });

    expect(user).toMatchObject({ id: USER_ID, firstName: "Dotta" });
    expect(company).toMatchObject({ name: "Paperclip Sandbox", planType: "trial" });
    expect(clients).toMatchObject({ count: 1, hasNext: false, clients: [expect.objectContaining({ id: CLIENT_ID })] });
    expect(projects).toMatchObject({ count: 1, projects: [expect.objectContaining({ id: PROJ_ID })] });
    expect(tasks).toMatchObject({ count: 1, tasks: [expect.objectContaining({ id: TASK_ID })] });
    expect(JSON.stringify(entries)).not.toContain("harvest_secret_999");
    expect(created).toMatchObject({ id: ENTRY_ID, hours: 1.25 });
    expect(stopped).toMatchObject({ id: ENTRY_ID, isRunning: false });

    const postCall = seen.find((c) => c.method === "POST");
    expect(postCall?.body).toEqual({
      project_id: PROJ_ID,
      task_id: TASK_ID,
      spent_date: "2026-12-13",
      hours: 1.25,
      notes: "QA check",
    });

    for (const call of seen) {
      expect(call.headers.Authorization).toBe("Bearer harvest_secret_999");
      expect(call.headers["Harvest-Account-Id"]).toBe(ACCOUNT_ID);
    }
  });

  it("rejects invalid inputs, impossible dates, missing creds, incomplete writes, HTTP errors, 4 MiB cap, and mid-flight AbortSignal", async () => {
    expect(() => harvestClient({}, vi.fn(async () => jsonResponse({})), ACCOUNT_ID)).toThrow(/Harvest Personal Access Token is missing/);
    expect(() => harvestClient({ Authorization: "Bearer tok" }, vi.fn(async () => jsonResponse({})), "")).toThrow(/Harvest Account ID is missing/);

    const client = harvestClient({ Authorization: "Bearer tok" }, vi.fn(async () => jsonResponse({})), ACCOUNT_ID);
    const invalidCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["harvest_get_current_user", { extra: true }, { extra: 1 }],
      ["harvest_get_company", { extra: true }, { extra: 1 }],
      ["harvest_list_clients", { perPage: 500 }, { extra: true }],
      ["harvest_list_projects", { clientId: 0 }, { extra: true }],
      ["harvest_list_tasks", { page: 0 }, { extra: true }],
      ["harvest_list_time_entries", { from: "2026-02-30" }, { extra: true }],
      ["harvest_create_time_entry", { projectId: PROJ_ID, taskId: TASK_ID, spentDate: "2026-02-30" }, { projectId: PROJ_ID, taskId: TASK_ID, spentDate: "2026-12-13", extra: true }],
      ["harvest_stop_time_entry", { timeEntryId: -1 }, { timeEntryId: ENTRY_ID, extra: true }],
    ];
    expect(invalidCases.map(([n]) => n).sort()).toEqual(HARVEST_TOOLS.map((t) => t.name).sort());
    for (const [toolName, invalidArgs, unknownKeyArgs] of invalidCases) {
      await expect(client.invoke(toolName, invalidArgs)).rejects.toMatchObject({ status: 422 });
      await expect(client.invoke(toolName, unknownKeyArgs)).rejects.toMatchObject({ status: 422 });
    }
    await expect(client.invoke("harvest_list_time_entries", { from: "2026-12-13", to: "2026-12-01" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("harvest_unknown", {})).rejects.toMatchObject({ status: 404 });

    for (const badBody of [null, [], { ok: true }]) {
      const incompleteWrite = harvestClient({ Authorization: "Bearer tok" }, vi.fn(async () => jsonResponse(badBody)), ACCOUNT_ID);
      await expect(
        incompleteWrite.invoke("harvest_create_time_entry", { projectId: PROJ_ID, taskId: TASK_ID, spentDate: "2026-12-13" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "harvest_outcome_unknown" } });
      await expect(
        incompleteWrite.invoke("harvest_stop_time_entry", { timeEntryId: ENTRY_ID }),
      ).rejects.toMatchObject({ status: 502, details: { code: "harvest_outcome_unknown" } });
    }

    const unauthClient = harvestClient({ Authorization: "Bearer bad" }, vi.fn(async () => new Response("Unauthorized", { status: 401 })), ACCOUNT_ID);
    await expect(unauthClient.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimitedClient = harvestClient({ Authorization: "Bearer tok" }, vi.fn(async () => new Response("Too Many Requests", { status: 429 })), ACCOUNT_ID);
    await expect(rateLimitedClient.probe()).rejects.toMatchObject({ status: 429 });

    const hugeClient = harvestClient(
      { Authorization: "Bearer tok" },
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
      ACCOUNT_ID,
    );
    await expect(hugeClient.invoke("harvest_get_current_user", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "harvest_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let fetchSignalAborted = false;
    const inflightClient = harvestClient(
      { Authorization: "Bearer tok" },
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
      ACCOUNT_ID,
      controller.signal,
    );
    await expect(inflightClient.probe()).rejects.toMatchObject({ status: 504, details: { code: "harvest_deadline_exceeded" } });
    expect(dispatched).toBe(true);
    expect(fetchSignalAborted).toBe(true);
  });
});
