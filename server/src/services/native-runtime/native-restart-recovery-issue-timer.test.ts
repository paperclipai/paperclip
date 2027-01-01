import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, applyPendingMigrations, companies, createDb, environmentLeases, environments,
  heartbeatRuns, issues, issueTimers, nativeRunFinalizations,
} from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { claimNativeRestartRecoveries } from "./native-restart-recovery.js";
import { claimNativeSessionResumptions } from "./native-finalization-reconciler.js";
import { DurablePrpControlPlane } from "../../vendor/paperclip-runner/index.js";
import { nativeRunnerCheckpointWriter } from "./native-runner-checkpoint.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_TEST_DATABASE_URL");
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

// A scheduled one-shot task timer (`issue_timer_due`) legitimately wakes an
// agent on a completed (`done`) task without reopening it. A server restart
// during that run must reattach/resume it instead of blocking it as
// `task_ownership_or_status_changed`.
(support.supported ? describe : describe.skip)("native restart recovery of an authorized issue_timer_due run on a done task", () => {
  let db: ReturnType<typeof createDb>;
  let runtimeRoot: string;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const otherAgentId = randomUUID();

  beforeAll(async () => {
    if (externalUrl) {
      await applyPendingMigrations(externalUrl);
      db = createDb(externalUrl);
    } else {
      temporary = await startEmbeddedPostgresTestDatabase("native-restart-issue-timer-");
      db = createDb(temporary.connectionString);
    }
    await db.insert(companies).values({ id: companyId, name: "Restart timer", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Worker", status: "active", adapterType: "paperclip_runner" },
      { id: otherAgentId, companyId, name: "Other", status: "active", adapterType: "paperclip_runner" },
    ]);
    runtimeRoot = await mkdtemp(resolve(tmpdir(), "restart-timer-authority-"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "84".repeat(32));
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end();
    await temporary?.cleanup();
    if (runtimeRoot) await rm(runtimeRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  async function seedTimerRun(options?: {
    phase?: "observed" | "retryable_failure";
    issueStatus?: "done" | "cancelled";
    timerStatus?: "scheduled" | "fired" | "cancelled";
    assigneeAgentId?: string;
    includeTimerContext?: boolean;
  }) {
    const phase = options?.phase ?? "observed";
    const issueStatus = options?.issueStatus ?? "done";
    const timerStatus = options?.timerStatus ?? "scheduled";
    const assigneeAgentId = options?.assigneeAgentId ?? agentId;
    const includeTimerContext = options?.includeTimerContext ?? true;

    const issueId = randomUUID();
    const runId = randomUUID();
    const sessionId = randomUUID();
    const timerId = randomUUID();
    const startedAt = new Date(Date.now() - 5 * 60_000);
    const fireAt = new Date(Date.now() - 6 * 60_000);

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Completed task with scheduled timer",
      status: issueStatus,
      workMode: "standard",
      assigneeAgentId,
      completedAt: issueStatus === "done" ? new Date(Date.now() - 10 * 60_000) : null,
    });

    await db.insert(issueTimers).values({
      id: timerId,
      companyId,
      issueId,
      label: "Follow-up backfill",
      prompt: "Run scheduled follow-up.",
      fireAt,
      status: timerStatus,
      idempotencyKey: `timer-${timerId}`,
      wakeRequestedAt: startedAt,
      firedAt: timerStatus === "fired" ? startedAt : null,
      cancelledAt: timerStatus === "cancelled" ? new Date() : null,
    });

    const contextSnapshot: Record<string, unknown> = includeTimerContext
      ? {
          source: "issue.timer",
          issueId,
          taskId: issueId,
          wakeReason: "issue_timer_due",
          taskTimer: {
            timerId,
            label: "Follow-up backfill",
            prompt: "Run scheduled follow-up.",
            fireAt: fireAt.toISOString(),
          },
        }
      : {
          issueId,
          taskId: issueId,
          wakeReason: "issue_assigned",
        };

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      issueId,
      nativeIssueId: issueId,
      runtimeMode: "native",
      status: phase === "observed" ? "running" : "failed",
      nativePhase: phase,
      nativeSessionId: sessionId,
      processPid: 4_344,
      processStartedAt: startedAt,
      startedAt,
      finishedAt: phase === "retryable_failure" ? new Date() : null,
      errorCode: phase === "retryable_failure" ? "native_session_interrupted" : null,
      invocationSource: "automation",
      triggerDetail: "system",
      contextSnapshot,
    });

    const [environment] = await db.insert(environments).values({ name: `Restart timer ${runId}`, driver: "sandbox" }).returning();
    const [lease] = await db.insert(environmentLeases).values({
      companyId,
      issueId,
      heartbeatRunId: runId,
      environmentId: environment.id,
      provider: "daytona",
      providerLeaseId: randomUUID(),
      status: "active",
      leasePolicy: "ephemeral",
      metadata: { driver: "sandbox", remoteCwd: "/work" },
    }).returning();

    await db.update(heartbeatRuns).set({
      runnerProfileJson: {
        nativeExecutionInput: { binding: { companyId, issueId, runId, agentId } },
        nativeWorkspaceSync: {
          schema: "paperclip.native-workspace-sync/v3",
          state: "prepared",
          descriptorSha256: "a".repeat(64),
          baselineSha256: "b".repeat(64),
          finalHostSha256: null,
          workspaceId: runId,
          leaseId: lease.id,
          providerLeaseId: lease.providerLeaseId,
          remoteCwd: "/work",
          resourceDisposition: "destroy",
        },
        sessionCheckpoint: {
          sessionId: "driver-session",
          providerSessionId: "provider-session",
          identity: { runId, companyId, issueId, agentId, sessionId },
        },
      },
    }).where(eq(heartbeatRuns.id, runId));

    await db.update(issues).set({
      executionRunId: runId,
      checkoutRunId: runId,
      executionLockedAt: startedAt,
    }).where(eq(issues.id, issueId));

    const owner = { bootId: randomUUID(), generation: 1, leaseOwner: randomUUID() };
    await db.insert(nativeRunFinalizations).values({
      runId,
      companyId,
      issueId,
      phase,
      attempt: 1,
      controllerBootId: owner.bootId,
      controllerGeneration: owner.generation,
      leaseOwner: owner.leaseOwner,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      nextAttemptAt: phase === "retryable_failure" ? new Date(Date.now() - 60_000) : null,
      recoveryState: phase === "observed" ? "awaiting_runner_reattach" : "resuming_session",
      failureCode: phase === "retryable_failure" ? "native_session_interrupted" : null,
      failureDetail: phase === "retryable_failure"
        ? { recoveryMode: "exact_checkpoint_resume", checkpointExists: true, providerSessionEstablished: true, providerEventsExist: false }
        : {},
    });

    const authority = new DurablePrpControlPlane({
      stateDirectory: resolve(runtimeRoot, runId),
      identity: {
        runId,
        normalizedSessionId: sessionId,
        runnerInstanceId: randomUUID(),
        environmentLeaseId: lease.id,
        turnId: randomUUID(),
        itemId: randomUUID(),
      },
      expectedRunnerVersion: "restart-timer-fixture",
      expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
    });
    authority.setCheckpointPersistence(nativeRunnerCheckpointWriter(db, {
      companyId,
      issueId,
      runId,
      authorityRunId: runId,
      ...owner,
    }));
    await authority.flushCheckpoint();
    await authority.stop();
    await db.update(nativeRunFinalizations).set({ leaseOwner: null, leaseExpiresAt: null })
      .where(eq(nativeRunFinalizations.runId, runId));

    return { issueId, runId, timerId };
  }

  it("reattaches an active remote run for an authorized issue_timer_due wake on a done task", async () => {
    const seeded = await seedTimerRun({ phase: "observed", timerStatus: "scheduled" });
    const [claim] = await claimNativeRestartRecoveries({ db, restartKind: "hard", runIds: [seeded.runId] });
    expect(claim).toMatchObject({ kind: "reattach_remote_runner", runId: seeded.runId });
    expect((await db.select().from(issues).where(eq(issues.id, seeded.issueId)))[0])
      .toMatchObject({ status: "done", assigneeAgentId: agentId, executionRunId: seeded.runId });
  });

  it("reattaches a retryable_failure remote run for an authorized issue_timer_due wake on a done task", async () => {
    const seeded = await seedTimerRun({ phase: "retryable_failure", timerStatus: "fired" });
    const [claim] = await claimNativeRestartRecoveries({ db, restartKind: "hard", runIds: [seeded.runId] });
    expect(claim).toMatchObject({ kind: "reattach_remote_runner", runId: seeded.runId });
  });

  it("claims direct same-run session resumption for an authorized issue_timer_due wake on a done task", async () => {
    const seeded = await seedTimerRun({ phase: "retryable_failure", timerStatus: "fired" });
    await db.update(heartbeatRuns).set({ processPid: null, processGroupId: null }).where(eq(heartbeatRuns.id, seeded.runId));
    const claims = await claimNativeSessionResumptions({
      db,
      runnerInstanceId: randomUUID(),
      runIds: [seeded.runId],
    });
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ runId: seeded.runId, attempt: 1 });
  });

  it("fails ambiguous same-run resumption on an authorized done timer run without changing the task to blocked", async () => {
    const seeded = await seedTimerRun({ phase: "retryable_failure", timerStatus: "fired" });
    await db.update(issues).set({
      checkoutRunId: seeded.runId,
      executionAgentNameKey: "worker",
      executionLockedAt: new Date(),
    }).where(eq(issues.id, seeded.issueId));
    await db.update(heartbeatRuns).set({
      processPid: null,
      processGroupId: null,
      runnerProfileJson: {
        nativeExecutionInput: { binding: { companyId, issueId: seeded.issueId, runId: seeded.runId, agentId } },
      },
    }).where(eq(heartbeatRuns.id, seeded.runId));
    const claims = await claimNativeSessionResumptions({
      db,
      runnerInstanceId: randomUUID(),
      runIds: [seeded.runId],
    });
    expect(claims).toEqual([]);
    expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seeded.runId)))[0])
      .toMatchObject({ phase: "terminal_failure", failureDetail: expect.objectContaining({ recoveryMode: "ambiguous_state" }) });
    expect((await db.select().from(issues).where(eq(issues.id, seeded.issueId)))[0])
      .toMatchObject({
        status: "done",
        executionRunId: null,
        checkoutRunId: null,
        executionAgentNameKey: null,
        executionLockedAt: null,
      });
  });

  it("defers a retryable_failure timer run when the agent is paused instead of exhausting admission", async () => {
    const seeded = await seedTimerRun({ phase: "retryable_failure", timerStatus: "fired" });
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
    try {
      const [claim] = await claimNativeRestartRecoveries({ db, restartKind: "hard", runIds: [seeded.runId] });
      expect(claim).toMatchObject({ kind: "blocked", runId: seeded.runId, reason: "native_retry_admission_ineligible" });
      expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seeded.runId)))[0])
        .toMatchObject({ phase: "retryable_failure", leaseOwner: null });
    } finally {
      await db.update(agents).set({ status: "active" }).where(eq(agents.id, agentId));
    }
  });

  it.each([
    ["cancelled task", { issueStatus: "cancelled" as const }],
    ["cancelled timer", { timerStatus: "cancelled" as const }],
    ["reassigned task", { assigneeAgentId: otherAgentId }],
    ["non-timer run on done task", { includeTimerContext: false }],
  ])("still blocks with task_ownership_or_status_changed for %s", async (_label, overrides) => {
    const seeded = await seedTimerRun({ phase: "observed", ...overrides });
    const [claim] = await claimNativeRestartRecoveries({ db, restartKind: "hard", runIds: [seeded.runId] });
    expect(claim).toEqual({ kind: "blocked", runId: seeded.runId, reason: "task_ownership_or_status_changed" });
  });
});
