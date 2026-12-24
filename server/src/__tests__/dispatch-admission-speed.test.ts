import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  applyPendingMigrations,
  authUsers,
  budgetReservations,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  toolApplications,
  toolCatalogEntries,
  toolConnectionInstalls,
  toolConnections,
  toolMcpGatewayTokens,
  toolMcpGateways,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import { inArray } from "drizzle-orm";
import { preparedRunInteractionDeliveryDenied } from "../services/agent-interaction-delivery.js";
import { reserveRunBudget } from "../services/budget-reservations.js";
import { buildPaperclipRuntimeMcpServers } from "../services/heartbeat/run-preparation.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries, type CapturedQuery } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_INGRESS_QUEUE_DB_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

async function captureAllQueries<T>(
  planDb: ReturnType<typeof createDb>,
  fn: () => Promise<T>,
): Promise<{ result: T; queries: CapturedQuery[] }> {
  const txQueries: CapturedQuery[] = [];
  const originalTransaction = planDb.transaction.bind(planDb);
  const txSpy = vi.spyOn(planDb, "transaction").mockImplementation(((cb: unknown, ...rest: unknown[]) =>
    (originalTransaction as unknown as (inner: (tx: typeof planDb) => Promise<unknown>, ...args: unknown[]) => Promise<unknown>)(
      async (tx) => {
        const txAny = tx as unknown as {
          $client?: { unsafe?: (...args: unknown[]) => unknown };
          session?: { client?: { unsafe?: (...args: unknown[]) => unknown } };
          _?: { session?: { client?: { unsafe?: (...args: unknown[]) => unknown } } };
        };
        const txClient = txAny.$client ?? txAny.session?.client ?? txAny._?.session?.client;
        const origUnsafe = txClient?.unsafe?.bind(txClient);
        if (txClient && origUnsafe) {
          txClient.unsafe = (query: unknown, params?: unknown, opts?: unknown) => {
            if (typeof query === "string") {
              txQueries.push({ query, params: Array.isArray(params) ? params : [] });
            }
            return origUnsafe(query, params, opts);
          };
        }
        try {
          return await (cb as (t: typeof planDb) => Promise<unknown>)(tx);
        } finally {
          if (txClient && origUnsafe) {
            txClient.unsafe = origUnsafe;
          }
        }
      },
      ...rest,
    )) as typeof planDb.transaction);
  try {
    const captured = await captureClientQueries(planDb, fn);
    return { result: captured.result, queries: [...captured.queries, ...txQueries] };
  } finally {
    txSpy.mockRestore();
  }
}

