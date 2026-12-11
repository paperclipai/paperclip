import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { renderPaperclipWakePrompt } from "@paperclipai/adapter-utils/server-utils";
import type { AgentEnvConfig } from "@paperclipai/shared";
import {
  costEvents,
  agents,
  agentRuntimeState,
  authUsers,
  agentWakeupRequests,
  activityLog,
  caseHandoffs,
  cases,
  companies,
  createDb,
  documentRevisions,
  documents,
  environmentLeases,
  environments,
  heartbeatRuns,
  issueComments,
  issueInboxArchives,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  projects,
  projectWorkspaces,
  routines,
  workspaceOperations,
  issues,
  instanceSettings,
  projects,
  routineRuns,
  routines,
  routineTriggers,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { buildPaperclipWakePayload, heartbeatService } from "../services/heartbeat.js";
import { deliverReconciledExecutions, markExecutionReconciliation } from "../services/execution-recovery-resolution.js";
import { workspaceOperationService, isNativeWorkspaceFinalizationOperationActive } from "../services/workspace-operations.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { recoveryService } from "../services/recovery/service.js";
import { projectService } from "../services/projects.js";
import { issueService } from "../services/issues.js";
import { caseHandoffService } from "../services/case-handoffs.js";
import { environmentService } from "../services/environments.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { withNativeWorkspaceFinalizationOwnership } from "../services/native-runtime/native-workspace-finalization-ownership.js";
import { noticeMetadataReferencesRecoveryAction } from "../services/recovery/successful-run-handoff.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { CONVERSATION_CONTINUATION_POLICY } from "../services/conversation-continuation.js";
import { taskInterruptionPresentation } from "../services/task-interruption-presentation.js";
import * as claudeCliCapabilities from "../../../packages/adapters/claude-local/src/server/cli-capabilities.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function makeRecoveryActionRow(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-05-09T19:30:00.000Z");
  return {
    id: randomUUID(),
    companyId: "company-1",
    sourceIssueId: "source-1",
    recoveryIssueId: null,
    kind: "missing_disposition",
    status: "active",
    ownerType: "agent",
    ownerAgentId: "agent-1",
    ownerUserId: null,
    previousOwnerAgentId: null,
    returnOwnerAgentId: null,
    cause: "successful_run_missing_issue_disposition",
    fingerprint: "missing-disposition:fingerprint",
    evidence: {},
    nextAction: "Choose a valid issue disposition.",
    wakePolicy: null,
    monitorPolicy: null,
    attemptCount: 1,
    maxAttempts: null,
    timeoutAt: null,
    lastAttemptAt: now,
    outcome: null,
    resolutionNote: null,
    resolvedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

// Stranded-run fixtures began before anything the test later records.
const LATEST_RUN_TIMES = { startedAt: new Date(), createdAt: new Date() };

describe("issueRecoveryActionService", () => {
  it.each(["unrelated unique constraint", "other SQLSTATE", "cyclic cause"])("does not retry %s errors", async kind => {
    const constraint = "issue_recovery_actions_active_source_uq";
    const error: Error & { cause?: unknown } = new Error("Wrapped database failure");
    error.cause = kind === "unrelated unique constraint" ? { code: "23505", constraint_name: "other_unique_constraint" }
      : kind === "other SQLSTATE" ? { code: "23503", constraint_name: constraint } : error;
    const query = { from() { return this; }, innerJoin() { return this; }, where() { return this; }, orderBy() { return this; },
      limit() { return Promise.resolve([]); } };
    const fakeDb = {
      async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> { return fn(fakeDb); },
      execute: vi.fn(async () => [{ pendingPreparationContinuation: false }]),
      select: vi.fn(() => query),
      insert: vi.fn(() => ({ values: () => ({ returning: async () => { throw error; } }) })),
    };
    await expect(issueRecoveryActionService(fakeDb as never).upsertSourceScoped({ companyId: "company", sourceIssueId: "issue",
      kind: "missing_disposition", cause: "saved-debt", fingerprint: "same-source", nextAction: "Restore existing work." }))
      .rejects.toBe(error);
    expect(fakeDb.select).toHaveBeenCalledTimes(2);
    expect(fakeDb.insert).toHaveBeenCalledOnce();
  });
  it("does not reactivate an action resolved between the active read and update", async () => {
    const existingRow = makeRecoveryActionRow({ id: "existing-action", attemptCount: 1 });
    const createdRow = makeRecoveryActionRow({ id: "new-action", attemptCount: 1 });
    const selectResults = [[existingRow], []];

    const makeSelectQuery = (rows: unknown[]) => ({
      from() {
        return this;
      },
      innerJoin() {
        return this;
      },
      where() {
        return this;
      },
      orderBy() {
        return this;
      },
      limit() {
        return Promise.resolve(rows);
      },
    });

    const fakeDb = {
      async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> { return fn(fakeDb); },
      execute: vi.fn(async () => [{ pendingPreparationContinuation: false }]),
      select: vi.fn(() => makeSelectQuery(selectResults.shift() ?? [])),
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => []),
          })),
        })),
      })),
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          returning: vi.fn(async () => [createdRow]),
        })),
      })),
    };

    const result = await issueRecoveryActionService(fakeDb as never).upsertSourceScoped({
      companyId: "company-1",
      sourceIssueId: "source-1",
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: "agent-1",
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:fingerprint",
      nextAction: "Choose a valid issue disposition.",
    });

    expect(result).toMatchObject({ id: "new-action", status: "active" });
    expect(fakeDb.update).toHaveBeenCalledTimes(1);
    expect(fakeDb.insert).toHaveBeenCalledTimes(1);
  });
});

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue recovery action tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issue recovery actions", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let operationLogRoot: string;
  const priorOperationLogRoot = process.env.WORKSPACE_OPERATION_LOG_BASE_PATH;

  beforeAll(async () => {
    operationLogRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-recovery-operation-logs-"));
    process.env.WORKSPACE_OPERATION_LOG_BASE_PATH = operationLogRoot;
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-recovery-actions-");
    db = createDb(external ?? tempDb!.connectionString);
  }, 30_000);

  afterEach(async () => {
    await heartbeatService(db).drainActiveRunExecutions();
    await db.delete(caseHandoffs);
    await db.delete(cases);
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(workspaceOperations);
    await db.delete(issueThreadInteractions);
    vi.unstubAllEnvs();
    await db.delete(issueRecoveryActions);
    await db.delete(issueComments);
    await db.delete(environmentLeases);
    await db.delete(activityLog);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(instanceSettings);
    await db.delete(environments);
    await db.delete(issueInboxArchives);
    await db.delete(routineRuns);
    await db.delete(routineTriggers);
    await db.delete(routines);
    await db.delete(issues);
    await db.delete(routines);
    await db.delete(projects);
    await db.delete(agentRuntimeState);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
    if (priorOperationLogRoot === undefined) delete process.env.WORKSPACE_OPERATION_LOG_BASE_PATH;
    else process.env.WORKSPACE_OPERATION_LOG_BASE_PATH = priorOperationLogRoot;
    await fs.rm(operationLogRoot, { recursive: true, force: true });
  });

  async function seedCompany() {
    const companyId = randomUUID();
    const managerId = randomUUID();
    const coderId = randomUUID();
    const sourceIssueId = randomUUID();
    const prefix = `RA${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Recovery Co",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: managerId,
        companyId,
        name: "CTO",
        role: "cto",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: coderId,
        companyId,
        name: "Coder",
        role: "engineer",
        status: "idle",
        reportsTo: managerId,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Implement backend recovery",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: coderId,
      issueNumber: 1,
      identifier: `${prefix}-1`,
    });
    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    return { companyId, managerId, coderId, sourceIssueId, prefix, sourceIssue: sourceIssue! };
  }

  async function seedHeartbeatRun(input: {
    companyId: string;
    agentId: string;
    runId: string;
    issueId?: string;
    status?: string;
  }) {
    await db.insert(heartbeatRuns).values({
      id: input.runId,
      companyId: input.companyId,
      agentId: input.agentId,
      invocationSource: "manual",
      status: input.status ?? "running",
      startedAt: new Date("2026-05-13T18:00:00.000Z"),
      contextSnapshot: input.issueId ? { issueId: input.issueId } : undefined,
    });
  }

  function createApp(
    actor: any = { type: "board", source: "local_implicit" },
    opts: Parameters<typeof issueRoutes>[2] = {},
  ) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, opts));
    app.use(errorHandler);
    return app;
  }

  async function seedNativeFinalizationRecovery(status: string) {
    const fixture = await seedCompany();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: fixture.coderId,
      status,
      runtimeMode: "native",
      nativeIssueId: fixture.sourceIssueId,
      nativePhase: "finalizing",
      // Native coordinator retries resume this original run, without creating
      // the legacy scheduled_retry_reason projection.
      scheduledRetryReason: null,
      contextSnapshot: { issueId: fixture.sourceIssueId },
    });
    const svc = issueRecoveryActionService(db);
    await svc.upsertSourceScoped({
      companyId: fixture.companyId,
      sourceIssueId: fixture.sourceIssueId,
      kind: "active_run_watchdog",
      ownerType: "agent",
      ownerAgentId: fixture.coderId,
      cause: "native_finalization_invalid",
      fingerprint: `native:${runId}`,
      nextAction: "Finish the existing run.",
      wakePolicy: { kind: "resume_native_run", runId, notBefore: "2020-01-01T00:00:00Z" },
      maxAttempts: 3,
    });
    return { ...fixture, runId, svc };
  }

  it.each(["queued", "running"])("projects the exact %s native run without a legacy scheduled retry", async (status) => {
    const { companyId, sourceIssueId, runId, svc } = await seedNativeFinalizationRecovery(status);
    const expected = { runId, status, workspaceOperationId: null };
    expect((await svc.getActiveForIssue(companyId, sourceIssueId))?.nativeRunActivity).toEqual(expected);
    expect((await svc.listActiveForIssues(companyId, [sourceIssueId])).get(sourceIssueId)?.nativeRunActivity).toEqual(expected);
    const response = await request(createApp()).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(response.body.scheduledRetry).toBeNull();
    expect(response.body.activeRecoveryAction.nativeRunActivity).toEqual(expected);
  });

  it("projects an actual long-running export while its original heartbeat remains failed, then clears it", async () => {
    const { companyId, sourceIssueId, runId, svc } = await seedNativeFinalizationRecovery("failed");
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const work = workspaceOperationService(db).createRecorder({ companyId, issueId: sourceIssueId, heartbeatRunId: runId }).recordOperation({
      phase: "workspace_finalize", metadata: { owningService: "native_workspace_finalizer" },
      run: async () => { started(); await held; return { status: "succeeded" }; },
    });
    await entered;
    let operationId: string;
    try {
      const [operation] = await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, runId));
      operationId = operation!.id;
      // A slow callback remains live independently of elapsed wall-clock time.
      await db.update(workspaceOperations).set({ startedAt: new Date("2000-01-01T00:00:00Z") }).where(eq(workspaceOperations.id, operationId));
      const scope = { companyId, issueId: sourceIssueId, runId, operationId };
      expect(isNativeWorkspaceFinalizationOperationActive(scope)).toBe(true);
      expect(isNativeWorkspaceFinalizationOperationActive({ ...scope, companyId: randomUUID() })).toBe(false);
      expect((await svc.getActiveForIssue(companyId, sourceIssueId))?.nativeRunActivity).toEqual({
        runId, status: "running", workspaceOperationId: operationId,
      });
    } finally { release(); await work; }
    expect((await svc.getActiveForIssue(companyId, sourceIssueId))?.nativeRunActivity).toBeNull();
    // Even a stranded DB row cannot turn a joined callback back into activity.
    await db.update(workspaceOperations).set({ status: "running", finishedAt: null }).where(eq(workspaceOperations.id, operationId!));
    expect((await svc.getActiveForIssue(companyId, sourceIssueId))?.nativeRunActivity).toBeNull();
  });

  it("keeps the activity claim until a timed-out export callback actually joins", async () => {
    const { companyId, sourceIssueId, runId } = await seedNativeFinalizationRecovery("failed");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const work = workspaceOperationService(db).createRecorder({ companyId, issueId: sourceIssueId, heartbeatRunId: runId }).recordOperation({
      phase: "workspace_finalize", metadata: { owningService: "native_workspace_finalizer" }, timeoutMs: 10,
      run: async () => { await held; return { status: "succeeded" }; },
    });
    try {
      await expect(work).rejects.toThrow("exceeded");
      const [operation] = await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, runId));
      const scope = { companyId, issueId: sourceIssueId, runId, operationId: operation!.id };
      expect(isNativeWorkspaceFinalizationOperationActive(scope)).toBe(true);
      release();
      await held;
      await new Promise((resolve) => setImmediate(resolve));
      expect(isNativeWorkspaceFinalizationOperationActive(scope)).toBe(false);
    } finally { release(); }
  });

  it("does not treat an orphaned running export record as live after controller loss", async () => {
    const { companyId, sourceIssueId, runId, svc } = await seedNativeFinalizationRecovery("failed");
    await db.insert(workspaceOperations).values({
      companyId, issueId: sourceIssueId, heartbeatRunId: runId,
      phase: "workspace_finalize", status: "running",
      metadata: { owningService: "native_workspace_finalizer" },
    });
    expect((await svc.getActiveForIssue(companyId, sourceIssueId))?.nativeRunActivity).toBeNull();
  });

  it.each(["company", "issue", "legacy", "finished"])("rejects an apparently live run with the wrong %s authority", async (mismatch) => {
    const { companyId, sourceIssueId, runId, svc } = await seedNativeFinalizationRecovery("running");
    const other = await seedCompany();
    // Exercise service rejection of historical corruption behind the immutable binding trigger.
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.update(heartbeatRuns).set({
      ...(mismatch === "company" ? { companyId: other.companyId, agentId: other.coderId } : {}),
      ...(mismatch === "issue" ? { nativeIssueId: other.sourceIssueId } : {}),
      ...(mismatch === "legacy" ? { runtimeMode: "legacy" } : {}),
      ...(mismatch === "finished" ? { finishedAt: new Date() } : {}),
    }).where(eq(heartbeatRuns.id, runId));
    });
    expect((await svc.getActiveForIssue(companyId, sourceIssueId))?.nativeRunActivity).toBeNull();
  });

  it.each(["company", "issue", "run", "phase", "owner", "finished"])(
    "does not borrow native finalization activity with a different %s binding", async (mismatch) => {
      const { companyId, sourceIssueId, runId, svc } = await seedNativeFinalizationRecovery("failed");
      const other = await seedNativeFinalizationRecovery("running");
      await db.insert(workspaceOperations).values({
        companyId: mismatch === "company" ? other.companyId : companyId,
        issueId: mismatch === "issue" ? other.sourceIssueId : sourceIssueId,
        heartbeatRunId: mismatch === "run" ? other.runId : runId,
        phase: mismatch === "phase" ? "workspace_prepare" : "workspace_finalize",
        status: "running", finishedAt: mismatch === "finished" ? new Date() : null,
        metadata: { owningService: mismatch === "owner" ? "different_service" : "native_workspace_finalizer" },
      });
      expect((await svc.getActiveForIssue(companyId, sourceIssueId))?.nativeRunActivity).toBeNull();
      expect((await svc.listActiveForIssues(companyId, [sourceIssueId, other.sourceIssueId])).get(sourceIssueId)?.nativeRunActivity).toBeNull();
    },
  );

  it("converges two service instances after their real inserts compete for one active source", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const input = { companyId, sourceIssueId, kind: "stranded_assigned_issue" as const, ownerType: "agent" as const,
      ownerAgentId: managerId, cause: "stranded_assigned_issue", fingerprint: "concurrent-source",
      evidence: { sourceRunId: "concurrent-source-run" }, lastAttemptAt: new Date("2026-11-03T12:00:00Z"),
      nextAction: "Restore the existing execution path." };
    let release!: () => void, acquired!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { acquired = resolve; });
    const lock = db.transaction(async tx => {
      await tx.execute(sql`lock table issue_recovery_actions in share mode`);
      acquired(); await gate;
    });
    await locked;
    const outcomes = Promise.allSettled([issueRecoveryActionService(db).upsertSourceScoped(input),
      issueRecoveryActionService(db).upsertSourceScoped(input)]);
    try {
      await vi.waitFor(async () => {
        const [waiting] = await db.execute<{ count: number }>(sql`select count(*)::int as count from pg_stat_activity
          where datname = current_database() and state = 'active' and wait_event_type = 'Lock'
            and query like 'insert into "issue_recovery_actions"%'`);
        expect(waiting.count).toBe(2);
      }, { timeout: 5000, interval: 20 });
    } finally { release(); await lock; await outcomes; }
    const results = await outcomes;
    const active = await db.select().from(issueRecoveryActions).where(and(eq(issueRecoveryActions.companyId, companyId),
      eq(issueRecoveryActions.sourceIssueId, sourceIssueId), sql`${issueRecoveryActions.status} in ('active', 'escalated')`));
    expect(active).toHaveLength(1);
    expect(results.flatMap(result => result.status === "rejected" ? [{
      name: result.reason?.constructor?.name, code: result.reason?.code,
      causeName: result.reason?.cause?.constructor?.name, causeCode: result.reason?.cause?.code,
      causeConstraint: result.reason?.cause?.constraint_name,
    }] : [])).toEqual([]);
    expect(results.map(result => result.status === "fulfilled" ? result.value.id : null)).toEqual([active[0]!.id, active[0]!.id]);
    // The lost insert uses the existing upsert merge, just like a second sequential call.
    expect(active[0]).toMatchObject({
      status: "active", attemptCount: 2, maxAttempts: null, timeoutAt: null,
      ownerType: "agent", ownerAgentId: managerId, ownerUserId: null,
      evidence: input.evidence, lastAttemptAt: input.lastAttemptAt,
      nextAction: input.nextAction, wakePolicy: null, monitorPolicy: null,
    });
  });

  it("upserts one active source-scoped action per issue and keeps company scoping explicit", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);

    const first = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "recovery:fingerprint",
      evidence: { latestRunId: "run-1" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
    });
    const second = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "recovery:fingerprint",
      evidence: { latestRunId: "run-2" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
    });

    expect(second.id).toBe(first.id);
    expect(second.attemptCount).toBe(2);
    expect(second.evidence).toMatchObject({ latestRunId: "run-2" });
    expect(await svc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({ id: first.id });
    expect(await svc.getActiveForIssue(randomUUID(), sourceIssueId)).toBeNull();
  });

  it("enforces maxAttempts once and removes every automatic recovery path", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const base = {
      companyId,
      sourceIssueId,
      kind: "active_run_watchdog" as const,
      ownerType: "agent" as const,
      ownerAgentId: managerId,
      returnOwnerAgentId: managerId,
      cause: "process_lost",
      fingerprint: "run-process-lost",
      nextAction: "Resume the same run.",
      wakePolicy: { kind: "resume_native_run", runId: "run-1" },
      monitorPolicy: { kind: "watch_run", runId: "run-1" },
      maxAttempts: 3,
    };

    const first = await svc.upsertSourceScoped(base);
    const second = await svc.upsertSourceScoped(base);
    const exhausted = await svc.upsertSourceScoped(base);
    const replay = await svc.upsertSourceScoped(base);

    expect(first.attemptCount).toBe(1);
    expect(second.attemptCount).toBe(2);
    expect(exhausted).toMatchObject({
      id: first.id,
      status: "escalated",
      ownerType: "board",
      ownerAgentId: null,
      returnOwnerAgentId: managerId,
      attemptCount: 3,
      maxAttempts: 3,
      wakePolicy: null,
      monitorPolicy: null,
      outcome: "escalated",
      evidence: {
        recoveryBudget: {
          state: "exhausted",
          attemptsUsed: 3,
          maxAttempts: 3,
        },
      },
    });
    expect(replay).toEqual(exhausted);
  });

  it("preserves legacy recovery ownership when new evidence is folded into an active action", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const legacy = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "process_lost",
      fingerprint: "legacy-recovery",
      evidence: { latestRunId: "run-1" },
      nextAction: "Repair the execution path.",
      wakePolicy: { type: "bounded_recovery_owner", ownerAgentId: managerId, attempt: 1, maxAttempts: 5 },
      attemptCount: 1,
      maxAttempts: 5,
    });

    const updated = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "board",
      ownerAgentId: null,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "process_lost",
      fingerprint: "legacy-recovery",
      evidence: { latestRunId: "run-2" },
      evidenceOnCreate: { routingPolicy: "board_escalation_no_takeover_v1" },
      nextAction: "Board decision required.",
      wakePolicy: { type: "board_escalation" },
      preserveExistingOwner: true,
    });

    expect(updated).toMatchObject({
      id: legacy.id,
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      attemptCount: 2,
      maxAttempts: 5,
      nextAction: "Repair the execution path.",
      evidence: expect.objectContaining({ latestRunId: "run-2" }),
      wakePolicy: expect.objectContaining({ type: "bounded_recovery_owner" }),
    });
    expect(updated.evidence).not.toHaveProperty("routingPolicy");
  });

  it("escalates stranded assigned work into a source action instead of a recovery issue", async () => {
    const { companyId, coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "adapter failed",
      errorCode: "adapter_failed",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      ...LATEST_RUN_TIMES,
    } as const;

    const results = await Promise.all([
      recovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun,
        comment: "Automatic continuation recovery failed.",
      }),
      recovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun,
        comment: "Automatic continuation recovery failed.",
      }),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter((result) => result === null)).toHaveLength(1);

    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRows).toHaveLength(1);
    expect(actionRows[0]).toMatchObject({
      companyId,
      kind: "stranded_assigned_issue",
      status: "active",
      ownerType: "board",
      ownerAgentId: null,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "stranded_assigned_issue",
      attemptCount: 1,
      evidence: expect.objectContaining({
        routingPolicy: "board_escalation_no_takeover_v1",
      }),
    });

    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(updatedIssue).toMatchObject({
      status: "blocked",
    });
    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(0);
    expect(updatedIssue?.assigneeAgentId).toBe(coderId);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it.each(["done", "cancelled", "reassigned", "returned_to_todo"] as const)(
    "preserves a concurrent %s decision when stale stranded recovery waits for the issue lock",
    async (decision) => {
      const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
      const issuesSvc = issueService(db);
      const observed = (await issuesSvc.update(sourceIssue.id, { status: "todo" }))!;
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, coderId));
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });
      const operatorDb = createDb(external ?? tempDb!.connectionString, { maxConnections: 1 });
      const probeDb = createDb(external ?? tempDb!.connectionString, { maxConnections: 1 });
      let release!: () => void;
      let ready!: () => void;
      let holderPid = 0;
      const locked = new Promise<void>((resolve) => { ready = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const operator = operatorDb.transaction(async (tx) => {
        await tx.select({ id: issues.id }).from(issues)
          .where(eq(issues.id, observed.id)).for("update");
        holderPid = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!.pid;
        ready();
        await gate;
        if (decision === "returned_to_todo") {
          await issuesSvc.update(observed.id, { status: "in_progress" }, tx);
          return issuesSvc.update(observed.id, { status: "todo" }, tx);
        }
        return issuesSvc.update(observed.id, decision === "reassigned"
          ? { assigneeAgentId: managerId }
          : { status: decision }, tx);
      });
      await locked;
      const escalation = recovery.escalateStrandedAssignedIssue({
        issue: observed,
        previousStatus: "todo",
        latestRun: null,
        comment: "The original assignee is not invokable.",
      });
      let waiting = false;
      let winner: Awaited<typeof operator>;
      try {
        const deadline = Date.now() + 5_000;
        while (!waiting && Date.now() < deadline) {
          const [state] = await probeDb.execute<{ waiting: boolean }>(sql`
            select exists (select 1 from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'
                and ${holderPid} = any(pg_blocking_pids(pid))) as waiting
          `);
          waiting = state!.waiting;
          if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        release();
        winner = await operator;
      }
      const result = await escalation;
      expect(waiting, "recovery must contend with the actual operator row lock").toBe(true);
      expect(result).toBeNull();
      const [saved] = await db.select().from(issues).where(eq(issues.id, observed.id));
      const { claimTokenHash: _claimTokenHash, ...savedIssue } = saved!;
      expect(winner).not.toHaveProperty("claimTokenHash");
      expect(winner).toMatchObject(savedIssue);
      expect(saved).toMatchObject({
        status: decision === "done" || decision === "cancelled" ? decision : "todo",
        assigneeAgentId: decision === "reassigned" ? managerId : coderId,
      });
      expect(await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, observed.id))).toEqual([]);
      expect(await db.select().from(issueComments)
        .where(eq(issueComments.issueId, observed.id))).toEqual([]);
      expect(await db.select().from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.companyId, companyId))).toEqual([]);
      expect(await db.select().from(activityLog)
        .where(eq(activityLog.entityId, observed.id))).toEqual([]);
      expect(enqueueWakeup).not.toHaveBeenCalled();
    },
  );

  it("escalates an unchanged paused-assignee snapshot and publishes its committed notice", async () => {
    const { companyId, coderId, sourceIssue } = await seedCompany();
    const observed = (await issueService(db).update(sourceIssue.id, { status: "todo" }))!;
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, coderId));
    const enqueueWakeup = vi.fn(async () => null);
    const result = await recoveryService(db, { enqueueWakeup }).reconcileStrandedAssignedIssues();
    expect(result).toMatchObject({ escalated: 1, issueIds: [observed.id] });
    expect(await db.select().from(issues).where(eq(issues.id, observed.id)))
      .toMatchObject([{ status: "blocked", assigneeAgentId: coderId }]);
    expect(await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, observed.id)))
      .toMatchObject([{ status: "active", previousOwnerAgentId: coderId }]);
    expect(await db.select().from(issueComments)
      .where(eq(issueComments.issueId, observed.id))).toHaveLength(1);
    expect(await db.select().from(activityLog)
      .where(eq(activityLog.entityId, observed.id)))
      .toMatchObject([{ details: expect.objectContaining({ status: "blocked" }) }]);
    expect(await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.companyId, companyId))).toEqual([]);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it.each(["awaiting_release", "pending_dispatch"] as const)("preserves an accepted %s agent transfer at both recovery boundaries", async state => {
    const { companyId, coderId, managerId, sourceIssue } = await seedCompany();
    await instanceSettingsService(db).updateExperimental({ enableCases: true });
    if (state === "awaiting_release") {
      const runId = randomUUID();
      await seedHeartbeatRun({ companyId, agentId: coderId, runId, issueId: sourceIssue.id, status: "failed" });
      await db.update(issues).set({ executionRunId: runId, checkoutRunId: runId })
        .where(eq(issues.id, sourceIssue.id));
    }
    const [observed] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, coderId));
    const toAgentId = state === "awaiting_release" ? managerId : coderId;
    const receipt = await caseHandoffService(db).handoff(companyId,
      { type: "board", source: "local_implicit" }, {
        idempotencyKey: randomUUID(),
        case: { create: { caseType: "work", title: "Continue accepted work" } },
        bindIssueId: observed!.id,
        expectedIssueStatusVersion: observed!.statusVersion,
        toAgentId,
        phase: "verification",
        instructions: "Verify the saved work after the source execution settles.",
        workflow_document_text: "Implementation → verification → done.",
      });
    expect(receipt.state).toBe(state);
    const [pending] = await db.select().from(issues).where(eq(issues.id, observed!.id));
    if (state === "awaiting_release") expect(pending).toMatchObject({
      status: observed!.status,
      statusVersion: observed!.statusVersion,
      lastStatusDecisionId: observed!.lastStatusDecisionId,
      assigneeAgentId: observed!.assigneeAgentId,
      executionRunId: observed!.executionRunId,
      checkoutRunId: observed!.checkoutRunId,
    });
    else expect(pending).toMatchObject({ status: "todo", assigneeAgentId: coderId });
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, pending!.id));
    const activities = await db.select().from(activityLog).where(eq(activityLog.companyId, companyId)).orderBy(activityLog.id);
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    // A fresh issue snapshot alone cannot identify the ledger's successor.
    // The locked mutation boundary must consult the accepted handoff too.
    expect(await recovery.escalateStrandedAssignedIssue({
      issue: pending!, previousStatus: state === "awaiting_release" ? "in_progress" : "todo", latestRun: null,
      comment: "The original assignee is not invokable.",
    })).toBeNull();
    expect(await recovery.reconcileStrandedAssignedIssues()).toMatchObject({ escalated: 0, issueIds: [] });
    expect(await db.select().from(issues).where(eq(issues.id, pending!.id))).toEqual([pending]);
    expect(await db.select().from(caseHandoffs).where(eq(caseHandoffs.id, receipt.handoffId)))
      .toMatchObject([{ state, toAgentId }]);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, pending!.id))).toEqual(comments);
    expect(await db.select().from(activityLog).where(eq(activityLog.companyId, companyId)).orderBy(activityLog.id)).toEqual(activities);
    expect(await db.select().from(issueRecoveryActions)).toEqual([]);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId))).toEqual([]);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it.each([false, true])("settles escalation on a one-connection pool (legacy recovery issue: %s)", async (legacyRecoveryIssue) => {
    const { sourceIssue } = await seedCompany();
    if (legacyRecoveryIssue) {
      await db.update(issues).set({ originKind: "stranded_issue_recovery", originId: sourceIssue.id })
        .where(eq(issues.id, sourceIssue.id));
    }
    const [observed] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    const singleConnectionDb = createDb(external ?? tempDb!.connectionString, { maxConnections: 1 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = recoveryService(singleConnectionDb, { enqueueWakeup: async () => null })
        .escalateStrandedAssignedIssue({ issue: observed!, previousStatus: "in_progress", latestRun: null });
      const result = await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("escalation borrowed its own exhausted connection pool")), 2_000);
        }),
      ]);
      expect(result).toMatchObject({ id: observed!.id, status: "blocked" });
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, observed!.id))).toHaveLength(1);
      expect(await db.select().from(activityLog).where(eq(activityLog.entityId, observed!.id))).toHaveLength(1);
    } finally {
      clearTimeout(timer);
      await singleConnectionDb.$client.end({ timeout: 0 });
    }
  });

  // Back a routine_execution issue with a real routine + schedule trigger so the
  // recovery guard can confirm whether it will fire again. `routine` selects the
  // firing cadence: "recurring" seeds an enabled cron schedule on an active
  // routine (a re-fire is guaranteed, so a dead firing is safe to cancel);
  // "one_shot" seeds a disabled trigger (no re-fire, so recovery must block);
  // "none" leaves the origin dangling (deleted routine — must also block).
  // `projectPaused` and `activityGatePolicy` reproduce the scheduler's own
  // suppression gates: the trigger is enabled and due, but `tickScheduledTriggers`
  // records a suppressed run instead of dispatching one, so there is no
  // replacement firing and recovery must block rather than cancel.
  async function seedRoutineExecutionIssue(input: {
    companyId: string;
    assigneeAgentId: string;
    prefix: string;
    issueNumber: number;
    status?: string;
    withExecutionRun?: boolean;
    routine?: "recurring" | "one_shot" | "none";
    // Source of THIS firing (the routineRuns row the issue's originRunId points
    // at). Only "schedule" firings recur; "manual"/"api"/"webhook" are one-shot.
    firingSource?: "schedule" | "manual" | "api" | "webhook";
    projectPaused?: boolean;
    activityGatePolicy?: "always" | "require_external_activity";
    concurrencyPolicy?: "always_enqueue" | "coalesce_if_active" | "skip_if_active";
  }) {
    const issueId = randomUUID();
    const originId = randomUUID();
    const routineMode = input.routine ?? "recurring";
    const firingSource = input.firingSource ?? "schedule";
    let originRunId: string | null = null;
    if (routineMode !== "none") {
      let projectId: string | null = null;
      if (input.projectPaused !== undefined) {
        projectId = randomUUID();
        await db.insert(projects).values({
          id: projectId,
          companyId: input.companyId,
          name: "Digest project",
          pausedAt: input.projectPaused ? new Date("2026-05-01T00:00:00.000Z") : null,
        });
      }
      await db.insert(routines).values({
        id: originId,
        companyId: input.companyId,
        projectId,
        title: "Nightly recurring digest",
        status: "active",
        priority: "medium",
        assigneeAgentId: input.assigneeAgentId,
        ...(input.activityGatePolicy ? { activityGatePolicy: input.activityGatePolicy } : {}),
        ...(input.concurrencyPolicy ? { concurrencyPolicy: input.concurrencyPolicy } : {}),
      });
      await db.insert(routineTriggers).values({
        companyId: input.companyId,
        routineId: originId,
        kind: "schedule",
        enabled: routineMode === "recurring",
        cronExpression: "0 3 * * *",
        timezone: "UTC",
        nextRunAt: new Date("2099-01-01T03:00:00.000Z"),
      });
      originRunId = randomUUID();
      await db.insert(routineRuns).values({
        id: originRunId,
        companyId: input.companyId,
        routineId: originId,
        source: firingSource,
        status: "issue_created",
      });
    }
    let executionRunId: string | null = null;
    if (input.withExecutionRun) {
      executionRunId = randomUUID();
      await seedHeartbeatRun({
        companyId: input.companyId,
        agentId: input.assigneeAgentId,
        runId: executionRunId,
        issueId,
        status: "failed",
      });
    }
    await db.insert(issues).values({
      id: issueId,
      companyId: input.companyId,
      title: "Nightly recurring digest",
      status: input.status ?? "in_progress",
      priority: "medium",
      assigneeAgentId: input.assigneeAgentId,
      issueNumber: input.issueNumber,
      identifier: `${input.prefix}-${input.issueNumber}`,
      originKind: "routine_execution",
      originId,
      originRunId,
      originFingerprint: `routine_execution:${originId}`,
      executionRunId,
      executionLockedAt: executionRunId ? new Date() : null,
    });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    return issue!;
  }

  it("cancels a dead routine_execution firing instead of leaving a blocked zombie (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 900,
      withExecutionRun: true,
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    expect(result?.status).toBe("cancelled");
    const [updated] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    // Not a zombie: terminal `cancelled`, and the open-routine execution lock is
    // released so the next scheduled firing can create a fresh execution issue.
    expect(updated?.status).toBe("cancelled");
    expect(updated?.executionRunId).toBeNull();
    expect(updated?.checkoutRunId).toBeNull();

    // No board escalation action and no owner wake for a disposable artifact.
    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, routineIssue.id));
    expect(actionRows).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("cancelled this recurring-run artifact");
  });

  it("takes the routine lock before the issue lock so it cannot deadlock with scheduled dispatch (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 910,
      withExecutionRun: true,
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const dispatchDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    const probeDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    let release!: () => void;
    let ready!: () => void;
    let holderPid = 0;
    const locked = new Promise<void>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // Stands in for `dispatchRoutineRun`, which holds the routine row while it
    // goes on to wait for the company privacy-tree lock.
    const dispatch = dispatchDb.transaction(async (tx) => {
      await tx.select({ id: routines.id }).from(routines)
        .where(eq(routines.id, routineIssue.originId!)).for("update");
      holderPid = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!.pid;
      ready();
      await gate;
    });
    await locked;
    const escalation = recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });
    try {
      let waiting = false;
      const deadline = Date.now() + 5_000;
      while (!waiting && Date.now() < deadline) {
        const [state] = await probeDb.execute<{ waiting: boolean }>(sql`
          select exists (select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and ${holderPid} = any(pg_blocking_pids(pid))) as waiting
        `);
        waiting = state!.waiting;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      // While recovery waits on the routine it must not hold the issue row,
      // otherwise child creation (privacy-tree lock, then the issue row) closes
      // the cycle with the dispatch above.
      const issueRowFree = await probeDb.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '200ms'`);
        try {
          await tx.select({ id: issues.id }).from(issues)
            .where(eq(issues.id, routineIssue.id)).for("update", { noWait: true });
          return true;
        } catch {
          return false;
        }
      }).catch(() => false);
      expect(issueRowFree).toBe(true);
      // Dispatch creates its issue in a separate transaction that must update
      // companies.issueCounter before releasing the routine. Recovery must not
      // hold the company row while waiting for that routine.
      const companyRowFree = await probeDb.transaction(async (tx) => {
        await tx.select({ id: companies.id }).from(companies)
          .where(eq(companies.id, companyId)).for("update", { noWait: true });
        return true;
      }).catch(() => false);
      expect(companyRowFree).toBe(true);
    } finally {
      release();
      await dispatch;
    }
    const result = await escalation;
    expect(result?.status).toBe("cancelled");
  });

  it("serializes recovery with child creation before locking the company counter (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    const routineIssue = await seedRoutineExecutionIssue({
      companyId, assigneeAgentId: coderId, prefix, issueNumber: 916, withExecutionRun: true,
    });
    const childDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    const probeDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    let ready!: () => void;
    let release!: () => void;
    let holderPid = 0;
    let allowChildCreation = false;
    const locked = new Promise<void>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // Pause at createChild's parent lock, before create updates issueCounter.
    const childCreation = childDb.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${companyId}`}, 0))`);
      await tx.select({ id: issues.id }).from(issues)
        .where(eq(issues.id, routineIssue.id)).for("update");
      holderPid = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!.pid;
      ready();
      await gate;
      if (!allowChildCreation) return null;
      return issueService(tx as unknown as ReturnType<typeof createDb>).createChild(routineIssue.id, {
        title: "Concurrent recovery blocker", status: "todo", priority: "medium", blockParentUntilDone: true,
      });
    });
    await locked;
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const escalation = recovery.escalateStrandedAssignedIssue({
      issue: routineIssue, previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(), agentId: coderId, status: "failed", error: "adapter connection refused",
        errorCode: "adapter_failed", contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup", ...LATEST_RUN_TIMES,
      } as const,
    });
    void escalation.catch(() => {});
    let child: Awaited<typeof childCreation> = null;
    try {
      await vi.waitFor(async () => {
        const [state] = await probeDb.execute<{ waiting: boolean }>(sql`
          select exists (select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and ${holderPid} = any(pg_blocking_pids(pid))) as waiting
        `);
        expect(state!.waiting).toBe(true);
      }, { timeout: 5_000, interval: 20 });
      const companyRowFree = await probeDb.transaction(async (tx) => {
        await tx.select({ id: companies.id }).from(companies)
          .where(eq(companies.id, companyId)).for("update", { noWait: true });
        return true;
      }).catch(() => false);
      expect(companyRowFree).toBe(true);
      allowChildCreation = true;
    } finally {
      release();
      child = await childCreation;
      await escalation;
    }
    expect(child?.parentBlockerAdded).toBe(true);
    const [parent] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    expect(parent?.status).not.toBe("cancelled");
    const blockers = await db.select().from(issueRelations).where(and(
      eq(issueRelations.relatedIssueId, routineIssue.id), eq(issueRelations.type, "blocks"),
    ));
    expect(blockers.map((relation) => relation.issueId)).toEqual([child!.issue.id]);
  });

  it("retries routine recovery after company lock contention instead of dropping the candidate", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    const routineIssue = await seedRoutineExecutionIssue({
      companyId, assigneeAgentId: coderId, prefix, issueNumber: 915, withExecutionRun: true,
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const input = {
      issue: routineIssue,
      previousStatus: "in_progress" as const,
      latestRun: {
        id: randomUUID(), agentId: coderId, status: "failed",
        error: "adapter connection refused", errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    };
    const editorDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    await editorDb.transaction(async (tx) => {
      await tx.select({ id: companies.id }).from(companies)
        .where(eq(companies.id, companyId)).for("update");
      // A rejected check remains in the recovery worker's retry queue; null
      // would remove it without a future deadline or notification.
      await expect(recovery.escalateStrandedAssignedIssue(input)).rejects.toThrow(
        "Routine recovery deferred: company row is locked",
      );
      const [preserved] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
      expect(preserved?.status).toBe("in_progress");
      expect(preserved?.executionRunId).toBe(routineIssue.executionRunId);
    });
    const result = await recovery.escalateStrandedAssignedIssue(input);
    expect(result?.status).toBe("cancelled");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments).toHaveLength(1);
  });

  it("takes the project lock before the issue lock so it cannot deadlock with a project edit (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 911,
      withExecutionRun: true,
      projectPaused: false,
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const dispatchDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    const probeDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    let release!: () => void;
    let ready!: () => void;
    let holderPid = 0;
    let editVisibility = false;
    const locked = new Promise<void>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const [routineRow] = await db.select({ projectId: routines.projectId }).from(routines)
      .where(eq(routines.id, routineIssue.originId!));
    expect(routineRow?.projectId).toBeTruthy();
    // Stands in for a project edit, which holds the project row while it goes
    // on to rewrite the project's issues.
    const dispatch = dispatchDb.transaction(async (tx) => {
      await tx.select({ id: projects.id }).from(projects)
        .where(eq(projects.id, routineRow!.projectId!)).for("update");
      holderPid = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!.pid;
      ready();
      await gate;
      if (editVisibility) {
        await projectService(tx as unknown as ReturnType<typeof createDb>).update(routineRow!.projectId!, {
          visibility: "private",
        });
      }
    });
    await locked;
    const escalation = recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });
    try {
      let waiting = false;
      const deadline = Date.now() + 5_000;
      while (!waiting && Date.now() < deadline) {
        const [state] = await probeDb.execute<{ waiting: boolean }>(sql`
          select exists (select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and ${holderPid} = any(pg_blocking_pids(pid))) as waiting
        `);
        waiting = state!.waiting;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      // While recovery waits on the project it must not hold the issue row,
      // otherwise the project edit (project row, then its issues) closes the
      // cycle with recovery.
      const issueRowFree = await probeDb.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '200ms'`);
        try {
          await tx.select({ id: issues.id }).from(issues)
            .where(eq(issues.id, routineIssue.id)).for("update", { noWait: true });
          return true;
        } catch {
          return false;
        }
      }).catch(() => false);
      expect(issueRowFree).toBe(true);
      const privacyTreeFree = await probeDb.transaction(async (tx) => {
        const [state] = await tx.execute<{ free: boolean }>(sql`
          select pg_try_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${companyId}`}, 0)) as free
        `);
        return state!.free;
      });
      expect(privacyTreeFree).toBe(true);
      editVisibility = true;
    } finally {
      release();
      await dispatch;
    }
    const result = await escalation;
    expect(result?.status).toBe("cancelled");
    const [project] = await db.select().from(projects).where(eq(projects.id, routineRow!.projectId!));
    expect(project?.visibility).toBe("private");
  });

  it("cancels a dead routine_execution firing that left a pending native question (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 905,
      withExecutionRun: true,
    });
    const runId = routineIssue.executionRunId!;
    const questionSet = {
      schema: "paperclip.question_set.v1",
      title: "Digest scope",
      questions: [{
        id: "scope",
        prompt: "Include archived items?",
        required: true,
        answerMode: "single_select",
        options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      }],
    };
    const [question] = await db.insert(issueThreadInteractions).values({
      companyId,
      issueId: routineIssue.id,
      sourceRunId: runId,
      createdByAgentId: coderId,
      kind: "ask_user_questions",
      status: "pending",
      continuationPolicy: "none",
      idempotencyKey: `paperclip-runner-question:${runId}:request`,
      payload: {
        version: 1,
        questions: [{
          id: "scope",
          prompt: "Include archived items?",
          selectionMode: "single",
          required: true,
          options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
        }],
        runtimeRequestId: "request",
        supersedeOnUserComment: false,
        questionSet: questionSet as never,
      },
    }).returning();
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: runId,
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    // The terminal update queues the native-question cancellation for after
    // commit instead of throwing and rolling the cancellation back.
    expect(result?.status).toBe("cancelled");
    const [updated] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    expect(updated?.status).toBe("cancelled");
    const [interaction] = await db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, question!.id));
    expect(interaction?.status).not.toBe("pending");
  });

  it("still blocks a routine_execution firing that has a real first-class blocker (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 901,
    });
    // A genuine blocker means the blockers-resolved auto-wake can fire, so this
    // is not a zombie and must keep blocking rather than being cancelled.
    const blockerId = randomUUID();
    await db.insert(issues).values({
      id: blockerId,
      companyId,
      title: "Upstream dependency",
      status: "in_progress",
      priority: "medium",
      issueNumber: 902,
      identifier: `${prefix}-902`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: routineIssue.id,
      type: "blocks",
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter failed",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    const [updated] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    expect(updated?.status).toBe("blocked");
    const relations = await db
      .select({ blockerIssueId: issueRelations.issueId })
      .from(issueRelations)
      .where(and(eq(issueRelations.relatedIssueId, routineIssue.id), eq(issueRelations.type, "blocks")));
    expect(relations).toEqual([{ blockerIssueId: blockerId }]);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments.every((comment) => !comment.body?.includes("cancelled this recurring-run artifact"))).toBe(true);
  });

  it("blocks a worktree routine firing when automatic execution is not armed (GH #9201)", async () => {
    vi.stubEnv("PAPERCLIP_IN_WORKTREE", "true");
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "recovery-worktree-test");
    const { companyId, coderId, prefix } = await seedCompany();
    await instanceSettingsService(db).updateExperimental({ enableWorktreeRunExecution: false });
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 909,
      withExecutionRun: true,
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    expect(result?.status).toBe("blocked");
    const [updated] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    expect(updated?.status).toBe("blocked");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments.every((comment) => !comment.body?.includes("cancelled this recurring-run artifact"))).toBe(true);
  });

  it("cancels a worktree routine firing when transactional activation is armed (GH #9201)", async () => {
    vi.stubEnv("PAPERCLIP_IN_WORKTREE", "true");
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "recovery-worktree-test");
    const { companyId, coderId, prefix } = await seedCompany();
    await instanceSettingsService(db).updateExperimental({ enableWorktreeRunExecution: true });
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 910,
      withExecutionRun: true,
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    expect(result?.status).toBe("cancelled");
    const [updated] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    expect(updated?.status).toBe("cancelled");
  });

  it("blocks a one-shot routine_execution firing that will not fire again instead of cancelling (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    // A disabled schedule trigger means no replacement firing is scheduled, so
    // cancelling would lose the work with no re-drive. Recovery must fall back to
    // the pre-existing block path rather than silently dropping the firing.
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 903,
      withExecutionRun: true,
      routine: "one_shot",
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    expect(result?.status).toBe("blocked");
    const [updated] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    expect(updated?.status).toBe("blocked");
    // It fell through to the board-escalation path, not the cancel path.
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments.every((comment) => !comment.body?.includes("cancelled this recurring-run artifact"))).toBe(true);
  });

  it("blocks a routine_execution firing whose schedule trigger is archived instead of cancelling (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    // The scheduler skips archived triggers, so a trigger that keeps its
    // schedule fields after archiving still never fires a replacement.
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 913,
      withExecutionRun: true,
    });
    await db.update(routineTriggers).set({ archived: true }).where(eq(routineTriggers.companyId, companyId));
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    expect(result?.status).toBe("blocked");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments.every((comment) => !comment.body?.includes("cancelled this recurring-run artifact"))).toBe(true);
  });

  it("blocks a routine_execution firing whose company is paused instead of cancelling (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    // A valid schedule cannot replace this firing while its company is paused.
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 914,
      withExecutionRun: true,
    });
    await db.update(companies).set({ status: "paused" }).where(eq(companies.id, companyId));
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    expect(result?.status).toBe("blocked");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments.every((comment) => !comment.body?.includes("cancelled this recurring-run artifact"))).toBe(true);
  });

  it("blocks a routine_execution firing whose project is paused instead of cancelling (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    // The trigger is enabled and due, but a paused project makes `tickScheduledTriggers`
    // claim the tick and record a suppressed run instead of dispatching one. There is
    // no replacement firing, so cancelling here would discard the work outright.
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 905,
      withExecutionRun: true,
      projectPaused: true,
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    expect(result?.status).toBe("blocked");
    const [updated] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    expect(updated?.status).toBe("blocked");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments.every((comment) => !comment.body?.includes("cancelled this recurring-run artifact"))).toBe(true);
  });

  it("blocks a routine_execution firing gated on external activity instead of cancelling (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    // A `require_external_activity` routine only dispatches when its gate sees fresh
    // external activity; a quiet window suppresses the firing with no replacement, so a
    // re-fire cannot be promised and recovery must keep the block path.
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 906,
      withExecutionRun: true,
      activityGatePolicy: "require_external_activity",
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    expect(result?.status).toBe("blocked");
    const [updated] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    expect(updated?.status).toBe("blocked");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments.every((comment) => !comment.body?.includes("cancelled this recurring-run artifact"))).toBe(true);
  });

  it("blocks a skip_if_active routine firing whose replacement is not guaranteed (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 911,
      withExecutionRun: true,
      concurrencyPolicy: "skip_if_active",
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    expect(result?.status).toBe("blocked");
    const [updated] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    expect(updated?.status).toBe("blocked");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments.every((comment) => !comment.body?.includes("cancelled this recurring-run artifact"))).toBe(true);
  });

  it("blocks a routine_execution firing whose routine default agent was terminated instead of cancelling (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 912,
      withExecutionRun: true,
    });
    // The schedule still fires, but `dispatchRoutineRun` refuses a terminated
    // default agent, so no replacement execution issue would ever be created.
    const terminatedAgentId = randomUUID();
    await db.insert(agents).values({
      id: terminatedAgentId,
      companyId,
      name: "Former digest owner",
      role: "engineer",
      status: "terminated",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.update(routines).set({ assigneeAgentId: terminatedAgentId }).where(eq(routines.id, routineIssue.originId!));
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    expect(result?.status).toBe("blocked");
    const [updated] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    expect(updated?.status).toBe("blocked");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments.every((comment) => !comment.body?.includes("cancelled this recurring-run artifact"))).toBe(true);
  });

  it("still cancels a dead routine_execution firing when its project is live (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    // The project gate only suppresses while the project is paused: an unpaused
    // project must not cost the firing its cancel path.
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 907,
      withExecutionRun: true,
      projectPaused: false,
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    expect(result?.status).toBe("cancelled");
  });

  it.each(["status", "checkoutRunId", "executionRunId"] as const)("preserves a routine_execution %s that changed after recovery read it (GH #9201)", async (field) => {
    const { companyId, coderId, prefix } = await seedCompany();
    // The cancelling transaction locks the issue and compares its status against the
    // status recovery observed. A stale snapshot must neither cancel the firing nor
    // fall through and resurrect a completed issue as blocked.
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 908,
      withExecutionRun: true,
    });
    const newRunId = randomUUID();
    if (field !== "status") {
      await seedHeartbeatRun({ companyId, agentId: coderId, runId: newRunId, issueId: routineIssue.id, status: "running" });
    }
    const changed = field === "status" ? { status: "done" } : { [field]: newRunId };
    await db.update(issues).set(changed).where(eq(issues.id, routineIssue.id));
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      // Stale: recovery read `in_progress`, the row has since reached `done`.
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    // The upstream escalation guard rejects the stale observation before the
    // routine-specific path runs. A null result means no recovery write occurred.
    expect(result).toBeNull();
    const [updated] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    expect(updated).toMatchObject(changed);
    const actions = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, routineIssue.id));
    expect(actions).toHaveLength(0);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments.every((comment) => !comment.body?.includes("cancelled this recurring-run artifact"))).toBe(true);
  });

  it("blocks a routine_execution firing whose routine no longer exists instead of cancelling (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    // Origin points at a deleted routine: with no routine row we cannot confirm a
    // re-fire, so recovery conservatively blocks rather than cancels.
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 904,
      withExecutionRun: true,
      routine: "none",
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    expect(result?.status).toBe("blocked");
  });

  it("blocks a manual firing even when its routine also owns an enabled schedule trigger (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    // The routine recurs (an enabled schedule trigger), but THIS firing came from
    // a manual/api/webhook source — a one-shot. The schedule fires its own
    // separate work and is not a replacement for this firing, so cancelling it
    // would silently discard the one-shot work. Recovery must block, not cancel.
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 905,
      withExecutionRun: true,
      routine: "recurring",
      firingSource: "manual",
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    expect(result?.status).toBe("blocked");
    const [updated] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    expect(updated?.status).toBe("blocked");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments.every((comment) => !comment.body?.includes("cancelled this recurring-run artifact"))).toBe(true);
  });

  it("blocks a recurring routine_execution firing whose project is paused instead of cancelling (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    // The routine recurs (enabled schedule trigger), but its project is paused.
    // The scheduler suppresses the firing while the project is paused — it
    // claims the tick and records a suppressed run but creates NO replacement
    // firing. Cancelling would therefore lose the work with no re-drive, so
    // recovery must fall through to the block path.
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 906,
      withExecutionRun: true,
      routine: "recurring",
      projectPaused: true,
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.escalateStrandedAssignedIssue({
      issue: routineIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter connection refused",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      } as const,
    });

    expect(result?.status).toBe("blocked");
    const [updated] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    expect(updated?.status).toBe("blocked");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments.every((comment) => !comment.body?.includes("cancelled this recurring-run artifact"))).toBe(true);
  });

  it("blocks a recurring routine_execution firing suppressed by the worktree run-execution cutoff instead of cancelling (GH #9201)", async () => {
    const { companyId, coderId, prefix } = await seedCompany();
    // The routine recurs, but the instance is a worktree runtime whose
    // run-execution activation is unarmed (no cutoff persisted). The scheduler's
    // `getAutomaticRoutineDispatchEligibility` gate then suppresses every
    // firing, so there is no replacement and recovery must block, not cancel.
    const routineIssue = await seedRoutineExecutionIssue({
      companyId,
      assigneeAgentId: coderId,
      prefix,
      issueNumber: 907,
      withExecutionRun: true,
      routine: "recurring",
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const previousInWorktree = process.env.PAPERCLIP_IN_WORKTREE;
    process.env.PAPERCLIP_IN_WORKTREE = "1";
    let result;
    try {
      result = await recovery.escalateStrandedAssignedIssue({
        issue: routineIssue,
        previousStatus: "in_progress",
        latestRun: {
          id: randomUUID(),
          agentId: coderId,
          status: "failed",
          error: "adapter connection refused",
          errorCode: "adapter_failed",
          contextSnapshot: { retryReason: "issue_continuation_needed" },
          livenessState: "needs_followup",
          ...LATEST_RUN_TIMES,
        } as const,
      });
    } finally {
      if (previousInWorktree === undefined) {
        delete process.env.PAPERCLIP_IN_WORKTREE;
      } else {
        process.env.PAPERCLIP_IN_WORKTREE = previousInWorktree;
      }
    }

    expect(result?.status).toBe("blocked");
    const [updated] = await db.select().from(issues).where(eq(issues.id, routineIssue.id));
    expect(updated?.status).toBe("blocked");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, routineIssue.id));
    expect(comments.every((comment) => !comment.body?.includes("cancelled this recurring-run artifact"))).toBe(true);
  });

  // Model the production payload: `requestedRef` keeps the operator spelling,
  // and the fingerprint carries the canonical remote ref. Two equivalent
  // spellings of one remote branch share `identityRef`, so they share one
  // fingerprint. A different branch gets a different `identityRef`.
  const makeUnresolvedBaseRefRun = (agentId: string, issueId: string) =>
    (requestedRef: string, identityRef: string) =>
      ({
        id: randomUUID(),
        agentId,
        status: "failed",
        error: `Configured workspace base ref "${requestedRef}" did not resolve to a commit on origin after an authenticated fetch.`,
        errorCode: "configuration_incomplete",
        contextSnapshot: { issueId },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
        resultJson: {
          configurationIncomplete: {
            reason: "workspace_base_ref_unresolved",
            requestedRef,
            attemptedRefs: [identityRef],
            fingerprint: `workspace_base_ref:${identityRef}`,
          },
        },
      }) as const;

  it("bounds configuration-incomplete recovery by the unresolved base ref fingerprint", async () => {
    const { coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const makeRun = makeUnresolvedBaseRefRun(coderId, sourceIssue.id);

    // Two reconciliations with the same unresolved ref reuse one active action.
    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: makeRun("fix/foo", "origin/fix/foo"),
      recoveryCause: "configuration_incomplete",
    });
    await recovery.escalateStrandedAssignedIssue({
      issue: (await issueService(db).getById(sourceIssue.id))!,
      previousStatus: "in_progress",
      latestRun: makeRun("fix/foo", "origin/fix/foo"),
      recoveryCause: "configuration_incomplete",
    });

    const actions = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      cause: "configuration_incomplete",
      status: "active",
      attemptCount: 2,
    });
    // The fingerprint carries the canonical remote ref, so the same branch stays
    // one action and a different branch would make a distinct fingerprint.
    expect(actions[0]?.fingerprint).toBe(
      `source_scoped_recovery:${sourceIssue.companyId}:${sourceIssue.id}:configuration_incomplete:workspace_base_ref:origin/fix/foo`,
    );
  });

  it("keeps equivalent spellings of one unresolved base ref under one recovery identity", async () => {
    const { coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const makeRun = makeUnresolvedBaseRefRun(coderId, sourceIssue.id);

    // The operator retries the same remote branch under two spellings. Both map
    // to the canonical `origin/fix/foo` identity, so recovery must not reset the
    // attempt count. Each failed run still needs its own actionable notice.
    const firstRun = makeRun("fix/foo", "origin/fix/foo");
    const secondRun = makeRun("origin/fix/foo", "origin/fix/foo");
    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: firstRun,
      recoveryCause: "configuration_incomplete",
    });
    await recovery.escalateStrandedAssignedIssue({
      issue: (await issueService(db).getById(sourceIssue.id))!,
      previousStatus: "in_progress",
      latestRun: secondRun,
      recoveryCause: "configuration_incomplete",
    });

    const actions = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    // One identity, one active action, the attempt count advances.
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      cause: "configuration_incomplete",
      status: "active",
      attemptCount: 2,
    });
    expect(actions[0]?.fingerprint).toBe(
      `source_scoped_recovery:${sourceIssue.companyId}:${sourceIssue.id}:configuration_incomplete:workspace_base_ref:origin/fix/foo`,
    );

    // Each run gets one notice bound to the same action; reconciling the
    // latest run again must not duplicate its notice.
    await recovery.escalateStrandedAssignedIssue({
      issue: (await issueService(db).getById(sourceIssue.id))!, previousStatus: "in_progress", latestRun: secondRun,
      recoveryCause: "configuration_incomplete",
    });
    const notices = await db
      .select({ metadata: issueComments.metadata })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.issueId, sourceIssue.id),
          eq(issueComments.authorType, "system"),
        ),
      );
    expect(
      notices.filter((row) =>
        noticeMetadataReferencesRecoveryAction(row.metadata, actions[0]!.id),
      ),
    ).toHaveLength(2);
    expect(notices.map((row) => row.metadata?.sourceRunId).sort()).toEqual([firstRun.id, secondRun.id].sort());
  });

  it("gives a distinct recovery identity and a new operator notice when the unresolved base ref changes", async () => {
    const { coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const makeRun = makeUnresolvedBaseRefRun(coderId, sourceIssue.id);

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: makeRun("fix/foo", "origin/fix/foo"),
      recoveryCause: "configuration_incomplete",
    });
    await recovery.escalateStrandedAssignedIssue({
      issue: (await issueService(db).getById(sourceIssue.id))!,
      previousStatus: "in_progress",
      latestRun: makeRun("fix/bar", "origin/fix/bar"),
      recoveryCause: "configuration_incomplete",
    });

    const actions = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    // The prior ref keeps its own record and the new ref gets a fresh identity.
    expect(actions).toHaveLength(2);
    const priorAction = actions.find((row) =>
      row.fingerprint.endsWith("workspace_base_ref:origin/fix/foo"),
    );
    const newAction = actions.find((row) =>
      row.fingerprint.endsWith("workspace_base_ref:origin/fix/bar"),
    );
    expect(priorAction?.status).toBe("cancelled");
    expect(priorAction?.outcome).toBe("cancelled");
    expect(newAction?.status).toBe("active");
    expect(newAction?.attemptCount).toBe(1);
    expect(newAction?.id).not.toBe(priorAction?.id);

    // The operator gets one notice per distinct ref, each bound to its action.
    const systemComments = await db
      .select({ metadata: issueComments.metadata })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.issueId, sourceIssue.id),
          eq(issueComments.authorType, "system"),
        ),
      );
    expect(
      systemComments.some((row) =>
        noticeMetadataReferencesRecoveryAction(row.metadata, priorAction!.id),
      ),
    ).toBe(true);
    expect(
      systemComments.some((row) =>
        noticeMetadataReferencesRecoveryAction(row.metadata, newAction!.id),
      ),
    ).toBe(true);
  });

  it.each([
    ["process_lost", undefined],
    ["adapter_failed", "successful_run_missing_state"],
    ["codex_output_inactivity_monitor", undefined],
    ["workspace_validation_failed", "workspace_validation_failed"],
    ["adapter_failed", undefined],
  ] as const)(
    "routes %s recovery through the cause-keyed playbook",
    async (errorCode, explicitCause) => {
      const { coderId, sourceIssue } = await seedCompany();
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });
      const latestRun = {
        id: randomUUID(),
        agentId: coderId,
        status: errorCode === "adapter_failed" && explicitCause === "successful_run_missing_state"
          ? "succeeded"
          : "failed",
        error: `${errorCode} failure`,
        errorCode,
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
        resultJson: errorCode === "workspace_validation_failed"
          ? { workspaceValidation: { reason: "missing_workspace", fingerprint: "workspace:test" } }
          : null,
      } as const;

      await recovery.escalateStrandedAssignedIssue({
        issue: (await issueService(db).getById(sourceIssue.id))!,
        previousStatus: "in_progress",
        latestRun,
        ...(explicitCause ? { recoveryCause: explicitCause } : {}),
      });

      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
      expect(action).toMatchObject({
        ownerType: "board",
        ownerAgentId: null,
        previousOwnerAgentId: coderId,
        returnOwnerAgentId: coderId,
        evidence: expect.objectContaining({
          routingPolicy: "board_escalation_no_takeover_v1",
        }),
        wakePolicy: expect.objectContaining({
          type: "board_escalation",
          preservesSourceAssignee: true,
        }),
      });
      expect(enqueueWakeup).not.toHaveBeenCalled();
    },
  );

  it("holds a task with an incompatible bundled Claude Code until its configuration is repaired", async () => {
    const bundle = vi.spyOn(claudeCliCapabilities, "readBundledClaudeCodeVersion").mockResolvedValue("2.1.257");
    try {
      const { companyId, coderId, sourceIssueId } = await seedCompany();
      const runId = randomUUID();
      await db.update(agents).set({ adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-5" } })
        .where(eq(agents.id, coderId));
      const startedAt = new Date(Date.now() - 120_000);
      await db.update(issues).set({ updatedAt: startedAt }).where(eq(issues.id, sourceIssueId));
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId: coderId, issueId: sourceIssueId, invocationSource: "manual",
        status: "failed", error: null, errorCode: "claude_cli_version_incompatible",
        resultJson: { requiredClaudeCodeVersion: "2.1.284", detectedClaudeCodeVersion: "2.1.257" },
        createdAt: startedAt, startedAt, finishedAt: new Date(Date.now() - 90_000),
        contextSnapshot: { issueId: sourceIssueId },
      });
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });
      expect(await recovery.reconcileStrandedAssignedIssues({ issueId: sourceIssueId }))
        .toMatchObject({ escalated: 1, issueIds: [sourceIssueId] });
      expect(enqueueWakeup).not.toHaveBeenCalled();
      const getTask = async () => (await issueService(db).getById(sourceIssueId))!;
      const task = await getTask();
      expect(task).toMatchObject({ status: "blocked", monitorNextCheckAt: null });
      const [notice] = await db.select().from(issueComments).where(eq(issueComments.issueId, sourceIssueId));
      expect(notice?.presentation?.title).toBe("Claude Code version is incompatible");
      for (const detail of ["2.1.257", "2.1.284", "CLAUDE_CODE_EXECUTABLE", "engine: cli"]) {
        expect(notice?.body).toContain(detail);
      }
      expect(notice?.body).not.toContain("Press Retry");
      expect(await taskInterruptionPresentation(db, task)).toMatchObject({ canRetry: false });

      const app = createApp();
      const refused = await request(app).post(`/api/issues/${sourceIssueId}/retry`)
        .send({ observedRunId: runId, idempotencyKey: randomUUID() }).expect(409);
      expect(refused.body.error).toContain("This model requires Claude Code 2.1.284");
      await request(app).post(`/api/issues/${sourceIssueId}/comments`)
        .send({ body: "continue", resume: true }).expect(201);
      await request(app).patch(`/api/issues/${sourceIssueId}`)
        .send({ comment: "continue", resume: true }).expect(200);
      expect((await getTask()).status).toBe("blocked");
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, coderId))).toHaveLength(0);
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, sourceIssueId))).toHaveLength(3);

      await db.update(agents).set({ adapterConfig: { engine: "cli", model: "claude-sonnet-5-5" } })
        .where(eq(agents.id, coderId));
      expect(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });
      await db.update(agents).set({
        adapterConfig: { model: "claude-sonnet-5-5", env: { CLAUDE_CODE_EXECUTABLE: "/usr/local/bin/claude" } },
      }).where(eq(agents.id, coderId));
      expect(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });
      bundle.mockResolvedValue("2.1.284");
      await db.update(agents).set({ adapterConfig: { model: "claude-sonnet-5-5" } }).where(eq(agents.id, coderId));
      expect(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });

      bundle.mockResolvedValue("2.1.257");
      const env = {
        CLAUDE_CODE_EXECUTABLE: { type: "plain", value: "/usr/local/bin/claude" },
      } satisfies AgentEnvConfig;
      const [project] = await db.insert(projects).values({ companyId, name: "Claude repair", env }).returning();
      await db.update(issues).set({ projectId: project!.id }).where(eq(issues.id, sourceIssueId));
      expect.soft(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });

      await db.update(projects).set({ env: {} }).where(eq(projects.id, project!.id));
      const { id: environmentId } = await environmentService(db).ensureLocalEnvironment(companyId);
      await db.update(environments).set({ envVars: env }).where(eq(environments.id, environmentId));
      expect.soft(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });

      await db.update(environments).set({ envVars: {} }).where(eq(environments.id, environmentId));
      const [routine] = await db.insert(routines).values({ companyId, title: "Claude repair", assigneeAgentId: coderId, env }).returning();
      await db.update(issues).set({ originKind: "routine_execution", originId: routine!.id }).where(eq(issues.id, sourceIssueId));
      expect.soft(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });
      await db.update(routines).set({ env: {} }).where(eq(routines.id, routine!.id));

      const [remote] = await db.insert(environments).values({ name: "Claude repair host", driver: "ssh", envVars: env }).returning();
      await db.update(issues).set({ executionWorkspaceSettings: { environmentId: remote!.id } })
        .where(eq(issues.id, sourceIssueId));
      expect.soft(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: false });
      const executionPolicy = { authorizationPolicy: {
        trustPreset: "low_trust_review",
        trustBoundary: { mode: "low_trust_review", companyId, issueIds: [sourceIssueId] },
      } };
      const [sourceProject] = await db.insert(projects).values({
        companyId, name: "Review source", executionWorkspacePolicy: executionPolicy,
      }).returning();
      const [sourceWorkspace] = await db.insert(projectWorkspaces).values({
        companyId, projectId: sourceProject!.id, name: "Review workspace", cwd: "/review",
      }).returning();
      await db.update(issues).set({ projectWorkspaceId: sourceWorkspace!.id }).where(eq(issues.id, sourceIssueId));
      expect.soft(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });
      // The failed run retains that policy even if the source is cleared.
      await db.update(heartbeatRuns).set({ contextSnapshot: {
        issueId: sourceIssueId, executionPolicy,
      } }).where(eq(heartbeatRuns.id, runId));
      await db.update(issues).set({ projectWorkspaceId: null }).where(eq(issues.id, sourceIssueId));
      expect.soft(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });
      await db.update(issues).set({ executionWorkspaceSettings: null }).where(eq(issues.id, sourceIssueId));

      // Exercise the real wake queue while keeping the only execution slot occupied.
      await db.update(issues).set({ responsibleUserId: "local-board" }).where(eq(issues.id, sourceIssueId));
      await db.update(agents).set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } }).where(eq(agents.id, coderId));
      await seedHeartbeatRun({ companyId, agentId: coderId, runId: randomUUID() });
      const repaired = await request(app).patch(`/api/issues/${sourceIssueId}`)
        .send({ comment: "Use the CLI installation", resume: true, assigneeAdapterOverrides: { adapterConfig: { engine: "cli" } } })
        .expect(200);
      expect(repaired.body.status).toBe("todo");
      await vi.waitFor(async () => {
        const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, coderId));
        expect(wakes).toContainEqual(expect.objectContaining({
          payload: expect.objectContaining({ issueId: sourceIssueId }),
        }));
      });
    } finally {
      bundle.mockRestore();
    }
  });

  it("stands down while the latest run was cancelled by a board operator", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "cancelled",
      error: "Cancelled by a user",
      errorCode: "cancelled",
      resultJson: { cancelledByActorType: "user", cancelledByUserId: "board-user" },
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.operatorCancelExempted).toBe(1);
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("stands down after an operator interrupt cancellation", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "cancelled",
      error: "Interrupted by a user comment",
      errorCode: "operator_interrupted",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.operatorCancelExempted).toBe(1);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("still recovers system-cancelled runs with no operator attribution", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "cancelled",
      error: "Cancelled because the workspace lease expired",
      errorCode: "cancelled",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.operatorCancelExempted).toBe(0);
    expect(result.escalated).toBe(1);
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(await db.select().from(issueRecoveryActions)).toEqual([expect.objectContaining({
      cause: "legacy_execution_requires_reconciliation", ownerType: "board", returnOwnerAgentId: coderId,
    })]);
  });

  it("schedules a provider-quota monitor for the original assignee without creating recovery work", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "You've hit your usage limit for GPT-5. Try again at 12:00 AM (UTC).",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.providerQuotaMonitored).toBe(1);
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_progress",
      assigneeAgentId: coderId,
      monitorScheduledBy: "assignee",
      monitorNotes: "Provider usage quota reached; retry the original assignee at the provider reset time.",
    });
    expect(updatedIssue?.monitorNextCheckAt).toBeInstanceOf(Date);
    expect(updatedIssue?.executionPolicy).toMatchObject({
      monitor: {
        serviceName: "AI provider quota",
        externalRef: runId,
        maxAttempts: null,
        recoveryPolicy: "wake_owner",
      },
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun).toMatchObject({ errorCode: "provider_quota" });
    expect(updatedRun?.resultJson).toMatchObject({ errorFamily: "provider_quota" });
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();

    const secondResult = await recovery.reconcileStrandedAssignedIssues();
    expect(secondResult).toMatchObject({ providerQuotaMonitored: 0, skipped: 1 });
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
  });

  it("schedules another provider-quota monitor after a prior quota monitor fired", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ monitorAttemptCount: 1 }).where(eq(issues.id, sourceIssueId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T21:00:00.000Z"),
      finishedAt: new Date("2026-07-15T21:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.providerQuotaMonitored).toBe(1);
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue?.executionPolicy).toMatchObject({
      monitor: {
        maxAttempts: null,
        externalRef: runId,
      },
    });
  });

  it("skips provider-quota monitor scheduling for todo issues without aborting reconciliation", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, sourceIssueId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ providerQuotaMonitored: 0, skipped: 1 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "todo",
      assigneeAgentId: coderId,
      monitorNextCheckAt: null,
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("adapter_failed");
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("does not create takeover recovery when a quota monitor cannot be scheduled", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, sourceIssueId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ providerQuotaMonitored: 0, skipped: 1 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_review",
      assigneeAgentId: coderId,
      monitorNextCheckAt: null,
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("adapter_failed");
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("schedules a quota monitor for a cross-agent active review participant", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const stageId = randomUUID();
    await db.update(issues).set({
      status: "in_review",
      assigneeAgentId: coderId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: managerId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: managerId, userId: null },
        returnAssignee: { type: "agent", agentId: coderId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, sourceIssueId));
    const [reviewIssueBeforeRecovery] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(reviewIssueBeforeRecovery).toMatchObject({
      assigneeAgentId: coderId,
      executionState: {
        currentParticipant: { type: "agent", agentId: managerId },
        returnAssignee: { type: "agent", agentId: coderId },
      },
    });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: managerId,
      invocationSource: "automation",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ providerQuotaMonitored: 1, reviewParticipantRequeued: 0 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_review",
      assigneeAgentId: coderId,
      monitorNextCheckAt: expect.any(Date),
      monitorNotes: "Provider usage quota reached; retry the active review participant after the default recovery backoff.",
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("provider_quota");
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("does not restamp an in_review quota monitor when the assignee has a newer terminal run", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const stageId = randomUUID();
    await db.update(issues).set({
      status: "in_review",
      assigneeAgentId: coderId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: managerId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: managerId, userId: null },
        returnAssignee: { type: "agent", agentId: coderId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, sourceIssueId));
    const participantRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: participantRunId,
      companyId,
      agentId: managerId,
      invocationSource: "automation",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const firstResult = await recovery.reconcileStrandedAssignedIssues();

    expect(firstResult).toMatchObject({ providerQuotaMonitored: 1 });
    const [monitoredIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    const firstNextCheckAt = monitoredIssue?.monitorNextCheckAt;
    expect(firstNextCheckAt).toBeInstanceOf(Date);
    expect(monitoredIssue?.executionPolicy).toMatchObject({
      monitor: {
        serviceName: "AI provider quota",
        externalRef: participantRunId,
      },
    });

    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: coderId,
      invocationSource: "automation",
      status: "failed",
      error: "Stale assignee wake fired after the issue entered review.",
      errorCode: "issue_assignee_changed",
      startedAt: new Date("2026-07-15T20:02:00.000Z"),
      finishedAt: new Date("2026-07-15T20:03:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });

    const secondResult = await recovery.reconcileStrandedAssignedIssues();

    expect(secondResult).toMatchObject({ providerQuotaMonitored: 0, skipped: 1 });
    const [unchangedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(unchangedIssue?.monitorNextCheckAt?.getTime()).toBe(firstNextCheckAt?.getTime());
    expect(unchangedIssue?.executionPolicy).toMatchObject({
      monitor: {
        serviceName: "AI provider quota",
        externalRef: participantRunId,
      },
    });
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("classifies review recovery from the active participant run instead of a newer assignee run", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const stageId = randomUUID();
    await db.update(issues).set({
      status: "in_review",
      assigneeAgentId: coderId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: managerId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: managerId, userId: null },
        returnAssignee: { type: "agent", agentId: coderId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, sourceIssueId));
    const participantRunId = randomUUID();
    const assigneeRunId = randomUUID();
    await db.insert(heartbeatRuns).values([{
      id: participantRunId,
      companyId,
      agentId: managerId,
      invocationSource: "automation",
      status: "failed",
      error: "review process exited unexpectedly",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    }, {
      id: assigneeRunId,
      companyId,
      agentId: coderId,
      invocationSource: "automation",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "You've hit your usage limit. Try again at 11:00 PM (UTC)",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:02:00.000Z"),
      finishedAt: new Date("2026-07-15T20:03:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    }]);
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() } as never));
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ providerQuotaMonitored: 0, reviewParticipantRequeued: 0, escalated: 1 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_review",
      assigneeAgentId: coderId,
      monitorNextCheckAt: null,
    });
    const [assigneeRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, assigneeRunId));
    expect(assigneeRun?.errorCode).toBe("adapter_failed");
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(await db.select().from(issueRecoveryActions)).toEqual([expect.objectContaining({
      cause: "legacy_execution_requires_reconciliation", ownerType: "board", returnOwnerAgentId: coderId,
      evidence: expect.objectContaining({ runId: participantRunId }),
    })]);
  });

  it("blocks a cross-agent review participant with incomplete configuration", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const stageId = randomUUID();
    await db.update(issues).set({
      status: "in_review",
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: managerId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: managerId, userId: null },
        returnAssignee: { type: "agent", agentId: coderId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, sourceIssueId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: managerId,
      invocationSource: "automation",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "model_not_found: requested review model does not exist",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() } as never));
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ escalated: 1, reviewParticipantRequeued: 0 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "blocked",
      assigneeAgentId: coderId,
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("configuration_incomplete");
    const [action] = await db.select().from(issueRecoveryActions);
    expect(action).toMatchObject({
      sourceIssueId,
      ownerType: "board",
      ownerAgentId: null,
      previousOwnerAgentId: coderId,
      cause: "configuration_incomplete",
      recoveryIssueId: null,
    });
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("uses the default quota backoff when the provider does not state a reset time", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.providerQuotaMonitored).toBe(1);
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_progress",
      assigneeAgentId: coderId,
      monitorNotes: "Provider usage quota reached; retry the original assignee after the default recovery backoff.",
    });
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
  });

  it("classifies model lookup failures as configuration incomplete without waking a recovery owner", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "model_not_found: requested model does not exist",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ escalated: 1, skipped: 0 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue?.status).toBe("blocked");
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("configuration_incomplete");
    const [action] = await db.select().from(issueRecoveryActions);
    expect(action).toMatchObject({
      sourceIssueId,
      cause: "configuration_incomplete",
      recoveryIssueId: null,
    });
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("does not classify stale configuration failures from a non-assignee run", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: managerId,
      invocationSource: "manual",
      status: "failed",
      error: "model_not_found: previous assignee model does not exist",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ escalated: 0, skipped: 1 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_progress",
      assigneeAgentId: coderId,
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("adapter_failed");
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("reuses the same source-scoped action when latest run IDs change while the cause stays the same", async () => {
    const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const firstLatestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "adapter failed",
      errorCode: "adapter_failed",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      ...LATEST_RUN_TIMES,
    } as const;
    const secondLatestRun = {
      ...firstLatestRun,
      id: randomUUID(),
    };

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: firstLatestRun,
      comment: "Automatic continuation recovery failed.",
    });
    await recovery.escalateStrandedAssignedIssue({
      issue: (await issueService(db).getById(sourceIssue.id))!,
      previousStatus: "in_progress",
      latestRun: secondLatestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRows).toHaveLength(1);
    expect(actionRows[0]).toMatchObject({
      companyId,
      kind: "stranded_assigned_issue",
      status: "active",
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "stranded_assigned_issue",
      attemptCount: 2,
    });
    expect(actionRows[0]?.evidence).toMatchObject({ latestRunId: secondLatestRun.id });
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("deduplicates workspace-incoherence recovery actions by the typed workspace fingerprint", async () => {
    const { companyId, coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const workspaceFingerprint = `workspace_incoherence:v1:sha256:${"a".repeat(64)}`;
    const workspaceValidation = {
      reason: "git_worktree_branch_incoherence",
      fingerprint: workspaceFingerprint,
      sourceIssueId: sourceIssue.id,
      sourceIdentifier: sourceIssue.identifier,
      executionWorkspaceId: "execution-workspace-1",
      expectedBranch: "PAP-1-expected",
      actualBranch: "PAP-1-publish",
      cleanliness: "dirty",
      provenance: {
        expectedBranchExists: true,
        actualBranchExists: true,
        expectedHeadSha: "1111111111111111111111111111111111111111",
        actualHeadSha: "2222222222222222222222222222222222222222",
        sameHead: false,
      },
      safeRepair: {
        eligible: false,
        attempted: false,
        succeeded: false,
        reason: "worktree is not clean",
      },
    };
    const firstLatestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "workspace branch mismatch",
      errorCode: "workspace_validation_failed",
      contextSnapshot: {},
      livenessState: "failed",
      ...LATEST_RUN_TIMES,
      resultJson: { workspaceValidation },
    } as const;
    const secondLatestRun = {
      ...firstLatestRun,
      id: randomUUID(),
    };

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: firstLatestRun,
      comment: "Workspace failed validation.",
      recoveryCause: "workspace_validation_failed",
    });
    // Prove dedupe uses the structured recovery-action reference rather than
    // depending only on the legacy body marker.
    await db
      .update(issueComments)
      .set({ body: "Workspace recovery was already escalated." })
      .where(eq(issueComments.issueId, sourceIssue.id));
    await recovery.escalateStrandedAssignedIssue({
      issue: (await issueService(db).getById(sourceIssue.id))!,
      previousStatus: "in_progress",
      latestRun: secondLatestRun,
      comment: "Workspace failed validation.",
      recoveryCause: "workspace_validation_failed",
    });

    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRows).toHaveLength(1);
    expect(actionRows[0]).toMatchObject({
      companyId,
      kind: "workspace_validation",
      cause: "workspace_validation_failed",
      status: "active",
      attemptCount: 2,
      fingerprint: expect.stringContaining(workspaceFingerprint),
      evidence: expect.objectContaining({
        latestRunId: secondLatestRun.id,
        latestRunErrorCode: "workspace_validation_failed",
        workspaceValidation: expect.objectContaining({
          reason: "git_worktree_branch_incoherence",
          fingerprint: workspaceFingerprint,
          sourceIssueId: sourceIssue.id,
          executionWorkspaceId: "execution-workspace-1",
          expectedBranch: "PAP-1-expected",
          actualBranch: "PAP-1-publish",
          cleanliness: "dirty",
        }),
      }),
      nextAction: expect.stringContaining("workspace no longer matches its branch"),
      wakePolicy: expect.objectContaining({
        type: "board_escalation",
        reason: "workspace_validation_failed",
        preservesSourceAssignee: true,
      }),
    });

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, sourceIssue.id));
    const escalationComments = comments.filter((comment) =>
      noticeMetadataReferencesRecoveryAction(comment.metadata, actionRows[0]!.id),
    );
    expect(escalationComments).toHaveLength(1);
    expect(escalationComments[0]?.presentation).toMatchObject({
      kind: "system_notice",
      tone: "danger",
      title: "Workspace validation failed",
    });
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("keeps the source issue blocked when source-scoped wakeup is claimed synchronously", async () => {
    const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, managerId));
    const enqueueWakeup = vi.fn(async () => {
      await db
        .update(issues)
        .set({ status: "in_progress" })
        .where(eq(issues.id, sourceIssue.id));
      return null;
    });
    const recovery = recoveryService(db, { enqueueWakeup });
    const firstLatestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "adapter failed",
      errorCode: "adapter_failed",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      ...LATEST_RUN_TIMES,
    } as const;

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: firstLatestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const [afterFirst] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(afterFirst?.status).toBe("blocked");
    expect(afterFirst?.assigneeAgentId).toBe(coderId);

    const secondLatestRun = {
      ...firstLatestRun,
      id: randomUUID(),
    };
    await recovery.escalateStrandedAssignedIssue({
      issue: (await issueService(db).getById(sourceIssue.id))!,
      previousStatus: "in_progress",
      latestRun: secondLatestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRows).toHaveLength(1);
    expect(actionRows[0]).toMatchObject({
      companyId,
      kind: "stranded_assigned_issue",
      status: "active",
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "stranded_assigned_issue",
      attemptCount: 2,
    });
    const [afterSecond] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(afterSecond?.status).toBe("blocked");

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, sourceIssue.id));
    expect(comments).toHaveLength(1);
    // Dedupe for structured notices is metadata-based: the short body no longer
    // carries the `Recovery action: \`id\`` marker line.
    expect(comments[0]?.body).not.toContain("Recovery action:");
    expect(noticeMetadataReferencesRecoveryAction(comments[0]?.metadata, actionRows[0]!.id)).toBe(true);
    expect(comments[0]?.presentation).toMatchObject({ kind: "system_notice", tone: "danger" });
  });

  it("does not create nested recovery artifacts when issue-backed fallback work itself fails", async () => {
    const { companyId, managerId, sourceIssueId, prefix } = await seedCompany();
    const recoveryIssueId = randomUUID();
    await db.insert(issues).values({
      id: recoveryIssueId,
      companyId,
      title: "Recover stalled issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: managerId,
      parentId: sourceIssueId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
      originKind: "stranded_issue_recovery",
      originId: sourceIssueId,
      originFingerprint: `stranded_issue_recovery:${sourceIssueId}`,
    });
    const [recoveryIssue] = await db.select().from(issues).where(eq(issues.id, recoveryIssueId));
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    await recovery.escalateStrandedAssignedIssue({
      issue: recoveryIssue!,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: managerId,
        status: "failed",
        error: "adapter failed",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      },
    });

    const actionRows = await db.select().from(issueRecoveryActions);
    expect(actionRows).toHaveLength(0);
    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(1);
    expect(recoveryIssues[0]?.status).toBe("blocked");
  });

  it("exposes active recovery actions on the issue read API", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:fingerprint",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp();

    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(detail.body.activeRecoveryAction).toMatchObject({
      id: action.id,
      sourceIssueId,
      kind: "missing_disposition",
      ownerAgentId: managerId,
    });

    const list = await request(app).get(`/api/issues/${sourceIssueId}/recovery-actions`).expect(200);
    expect(list.body.active).toMatchObject({ id: action.id });
    expect(list.body.actions).toHaveLength(1);
  });

  it("lists a settled reconciliation hold that still blocks replay", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId,
      kind: "active_run_watchdog",
      status: "resolved",
      outcome: "blocked",
      ownerType: "board",
      returnOwnerAgentId: coderId,
      cause: "legacy_execution_requires_reconciliation",
      fingerprint: runId,
      nextAction: "Preserve recorded work without replay.",
      evidence: { runId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } },
    }).returning();

    const list = await request(createApp()).get(`/api/issues/${sourceIssueId}/recovery-actions`).expect(200);

    expect(list.body.active).toBeNull();
    expect(list.body.actions).toEqual([
      expect.objectContaining({
        id: action!.id,
        status: "resolved",
        cause: "legacy_execution_requires_reconciliation",
        evidence: { runId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } },
      }),
    ]);
  });

  it("projects recovery action metadata into the structured wake payload", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "workspace_validation",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "workspace_validation_failed",
      fingerprint: "workspace:wake-payload",
      evidence: {
        failureSummary: "Worktree branch does not match the pinned branch.",
        routingFallbackReason: null,
      },
      nextAction: "Repair the worktree, then return the issue to the coder.",
      wakePolicy: { type: "wake_owner" },
      maxAttempts: 3,
    });

    const payload = await buildPaperclipWakePayload({
      db,
      companyId,
      contextSnapshot: {
        issueId: sourceIssueId,
        wakeReason: "source_scoped_recovery_action",
        recoveryActionId: action.id,
        recoveryCause: action.cause,
      },
    });

    expect(payload?.recovery).toEqual({
      cause: "workspace_validation_failed",
      failureSummary: "Worktree branch does not match the pinned branch.",
      originalAssignee: { id: coderId, name: "Coder" },
      attemptCount: 1,
      maxAttempts: 3,
      nextAction: "Repair the worktree, then return the issue to the coder.",
      routingFallbackReason: null,
    });
  });

  it.each(["resolved", "cancelled"])("omits %s recovery instructions when the original worker resumes", async (status) => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId, kind: "stranded_assigned_issue", ownerType: "board",
      returnOwnerAgentId: coderId, cause: "stranded_assigned_issue", fingerprint: "finished-recovery",
      evidence: { failureSummary: "Retry budget exhausted during cleanup." },
      nextAction: "Repair the runtime, then retry the original owner.", wakePolicy: null,
    });
    await db.update(issueRecoveryActions).set({ status, outcome: "handed_back", resolvedAt: new Date() })
      .where(eq(issueRecoveryActions.id, action.id));
    const payload = await buildPaperclipWakePayload({ db, companyId, contextSnapshot: {
      issueId: sourceIssueId, wakeReason: "issue_recovery_action_restored",
      recoveryActionId: action.id, recoveryCause: action.cause,
    } });
    expect(payload?.issue?.id).toBe(sourceIssueId);
    expect(payload?.recovery).toBeNull();
    const prompt = renderPaperclipWakePrompt(payload);
    expect(prompt).toContain("Implement backend recovery");
    expect(prompt).not.toContain("Recovery contract:");
    expect(prompt).not.toContain(action.nextAction);
    expect(prompt).not.toContain("Do not produce the deliverable");
  });

  it("accepts new verified evidence after an automatic no-replay disposition without reopening on duplicate requests", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    await seedHeartbeatRun({ companyId, agentId: coderId, runId, issueId: sourceIssueId, status: "failed" });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, sourceIssueId));
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId, kind: "active_run_watchdog", status: "resolved", outcome: "blocked",
      ownerType: "board", returnOwnerAgentId: coderId, cause: "uncertain_external_action", fingerprint: runId,
      nextAction: "Preserve recorded work without replay.",
      evidence: { runId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } },
    }).returning();
    const app = createApp();
    const body = { actionId: action!.id, outcome: "restored", sourceIssueStatus: "todo",
      executionReconciliation: { runId, providerStopped: true, actionOutcome: "not_performed",
        outcomeEvidence: "Provider receipts confirm the action was never submitted; the stopped process has no remaining effects." } };
    // A retry without new evidence cannot clear the hold or reopen the task.
    await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send({ ...body, executionReconciliation: undefined }).expect(200);
    expect((await db.select().from(issues).where(eq(issues.id, sourceIssueId)))[0]!.status).toBe("blocked");
    const resolved = await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(200);
    expect(resolved.body.issue.status).toBe("todo");
    const [recorded] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, action!.id));
    expect(recorded!.evidence).not.toHaveProperty("automaticRecovery");
    expect(recorded!.evidence).toMatchObject({ executionReconciliation: { runId }, continuationDelivery: "pending" });
    await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(200);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, action!.id)))[0]).toEqual(recorded);
  });

  async function seedHeldBlockedTask() {
    const fixture = await seedCompany();
    const failedRunId = randomUUID(), agentRunId = randomUUID();
    await seedHeartbeatRun({ companyId: fixture.companyId, agentId: fixture.coderId, runId: failedRunId,
      issueId: fixture.sourceIssueId, status: "failed" });
    await seedHeartbeatRun({ companyId: fixture.companyId, agentId: fixture.coderId, runId: agentRunId });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, fixture.sourceIssueId));
    const [hold] = await db.insert(issueRecoveryActions).values({
      companyId: fixture.companyId, sourceIssueId: fixture.sourceIssueId, kind: "active_run_watchdog",
      status: "resolved", outcome: "blocked", ownerType: "board", returnOwnerAgentId: fixture.coderId,
      cause: "provider_failure_meaning_unverified", fingerprint: failedRunId,
      nextAction: "Preserve recorded work without replay.",
      evidence: { runId: failedRunId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } },
    }).returning();
    const agent = createApp({ type: "agent", source: "agent_jwt", companyId: fixture.companyId,
      agentId: fixture.coderId, runId: agentRunId });
    return { ...fixture, hold: hold!, agent };
  }

  async function seedLiveOwnerRun(f: Awaited<ReturnType<typeof seedHeldBlockedTask>>) {
    await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId: f.companyId, agentId: f.coderId,
      invocationSource: "manual", status: "failed", processPid: process.pid, contextSnapshot: { issueId: f.sourceIssueId },
      resultJson: { conversationContinuation: CONVERSATION_CONTINUATION_POLICY } });
    expect(await getExecutionBlocker(db, f.companyId, f.sourceIssueId))
      .toMatchObject({ cause: "execution_owner_active", recoveryActionId: null });
  }

  it.each([
    ["status change", (f: Awaited<ReturnType<typeof seedHeldBlockedTask>>) =>
      request(f.agent).patch(`/api/issues/${f.sourceIssueId}`).send({ status: "in_progress" })],
    ["reopen", (f: Awaited<ReturnType<typeof seedHeldBlockedTask>>) =>
      request(f.agent).patch(`/api/issues/${f.sourceIssueId}`).send({ reopen: true, comment: "Reopening the case." })],
    ["resume comment", (f: Awaited<ReturnType<typeof seedHeldBlockedTask>>) =>
      request(f.agent).post(`/api/issues/${f.sourceIssueId}/comments`).send({ body: "Continuing the case.", resume: true })],
    ["checkout", (f: Awaited<ReturnType<typeof seedHeldBlockedTask>>) =>
      request(f.agent).post(`/api/issues/${f.sourceIssueId}/checkout`).send({ agentId: f.coderId, expectedStatuses: ["blocked"] })],
    ["completion that its review stage hands to a reviewer", async (f: Awaited<ReturnType<typeof seedHeldBlockedTask>>) => {
      await db.update(issues).set({ executionPolicy: { mode: "normal", commentRequired: false,
        stages: [{ id: randomUUID(), type: "review", participants: [{ type: "agent", agentId: f.managerId }] }] } })
        .where(eq(issues.id, f.sourceIssueId));
      return request(f.agent).patch(`/api/issues/${f.sourceIssueId}`).send({ status: "done" });
    }],
    ["status change while a live previous run also owns the task", async (f: Awaited<ReturnType<typeof seedHeldBlockedTask>>) => {
      await seedLiveOwnerRun(f);
      return request(f.agent).patch(`/api/issues/${f.sourceIssueId}`).send({ status: "todo" });
    }],
  ])("keeps a task blocked behind a no-replay hold when its agent tries a %s", async (_entry, send) => {
    const f = await seedHeldBlockedTask();
    const response = await send(f);
    expect(response.status).toBe(409);
    expect(response.body.details).toMatchObject({ recoveryActionId: f.hold.id, nextAction: expect.stringContaining(f.hold.nextAction) });
    expect((await db.select().from(issues).where(eq(issues.id, f.sourceIssueId)))[0]!.status).toBe("blocked");
  });

  it("lets the agent close a held task, or move it on once the hold no longer blocks replay", async () => {
    const closed = await seedHeldBlockedTask();
    await request(closed.agent).patch(`/api/issues/${closed.sourceIssueId}`).send({ status: "cancelled" }).expect(200);
    const released = await seedHeldBlockedTask();
    await db.update(issueRecoveryActions).set({ evidence: { runId: released.hold.evidence.runId } })
      .where(eq(issueRecoveryActions.id, released.hold.id));
    await request(released.agent).patch(`/api/issues/${released.sourceIssueId}`).send({ status: "todo" }).expect(200);
    expect((await db.select().from(issues).where(eq(issues.id, released.sourceIssueId)))[0]!.status).toBe("todo");
  });

  it("does not hold a blocked task while only a live previous run still owns it", async () => {
    const f = await seedHeldBlockedTask();
    await db.delete(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.hold.id));
    await seedLiveOwnerRun(f);
    await request(f.agent).patch(`/api/issues/${f.sourceIssueId}`).send({ status: "todo" }).expect(200);
    await vi.waitFor(async () => {
      const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
      expect(wakes).toEqual(expect.arrayContaining([expect.objectContaining({
        agentId: f.coderId, payload: expect.objectContaining({ issueId: f.sourceIssueId }),
      })]));
    }, { timeout: 5_000 });
  });

  async function seedReconciledDelivery() {
    const fixture = await seedCompany();
    const { companyId, coderId, sourceIssueId } = fixture;
    const responsibleUserId = randomUUID();
    await db.insert(authUsers).values({
      id: responsibleUserId,
      name: "Recovery operator",
      email: `${responsibleUserId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db
      .update(companies)
      .set({ defaultResponsibleUserId: responsibleUserId })
      .where(eq(companies.id, companyId));
    await db
      .update(agents)
      .set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } })
      .where(eq(agents.id, coderId));
    const previousRunId = randomUUID();
    await seedHeartbeatRun({
      companyId,
      agentId: coderId,
      runId: previousRunId,
      issueId: sourceIssueId,
      status: "failed",
    });
    // Occupy the agent's only dispatch slot, independently of this issue. These
    // tests exercise real wake admission, but cannot launch a provider process.
    await seedHeartbeatRun({
      companyId,
      agentId: coderId,
      runId: randomUUID(),
      status: "running",
    });
    const [action] = await db
      .insert(issueRecoveryActions)
      .values({
        companyId,
        sourceIssueId,
        kind: "active_run_watchdog",
        status: "resolved",
        outcome: "restored",
        ownerType: "board",
        returnOwnerAgentId: coderId,
        cause: "uncertain_external_action",
        fingerprint: previousRunId,
        nextAction: "Continue from the verified reconciliation.",
        evidence: {
          runId: previousRunId,
          continuationDelivery: "pending",
          executionReconciliation: {
            runId: previousRunId,
            providerStopped: true,
            actionOutcome: "not_performed",
            outcomeEvidence: "Verified absent provider effect.",
          },
        },
      })
      .returning();
    return {
      ...fixture,
      previousRunId,
      action: action!,
      heartbeat: heartbeatService(db, { runtimeEnv: {} }),
    };
  }

  async function seedDuplicateReconciliationHolds() {
    const fixture = await seedReconciledDelivery();
    const { action, companyId, sourceIssueId, previousRunId, coderId } = fixture;
    const evidence = {
      runId: previousRunId,
      automaticRecovery: { replay: "blocked", actionOutcome: "unknown" },
    };
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, sourceIssueId));
    const [canonical] = await db.update(issueRecoveryActions).set({
      outcome: "blocked", evidence, cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${previousRunId}`,
    }).where(eq(issueRecoveryActions.id, action.id)).returning();
    const siblings = await db.insert(issueRecoveryActions).values([0, 1].map(() => ({
      companyId, sourceIssueId, kind: "active_run_watchdog", status: "resolved", outcome: "blocked",
      ownerType: "board", returnOwnerAgentId: coderId, cause: canonical!.cause,
      fingerprint: canonical!.fingerprint, nextAction: "Preserve recorded work without replay.", evidence,
    }))).returning();
    const body = {
      actionId: action.id,
      outcome: "restored",
      sourceIssueStatus: "todo",
      executionReconciliation: {
        runId: previousRunId,
        providerStopped: true,
        actionOutcome: "not_performed",
        outcomeEvidence: "Provider receipts confirm no external action was submitted and the provider is stopped.",
      },
    } as const;
    return { ...fixture, action: canonical!, siblings, body };
  }

  it("reconciles duplicate source holds in one request and delivers exactly one continuation", async () => {
    const { companyId, sourceIssueId, previousRunId, action, siblings, body, heartbeat } =
      await seedDuplicateReconciliationHolds();
    const app = createApp();
    await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(200);
    const actions = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(actions).toHaveLength(3);
    const canonical = actions.find((row) => row.id === action.id)!;
    expect(canonical).toMatchObject({ status: "resolved", evidence: {
      executionReconciliation: { runId: previousRunId }, continuationDelivery: "pending",
    } });
    expect(canonical.evidence).not.toHaveProperty("automaticRecovery");
    for (const sibling of siblings) {
      const recorded = actions.find((row) => row.id === sibling.id)!;
      expect(recorded).toMatchObject({ status: "resolved", evidence: {
        executionReconciliation: { runId: previousRunId },
        continuationDelivery: "invalidated",
        coalescedIntoRecoveryActionId: action.id,
      } });
      expect(recorded.evidence).not.toHaveProperty("automaticRecovery");
    }
    await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(200);
    await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({ ...body, actionId: siblings[0]!.id }).expect(200);
    expect(await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId))).toEqual(actions);

    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const wakes = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.companyId, companyId));
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({
      status: "queued", idempotencyKey: `execution-reconciliation:${action.id}`,
    });
    const successors = await db.select().from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, previousRunId));
    expect(successors).toHaveLength(1);
    expect(successors[0]!.id).toBe(wakes[0]!.runId);
    const receipts = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(receipts.filter((row) => row.evidence.continuationDelivery === "delivered")).toHaveLength(1);
    expect(receipts.filter((row) => row.evidence.continuationDelivery === "invalidated")).toHaveLength(2);
    expect(receipts.some((row) => row.evidence.continuationDelivery === "pending")).toBe(false);
  });

  it("keeps one continuation owner when duplicate resolutions contend for the issue lock", async () => {
    const { companyId, sourceIssueId, previousRunId, action, siblings, body, heartbeat } =
      await seedDuplicateReconciliationHolds();
    const app = createApp();
    let release!: () => void;
    let ready!: () => void;
    const locked = new Promise<void>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const holder = db.transaction(async (tx) => {
      await tx.select({ id: issues.id }).from(issues)
        .where(eq(issues.id, sourceIssueId)).for("update");
      ready();
      await gate;
    });
    await locked;
    const resolutions = Promise.all([action.id, siblings[0]!.id].map((actionId) =>
      request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
        .send({ ...body, actionId }).then((response) => response),
    ));
    let waiting = 0;
    try {
      const deadline = Date.now() + 5_000;
      while (waiting < 2 && Date.now() < deadline) {
        const [state] = await db.execute<{ waiting: number }>(sql`
          select count(*)::integer as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
        `);
        waiting = state!.waiting;
        if (waiting < 2) await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      release();
      await holder;
    }
    const responses = await resolutions;
    expect(waiting, "both resolution requests must wait on actual database locks").toBe(2);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const records = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    const owners = records.filter((row) => row.evidence.continuationDelivery === "pending");
    expect(owners).toHaveLength(1);
    const owner = owners[0]!;
    expect([action.id, siblings[0]!.id]).toContain(owner.id);
    const coalesced = records.filter((row) => row.id !== owner.id);
    expect(coalesced).toHaveLength(2);
    for (const row of coalesced) {
      expect(row.evidence).toMatchObject({
        continuationDelivery: "invalidated", coalescedIntoRecoveryActionId: owner.id,
      });
    }
    expect(records.every((row) => !("automaticRecovery" in row.evidence))).toBe(true);
    const audits = await db.select().from(activityLog).where(and(
      eq(activityLog.entityId, sourceIssueId),
      sql`${activityLog.details}->>'reason' = 'same_source_execution_reconciled'`,
    ));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.details).toMatchObject({ recoveryActionId: owner.id });

    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const wakes = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.companyId, companyId));
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({
      status: "queued", idempotencyKey: `execution-reconciliation:${owner.id}`,
    });
    const successors = await db.select().from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, previousRunId));
    expect(successors).toHaveLength(1);
    expect(successors[0]!.id).toBe(wakes[0]!.runId);
  });

  it.each(["live provider", "active checkout"] as const)(
    "preserves all duplicate holds when a %s rejects reconciliation",
    async (guard) => {
      const { companyId, sourceIssueId, previousRunId, coderId, body, heartbeat } =
        await seedDuplicateReconciliationHolds();
      if (guard === "live provider") {
        await db.update(heartbeatRuns).set({ processPid: process.pid })
          .where(eq(heartbeatRuns.id, previousRunId));
      } else {
        const [running] = await db.select().from(heartbeatRuns).where(and(
          eq(heartbeatRuns.agentId, coderId), eq(heartbeatRuns.status, "running"),
        ));
        await db.update(issues).set({ executionRunId: running!.id })
          .where(eq(issues.id, sourceIssueId));
      }
      const before = await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId)).orderBy(issueRecoveryActions.id);
      const [issueBefore] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      const response = await request(createApp())
        .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(409);
      expect(response.body.error).toContain(guard === "live provider"
        ? "previous provider is still running" : "locked by another active checkout or run");
      expect(await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId)).orderBy(issueRecoveryActions.id)).toEqual(before);
      expect((await db.select().from(issues).where(eq(issues.id, sourceIssueId)))[0]).toEqual(issueBefore);
      expect(await db.select().from(activityLog).where(eq(activityLog.entityId, sourceIssueId))).toEqual([]);
      await deliverReconciledExecutions(db, heartbeat.wakeup);
      expect(await db.select().from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.companyId, companyId))).toEqual([]);
      expect(await db.select().from(heartbeatRuns)
        .where(eq(heartbeatRuns.retryOfRunId, previousRunId))).toEqual([]);
    },
  );

  it.each(["run", "issue", "company", "cause", "fingerprint", "kind", "replay"] as const)(
    "keeps an unrelated %s recovery hold when reconciling duplicate source holds",
    async (scope) => {
      const { action, sourceIssueId, previousRunId, companyId, coderId, body } =
        await seedDuplicateReconciliationHolds();
      let unrelatedCompanyId = companyId;
      let unrelatedIssueId: string = sourceIssueId;
      let unrelatedAgentId = coderId;
      let unrelatedRunId = previousRunId;
      if (scope === "run") {
        unrelatedRunId = randomUUID();
        await seedHeartbeatRun({ companyId, agentId: coderId, runId: unrelatedRunId,
          issueId: sourceIssueId, status: "failed" });
      } else if (scope === "issue") {
        const [otherIssue] = await db.insert(issues).values({
          companyId, title: "Unrelated blocked task", status: "blocked", assigneeAgentId: coderId,
        }).returning();
        unrelatedIssueId = otherIssue!.id;
      } else if (scope === "company") {
        const other = await seedCompany();
        unrelatedCompanyId = other.companyId;
        unrelatedAgentId = other.coderId;
      }
      const [unrelated] = await db.insert(issueRecoveryActions).values({
        companyId: unrelatedCompanyId, sourceIssueId: unrelatedIssueId,
        kind: scope === "kind" ? "missing_disposition" : "active_run_watchdog",
        status: "resolved", outcome: "blocked",
        ownerType: "board", returnOwnerAgentId: unrelatedAgentId,
        cause: scope === "cause" ? "uncertain_external_action" : action.cause,
        fingerprint: scope === "fingerprint" ? randomUUID() : action.fingerprint,
        nextAction: "Preserve this independent hold.",
        evidence: {
          runId: unrelatedRunId,
          automaticRecovery: {
            replay: scope === "replay" ? "conversation_continuation" : "blocked",
            actionOutcome: "unknown",
          },
        },
      }).returning();
      await request(createApp()).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
        .send(body).expect(200);
      const [after] = await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, unrelated!.id));
      expect(after).toEqual(unrelated);
    },
  );

  const protectedRecoveryEvidence = [
    { key: "workspaceRestoreFailure", value: "restore_failed" },
    { key: "workspaceRestoreRecovery", value: { schema: "paperclip.workspace-restore-recovery.v1" } },
    { key: "systemRecovery", value: { state: "pending" } },
  ] as const;

  it.each(protectedRecoveryEvidence)(
    "does not coalesce duplicate holds from a source with $key evidence",
    async ({ key, value }) => {
      const { action, siblings, body } = await seedDuplicateReconciliationHolds();
      const [source] = await db.update(issueRecoveryActions).set({
        evidence: { ...action.evidence, [key]: value },
      }).where(eq(issueRecoveryActions.id, action.id)).returning();
      await db.transaction(async (tx) => {
        await tx.select().from(issues).where(eq(issues.id, action.sourceIssueId)).for("update");
        await markExecutionReconciliation(tx as unknown as typeof db, source!, body.executionReconciliation, "operator");
      });
      for (const sibling of siblings) {
        const [after] = await db.select().from(issueRecoveryActions)
          .where(eq(issueRecoveryActions.id, sibling.id));
        expect(after).toEqual(sibling);
      }
    },
  );

  it.each(protectedRecoveryEvidence)(
    "preserves sibling $key evidence when reconciling ordinary duplicate holds",
    async ({ key, value }) => {
      const { sourceIssueId, siblings, body, action } = await seedDuplicateReconciliationHolds();
      const [protectedSibling] = await db.update(issueRecoveryActions).set({
        evidence: { ...siblings[0]!.evidence, [key]: value },
      }).where(eq(issueRecoveryActions.id, siblings[0]!.id)).returning();
      await request(createApp()).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
        .send(body).expect(200);
      const [after] = await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, protectedSibling!.id));
      expect(after).toEqual(protectedSibling);
      const [ordinarySibling] = await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, siblings[1]!.id));
      expect(ordinarySibling!.evidence).toMatchObject({
        continuationDelivery: "invalidated", coalescedIntoRecoveryActionId: action.id,
      });
    },
  );

  it("preserves an already reconciled sibling when reconciling ordinary duplicate holds", async () => {
    const { sourceIssueId, siblings, body, action } = await seedDuplicateReconciliationHolds();
    const [reconciledSibling] = await db.update(issueRecoveryActions).set({
      evidence: {
        ...siblings[0]!.evidence,
        executionReconciliation: { ...body.executionReconciliation, actorId: "previous-operator" },
        continuationDelivery: "pending",
      },
    }).where(eq(issueRecoveryActions.id, siblings[0]!.id)).returning();
    await request(createApp()).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send(body).expect(200);
    const [after] = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, reconciledSibling!.id));
    expect(after).toEqual(reconciledSibling);
    const [ordinarySibling] = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, siblings[1]!.id));
    expect(ordinarySibling!.evidence).toMatchObject({
      continuationDelivery: "invalidated", coalescedIntoRecoveryActionId: action.id,
    });
  });

  it("records retained workspace repair without coalescing holds or requesting a continuation", async () => {
    const { action, siblings, body } = await seedDuplicateReconciliationHolds();
    const [source] = await db.update(issueRecoveryActions).set({
      evidence: {
        ...action.evidence,
        workspaceRestoreFailure: "restore_failed",
        workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [] },
      },
    }).where(eq(issueRecoveryActions.id, action.id)).returning();
    await db.transaction(async (tx) => {
      await tx.select().from(issues).where(eq(issues.id, action.sourceIssueId)).for("update");
      await markExecutionReconciliation(tx as unknown as typeof db, source!, {
        ...body.executionReconciliation,
        workspaceRepairEvidence: "Recovered the retained workspace files and verified the saved manifest.",
      }, "operator", undefined, { workspaceRepairOnly: true });
    });
    const [repaired] = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, source!.id));
    expect(repaired!.evidence).toMatchObject({
      executionReconciliation: { runId: body.executionReconciliation.runId },
      continuationDelivery: "not_requested",
    });
    for (const sibling of siblings) {
      const [after] = await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, sibling.id));
      expect(after).toEqual(sibling);
    }
    const wake = vi.fn(async () => null);
    await deliverReconciledExecutions(db, wake);
    expect(wake).not.toHaveBeenCalled();
  });

  it("delivers a reconciled execution once across concurrent sweeps without a deferred duplicate", async () => {
    const { action, heartbeat } = await seedReconciledDelivery();
    let entered = 0;
    let release!: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      release = resolve;
    });
    const wake: typeof heartbeat.wakeup = async (...args) => {
      entered += 1;
      if (entered === 2) release();
      await bothEntered;
      return heartbeat.wakeup(...args);
    };
    await Promise.all([
      deliverReconciledExecutions(db, wake),
      deliverReconciledExecutions(db, wake),
    ]);
    const wakes = await db
      .select()
      .from(agentWakeupRequests)
      .where(
        eq(
          agentWakeupRequests.idempotencyKey,
          `execution-reconciliation:${action.id}`,
        ),
      );
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ status: "queued" });
    const [receipt] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(receipt!.evidence).toMatchObject({
      continuationDelivery: "delivered",
      continuationRunId: wakes[0]!.runId,
    });
  });

  it("reconciles a lost wake acknowledgement after the exact successor has already finished", async () => {
    const { action, heartbeat, companyId, previousRunId } =
      await seedReconciledDelivery();
    let successorId: string | undefined;
    await deliverReconciledExecutions(db, async (...args) => {
      const run = await heartbeat.wakeup(...args);
      expect(run).not.toBeNull();
      successorId = run!.id;
      expect(run!.retryOfRunId).toBe(previousRunId);
      throw new Error("fixture lost post-commit wake acknowledgement");
    });
    expect(successorId).toBeDefined();
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, successorId!));
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const wakes = await db
      .select()
      .from(agentWakeupRequests)
      .where(
        eq(
          agentWakeupRequests.idempotencyKey,
          `execution-reconciliation:${action.id}`,
        ),
      );
    expect(wakes).toHaveLength(1);
    const [successor] = await db
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.id, successorId!),
        ),
      );
    expect(successor).toMatchObject({
      status: "succeeded",
      retryOfRunId: previousRunId,
    });
    const [receipt] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(receipt!.evidence).toMatchObject({
      continuationDelivery: "delivered",
      continuationRunId: successorId,
    });
  });

  it.each(["owner", "status", "decision"] as const)(
    "rechecks the current reconciliation %s after the sweep read",
    async (changed) => {
      const { action, heartbeat, sourceIssueId, managerId } =
        await seedReconciledDelivery();
      await deliverReconciledExecutions(db, async (...args) => {
        if (changed === "owner")
          await db
            .update(issues)
            .set({ assigneeAgentId: managerId })
            .where(eq(issues.id, sourceIssueId));
        if (changed === "status")
          await db
            .update(issues)
            .set({ status: "done" })
            .where(eq(issues.id, sourceIssueId));
        if (changed === "decision")
          await db
            .update(issueRecoveryActions)
            .set({
              evidence: {
                ...action.evidence,
                executionReconciliation: {
                  ...(action.evidence.executionReconciliation as object),
                  runId: randomUUID(),
                },
              },
            })
            .where(eq(issueRecoveryActions.id, action.id));
        return heartbeat.wakeup(...args);
      });
      expect(
        await db
          .select()
          .from(agentWakeupRequests)
          .where(
            eq(
              agentWakeupRequests.idempotencyKey,
              `execution-reconciliation:${action.id}`,
            ),
          ),
      ).toHaveLength(0);
      const [receipt] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, action.id));
      expect(receipt!.evidence.continuationDelivery).toBe("pending");
    },
  );

  it("reports a reconciled continuation with an unrunnable workspace once instead of retrying every sweep", async () => {
    const { action, companyId, coderId, heartbeat, sourceIssueId } = await seedReconciledDelivery();
    const [coalesced] = await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId,
      kind: "active_run_watchdog",
      status: "resolved",
      outcome: "restored",
      ownerType: "board",
      returnOwnerAgentId: coderId,
      cause: "uncertain_external_action",
      fingerprint: `coalesced:${action.id}`,
      nextAction: "Follow primary continuation.",
      evidence: {
        continuationDelivery: "coalesced",
        coalescedIntoRecoveryActionId: action.id,
      },
    }).returning();
    await db.update(issues).set({
      projectId: null,
      executionWorkspaceId: null,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" } },
    }).where(eq(issues.id, sourceIssueId));
    const settings = instanceSettingsService(db);
    const prior = (await settings.getExperimental()).enableIsolatedWorkspaces;
    await settings.updateExperimental({ enableIsolatedWorkspaces: true });
    try {
      for (let sweep = 0; sweep < 3; sweep += 1)
        await deliverReconciledExecutions(db, heartbeat.wakeup);
    } finally {
      await settings.updateExperimental({ enableIsolatedWorkspaces: prior });
    }
    const comments = await db.select({ body: issueComments.body }).from(issueComments)
      .where(eq(issueComments.issueId, sourceIssueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("before dispatch because its workspace settings are not runnable");
    expect(await db.select().from(activityLog).where(and(
      eq(activityLog.entityId, sourceIssueId),
      eq(activityLog.action, "issue.workspace_preflight_blocked"),
    ))).toHaveLength(1);
    expect(await db.select().from(agentWakeupRequests).where(
      eq(agentWakeupRequests.idempotencyKey, `execution-reconciliation:${action.id}`),
    )).toHaveLength(1);
    const [task] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, sourceIssueId));
    expect(task!.status).toBe("blocked");
    const [receipt] = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(receipt!.evidence).toMatchObject({
      continuationDelivery: "invalidated",
      continuationInvalidatedReason: "workspace_worktree_requires_project",
    });
    const [settledCoalesced] = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, coalesced!.id));
    expect(settledCoalesced!.evidence.continuationDelivery).toBe("invalidated");
  });

  it("keeps reconciliation pending behind unrelated issue work without creating a second deferred outbox", async () => {
    const { action, heartbeat, sourceIssueId, companyId, coderId } =
      await seedReconciledDelivery();
    const occupiedRunId = randomUUID();
    await seedHeartbeatRun({
      companyId,
      agentId: coderId,
      runId: occupiedRunId,
      issueId: sourceIssueId,
      status: "queued",
    });
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    expect(
      await db
        .select()
        .from(agentWakeupRequests)
        .where(
          eq(
            agentWakeupRequests.idempotencyKey,
            `execution-reconciliation:${action.id}`,
          ),
        ),
    ).toHaveLength(0);
    const [occupied] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, occupiedRunId));
    expect(occupied!.contextSnapshot).toEqual({ issueId: sourceIssueId });
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, occupiedRunId));
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const wakes = await db
      .select()
      .from(agentWakeupRequests)
      .where(
        eq(
          agentWakeupRequests.idempotencyKey,
          `execution-reconciliation:${action.id}`,
        ),
      );
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.runId).not.toBe(occupiedRunId);
  });

  it("does not overwrite a newer reconciliation decision after a prior wake commits", async () => {
    const { action, heartbeat } = await seedReconciledDelivery();
    const newerEvidence = {
      ...action.evidence,
      continuationDelivery: "invalidated",
      operatorNote: "Do not continue after new evidence.",
    };
    await deliverReconciledExecutions(db, async (...args) => {
      const run = await heartbeat.wakeup(...args);
      expect(run).not.toBeNull();
      await db
        .update(issueRecoveryActions)
        .set({ evidence: newerEvidence })
        .where(eq(issueRecoveryActions.id, action.id));
      return run;
    });
    const [receipt] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(receipt!.evidence).toEqual(newerEvidence);
  });

  it("resolves an active recovery action and removes it from active projections", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:fingerprint",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp();

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Operator confirmed the source issue is complete.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "done",
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "owner_completed",
      resolutionNote: "Operator confirmed the source issue is complete.",
    });
    expect(resolved.body.recoveryAction.resolvedAt).toBeTruthy();
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
    expect(
      await db
        .select()
        .from(issueInboxArchives)
        .where(eq(issueInboxArchives.issueId, sourceIssueId)),
    ).toHaveLength(1);

    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(detail.body.activeRecoveryAction).toBeNull();

    const activityRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, sourceIssueId));
    expect(activityRows.map((row) => row.action)).toEqual(
      expect.arrayContaining(["issue.updated", "issue.recovery_action_resolved"]),
    );
  });

  it.each(["ask_user_questions", "request_confirmation"] as const)("does not retry past a new pending %s", async (kind) => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "blocked", assigneeAgentId: coderId }).where(eq(issues.id, sourceIssueId));
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId, kind: "deliberate_wait_without_target", ownerType: "board",
      returnOwnerAgentId: coderId, cause: "deliberate_wait_without_target", fingerprint: "disposition:pending-interaction",
      nextAction: "Review the outcome.", wakePolicy: { type: "board_escalation" },
    });
    const [interaction] = await db.insert(issueThreadInteractions).values({
      companyId, issueId: sourceIssueId, kind, status: "pending", createdByAgentId: coderId,
      payload: kind === "request_confirmation"
        ? { version: 1, prompt: "Confirm the next step." }
        : { version: 1, questions: [{ id: "next", prompt: "Which step?", selectionMode: "single", options: [{ id: "a", label: "A" }] }] },
    }).returning();
    const wake = vi.fn(async () => null);
    const app = createApp(undefined, { recoveryActionEnqueueWakeup: wake });
    const body = { actionId: action.id, outcome: "restored", sourceIssueStatus: "todo" };
    const denied = await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(409);
    expect(denied.body.details?.code).toBe("disposition_recovery_interaction_pending");
    expect(wake).not.toHaveBeenCalled();
    expect(await db.select().from(issues).where(eq(issues.id, sourceIssueId))).toEqual([
      expect.objectContaining({ status: "blocked", assigneeAgentId: coderId }),
    ]);
    expect(await issueRecoveryActionService(db).getActiveForIssue(companyId, sourceIssueId)).toMatchObject({ id: action.id });
    expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interaction!.id))).toEqual([
      expect.objectContaining({ status: "pending" }),
    ]);
    expect(await db.select().from(activityLog).where(eq(activityLog.entityId, sourceIssueId))).toHaveLength(0);
    // A settled interaction must not leave a permanent retry veto.
    await db.update(issueThreadInteractions).set({ status: "resolved", resolvedAt: new Date() }).where(eq(issueThreadInteractions.id, interaction!.id));
    await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(200);
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("retries an exhausted disposition action once, preserving the owner and audit trail", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "blocked", assigneeAgentId: coderId }).where(eq(issues.id, sourceIssueId));
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId, kind: "deliberate_wait_without_target", ownerType: "board",
      previousOwnerAgentId: coderId, returnOwnerAgentId: coderId, cause: "deliberate_wait_without_target",
      fingerprint: "disposition:exhausted", evidence: { terminalReason: "unchanged_source_state_exhausted", sourceAttemptCount: 2, sourceMaxAttempts: 2 },
      nextAction: "Review the outcome.", wakePolicy: { type: "board_escalation" },
    });
    const wake = vi.fn(async () => null);
    const app = createApp(undefined, { recoveryActionEnqueueWakeup: wake });
    const body = { actionId: action.id, outcome: "restored", sourceIssueStatus: "todo" };
    const first = await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(200);
    expect(first.body.issue).toMatchObject({ status: "todo", assigneeAgentId: coderId, activeRecoveryAction: null });
    expect(first.body.recoveryAction).toMatchObject({ id: action.id, status: "resolved", outcome: "handed_back" });
    await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(200);
    expect(wake).toHaveBeenCalledTimes(1);
    const logs = await db.select().from(activityLog).where(eq(activityLog.entityId, sourceIssueId));
    expect(logs.filter(entry => entry.action === "issue.recovery_action_resolved")).toHaveLength(1);
    expect((await db.select().from(issues).where(eq(issues.id, sourceIssueId)))[0]).toMatchObject({ status: "todo", assigneeAgentId: coderId });
  });

  it("hands restored work back to the recorded return owner and records the outcome", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: coderId })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "workspace_validation",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "workspace_validation_failed",
      fingerprint: "workspace:fingerprint",
      evidence: { latestRunId: "run-1" },
      nextAction: "Repair the workspace and hand the issue back.",
      wakePolicy: { type: "wake_owner" },
    });

    const enqueueRecoveryActionWakeup = vi.fn(async () => null);
    const resolved = await request(createApp(undefined, {
      recoveryActionEnqueueWakeup: enqueueRecoveryActionWakeup,
    }))
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "todo",
        resolutionNote: "Workspace repaired.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "todo",
      assigneeAgentId: coderId,
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "handed_back",
    });
    expect(enqueueRecoveryActionWakeup).toHaveBeenCalledWith(
      coderId,
      expect.objectContaining({
        reason: "issue_recovery_action_restored",
        payload: expect.objectContaining({ issueId: sourceIssueId, recoveryActionId: action.id }),
      }),
    );
  });

  it("does not enqueue a restored wake when todo status and assignee are unchanged", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "todo", assigneeAgentId: coderId })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "workspace_validation",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "workspace_validation_failed",
      fingerprint: "workspace:already-restored",
      evidence: { latestRunId: "run-1" },
      nextAction: "Confirm the workspace remains healthy.",
      wakePolicy: { type: "wake_owner" },
    });

    const enqueueRecoveryActionWakeup = vi.fn(async () => null);
    await request(createApp(undefined, {
      recoveryActionEnqueueWakeup: enqueueRecoveryActionWakeup,
    }))
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "todo",
        resolutionNote: "Workspace was already restored.",
      })
      .expect(200);

    expect(enqueueRecoveryActionWakeup).not.toHaveBeenCalled();
  });

  it("resolves an active recovery action by returning the source issue to todo", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:try-again",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "todo",
        resolutionNote: "Try the source issue again.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "todo",
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "restored",
      resolutionNote: "Try the source issue again.",
    });
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
  });

  it("marks a recovery action stale when a blocked source issue is manually moved to todo", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:manual-restore",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const patched = await request(app)
      .patch(`/api/issues/${sourceIssueId}`)
      .send({ status: "todo" })
      .expect(200);

    expect(patched.body).toMatchObject({
      id: sourceIssueId,
      status: "todo",
      activeRecoveryAction: null,
    });

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote: "Recovery action became stale because the source issue was manually moved from blocked to todo.",
    });
    expect(actionRow?.resolvedAt).toBeTruthy();
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();

    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(detail.body.activeRecoveryAction).toBeNull();

    const activityRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, sourceIssueId));
    expect(activityRows.map((row) => row.action)).toEqual(
      expect.arrayContaining(["issue.updated", "issue.recovery_action_resolved"]),
    );
    expect(activityRows.find((row) => row.action === "issue.recovery_action_resolved")?.details).toMatchObject({
      source: "source_revalidation",
      trigger: "issue_update",
    });
  });

  it("folds stale recovery during read projection after the source issue reaches done", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:done-projection",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, sourceIssueId));
    const app = createApp();

    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);

    expect(detail.body).toMatchObject({
      id: sourceIssueId,
      status: "done",
      activeRecoveryAction: null,
    });
    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote: "Recovery action became stale because the source issue reached done.",
    });
    expect(actionRow?.resolvedAt).toBeTruthy();

    const activityRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, sourceIssueId));
    expect(activityRows.find((row) => row.action === "issue.recovery_action_resolved")?.details).toMatchObject({
      source: "source_revalidation",
      trigger: "read_projection",
      recoveryActionId: action.id,
    });
    expect(activityRows.find((row) => row.action === "issue.recovery_action_resolved")).toMatchObject({
      actorType: "system", actorId: "recovery", agentId: null,
    });
  });

  it.each(["done", "cancelled"])("keeps one workspace owner hold across reads and sweeps of a %s task", async (status) => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    const owner = { token: randomUUID(), hostname: "old-controller.invalid", pid: 42, processStartedAt: new Date(0).toISOString() };
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId: coderId, nativeIssueId: sourceIssueId,
      runtimeMode: "native", status: "failed", finishedAt: new Date(),
      runnerProfileJson: { nativeWorkspaceFinalizationOwner: owner },
    });
    await db.update(issues).set({ status }).where(eq(issues.id, sourceIssueId));
    const userId = "board-reader";
    const app = createApp({ type: "board", source: "local_implicit", userId });
    const copyback = vi.fn();
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    let firstAction: typeof issueRecoveryActions.$inferSelect | undefined;
    for (let tick = 0; tick < 3; tick += 1) {
      expect(await withNativeWorkspaceFinalizationOwnership({ db, companyId, runId }, copyback)).toEqual({ acquired: false, reason: "owner_unverified" });
      const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
      expect(detail.body.activeRecoveryAction).toMatchObject({
        cause: "native_workspace_finalization_owner_unverified", status: "active", attemptCount: 1,
      });
      await request(app).get(`/api/companies/${companyId}/issues?view=compact`).expect(200);
      await request(app).get(`/api/issues/${sourceIssueId}/recovery-actions`).expect(200);
      await recovery.reconcileStrandedAssignedIssues();
      const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      expect(actions).toHaveLength(1);
      firstAction ??= actions[0]!;
      expect(actions[0]).toEqual(firstAction);
    }
    expect(copyback).not.toHaveBeenCalled();
    expect(await issueService(db).list(companyId, { touchedByUserId: userId })).toEqual([]);
    expect(await db.select().from(activityLog).where(eq(activityLog.entityId, sourceIssueId))).toHaveLength(0);

    // Only clearing the exact physical owner receipt makes this hold stale.
    await db.update(heartbeatRuns).set({ runnerProfileJson: {} }).where(eq(heartbeatRuns.id, runId));
    const cleared = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(cleared.body.activeRecoveryAction).toBeNull();
    const rows = await db.select().from(activityLog).where(eq(activityLog.entityId, sourceIssueId));
    expect(rows).toEqual([expect.objectContaining({ actorType: "system", actorId: "recovery", action: "issue.recovery_action_resolved" })]);
    expect(await issueService(db).list(companyId, { touchedByUserId: userId })).toEqual([]);
  });

  it("keeps active recovery visible when a plain comment does not create a live path", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:plain-comment",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    await request(app)
      .post(`/api/issues/${sourceIssueId}/comments`)
      .send({ body: "I am looking at this, but not changing the disposition." })
      .expect(201);

    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({
      id: action.id,
      status: "active",
    });
    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(detail.body.activeRecoveryAction).toMatchObject({ id: action.id });
  });

  it("folds stale recovery when a structured resume comment restores todo dispatch", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:resume-comment",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    await request(app)
      .post(`/api/issues/${sourceIssueId}/comments`)
      .send({ body: "Resume this now.", resume: true })
      .expect(201);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("todo");
    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote: "Recovery action became stale because the source issue was manually moved from blocked to todo.",
    });
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();

    const activityRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, sourceIssueId));
    expect(activityRows.find((row) => row.action === "issue.recovery_action_resolved")?.details).toMatchObject({
      source: "source_revalidation",
      trigger: "comment",
      recoveryActionId: action.id,
    });
  });

  it("rejects peer-agent source issue updates that would hide another owner's recovery action", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:peer-status-update",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp({
      type: "agent",
      agentId: coderId,
      companyId,
      runId: randomUUID(),
      source: "agent_jwt",
    });

    await request(app)
      .patch(`/api/issues/${sourceIssueId}`)
      .send({ status: "todo" })
      .expect(403);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("blocked");
    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "active",
      outcome: null,
      resolvedAt: null,
    });
  });

  it("rejects peer-agent recovery action resolution on a board-owned source issue", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:peer-resolution",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp({
      type: "agent",
      agentId: coderId,
      companyId,
      runId: randomUUID(),
      source: "agent_jwt",
    });

    await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Peer agent should not be able to clear this recovery.",
      })
      .expect(403);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("blocked");
    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "active",
      outcome: null,
      resolvedAt: null,
    });
  });

  it("keeps the named recovery owner from completing a board-owned source issue", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:owner-resolution",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const runId = randomUUID();
    const app = createApp({
      type: "agent",
      agentId: managerId,
      companyId,
      runId,
      source: "agent_jwt",
    });
    await seedHeartbeatRun({
      companyId,
      agentId: managerId,
      runId,
      issueId: sourceIssueId,
    });

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Recovery owner verified the work was intentionally completed.",
      })
      .expect(403);

    expect(resolved.body.details?.code).toBe("recovery_source_authority_required");
    const [sourceAfter, actionAfter] = await Promise.all([
      db.select().from(issues).where(eq(issues.id, sourceIssueId)).then((rows) => rows[0]),
      db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, action.id)).then((rows) => rows[0]),
    ]);
    expect(sourceAfter).toMatchObject({ status: "blocked", assigneeUserId: "board-user" });
    expect(actionAfter).toMatchObject({ status: "active", outcome: null });
  });

  it("rejects blocked recovery resolution when the source issue has no first-class blockers", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:blocked-without-blocker",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Choose a disposition with a live continuation path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const rejected = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "blocked",
        sourceIssueStatus: "blocked",
      })
      .expect(422);

    expect(rejected.body.error).toContain("requires an unresolved first-class blocker");

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("in_progress");

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "active",
      outcome: null,
      resolvedAt: null,
    });
  });

  it("allows blocked recovery resolution when the source issue has an unresolved first-class blocker", async () => {
    const { companyId, managerId, sourceIssueId, prefix } = await seedCompany();
    const blockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId,
      title: "Unblock recovery disposition",
      status: "todo",
      priority: "medium",
      assigneeAgentId: managerId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: sourceIssueId,
      type: "blocks",
    });
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:blocked-with-blocker",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Wait for the blocker before continuing.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "blocked",
        sourceIssueStatus: "blocked",
        resolutionNote: "The source issue is explicitly blocked by a follow-up.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "blocked",
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "blocked",
      resolutionNote: "The source issue is explicitly blocked by a follow-up.",
    });
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
  });

  it("rejects false-positive recovery resolution without an explicit source issue status", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:fingerprint",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Confirm whether the issue is actually stranded.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "false_positive",
        resolutionNote: "The source issue still has a live execution path.",
      })
      .expect(400);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("in_progress");

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "active",
      outcome: null,
      resolutionNote: null,
    });
  });

  it("allows false-positive recovery resolution to restore a blocked source issue in the same request", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:false-positive-unblock",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Confirm whether the issue is actually stranded.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "false_positive",
        sourceIssueStatus: "in_review",
        resolutionNote: "Recovery signal was stale; return to review.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "in_review",
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "false_positive",
      resolutionNote: "Recovery signal was stale; return to review.",
    });
  });

  it("enforces company scope when resolving recovery actions", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:fingerprint",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp({
      type: "agent",
      agentId: randomUUID(),
      companyId: randomUUID(),
      runId: randomUUID(),
      source: "agent_jwt",
    });

    await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
      })
      .expect(404);

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow?.status).toBe("active");
  });
});
