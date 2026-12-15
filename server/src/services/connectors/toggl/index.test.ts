import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  TOGGL_API_URL,
  TOGGL_METHOD,
  TOGGL_TOOLS,
  isCurrentTogglCatalogEntry,
  isTogglConnection,
  togglClient,
  togglRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

describe("Toggl Track REST connector", () => {
  it("registers in REST_CONNECTORS and matches rest-api-key connections", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "toggl", connectionMethodKey: TOGGL_METHOD, url: TOGGL_API_URL },
    };
    const trailingSlashConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "toggl", connectionMethodKey: TOGGL_METHOD, url: `${TOGGL_API_URL}/` },
    };
    expect(isTogglConnection(conn)).toBe(true);
    expect(isTogglConnection(trailingSlashConn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("toggl");
    expect(restConnectorFor({ transport: "mcp", config: { sourceTemplateKey: "toggl" } })).toBeUndefined();
    expect(
      isTogglConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "toggl", connectionMethodKey: "oauth", url: TOGGL_API_URL },
      }),
    ).toBe(false);

    expect(TOGGL_TOOLS).toHaveLength(9);
    expect(TOGGL_TOOLS.filter((t) => togglRisk(t.name) === "read")).toHaveLength(7);
    expect(TOGGL_TOOLS.filter((t) => togglRisk(t.name) === "write").map((t) => t.name)).toEqual([
      "toggl_create_project",
      "toggl_create_tag",
    ]);

    for (const tool of TOGGL_TOOLS) {
      const risk = togglRisk(tool.name);
      expect(
        isCurrentTogglCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentTogglCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(false);
    }
    expect(togglRisk("toggl_unknown")).toBe("destructive");
  });

  it("dispatches probe and all 9 tools with exact URLs, query params, methods, bodies, and Bearer auth", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: headers.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      if (url.endsWith("/users/me/settings")) return jsonResponse({ current_workspace_id: 21866539, time_format: "12h" });
      if (url.endsWith("/organizations")) return jsonResponse([{ id: 21867175, name: "Dotta's organization" }]);
      if (url.endsWith("/workspaces/21866539/settings")) return jsonResponse({ workspace_id: 21866539, currency: "USD" });
      if (url.endsWith("/organizations/21867175/workspaces/21866539/projects/6122392")) {
        return jsonResponse({ id: 6122392, name: "Paperclip Test Project" });
      }
      if (url.includes("/organizations/21867175/workspaces/21866539/projects") && init.method === "POST") {
        return jsonResponse({ id: 6122393, name: "New Project" }, 201);
      }
      if (url.includes("/organizations/21867175/workspaces/21866539/projects")) {
        return jsonResponse({ page: 1, per_page: 20, data: [{ id: 6122392, name: "Paperclip Test Project" }] });
      }
      if (url.includes("/workspaces/21866539/tags") && init.method === "POST") {
        return jsonResponse({ id: 99, name: "urgent" }, 201);
      }
      if (url.includes("/workspaces/21866539/tags")) {
        return jsonResponse({ page: 1, per_page: 20, data: [{ id: 99, name: "urgent" }] });
      }
      if (url.includes("/workspaces/21866539/clients")) {
        return jsonResponse({ page: 1, per_page: 20, data: [{ id: 77, name: "Acme" }] });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = togglClient({ Authorization: "Bearer toggl_sk_secret" }, request);
    await expect(client.probe()).resolves.toEqual({ status: "ok", currentWorkspaceId: 21866539 });
    await expect(client.invoke("toggl_get_user_settings", {})).resolves.toMatchObject({ current_workspace_id: 21866539 });
    await expect(client.invoke("toggl_list_organizations", {})).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("toggl_get_workspace_settings", { workspaceId: "21866539" })).resolves.toMatchObject({ currency: "USD" });
    await expect(
      client.invoke("toggl_list_projects", { organizationId: "21867175", workspaceId: "21866539", page: 2, perPage: 10 }),
    ).resolves.toMatchObject({ count: 1 });
    await expect(
      client.invoke("toggl_get_project", { organizationId: "21867175", workspaceId: "21866539", projectId: "6122392" }),
    ).resolves.toMatchObject({ id: 6122392 });
    await expect(client.invoke("toggl_list_tags", { workspaceId: "21866539", page: 1, perPage: 15 })).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("toggl_list_clients", { workspaceId: "21866539", page: 1, perPage: 15 })).resolves.toMatchObject({ count: 1 });
    await expect(
      client.invoke("toggl_create_project", {
        organizationId: "21867175",
        workspaceId: "21866539",
        name: "New Project",
        color: "#5252D6",
        billable: true,
      }),
    ).resolves.toMatchObject({ id: 6122393 });
    await expect(client.invoke("toggl_create_tag", { workspaceId: "21866539", name: "urgent" })).resolves.toMatchObject({ id: 99 });

    expect(calls).toEqual([
      { url: "https://app.toggl.com/api/users/me/settings", method: "GET", auth: "Bearer toggl_sk_secret", body: null },
      { url: "https://app.toggl.com/api/users/me/settings", method: "GET", auth: "Bearer toggl_sk_secret", body: null },
      { url: "https://app.toggl.com/api/organizations", method: "GET", auth: "Bearer toggl_sk_secret", body: null },
      { url: "https://app.toggl.com/api/workspaces/21866539/settings", method: "GET", auth: "Bearer toggl_sk_secret", body: null },
      { url: "https://app.toggl.com/api/organizations/21867175/workspaces/21866539/projects?page=2&per_page=10", method: "GET", auth: "Bearer toggl_sk_secret", body: null },
      { url: "https://app.toggl.com/api/organizations/21867175/workspaces/21866539/projects/6122392", method: "GET", auth: "Bearer toggl_sk_secret", body: null },
      { url: "https://app.toggl.com/api/workspaces/21866539/tags?page=1&per_page=15", method: "GET", auth: "Bearer toggl_sk_secret", body: null },
      { url: "https://app.toggl.com/api/workspaces/21866539/clients?page=1&per_page=15", method: "GET", auth: "Bearer toggl_sk_secret", body: null },
      {
        url: "https://app.toggl.com/api/organizations/21867175/workspaces/21866539/projects",
        method: "POST",
        auth: "Bearer toggl_sk_secret",
        body: { name: "New Project", color: "#5252D6", billable: true },
      },
      {
        url: "https://app.toggl.com/api/workspaces/21866539/tags",
        method: "POST",
        auth: "Bearer toggl_sk_secret",
        body: { name: "urgent" },
      },
    ]);
  });

  it("rejects missing credentials, invalid inputs, unknown keys, path traversal, and unknown tools", async () => {
    expect(() => togglClient({}, async () => jsonResponse({}))).toThrow(/Reconnect Toggl Track/i);
    const client = togglClient({ Authorization: "Bearer toggl_sk_key" }, async () => jsonResponse({}));
    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["toggl_get_user_settings", { extra: true }],
      ["toggl_list_organizations", { extra: true }],
      ["toggl_get_workspace_settings", { workspaceId: "../123" }],
      ["toggl_list_projects", { organizationId: "abc", workspaceId: "123" }],
      ["toggl_get_project", { organizationId: "1", workspaceId: "2", projectId: "../3" }],
      ["toggl_list_tags", { workspaceId: "1", perPage: 200 }],
      ["toggl_list_clients", { workspaceId: "1", page: 0 }],
      ["toggl_create_project", { organizationId: "1", workspaceId: "2", name: "X", color: "blue" }],
      ["toggl_create_tag", { workspaceId: "1", name: "" }],
    ];
    for (const [tool, args] of invalidCases) {
      await expect(client.invoke(tool, args)).rejects.toMatchObject({ status: 422, details: { code: "toggl_arguments_invalid" } });
    }
    await expect(client.invoke("toggl_delete_project", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "toggl_tool_not_found" },
    });
  });

  it("handles HTTP errors, incomplete 2xx writes, redaction, 4 MiB limit, and timeouts", async () => {
    const secret = "toggl_sk_ultra_secret_999";
    const client401 = togglClient({ Authorization: `Bearer ${secret}` }, async () => new Response("unauthorized", { status: 401 }));
    await expect(client401.invoke("toggl_get_user_settings", {})).rejects.toMatchObject({
      status: 401,
      details: { code: "toggl_request_failed" },
    });

    const clientRedaction = togglClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ note: `leaked ${secret}` }),
    );
    const out = await clientRedaction.invoke("toggl_get_user_settings", {});
    expect(JSON.stringify(out)).not.toContain(secret);

    const clientBadOrgs = togglClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ not: "array" }),
    );
    await expect(clientBadOrgs.invoke("toggl_list_organizations", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "toggl_invalid_response" },
    });

    const clientIncompleteWrite = togglClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ name: "No ID" }),
    );
    await expect(
      clientIncompleteWrite.invoke("toggl_create_tag", { workspaceId: "1", name: "tag" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "toggl_outcome_unknown" },
    });

    const overLimit = togglClient({ Authorization: `Bearer ${secret}` }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 10), { status: 200 }),
    );
    await expect(overLimit.invoke("toggl_get_user_settings", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "toggl_output_limit" },
    });

    const expired = togglClient({ Authorization: `Bearer ${secret}` }, async () => jsonResponse({}), new AbortController().signal, Date.now() - 10);
    await expect(expired.invoke("toggl_get_user_settings", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "toggl_deadline_exceeded" },
    });
  });
});
