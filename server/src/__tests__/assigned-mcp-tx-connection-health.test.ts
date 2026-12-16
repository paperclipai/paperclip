import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, chatEndpoints, companies, connectionGrants, createDb, issues, toolApplications, toolConnections } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { withIgnoredAssignedMcpBackgroundRefreshInvalidation } from "../services/assigned-mcp-invalidation-guard.js";
import { createDiscordGatewayEvents } from "../services/chat-channels/discord/gateway-events.js";
import type { EndpointRow, RuntimeContext } from "../services/chat-channels/runtime-types.js";
import { readWarmTurnPrepareRevisionFingerprintDetailed } from "../services/heartbeat/warm-turn-prepare-cache.js";
import {
  createAssignedMcpTools,
  registerAssignedMcpGateway,
} from "../services/native-runtime/assigned-mcp-tools.js";
import { saveMcpNegotiation } from "../services/tool-access/mcp-protocol-config.js";
import type { ToolGatewayDescriptor, ToolGatewayService } from "../services/tool-gateway.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function descriptor(name: string): ToolGatewayDescriptor {
  return {
    name,
    displayName: name,
    description: `Run ${name}`,
    risk: "read",
    providerType: "mcp_remote",
    upstreamToolName: name,
    parametersSchema: { type: "object", properties: { q: { type: "string" } } },
  } as unknown as ToolGatewayDescriptor;
}

