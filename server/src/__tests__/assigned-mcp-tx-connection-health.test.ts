import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, chatEndpoints, companies, createDb, toolApplications, toolConnections } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { withIgnoredAssignedMcpBackgroundRefreshInvalidation } from "../services/assigned-mcp-invalidation-guard.js";
import { createDiscordGatewayEvents } from "../services/chat-channels/discord/gateway-events.js";
import type { EndpointRow, RuntimeContext } from "../services/chat-channels/runtime-types.js";
import {
  createAssignedMcpTools,
  registerAssignedMcpGateway,
} from "../services/native-runtime/assigned-mcp-tools.js";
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
});