describe.skipIf(!support.supported)("dispatch admission and mcp handoff SQL optimizations", () => {
  let db: ReturnType<typeof createDb>;
  let cleanupDb: (() => Promise<void>) | undefined;
  const createdCompanyIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      await applyPendingMigrations(externalDatabaseUrl);
      db = createDb(externalDatabaseUrl);
    } else {
      const started = await startEmbeddedPostgresTestDatabase("paperclip-dispatch-admission-speed-");
      cleanupDb = started.cleanup;
      db = createDb(started.connectionString);
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (createdCompanyIds.length > 0 && db) {
      await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(inArray(issues.companyId, createdCompanyIds));
      await db.delete(heartbeatRunEvents).where(inArray(heartbeatRunEvents.companyId, createdCompanyIds));
      await db.delete(budgetReservations).where(inArray(budgetReservations.companyId, createdCompanyIds));
      await db.delete(toolMcpGatewayTokens).where(inArray(toolMcpGatewayTokens.companyId, createdCompanyIds));
      await db.delete(toolMcpGateways).where(inArray(toolMcpGateways.companyId, createdCompanyIds));
      await db.delete(toolProfileBindings).where(inArray(toolProfileBindings.companyId, createdCompanyIds));
      await db.delete(toolProfileEntries).where(inArray(toolProfileEntries.companyId, createdCompanyIds));
      await db.delete(toolProfiles).where(inArray(toolProfiles.companyId, createdCompanyIds));
      await db.delete(toolCatalogEntries).where(inArray(toolCatalogEntries.companyId, createdCompanyIds));
      await db.delete(toolConnectionInstalls).where(inArray(toolConnectionInstalls.companyId, createdCompanyIds));
      await db.delete(toolConnections).where(inArray(toolConnections.companyId, createdCompanyIds));
      await db.delete(toolApplications).where(inArray(toolApplications.companyId, createdCompanyIds));
      await db.delete(activityLog).where(inArray(activityLog.companyId, createdCompanyIds));
      await db.delete(heartbeatRuns).where(inArray(heartbeatRuns.companyId, createdCompanyIds));
      await db.delete(issues).where(inArray(issues.companyId, createdCompanyIds));
      await db.delete(agents).where(inArray(agents.companyId, createdCompanyIds));
      await db.delete(companyMemberships).where(inArray(companyMemberships.companyId, createdCompanyIds));
      await db.delete(companies).where(inArray(companies.id, createdCompanyIds));
    }
    if (createdUserIds.length > 0 && db) {
      await db.delete(authUsers).where(inArray(authUsers.id, createdUserIds));
    }
    if (cleanupDb) await cleanupDb();
  });

  async function seedBaseFixture(opts: { agentStatus?: "idle" | "paused"; withMcpTool?: boolean } = {}) {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const userId = `user-${randomUUID()}`;
    createdUserIds.push(userId);

    await db.insert(authUsers).values({
      id: userId,
      name: "Dispatch User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Dispatch Speed Co",
      issuePrefix: `DSP${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    const [agent] = await db
      .insert(agents)
      .values({
        id: agentId,
        companyId,
        name: "Dispatch Agent",
        role: "engineer",
        status: opts.agentStatus ?? "idle",
        lifecycleState: "ready",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "codex" },
      })
      .returning();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Dispatch speed task",
      status: "todo",
      assigneeAgentId: agentId,
      createdByUserId: userId,
      responsibleUserId: userId,
    });
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        id: runId,
        companyId,
        agentId,
        issueId,
        status: "running",
        invocationSource: "on_demand",
        responsibleUserId: userId,
        runtimeMode: "native",
        contextSnapshot: { issueId },
      })
      .returning();

    if (opts.withMcpTool) {
      const applicationId = randomUUID();
      const connectionId = randomUUID();
      const catalogEntryId = randomUUID();
      const profileId = randomUUID();
      await db.insert(toolApplications).values({
        id: applicationId,
        companyId,
        name: "Linear App",
        type: "mcp_http",
        status: "active",
      });
      await db.insert(toolConnections).values({
        id: connectionId,
        companyId,
        applicationId,
        name: "Linear MCP",
        uid: `conn-${connectionId.slice(0, 8)}`,
        transport: "mcp_remote",
        status: "active",
        enabled: true,
        healthStatus: "healthy",
        transportConfig: { url: "https://example.invalid/mcp" },
      });
      await db.insert(toolConnectionInstalls).values({
        companyId,
        connectionId,
        targetType: "agent",
        targetId: agentId,
      });
      await db.insert(toolCatalogEntries).values({
        id: catalogEntryId,
        companyId,
        applicationId,
        connectionId,
        name: "list_issues",
        toolName: "list_issues",
        versionHash: "v1",
        status: "active",
      });
      await db.insert(toolProfiles).values({
        id: profileId,
        companyId,
        profileKey: `custom:${profileId}`,
        name: `Profile ${profileId.slice(0, 8)}`,
        status: "active",
        defaultAction: "deny",
      });
      await db.insert(toolProfileEntries).values({
        companyId,
        profileId,
        selectorType: "connection",
        effect: "include",
        applicationId,
        connectionId,
      });
      await db.insert(toolProfileBindings).values({
        companyId,
        profileId,
        targetType: "agent",
        targetId: agentId,
      });
    }

    return { companyId, agentId, agent, issueId, runId, run, userId };
  }

  it("skips heartbeat_runs, standalone tool_mcp_gateways, and diagnostic tool_connections queries on warm buildPaperclipRuntimeMcpServers", async () => {
    vi.stubEnv("PAPERCLIP_API_URL", "http://127.0.0.1:3100");
    try {
      const fixture = await seedBaseFixture({ withMcpTool: true });
      const runIdentity = {
        issueId: fixture.issueId,
        responsibleUserId: fixture.userId,
        activeIdentityContextId: null,
      };

      const coldServers = await buildPaperclipRuntimeMcpServers({
        db,
        agent: fixture.agent,
        runId: fixture.runId,
        runIdentity,
      });
      expect(coldServers).toHaveLength(1);
      const expectedDigest = coldServers[0]!.connectionId.slice("assignment:".length);

      const { result: warmServers, queries } = await captureAllQueries(db, () =>
        buildPaperclipRuntimeMcpServers({
          db,
          agent: fixture.agent,
          runId: fixture.runId,
          expectedAssignmentDigest: expectedDigest,
          runIdentity,
        }),
      );

      expect(warmServers).toHaveLength(1);
      expect(warmServers[0]!.url).toBe(coldServers[0]!.url);
      expect(warmServers[0]!.connectionId).toBe(coldServers[0]!.connectionId);
      expect(warmServers[0]!.token).toBeTruthy();

      const heartbeatRunSelects = queries.filter((entry) =>
        /select\b[\s\S]*from\s+"heartbeat_runs"/i.test(entry.query),
      );
      const companyWideGatewayScans = queries.filter((entry) =>
        /select\b[\s\S]*from\s+"tool_mcp_gateways"[\s\S]*"archived_at"\s+is\s+null/i.test(entry.query),
      );
      const joinedProfileGatewaySelects = queries.filter((entry) =>
        /from\s+"tool_profiles"[\s\S]*left\s+join\s+"tool_mcp_gateways"/i.test(entry.query),
      );
      const diagnosticConnectionSelects = queries.filter((entry) =>
        /select\s+"id",\s*"name",\s*"transport",\s*"config"\s+from\s+"tool_connections"/i.test(entry.query),
      );

      expect(heartbeatRunSelects).toHaveLength(0);
      expect(companyWideGatewayScans).toHaveLength(0);
      expect(joinedProfileGatewaySelects).toHaveLength(1);
      expect(diagnosticConnectionSelects).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("eliminates the redundant heartbeat_runs hint and duplicate agents status read in reserveRunBudget", async () => {
    const fixture = await seedBaseFixture();

    const { result: reservation, queries } = await captureAllQueries(db, () =>
      reserveRunBudget(db, fixture.companyId, fixture.runId, null, {}, undefined, fixture.agentId),
    );

    expect(reservation.id).toBeTruthy();
    expect(reservation.reused).toBe(false);

    const heartbeatRunSelects = queries.filter((entry) =>
      /select\b[\s\S]*from\s+"heartbeat_runs"/i.test(entry.query),
    );
    const agentShareLocks = queries.filter((entry) =>
      /select\b[\s\S]*from\s+"agents"[\s\S]*for\s+share/i.test(entry.query),
    );
    const redundantAgentStatusReads = queries.filter((entry) =>
      /select\s+"status",\s*"lifecycle_state"\s+from\s+"agents"/i.test(entry.query),
    );

    expect(heartbeatRunSelects).toHaveLength(1);
    expect(agentShareLocks).toHaveLength(1);
    expect(redundantAgentStatusReads).toHaveLength(0);
  });

  it("preserves fail-closed paused-agent rejection and mismatched agentIdHint fallback in reserveRunBudget", async () => {
    const pausedFixture = await seedBaseFixture({ agentStatus: "paused" });
    await expect(
      reserveRunBudget(db, pausedFixture.companyId, pausedFixture.runId, null, {}, undefined, pausedFixture.agentId),
    ).rejects.toThrow("Agent is paused or its lifecycle is not ready for new work");

    const mismatchFixture = await seedBaseFixture({ agentStatus: "idle" });
    const reservation = await reserveRunBudget(
      db,
      mismatchFixture.companyId,
      mismatchFixture.runId,
      null,
      {},
      undefined,
      randomUUID(),
    );
    expect(reservation.id).toBeTruthy();
  });

  it("returns false from preparedRunInteractionDeliveryDenied when turn.accepted already exists", async () => {
    const fixture = await seedBaseFixture();
    await db.insert(heartbeatRunEvents).values({
      companyId: fixture.companyId,
      runId: fixture.runId,
      agentId: fixture.agentId,
      seq: 1,
      eventType: "turn.accepted",
    });

    const denied = await preparedRunInteractionDeliveryDenied(db, fixture.run);
    expect(denied).toBe(false);
  });
});
