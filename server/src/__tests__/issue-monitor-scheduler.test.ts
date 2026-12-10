import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME, type MonitorTargetFingerprint } from "@paperclipai/shared";
import {
  costEvents,
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  companySkills,
  completionContracts,
  createDb,
  documentRevisions,
  documents,
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issueRecoveryActions,
  issueDocuments,
  issues,
  issueTimers,
  nativeRunFinalizations,
  nativeRunResults,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { shouldQueueFollowupForRunningIssueWake } from "../services/heartbeat/queue.ts";
import { issueTimerService } from "../services/issue-timers.ts";
import { monitorTargetKey } from "../services/heartbeat/issue-monitor-change-gate.ts";
import { deliverReconciledExecutions } from "../services/execution-recovery-resolution.ts";
import { normalizeIssueExecutionPolicy, parseIssueExecutionState } from "../services/issue-execution-policy.ts";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import { resolveAndRetainRunTrustPreset } from "../services/run-trust-preset.js";
import { issueWithinResolvedLowTrustBoundary } from "../services/low-trust-runtime-containment.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";

import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
// These process fixtures do not consume skills. Keep the real scheduler,
// execution lifecycle and selection snapshot, without a cold catalog expansion
// competing with the monitor's existing three-second settlement assertion.
vi.mock("../services/company-skills.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/company-skills.js")>();
  return { ...actual, companySkillService: (...args: Parameters<typeof actual.companySkillService>) => {
    const service = actual.companySkillService(...args);
    return { ...service, withRuntimeSkillEntries: async <T>(_companyId: string,
      options: Parameters<typeof service.withRuntimeSkillEntries>[1],
      consume: (entries: Awaited<ReturnType<typeof service.listRuntimeSkillEntries>>) => T | Promise<T>) => {
      await options.selectVersions?.([]);
      return consume([]);
    } };
  } };
});
const external = resolveExternalTestDatabaseUrl("PAPERCLIP_ISSUE_MONITOR_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue monitor scheduler tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issue monitor scheduler", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const seededAgentIds = new Set<string>();

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-monitor-");
    db = createDb(external ?? tempDb!.connectionString);
  }, 20_000);

  async function waitForHeartbeatIdle(timeoutMs = 3_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const active = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(sql`${heartbeatRuns.status} in ('queued', 'running', 'scheduled_retry')`);
      if (active.length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("Timed out waiting for issue monitor heartbeat runs to settle");
  }

  async function heartbeatSideEffectFingerprint() {
    const [active, events, activity, leases, runtimeServices] = await Promise.all([
      db
        .select({ count: sql<number>`count(*)` })
        .from(heartbeatRuns)
        .where(sql`${heartbeatRuns.status} in ('queued', 'running', 'scheduled_retry')`),
      db.select({ count: sql<number>`count(*)` }).from(heartbeatRunEvents),
      db.select({ count: sql<number>`count(*)` }).from(activityLog),
      db.select({ count: sql<number>`count(*)` }).from(environmentLeases),
      db.select({ count: sql<number>`count(*)` }).from(workspaceRuntimeServices),
    ]);

    return [
      active[0]?.count ?? 0,
      events[0]?.count ?? 0,
      activity[0]?.count ?? 0,
      leases[0]?.count ?? 0,
      runtimeServices[0]?.count ?? 0,
    ].join(":");
  }

  async function waitForHeartbeatSideEffectsSettled(timeoutMs = 5_000, quietMs = 500) {
    const deadline = Date.now() + timeoutMs;
    let previous = "";
    let stableSince = Date.now();
    while (Date.now() < deadline) {
      const current = await heartbeatSideEffectFingerprint();
      const activeCount = Number(current.split(":")[0] ?? 0);
      if (current !== previous || activeCount > 0) {
        previous = current;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= quietMs) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("Timed out waiting for issue monitor heartbeat side effects to settle");
  }

  async function cleanupRows() {
    await waitForHeartbeatSideEffectsSettled();
    await db.delete(heartbeatRunEvents);
    await db.delete(issueRecoveryActions);
    await db.delete(issueComments);
    await db.delete(documentRevisions);
    await db.delete(issueDocuments);
    await db.delete(documents);
    await db.delete(activityLog);
    await db.delete(environmentLeases);
    await db.delete(workspaceRuntimeServices);
    await db.delete(nativeRunFinalizations);
    await db.delete(nativeRunResults);
    await db.delete(completionContracts);
    await db.delete(issues);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(companies);
  }

  afterEach(async () => {
    // The no-op process fixtures deliberately leave no task disposition. The
    // real lifecycle can now leave a bounded, scheduled repair after the
    // monitor assertions. Cancel that remaining work only during teardown.
    const heartbeat = heartbeatService(db);
    await heartbeat.drainActiveRunExecutions();
    const pending = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(sql`${heartbeatRuns.status} in ('queued', 'running', 'scheduled_retry')`);
    for (const run of pending) await heartbeat.cancelRun(run.id, "Monitor fixture teardown", { suppressImmediateRecovery: true });
    await heartbeat.drainActiveRunExecutions();
    seededAgentIds.clear();
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await cleanupRows();
        return;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw lastError;
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedFixture(input?: {
    agentStatus?: "active" | "paused";
    issueStatus?: "in_progress" | "in_review";
    monitorAttemptCount?: number;
    monitor?: Record<string, unknown>;
    monitorState?: Record<string, unknown>;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const nextCheckAt = new Date("2026-04-11T12:30:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    const monitorAttemptCount = input?.monitorAttemptCount ?? 0;
    const monitor: Record<string, unknown> = {
      nextCheckAt: nextCheckAt.toISOString(),
      notes: "Check deploy",
      scheduledBy: "assignee",
      ...(input?.monitor ?? {}),
    };

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Monitor Bot",
      role: "engineer",
      status: input?.agentStatus ?? "active",
      adapterType: "process",
      adapterConfig: {
        command: process.execPath,
        args: ["-e", ""],
        cwd: process.cwd(),
      },
      runtimeConfig: {
        heartbeat: {
          enabled: false,
          wakeOnDemand: true,
        },
      },
      permissions: {},
    });
    seededAgentIds.add(agentId);

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Watch external deploy",
      status: input?.issueStatus ?? "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [],
        monitor,
      },
      executionState: {
        status: "idle",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        monitor: {
          status: "scheduled",
          nextCheckAt: nextCheckAt.toISOString(),
          lastTriggeredAt: null,
          attemptCount: monitorAttemptCount,
          notes: "Check deploy",
          scheduledBy: "assignee",
          serviceName: typeof monitor.serviceName === "string" ? monitor.serviceName : null,
          externalRef: typeof monitor.externalRef === "string" ? monitor.externalRef : null,
          timeoutAt: typeof monitor.timeoutAt === "string" ? monitor.timeoutAt : null,
          maxAttempts: typeof monitor.maxAttempts === "number" ? monitor.maxAttempts : null,
          recoveryPolicy: typeof monitor.recoveryPolicy === "string" ? monitor.recoveryPolicy : null,
          clearedAt: null,
          clearReason: null,
          ...(input?.monitorState ?? {}),
        },
      },
      monitorNextCheckAt: nextCheckAt,
      monitorAttemptCount,
      monitorNotes: "Check deploy",
      monitorScheduledBy: "assignee",
    });

    return { companyId, agentId, issueId, nextCheckAt };
  }

  it("triggers due issue monitors once and clears the one-shot schedule", async () => {
    const { issueId, agentId } = await seedFixture();
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");
    const [before] = await db.select().from(issues).where(eq(issues.id, issueId));
    const unrelatedPolicy = { commentRequired: false, futureAuthorization: { preserve: true } };
    await db.update(issues).set({ executionPolicy: { ...before.executionPolicy, ...unrelatedPolicy } }).where(eq(issues.id, issueId));

    const result = await heartbeat.tickIssueMonitors(tickAt);

    expect(result.triggered).toBe(1);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    expect(issue.monitorNextCheckAt).toBeNull();
    expect(issue.executionPolicy).toMatchObject(unrelatedPolicy);
    expect(issue.monitorAttemptCount).toBe(1);
    expect(issue.monitorLastTriggeredAt?.toISOString()).toBe(tickAt.toISOString());
    expect(normalizeIssueExecutionPolicy(issue.executionPolicy ?? null)?.monitor ?? null).toBeNull();
    expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
      status: "triggered",
      lastTriggeredAt: tickAt.toISOString(),
      attemptCount: 1,
    });

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.reason).toBe("issue_monitor_due");

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId))
      .then((rows) => rows.map((row) => row.action));
    expect(activity).toContain("issue.monitor_triggered");
  });

  it("preserves a due monitor through native execution and dispatches once after release", async () => {
    const { companyId, issueId, agentId, nextCheckAt } = await seedFixture();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId,
      runtimeMode: "native", status: "running", contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    const heartbeat = heartbeatService(db);
    expect((await heartbeat.tickTimers(new Date("2026-04-11T12:31:00.000Z"))).enqueued).toBe(0);
    const [waiting] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(waiting.monitorNextCheckAt).toEqual(nextCheckAt);
    expect(waiting.monitorWakeRequestedAt).toBeNull();
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
    expect((await heartbeat.tickTimers(new Date("2026-04-11T12:32:00.000Z"))).enqueued).toBe(1);
    expect((await heartbeat.tickTimers(new Date("2026-04-11T12:33:00.000Z"))).enqueued).toBe(0);
    const [triggered] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(triggered.monitorNextCheckAt).toBeNull();
    expect(triggered.monitorAttemptCount).toBe(1);
    expect((await db.select().from(agentWakeupRequests)).filter(wake => wake.reason === "issue_monitor_due")).toHaveLength(1);
  });

  // Before the fresh-continuation fallback this hold deferred the monitor for
  // a person. The due monitor is an ordinary continuation: it now settles the
  // hold and starts one fresh run, without replaying the interrupted execution.
  it("continues a held task in a fresh run when its monitor is due, without replaying uncertain execution", async () => {
    const { companyId, issueId, agentId } = await seedFixture();
    const sourceRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId,
      runtimeMode: "legacy", status: "interrupted", errorCode: "process_lost",
      finishedAt: new Date(), contextSnapshot: { issueId } });
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId,
      kind: "active_run_watchdog", status: "active", ownerType: "board",
      cause: "legacy_execution_requires_reconciliation", fingerprint: sourceRunId,
      evidence: { runId: sourceRunId }, nextAction: "Inspect the interrupted execution before continuing." }).returning();
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");
    // The due monitor reaches the fallback, which records one pending fresh
    // continuation and coalesces the monitor wake into it.
    await heartbeat.tickTimers(tickAt);
    const [settled] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold!.id));
    expect(settled).toMatchObject({ status: "resolved", outcome: "restored" });
    expect(settled!.evidence).toMatchObject({ continuationDelivery: "pending",
      freshContinuation: { sourceRunId, trigger: "continuation_wake" } });
    // The continuation worker starts it once, as a fresh session.
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const successors = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, sourceRunId));
    expect(successors).toHaveLength(1);
    expect(successors[0]!.contextSnapshot).toMatchObject({ forceFreshSession: true, previousRunId: sourceRunId });
  });

  it("recovers a rejected native monitor call and delivers the corrected schedule once", async () => {
    const { companyId, issueId, agentId } = await seedFixture();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId,
      runtimeMode: "native", status: "running", contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId, executionPolicy: null, executionState: null,
      monitorNextCheckAt: null, monitorNotes: null, monitorScheduledBy: null }).where(eq(issues.id, issueId));
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, issueId, agentId, runId });
    const monitor = { nextCheckAt: new Date(Date.now() + 60_000).toISOString(), notes: "Inspect pending CI." };
    const call = (arguments_: Record<string, unknown>) => authority.execute({
      tool: "set_task_monitor", callId: randomUUID(), arguments: arguments_,
    });
    try {
      await expect(call({ idempotencyKey: "check-ci", ...monitor })).rejects.toThrow();
      const [unchanged] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(unchanged.monitorNextCheckAt).toBeNull();
      expect(unchanged.executionPolicy).toBeNull();
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(run.resultJson?.semanticToolReceipts).toBeUndefined();
      expect(await db.select().from(activityLog).where(eq(activityLog.entityId, issueId))).toHaveLength(0);
      expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);

      const corrected = { idempotencyKey: "check-ci", monitor };
      await expect(call(corrected)).resolves.toMatchObject({ monitor: { ...monitor, status: "scheduled" }, replayed: false });
      await expect(call(corrected)).resolves.toMatchObject({ replayed: true });
      const [scheduled] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(scheduled.monitorNextCheckAt?.toISOString()).toBe(monitor.nextCheckAt);
      expect(scheduled.monitorScheduledBy).toBe("assignee");
      const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
      expect(activity.filter(row => row.action === "issue.monitor_scheduled")).toHaveLength(1);
    } finally {
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
    }

    const heartbeat = heartbeatService(db);
    const tickAt = new Date(Date.parse(monitor.nextCheckAt) + 1_000);
    expect((await heartbeat.tickTimers(tickAt)).enqueued).toBe(1);
    expect((await heartbeat.tickTimers(new Date(tickAt.getTime() + 1_000))).enqueued).toBe(0);
    const [triggered] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(triggered.monitorNextCheckAt).toBeNull();
    expect(triggered.monitorAttemptCount).toBe(1);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakes.filter(wake => wake.reason === "issue_monitor_due")).toHaveLength(1);
  });

  it("keeps low-trust limits on the run a reviewer's self-wake starts", async () => {
    const { companyId, issueId, agentId } = await seedFixture();
    const runId = randomUUID();
    const policy = { trustPreset: "low_trust_review", authorizationPolicy: { trustPreset: "low_trust_review",
      trustBoundary: { mode: "low_trust_review", companyId, rootIssueId: issueId } } };
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId,
      runtimeMode: "native", status: "running", contextSnapshot: { issueId, executionPolicy: policy } });
    await db.update(issues).set({ executionRunId: runId, executionPolicy: null, executionState: null,
      visibility: "private", privacyRootIssueId: issueId,
      monitorNextCheckAt: null, monitorNotes: null, monitorScheduledBy: null }).where(eq(issues.id, issueId));
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, issueId, agentId, runId });
    const monitor = { nextCheckAt: new Date(Date.now() + 60_000).toISOString(), notes: "Check the review again." };
    const call = (idempotencyKey: string) => authority.execute({
      tool: "set_task_monitor", callId: randomUUID(), arguments: { idempotencyKey, monitor },
    });
    try {
      await expect(call("run-only-trust")).rejects.toThrow(/runtime:manage/);
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]!.monitorNextCheckAt).toBeNull();
      await db.update(agents).set({ permissions: { trustPreset: "low_trust_review" } }).where(eq(agents.id, agentId));
      await db.update(issues).set({ executionPolicy: policy }).where(eq(issues.id, issueId));
      await expect(call("task-trust")).resolves.toMatchObject({ monitor: { status: "scheduled" } });
    } finally {
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
    }
    expect((await heartbeatService(db).tickTimers(new Date(Date.parse(monitor.nextCheckAt) + 1_000))).enqueued).toBe(1);
    const [woken] = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)))
      .filter(run => run.id !== runId);
    expect(woken).toBeDefined();
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, woken!.id));
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const retained = await resolveAndRetainRunTrustPreset(db, { companyId, agentId, runId: woken!.id,
      agent: { companyId, permissions: agent!.permissions }, issue: { companyId, executionPolicy: issue!.executionPolicy } });
    expect(retained.trustPreset).toMatchObject({ kind: "low_trust_review", boundary: { rootIssueId: issueId } });
  });

  it("refuses a low-trust self-wake on a human-directed task outside the boundary", async () => {
    // A board user directed a projectless task to a reviewer whose boundary
    // covers only one project. The directed run may work the exact task, but a
    // system monitor wake carries no human request, so its run would fail setup.
    const { companyId, issueId, agentId } = await seedFixture();
    const runId = randomUUID();
    const boundaryProjectId = randomUUID();
    const permissions = { trustPreset: "low_trust_review", authorizationPolicy: { trustPreset: "low_trust_review",
      trustBoundary: { mode: "low_trust_review", companyId, projectIds: [boundaryProjectId] } } };
    await db.update(agents).set({ permissions }).where(eq(agents.id, agentId));
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId,
      runtimeMode: "native", status: "running", contextSnapshot: { issueId } });
    await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation", reason: "issue_commented",
      status: "claimed", runId, requestedByActorType: "user", requestedByActorId: "board-user",
      payload: { issueId, _paperclipWakeContext: { source: "issue.comment" } } });
    await db.update(issues).set({ executionRunId: runId, executionPolicy: null, executionState: null,
      visibility: "private", privacyRootIssueId: issueId,
      monitorNextCheckAt: null, monitorNotes: null, monitorScheduledBy: null }).where(eq(issues.id, issueId));
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, issueId, agentId, runId });
    const monitor = { nextCheckAt: new Date(Date.now() + 60_000).toISOString(), notes: "Check CI again." };
    try {
      await expect(authority.execute({ tool: "set_task_monitor", callId: randomUUID(),
        arguments: { idempotencyKey: "directed-outside-boundary", monitor } })).rejects.toThrow(/runtime:manage/);
      const [unchanged] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(unchanged.monitorNextCheckAt).toBeNull();
      expect(unchanged.executionPolicy).toBeNull();

      // The same reviewer keeps its self-wake once the task is inside its boundary.
      await db.update(agents).set({ permissions: { ...permissions, authorizationPolicy: { ...permissions.authorizationPolicy,
        trustBoundary: { ...permissions.authorizationPolicy.trustBoundary, issueIds: [issueId] } } } })
        .where(eq(agents.id, agentId));
      await expect(authority.execute({ tool: "set_task_monitor", callId: randomUUID(),
        arguments: { idempotencyKey: "inside-boundary", monitor } })).resolves.toMatchObject({ monitor: { status: "scheduled" } });

      // Clearing schedules no wake, so the directed run can still remove its own
      // saved monitor after the task falls outside the boundary again.
      await db.update(agents).set({ permissions }).where(eq(agents.id, agentId));
      await expect(authority.execute({ tool: "set_task_monitor", callId: randomUUID(),
        arguments: { idempotencyKey: "directed-clear", monitor: null } })).resolves.toMatchObject({ monitor: { nextCheckAt: null } });
      const [cleared] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(cleared.monitorNextCheckAt).toBeNull();
    } finally {
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
    }
  });

  it("covers root-issue descendants for a low-trust self-wake in one bounded ancestry query", async () => {
    const { companyId, issueId: rootIssueId } = await seedFixture();
    const prefix = (await db.select().from(companies).where(eq(companies.id, companyId)))[0]!.issuePrefix;
    const childId = randomUUID();
    const grandchildId = randomUUID();
    const siblingId = randomUUID();
    await db.insert(issues).values([
      { id: childId, companyId, title: "Child", parentId: rootIssueId, issueNumber: 2, identifier: `${prefix}-2` },
      { id: grandchildId, companyId, title: "Grandchild", parentId: childId, issueNumber: 3, identifier: `${prefix}-3` },
      { id: siblingId, companyId, title: "Unrelated", issueNumber: 4, identifier: `${prefix}-4` },
    ]);
    const boundary = { mode: "low_trust_review", companyId, rootIssueId } as Parameters<
      typeof issueWithinResolvedLowTrustBoundary>[0]["boundary"];
    // A dedicated client so the meter is installed before its first statement.
    const url = external ?? tempDb!.connectionString;
    const metered = createDb(url);
    const meter = meterDatabaseStatements(metered, url);
    const covers = (id: string, scope = boundary) =>
      issueWithinResolvedLowTrustBoundary({ db: metered, boundary: scope, issue: { companyId, id, projectId: null } });
    try {
      await metered.execute(sql`select 1`);
      const before = meter.read();
      meter.startLog();
      // Two levels of parents still cost one statement and one round trip.
      await expect(covers(grandchildId)).resolves.toBe(true);
      const log = meter.stopLog();
      const after = meter.read();
      expect({ statements: after.statements - before.statements, waits: after.waits - before.waits },
        log.map(entry => entry.sql).join("\n---\n")).toEqual({ statements: 1, waits: 1 });
      await expect(covers(childId)).resolves.toBe(true);
      await expect(covers(siblingId)).resolves.toBe(false);
      await expect(covers(grandchildId, { ...boundary, companyId: randomUUID() })).resolves.toBe(false);
    } finally {
      meter.uninstall();
      await metered.$client.end({ timeout: 1 });
    }
  });

  it.each(["replaced", "cleared", "reassigned", "completed"] as const)("fences a monitor %s after claim but before wake admission", async (change) => {
    const { companyId, issueId, agentId } = await seedFixture();
    const replacementAt = new Date("2026-04-11T13:30:00.000Z");
    let raced = false;
    const racingDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== "transaction") return Reflect.get(target, property, receiver);
        return async (callback: Parameters<typeof db.transaction>[0]) => {
          const result = await db.transaction(callback);
          const claimed = result as { id?: string; monitorWakeRequestedAt?: Date } | undefined;
          if (!raced && claimed?.id === issueId && claimed.monitorWakeRequestedAt) {
            raced = true;
            await db.update(issues).set(change === "replaced" ? {
              monitorNextCheckAt: replacementAt, monitorWakeRequestedAt: null,
              executionPolicy: { monitor: { nextCheckAt: replacementAt.toISOString(), notes: "Replacement check", scheduledBy: "assignee" } },
            } : change === "cleared" ? { monitorNextCheckAt: null, monitorWakeRequestedAt: null, executionPolicy: null }
              : change === "reassigned" ? { assigneeAgentId: null } : { status: "done" })
              .where(eq(issues.id, issueId));
          }
          return result;
        };
      },
    });
    expect((await heartbeatService(racingDb).tickTimers(new Date("2026-04-11T12:31:00.000Z"))).enqueued).toBe(0);
    expect(raced).toBe(true);
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId)))
      .filter(wake => wake.reason === "issue_monitor_due")).toHaveLength(0);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(0);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    if (change === "replaced") expect(issue.monitorNextCheckAt).toEqual(replacementAt);
    if (change === "cleared") expect(issue.monitorNextCheckAt).toBeNull();
  });

  it.each(["manual", "scheduled"] as const)("reports an accepted %s check and preserves a replacement schedule", async (source) => {
    const { companyId, issueId } = await seedFixture();
    const nextCheckAt = new Date("2026-04-11T13:30:00.000Z");
    let replaced = false;
    const racingDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== "transaction") return Reflect.get(target, property, receiver);
        return async (callback: Parameters<typeof db.transaction>[0]) => {
          const result = await db.transaction(callback);
          if (!replaced && (result as { kind?: string } | undefined)?.kind === "queued") {
            replaced = true;
            await db.update(issues).set({ monitorNextCheckAt: nextCheckAt, monitorWakeRequestedAt: null,
              executionPolicy: { monitor: { nextCheckAt: nextCheckAt.toISOString(), notes: "New check", scheduledBy: "assignee" } },
            }).where(eq(issues.id, issueId));
          }
          return result;
        };
      },
    });
    const heartbeat = heartbeatService(racingDb);
    const now = new Date("2026-04-11T12:31:00.000Z");
    if (source === "manual") {
      expect(await heartbeat.triggerIssueMonitor(issueId, { now, actorType: "user", actorId: "local-board" }))
        .toMatchObject({ outcome: "triggered" });
    } else {
      expect(await heartbeat.tickTimers(now)).toMatchObject({ enqueued: 1, skipped: 0 });
    }
    expect(replaced).toBe(true);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue.monitorNextCheckAt).toEqual(nextCheckAt);
    expect(issue.monitorWakeRequestedAt).toBeNull();
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId)))
      .filter(wake => wake.reason === "issue_monitor_due")).toHaveLength(1);
  });

  it.each(["unknown", "exhausted"] as const)("does not replay a quota monitor with %s execution evidence", async (kind) => {
    const sourceRunId = randomUUID();
    const { companyId, issueId, agentId } = await seedFixture({
      monitor: { serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME, externalRef: sourceRunId },
    });
    await db.insert(heartbeatRuns).values({
      id: sourceRunId, companyId, agentId, status: "failed", errorCode: "provider_quota",
      finishedAt: new Date("2026-04-11T12:00:00.000Z"), contextSnapshot: { issueId },
      scheduledRetryAttempt: kind === "exhausted" ? 2 : 0,
      resultJson: kind === "exhausted" ? { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } : null,
    });
    await heartbeatService(db).tickTimers(new Date("2026-04-11T12:31:00.000Z"));
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
    expect(await db.select().from(heartbeatRuns)).toHaveLength(1);
    expect(await db.select().from(issueRecoveryActions)).toMatchObject([{ ownerType: "board", evidence: { runId: sourceRunId } }]);
  });

  it("wakes the assignee when a quota monitor's conversation retry budget is exhausted", async () => {
    const sourceRunId = randomUUID();
    const { companyId, issueId, agentId } = await seedFixture({
      monitor: { serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME, externalRef: sourceRunId },
    });
    await db.insert(heartbeatRuns).values({
      id: sourceRunId, companyId, agentId, status: "failed", errorCode: "provider_quota",
      finishedAt: new Date("2026-04-11T12:00:00.000Z"), contextSnapshot: { issueId },
      scheduledRetryAttempt: 2,
      resultJson: {
        conversationContinuation: "continue_conversation_v1",
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      },
    });
    await heartbeatService(db).tickTimers(new Date("2026-04-11T12:31:00.000Z"));
    const wakeups = await db.select().from(agentWakeupRequests);
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]).toMatchObject({ agentId, reason: "issue_monitor_due" });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, sourceRunId))).toHaveLength(0);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue.monitorNextCheckAt).toBeNull();
  });

  it("wakes a cross-agent review participant for provider quota monitors", async () => {
    const sourceRunId = randomUUID();
    const { companyId, issueId, agentId: assigneeAgentId } = await seedFixture({
      issueStatus: "in_review",
      monitor: { serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME, externalRef: sourceRunId },
    });
    const participantAgentId = randomUUID();
    await db.insert(agents).values({
      id: participantAgentId,
      companyId,
      name: "Quota-limited reviewer",
      role: "engineer",
      status: "active",
      adapterType: "process",
      adapterConfig: {
        command: process.execPath,
        args: ["-e", ""],
        cwd: process.cwd(),
      },
      runtimeConfig: {
        heartbeat: {
          enabled: false,
          wakeOnDemand: true,
        },
      },
      permissions: {},
    });
    seededAgentIds.add(participantAgentId);
    const monitorState = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => parseIssueExecutionState(rows[0]?.executionState ?? null)?.monitor ?? null);
    await db.update(issues).set({
      executionState: {
        status: "pending",
        currentStageId: randomUUID(),
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: participantAgentId, userId: null },
        returnAssignee: { type: "agent", agentId: assigneeAgentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        monitor: monitorState,
      },
    }).where(eq(issues.id, issueId));
    await db.insert(heartbeatRuns).values({
      id: sourceRunId, companyId, agentId: participantAgentId, status: "failed",
      errorCode: "provider_quota", finishedAt: new Date("2026-04-11T12:00:00.000Z"),
      contextSnapshot: { issueId },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    });
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");
    const result = await heartbeat.tickTimers(tickAt);

    expect(result.enqueued).toBe(1);
    const wakeups = await db.select().from(agentWakeupRequests);
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]).toMatchObject({
      agentId: participantAgentId,
      reason: "execution_review_participant_recovery",
    });
    const [scheduled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, sourceRunId));
    expect(scheduled).toMatchObject({ status: "scheduled_retry", scheduledRetryAttempt: 1 });
    expect(await heartbeat.promoteDueScheduledRetries(scheduled.scheduledRetryAt!)).toMatchObject({ promoted: 1 });
    await heartbeat.resumeQueuedRuns();
    await waitForHeartbeatIdle();
    const participantRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, participantAgentId));
    expect(participantRuns).toHaveLength(2);
    expect(participantRuns.find((run) => run.id === scheduled.id)?.errorCode).not.toBe("issue_assignee_changed");
  });

  it.each(["in_progress", "blocked"] as const)("lets the board check a scheduled monitor on an %s task", async (status) => {
    const { issueId, agentId, nextCheckAt } = await seedFixture();
    await db.update(issues).set({ status }).where(eq(issues.id, issueId));
    const heartbeat = heartbeatService(db);
    const triggeredAt = new Date("2026-04-11T12:00:00.000Z");

    const result = await heartbeat.triggerIssueMonitor(issueId, {
      now: triggeredAt,
      actorType: "user",
      actorId: "local-board",
    });

    expect(result.outcome).toBe("triggered");

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    expect(issue.monitorNextCheckAt).toBeNull();
    expect(issue.monitorLastTriggeredAt?.toISOString()).toBe(triggeredAt.toISOString());
    expect(issue.monitorAttemptCount).toBe(1);
    expect(normalizeIssueExecutionPolicy(issue.executionPolicy ?? null)?.monitor ?? null).toBeNull();

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.reason).toBe("issue_monitor_due");
    expect(wakeup?.payload).toMatchObject({
      issueId,
      nextCheckAt: nextCheckAt.toISOString(),
      source: "manual",
    });
    expect(wakeup?.runId).toBeTruthy();
    await waitForHeartbeatIdle();
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wakeup!.runId!));
    expect(run?.status).toBe("succeeded");
    expect(run?.startedAt).not.toBeNull();

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId))
      .orderBy(activityLog.createdAt);
    expect(activity.map((row) => row.action)).toContain("issue.monitor_triggered");
    const triggerEvent = activity.find((row) => row.action === "issue.monitor_triggered");
    expect(triggerEvent?.actorType).toBe("user");
    expect(triggerEvent?.actorId).toBe("local-board");
    expect(triggerEvent?.details).toMatchObject({
      nextCheckAt: nextCheckAt.toISOString(),
      source: "manual",
    });
  });

  it("retains a blocked task's monitor when a human check is held by a dependency", async () => {
    const { issueId, agentId, companyId, nextCheckAt } = await seedFixture();
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId));
    const [blocker] = await db.insert(issues).values({ companyId, title: "Unfinished dependency", status: "todo" }).returning();
    await db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: issueId, type: "blocks" });
    const result = await heartbeatService(db).triggerIssueMonitor(issueId, { actorType: "user", actorId: "local-board" });
    expect(result).toMatchObject({ outcome: "skipped" });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue).toMatchObject({ status: "blocked", monitorNextCheckAt: nextCheckAt, monitorWakeRequestedAt: null, monitorAttemptCount: 0 });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(0);
  });

  it("does not consume blocked quota recovery when a dependency is unresolved", async () => {
    const { issueId, agentId, companyId, nextCheckAt } = await seedFixture({
      monitor: { serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME },
    });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId));
    const [blocker] = await db.insert(issues).values({ companyId, title: "Unfinished dependency", status: "todo" }).returning();
    await db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: issueId, type: "blocks" });
    await expect(heartbeatService(db).triggerIssueMonitor(issueId, { actorType: "user", actorId: "local-board" }))
      .rejects.toThrow("Resume this task before checking provider usage.");
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue).toMatchObject({ status: "blocked", monitorNextCheckAt: nextCheckAt, monitorWakeRequestedAt: null, monitorAttemptCount: 0 });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(0);
  });

  describe("change gate", () => {
    const target = { forge: "github", repo: "acme/app", pr: 7 } as const;
    const fingerprint: MonitorTargetFingerprint = { head: "h1", state: "open", ci: "pending", reviews: 1, base: "b1" };
    const tickAt = new Date("2026-04-11T12:31:00.000Z");

    function provider(result: () => Promise<MonitorTargetFingerprint>) {
      return { fingerprint: vi.fn(result) };
    }

    async function seedGatedFixture(changeSnapshot: Record<string, unknown> = { [monitorTargetKey(target)]: fingerprint }) {
      return seedFixture({
        monitorAttemptCount: 1,
        monitor: { targets: [target] },
        // The agent armed this check at 12:00 for 12:30: a 30 minute interval.
        monitorState: { scheduledAt: "2026-04-11T12:00:00.000Z", lastTriggeredAt: "2026-04-11T11:00:00.000Z", changeSnapshot },
      });
    }

    async function monitorActivity(issueId: string) {
      return db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
    }

    it("skips an unchanged target without a run or an attempt and reschedules the next check", async () => {
      const { issueId } = await seedGatedFixture();
      const heartbeat = heartbeatService(db, { monitorFingerprintProvider: provider(async () => fingerprint) });

      const result = await heartbeat.tickIssueMonitors(tickAt);

      expect(result).toMatchObject({ triggered: 0, skipped: 1 });
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      const nextCheckAt = "2026-04-11T13:01:00.000Z";
      expect(issue).toMatchObject({ monitorAttemptCount: 1, monitorWakeRequestedAt: null });
      expect(issue.monitorNextCheckAt?.toISOString()).toBe(nextCheckAt);
      expect(normalizeIssueExecutionPolicy(issue.executionPolicy)?.monitor).toMatchObject({ nextCheckAt, targets: [target] });
      expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
        status: "scheduled", nextCheckAt, attemptCount: 1,
        changeSnapshot: { [monitorTargetKey(target)]: fingerprint },
      });
      expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
      expect(await db.select().from(heartbeatRuns)).toHaveLength(0);
      const activity = await monitorActivity(issueId);
      expect(activity.map(row => row.action)).toEqual(["issue.monitor_skipped_unchanged"]);
      expect(activity[0]!.details).toMatchObject({ reason: "unchanged", nextCheckAt: "2026-04-11T12:30:00.000Z",
        rescheduledAt: nextCheckAt, attemptCount: 1, source: "scheduled" });
    });

    it("stores the fresh snapshot when a changed target wakes the agent", async () => {
      const { issueId } = await seedGatedFixture();
      const changed = { ...fingerprint, head: "h2" };
      const heartbeat = heartbeatService(db, { monitorFingerprintProvider: provider(async () => changed) });

      expect(await heartbeat.tickIssueMonitors(tickAt)).toMatchObject({ triggered: 1, skipped: 0 });

      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(issue.monitorAttemptCount).toBe(2);
      expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
        status: "triggered", changeSnapshot: { [monitorTargetKey(target)]: changed },
      });
      const activity = await monitorActivity(issueId);
      expect(activity.find(row => row.action === "issue.monitor_triggered")?.details).toMatchObject({ changeGate: "head_changed" });
    });

    it("wakes the agent when a forge call fails", async () => {
      const { issueId, agentId } = await seedGatedFixture();
      const heartbeat = heartbeatService(db, {
        monitorFingerprintProvider: provider(async () => { throw new Error("GitHub returned HTTP 502"); }),
      });

      expect(await heartbeat.tickIssueMonitors(tickAt)).toMatchObject({ triggered: 1, skipped: 0 });

      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(issue.monitorAttemptCount).toBe(2);
      expect(parseIssueExecutionState(issue.executionState)?.monitor?.changeSnapshot)
        .toEqual({ [monitorTargetKey(target)]: fingerprint });
      const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
      expect(wakes.map(wake => wake.reason)).toEqual(["issue_monitor_due"]);
      const activity = await monitorActivity(issueId);
      expect(activity.find(row => row.action === "issue.monitor_triggered")?.details)
        .toMatchObject({ changeGate: "forge_error: GitHub returned HTTP 502" });
    });

    it("does not gate a human check-now request", async () => {
      const { issueId } = await seedGatedFixture();
      const heartbeat = heartbeatService(db, { monitorFingerprintProvider: provider(async () => fingerprint) });

      expect(await heartbeat.triggerIssueMonitor(issueId, { now: tickAt, actorType: "user", actorId: "local-board" }))
        .toMatchObject({ outcome: "triggered" });
    });

    it("dispatches a monitor without targets as before, without reading any forge", async () => {
      const { issueId } = await seedFixture();
      const fingerprintProvider = provider(async () => fingerprint);
      const heartbeat = heartbeatService(db, { monitorFingerprintProvider: fingerprintProvider });

      expect(await heartbeat.tickIssueMonitors(tickAt)).toMatchObject({ triggered: 1, skipped: 0 });

      expect(fingerprintProvider.fingerprint).not.toHaveBeenCalled();
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(parseIssueExecutionState(issue.executionState)?.monitor).not.toHaveProperty("changeSnapshot");
    });
  });

  it("clears due monitors that cannot be dispatched and records a skip", async () => {
    const { issueId } = await seedFixture({ agentStatus: "paused" });
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");

    const result = await heartbeat.tickTimers(tickAt);

    expect(result.skipped).toBe(1);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    expect(issue.monitorNextCheckAt).toBeNull();
    expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
      status: "cleared",
      clearReason: "dispatch_skipped",
    });

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId))
      .then((rows) => rows.map((row) => row.action));
    expect(activity).toContain("issue.monitor_skipped");
  });

  it("clears exhausted monitors and queues bounded owner recovery instead of another due check", async () => {
    const { issueId, agentId } = await seedFixture({
      monitorAttemptCount: 1,
      monitor: {
        maxAttempts: 1,
        recoveryPolicy: "wake_owner",
      },
    });
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");

    const result = await heartbeat.tickTimers(tickAt);

    expect(result.enqueued).toBe(0);
    expect(result.skipped).toBe(1);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    expect(issue.monitorNextCheckAt).toBeNull();
    expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
      status: "cleared",
      clearReason: "max_attempts_exhausted",
    });

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.reason).toBe("issue_monitor_recovery");
    expect(wakeup?.payload).toMatchObject({
      issueId,
      clearReason: "max_attempts_exhausted",
      maxAttempts: 1,
    });

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId))
      .then((rows) => rows.map((row) => row.action));
    expect(activity).toContain("issue.monitor_exhausted");
    expect(activity).toContain("issue.monitor_recovery_wake_queued");
    expect(activity).not.toContain("issue.monitor_triggered");
  });

  it("clears timed-out monitors and creates a visible recovery issue when requested", async () => {
    const { issueId, companyId } = await seedFixture({
      monitor: {
        timeoutAt: "2026-04-11T12:00:00.000Z",
        recoveryPolicy: "create_recovery_issue",
      },
    });
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");

    const result = await heartbeat.tickTimers(tickAt);

    expect(result.enqueued).toBe(0);
    expect(result.skipped).toBe(1);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    expect(issue.monitorNextCheckAt).toBeNull();
    expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
      status: "cleared",
      clearReason: "timeout_exceeded",
    });

    const recoveryIssue = await db
      .select()
      .from(issues)
      .where(eq(issues.originId, issueId))
      .then((rows) => rows.find((row) => row.companyId === companyId && row.originKind === "stranded_issue_recovery") ?? null);
    expect(recoveryIssue).toMatchObject({
      parentId: issueId,
      priority: "high",
      assigneeAdapterOverrides: null,
    });
    expect(["todo", "in_progress"]).toContain(recoveryIssue?.status);
  });

  it("omits external monitor refs from wake payloads and activity details", async () => {
    const { issueId, agentId } = await seedFixture({
      monitor: {
        serviceName: "Deploy provider",
        externalRef: "https://provider.example/deploy/123?token=secret",
      },
    });
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");

    await heartbeat.tickTimers(tickAt);

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(JSON.stringify(wakeup?.payload)).not.toContain("provider.example");
    expect(wakeup?.payload).not.toHaveProperty("externalRef");

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId));
    expect(JSON.stringify(activity.map((row) => row.details))).not.toContain("provider.example");
    expect(activity.find((row) => row.action === "issue.monitor_triggered")?.details).not.toHaveProperty("externalRef");
  });

  it("triggers and runs a due monitor on an in_progress task even when unresolved blockers exist", async () => {
    const { issueId, agentId, companyId } = await seedFixture();
    await db.update(companies).set({ defaultResponsibleUserId: "local-board" }).where(eq(companies.id, companyId));
    const [blocker] = await db.insert(issues).values({ companyId, title: "Unfinished dependency", status: "todo" }).returning();
    await db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: issueId, type: "blocks" });
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");

    const result = await heartbeat.tickIssueMonitors(tickAt);

    expect(result.triggered).toBe(1);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.monitorNextCheckAt).toBeNull();
    expect(issue?.monitorAttemptCount).toBe(1);

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .then((rows) => rows.find((row) => row.reason === "issue_monitor_due") ?? null);
    expect(wakeup).not.toBeNull();
    expect(wakeup?.status).not.toBe("skipped");
    expect(wakeup?.runId).toBeTruthy();

    await waitForHeartbeatIdle();
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wakeup!.runId!));
    expect(run?.status).toBe("succeeded");
    expect(run?.startedAt).not.toBeNull();
  });

  it("still blocks a forged issue_monitor_due wakeup when no claimed monitor exists on a dependency-blocked task", async () => {
    const { issueId, agentId, companyId } = await seedFixture();
    await db.update(issues).set({
      monitorNextCheckAt: null,
      monitorWakeRequestedAt: null,
      executionPolicy: null,
    }).where(eq(issues.id, issueId));
    const [blocker] = await db.insert(issues).values({ companyId, title: "Unfinished dependency", status: "todo" }).returning();
    await db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: issueId, type: "blocks" });
    const heartbeat = heartbeatService(db);
    const nextCheckAt = "2026-04-11T12:30:00.000Z";

    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_monitor_due",
      payload: { issueId, nextCheckAt },
      contextSnapshot: { issueId, source: "issue.monitor", wakeReason: "issue_monitor_due", nextCheckAt },
    });

    expect(run).toBeNull();
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(0);
  });

  it("cancels a queued monitor run if the dependency-blocked task moves to blocked before claim", async () => {
    const { issueId, agentId, companyId, nextCheckAt } = await seedFixture();
    await db.update(companies).set({ defaultResponsibleUserId: "local-board" }).where(eq(companies.id, companyId));
    const [blocker] = await db.insert(issues).values({ companyId, title: "Unfinished dependency", status: "todo" }).returning();
    await db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: issueId, type: "blocks" });
    const nextCheckAtIso = nextCheckAt.toISOString();
    const wakeupId = randomUUID();
    const queuedRunId = randomUUID();
    await db.update(issues).set({ status: "blocked", monitorNextCheckAt: null, monitorWakeRequestedAt: null }).where(eq(issues.id, issueId));
    await db.insert(agentWakeupRequests).values({
      id: wakeupId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_monitor_due",
      idempotencyKey: `issue-monitor:${issueId}:${nextCheckAtIso}`,
      payload: { issueId, nextCheckAt: nextCheckAtIso },
      status: "queued",
      runId: queuedRunId,
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: wakeupId,
      contextSnapshot: { issueId, source: "issue.monitor", wakeReason: "issue_monitor_due", nextCheckAt: nextCheckAtIso },
    });

    await heartbeatService(db).resumeQueuedRuns();
    await waitForHeartbeatIdle();

    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queuedRunId));
    expect(run?.status).toBe("cancelled");
    expect(run?.startedAt).toBeNull();
  });

  it.each(["fresh_continuation", "explicit_user_continuation"] as const)(
    "dispatches a due monitor when an older stopped native run has a leftover %s-superseded finalization",
    async (replacementDenied) => {
      const { companyId, issueId, agentId, nextCheckAt } = await seedFixture();
      const supersededRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: supersededRunId,
        companyId,
        agentId,
        nativeIssueId: issueId,
        runtimeMode: "native",
        status: "failed",
        nativePhase: "observed",
        errorCode: "adapter_failed",
        finishedAt: new Date("2026-04-11T11:00:00.000Z"),
        contextSnapshot: { issueId },
      });
      await db.insert(nativeRunFinalizations).values({
        runId: supersededRunId,
        companyId,
        issueId,
        phase: "observed",
        attempt: 1,
        recoveryState: "resuming_session",
        leaseOwner: "default:resume:stale",
        leaseExpiresAt: new Date("2026-04-11T11:15:00.000Z"),
        failureDetail: { replacementDenied },
      });

      const heartbeat = heartbeatService(db);
      expect(await heartbeat.nextIssueMonitorAt()).toBe(nextCheckAt.getTime());

      const tickAt = new Date("2026-04-11T12:31:00.000Z");
      const result = await heartbeat.tickIssueMonitors(tickAt);
      expect(result.triggered).toBe(1);

      const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
      expect(wakes.filter((wake) => wake.reason === "issue_monitor_due")).toHaveLength(1);
    },
  );

  it("still holds a due monitor when an unsuperseded or accepted-result native finalization is pending", async () => {
    const unsuperseded = await seedFixture();
    const unsupersededRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: unsupersededRunId,
      companyId: unsuperseded.companyId,
      agentId: unsuperseded.agentId,
      nativeIssueId: unsuperseded.issueId,
      runtimeMode: "native",
      status: "failed",
      nativePhase: "observed",
      finishedAt: new Date("2026-04-11T11:00:00.000Z"),
      contextSnapshot: { issueId: unsuperseded.issueId },
    });
    await db.insert(nativeRunFinalizations).values({
      runId: unsupersededRunId,
      companyId: unsuperseded.companyId,
      issueId: unsuperseded.issueId,
      phase: "observed",
      attempt: 1,
      recoveryState: "resuming_session",
      failureDetail: null,
    });

    const acceptedResult = await seedFixture();
    const acceptedRunId = randomUUID();
    const contractId = randomUUID();
    const resultId = randomUUID();
    await db.insert(completionContracts).values({
      id: contractId,
      companyId: acceptedResult.companyId,
      issueId: acceptedResult.issueId,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "test",
      risk: "standard",
      completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: {},
      canonicalSha256: contractId,
      createdByActorType: "system",
      createdByActorId: "test",
    });
    await db.insert(heartbeatRuns).values({
      id: acceptedRunId,
      companyId: acceptedResult.companyId,
      agentId: acceptedResult.agentId,
      nativeIssueId: acceptedResult.issueId,
      completionContractId: contractId,
      runtimeMode: "native",
      status: "succeeded",
      nativePhase: "workspace_finalizing",
      finishedAt: new Date("2026-04-11T11:00:00.000Z"),
      contextSnapshot: { issueId: acceptedResult.issueId },
    });
    await db.insert(nativeRunResults).values({
      id: resultId,
      companyId: acceptedResult.companyId,
      issueId: acceptedResult.issueId,
      runId: acceptedRunId,
      completionContractId: contractId,
      serverFingerprint: resultId,
      canonicalSha256: resultId,
      schemaStatus: "accepted",
      resultJson: { terminal: { runTerminalState: "succeeded" } },
    });
    await db.insert(nativeRunFinalizations).values({
      runId: acceptedRunId,
      companyId: acceptedResult.companyId,
      issueId: acceptedResult.issueId,
      phase: "workspace_finalizing",
      attempt: 1,
      resultId,
      failureDetail: { replacementDenied: "fresh_continuation" },
    });

    const heartbeat = heartbeatService(db);
    expect(await heartbeat.nextIssueMonitorAt()).toBeNull();
    expect((await heartbeat.tickIssueMonitors(new Date("2026-04-11T12:31:00.000Z"))).triggered).toBe(0);
  });

  it("schedules, lists, reschedules, cancels, and fires multi-slot non-blocking issue timers without mutating issue status or monitor policy", async () => {
    const fixture = await seedFixture();
    const [issueBefore] = await db.select().from(issues).where(eq(issues.id, fixture.issueId));
    const timersSvc = issueTimerService(db);
    const baseNow = new Date("2026-04-11T12:00:00.000Z");

    // Idle when no scheduled timers exist
    expect(await timersSvc.nextDueTimerAt()).toBeNull();

    const firstFireAt = "2026-04-11T14:00:00.000Z";
    const secondFireAt = "2026-04-11T16:00:00.000Z";

    // Schedule two timers on the same issue (multi-slot)
    const first = await timersSvc.schedule(
      fixture.companyId,
      fixture.issueId,
      {
        fireAt: firstFireAt,
        label: "Remind to switch routine to Private",
        prompt: "Check if the routine UI is live and remind the user to switch it to Private.",
        timezone: "America/Los_Angeles",
        idempotencyKey: "timer-key-1",
      },
      { actorType: "agent", actorId: fixture.agentId, agentId: fixture.agentId },
      baseNow,
    );
    expect(first.replayed).toBe(false);
    expect(first.timer.status).toBe("scheduled");

    // Idempotent replay
    const replayed = await timersSvc.schedule(
      fixture.companyId,
      fixture.issueId,
      {
        fireAt: firstFireAt,
        label: "Remind to switch routine to Private",
        prompt: "Check if the routine UI is live and remind the user to switch it to Private.",
        timezone: "America/Los_Angeles",
        idempotencyKey: "timer-key-1",
      },
      { actorType: "agent", actorId: fixture.agentId, agentId: fixture.agentId },
      baseNow,
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.timer.id).toBe(first.timer.id);

    const second = await timersSvc.schedule(
      fixture.companyId,
      fixture.issueId,
      {
        fireAt: secondFireAt,
        label: "Follow up on PR",
        prompt: "Check whether the PR has new review comments.",
        idempotencyKey: "timer-key-2",
      },
      { actorType: "agent", actorId: fixture.agentId, agentId: fixture.agentId },
      baseNow,
    );
    expect(second.replayed).toBe(false);

    // Non-blocking: issue status, monitorNextCheckAt & executionPolicy remain completely untouched
    const [issueRow] = await db.select().from(issues).where(eq(issues.id, fixture.issueId));
    expect(issueRow!.status).toBe(issueBefore!.status);
    expect(issueRow!.monitorNextCheckAt).toEqual(issueBefore!.monitorNextCheckAt);
    expect(issueRow!.executionPolicy).toEqual(issueBefore!.executionPolicy);

    // Earliest due deadline matches first timer
    expect(await timersSvc.nextDueTimerAt()).toBe(Date.parse(firstFireAt));

    // Reschedule second timer and then cancel it
    const rescheduledFireAt = "2026-04-11T17:00:00.000Z";
    const rescheduled = await timersSvc.reschedule(
      fixture.companyId,
      fixture.issueId,
      second.timer.id,
      { fireAt: rescheduledFireAt },
      { actorType: "user", actorId: "user-1", userId: "user-1" },
      baseNow,
    );
    expect(rescheduled.fireAt).toBe(rescheduledFireAt);

    const cancelled = await timersSvc.cancel(
      fixture.companyId,
      fixture.issueId,
      second.timer.id,
      { actorType: "user", actorId: "user-1", userId: "user-1" },
      baseNow,
    );
    expect(cancelled.timer.status).toBe("cancelled");

    // Tick when first timer is due
    const wakeups: Array<{ agentId: string; opts: Record<string, unknown> }> = [];
    const tickResult = await timersSvc.tickDueTimers(
      async (agentId, opts) => {
        wakeups.push({ agentId, opts: opts as unknown as Record<string, unknown> });
      },
      new Date("2026-04-11T14:01:00.000Z"),
    );
    expect(tickResult.triggered).toBe(1);
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]!.agentId).toBe(fixture.agentId);
    expect(wakeups[0]!.opts).toMatchObject({
      reason: "issue_timer_due",
      source: "automation",
      contextSnapshot: {
        source: "issue.timer",
        issueId: fixture.issueId,
        wakeReason: "issue_timer_due",
        taskTimer: {
          timerId: first.timer.id,
          label: "Remind to switch routine to Private",
        },
      },
    });

    // Once fired/cancelled, scheduler becomes idle again
    expect(await timersSvc.nextDueTimerAt()).toBeNull();

    const remaining = await timersSvc.listForIssue(fixture.companyId, fixture.issueId, { includeCompleted: false });
    expect(remaining).toHaveLength(0);
    const allTimers = await timersSvc.listForIssue(fixture.companyId, fixture.issueId, { includeCompleted: true });
    expect(allTimers).toHaveLength(2);
  });

  it("recovers expired manual timer claims, deduplicates durable wake receipts, queues running followups, and batches due ticks", async () => {
    const fixture = await seedFixture();
    const timersSvc = issueTimerService(db);
    const baseNow = new Date("2026-04-11T10:00:00.000Z");

    // 1. Timer wakes arriving during a running turn must queue a follow-up instead
    //    of coalescing into a prompt that was already delivered.
    expect(
      shouldQueueFollowupForRunningIssueWake({
        contextSnapshot: { wakeReason: "issue_timer_due" },
        wakeCommentId: null,
      }),
    ).toBe(true);

    // 2. Failed manual Run now on a timer scheduled days ahead releases the claim
    //    immediately when unadmitted so Cancel/Reschedule are not locked.
    const daysAheadFireAt = "2026-04-15T14:00:00.000Z";
    const future = await timersSvc.schedule(
      fixture.companyId,
      fixture.issueId,
      {
        fireAt: daysAheadFireAt,
        label: "Future check-in",
        prompt: "Check status in 4 days.",
      },
      { actorType: "agent", actorId: fixture.agentId, agentId: fixture.agentId },
      baseNow,
    );

    await expect(
      timersSvc.triggerNow(
        fixture.companyId,
        fixture.issueId,
        future.timer.id,
        { actorType: "user", actorId: "user-1", userId: "user-1" },
        async () => null,
        baseNow,
      ),
    ).rejects.toThrow(/could not be admitted/i);

    const rescheduledAfterFail = await timersSvc.reschedule(
      fixture.companyId,
      fixture.issueId,
      future.timer.id,
      { fireAt: "2026-04-16T14:00:00.000Z" },
      { actorType: "user", actorId: "user-1", userId: "user-1" },
      baseNow,
    );
    expect(rescheduledAfterFail.fireAt).toBe("2026-04-16T14:00:00.000Z");

    // 3. Simulate a hard crash during manual Run now leaving an expired claim on a
    //    future timer: nextDueTimerAt wakes at claim + 2m (not 6 days later) and
    //    tickDueTimers clears the stale claim without firing the future timer early.
    const crashedClaimAt = new Date("2026-04-11T10:05:00.000Z");
    await db
      .update(issueTimers)
      .set({ wakeRequestedAt: crashedClaimAt })
      .where(eq(issueTimers.id, future.timer.id));

    expect(await timersSvc.nextDueTimerAt()).toBe(crashedClaimAt.getTime() + 2 * 60_000);
    const recoveryWakeups: unknown[] = [];
    const recoveryTick = await timersSvc.tickDueTimers(
      async (_agentId, opts) => {
        recoveryWakeups.push(opts);
        return { id: randomUUID() };
      },
      new Date("2026-04-11T10:08:00.000Z"),
    );
    expect(recoveryTick.triggered).toBe(0);
    expect(recoveryWakeups).toHaveLength(0);
    expect(await timersSvc.nextDueTimerAt()).toBe(Date.parse("2026-04-16T14:00:00.000Z"));

    // 4. Crash after wake commit (durable receipt exists in agent_wakeup_requests):
    //    tickDueTimers finalizes the timer as fired without sending a duplicate wake.
    const dedupeFireAt = "2026-04-11T11:00:00.000Z";
    const dedupeTimer = await timersSvc.schedule(
      fixture.companyId,
      fixture.issueId,
      {
        fireAt: dedupeFireAt,
        label: "One-shot action",
        prompt: "Send exactly one follow-up.",
      },
      { actorType: "agent", actorId: fixture.agentId, agentId: fixture.agentId },
      baseNow,
    );
    await db.insert(agentWakeupRequests).values({
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_timer_due",
      status: "queued",
      idempotencyKey: `issue-timer:${dedupeTimer.timer.id}:${dedupeFireAt}`,
      payload: { issueId: fixture.issueId, timerId: dedupeTimer.timer.id },
    });
    await db
      .update(issueTimers)
      .set({ wakeRequestedAt: new Date("2026-04-11T11:00:01.000Z") })
      .where(eq(issueTimers.id, dedupeTimer.timer.id));

    const dupWakeups: unknown[] = [];
    const dedupeTick = await timersSvc.tickDueTimers(
      async (_agentId, opts) => {
        dupWakeups.push(opts);
        return { id: randomUUID() };
      },
      new Date("2026-04-11T11:05:00.000Z"),
    );
    expect(dedupeTick.triggered).toBe(1);
    expect(dupWakeups).toHaveLength(0);

    // 4b. Unrelated wake with a colliding issue-timer:<id>:<fireAt> key (different reason/payload)
    //     cannot spoof a durable timer receipt or suppress timer delivery.
    const spoofFireAt = "2026-04-11T11:30:00.000Z";
    const spoofTimer = await timersSvc.schedule(
      fixture.companyId,
      fixture.issueId,
      {
        fireAt: spoofFireAt,
        label: "Protected one-shot timer",
        prompt: "Must still fire despite unrelated wake key.",
      },
      { actorType: "agent", actorId: fixture.agentId, agentId: fixture.agentId },
      baseNow,
    );
    await db.insert(agentWakeupRequests).values({
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "manual_ping",
      status: "queued",
      idempotencyKey: `issue-timer:${spoofTimer.timer.id}:${spoofFireAt}`,
      payload: {},
    });
    const spoofWakeups: Array<{ idempotencyKey: string; reason: string; payload: Record<string, unknown> }> = [];
    const spoofTick = await timersSvc.tickDueTimers(
      async (agentId, opts) => {
        spoofWakeups.push(opts);
        await db.insert(agentWakeupRequests).values({
          companyId: fixture.companyId,
          agentId,
          source: opts.source,
          triggerDetail: opts.triggerDetail,
          reason: opts.reason,
          status: "queued",
          idempotencyKey: opts.idempotencyKey,
          payload: opts.payload,
        });
        return { id: randomUUID() };
      },
      new Date("2026-04-11T11:35:00.000Z"),
    );
    expect(spoofTick.triggered).toBe(1);
    expect(spoofWakeups).toHaveLength(1);
    expect(spoofWakeups[0]?.payload.timerId).toBe(spoofTimer.timer.id);

    // 4c. Completed (`done`) tasks authorize genuine timer wakes without reviving `cancelled` tasks.
    const { isAuthorizedIssueTimerWake } = await import("../services/issue-timers.js");
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, fixture.issueId));
    const timerContext = {
      source: "issue.timer",
      issueId: fixture.issueId,
      taskId: fixture.issueId,
      wakeReason: "issue_timer_due",
      taskTimer: { timerId: spoofTimer.timer.id, fireAt: spoofFireAt },
    };
    expect(await isAuthorizedIssueTimerWake(db, {
      companyId: fixture.companyId,
      issueId: fixture.issueId,
      agentId: fixture.agentId,
      reason: "issue_timer_due",
      contextSnapshot: timerContext,
    })).toBe(true);
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, fixture.issueId));
    expect(await isAuthorizedIssueTimerWake(db, {
      companyId: fixture.companyId,
      issueId: fixture.issueId,
      agentId: fixture.agentId,
      reason: "issue_timer_due",
      contextSnapshot: timerContext,
    })).toBe(false);
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, fixture.issueId));

    // 5. Batch dispatch fires multiple due timers in deterministic deadline order
    //    with constant O(1) PostgreSQL statements and waits regardless of batch size.
    const url = external ?? tempDb!.connectionString;
    const meteredDb = createDb(url);
    const meter = meterDatabaseStatements(meteredDb, url);
    const meteredTimersSvc = issueTimerService(meteredDb);
    try {
      await meteredDb.execute(sql`select 1`);

      const singleFireAt = "2026-04-11T12:00:00.000Z";
      const singleScheduled = await timersSvc.schedule(
        fixture.companyId,
        fixture.issueId,
        {
          fireAt: singleFireAt,
          label: "Single metered timer",
          prompt: "Run single metered action.",
        },
        { actorType: "agent", actorId: fixture.agentId, agentId: fixture.agentId },
        baseNow,
      );
      const singleWakeups: Array<{ payload: Record<string, unknown> }> = [];
      const singleBefore = meter.read();
      const singleTick = await meteredTimersSvc.tickDueTimers(
        async (_agentId, opts) => {
          singleWakeups.push(opts);
          return { id: randomUUID() };
        },
        new Date("2026-04-11T12:01:00.000Z"),
      );
      const singleAfter = meter.read();
      expect(singleTick.triggered).toBe(1);
      expect(singleWakeups.map((w) => w.payload.timerId)).toEqual([singleScheduled.timer.id]);

      const batchFireAtA = "2026-04-11T13:00:00.000Z";
      const batchFireAtB = "2026-04-11T13:01:00.000Z";
      const scheduledBatch = [];
      for (const [fireAt, label] of [
        [batchFireAtB, "Batch timer 3"],
        [batchFireAtA, "Batch timer 1"],
        [batchFireAtB, "Batch timer 4"],
        [batchFireAtA, "Batch timer 2"],
      ] as const) {
        scheduledBatch.push(
          (
            await timersSvc.schedule(
              fixture.companyId,
              fixture.issueId,
              {
                fireAt,
                label,
                prompt: `Run ${label}.`,
              },
              { actorType: "agent", actorId: fixture.agentId, agentId: fixture.agentId },
              baseNow,
            )
          ).timer,
        );
      }
      const expectedOrderedIds = [...scheduledBatch]
        .sort(
          (a, b) =>
            Date.parse(a.fireAt) - Date.parse(b.fireAt) ||
            Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
            a.id.localeCompare(b.id),
        )
        .map((t) => t.id);

      const batchWakeups: Array<{ payload: Record<string, unknown> }> = [];
      const batchBefore = meter.read();
      const batchTick = await meteredTimersSvc.tickDueTimers(
        async (_agentId, opts) => {
          batchWakeups.push(opts);
          return { id: randomUUID() };
        },
        new Date("2026-04-11T13:05:00.000Z"),
      );
      const batchAfter = meter.read();
      expect(batchTick.triggered).toBe(4);
      expect(batchWakeups.map((w) => w.payload.timerId)).toEqual(expectedOrderedIds);
      expect({
        statements: batchAfter.statements - batchBefore.statements,
        waits: batchAfter.waits - batchBefore.waits,
      }).toEqual({
        statements: singleAfter.statements - singleBefore.statements,
        waits: singleAfter.waits - singleBefore.waits,
      });
    } finally {
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 1 });
    }
  });

  it("dispatches due monitors and wake_owner recovery on waiting persistent chat conversations without deferring", async () => {
    const { companyId, issueId, agentId } = await seedFixture({
      issueStatus: "in_review",
      monitor: { recoveryPolicy: "wake_owner" },
    });
    await db
      .update(issues)
      .set({
        conversationAgentId: agentId,
        conversationUserId: "chat-owner",
        conversationState: "waiting",
        scope: "chat",
      })
      .where(eq(issues.id, issueId));

    const heartbeat = heartbeatService(db);
    const dueNow = new Date("2026-04-11T12:31:00.000Z");

    // 1. An unguarded/forged issue_monitor_due wake must still be skipped on a waiting conversation.
    const forgedWake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_monitor_due",
      idempotencyKey: `issue-monitor:${issueId}:2026-04-11T12:30:00.000Z`,
      payload: { issueId, nextCheckAt: "2026-04-11T12:30:00.000Z" },
      requestedByActorType: "system",
      requestedByActorId: "forged-caller",
      contextSnapshot: {
        issueId,
        source: "issue.monitor",
        wakeReason: "issue_monitor_due",
        nextCheckAt: "2026-04-11T12:30:00.000Z",
      },
    });
    expect(forgedWake).toBeNull();

    // 2. Scheduled monitor tick dispatches the due monitor instead of looping in monitor_dispatch_deferred.
    const tick = await heartbeat.tickTimers(dueNow);
    expect(tick).toMatchObject({ enqueued: 1, skipped: 0 });
    await waitForHeartbeatIdle();

    const [afterDue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(afterDue.monitorNextCheckAt).toBeNull();
    expect(afterDue.monitorWakeRequestedAt).toBeNull();
    expect(afterDue.monitorAttemptCount).toBe(1);
    expect((afterDue.executionState as Record<string, unknown> | null)?.monitorDeferral).toBeUndefined();
    expect(parseIssueExecutionState(afterDue.executionState)?.monitor?.status).toBe("triggered");
    expect(
      (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId)))
        .filter((wake) => wake.reason === "issue_monitor_due" && wake.status !== "skipped"),
    ).toHaveLength(1);
    expect(
      (await db.select().from(activityLog).where(eq(activityLog.entityId, issueId)))
        .filter((event) => event.action === "issue.monitor_deferred"),
    ).toHaveLength(0);

    // 3. Expired monitor with recoveryPolicy=wake_owner on a waiting conversation also dispatches and clears.
    const expiredNextCheckAt = new Date("2026-04-11T13:00:00.000Z");
    const expiredTimeoutAt = new Date("2026-04-11T13:05:00.000Z");
    await db
      .update(issues)
      .set({
        status: "in_review",
        conversationState: "waiting",
        monitorNextCheckAt: expiredNextCheckAt,
        monitorWakeRequestedAt: null,
        executionPolicy: {
          monitor: {
            nextCheckAt: expiredNextCheckAt.toISOString(),
            timeoutAt: expiredTimeoutAt.toISOString(),
            notes: "Timed-out chat monitor",
            recoveryPolicy: "wake_owner",
            scheduledBy: "assignee",
          },
        },
        executionState: {
          ...(afterDue.executionState as Record<string, unknown>),
          monitor: {
            status: "scheduled",
            nextCheckAt: expiredNextCheckAt.toISOString(),
            timeoutAt: expiredTimeoutAt.toISOString(),
            notes: "Timed-out chat monitor",
            recoveryPolicy: "wake_owner",
            scheduledBy: "assignee",
            attemptCount: 1,
          },
        },
      })
      .where(eq(issues.id, issueId));

    const recoveryTick = await heartbeat.tickTimers(new Date("2026-04-11T13:06:00.000Z"));
    expect(recoveryTick).toMatchObject({ checked: 1, enqueued: 0, skipped: 1 });
    await waitForHeartbeatIdle();

    const [afterRecovery] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(afterRecovery.monitorNextCheckAt).toBeNull();
    expect(afterRecovery.monitorWakeRequestedAt).toBeNull();
    expect((afterRecovery.executionState as Record<string, unknown> | null)?.monitorDeferral).toBeUndefined();
    expect(parseIssueExecutionState(afterRecovery.executionState)?.monitor).toMatchObject({
      status: "cleared",
      clearReason: "timeout_exceeded",
    });
    expect(
      (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId)))
        .filter((wake) => wake.reason === "issue_monitor_recovery" && wake.status !== "skipped"),
    ).toHaveLength(1);
    expect(
      (await db.select().from(activityLog).where(eq(activityLog.entityId, issueId)))
        .filter((event) => event.action === "issue.monitor_deferred"),
    ).toHaveLength(0);
  });
});
