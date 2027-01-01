import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  CLOCKIFY_API_URL,
  CLOCKIFY_METHOD,
  CLOCKIFY_TOOLS,
  clockifyClient,
  clockifyRisk,
  isClockifyConnection,
  isCurrentClockifyCatalogEntry,
} from "./index.js";

const WID = "6b1e31ffee1278baf97f5e1d";
const UID = "6b1e31ffee1278baf97f5e21";
const PID = "6b1e3279292603746118ece2";
const TID = "6b1e327d6f951e352c37c967";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Clockify REST connector", () => {
  it("registers in restConnectorFor, checks methodKey, and validates risk + catalog currency", () => {
    const conn = { transport: "rest_api", config: { sourceTemplateKey: "clockify", connectionMethodKey: CLOCKIFY_METHOD, url: CLOCKIFY_API_URL } };
    expect(isClockifyConnection(conn)).toBe(true);
    expect(isClockifyConnection({ transport: "rest_api", config: { sourceTemplateKey: "clockify", connectionMethodKey: "other", url: CLOCKIFY_API_URL } })).toBe(false);
    expect(isClockifyConnection({ transport: "rest_api", config: { sourceTemplateKey: "clockify", url: CLOCKIFY_API_URL } })).toBe(false);
    expect(isClockifyConnection({ transport: "rest_api", config: { sourceTemplateKey: "clockify", connectionMethodKey: CLOCKIFY_METHOD, url: "https://evil.example.com" } })).toBe(false);
    expect(isClockifyConnection({ transport: "mcp_remote", config: { sourceTemplateKey: "clockify" } })).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered).toBeDefined();
    expect(registered?.sourceTemplateKey).toBe("clockify");
    expect(registered?.tools).toHaveLength(7);

    expect(clockifyRisk("clockify_get_user")).toBe("read");
    expect(clockifyRisk("clockify_list_workspaces")).toBe("read");
    expect(clockifyRisk("clockify_list_projects")).toBe("read");
    expect(clockifyRisk("clockify_list_tags")).toBe("read");
    expect(clockifyRisk("clockify_list_time_entries")).toBe("read");
    expect(clockifyRisk("clockify_create_time_entry")).toBe("write");
    expect(clockifyRisk("clockify_create_project")).toBe("write");
    expect(clockifyRisk("clockify_unknown")).toBe("write");

    expect(
      isCurrentClockifyCatalogEntry({
        toolName: "clockify_get_user",
        versionHash: "wrong",
        schemaHash: "wrong",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("invokes all 7 tools with exact URLs, methods, bodies, X-Api-Key header, and zero Authorization header", async () => {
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

      if (url === "https://api.clockify.me/api/v1/user" && method === "GET") {
        return jsonResponse({ id: UID, name: "Dotta", activeWorkspace: WID, defaultWorkspace: WID, status: "ACTIVE" });
      }
      if (url === "https://api.clockify.me/api/v1/workspaces" && method === "GET") {
        return jsonResponse([{ id: WID, name: "Paperclip Sandbox", memberships: [{ userId: UID }] }]);
      }
      if (url === `https://api.clockify.me/api/v1/workspaces/${WID}/projects?name=Paperclip&archived=false&page=1&page-size=10` && method === "GET") {
        return jsonResponse([{ id: PID, name: "Paperclip Test Project", workspaceId: WID, billable: true, archived: false }]);
      }
      if (url === `https://api.clockify.me/api/v1/workspaces/${WID}/tags?page=1&page-size=10` && method === "GET") {
        return jsonResponse([{ id: TID, name: "Paperclip Test Tag", workspaceId: WID, archived: false }]);
      }
      if (url === `https://api.clockify.me/api/v1/workspaces/${WID}/user/${UID}/time-entries?start=2026-12-01T00%3A00%3A00Z&end=2026-12-13T00%3A00%3A00Z&page=1&page-size=10` && method === "GET") {
        return jsonResponse([
          {
            id: "6b1e32900000000000000001",
            description: "Connector QA",
            workspaceId: WID,
            userId: UID,
            projectId: PID,
            tagIds: [TID],
            billable: true,
            timeInterval: { start: "2026-12-12T10:00:00Z", end: "2026-12-12T11:00:00Z", duration: "PT1H" },
          },
        ]);
      }
      if (url === `https://api.clockify.me/api/v1/workspaces/${WID}/time-entries` && method === "POST") {
        return jsonResponse({
          id: "6b1e32900000000000000002",
          description: "API test",
          workspaceId: WID,
          userId: UID,
          projectId: PID,
          tagIds: [TID],
          billable: false,
          timeInterval: { start: "2026-12-12T12:00:00Z", end: "2026-12-12T12:30:00Z", duration: "PT30M" },
        }, 201);
      }
      if (url === `https://api.clockify.me/api/v1/workspaces/${WID}/projects` && method === "POST") {
        return jsonResponse({
          id: "6b1e32900000000000000003",
          name: "New Project",
          workspaceId: WID,
          billable: true,
          color: "#03A9F4",
          archived: false,
        }, 201);
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const client = clockifyClient({ "X-Api-Key": "clockify_test_secret_key" }, request);
    await expect(client.probe()).resolves.toEqual({
      connected: true,
      userId: UID,
      name: "Dotta",
      activeWorkspace: WID,
    });

    const user = await client.invoke("clockify_get_user", {});
    const workspaces = await client.invoke("clockify_list_workspaces", {});
    const projects = await client.invoke("clockify_list_projects", { workspaceId: WID, name: "Paperclip", archived: false, pageSize: 10 });
    const tags = await client.invoke("clockify_list_tags", { workspaceId: WID, pageSize: 10 });
    const entries = await client.invoke("clockify_list_time_entries", {
      workspaceId: WID,
      userId: UID,
      start: "2026-12-01T00:00:00Z",
      end: "2026-12-13T00:00:00Z",
      pageSize: 10,
    });
    const createdEntry = await client.invoke("clockify_create_time_entry", {
      workspaceId: WID,
      start: "2026-12-12T12:00:00Z",
      end: "2026-12-12T12:30:00Z",
      description: "API test",
      projectId: PID,
      tagIds: [TID],
      billable: false,
    });
    const runningTimer = await client.invoke("clockify_create_time_entry", {
      workspaceId: WID,
      start: "2026-12-12T12:00:00.1Z",
      end: "2026-12-12T12:00:00.900Z",
      description: "Sub-second interval",
    });
    const activeTimer = await client.invoke("clockify_create_time_entry", {
      workspaceId: WID,
      start: "2026-12-12T13:00:00Z",
      description: "Running timer",
    });
    const createdProject = await client.invoke("clockify_create_project", {
      workspaceId: WID,
      name: "New Project",
      billable: true,
      color: "#03A9F4",
      isPublic: false,
      note: "QA notes",
    });

    expect(user).toMatchObject({ id: UID, activeWorkspace: WID });
    expect(workspaces).toMatchObject({ count: 1, workspaces: [expect.objectContaining({ id: WID, name: "Paperclip Sandbox" })] });
    expect(projects).toMatchObject({ count: 1, projects: [expect.objectContaining({ id: PID, name: "Paperclip Test Project" })] });
    expect(tags).toMatchObject({ count: 1, tags: [expect.objectContaining({ id: TID, name: "Paperclip Test Tag" })] });
    expect(entries).toMatchObject({ count: 1, timeEntries: [expect.objectContaining({ duration: "PT1H" })] });
    expect(createdEntry).toMatchObject({ id: "6b1e32900000000000000002", duration: "PT30M" });
    expect(runningTimer).toMatchObject({ id: "6b1e32900000000000000002" });
    expect(activeTimer).toMatchObject({ id: "6b1e32900000000000000002" });
    expect(createdProject).toMatchObject({ id: "6b1e32900000000000000003", name: "New Project" });

    const entryPosts = seen.filter(
      (call) => call.method === "POST" && call.url === `https://api.clockify.me/api/v1/workspaces/${WID}/time-entries`,
    );
    expect(entryPosts.map((call) => call.body)).toEqual([
      {
        start: "2026-12-12T12:00:00Z",
        end: "2026-12-12T12:30:00Z",
        description: "API test",
        projectId: PID,
        tagIds: [TID],
        billable: false,
      },
      {
        start: "2026-12-12T12:00:00.1Z",
        end: "2026-12-12T12:00:00.900Z",
        description: "Sub-second interval",
      },
      {
        start: "2026-12-12T13:00:00Z",
        description: "Running timer",
      },
    ]);
    const projectPost = seen.find(
      (call) => call.method === "POST" && call.url === `https://api.clockify.me/api/v1/workspaces/${WID}/projects`,
    );
    expect(projectPost?.body).toEqual({
      name: "New Project",
      billable: true,
      color: "#03A9F4",
      isPublic: false,
      note: "QA notes",
    });

    for (const call of seen) {
      expect(call.headers["X-Api-Key"]).toBe("clockify_test_secret_key");
      expect(Object.keys(call.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
    }
  });

  it("rejects invalid inputs, impossible calendar dates, missing creds, incomplete writes, HTTP errors, 4 MiB cap, and AbortSignal", async () => {
    expect(() => clockifyClient({}, vi.fn(async () => jsonResponse([])))).toThrow(/Clockify API key is missing/);

    const client = clockifyClient({ "X-Api-Key": "clockify_test_key" }, vi.fn(async () => jsonResponse([])));
    const invalidCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["clockify_get_user", { extra: true }, { extra: 1 }],
      ["clockify_list_workspaces", { extra: true }, { extra: 1 }],
      ["clockify_list_projects", { workspaceId: "not-hex" }, { workspaceId: WID, extra: true }],
      ["clockify_list_tags", { workspaceId: WID, pageSize: 500 }, { workspaceId: WID, extra: true }],
      ["clockify_list_time_entries", { workspaceId: WID, userId: UID, start: "2026-02-30T00:00:00Z" }, { workspaceId: WID, userId: UID, extra: true }],
      ["clockify_create_time_entry", { workspaceId: WID, start: "2026-12-12T12:00:00Z", end: "2026-12-12T11:00:00Z" }, { workspaceId: WID, start: "2026-12-12T12:00:00Z", extra: true }],
      ["clockify_create_project", { workspaceId: WID, name: "X", color: "blue" }, { workspaceId: WID, name: "X", extra: true }],
    ];
    expect(invalidCases.map(([n]) => n).sort()).toEqual(CLOCKIFY_TOOLS.map((t) => t.name).sort());
    for (const [toolName, invalidArgs, unknownKeyArgs] of invalidCases) {
      await expect(client.invoke(toolName, invalidArgs)).rejects.toMatchObject({ status: 422 });
      await expect(client.invoke(toolName, unknownKeyArgs)).rejects.toMatchObject({ status: 422 });
    }
    await expect(
      client.invoke("clockify_create_time_entry", { workspaceId: WID, start: "2026-99-99T00:00:00Z" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      client.invoke("clockify_create_time_entry", {
        workspaceId: WID,
        start: "2026-12-12T12:00:00.900Z",
        end: "2026-12-12T12:00:00.100Z",
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      client.invoke("clockify_create_time_entry", {
        workspaceId: WID,
        start: "2026-12-12T12:00:00.500Z",
        end: "2026-12-12T12:00:00.5Z",
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("clockify_unknown", {})).rejects.toMatchObject({ status: 404 });

    const incompleteWrite = clockifyClient({ "X-Api-Key": "clockify_test_key" }, vi.fn(async () => jsonResponse({ ok: true })));
    await expect(
      incompleteWrite.invoke("clockify_create_time_entry", { workspaceId: WID, start: "2026-12-12T12:00:00Z" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "clockify_outcome_unknown" } });
    await expect(
      incompleteWrite.invoke("clockify_create_project", { workspaceId: WID, name: "Demo" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "clockify_outcome_unknown" } });

    const unauthClient = clockifyClient({ "X-Api-Key": "bad" }, vi.fn(async () => new Response("Unauthorized", { status: 401 })));
    await expect(unauthClient.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimitedClient = clockifyClient({ "X-Api-Key": "clockify_test_key" }, vi.fn(async () => new Response("Too Many Requests", { status: 429 })));
    await expect(rateLimitedClient.probe()).rejects.toMatchObject({ status: 429 });

    const hugeClient = clockifyClient(
      { "X-Api-Key": "clockify_test_key" },
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(hugeClient.invoke("clockify_list_workspaces", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "clockify_output_limit" },
    });

    const abortController = new AbortController();
    abortController.abort();
    const abortedClient = clockifyClient({ "X-Api-Key": "clockify_test_key" }, vi.fn(async () => jsonResponse([])), abortController.signal);
    await expect(abortedClient.probe()).rejects.toMatchObject({ status: 504 });
  });
});
