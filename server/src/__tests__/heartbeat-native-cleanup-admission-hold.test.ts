import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hostname } from "node:os";
import { agents, companies, createDb, environmentLeases, heartbeatRuns, issues } from "@paperclipai/db";
import {
  executeNativeSession,
  NativeSessionCloseUnrecoverableError,
  nativeSessionCleanupBlock,
  parseNativeExecutionInput,
  type NativeSession,
} from "../vendor/paperclip-runner/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { hasPendingRunCleanup } from "../services/execution-blocker.js";
import { executionProjectionForRun } from "../services/execution-projection.js";
import { taskInterruptionPresentation } from "../services/task-interruption-presentation.js";
import { appendHeartbeatRunEvent } from "../services/heartbeat-run-events.js";
import { DELIVERY_QUEUES, subscribeDeliveryWork } from "../services/delivery-work-notifications.js";
import { registerNativeCleanupReleaseWake } from "../services/native-runtime/native-cleanup-release-wake.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("queued native run behind the task's previous session cleanup", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let base: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-native-cleanup-hold-");
    db = createDb(tempDb.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableNativeRunner: true });
    base = await mkdtemp(join(tmpdir(), "native-cleanup-hold-"));
  }, 90_000);

  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
    if (base) await rm(base, { recursive: true, force: true });
  });

  async function seed() {
    const companyId = randomUUID(), previousId = randomUUID(), nextId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Cleanup Hold", defaultResponsibleUserId: "board",
      issuePrefix: `H${companyId.replaceAll("-", "").slice(0, 8)}` });
    await db.insert(agents).values([previousId, nextId].map(id => ({ id, companyId, name: `Worker ${id.slice(0, 4)}`,
      adapterType: "paperclip_runner", status: "idle", runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } })));
    await db.insert(issues).values({ id: issueId, companyId, title: "Edit the task", status: "todo", assigneeAgentId: nextId });
    return { companyId, previousId, nextId, issueId };
  }

  async function retainPreviousSessionClose(f: Awaited<ReturnType<typeof seed>>, close: () => Promise<void>,
    owner: { runId: string; runnerInstanceId: string } = { runId: randomUUID(), runnerInstanceId: randomUUID() },
    remoteCleanupScope?: string) {
    const runId = owner.runId;
    const identity = { runId, sessionId: `closing-${runId}`, companyId: f.companyId, issueId: f.issueId, agentId: f.previousId };
    const capabilities = { resume: true, typedEvents: true, steering: false, interruption: false, structuredResult: true };
    const session: NativeSession = {
      identity: () => identity, capabilities: async () => capabilities,
      async *events() { throw new Error("stopped for reassignment"); },
      startTurn: async () => ({ turnId: "previous-turn" }), result: async () => null,
      async snapshot() { return { backendKind: "mock", sessionId: "previous-driver", identity,
        providerSessionId: "previous-provider", cursor: null, activeTurnId: null, pendingRuntimeRequests: [], lineage: [] }; },
      close,
    };
    await expect(executeNativeSession({
      input: parseNativeExecutionInput({ schema: "paperclip.native-execution-input.v1", provider: { kind: "codex", model: null },
        binding: { companyId: f.companyId, agentId: f.previousId, issueId: f.issueId, runId, executionWorkspaceId: runId },
        task: { identifier: "TEST", title: "Edit the task", description: null, prompt: "Edit the task", workMode: "standard" },
        workspace: { cwd: base, repoUrl: null, repoRef: null, branchName: null },
        session: { normalizedSessionId: identity.sessionId, driverKind: "codex_app_server", protocolVersion: 1,
          lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null } },
        completionContract: { id: "contract", sha256: "sha", schemaVersion: "paperclip.completion-contract.v1",
          contract: { revision: "1", objective: "Edit the task", criteria: [{ id: "done", requirement: "Save the edit" }] } },
        interactionResponses: [], credentialBindings: [] }),
      backend: { descriptor: async () => ({ kind: "runner", name: "reassigned-backend", version: "1", capabilities }),
        openSession: async () => session },
      controlPlane: { openRun: async () => {}, checkpointSession: async () => {},
        appendEvent: async () => ({ cursor: 0, highestContiguousSourceSeq: 0, disposition: "committed" }),
        replayEvents: async () => ({ events: [], highestContiguousSourceSeq: 0 }), completeRun: async () => {} },
      runnerInstanceId: owner.runnerInstanceId, controlPlaneInstanceId: "control",
      ...(remoteCleanupScope ? { remoteCleanupScope } : {}),
    })).rejects.toThrow("stopped for reassignment");
  }

  async function queueNextAssigneeRun(f: Awaited<ReturnType<typeof seed>>) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.nextId,
      invocationSource: "assignment", triggerDetail: "system", status: "queued",
      contextSnapshot: { issueId: f.issueId, wakeReason: "issue_assigned" } }).returning();
    return run!;
  }

  const readRun = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]!;

  function dispatchWorker() {
    const heartbeat = heartbeatService(db);
    const wakeFailure = vi.fn();
    const unregisterWake = registerNativeCleanupReleaseWake(db, wakeFailure);
    const unsubscribe = subscribeDeliveryWork(db, DELIVERY_QUEUES.queuedRunDispatch, () => {
      void heartbeat.resumeQueuedRuns();
    });
    return { wakeFailure, stop: () => { unsubscribe(); unregisterWake(); } };
  }

  async function recordStoppedOwner(f: Awaited<ReturnType<typeof seed>>, owner: { runId: string; runnerInstanceId: string }) {
    await db.insert(heartbeatRuns).values({ id: owner.runId, companyId: f.companyId, agentId: f.previousId,
      invocationSource: "assignment", status: "cancelled", errorCode: "issue_reassigned", runtimeMode: "native",
      nativeIssueId: f.issueId, runnerInstanceId: owner.runnerInstanceId, startedAt: new Date(Date.now() - 60_000),
      finishedAt: new Date(), contextSnapshot: { issueId: f.issueId } });
    const processStartedAt = new Date(Date.now() - 60_000).toISOString();
    await appendHeartbeatRunEvent(db, { companyId: f.companyId, runId: owner.runId, agentId: f.previousId,
      eventType: "native.local_process_stopped",
      payload: { processPid: 99_999_993, processGroupId: 99_999_993, processStartedAt, hostname: hostname() } });
  }

  it("starts the new assignee's run by itself once the previous close settles", async () => {
    const worker = dispatchWorker();
    try {
      const f = await seed();
      let settle = () => {};
      await retainPreviousSessionClose(f, () => new Promise<void>(resolve => { settle = resolve; }));
      expect(nativeSessionCleanupBlock({ companyId: f.companyId, issueId: f.issueId })).toBe("pending");

      const run = await queueNextAssigneeRun(f);
      await heartbeatService(db).resumeQueuedRuns();
      expect(await readRun(run.id)).toMatchObject({ status: "queued", startedAt: null });
      expect(await executionProjectionForRun(db, f.companyId, run.id)).toMatchObject({
        phase: "queued",
        cause: "previous_run_settling",
      });
      const [pendingIssue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(await taskInterruptionPresentation(db, pendingIssue!)).toMatchObject({
        state: "working",
        canRetry: false,
      });

      settle();
      await expect.poll(async () => (await readRun(run.id)).status, { timeout: 15_000 }).not.toBe("queued");
      expect((await readRun(run.id)).errorCode).not.toBe("native_session_cleanup_quarantined");
      expect(worker.wakeFailure).not.toHaveBeenCalled();
    } finally {
      worker.stop();
    }
  });

  it("starts the new assignee's run by itself when an unrecoverable close's owner is proven stopped", async () => {
    const worker = dispatchWorker();
    try {
      const f = await seed();
      const owner = { runId: randomUUID(), runnerInstanceId: randomUUID() };
      await recordStoppedOwner(f, owner);
      const run = await queueNextAssigneeRun(f);
      await retainPreviousSessionClose(f, async () => {
        throw new NativeSessionCloseUnrecoverableError({ runnerSuspended: true, providerDrained: false });
      }, owner);
      await expect.poll(async () => (await readRun(run.id)).status, { timeout: 15_000 }).not.toBe("queued");
      expect((await readRun(run.id)).errorCode).not.toBe("native_session_cleanup_quarantined");
      expect(nativeSessionCleanupBlock({ companyId: f.companyId, issueId: f.issueId })).toBeNull();
    } finally {
      worker.stop();
    }
  });

  it("keeps the run queued while an unrecoverable close's owner is not proven stopped", async () => {
    const f = await seed();
    await retainPreviousSessionClose(f, async () => {
      throw new NativeSessionCloseUnrecoverableError({ runnerSuspended: true, providerDrained: false });
    });
    expect(nativeSessionCleanupBlock({ companyId: f.companyId, issueId: f.issueId })).toBe("operator_required");

    const run = await queueNextAssigneeRun(f);
    await heartbeatService(db).resumeQueuedRuns();
    expect(await readRun(run.id)).toMatchObject({ status: "queued", startedAt: null, errorCode: null });
    expect(await executionProjectionForRun(db, f.companyId, run.id)).toMatchObject({
      phase: "recovery_needed",
      cause: "previous_run_cleanup_required",
      recoveryOwner: "board",
    });
    const [blockedIssue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(await taskInterruptionPresentation(db, blockedIssue!)).toMatchObject({
      state: "failed",
      canRetry: false,
      retryWait: {
        reason: "previous_run_cleanup_required",
        message: expect.stringContaining("cleanup did not finish automatically"),
      },
    });
  });

  async function recordSandboxLease(f: Awaited<ReturnType<typeof seed>>, providerLeaseId: string, terminated: boolean) {
    const [failed] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.nextId,
      invocationSource: "automation", status: "failed", errorCode: "provider_transport_failed", runtimeMode: "native",
      nativeIssueId: f.issueId, startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(),
      contextSnapshot: { issueId: f.issueId } }).returning();
    const leaseId = randomUUID();
    await db.insert(environmentLeases).values({ id: leaseId, companyId: f.companyId, issueId: f.issueId,
      heartbeatRunId: failed!.id, provider: "fake-sandbox", providerLeaseId, leasePolicy: "ephemeral",
      status: terminated ? "released" : "active", releasedAt: terminated ? new Date() : null,
      cleanupStatus: terminated ? "success" : null,
      metadata: terminated ? { remoteExecutionTermination: { schema: "paperclip.remote-termination.v1", companyId: f.companyId,
        runId: failed!.id, leaseId, provider: "fake-sandbox", providerLeaseId, state: "stopped",
        confirmedAt: new Date().toISOString() } } : {} });
    return { leaseId, runId: failed!.id };
  }

  it("starts a queued run once the previous session's sandbox is confirmed terminated, whichever run released it", async () => {
    const worker = dispatchWorker();
    try {
      const f = await seed();
      const providerLeaseId = `sandbox-${randomUUID()}`;
      await retainPreviousSessionClose(f, async () => {
        throw new NativeSessionCloseUnrecoverableError({ runnerSuspended: false, providerDrained: false });
      }, undefined, JSON.stringify(["fake-sandbox", providerLeaseId]));
      expect(nativeSessionCleanupBlock({ companyId: f.companyId, issueId: f.issueId })).toBe("operator_required");
      const held = await recordSandboxLease(f, providerLeaseId, false);
      const run = await queueNextAssigneeRun(f);
      await heartbeatService(db).resumeQueuedRuns();
      expect(await readRun(run.id)).toMatchObject({ status: "queued", startedAt: null });
      expect(nativeSessionCleanupBlock({ companyId: f.companyId, issueId: f.issueId })).toBe("operator_required");

      await db.update(environmentLeases).set({ status: "released", releasedAt: new Date(), cleanupStatus: "success",
        metadata: { remoteExecutionTermination: { schema: "paperclip.remote-termination.v1", companyId: f.companyId,
          runId: held.runId, leaseId: held.leaseId, provider: "fake-sandbox", providerLeaseId, state: "stopped",
          confirmedAt: new Date().toISOString() } } }).where(eq(environmentLeases.id, held.leaseId));
      await heartbeatService(db).resumeQueuedRuns();
      await expect.poll(async () => (await readRun(run.id)).status, { timeout: 15_000 }).not.toBe("queued");
      expect((await readRun(run.id)).errorCode).not.toBe("native_session_cleanup_quarantined");
      expect(nativeSessionCleanupBlock({ companyId: f.companyId, issueId: f.issueId })).toBeNull();
    } finally {
      worker.stop();
    }
  });

  it("keeps the run queued while a different sandbox of the task is terminated", async () => {
    const f = await seed();
    const providerLeaseId = `sandbox-${randomUUID()}`;
    await retainPreviousSessionClose(f, async () => {
      throw new NativeSessionCloseUnrecoverableError({ runnerSuspended: false, providerDrained: false });
    }, undefined, JSON.stringify(["fake-sandbox", providerLeaseId]));
    await recordSandboxLease(f, `other-${providerLeaseId}`, true);
    const run = await queueNextAssigneeRun(f);
    await heartbeatService(db).resumeQueuedRuns();
    expect(await readRun(run.id)).toMatchObject({ status: "queued", startedAt: null });
    expect(nativeSessionCleanupBlock({ companyId: f.companyId, issueId: f.issueId })).toBe("operator_required");
  });

  it("starts a queued run when an ephemeral plugin-task lease in pending_cleanup has a bound stop receipt", async () => {
    const worker = dispatchWorker();
    try {
      const f = await seed();
      const provider = "plugin:fake-agent-computer:tasks";
      const providerLeaseId = `task-${randomUUID()}`;
      await retainPreviousSessionClose(f, async () => {
        throw new NativeSessionCloseUnrecoverableError({ runnerSuspended: false, providerDrained: false });
      }, undefined, JSON.stringify([provider, providerLeaseId]));
      expect(nativeSessionCleanupBlock({ companyId: f.companyId, issueId: f.issueId })).toBe("operator_required");
      const [succeeded] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId, agentId: f.nextId, invocationSource: "assignment", status: "succeeded",
        runtimeMode: "native", nativeIssueId: f.issueId, startedAt: new Date(Date.now() - 60_000),
        finishedAt: new Date(), contextSnapshot: { issueId: f.issueId },
      }).returning();
      const leaseId = randomUUID();
      await db.insert(environmentLeases).values({
        id: leaseId, companyId: f.companyId, issueId: f.issueId, heartbeatRunId: succeeded!.id,
        provider, providerLeaseId, leasePolicy: "ephemeral", status: "pending_cleanup",
        releasedAt: new Date(), cleanupStatus: "failed", failureReason: "pending_cleanup_retry",
        metadata: { runnerTaskLease: true, runnerTaskExecutionStopped: false },
      });

      const run = await queueNextAssigneeRun(f);
      await heartbeatService(db).resumeQueuedRuns();
      expect(await readRun(run.id)).toMatchObject({ status: "queued", startedAt: null });
      expect(await hasPendingRunCleanup(db, f.companyId, succeeded!.id)).toBe(true);

      await db.update(environmentLeases).set({
        metadata: {
          runnerTaskLease: true,
          runnerTaskExecutionStopped: true,
          remoteExecutionTermination: {
            schema: "paperclip.remote-termination.v1",
            companyId: f.companyId,
            runId: succeeded!.id,
            leaseId,
            provider,
            providerLeaseId,
            state: "stopped",
            confirmedAt: new Date().toISOString(),
          },
        },
      }).where(eq(environmentLeases.id, leaseId));
      expect(await hasPendingRunCleanup(db, f.companyId, succeeded!.id)).toBe(false);
      await heartbeatService(db).resumeQueuedRuns();
      await expect.poll(async () => (await readRun(run.id)).status, { timeout: 15_000 }).not.toBe("queued");
      expect(nativeSessionCleanupBlock({ companyId: f.companyId, issueId: f.issueId })).toBeNull();
    } finally {
      worker.stop();
    }
  });

  it("keeps pending_cleanup leases blocked for reusable leases or missing/unstopped receipts", async () => {
    const f = await seed();
    const provider = "plugin:fake-agent-computer:tasks";
    const [predecessor] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.nextId, invocationSource: "assignment", status: "succeeded",
      runtimeMode: "native", nativeIssueId: f.issueId, startedAt: new Date(Date.now() - 60_000),
      finishedAt: new Date(), contextSnapshot: { issueId: f.issueId },
    }).returning();
    const makeReceipt = (leaseId: string, providerLeaseId: string) => ({
      schema: "paperclip.remote-termination.v1",
      companyId: f.companyId,
      runId: predecessor!.id,
      leaseId,
      provider,
      providerLeaseId,
      state: "stopped",
      confirmedAt: new Date().toISOString(),
    });
    const cases = [
      { leasePolicy: "reuse_by_environment", stopped: true, withReceipt: true },
      { leasePolicy: "ephemeral", stopped: true, withReceipt: false },
      { leasePolicy: "ephemeral", stopped: false, withReceipt: true },
    ] as const;
    for (const c of cases) {
      const leaseId = randomUUID();
      const providerLeaseId = `task-${randomUUID()}`;
      await db.insert(environmentLeases).values({
        id: leaseId, companyId: f.companyId, issueId: f.issueId, heartbeatRunId: predecessor!.id,
        provider, providerLeaseId, leasePolicy: c.leasePolicy, status: "pending_cleanup",
        releasedAt: new Date(), cleanupStatus: "failed", failureReason: "pending_cleanup_retry",
        metadata: {
          runnerTaskLease: true,
          runnerTaskExecutionStopped: c.stopped,
          ...(c.withReceipt ? { remoteExecutionTermination: makeReceipt(leaseId, providerLeaseId) } : {}),
        },
      });
      expect(await hasPendingRunCleanup(db, f.companyId, predecessor!.id)).toBe(true);
      await db.delete(environmentLeases).where(eq(environmentLeases.id, leaseId));
    }
  });

  it("does not hold a run for a different task", async () => {
    const f = await seed();
    await retainPreviousSessionClose(f, () => new Promise<void>(() => {}));
    const other = await seed();
    const run = await queueNextAssigneeRun(other);
    await heartbeatService(db).resumeQueuedRuns();
    await expect.poll(async () => (await readRun(run.id)).status).not.toBe("queued");
  });
});
