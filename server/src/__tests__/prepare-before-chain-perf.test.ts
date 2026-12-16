import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  applyPendingMigrations,
  authUsers,
  companies,
  companyMemberships,
  completionContracts,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueTreeHolds,
  issues,
} from "@paperclipai/db";
import { eq, inArray } from "drizzle-orm";
import { heartbeatService } from "../services/heartbeat.js";
import { applyConcurrentWorkspaceNoteToContext } from "../services/heartbeat/environment-selection.js";
import { issueService } from "../services/issues.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_INGRESS_QUEUE_DB_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("prepare_before_environment chain optimizations", () => {
  let db: ReturnType<typeof createDb>;
  let cleanupDb: (() => Promise<void>) | undefined;
  const createdCompanyIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      await applyPendingMigrations(externalDatabaseUrl);
      db = createDb(externalDatabaseUrl);
    } else {
      const started = await startEmbeddedPostgresTestDatabase("paperclip-prepare-before-chain-");
      cleanupDb = started.cleanup;
      db = createDb(started.connectionString);
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (createdCompanyIds.length > 0 && db) {
      await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(inArray(issues.companyId, createdCompanyIds));
      await db.delete(issueTreeHolds).where(inArray(issueTreeHolds.companyId, createdCompanyIds));
      await db.delete(heartbeatRunEvents).where(inArray(heartbeatRunEvents.companyId, createdCompanyIds));
      await db.delete(activityLog).where(inArray(activityLog.companyId, createdCompanyIds));
      await db.delete(issueComments).where(inArray(issueComments.companyId, createdCompanyIds));
      await db.delete(heartbeatRuns).where(inArray(heartbeatRuns.companyId, createdCompanyIds));
      await db.delete(agentWakeupRequests).where(inArray(agentWakeupRequests.companyId, createdCompanyIds));
      await db.delete(agentRuntimeState).where(inArray(agentRuntimeState.companyId, createdCompanyIds));
      await db.delete(completionContracts).where(inArray(completionContracts.companyId, createdCompanyIds));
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

  async function seedFixture(opts: { paused?: boolean; seedRun?: boolean } = {}) {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const commentId = randomUUID();
    const userId = `user-${randomUUID()}`;
    createdUserIds.push(userId);

    await db.insert(authUsers).values({
      id: userId,
      name: "Prepare Chain User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Prepare Chain Co",
      issuePrefix: `PBC${companyId.slice(0, 4).toUpperCase()}`,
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
      name: "Prepare Chain Agent",
      role: "engineer",
      status: "idle",
      lifecycleState: "ready",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" },
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Prepare chain task",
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
      body: "start task",
    });
    if (opts.seedRun !== false) {
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        issueId,
        status: "running",
        invocationSource: "on_demand",
        responsibleUserId: userId,
        runtimeMode: "native",
        contextSnapshot: { issueId },
      });
    }
    if (opts.paused) {
      await db.insert(issueTreeHolds).values({
        companyId,
        rootIssueId: issueId,
        mode: "pause",
        status: "active",
        reason: "Paused for test",
      });
    }
    return { companyId, agentId, issueId, runId, commentId, userId };
  }

  it("skips the initial companyId lookup in issuesSvc.checkout when options.companyId is provided", async () => {
    const fixture = await seedFixture();
    const svc = issueService(db);

    const { result: checkedOut, queries } = await captureClientQueries(db, () =>
      svc.checkout(fixture.issueId, fixture.agentId, ["todo"], fixture.runId, {
        companyId: fixture.companyId,
      }),
    );

    expect(checkedOut.status).toBe("in_progress");
    expect(checkedOut.checkoutRunId).toBe(fixture.runId);
    const companyOnlySelects = queries.filter((entry) =>
      /select\s+"company_id"\s+from\s+"issues"\s+where\s+"issues"\."id"\s*=/i.test(entry.query),
    );
    expect(companyOnlySelects).toHaveLength(0);
  });

  it("preserves fail-closed subtree pause hold rejection in issuesSvc.checkout with options.companyId", async () => {
    const fixture = await seedFixture({ paused: true });
    const svc = issueService(db);

    await expect(
      svc.checkout(fixture.issueId, fixture.agentId, ["todo"], fixture.runId, {
        companyId: fixture.companyId,
      }),
    ).rejects.toThrow("Issue checkout blocked by active subtree pause hold");
  });

  it("applies concurrentWorkspaceNote to all task markdown context variants after parallel preparation", () => {
    const context: Record<string, unknown> = {
      paperclipTaskMarkdown: "task body",
      paperclipTaskMarkdownAssignment: "assignment body",
      paperclipTaskMarkdownCompact: "compact body",
      paperclipTaskMarkdownAssignmentCompact: "compact assignment",
    };
    const note = "shared workspace is concurrently held by run r1 (issue ABC-1)";
    applyConcurrentWorkspaceNoteToContext(context, note);

    expect(context.paperclipTaskMarkdown).toBe(`task body\n${note}`);
    expect(context.paperclipTaskMarkdownAssignment).toBe(`assignment body\n${note}`);
    expect(context.paperclipTaskMarkdownCompact).toBe(`compact body\n${note}`);
    expect(context.paperclipTaskMarkdownAssignmentCompact).toBe(`compact assignment\n${note}`);

    applyConcurrentWorkspaceNoteToContext(context, null);
    expect(context.paperclipTaskMarkdown).toBe(`task body\n${note}`);
  });

  it("completes checkout and overlapped task_context + environment_selection cleanly in heartbeatService", async () => {
    const fixture = await seedFixture({ seedRun: false });
    const observedAtRuntimeSelection: Array<{ checkoutRunId: string | null; status: string | null }> = [];
    const heartbeat = heartbeatService(db, {
      beforeNativeRuntimeSelection: async () => {
        const [checkedOutIssue] = await db.select().from(issues).where(eq(issues.id, fixture.issueId));
        observedAtRuntimeSelection.push({
          checkoutRunId: checkedOutIssue?.checkoutRunId ?? null,
          status: checkedOutIssue?.status ?? null,
        });
        throw new Error("stop-before-native-runtime-selection");
      },
    });

    const run = await heartbeat.wakeup(fixture.agentId, {
      source: "on_demand",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: fixture.issueId, commentId: fixture.commentId },
      contextSnapshot: { issueId: fixture.issueId, wakeCommentId: fixture.commentId, wakeReason: "issue_assigned" },
    });
    expect(run).toBeTruthy();
    await heartbeat.drainActiveRunExecutions();

    expect(observedAtRuntimeSelection.length).toBeGreaterThanOrEqual(1);
    expect(observedAtRuntimeSelection[0]).toEqual({
      status: "in_progress",
      checkoutRunId: run!.id,
    });
  });
});
