import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  issues,
  toolApplications,
  toolConnections,
  toolMcpGateways,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import {
  withIgnoredAssignedMcpBackgroundRefreshInvalidation,
  withIgnoredAssignedMcpNewUnboundProfileInsert,
} from "../services/assigned-mcp-invalidation-guard.js";
import {
  createAssignedMcpTools,
  registerAssignedMcpGateway,
} from "../services/native-runtime/assigned-mcp-tools.js";
import type { ToolGatewayDescriptor, ToolGatewayService } from "../services/tool-gateway.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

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

describeEmbeddedPostgres("assigned-MCP cache preservation on brand-new tool_profiles inserts", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("assigned-mcp-tool-profile-insert");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(toolProfileBindings);
    await db.delete(toolProfileEntries);
    await db.delete(toolMcpGateways);
    await db.delete(toolProfiles);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(companies);
  });

  afterAll(async () => {
    await stopDb?.();
  });

  it("ignores insert(toolProfiles) and guarded insert(toolProfileEntries), while still invalidating on update(toolProfiles) and agent toolProfileBindings inserts", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const gatewayPublicId = `gw-prof-${randomUUID().slice(0, 8)}`;
    const digest = `sha256:prof-${randomUUID().slice(0, 8)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Profile Cache Co",
      issuePrefix: `PC${randomUUID().slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Profile Agent",
      role: "engineer",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Profile Issue",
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
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Remote MCP",
      uid: randomUUID(),
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      healthStatus: "ok",
    });

    const listToolsForNamedGateway = vi.fn(async () => [descriptor("mcp:ping")]);
    const validateNamedGatewayToken = vi.fn(async () => true);
    const gateway = {
      listToolsForNamedGateway,
      validateNamedGatewayToken,
      executeTool: vi.fn(async () => ({ status: "completed", result: {} })),
    } as unknown as ToolGatewayService;
    registerAssignedMcpGateway(db, gateway);

    const checkCache = async (token: string) => {
      const result = await createAssignedMcpTools({
        gateway,
        gatewayPublicId,
        bearerToken: token,
        companyId,
        agentId,
        issueId,
        expectedAssignmentDigest: digest,
      });
      result.close();
      return result.cacheMeta;
    };

    expect(await checkCache("tok-prof-1")).toMatchObject({ cacheHit: false, missReason: "no_digest_entry" });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);

    // 1. Guarded new-unbound insert(toolProfiles) + insert(toolProfileEntries) preserves assignedCatalogByDigest.
    const profileId = randomUUID();
    await withIgnoredAssignedMcpNewUnboundProfileInsert(async () => {
      await db.transaction(async (tx) => {
        await tx.insert(toolProfiles).values({
          id: profileId,
          companyId,
          profileKey: `native:${agentId}:other-digest`,
          name: "Native other digest",
          status: "active",
          defaultAction: "deny",
        });
        await tx.insert(toolProfileEntries).values({
          companyId,
          profileId,
          selectorType: "connection",
          effect: "include",
          applicationId,
          connectionId,
        });
      });
    });

    expect(await checkCache("tok-prof-2")).toEqual({ cacheHit: true });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);

    // 2. Unguarded insert(toolProfiles) (including onConflictDoUpdate upserts) MUST invalidate fail-closed.
    await db.insert(toolProfiles).values({
      id: randomUUID(),
      companyId,
      profileKey: `unguarded:${agentId}:upsert-check`,
      name: "Unguarded profile",
      status: "active",
      defaultAction: "deny",
    });

    expect(await checkCache("tok-prof-2b")).toMatchObject({ cacheHit: false });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(2);

    // 3. Background-refresh guard MUST NOT suppress toolProfileEntries inserts.
    await withIgnoredAssignedMcpBackgroundRefreshInvalidation(async () => {
      await db.insert(toolProfileEntries).values({
        companyId,
        profileId,
        selectorType: "connection",
        effect: "include",
        applicationId,
        connectionId,
      });
    });

    expect(await checkCache("tok-prof-2c")).toMatchObject({ cacheHit: false });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(3);

    // 4. Updating an existing tool_profiles row MUST invalidate fail-closed.
    await db
      .update(toolProfiles)
      .set({ status: "archived", updatedAt: new Date() })
      .where(eq(toolProfiles.id, profileId));

    expect(await checkCache("tok-prof-3")).toMatchObject({ cacheHit: false });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(4);

    // 5. Binding a profile to an agent MUST invalidate fail-closed.
    await db.insert(toolProfileBindings).values({
      companyId,
      profileId,
      targetType: "agent",
      targetId: agentId,
    });

    expect(await checkCache("tok-prof-4")).toMatchObject({ cacheHit: false });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(5);
  });
});
