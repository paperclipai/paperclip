import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, createDb, toolApplications, toolConnections } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { withIgnoredAssignedMcpBackgroundRefreshInvalidation } from "../services/assigned-mcp-invalidation-guard.js";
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
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(companies);
  });

  afterAll(async () => {
    await stopDb?.();
  });

  it("preserves assignedCatalogByDigest across steady-state transactional health writes and invalidates on real status/health transitions", async () => {
    const companyId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const issueId = randomUUID();
    const gatewayPublicId = `gw-tx-health-${randomUUID().slice(0, 8)}`;
    const digest = `sha256:tx-health-${randomUUID().slice(0, 8)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Tx Health Co",
      issuePrefix: `TH${randomUUID().slice(0, 4).toUpperCase()}`,
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "Slack Chat",
      type: "chat",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Slack Bot",
      uid: randomUUID(),
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
      healthMessage: "Connected",
    });

    const listToolsForNamedGateway = vi.fn(async () => [descriptor("slack:list_channels")]);
    const validateNamedGatewayToken = vi.fn(async () => true);
    const gateway = {
      listToolsForNamedGateway,
      validateNamedGatewayToken,
      executeTool: vi.fn(async () => ({ status: "completed", result: {} })),
    } as unknown as ToolGatewayService;

    registerAssignedMcpGateway(db, gateway);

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

    // 1. Steady-state transactional health heartbeat (no status/enabled/healthStatus change)
    // must NOT invalidate assignedCatalogByDigest on a real Drizzle PgTransaction.
    const healthNow = new Date();
    await db.transaction(async (tx) => {
      await tx
        .update(toolConnections)
        .set({
          healthMessage: "Connected",
          lastHealthAt: healthNow,
          updatedAt: healthNow,
        })
        .where(eq(toolConnections.id, connectionId));
    });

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

    // 3. Real status/healthStatus transition inside a transaction MUST invalidate fail-closed
    // and report exact `local:tx:update:tool_connections` attribution.
    await db.transaction(async (tx) => {
      await tx
        .update(toolConnections)
        .set({
          status: "disabled",
          enabled: false,
          healthStatus: "error",
          healthMessage: "Disconnected",
          updatedAt: new Date(),
        })
        .where(eq(toolConnections.id, connectionId));
    });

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
      lastInvalidatedBy: "local:tx:update:tool_connections",
      digestEntriesForCompany: 0,
    });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(2);
    t3.close();
  });
});
