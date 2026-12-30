import { randomUUID } from "node:crypto";
import {
  accountingDb,
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  applyPendingMigrations,
  approvals,
  authUsers,
  budgetEvaluationWork,
  budgetIncidents,
  budgetPolicies,
  budgetReservations,
  budgetRunAttempts,
  companies,
  companyMemberships,
  completionContracts,
  costEvents,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issueThreadInteractions,
  issueTreeHolds,
  issues,
  nativeRunFinalizations,
  projects,
} from "@paperclipai/db";
import { eq, inArray } from "drizzle-orm";
import { withQueuedCommentIdsInWakePayload } from "../../lib/queued-comment-context.js";
import { meterDatabaseStatements } from "./database-statement-meter.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./external-test-database.js";

export async function getRound2IntakeAdmitDatabaseSupport() {
  const externalDatabaseUrl = resolveExternalTestDatabaseUrl(
    "PAPERCLIP_INGRESS_QUEUE_DB_TEST_DATABASE_URL",
  );
  const support = externalDatabaseUrl
    ? { supported: true }
    : await getEmbeddedPostgresTestSupport();
  return { externalDatabaseUrl, supported: support.supported };
}

export interface Round2IntakeAdmitHarness {
  db: ReturnType<typeof createDb>;
  databaseUrl: string;
  primaryMeter: ReturnType<typeof meterDatabaseStatements>;
  accountingMeter: ReturnType<typeof meterDatabaseStatements>;
  createdCompanyIds: string[];
  createdUserIds: string[];
  readCombinedMeter(): {
    statements: number;
    waits: number;
    transactions: number;
  };
  seedFixture(opts?: {
    paused?: boolean;
    runStatus?: "queued" | "running";
    agentStatus?: "idle" | "paused";
    adapterType?: string;
    runtimeMode?: "native" | "legacy";
    withNativeCoordinator?: boolean;
  }): Promise<{
    companyId: string;
    agentId: string;
    issueId: string;
    runId: string;
    wakeupRequestId: string;
    commentId: string;
    userId: string;
  }>;
  teardown(): Promise<void>;
}

