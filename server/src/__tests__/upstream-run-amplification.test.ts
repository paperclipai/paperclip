import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  controllerInstances,
  createDb,
  environmentLeases,
  executionWorkspaces,
  executionWorkspaceSnapshots,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  issueWatchdogs,
  nativeRunFinalizations,
  type Db,
} from "@paperclipai/db";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  proveControllerInstance,
  resetControllerInstanceLeaseForTests,
} from "../services/controller-instance-lease.js";
import { nextEnvironmentCleanupAt } from "../services/environment-cleanup-state.js";
import { registerEnvironmentCleanupWork } from "../services/environment-cleanup-work.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { inspectRemoteWorkspacePersistence } from "../services/remote-workspace-lifecycle.js";
import {
  registerRemoteWorkspaceSnapshotRetentionWork,
  remoteWorkspaceSnapshotRetentionService,
} from "../services/remote-workspace-snapshot-retention.js";
import { rehomeStrandedLegacyWorkspaceTasks } from "../services/recovery/legacy-workspace-rehome.js";
import { continueTasksAfterWorkspaceWriterReleased } from "../services/recovery/released-writer-escalation.js";
import { lockSourceCoordinator } from "../services/source-coordinator-lock.js";
import { taskWatchdogService } from "../services/task-watchdogs.js";
import type { StorageService } from "../storage/types.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("upstream run & control-plane amplification fixes", () => {
  let embeddedDb: EmbeddedPostgresTestDatabase;
  let db: Db;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  let companyId: string;
  let agentId: string;

  beforeAll(async () => {
    embeddedDb = await startEmbeddedPostgresTestDatabase("paperclip-upstream-run-amp-");
    db = createDb(embeddedDb.connectionString);
    meter = meterDatabaseStatements(db, embeddedDb.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Amplification Co",
      issuePrefix: "AMP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker",
      role: "engineer",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    resetControllerInstanceLeaseForTests();
    await db.execute(sql`
      truncate table
        controller_instances,
        environment_leases,
        execution_workspace_snapshots,
        issue_recovery_actions,
        issue_watchdogs,
        native_run_finalizations,
        heartbeat_runs,
        issues,
        execution_workspaces
      cascade
    `);
  });

  afterAll(async () => {
    meter?.uninstall();
    await embeddedDb?.cleanup();
  });

  it("caches immutable stopped/fenced boot states in proveControllerInstance with zero repeat DB queries", async () => {
    const stoppedBootId = `boot-stopped-${randomUUID()}`;
    const fencedBootId = `boot-fenced-${randomUUID()}`;
    await db.insert(controllerInstances).values([
      {
        bootId: stoppedBootId,
        processSpace: "ps-1",
        pid: 101,
        leaseExpiresAt: sql`now() - interval '5 minutes'`,
        stoppedAt: sql`now() - interval '4 minutes'`,
      },
      {
        bootId: fencedBootId,
        processSpace: "ps-2",
        pid: 102,
        leaseExpiresAt: sql`now() - interval '5 minutes'`,
        fencedAt: sql`now() - interval '4 minutes'`,
        fencedByEpoch: 99,
      },
    ]);

    const touchedAt = new Date(Date.now() - 10 * 60_000);
    expect(await proveControllerInstance(db, stoppedBootId, touchedAt)).toBe("stopped");
    expect(await proveControllerInstance(db, fencedBootId, touchedAt)).toBe("fenced");

    // Delete the rows underneath: cached immutable terminal states must still
    // resolve from memory without hitting PostgreSQL.
    await db.delete(controllerInstances);
    expect(await proveControllerInstance(db, stoppedBootId, touchedAt)).toBe("stopped");
    expect(await proveControllerInstance(db, fencedBootId, touchedAt)).toBe("fenced");
  });

  it("pre-filters ineligible setup_failed tasks before opening FOR UPDATE transactions in rehomeOne and continueOne", async () => {
    const workspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: workspaceId,
      companyId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "ws-ineligible",
      status: "active",
    });

    for (let i = 0; i < 8; i += 1) {
      const issueId = randomUUID();
      const runId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: `Blocked non-writer setup failure ${i}`,
        status: "blocked",
        assigneeAgentId: agentId,
        executionWorkspaceId: workspaceId,
        blockedTransitionAt: new Date(),
      });
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        issueId,
        status: "failed",
        errorCode: "setup_failed",
        error: "unrelated provider bootstrap failure",
        finishedAt: new Date(),
        resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      });
      await db.insert(issueRecoveryActions).values({
        id: randomUUID(),
        companyId,
        sourceIssueId: issueId,
        kind: "stranded_assigned_issue",
        cause: "setup_failed",
        fingerprint: `fp-${issueId}`,
        nextAction: "Inspect setup failure.",
        status: "escalated",
        ownerType: "board",
        evidence: {
          routingPolicy: "board_escalation_no_takeover_v1",
          latestRunErrorCode: "setup_failed",
          latestRunId: runId,
        },
      });
    }

    const txSpy = vi.spyOn(db, "transaction");
    try {
      const rehomeResult = await rehomeStrandedLegacyWorkspaceTasks(db, null, {
        companyId,
        skipPendingWakes: true,
      });
      expect(rehomeResult.candidateCount).toBe(0);
      expect(rehomeResult.rehomed).toEqual([]);

      const continueResult = await continueTasksAfterWorkspaceWriterReleased(db, null, {
        companyId,
        skipPendingWakes: true,
      });
      expect(continueResult.continued).toEqual([]);
      expect(txSpy).not.toHaveBeenCalled();
    } finally {
      txSpy.mockRestore();
    }
  });

  it("scopes remote workspace snapshot retention to hinted workspaceIds instead of scanning all committed snapshots", async () => {
    // Keep snapshot deadlines relative to the coordinator's wall clock.
    const now = new Date();
    const targetWsId = randomUUID();
    const otherWsIds: string[] = [];

    // Seed 30 healthy workspaces with committed snapshots.
    for (let i = 0; i < 30; i += 1) {
      const wsId = randomUUID();
      const snapId = randomUUID();
      otherWsIds.push(wsId);
      await db.insert(executionWorkspaces).values({
        id: wsId,
        companyId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: `healthy-ws-${i}`,
        status: "active",
        metadata: { remoteWorkspace: { snapshotId: snapId, epoch: 1, dirty: false } },
      });
      await db.insert(executionWorkspaceSnapshots).values({
        id: snapId,
        companyId,
        executionWorkspaceId: wsId,
        sourceOperationId: randomUUID(),
        generation: 1,
        epoch: 1,
        status: "committed",
      });
    }

    // Seed 1 target workspace with an orphaned committed snapshot.
    const orphanedSnapId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: targetWsId,
      companyId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "target-ws",
      status: "active",
      metadata: { remoteWorkspace: { snapshotId: randomUUID(), epoch: 2, dirty: false } },
    });
    await db.insert(executionWorkspaceSnapshots).values({
      id: orphanedSnapId,
      companyId,
      executionWorkspaceId: targetWsId,
      sourceOperationId: randomUUID(),
      generation: 1,
      epoch: 1,
      status: "committed",
    });

    const storage = {
      deleteObject: async () => undefined,
      headObject: async () => ({ exists: false }),
    } as unknown as StorageService;
    const svc = remoteWorkspaceSnapshotRetentionService(db, { storage, now: () => now });

    // Scoped tick should only inspect the target workspace and schedule its orphan.
    const result = await svc.tick(undefined, { workspaceIds: [targetWsId] });
    expect(result.checked).toBe(1);
    expect(result.scheduled).toBe(1);

    const [updated] = await db
      .select({ status: executionWorkspaceSnapshots.status, deleteAfter: executionWorkspaceSnapshots.deleteAfter })
      .from(executionWorkspaceSnapshots)
      .where(eq(executionWorkspaceSnapshots.id, orphanedSnapId));
    expect(updated?.status).toBe("superseded");
    expect(updated?.deleteAfter).not.toBeNull();

    // Verify registerRemoteWorkspaceSnapshotRetentionWork routes workspace:<uuid> hints to scoped ticks.
    const tickSpy = vi.spyOn(svc, "tick");
    let registeredOnSettled: ((hints?: ReadonlySet<string>) => void) | undefined;
    let registeredRun: ((signal: AbortSignal) => Promise<unknown>) | undefined;
    const fakeCoordinator = {
      register: (_queue: unknown, task: { onSettled?: (hints?: ReadonlySet<string>) => void; run: (signal: AbortSignal) => Promise<unknown> }) => {
        registeredOnSettled = task.onSettled;
        registeredRun = task.run;
        return { ready: Promise.resolve(), wake: () => undefined, reschedule: () => undefined, stop: async () => undefined };
      },
    } as unknown as ReturnType<typeof createDeliveryWorkCoordinator>;
    registerRemoteWorkspaceSnapshotRetentionWork(fakeCoordinator, svc, () => undefined);

    // First run is the initial full boot pass.
    await registeredRun!(new AbortController().signal);
    expect(tickSpy).toHaveBeenLastCalledWith(expect.any(AbortSignal));

    // A workspace:<uuid> hint must dispatch a scoped tick instead of a full scan.
    registeredOnSettled!(new Set([`workspace:${targetWsId}`]));
    await registeredRun!(new AbortController().signal);
    expect(tickSpy).toHaveBeenLastCalledWith(expect.any(AbortSignal), { workspaceIds: [targetWsId] });

    // A workspace:<uuid> hint arriving during a truncated multi-page full scan
    // must request a cursor reset before being cleared on the next full page.
    const resetSpy = vi.spyOn(svc, "resetCursor");
    tickSpy.mockResolvedValueOnce({ checked: 50, pinned: 0, scheduled: 0, deleted: 0, failed: 0, truncated: true });
    registeredOnSettled!(undefined);
    await registeredRun!(new AbortController().signal);
    resetSpy.mockClear();
    registeredOnSettled!(new Set([`workspace:${targetWsId}`]));
    tickSpy.mockResolvedValueOnce({ checked: 1, pinned: 0, scheduled: 0, deleted: 0, failed: 0, truncated: false });
    await registeredRun!(new AbortController().signal);
    expect(resetSpy).toHaveBeenCalledTimes(1);
    tickSpy.mockRestore();
    resetSpy.mockRestore();
  });

  it("rate-limits nextEnvironmentCleanupAt DB statements inside the spacing window for both empty and future-deadline states", async () => {
    const runBurstTest = async () => {
      const sweepPending = vi.fn().mockResolvedValue(undefined);
      let registeredOnSettled: (() => void) | undefined;
      let registeredRun: (() => Promise<unknown>) | undefined;
      const fakeCoordinator = {
        register: (_queue: unknown, task: { onSettled?: () => void; run: () => Promise<unknown> }) => {
          registeredOnSettled = task.onSettled;
          registeredRun = task.run;
          return { ready: Promise.resolve(), wake: () => undefined, reschedule: () => undefined, stop: async () => undefined };
        },
      } as unknown as ReturnType<typeof createDeliveryWorkCoordinator>;

      registerEnvironmentCleanupWork(db, fakeCoordinator, {
        sweepPending,
        canRun: () => true,
        minimumSpacingMs: 30_000,
      });

      // Initial sweep executes once and records lastDeadlineCheckAt.
      await registeredRun!();
      expect(sweepPending).toHaveBeenCalledTimes(1);

      // 10 rapid wakes inside the 5s rate-limit window must emit 0 DB statements.
      const before = meter.read().statements;
      for (let i = 0; i < 10; i += 1) {
        registeredOnSettled!();
        await registeredRun!();
      }
      const delta = meter.read().statements - before;
      expect(sweepPending).toHaveBeenCalledTimes(1);
      expect(delta).toBe(0);
    };

    // Case 1: empty cleanup tables (nextEnvironmentCleanupAt returns null).
    expect(await nextEnvironmentCleanupAt(db)).toBeNull();
    await runBurstTest();

    // Case 2: future deadline exists (pending_cleanup lease with future retry window).
    const futureRetryMs = Date.now() + 10 * 60_000;
    await db.insert(environmentLeases).values({
      id: randomUUID(),
      companyId,
      status: "pending_cleanup",
      leasePolicy: "ephemeral",
      provider: "fake",
      providerLeaseId: `sb-future-${randomUUID()}`,
      metadata: { pendingCleanupRetryAfterMs: futureRetryMs },
    });
    const nextFuture = await nextEnvironmentCleanupAt(db);
    expect(nextFuture).not.toBeNull();
    await runBurstTest();
  });

  it("executes prepared statements for inspectRemoteWorkspacePersistence, lockSourceCoordinator, and taskWatchdogService.getActiveForIssue", async () => {
    const wsId = randomUUID();
    const snapId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();

    const authorityMetadata = {
      remoteWorkspace: {
        schema: "paperclip.remote-workspace.v1",
        source: { kind: "empty" },
        snapshotId: snapId,
        epoch: 1,
        dirty: false,
        location: null,
        writerRunId: null,
      },
    };
    await db.insert(executionWorkspaces).values({
      id: wsId,
      companyId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "ws-prep",
      status: "active",
      metadata: authorityMetadata,
    });
    await db.insert(executionWorkspaceSnapshots).values({
      id: snapId,
      companyId,
      executionWorkspaceId: wsId,
      sourceOperationId: randomUUID(),
      generation: 1,
      epoch: 1,
      status: "committed",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Prepared test issue",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      issueId,
      nativeIssueId: issueId,
      status: "running",
      runtimeMode: "native",
    });
    await db.insert(nativeRunFinalizations).values({
      runId,
      companyId,
      issueId,
      phase: "collecting",
    });
    await db.insert(issueWatchdogs).values({
      id: randomUUID(),
      companyId,
      issueId,
      watchdogAgentId: agentId,
      instructions: "Watch this issue",
      status: "active",
    });

    // Run twice to exercise both prepare + cached-prepared execution.
    for (let i = 0; i < 2; i += 1) {
      const persistence = await inspectRemoteWorkspacePersistence(db, {
        id: wsId,
        companyId,
        metadata: authorityMetadata,
      });
      expect(persistence.ready).toBe(true);

      const lockResult = await lockSourceCoordinator(db, companyId, runId);
      expect(lockResult.busy).toBe(false);
      expect(lockResult.coordinator?.runId).toBe(runId);

      const watchdog = await taskWatchdogService(db).getActiveForIssue(companyId, issueId);
      expect(watchdog?.issueId).toBe(issueId);
      expect(watchdog?.status).toBe("active");
    }
  });
});
