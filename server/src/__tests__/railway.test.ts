import { describe, expect, it, vi } from "vitest";
import { classifyRailwayToolRisk, railwayCommandBudgetMs, createRailwayClient, discoverRailwayWorkspace, isRailwayConnection, isRailwayEndpoint, isRailwayToolBlocked, RAILWAY_API_URL, RAILWAY_MCP_URL, RAILWAY_QUERIES, RAILWAY_TOOLS, railwayRisk } from "../services/railway.js";
import { deploymentData, instanceId, target, targetData } from "./fixtures/railway/provider.js";

function fixture(responder?: (query: string) => Response | undefined) {
  const request = vi.fn(async (_url: string, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body));
    return responder?.(query) ?? Response.json({ data: (query === RAILWAY_QUERIES.target || query === RAILWAY_QUERIES.serviceTarget) ? targetData : query === RAILWAY_QUERIES.deployment ? deploymentData : { deploymentRestart: true } });
  });
  const runCommand = vi.fn(async () => ({ exitCode: 0, stdout: "ok", stderr: "" }));
  const controller = new AbortController();
  return { request, runCommand, controller, client: createRailwayClient({ authorization: "Bearer railway-fixture-secret", request, runCommand, signal: controller.signal }) };
}

describe("Railway governed operations", () => {
  it("validates an authorized target without combining project and service root lookups", async () => {
    const f = fixture((query) => {
      if (query.includes("project(id:") && query.includes("service(id:")) {
        return Response.json({ errors: [{ message: "Not Authorized", path: ["service"], extensions: { code: "INTERNAL_SERVER_ERROR" } }], data: null });
      }
      if (query.includes("project(id:")) return Response.json({ data: { project: targetData.project, environment: targetData.environment } });
      if (query.includes("service(id:")) return Response.json({ data: { service: targetData.service, serviceInstance: targetData.serviceInstance } });
    });
    const { deploymentId: _, ...ids } = target;
    await expect(f.client.call("paperclip-railway-service-status", ids)).resolves.toEqual(targetData.serviceInstance);
    await expect(f.client.call("paperclip-railway-deployment-status", target)).resolves.toEqual(deploymentData.deployment);
    await expect(f.client.call("paperclip-railway-restart", target)).resolves.toMatchObject({ deploymentRestart: true });
    expect(f.request.mock.calls.filter(([, init]) => JSON.parse(String(init.body)).query.startsWith("mutation"))).toHaveLength(1);
  });

  it("binds project listing and the access probe to an explicit workspace", async () => {
    const f = fixture(() => Response.json({ data: { projects: { edges: [] } } }));
    await expect(f.client.call("paperclip-railway-list-projects", {})).rejects.toMatchObject({ code: "railway_invalid_arguments" });
    expect(f.request).not.toHaveBeenCalled();
    await f.client.probe(target.projectId);
    await f.client.call("paperclip-railway-list-projects", { workspaceId: target.projectId, first: 5 });
    expect(f.request.mock.calls.map(([, init]) => JSON.parse(String(init.body)).variables)).toEqual([
      { workspaceId: target.projectId, first: 1 }, { workspaceId: target.projectId, first: 5 },
    ]);
    expect(RAILWAY_QUERIES.projects).toContain("projects(workspaceId:$workspaceId,");
  });

  it.each(["structured", "sse"])("discovers workspace access from the hosted %s response without account profile scopes", async (format) => {
    const data = { workspaces: [{ id: target.projectId }] };
    const payload = { jsonrpc: "2.0", id: "paperclip-railway-workspace-probe", result: format === "structured" ? { structuredContent: data } : { content: [{ type: "text", text: JSON.stringify(data) }] } };
    const request = vi.fn(async () => format === "structured" ? Response.json(payload) : new Response(`data: ${JSON.stringify(payload)}\n\n`, { headers: { "content-type": "text/event-stream" } }));
    await expect(discoverRailwayWorkspace({ authorization: "Bearer fixture", request, signal: new AbortController().signal })).resolves.toBe(target.projectId);
    expect(request).toHaveBeenCalledWith(RAILWAY_MCP_URL, expect.objectContaining({ redirect: "error", body: expect.stringContaining('"name":"list-workspaces"') }));
  });

  it("keeps operations unavailable for empty or failed workspace discovery without exposing provider output", async () => {
    for (const result of [{ structuredContent: { workspaces: [] } }, { isError: true, content: [{ type: "text", text: "private provider details" }] }]) {
      const request = vi.fn(async () => Response.json({ result }));
      await expect(discoverRailwayWorkspace({ authorization: "Bearer fixture", request, signal: new AbortController().signal })).rejects.toThrow(/Railway/);
    }
  });

  it("recognizes Railway's HTTP 200 authorization errors without echoing provider details", async () => {
    const f = fixture(() => Response.json({ errors: [{ message: "Not Authorized", extensions: { code: "INTERNAL_SERVER_ERROR", private: "provider secret" } }], data: null }));
    await expect(f.client.probe(target.projectId)).rejects.toMatchObject({ code: "railway_api_authorization_required", status: 403, message: expect.stringContaining("workspace selected during consent") });
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it("reports a restricted environment instead of a workspace consent error when Railway denies the target", async () => {
    const denied = () => Response.json({ errors: [{ message: "Not Authorized" }], data: null });
    const other = "66666666-6666-4666-8666-666666666666";
    const page = (nodes: { id: string; canAccess: boolean }[], endCursor?: string) => Response.json({ data: { project: { id: target.projectId, environments: { edges: nodes.map((node) => ({ node: { ...node, name: "env", projectId: target.projectId } })), pageInfo: { hasNextPage: !!endCursor, endCursor: endCursor ?? null } } } } });
    const queries = (f: ReturnType<typeof fixture>) => f.request.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
    const { deploymentId: _, ...ids } = target;

    const restricted = fixture((q) => q === RAILWAY_QUERIES.target ? denied() : undefined);
    restricted.request.mockImplementation(async (_url, init) => {
      const { query, variables } = JSON.parse(String(init.body));
      if (query === RAILWAY_QUERIES.target) return denied();
      return variables.after ? page([{ id: target.environmentId, canAccess: false }]) : page([{ id: other, canAccess: true }], "next");
    });
    await expect(restricted.client.call("paperclip-railway-list-deployments", ids)).rejects.toMatchObject({ code: "railway_environment_restricted", status: 403, message: expect.stringContaining("restricted") });
    expect(queries(restricted).map((body) => [body.query, body.variables.after])).toEqual([[RAILWAY_QUERIES.target, undefined], [RAILWAY_QUERIES.environments, undefined], [RAILWAY_QUERIES.environments, "next"]]);

    const http403 = fixture((q) => q === RAILWAY_QUERIES.target ? new Response(null, { status: 403 }) : page([{ id: target.environmentId, canAccess: false }]));
    await expect(http403.client.call("paperclip-railway-service-status", ids)).rejects.toMatchObject({ code: "railway_environment_restricted" });

    const accessible = fixture((q) => q === RAILWAY_QUERIES.target ? denied() : page([{ id: target.environmentId, canAccess: true }]));
    await expect(accessible.client.call("paperclip-railway-service-status", ids)).rejects.toMatchObject({ code: "railway_api_authorization_required" });
    const unknown = fixture((q) => q === RAILWAY_QUERIES.target || q === RAILWAY_QUERIES.environments ? denied() : undefined);
    await expect(unknown.client.call("paperclip-railway-restart", target)).rejects.toMatchObject({ code: "railway_api_authorization_required" });
    expect(queries(unknown).every((body) => !body.query.startsWith("mutation"))).toBe(true);

    const revoked = fixture((q) => q === RAILWAY_QUERIES.target ? new Response(null, { status: 401 }) : page([{ id: target.environmentId, canAccess: false }]));
    await expect(revoked.client.call("paperclip-railway-service-status", ids)).rejects.toMatchObject({ code: "railway_api_authorization_required", status: 401 });
    expect(revoked.request).toHaveBeenCalledTimes(1);

    const aborted = fixture();
    aborted.request.mockImplementation(async (_url, init) => {
      if (JSON.parse(String(init.body)).query === RAILWAY_QUERIES.target) return denied();
      aborted.controller.abort(new Error("cancelled"));
      throw new Error("network");
    });
    await expect(aborted.client.call("paperclip-railway-service-status", ids)).rejects.toThrow("cancelled");
  });

  it("returns each environment's access flag from list-environments", async () => {
    const edges = [{ node: { id: target.environmentId, name: "production", projectId: target.projectId, canAccess: false } }, { node: { id: target.serviceId, name: "staging", projectId: target.projectId, canAccess: true } }];
    const f = fixture(() => Response.json({ data: { project: { id: target.projectId, environments: { edges, pageInfo: { hasNextPage: false, endCursor: null } } } } }));
    await expect(f.client.call("paperclip-railway-list-environments", { projectId: target.projectId })).resolves.toMatchObject({ project: { environments: { edges: [{ node: { canAccess: false } }, { node: { canAccess: true } }] } } });
    expect(JSON.parse(String(f.request.mock.calls[0][1].body)).query).toBe(RAILWAY_QUERIES.environments);
  });

  it("requires exact provider identity and treats shell and remote agents as privileged", () => {
    expect(isRailwayEndpoint("https://mcp.railway.com/")).toBe(true);
    for (const url of ["https://mcp.railway.com/path", "https://mcp.railway.com?token=x", "https://mcp.railway.com.evil.test", "http://mcp.railway.com"]) expect(isRailwayEndpoint(url)).toBe(false);
    expect(isRailwayConnection({ transport: "mcp_remote", authKind: "oauth", credentialSource: "paperclip_vault", config: { url: "https://mcp.railway.com", sourceTemplateKey: "railway", connectionMethodKey: "mcp-oauth" } })).toBe(true);
    expect(railwayRisk("railwayAgent")).toBe("destructive");
    expect(isRailwayToolBlocked("accept_deploy")).toBe(true);
    expect(railwayRisk("paperclip-railway-run-command")).toBe("destructive");
    expect(railwayRisk("unfamiliar-tool")).toBe("write");
    expect(RAILWAY_TOOLS).toHaveLength(11);
    expect(RAILWAY_TOOLS.map((tool) => tool.name)).not.toContain("paperclip-railway-deploy-revision");
  });

  it("gives container commands time for target checks without exceeding the gateway limit", () => {
    expect(railwayCommandBudgetMs({})).toBe(40000);
    expect(railwayCommandBudgetMs({ timeoutSeconds: 1 })).toBe(11000);
    expect(railwayCommandBudgetMs({ timeoutSeconds: 60 })).toBe(60000);
    expect(railwayCommandBudgetMs({ timeoutSeconds: 999 })).toBe(60000);
  });

  it("treats the hosted log reader's normalized names as reads unless the provider marks a write", () => {
    expect(classifyRailwayToolRisk({ name: "get-logs" })).toBe("read");
    expect(classifyRailwayToolRisk({ name: "getLogs" })).toBe("read");
    expect(classifyRailwayToolRisk({ name: "get-logs", annotations: { readOnlyHint: false } })).toBe("write");
    expect(classifyRailwayToolRisk({ name: "getLogs", annotations: { writeHint: true } })).toBe("write");
  });

  it("checks full deployment membership before a single fixed mutation", async () => {
    const f = fixture();
    await expect(f.client.call("paperclip-railway-restart", target)).resolves.toEqual({ deploymentRestart: true, targetDeploymentId: target.deploymentId });
    expect(f.request.mock.calls.map(([, init]) => JSON.parse(String(init.body)).query)).toEqual([RAILWAY_QUERIES.target, RAILWAY_QUERIES.serviceTarget, RAILWAY_QUERIES.deployment, RAILWAY_QUERIES.restart]);
    for (const [url, init] of f.request.mock.calls) {
      expect(url).toBe(RAILWAY_API_URL);
      expect(init.redirect).toBe("error");
      expect(init.headers).toMatchObject({ Authorization: "Bearer railway-fixture-secret" });
    }
    expect(JSON.parse(String(f.request.mock.calls[3][1].body)).variables).toEqual({ deploymentId: target.deploymentId });
  });

  it.each(["project", "environment", "service", "deployment"])("denies a mismatched %s before mutation", async (field) => {
    const f = fixture((q) => {
      if (field === "deployment" && q === RAILWAY_QUERIES.deployment) return Response.json({ data: { deployment: { ...deploymentData.deployment, serviceId: instanceId } } });
      if (field !== "deployment" && q === (field === "service" ? RAILWAY_QUERIES.serviceTarget : RAILWAY_QUERIES.target)) return Response.json({ data: { ...targetData, [field]: { ...targetData[field as keyof typeof targetData], id: instanceId } } });
    });
    await expect(f.client.call("paperclip-railway-restart", target)).rejects.toMatchObject({ code: "railway_target_mismatch" });
    expect(f.request.mock.calls.every(([, init]) => !JSON.parse(String(init.body)).query.startsWith("mutation"))).toBe(true);
    if (field === "project" || field === "environment") expect(f.request).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["environment", "projectId", RAILWAY_QUERIES.target],
    ["service", "projectId", RAILWAY_QUERIES.serviceTarget],
    ["serviceInstance", "environmentId", RAILWAY_QUERIES.serviceTarget],
    ["serviceInstance", "serviceId", RAILWAY_QUERIES.serviceTarget],
  ] as const)("denies mismatched %s.%s across separate target queries", async (field, key, document) => {
    const f = fixture((q) => q === document ? Response.json({ data: { ...targetData, [field]: { ...targetData[field], [key]: instanceId } } }) : undefined);
    await expect(f.client.call("paperclip-railway-restart", target)).rejects.toMatchObject({ code: "railway_target_mismatch" });
    expect(f.request.mock.calls.every(([, init]) => !JSON.parse(String(init.body)).query.startsWith("mutation"))).toBe(true);
    expect(f.runCommand).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps service-query authorization failures closed (restricted: %s)", async (restricted) => {
    const f = fixture((q) => {
      if (q === RAILWAY_QUERIES.serviceTarget) return Response.json({ errors: [{ message: "Not Authorized" }], data: null });
      if (q === RAILWAY_QUERIES.environments) return Response.json({ data: { project: { environments: { edges: [{ node: { id: target.environmentId, canAccess: !restricted } }] } } } });
    });
    await expect(f.client.call("paperclip-railway-restart", target)).rejects.toMatchObject({ code: restricted ? "railway_environment_restricted" : "railway_api_authorization_required" });
    expect(f.request.mock.calls.every(([, init]) => !JSON.parse(String(init.body)).query.startsWith("mutation"))).toBe(true);
  });

  it("bounds and redacts logs without selecting variables", async () => {
    const f = fixture((q) => q === RAILWAY_QUERIES.runtimeLogs ? Response.json({ data: { deploymentLogs: Array.from({ length: 20 }, () => ({ message: `railway-fixture-secret ${"x".repeat(9000)}`, severity: "INFO" })) } }) : undefined);
    const result = await f.client.call("paperclip-railway-read-logs", { ...target, limit: 10 });
    expect(JSON.stringify(result)).not.toContain("railway-fixture-secret");
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(66000);
    expect(result).toMatchObject({ truncated: true });
    await expect(f.client.call("paperclip-railway-read-logs", { ...target, limit: 501 })).rejects.toMatchObject({ code: "railway_invalid_arguments" });
    expect(Object.values(RAILWAY_QUERIES).join(" ")).not.toMatch(/variableCollection|variables\s*\{/);
  });

  it("reports when a single long log line was cut", async () => {
    const f = fixture((q) => q === RAILWAY_QUERIES.runtimeLogs ? Response.json({ data: { deploymentLogs: [{ message: "x".repeat(20000) }] } }) : undefined);
    await expect(f.client.call("paperclip-railway-read-logs", target)).resolves.toMatchObject({ truncated: true, limitReached: false });
  });

  it.each([401, 403, 429, 500])("sanitizes HTTP %s without retries", async (status) => {
    const f = fixture(() => new Response("provider secret", { status }));
    await expect(f.client.probe(target.projectId)).rejects.toThrow(/Railway/);
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it("does not expose GraphQL error details or retry an ambiguous mutation", async () => {
    const f = fixture((q) => q === RAILWAY_QUERIES.restart ? Response.json({ errors: [{ message: "sensitive provider payload" }] }) : undefined);
    await expect(f.client.call("paperclip-railway-restart", target)).rejects.toMatchObject({ code: "railway_api_error" });
    expect(f.request).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["restart", { deploymentRestart: false }],
    ["rollback", { deploymentRollback: false }],
    ["redeploy", { deploymentRedeploy: null }],
    ["redeploy", { deploymentRedeploy: { id: "not-a-deployment-id" } }],
  ])("does not report an unconfirmed %s as successful", async (operation, data) => {
    const f = fixture((q) => q.startsWith("mutation") ? Response.json({ data }) : undefined);
    await expect(f.client.call(`paperclip-railway-${operation}`, target)).rejects.toMatchObject({ code: "railway_operation_unconfirmed" });
    expect(f.request).toHaveBeenCalledTimes(4);
  });

  it("rejects oversized responses, cancelled calls and GraphQL passthrough", async () => {
    const f = fixture(() => new Response("x".repeat(1024 * 1024 + 1)));
    await expect(f.client.probe(target.projectId)).rejects.toMatchObject({ code: "railway_output_limit" });
    await expect(f.client.call("paperclip-railway-list-projects", { query: "mutation Evil" })).rejects.toMatchObject({ code: "railway_invalid_arguments" });
    f.controller.abort();
    await expect(f.client.probe(target.projectId)).rejects.toMatchObject({ name: "AbortError" });
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it.each(["paperclip-railway-deploy-revision", "paperclip_railway_deploy_revision", "paperclipRailwayDeployRevision"])("blocks %s before any repository preflight or deployment mutation", async (name) => {
    // Even a matching repository in the preflight can change before mutation.
    // Without an atomic provider binding, no upstream request is safe to send.
    const f = fixture();
    const { deploymentId: _, ...ids } = target;
    await expect(f.client.call(name, { ...ids, repository: "example/app", commitSha: "a".repeat(40) })).rejects.toMatchObject({ code: "railway_action_blocked", status: 403 });
    expect(f.request).not.toHaveBeenCalled();
    expect(isRailwayToolBlocked(name)).toBe(true);
    expect(railwayRisk(name)).toBe("destructive");
  });

  it("allows only an instance in the exact running deployment to reach SSH", async () => {
    const f = fixture();
    await expect(f.client.call("paperclip-railway-run-command", { ...target, deploymentInstanceId: target.serviceId, command: "true" })).rejects.toMatchObject({ code: "railway_target_mismatch" });
    expect(f.runCommand).not.toHaveBeenCalled();
    await f.client.call("paperclip-railway-run-command", { ...target, deploymentInstanceId: instanceId, command: "true" });
    expect(f.runCommand).toHaveBeenCalledWith({ deploymentInstanceId: instanceId, command: "true", timeoutSeconds: 30, signal: f.controller.signal });
  });
});
