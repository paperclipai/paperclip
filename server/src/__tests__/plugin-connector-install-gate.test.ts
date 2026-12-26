import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  toolAccessAuditEvents, toolCatalogEntries,
  agents, companies, companyMemberships, connectionGrants, createDb, heartbeatRuns, issues, plugins, principalPermissionGrants, toolConnectionInstalls, toolConnections, toolGatewaySessions, toolPolicies, toolActionRequests, issueThreadInteractions,
} from "@paperclipai/db";
import { pluginAppSlug, pluginManifestV1Schema, type PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { errorHandler } from "../middleware/index.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { buildPaperclipRuntimeMcpServers } from "../services/heartbeat.js";
import { createAssignedMcpTools } from "../services/native-runtime/assigned-mcp-tools.js";
import { resolveNativeRuntimeMcpSnapshot } from "../services/native-runtime/runtime-context.js";
import { setPluginConnectorWorkers } from "../services/plugin-connector-runtime.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { NEW_STANDARD_AGENT_DEFAULT_GRANT_KEYS, newStandardAgentGrantScope } from "../lib/agent-permissions.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const PLUGIN_KEY = "example.install-gate";
const SHARED = pluginAppSlug(PLUGIN_KEY, "shared");
const PER_AGENT = pluginAppSlug(PLUGIN_KEY, "dedicated");
const OTHER = pluginAppSlug(PLUGIN_KEY, "other");
const tools = (prefix: string) => ({
  kind: "static" as const,
  list: [{ name: `${prefix}_lookup`, description: "Look up a record.", risk: "read" as const, parametersSchema: { type: "object" } }],
});
const app = (slug: string, method: Record<string, unknown>) => ({
  schemaVersion: 1, slug, name: `Gate ${slug}`, description: `${slug} records`, categories: ["developer"],
  branding: { logoUrl: "/brands/apps/api-key-generic.svg" }, urlPatterns: [],
  methods: [{ key: "none", transport: "plugin", auth: "none", ownershipModes: ["customer"], whenToUse: "Use it.",
    guidanceMd: "Connect it.", riskTier: "S1", ...method }],
});
const manifest = pluginManifestV1Schema.parse({
  id: PLUGIN_KEY, apiVersion: 1, version: "1.0.0", displayName: "Install gate", description: "Install gate connectors",
  author: "Tests", categories: ["connector"], capabilities: ["connectors.provide"], entrypoints: { worker: "worker.js" },
  apps: [
    app("shared", { tools: tools("shared") }),
    app("dedicated", { grantKinds: ["agent"], tools: tools("dedicated") }),
    app("other", { tools: tools("other") }),
  ],
}) as PaperclipPluginManifestV1;

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("plugin connector tools need an install", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let keyDir: string;
  const workerCalls: Array<{ method: string; params: any }> = [];

  beforeAll(async () => {
    keyDir = await mkdtemp(join(tmpdir(), "plugin-install-gate-secrets-"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY_FILE", join(keyDir, "key"));
    vi.stubEnv("PAPERCLIP_API_URL", "http://127.0.0.1:3100");
    temp = await startEmbeddedPostgresTestDatabase("paperclip-plugin-install-gate-");
    db = createDb(temp.connectionString);
    await db.insert(plugins).values({ pluginKey: PLUGIN_KEY, packageName: `@test/${PLUGIN_KEY}`, version: "1.0.0", manifestJson: manifest, status: "ready" });
    setPluginConnectorWorkers({
      isRunning: () => true,
      getWorker: () => ({ status: "running" }),
      call: vi.fn(async (_id: string, method: string, params: any) => {
        workerCalls.push({ method, params: structuredClone(params) });
        if (method === "executeTool") return { content: `ran ${params.toolName}` };
        throw new Error(`unexpected ${method}`);
      }),
    } as unknown as PluginWorkerManager);
  }, 60_000);
  afterAll(async () => {
    setPluginConnectorWorkers(null);
    await temp?.cleanup();
    vi.unstubAllEnvs();
    if (keyDir) await rm(keyDir, { recursive: true, force: true });
  });

  async function setup() {
    const [company] = await db.insert(companies).values({ name: "Install gate", issuePrefix: `IG${randomUUID().slice(0, 6).toUpperCase()}` }).returning();
    await db.insert(companyMemberships).values({ companyId: company!.id, principalType: "user", principalId: "board-user", status: "active", membershipRole: "admin" });
    const [agentA, agentB] = await db.insert(agents).values([
      { companyId: company!.id, name: "Installed", role: "engineer", adapterType: "process" },
      { companyId: company!.id, name: "Not installed", role: "engineer", adapterType: "process" },
    ]).returning();
    for (const agent of [agentA!, agentB!]) {
      await db.insert(principalPermissionGrants).values(NEW_STANDARD_AGENT_DEFAULT_GRANT_KEYS.map((permissionKey) => ({
        companyId: company!.id, principalType: "agent", principalId: agent.id, permissionKey,
        scope: newStandardAgentGrantScope(permissionKey, agent.id),
      })));
    }
    const routes = express();
    routes.use(express.json());
    routes.use((req, _res, next) => {
      req.actor = { type: "board", userId: "board-user", userName: "Board User", userEmail: null, isInstanceAdmin: true, source: "local_implicit" };
      next();
    });
    routes.use("/api", toolAccessRoutes(db, {}));
    routes.use(errorHandler);
    const gateway = createToolGatewayService(db, { toolActionSigningSecret: "plugin-install-gate-signing" });
    const runs = new Map<string, string>();
    const sessions = new Map<string, string>();
    for (const agent of [agentA!, agentB!]) {
      const [issue] = await db.insert(issues).values({ companyId: company!.id, title: "Work", assigneeAgentId: agent.id }).returning();
      const [run] = await db.insert(heartbeatRuns).values({ companyId: company!.id, agentId: agent.id, issueId: issue!.id, scopeKind: "issue",
        invocationSource: "on_demand", status: "running", responsibleUserId: "board-user", contextSnapshot: { issueId: issue!.id } }).returning();
      runs.set(agent.id, run!.id);
      sessions.set(agent.id, (await gateway.createSession({ companyId: company!.id, agentId: agent.id, runId: run!.id, issueId: issue!.id })).token);
    }
    const connect = async (body: Record<string, unknown>, agentIds: string[]) => {
      const connected = await request(routes).post(`/api/companies/${company!.id}/tools/apps/connect`).send(body);
      expect(connected.status, JSON.stringify(connected.body)).toBe(201);
      const finished = await request(routes).post(`/api/companies/${company!.id}/tools/apps/${connected.body.connectionId}/finish`)
        .send({ enabledCatalogEntryIds: connected.body.catalog.map((entry: { id: string }) => entry.id), askFirstCatalogEntryIds: [], access: { agentIds } });
      expect(finished.status, JSON.stringify(finished.body)).toBe(200);
      return connected.body.connectionId as string;
    };
    const gatewayTools = async (agentId: string) =>
      (await gateway.listToolsForSession(sessions.get(agentId)!)).filter((tool) => tool.providerType === "paperclip_plugin_connection");
    const runner = async (agentId: string) => {
      const agent = agentId === agentA!.id ? agentA! : agentB!;
      const runId = runs.get(agentId)!;
      const snapshot = await resolveNativeRuntimeMcpSnapshot({ db, agent, runId });
      const [server] = await buildPaperclipRuntimeMcpServers({ db, agent, runId, expectedAssignmentDigest: snapshot.digest });
      if (!server) return null;
      const gatewayPublicId = server.url.split("/").at(-1)!;
      const listed = await gateway.listToolsForNamedGateway({ gatewayPublicId, bearerToken: server.token });
      const assigned = await createAssignedMcpTools({ gateway, companyId: company!.id, gatewayPublicId, bearerToken: server.token });
      return { listed, assigned, gatewayPublicId, bearerToken: server.token };
    };
    return { company: company!, agentA: agentA!, agentB: agentB!, routes, gateway, runs, sessions, connect, gatewayTools, runner };
  }

  const executeCalls = () => workerCalls.filter((call) => call.method === "executeTool").length;

  async function liveFixture() {
    const f = await setup();
    const runId = f.runs.get(f.agentA.id)!;
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const binding = {
      companyId: f.company.id, agentId: f.agentA.id, runId, issueId: run!.issueId!,
      sessionToken: f.sessions.get(f.agentA.id)!,
    };
    const resolve = (catalogEntryIds: string[]) => f.gateway.resolveRunTools({ ...binding, catalogEntryIds });
    return { ...f, binding, resolve };
  }

  it("uses current installs for the same verified run without broadening named gateways", async () => {
    const f = await liveFixture();
    expect(await f.runner(f.agentA.id)).toBeNull();
    expect(await f.resolve([randomUUID()])).toEqual([]);
    const first = await f.connect({ galleryKey: SHARED, connectionMethodKey: "none" }, [f.agentA.id]);
    const pinned = await f.runner(f.agentA.id);
    const second = await f.connect({ galleryKey: OTHER, connectionMethodKey: "none" }, [f.agentA.id]);
    const tools = await f.gatewayTools(f.agentA.id);
    const ids = tools.map(t => t.catalogEntryId!);
    expect((await f.resolve(ids)).map(t => t.connectionId).sort()).toEqual([first, second].sort());
    const other = (await f.resolve(ids)).find(t => t.connectionId === second)!;
    const call = () => f.gateway.executeTool({
      sessionToken: f.binding.sessionToken, tool: other.name, parameters: {}, idempotencyKey: randomUUID(),
      runTarget: { ...f.binding, ref: other.ref },
    });
    expect((await f.gateway.listToolsForNamedGateway(pinned!)).map(t => t.connectionId)).not.toContain(second);
    const before = executeCalls();
    await call();
    expect(executeCalls()).toBe(before + 1);
    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, second));
    expect((await f.resolve(ids)).map(t => t.connectionId)).toEqual([first]);
    await expect(call()).rejects.toMatchObject({ reasonCode: "run_tool_unavailable" });
    const audit = await db.select().from(toolAccessAuditEvents).where(eq(toolAccessAuditEvents.companyId, f.binding.companyId));
    expect(audit.find(row => row.reasonCode === "run_tool_unavailable")?.details).toMatchObject({
      referencedCatalogEntryId: other.catalogEntryId, denialCause: "candidate_unavailable",
    });
    expect(executeCalls()).toBe(before + 1);
  });

  it("rejects wrong owners, task changes, invalid sessions and named credentials even on empty reads", async () => {
    const f = await liveFixture();
    await f.connect({ galleryKey: SHARED, connectionMethodKey: "none" }, [f.agentA.id]);
    const pinned = (await f.runner(f.agentA.id))!;
    for (const mismatch of [
      { companyId: randomUUID() }, { agentId: f.agentB.id }, { runId: f.runs.get(f.agentB.id)! },
      { issueId: randomUUID() }, { sessionToken: f.sessions.get(f.agentB.id)! },
      { sessionToken: pinned.bearerToken }, { sessionToken: randomUUID() },
    ]) {
      await expect(f.gateway.resolveRunTools({ ...f.binding, ...mismatch, catalogEntryIds: [] })).rejects.toThrow();
    }
    const [other] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runs.get(f.agentB.id)!));
    await db.update(toolGatewaySessions).set({ issueId: other!.issueId }).where(eq(toolGatewaySessions.runId, f.binding.runId));
    await expect(f.gateway.resolveRunTools({ ...f.binding, issueId: other!.issueId, catalogEntryIds: [] }))
      .rejects.toMatchObject({ reasonCode: "run_tool_scope_mismatch" });
    await db.update(toolGatewaySessions).set({ revokedAt: new Date() }).where(eq(toolGatewaySessions.runId, f.binding.runId));
    await expect(f.resolve([])).rejects.toMatchObject({ reasonCode: "session_revoked" });
  });

  it("uses the current task mode and the acting user's own credential before discovery or dispatch", async () => {
    const f = await liveFixture();
    const connectionId = await f.connect({ galleryKey: SHARED, connectionMethodKey: "none" }, [f.agentA.id]);
    const [tool] = await f.gatewayTools(f.agentA.id);
    const ids = [tool!.catalogEntryId!];
    const [direct] = await f.resolve(ids);
    const search = () => f.gateway.searchRunTools({ ...f.binding, query: "" });
    const call = () => f.gateway.executeTool({
      sessionToken: f.binding.sessionToken, tool: tool!.name, parameters: {}, idempotencyKey: randomUUID(),
      runTarget: { ...f.binding, ref: direct!.ref },
    });
    const before = executeCalls();
    await db.update(issues).set({ workMode: "skill_test" }).where(eq(issues.id, f.binding.issueId));
    expect(await f.resolve(ids)).toEqual([]);
    expect((await search()).tools).toEqual([]);
    await expect(call()).rejects.toThrow();
    await db.update(issues).set({ workMode: "standard" }).where(eq(issues.id, f.binding.issueId));
    await db.update(toolConnections).set({ credentialPolicy: "per_user" }).where(eq(toolConnections.id, connectionId));
    await db.insert(connectionGrants).values({ companyId: f.company.id, connectionId, kind: "user", subjectUserId: "board-user", status: "active" });
    expect(await f.resolve(ids)).toHaveLength(1);
    expect((await search()).tools.map(t => t.name)).toEqual([tool!.name]);
    await db.update(heartbeatRuns).set({ responsibleUserId: "another-user" }).where(eq(heartbeatRuns.id, f.binding.runId));
    expect(await f.resolve(ids)).toEqual([]);
    expect((await search()).tools).toEqual([]);
    await expect(call()).rejects.toThrow();
    expect(executeCalls()).toBe(before);
  });

  it("checks argument conditions against the invocation after discovery changes", async () => {
    const f = await liveFixture();
    const connectionId = await f.connect({ galleryKey: SHARED, connectionMethodKey: "none" }, [f.agentA.id]);
    const [initial] = await f.gatewayTools(f.agentA.id);
    const id = initial!.catalogEntryId!;
    const [tool] = await f.resolve([id]);
    const [policy] = await db.insert(toolPolicies).values({
      companyId: f.company.id, name: "Require query", priority: 1, policyType: "block",
      selectors: { connectionId }, conditions: { arguments: { fieldAbsent: ["query"] } },
    }).returning();
    // Listing-mode decisions cannot evaluate call arguments, so an
    // argument-conditioned block keeps the tool resolvable; the policy is
    // enforced again with real arguments on the call path below.
    expect((await f.resolve([id])).map((t) => t.catalogEntryId)).toEqual([id]);
    const call = (parameters: Record<string, unknown>) => f.gateway.executeTool({
      sessionToken: f.binding.sessionToken, tool: tool!.name, parameters, idempotencyKey: randomUUID(),
      runTarget: { ...f.binding, ref: tool!.ref },
    });
    const before = executeCalls();
    await expect(call({})).rejects.toThrow();
    await call({ query: "allowed" });
    await db.update(toolCatalogEntries).set({ schemaHash: "changed" }).where(eq(toolCatalogEntries.id, id));
    await expect(call({})).rejects.toMatchObject({ status: 403, reasonCode: "run_tool_unavailable", details: {} });
    const audit = await db.select().from(toolAccessAuditEvents).where(eq(toolAccessAuditEvents.companyId, f.company.id));
    expect(audit.find(row => row.reasonCode === "run_tool_unavailable")?.details).toMatchObject({
      referencedCatalogEntryId: id, denialCause: "policy_denied_after_change",
    });
    expect(executeCalls()).toBe(before + 1);
    await db.update(toolPolicies).set({ conditions: {} }).where(eq(toolPolicies.id, policy!.id));
    expect(await f.resolve([id])).toEqual([]);
  });

  it.each(["approval", "keyed replay", "last rate slot replay"])("rechecks the governed payload before %s", async path => {
    const f = await liveFixture();
    const connectionId = await f.connect({ galleryKey: SHARED, connectionMethodKey: "none" }, [f.agentA.id]);
    const [initial] = await f.gatewayTools(f.agentA.id);
    const id = initial!.catalogEntryId!;
    const [tool] = await f.resolve([id]);
    const parameters = path === "approval" ? {} : { query: "q".repeat(600) };
    const call = {
      sessionToken: f.binding.sessionToken, tool: tool!.name, parameters, idempotencyKey: randomUUID(),
      runTarget: { ...f.binding, ref: tool!.ref },
    };
    const companyId = f.company.id;
    let approvedActionRequestId: string | undefined;
    if (path !== "keyed replay") {
      await db.insert(toolPolicies).values({
        companyId, name: "One lookup", policyType: "rate_limit", priority: 1, selectors: { connectionId },
        config: { limit: 1, windowSeconds: 3600, keyBy: ["agent", "tool"] },
      });
    }
    if (path === "approval") {
      await db.insert(toolPolicies).values({ companyId, name: "Review lookup", priority: 2, policyType: "require_approval", selectors: { connectionId } });
      await expect(f.gateway.executeTool(call)).rejects.toMatchObject({ reasonCode: "approval_required" });
      const [request] = await db.select().from(toolActionRequests).where(eq(toolActionRequests.companyId, companyId));
      approvedActionRequestId = request!.id;
      await db.update(issueThreadInteractions).set({ status: "accepted", resolvedByUserId: "board-user", resolvedAt: new Date() })
        .where(eq(issueThreadInteractions.id, request!.interactionId!));
    } else {
      const before = executeCalls();
      const first = await f.gateway.executeTool(call);
      await expect(f.gateway.executeTool(call)).resolves.toMatchObject({ status: "replayed", invocationId: first.invocationId });
      expect(executeCalls()).toBe(before + 1);
      if (path === "last rate slot replay") {
        await expect(f.gateway.executeTool({ ...call, idempotencyKey: randomUUID() }))
          .rejects.toMatchObject({ reasonCode: "rate_limited" });
      } else {
        await expect(f.gateway.executeTool({ ...call, parameters: { query: parameters.query + "!" } }))
          .rejects.toMatchObject({ reasonCode: "run_tool_idempotency_conflict" });
        await db.update(toolCatalogEntries).set({ versionHash: "changed" }).where(eq(toolCatalogEntries.id, id));
        const [fresh] = await f.resolve([id]);
        call.runTarget.ref = fresh!.ref;
        await expect(f.gateway.executeTool(call)).rejects.toMatchObject({ reasonCode: "run_tool_idempotency_conflict" });
      }
    }
    const [block] = await db.insert(toolPolicies).values({
      companyId, name: "Block the reviewed arguments", priority: 0, policyType: "block", selectors: { connectionId },
      conditions: path === "approval" ? { arguments: { fieldAbsent: ["query"] } } : {},
    }).returning();
    const before = executeCalls();
    await expect(f.gateway.executeTool({
      ...call, approvedActionRequestId, parameters: approvedActionRequestId ? { query: "not reviewed" } : parameters,
    })).rejects.toMatchObject({ reasonCode: "deny_policy_block" });
    expect(executeCalls()).toBe(before);
    if (approvedActionRequestId) {
      await db.delete(toolPolicies).where(eq(toolPolicies.id, block!.id));
      await f.gateway.executeTool({ ...call, approvedActionRequestId });
      await expect(f.gateway.executeTool(call)).resolves.toMatchObject({ status: "replayed" });
      expect(executeCalls()).toBe(before + 1);
    }
  });

  it("checks one reference across direct calls, deferred calls and chunked schema reads", async () => {
    const f = await liveFixture();
    await f.connect({ galleryKey: SHARED, connectionMethodKey: "none" }, [f.agentA.id]);
    const [initial] = await f.gatewayTools(f.agentA.id);
    const id = initial!.catalogEntryId!;
    const [tool] = await f.resolve([id]);
    expect(tool).not.toHaveProperty("schemaHash");
    expect(tool).not.toHaveProperty("versionHash");
    const { name, ref } = tool!;
    const call = (reference: string, direct?: string) => f.gateway.executeTool({
      sessionToken: f.binding.sessionToken, tool: direct, parameters: {}, idempotencyKey: randomUUID(),
      runTarget: { ...f.binding, ref: reference },
    });
    const chunk = (schemaOffset: number) => f.gateway.readRunToolSchema({ ...f.binding, ref, schemaOffset, maxCharacters: 3 });
    const first = await chunk(0);
    expect(first.nextSchemaOffset).toBe(3);
    const before = executeCalls();
    await call(ref);
    await call(ref, name);
    await expect(call(name, name)).rejects.toMatchObject({ reasonCode: "run_tool_reference_invalid" });
    await expect(call(ref + "!", name)).rejects.toMatchObject({ reasonCode: "run_tool_reference_invalid" });
    await expect(call(ref, "other")).rejects.toMatchObject({
      status: 403, reasonCode: "run_tool_unavailable", details: {},
      message: expect.stringContaining("paperclip_search_assigned_tools"),
    });
    await db.update(toolCatalogEntries).set({ schemaHash: "changed" }).where(eq(toolCatalogEntries.id, id));
    await expect(chunk(3)).rejects.toMatchObject({ reasonCode: "tool_definition_changed" });
    await expect(call(ref, name)).rejects.toMatchObject({ reasonCode: "tool_definition_changed" });
    const [updated] = await f.resolve([id]);
    await db.update(toolCatalogEntries).set({ versionHash: "changed" }).where(eq(toolCatalogEntries.id, id));
    await expect(call(updated!.ref)).rejects.toMatchObject({ reasonCode: "tool_definition_changed" });
    expect(executeCalls()).toBe(before + 2);
    const audit = await db.select().from(toolAccessAuditEvents).where(eq(toolAccessAuditEvents.companyId, f.binding.companyId));
    expect(audit.filter(row => row.action === "call_denied" && row.details.runId === f.binding.runId)).toHaveLength(5);
    expect(audit.find(row => row.reasonCode === "run_tool_unavailable")?.details).toMatchObject({
      referencedCatalogEntryId: id, denialCause: "name_mismatch",
    });
    expect(JSON.stringify(audit)).not.toContain(ref);
  });

  it("sends a versioned ask-first operation through approval and never dispatches it prematurely", async () => {
    const f = await liveFixture();
    const connectionId = await f.connect({ galleryKey: SHARED, connectionMethodKey: "none" }, [f.agentA.id]);
    const [initial] = await f.gatewayTools(f.agentA.id);
    await db.insert(toolPolicies).values({
      companyId: f.company.id, name: "Ask first", priority: 1, policyType: "require_approval", selectors: { connectionId },
    });
    const [tool] = await f.resolve([initial!.catalogEntryId!]);
    expect(tool!.description).toContain("Requires human approval");
    const [entry] = await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.id, initial!.catalogEntryId!));
    const before = executeCalls();
    const original = {
      sessionToken: f.binding.sessionToken, parameters: {}, idempotencyKey: randomUUID(),
      runTarget: { ...f.binding, ref: tool!.ref },
    };
    await expect(f.gateway.executeTool(original)).rejects.toMatchObject({ reasonCode: "approval_required" });
    const [request] = await db.select().from(toolActionRequests).where(eq(toolActionRequests.companyId, f.binding.companyId));
    await db.update(toolCatalogEntries).set({ versionHash: "changed" }).where(eq(toolCatalogEntries.id, initial!.catalogEntryId!));
    const [fresh] = await f.resolve([initial!.catalogEntryId!]);
    const retry = { sessionToken: f.binding.sessionToken, runTarget: { ...f.binding, ref: fresh!.ref }, parameters: {} };
    await expect(f.gateway.executeTool(retry)).rejects.toMatchObject({ reasonCode: "tool_definition_changed" });
    await expect(f.gateway.executeTool({ ...retry, approvedActionRequestId: request!.id }))
      .rejects.toMatchObject({ reasonCode: "action_tool_mismatch" });
    expect(executeCalls()).toBe(before);
    await db.update(toolCatalogEntries).set({ versionHash: entry!.versionHash }).where(eq(toolCatalogEntries.id, initial!.catalogEntryId!));
    await f.gateway.approveActionRequest({
      companyId: f.company.id, actionRequestId: request!.id, actor: { userId: "board-user" },
    });
    await db.update(toolCatalogEntries).set({ versionHash: "changed" }).where(eq(toolCatalogEntries.id, initial!.catalogEntryId!));
    await expect(f.gateway.executeTool({ ...retry, idempotencyKey: original.idempotencyKey }))
      .rejects.toMatchObject({ reasonCode: "tool_definition_changed" });
    await expect(f.gateway.executeTool({ ...retry, idempotencyKey: randomUUID() }))
      .rejects.toMatchObject({ reasonCode: "approval_required" });
    const requests = await db.select().from(toolActionRequests).where(eq(toolActionRequests.companyId, f.binding.companyId));
    expect(requests.map(row => row.status).sort()).toEqual(["executed", "pending"]);
    expect(executeCalls()).toBe(before + 1);
  });

  it.each([
    { label: "organization grant", body: { galleryKey: SHARED, connectionMethodKey: "none" }, perAgent: false },
    { label: "per-agent grant", body: { galleryKey: PER_AGENT, connectionMethodKey: "none", grantKind: "agent" }, perAgent: true },
  ])("gives the tools of a $label connection only to the installed agent", async ({ body, perAgent }) => {
    const f = await setup();
    const connectionId = await f.connect({ ...body, ...(perAgent ? { subjectAgentId: f.agentA.id } : {}) }, [f.agentA.id]);
    await f.connect({ galleryKey: OTHER, connectionMethodKey: "none" }, [f.agentB.id]);
    const installs = await db.select().from(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, connectionId));
    expect(installs.map((install) => install.targetId)).toEqual([f.agentA.id]);

    const toolA = (await f.gatewayTools(f.agentA.id)).find((tool) => tool.connectionId === connectionId)!;
    expect(toolA).toBeDefined();
    const runnerA = await f.runner(f.agentA.id);
    expect(runnerA!.listed.some((tool) => tool.connectionId === connectionId)).toBe(true);
    const before = executeCalls();
    await f.gateway.executeTool({ gatewayPublicId: runnerA!.gatewayPublicId, sessionToken: runnerA!.bearerToken, tool: toolA.name,
      parameters: {}, idempotencyKey: randomUUID() });
    expect(executeCalls()).toBe(before + 1);

    expect((await f.gatewayTools(f.agentB.id)).filter((tool) => tool.connectionId === connectionId)).toEqual([]);
    const runnerB = await f.runner(f.agentB.id);
    expect(runnerB!.listed.filter((tool) => tool.connectionId === connectionId)).toEqual([]);
    expect(runnerB!.listed.some((tool) => tool.upstreamToolName === "other_lookup")).toBe(true);
    const callsBefore = executeCalls();
    await expect(f.gateway.executeTool({ sessionToken: f.sessions.get(f.agentB.id)!, tool: toolA.name, parameters: {}, idempotencyKey: randomUUID() }))
      .rejects.toMatchObject({ reasonCode: "deny_connection_not_installed" });
    await expect(f.gateway.executeTool({ gatewayPublicId: runnerB!.gatewayPublicId, sessionToken: runnerB!.bearerToken, tool: toolA.name,
      parameters: {}, idempotencyKey: randomUUID() })).rejects.toMatchObject({ status: expect.any(Number) });
    await expect(runnerB!.assigned.execute({ tool: "paperclip_call_assigned_tool", arguments: { name: toolA.name, arguments: {} } }))
      .rejects.toThrow();
    expect(executeCalls()).toBe(callsBefore);
  });

  it("gives the tools of a company-installed connection to every agent", async () => {
    const f = await setup();
    const connectionId = await f.connect({ galleryKey: SHARED, connectionMethodKey: "none" }, []);
    await request(f.routes).put(`/api/tool-connections/${connectionId}/installs`)
      .send({ installs: [{ targetType: "company", targetId: f.company.id }] }).expect(200);
    for (const agentId of [f.agentA.id, f.agentB.id]) {
      const tool = (await f.gatewayTools(agentId)).find((candidate) => candidate.connectionId === connectionId)!;
      expect(tool).toBeDefined();
      const before = executeCalls();
      await f.gateway.executeTool({ sessionToken: f.sessions.get(agentId)!, tool: tool.name, parameters: {}, idempotencyKey: randomUUID() });
      expect(executeCalls()).toBe(before + 1);
    }
  });
});
