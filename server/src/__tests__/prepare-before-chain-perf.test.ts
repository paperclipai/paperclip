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
import {
  applyConcurrentWorkspaceNoteToContext,
  executeParallelTaskAndEnvironmentPreparation,
} from "../services/heartbeat/environment-selection.js";
import { buildPaperclipWakePayload } from "../services/heartbeat/run-preparation.js";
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
      paperclipGrokChatOfferMarkdown: "Grok chat offer",
    };
    const note = "shared workspace is concurrently held by run r1 (issue ABC-1)";
    applyConcurrentWorkspaceNoteToContext(context, note);

    expect(context.paperclipTaskMarkdown).toBe(`task body\n${note}`);
    expect(context.paperclipTaskMarkdownAssignment).toBe(`assignment body\n${note}`);
    expect(context.paperclipTaskMarkdownCompact).toBe(`compact body\n${note}`);
    expect(context.paperclipTaskMarkdownAssignmentCompact).toBe(`compact assignment\n${note}`);
    expect(context.paperclipGrokChatOfferMarkdown).toBe(`Grok chat offer\n${note}`);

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

  it("overlaps task_context, ledger_scope, and environment_selection via controlled barriers and preserves the holder note", async () => {
    const context: Record<string, unknown> = {};
    let releaseTaskContext!: () => void;
    let releaseLedgerScope!: () => void;
    let releaseSelectWorkspace!: () => void;
    const taskContextBarrier = new Promise<void>((resolve) => {
      releaseTaskContext = resolve;
    });
    const ledgerScopeBarrier = new Promise<void>((resolve) => {
      releaseLedgerScope = resolve;
    });
    const selectWorkspaceBarrier = new Promise<void>((resolve) => {
      releaseSelectWorkspace = resolve;
    });

    const entered: string[] = [];
    const holderNote = "shared workspace is concurrently held by run holder-1 (issue ABC-1)";
    const checkAllEntered = () => {
      if (entered.length === 3) {
        releaseTaskContext();
        releaseLedgerScope();
        releaseSelectWorkspace();
      }
    };

    const result = await executeParallelTaskAndEnvironmentPreparation({
      context,
      prepareTaskContext: async () => {
        entered.push("task_context");
        checkAllEntered();
        await taskContextBarrier;
        context.paperclipTaskMarkdown = "fresh task markdown";
        context.paperclipTaskMarkdownAssignment = "fresh assignment markdown";
        context.paperclipTaskMarkdownCompact = "fresh compact markdown";
        context.paperclipTaskMarkdownAssignmentCompact = "fresh compact assignment";
        return { ok: true };
      },
      persistLedgerScope: async () => {
        entered.push("ledger_scope");
        checkAllEntered();
        await ledgerScopeBarrier;
        return { scope: "company" };
      },
      selectWorkspace: async () => {
        entered.push("environment_selection");
        checkAllEntered();
        await selectWorkspaceBarrier;
        return { concurrentWorkspaceNote: holderNote };
      },
    });

    expect(new Set(entered)).toEqual(new Set(["task_context", "ledger_scope", "environment_selection"]));
    expect(result.taskContext).toEqual({ ok: true });
    expect(result.ledgerScope).toEqual({ scope: "company" });
    expect(result.workspaceSelection.concurrentWorkspaceNote).toBe(holderNote);
    expect(context.paperclipTaskMarkdown).toBe(`fresh task markdown\n${holderNote}`);
    expect(context.paperclipTaskMarkdownAssignment).toBe(`fresh assignment markdown\n${holderNote}`);
    expect(context.paperclipTaskMarkdownCompact).toBe(`fresh compact markdown\n${holderNote}`);
    expect(context.paperclipTaskMarkdownAssignmentCompact).toBe(`fresh compact assignment\n${holderNote}`);
  });

  it("waits for pending sibling preparation branches to settle before rejecting on partial failure", async () => {
    const context: Record<string, unknown> = {};
    let releaseTaskContext!: () => void;
    let releaseLedgerScope!: () => void;
    const taskContextGate = new Promise<void>((resolve) => {
      releaseTaskContext = resolve;
    });
    const ledgerScopeGate = new Promise<void>((resolve) => {
      releaseLedgerScope = resolve;
    });
    let taskContextFinished = false;
    let ledgerScopeFinished = false;
    let rejectedEarly = false;

    const prepPromise = executeParallelTaskAndEnvironmentPreparation({
      context,
      prepareTaskContext: async () => {
        await taskContextGate;
        taskContextFinished = true;
        return { ok: true };
      },
      persistLedgerScope: async () => {
        await ledgerScopeGate;
        ledgerScopeFinished = true;
        return { scope: "company" };
      },
      selectWorkspace: async () => {
        throw new Error("workspace-selection-failed");
      },
    }).catch((error) => {
      if (!taskContextFinished || !ledgerScopeFinished) {
        rejectedEarly = true;
      }
      throw error;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(taskContextFinished).toBe(false);
    expect(ledgerScopeFinished).toBe(false);
    expect(rejectedEarly).toBe(false);

    releaseTaskContext();
    releaseLedgerScope();

    await expect(prepPromise).rejects.toThrow("workspace-selection-failed");
    expect(taskContextFinished).toBe(true);
    expect(ledgerScopeFinished).toBe(true);
    expect(rejectedEarly).toBe(false);
  });

  it("attaches async executionContinuation into buildPaperclipWakePayload before returning", async () => {
    const fixture = await seedFixture();
    const expectedContinuation = {
      version: 1,
      recentActions: ["verified answer"],
      interruptedRunGuidance: "resume from checkpoint",
    };
    let resolveContinuation!: (value: unknown) => void;
    const executionContinuationPromise = new Promise<unknown>((resolve) => {
      resolveContinuation = resolve;
    });

    const payloadPromise = buildPaperclipWakePayload({
      db,
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      runId: fixture.runId,
      contextSnapshot: {
        issueId: fixture.issueId,
        wakeCommentId: fixture.commentId,
        wakeReason: "issue_assigned",
      },
      executionContinuationPromise,
      issueSummary: {
        id: fixture.issueId,
        identifier: "PBC-1",
        title: "Prepare chain task",
        description: "Test description",
        status: "todo",
        priority: "medium",
        workMode: "task",
        projectId: null,
      },
    });

    await Promise.resolve();
    resolveContinuation(expectedContinuation);

    const payload = await payloadPromise;
    expect(payload).not.toBeNull();
    expect(payload?.executionContinuation).toEqual(expectedContinuation);
  });

  it("fails closed without mutating a cross-tenant issue when options.companyId does not match the issue company", async () => {
    const tenantA = await seedFixture();
    const tenantB = await seedFixture();
    await db
      .update(heartbeatRuns)
      .set({ status: "failed" })
      .where(eq(heartbeatRuns.id, tenantB.runId));
    await db
      .update(issues)
      .set({ checkoutRunId: tenantB.runId, executionRunId: tenantB.runId })
      .where(eq(issues.id, tenantB.issueId));

    const svc = issueService(db);
    await expect(
      svc.checkout(tenantB.issueId, tenantA.agentId, ["todo"], tenantA.runId, {
        companyId: tenantA.companyId,
      }),
    ).rejects.toThrow("Task not found");

    const [afterIssueB] = await db.select().from(issues).where(eq(issues.id, tenantB.issueId));
    expect(afterIssueB?.status).toBe("todo");
    expect(afterIssueB?.checkoutRunId).toBe(tenantB.runId);
    expect(afterIssueB?.executionRunId).toBe(tenantB.runId);
  });
});