export async function createRound2IntakeAdmitHarness(
  externalDatabaseUrl: string | null | undefined,
  prefix = "paperclip-queue-admit-r2-",
): Promise<Round2IntakeAdmitHarness> {
  let db: ReturnType<typeof createDb>;
  let databaseUrl: string;
  let cleanupDb: (() => Promise<void>) | undefined;
  const createdCompanyIds: string[] = [];
  const createdUserIds: string[] = [];

  if (externalDatabaseUrl) {
    await applyPendingMigrations(externalDatabaseUrl);
    databaseUrl = externalDatabaseUrl;
    db = createDb(externalDatabaseUrl);
  } else {
    const started = await startEmbeddedPostgresTestDatabase(prefix);
    cleanupDb = started.cleanup;
    databaseUrl = started.connectionString;
    db = createDb(started.connectionString);
  }

  const primaryMeter = meterDatabaseStatements(db, databaseUrl);
  const accountingMeter = meterDatabaseStatements(accountingDb(db), databaseUrl);

  function readCombinedMeter() {
    const p = primaryMeter.read();
    const a = accountingMeter.read();
    return {
      statements: p.statements + a.statements,
      waits: p.waits + a.waits,
      transactions: p.transactions + a.transactions,
    };
  }

  async function seedFixture(
    opts: {
      paused?: boolean;
      runStatus?: "queued" | "running";
      agentStatus?: "idle" | "paused";
      adapterType?: string;
      runtimeMode?: "native" | "legacy";
      withNativeCoordinator?: boolean;
    } = {},
  ) {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const commentId = randomUUID();
    const userId = `user-${randomUUID()}`;
    createdUserIds.push(userId);
    const runtimeMode = opts.runtimeMode ?? "native";
    const adapterType = opts.adapterType ?? "paperclip_runner";
    const withNativeCoordinator = opts.withNativeCoordinator ?? runtimeMode === "native";

    await db.insert(authUsers).values({
      id: userId,
      name: "Queue Admit User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Queue Admit Co",
      issuePrefix: `QAR${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Queue Admit Agent",
      role: "engineer",
      status: opts.agentStatus ?? "idle",
      lifecycleState: "ready",
      adapterType,
      adapterConfig: adapterType === "paperclip_runner" ? { provider: "codex" } : {},
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Queue admit task",
      status: "todo",
      assigneeAgentId: agentId,
      visibility: "private",
      createdByUserId: userId,
      responsibleUserId: userId,
    });
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorUserId: userId,
      authorType: "user",
      origin: "comment",
      clientRequestId: `req-${commentId}`,
      body: "follow up",
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_commented",
      status: "queued",
      requestedByActorType: "user",
      requestedByActorId: userId,
      payload: withQueuedCommentIdsInWakePayload({ issueId, commentId }, [commentId]),
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      issueId,
      nativeIssueId: runtimeMode === "native" ? issueId : null,
      wakeupRequestId,
      status: opts.runStatus ?? "running",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      responsibleUserId: userId,
      runtimeMode,
      contextSnapshot: {
        issueId,
        wakeCommentId: commentId,
        wakeCommentIds: [commentId],
        wakeReason: "issue_commented",
      },
    });
    if (withNativeCoordinator) {
      await db.insert(nativeRunFinalizations).values({
        runId,
        companyId,
        issueId,
        phase: "observed",
      });
    }
    await db
      .update(agentWakeupRequests)
      .set({ runId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    if (opts.paused) {
      await db.insert(issueTreeHolds).values({
        companyId,
        rootIssueId: issueId,
        mode: "pause",
        status: "active",
        reason: "Paused for test",
      });
    }
    return { companyId, agentId, issueId, runId, wakeupRequestId, commentId, userId };
  }

  async function teardown() {
    try {
      if (createdCompanyIds.length > 0 && db) {
        await db
          .update(issues)
          .set({ executionRunId: null, checkoutRunId: null })
          .where(inArray(issues.companyId, createdCompanyIds));
        await db.delete(budgetEvaluationWork).where(inArray(budgetEvaluationWork.companyId, createdCompanyIds));
        await db.delete(budgetRunAttempts).where(inArray(budgetRunAttempts.companyId, createdCompanyIds));
        await db.delete(costEvents).where(inArray(costEvents.companyId, createdCompanyIds));
        await db.delete(budgetReservations).where(inArray(budgetReservations.companyId, createdCompanyIds));
        await db.delete(budgetIncidents).where(inArray(budgetIncidents.companyId, createdCompanyIds));
        await db.delete(issueApprovals).where(
          inArray(
            issueApprovals.approvalId,
            db
              .select({ id: approvals.id })
              .from(approvals)
              .where(inArray(approvals.companyId, createdCompanyIds)),
          ),
        );
        await db.delete(approvals).where(inArray(approvals.companyId, createdCompanyIds));
        await db.delete(budgetPolicies).where(inArray(budgetPolicies.companyId, createdCompanyIds));
        await db.delete(issueThreadInteractions).where(inArray(issueThreadInteractions.companyId, createdCompanyIds));
        await db.delete(issueTreeHolds).where(inArray(issueTreeHolds.companyId, createdCompanyIds));
        await db.delete(heartbeatRunEvents).where(inArray(heartbeatRunEvents.companyId, createdCompanyIds));
        await db.delete(nativeRunFinalizations).where(inArray(nativeRunFinalizations.companyId, createdCompanyIds));
        await db.delete(activityLog).where(inArray(activityLog.companyId, createdCompanyIds));
        await db.delete(issueComments).where(inArray(issueComments.companyId, createdCompanyIds));
        await db.delete(heartbeatRuns).where(inArray(heartbeatRuns.companyId, createdCompanyIds));
        await db.delete(agentWakeupRequests).where(inArray(agentWakeupRequests.companyId, createdCompanyIds));
        await db.delete(agentRuntimeState).where(inArray(agentRuntimeState.companyId, createdCompanyIds));
        await db.delete(completionContracts).where(inArray(completionContracts.companyId, createdCompanyIds));
        await db.delete(issues).where(inArray(issues.companyId, createdCompanyIds));
        await db.delete(projects).where(inArray(projects.companyId, createdCompanyIds));
        await db.delete(agents).where(inArray(agents.companyId, createdCompanyIds));
        await db.delete(companyMemberships).where(inArray(companyMemberships.companyId, createdCompanyIds));
        await db.delete(companies).where(inArray(companies.id, createdCompanyIds));
      }
      if (createdUserIds.length > 0 && db) {
        await db.delete(authUsers).where(inArray(authUsers.id, createdUserIds));
      }
    } finally {
      accountingMeter?.uninstall();
      primaryMeter?.uninstall();
      if (cleanupDb) await cleanupDb();
    }
  }

  return {
    db,
    databaseUrl,
    primaryMeter,
    accountingMeter,
    createdCompanyIds,
    createdUserIds,
    readCombinedMeter,
    seedFixture,
    teardown,
  };
}
