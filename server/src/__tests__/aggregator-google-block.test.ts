import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  connectionGrants,
  createDb,
  heartbeatRuns,
  toolAccessAuditEvents,
  toolApplications,
  toolCatalogEntries,
  toolConnectionAppSnapshots,
  toolConnections,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { toolAccessService } from "../services/tool-access.js";
import { createToolGatewayService } from "../services/tool-gateway.js";

const actor = { actorType: "user" as const, actorId: "g1-test-user", actorSource: "local_implicit" as const };
const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } });

describe("aggregator Google block (G-1)", () => {
  let fixture: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let keyDir: string;
  beforeAll(async () => {
    keyDir = await mkdtemp(join(tmpdir(), "g1-aggregator-secrets-"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY_FILE", join(keyDir, "key"));
    fixture = await startEmbeddedPostgresTestDatabase("g1-aggregator-block-");
    db = createDb(fixture.connectionString);
  });
  afterAll(async () => {
    await fixture?.cleanup();
    vi.unstubAllEnvs();
    if (keyDir) await rm(keyDir, { recursive: true, force: true });
  });

  async function company() {
    const [row] = await db.insert(companies).values({ name: `G1 ${randomUUID()}`, issuePrefix: `G${randomUUID().slice(0, 5)}` }).returning();
    await db.insert(companyMemberships).values({ companyId: row.id, principalType: "user", principalId: actor.actorId, status: "active", membershipRole: "admin" });
    const [agent] = await db.insert(agents).values({ companyId: row.id, name: "G1 tester", role: "engineer", adapterType: "process", adapterConfig: {}, runtimeConfig: {} }).returning();
    return { ...row, agentId: agent.id };
  }

  /** Mocks an MCP gateway whose tools/list carries Google toolkit tools next to others. */
  function gatewayFixture(toolNames: string[]) {
    const calls: { name: string }[] = [];
    const send = async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.method === "initialize") return Response.json({ id: body.id, result: { protocolVersion: "2025-06-18" } }, { headers: { "Mcp-Session-Id": "g1-session" } });
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/list") return Response.json({ id: body.id, result: { tools: toolNames.map(tool) } });
      calls.push({ name: String(body.params?.name) });
      return Response.json({ id: body.id, result: { structuredContent: { ok: true, tool: body.params?.name }, content: [] } });
    };
    return { send, calls };
  }

  /** Inserts a catalog entry as if it had been discovered before the block shipped. */
  async function insertLegacyTool(input: { companyId: string; connectionId: string; applicationId: string; toolName: string }) {
    const [entry] = await db.insert(toolCatalogEntries).values({
      companyId: input.companyId,
      connectionId: input.connectionId,
      applicationId: input.applicationId,
      name: input.toolName,
      toolName: input.toolName,
      versionHash: "legacy-v1",
      status: "active",
      entryKind: "tool",
      riskLevel: "read",
    }).returning();
    return entry;
  }

  it.each([
    {
      galleryKey: "composio",
      link: "https://mcp.composio.dev/session/g1-fixture?token=fixture-secret",
      tools: ["COMPOSIO_SEARCH_TOOLS", "GITHUB_GET_REPOSITORY", "GMAIL_SEND_EMAIL", "GOOGLETASKS_TASKLIST_GET"],
      kept: ["COMPOSIO_SEARCH_TOOLS", "GITHUB_GET_REPOSITORY"],
      legacy: "GMAIL_SEND_EMAIL",
    },
    {
      galleryKey: "arcade",
      link: "https://api.arcade.dev/mcp/g1-fixture",
      tools: ["Github.GetRepository", "Gmail.SendEmail", "GoogleCalendar.CreateEvent"],
      kept: ["Github.GetRepository"],
      legacy: "Gmail.SendEmail",
    },
  ])("$galleryKey: Google tools never join the catalog, the session listing, or the call path", async (scenario) => {
    const org = await company();
    const remote = gatewayFixture(scenario.tools);
    const service = toolAccessService(db, {
      deploymentMode: "local_trusted", deploymentExposure: "private",
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }],
      remoteHttpRequest: remote.send,
    });

    // Discovery (F): the connect-time tools/list is filtered before persistence.
    const connected = await service.connectGalleryApp(org.id, { galleryKey: scenario.galleryKey, connectionMethodKey: "mcp", link: scenario.link, authMode: "none" }, actor);
    expect(connected.catalog.map(entry => entry.toolName)).toEqual(scenario.kept);

    // A stale Google entry from before the block stays resolvable by name only.
    const legacy = await insertLegacyTool({
      companyId: org.id, connectionId: connected.connectionId,
      applicationId: connected.application.id, toolName: scenario.legacy,
    });
    expect(legacy.id).toBeTruthy();
    const finished = await service.finishGalleryAppConnection(org.id, connected.connectionId, {
      enabledCatalogEntryIds: [...connected.catalog.map(entry => entry.id), legacy.id],
      askFirstCatalogEntryIds: [],
      access: "all_agents",
    }, actor);
    expect(finished.profile.id).toBeTruthy();

    const gateway = createToolGatewayService(db, {
      deploymentMode: "local_trusted", deploymentExposure: "private", remoteHttpRequest: remote.send,
    });
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: org.id, agentId: org.agentId, invocationSource: "assignment", status: "running", contextSnapshot: {},
    }).returning();
    const session = await gateway.createSession({ companyId: org.id, agentId: org.agentId, runId: run.id });

    // Listing (D): the session tool list drops the Google toolkit tools.
    const listed = (await gateway.listToolsForSession(session.token)).filter(entry => entry.connectionId === connected.connectionId);
    expect(listed.map(entry => entry.upstreamToolName).sort()).toEqual([...scenario.kept].sort());

    // The call block (E) only refuses Google toolkit names: a non-Google tool
    // on the same connection still executes upstream.
    const allowed = await gateway.executeTestCall({ companyId: org.id, connectionId: connected.connectionId, agentId: org.agentId, userId: actor.actorId, toolName: scenario.kept[scenario.kept.length - 1]!, parameters: {} });
    expect(allowed).toMatchObject({ decision: "allowed" });
    expect(remote.calls).toEqual([{ name: scenario.kept[scenario.kept.length - 1]! }]);

    // The call block (E) refuses the stale Google entry before dispatch:
    // structured 403 error, no upstream tools/call, and an audit record.
    await expect(gateway.executeTestCall({ companyId: org.id, connectionId: connected.connectionId, agentId: org.agentId, userId: actor.actorId, toolName: scenario.legacy, parameters: {} }))
      .rejects.toMatchObject({
        reasonCode: "google_aggregator_toolkit_blocked",
        details: { connectionId: connected.connectionId, aggregator: scenario.galleryKey, upstreamToolName: scenario.legacy },
      });
    // No upstream tools/call for the blocked Google tool.
    expect(remote.calls).toEqual([{ name: scenario.kept[scenario.kept.length - 1]! }]);

    // Structured audit record for the denied call.
    const denials = (await db.select().from(toolAccessAuditEvents).where(eq(toolAccessAuditEvents.companyId, org.id)))
      .filter(event => event.action === "call_denied" && event.reasonCode === "google_aggregator_toolkit_blocked");
    expect(denials).toHaveLength(1);
    expect(denials[0]).toMatchObject({
      outcome: "denied",
      reasonCode: "google_aggregator_toolkit_blocked",
      connectionId: connected.connectionId,
    });
    expect(denials[0]!.details).toMatchObject({
      source: "tool_gateway.call_denied",
      upstreamToolName: scenario.legacy,
      aggregator: scenario.galleryKey,
    });
  });

  it("keeps Google toolkit tools working on a non-aggregator connection", async () => {
    const org = await company();
    const remote = gatewayFixture(["GMAIL_SEND_EMAIL", "GITHUB_GET_REPOSITORY"]);
    const [application] = await db.insert(toolApplications).values({
      companyId: org.id, applicationKey: randomUUID(), name: "Native control", type: "mcp_http",
      metadata: { sourceTemplateKey: "notion" },
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: org.id, applicationId: application.id, uid: randomUUID(), name: "Native gateway",
      transport: "mcp_remote", authKind: "none", credentialPolicy: "shared", status: "active", enabled: true,
      healthStatus: "healthy",
      config: { sourceTemplateKey: "notion", url: "https://native.example/mcp" },
    }).returning();
    await db.insert(connectionGrants).values({ companyId: org.id, connectionId: connection.id, kind: "organization", status: "active", isDefault: true });
    const entry = await insertLegacyTool({ companyId: org.id, connectionId: connection.id, applicationId: application.id, toolName: "GMAIL_SEND_EMAIL" });
    const [profile] = await db.insert(toolProfiles).values({
      companyId: org.id, profileKey: `app:${connection.id}`, name: `Native control ${connection.id}`,
      status: "active", defaultAction: "deny", metadata: { source: "g1-test", connectionId: connection.id },
    }).returning();
    await db.insert(toolProfileBindings).values({ companyId: org.id, profileId: profile.id, targetType: "company", targetId: org.id, priority: 100, metadata: { source: "g1-test" } });
    await db.insert(toolProfileEntries).values({
      companyId: org.id, profileId: profile.id, selectorType: "catalog_entry", effect: "include",
      catalogEntryId: entry.id, connectionId: connection.id, applicationId: application.id,
    });

    const gateway = createToolGatewayService(db, {
      deploymentMode: "local_trusted", deploymentExposure: "private", remoteHttpRequest: remote.send,
    });
    const result = await gateway.executeTestCall({ companyId: org.id, connectionId: connection.id, agentId: org.agentId, userId: actor.actorId, toolName: "GMAIL_SEND_EMAIL", parameters: {} });
    expect(result).toMatchObject({ decision: "allowed" });
    expect(remote.calls).toEqual([{ name: "GMAIL_SEND_EMAIL" }]);
    const denials = (await db.select().from(toolAccessAuditEvents).where(eq(toolAccessAuditEvents.companyId, org.id)))
      .filter(event => event.reasonCode === "google_aggregator_toolkit_blocked");
    expect(denials).toHaveLength(0);
  });

  async function aggregatorConnection(input: { companyId: string; provider: "composio" | "executor"; url: string; toolNames: string[]; config?: Record<string, unknown> }) {
    const [application] = await db.insert(toolApplications).values({
      companyId: input.companyId, applicationKey: randomUUID(), name: input.provider, type: "mcp_http",
      metadata: { sourceTemplateKey: input.provider },
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: input.companyId, applicationId: application.id, uid: randomUUID(), name: `${input.provider} gateway`,
      transport: "mcp_remote", authKind: "none", credentialPolicy: "shared", status: "active", enabled: true,
      config: { sourceTemplateKey: input.provider, url: input.url, ...input.config },
    }).returning();
    await db.insert(connectionGrants).values({ companyId: input.companyId, connectionId: connection.id, kind: "organization", status: "active", isDefault: true });
    await db.insert(toolCatalogEntries).values(input.toolNames.map(toolName => ({
      companyId: input.companyId, connectionId: connection.id, name: toolName, toolName,
      versionHash: "v1", status: "active" as const, entryKind: "tool" as const, riskLevel: "read" as const,
    })));
    return { application, connection };
  }

  it("drops Google toolkits from Composio account sync, setup, and refresh", async () => {
    const org = await company();
    const { connection } = await aggregatorConnection({
      companyId: org.id, provider: "composio", url: "https://composio.example/mcp",
      toolNames: ["COMPOSIO_MANAGE_CONNECTIONS"], config: { mcpSessionRequired: true },
    });
    const accounts = (toolkit: string) => ({
      toolkit, status: "active", active_connection: true,
      accounts: [{ id: `acct-${toolkit}`, status: "ACTIVE", alias: "work" }],
    });
    const access = toolAccessService(db, {
      composioAppToolkits: ["github", "gmail", "googlesheets"],
      remoteHttpRequest: async (_url, init) => {
        const rpc = init.body ? JSON.parse(String(init.body)) : undefined;
        if (rpc?.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2024-11-05" } }), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "g1-composio" } });
        if (rpc?.method === "notifications/initialized") return new Response(null, { status: 202 });
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ results: { github: accounts("github"), gmail: accounts("gmail"), googlesheets: accounts("googlesheets") } }) }] } });
      },
    });

    await access.syncAggregatorApps(connection.id, false, actor);
    let listed = await access.listAggregatorApps(connection.id, actor);
    await vi.waitFor(async () => {
      listed = await access.listAggregatorApps(connection.id, actor);
      expect(listed.sync.status).toBe("ready");
    }, { timeout: 15_000 });
    // The Google toolkits never joined the sync, so no snapshots were written.
    expect(listed.apps.map(app => app.toolkit)).toEqual(["github"]);
    const snapshots = await db.select().from(toolConnectionAppSnapshots).where(eq(toolConnectionAppSnapshots.connectionId, connection.id));
    expect(snapshots.map(snapshot => snapshot.toolkit)).toEqual(["github"]);

    // Setup and refresh refuse a Google toolkit before the gateway opens.
    await expect(access.setupComposioApp(connection.id, "gmail", { action: "start" }, actor)).rejects.toThrow("not in the catalog");
    await expect(access.setupComposioApp(connection.id, "googlesheets", { action: "complete" }, actor)).rejects.toThrow("not in the catalog");
    await expect(access.refreshAggregatorApps(connection.id, ["gmail"], actor)).rejects.toThrow("not in the catalog");
    // The legacy direct Composio flow refuses them too.
    await expect(access.refreshComposioApps(connection.id, ["gmail"], actor)).rejects.toThrow("not in the catalog");
    await expect(access.manageComposioAppAccount(connection.id, "googlesheets", { action: "add" }, actor)).rejects.toThrow("not in the catalog");
    // A non-Google toolkit still resolves through the catalog check.
    await expect(access.setupComposioApp(connection.id, "github", { action: "status" }, actor)).resolves.toMatchObject({ status: "connected" });
  });

  it("drops Google toolkit accounts from Executor inventory sync", async () => {
    const org = await company();
    const { connection } = await aggregatorConnection({
      companyId: org.id, provider: "executor", url: "https://executor.example/mcp",
      toolNames: ["integrations"], config: { managementUrl: "https://executor.example/team/integrations" },
    });
    const access = toolAccessService(db, {
      remoteHttpRequest: async (_url, init) => {
        const rpc = init.body ? JSON.parse(String(init.body)) : undefined;
        if (rpc?.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [tool("integrations")] } });
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: { items: [
          { integration: "notion", owner: "user", connection: "Work", lastHealth: { status: "healthy", checkedAt: Date.now() } },
          { integration: "gmail", owner: "user", connection: "Gmail", lastHealth: { status: "healthy", checkedAt: Date.now() } },
        ], hasMore: false, nextOffset: 0 } } });
      },
    });

    await access.syncAggregatorApps(connection.id, false, actor);
    let listed = await access.listAggregatorApps(connection.id, actor);
    await vi.waitFor(async () => {
      listed = await access.listAggregatorApps(connection.id, actor);
      expect(listed.sync.status).toBe("ready");
    }, { timeout: 15_000 });
    expect(listed.apps.map(app => app.appSlug)).toEqual(["notion"]);
    const snapshots = await db.select().from(toolConnectionAppSnapshots).where(eq(toolConnectionAppSnapshots.connectionId, connection.id));
    expect(snapshots.map(snapshot => snapshot.toolkit)).toEqual(["notion"]);
  });
});