describeEmbeddedPostgres("assigned-MCP cache invalidation on transactional tool_connections updates", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("assigned-mcp-tx-conn-health");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(chatEndpoints);
    await db.delete(connectionGrants);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(companies);
  });

  afterAll(async () => {
    await stopDb?.();
  });

  it("preserves assignedCatalogByDigest on steady-state Discord gateway ready events and invalidates on degraded-to-healthy recovery", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const endpointId = randomUUID();
    const issueId = randomUUID();
    const gatewayPublicId = `gw-tx-health-${randomUUID().slice(0, 8)}`;
    const digest = `sha256:tx-health-${randomUUID().slice(0, 8)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Tx Health Co",
      issuePrefix: `TH${randomUUID().slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Discord Agent",
      role: "engineer",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "Discord Chat",
      type: "chat",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Discord Bot",
      uid: randomUUID(),
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
      healthMessage: "Connected",
    });
    const [endpointRow] = await db
      .insert(chatEndpoints)
      .values({
        id: endpointId,
        companyId,
        connectionId,
        provider: "discord",
        publicId: endpointId,
        assignedAgentId: agentId,
        status: "active",
        setup: { step: "complete" },
      })
      .returning();

    const listToolsForNamedGateway = vi.fn(async () => [descriptor("discord:send_message")]);
    const validateNamedGatewayToken = vi.fn(async () => true);
    const gateway = {
      listToolsForNamedGateway,
      validateNamedGatewayToken,
      executeTool: vi.fn(async () => ({ status: "completed", result: {} })),
    } as unknown as ToolGatewayService;

    registerAssignedMcpGateway(db, gateway);

    const discordEvents = createDiscordGatewayEvents(db, {
      ensureDiscordGatewayRuntimeIsCurrent: async () => true,
      discordGatewayRuntimeIsCurrent: () => true,
      runtimeCallbackRecord: async () => ({ endpoint: endpointRow }) as never,
      runtimeCallbackEndpoint: async () => endpointRow as unknown as EndpointRow,
      applyProviderLifecycleEffect: async () => false,
      runtimeGeneration: () => 1,
    });
    const runtimeContext = { generation: 1 } as unknown as RuntimeContext;

    // Turn 1: cold populate assignedCatalogByDigest.
    const t1 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-1",
      companyId,
      agentId: "agent-1",
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t1.cacheMeta).toMatchObject({ cacheHit: false, missReason: "no_digest_entry" });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    t1.close();

    // 1. Real production Discord gateway "ready" event on an already active/enabled/healthy
    // connection must update healthCheckedAt WITHOUT invalidating assignedCatalogByDigest.
    await discordEvents.handleDiscordGatewayEvent(
      { endpointId, sequence: 1, event: { type: "ready" } } as never,
      runtimeContext,
    );
    const [afterSteadyReady] = await db
      .select({ healthCheckedAt: toolConnections.healthCheckedAt })
      .from(toolConnections)
      .where(eq(toolConnections.id, connectionId));
    expect(afterSteadyReady?.healthCheckedAt).not.toBeNull();

    // 2. Guarded background OAuth refresh inside a transaction must NOT invalidate.
    await withIgnoredAssignedMcpBackgroundRefreshInvalidation(() =>
      db.transaction(async (tx) => {
        await tx
          .update(toolConnections)
          .set({
            config: { refreshed: true },
            transportConfig: { refreshed: true },
            updatedAt: new Date(),
          })
          .where(eq(toolConnections.id, connectionId));
      }),
    );

    // Turn 2: warm cache HIT!
    const t2 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-2",
      companyId,
      agentId: "agent-1",
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t2.cacheMeta).toEqual({ cacheHit: true });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    t2.close();

    // 3. Real recovery transition (degraded -> healthy) through the production Discord gateway
    // "ready" handler MUST invalidate fail-closed with `local:tx:update:tool_connections`.
    await db
      .update(toolConnections)
      .set({ healthStatus: "degraded", updatedAt: new Date() })
      .where(eq(toolConnections.id, connectionId));

    // Repopulate catalog while connection is degraded.
    const t3 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-3",
      companyId,
      agentId: "agent-1",
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t3.cacheMeta).toMatchObject({
      cacheHit: false,
      missReason: "no_digest_entry",
      lastInvalidatedBy: "local:update:tool_connections",
    });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(2);
    t3.close();

    // Production "ready" event transitions healthStatus degraded -> healthy inside tx -> MUST invalidate!
    await discordEvents.handleDiscordGatewayEvent(
      { endpointId, sequence: 2, event: { type: "ready" } } as never,
      runtimeContext,
    );

    const [recoveredConnection] = await db
      .select({ healthStatus: toolConnections.healthStatus })
      .from(toolConnections)
      .where(eq(toolConnections.id, connectionId));
    expect(recoveredConnection?.healthStatus).toBe("healthy");

    const t4 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-4",
      companyId,
      agentId: "agent-1",
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t4.cacheMeta).toMatchObject({
      cacheHit: false,
      missReason: "no_digest_entry",
      lastInvalidatedBy: "local:tx:update:tool_connections",
      digestEntriesForCompany: 0,
    });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(3);
    t4.close();
  });

  it("preserves assignedCatalogByDigest across saveMcpNegotiation and preserves warm-prepare connectionGrantsRev across GitHub accessRevision and Vercel Connect timestamp refreshes", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const githubGrantId = randomUUID();
    const vercelGrantId = randomUUID();
    const gatewayPublicId = `gw-neg-${randomUUID().slice(0, 8)}`;
    const digest = `sha256:neg-${randomUUID().slice(0, 8)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Negotiation Co",
      issuePrefix: `NC${randomUUID().slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Negotiation Agent",
      role: "engineer",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Negotiation Issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "Remote MCP",
      type: "mcp_http",
    });
    const [connectionRow] = await db
      .insert(toolConnections)
      .values({
        id: connectionId,
        companyId,
        applicationId,
        name: "Remote MCP",
        uid: randomUUID(),
        transport: "mcp_remote",
        status: "active",
        enabled: true,
        healthStatus: "ok",
        config: { url: "https://mcp.example.test/v1" },
        transportConfig: { url: "https://mcp.example.test/v1" },
      })
      .returning();

    const baseGithubTenant = {
      userId: "gh-user-1",
      login: "octocat",
      installationCount: 1,
      repositoryCount: 1,
      repositorySelection: "selected" as const,
      installationIds: ["inst-1"],
      installationOwnerLogins: ["octocat"],
      repositories: [{ id: "repo-1", fullName: "octocat/demo", installationId: "inst-1" }],
      installationUrl: "https://github.com/apps/demo/installations/new",
      managementUrl: "https://github.com/settings/installations",
      accessRevision: "rev-initial",
      lastAccessRefreshAt: "2026-01-01T00:00:00.000Z",
      webhookHealth: "healthy" as const,
    };
    await db.insert(connectionGrants).values([
      {
        id: githubGrantId,
        companyId,
        connectionId,
        kind: "organization",
        status: "active",
        providerTenant: { github: baseGithubTenant },
      },
      {
        id: vercelGrantId,
        companyId,
        connectionId,
        kind: "organization",
        status: "active",
        externalCredential: {
          provider: "vercel_connect",
          subjectType: "project",
          subjectId: "prj-1",
          expiresAt: "2026-01-01T01:00:00.000Z",
          lastVerifiedAt: "2026-01-01T00:00:00.000Z",
        } as never,
      },
    ]);

    const listToolsForNamedGateway = vi.fn(async () => [descriptor("mcp:ping")]);
    const validateNamedGatewayToken = vi.fn(async () => true);
    const gateway = {
      listToolsForNamedGateway,
      validateNamedGatewayToken,
      executeTool: vi.fn(async () => ({ status: "completed", result: {} })),
    } as unknown as ToolGatewayService;

    registerAssignedMcpGateway(db, gateway);

    // 1. Cold populate assignedCatalogByDigest.
    const t1 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-neg-1",
      companyId,
      agentId,
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t1.cacheMeta).toMatchObject({ cacheHit: false, missReason: "no_digest_entry" });
    t1.close();

    // 2. Production saveMcpNegotiation persists protocol metadata without invalidating assignedCatalogByDigest.
    const saved = await saveMcpNegotiation(db, connectionRow!, {
      mcpProtocolVersion: "2025-03-26",
      mcpSessionRequired: true,
    });
    expect(saved?.config).toMatchObject({
      url: "https://mcp.example.test/v1",
      mcpProtocolVersion: "2025-03-26",
      mcpSessionRequired: true,
    });

    const t2 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-neg-2",
      companyId,
      agentId,
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t2.cacheMeta).toEqual({ cacheHit: true });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    t2.close();

    // 3. Baseline warm-turn-prepare fingerprint before volatile GitHub/Vercel bookkeeping refreshes.
    const fp1 = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId,
      agentId,
      issueId,
    });
    expect(fp1.ok).toBe(true);
    if (!fp1.ok) return;

    // Rotate volatile GitHub accessRevision + lastAccessRefreshAt and Vercel Connect timestamps.
    await db
      .update(connectionGrants)
      .set({
        providerTenant: {
          github: {
            ...baseGithubTenant,
            accessRevision: "rev-rotated",
            lastAccessRefreshAt: "2026-01-01T00:05:00.000Z",
          },
        },
        updatedAt: new Date(),
      })
      .where(eq(connectionGrants.id, githubGrantId));
    await db
      .update(connectionGrants)
      .set({
        externalCredential: {
          provider: "vercel_connect",
          subjectType: "project",
          subjectId: "prj-1",
          expiresAt: "2026-01-01T02:00:00.000Z",
          lastVerifiedAt: "2026-01-01T01:00:00.000Z",
        } as never,
        updatedAt: new Date(),
      })
      .where(eq(connectionGrants.id, vercelGrantId));

    const fp2 = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId,
      agentId,
      issueId,
    });
    expect(fp2.ok).toBe(true);
    if (!fp2.ok) return;
    expect(fp2.fingerprint.connectionGrantsRev).toBe(fp1.fingerprint.connectionGrantsRev);

    // 4. Real repository list change MUST change connectionGrantsRev (fail-closed).
    await db
      .update(connectionGrants)
      .set({
        providerTenant: {
          github: {
            ...baseGithubTenant,
            repositoryCount: 2,
            repositories: [
              ...baseGithubTenant.repositories,
              { id: "repo-2", fullName: "octocat/new-repo", installationId: "inst-1" },
            ],
          },
        },
        updatedAt: new Date(),
      })
      .where(eq(connectionGrants.id, githubGrantId));

    const fp3 = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId,
      agentId,
      issueId,
    });
    expect(fp3.ok).toBe(true);
    if (!fp3.ok) return;
    expect(fp3.fingerprint.connectionGrantsRev).not.toBe(fp1.fingerprint.connectionGrantsRev);
  });
});
