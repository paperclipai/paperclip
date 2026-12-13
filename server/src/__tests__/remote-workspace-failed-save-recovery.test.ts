import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  workspaceOperations,
} from "@paperclipai/db";
import { readRemoteWorkspaceAuthority } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { currentProcessSpaceHash } from "../services/controller-process-identity.js";
import { ENVIRONMENT_LEASE_CONTROLLER_KEY } from "../services/environment-lease-controller.js";
import { settleEnvironmentRunLease } from "../services/environment-run-lease-settlement.js";
import {
  FAILED_SAVE_ABANDON_REASON,
  MAX_AUTOMATIC_FAILED_SAVE_ABANDONMENTS,
  readRemoteWorkspaceWriterHold,
  releaseFailedSaveRemoteWorkspaceWriter,
} from "../services/remote-workspace-writer-hold.js";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";
import { getConversationOwnershipBlocker } from "../services/conversation-continuation.js";
import { hasPendingRunCleanup } from "../services/execution-blocker.js";
import { abandonedWorkspaceFilesHeldOnLease, parkAbandonedWorkspaceFilesLease } from "../services/remote-workspace-abandoned-files-hold.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const pid = child.pid!;
  await new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill("SIGKILL"); });
  return pid;
}

const PROVIDER_LEASE_ID = "ssh://root@executor.example.test:22/workspace/paperclip";

/**
 * Several SSH runs were writing their own task workspaces when the remote host
 * restarted. Each run's final save failed (`remote_workspace_operation_failed`),
 * so each workspace keeps a dirty epoch naming its dead writer, and each run's
 * lease stays active for an export that can never happen.
 */
suite("SSH workspaces whose writer's own save failed when the host went away", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  let agentId = "";
  let environmentId = "";

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-failed-save-recovery-");
    db = createDb(temporary.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "FSR",
      requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Coder", role: "engineer", status: "idle",
      adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    environmentId = randomUUID();
    await db.insert(environments).values({ id: environmentId, companyId, name: "Remote host", driver: "ssh", status: "active",
      config: { host: "executor.example.test", port: 22, username: "root", remoteWorkspacePath: "/workspace/paperclip" } });
  }, 30_000);

  afterAll(async () => {
    await temporary?.cleanup();
  });

  let issueNumber = 0;
  async function seed(options: {
    issueStatus?: string; saveStatus?: string; saveFailureCode?: string | null; runtimeMode?: string;
    extraSaveRunning?: boolean; priorAbandonments?: number; recoveryHold?: boolean; resultJson?: Record<string, unknown>;
  } = {}) {
    const workspaceId = randomUUID(), runId = randomUUID(), leaseId = randomUUID(), snapshotId = randomUUID();
    const remoteCwd = `/workspace/paperclip/.paperclip-workspaces/${workspaceId}-1-${leaseId}`;
    issueNumber += 1;
    const [task] = await db.insert(issues).values({ companyId, title: `Task ${issueNumber}`, issueNumber,
      status: options.issueStatus ?? "in_progress", assigneeAgentId: agentId }).returning();
    const location = { environmentId, leaseId, providerLeaseId: PROVIDER_LEASE_ID, remoteCwd };
    const now = Date.now();
    const priorReceipts = Array.from({ length: options.priorAbandonments ?? 0 }, (_, index) => ({
      schema: "paperclip.remote-workspace-abandoned-epoch.v1", epoch: index, runId: randomUUID(), snapshotId,
      location: { ...location, remoteCwd: `${remoteCwd}-old-${index}` }, reason: FAILED_SAVE_ABANDON_REASON,
      abandonedAt: new Date(now - (index + 1) * 60_000).toISOString(),
      retainUntil: new Date(now + 86_400_000).toISOString() }));
    await db.insert(executionWorkspaces).values({ id: workspaceId, companyId, sourceIssueId: task.id, name: "Task workspace",
      mode: "isolated_workspace", strategyType: "git_worktree", status: "active", providerType: "cloud_sandbox",
      metadata: { remoteWorkspace: { schema: "paperclip.remote-workspace.v1", epoch: 1, snapshotId, dirty: true,
        writerRunId: runId, location, source: { kind: "git", repoUrl: "https://example.test/repo.git", ref: "main" } },
        ...(priorReceipts.length ? { remoteWorkspaceAbandonedEpochs: priorReceipts } : {}) } });
    await db.update(issues).set({ executionWorkspaceId: workspaceId }).where(eq(issues.id, task.id));
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId: task.id, invocationSource: "on_demand",
      runtimeMode: options.runtimeMode ?? "legacy", status: "failed", errorCode: "adapter_failed",
      error: "remote_workspace_operation_failed: operation=capture exit=255", nextEventSeq: 1,
      startedAt: new Date(now - 600_000), finishedAt: new Date(now - 300_000), contextSnapshot: { issueId: task.id },
      resultJson: options.resultJson ?? { failureCause: "RemoteWorkspaceOperationError", workspaceRestoreFailure: "restore_failed",
        conversationContinuation: "continue_conversation_v1" },
      runnerProfileJson: { remoteWorkspace: { schema: "paperclip.remote-workspace-run.v1", state: "prepared", epoch: 1,
        workspaceId, leaseId, providerLeaseId: PROVIDER_LEASE_ID, remoteCwd, snapshotId } } });
    await db.insert(environmentLeases).values({ id: leaseId, companyId, heartbeatRunId: runId, issueId: task.id,
      executionWorkspaceId: workspaceId, environmentId, status: "active", leasePolicy: "ephemeral", provider: "ssh",
      providerLeaseId: PROVIDER_LEASE_ID, metadata: { driver: "ssh", remoteCwd,
        [ENVIRONMENT_LEASE_CONTROLLER_KEY]: { bootId: "earlier-boot", pid: await exitedPid(),
          hostHash: currentProcessSpaceHash(), processStartedAt: null } } });
    await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId: workspaceId, heartbeatRunId: runId,
      phase: "remote_workspace_snapshot", status: "succeeded", startedAt: new Date(now - 590_000),
      metadata: { epoch: 1, boundary: "initial", snapshotId } });
    await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId: workspaceId, heartbeatRunId: runId,
      phase: "remote_workspace_snapshot", status: options.saveStatus ?? "failed", startedAt: new Date(now - 301_000),
      metadata: { epoch: 1, boundary: "final", ...(options.saveFailureCode === null ? {} : { lastFailure: {
        code: options.saveFailureCode ?? "remote_workspace_operation_failed",
        cause: "remote_workspace_operation_failed: operation=capture exit=255" } }) } });
    if (options.extraSaveRunning) {
      await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId: workspaceId, heartbeatRunId: runId,
        phase: "remote_workspace_snapshot", status: "running", startedAt: new Date(now - 400_000), metadata: { epoch: 1 } });
    }
    if (options.recoveryHold) {
      await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: task.id, kind: "workspace_restore",
        status: "active", ownerType: "board", cause: "workspace_restore", fingerprint: `hold:${runId}`,
        nextAction: "Repair the workspace", evidence: { runId } });
    }
    return { taskId: task.id, workspaceId, runId, leaseId, snapshotId, remoteCwd };
  }

  async function settle(runId: string) {
    const records = await OWNABLE_KINDS.find(kind => kind.id === "environment_run_lease_active")!.listForRuns!(db, [runId]);
    expect(records).toHaveLength(1);
    return settleEnvironmentRunLease(db, records[0]!, { now: new Date(), proof: { verdict: "gone", reason: "pid_dead" } });
  }

  async function workspace(id: string) {
    return (await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id)))[0]!;
  }

  async function lease(id: string) {
    return (await db.select().from(environmentLeases).where(eq(environmentLeases.id, id)))[0]!;
  }

  it("sets each dead writer's files aside untouched and releases its lease, so the task continues from its last save", async () => {
    const tasks = [await seed(), await seed(), await seed()];
    for (const task of tasks) {
      expect(await settle(task.runId)).toEqual({ settled: true, reason: "pid_dead" });
      expect(await lease(task.leaseId)).toMatchObject({ status: "pending_cleanup" });
      const row = await workspace(task.workspaceId);
      // The last committed save stays the content; the next run restores it into a new directory.
      expect(readRemoteWorkspaceAuthority(row.metadata)).toMatchObject({ epoch: 2, dirty: false, writerRunId: null,
        location: null, snapshotId: task.snapshotId });
      // The unverified root is kept and recorded, never reused or deleted.
      expect(row.metadata?.remoteWorkspaceAbandonedEpochs).toEqual([expect.objectContaining({
        runId: task.runId, epoch: 1, reason: FAILED_SAVE_ABANDON_REASON,
        location: expect.objectContaining({ remoteCwd: task.remoteCwd }) })]);
    }
    // The set-aside files hold never parks an SSH lease: releasing it destroys nothing.
    for (const task of tasks) {
      expect(await abandonedWorkspaceFilesHeldOnLease(db, await lease(task.leaseId))).toBe(false);
      expect(await parkAbandonedWorkspaceFilesLease(db, { id: task.leaseId, companyId, heartbeatRunId: task.runId },
        ["pending_cleanup"])).toBe(false);
      // What the pending_cleanup sweep records once it releases the SSH lease (see #15120).
      await db.update(environmentLeases).set({ status: "expired", cleanupStatus: "success", releasedAt: new Date(),
        failureReason: "pending_cleanup_retry" }).where(eq(environmentLeases.id, task.leaseId));
      expect(await getConversationOwnershipBlocker(db, companyId, task.taskId)).toBeNull();
      expect(await hasPendingRunCleanup(db, companyId, task.runId)).toBe(false);
    }
    const logged = await db.select().from(activityLog).where(eq(activityLog.action, "workspace.remote_epoch_abandoned"));
    expect(logged.filter(entry => tasks.some(task => task.workspaceId === entry.entityId))
      .map(entry => entry.details?.reason)).toEqual([FAILED_SAVE_ABANDON_REASON, FAILED_SAVE_ABANDON_REASON, FAILED_SAVE_ABANDON_REASON]);
  }, 60_000);

  it.each([
    ["the task is in Backlog (a person stopped it)", { issueStatus: "backlog" }],
    ["the task is cancelled", { issueStatus: "cancelled" }],
    ["the last save did not fail", { saveStatus: "succeeded" }],
    ["the save failed for a reason other than the remote host", { saveFailureCode: "remote_workspace_save_conflict" }],
    ["a save of the epoch is still running", { extraSaveRunning: true }],
    ["the run is a native run (its finalizer owns the files)", { runtimeMode: "native" }],
    ["a recovery hold names the run", { recoveryHold: true }],
    ["the run has sandbox restore recovery", { resultJson: { workspaceRestoreFailure: "restore_failed",
      workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [randomUUID()] } } }],
    ["the automatic limit was reached", { priorAbandonments: MAX_AUTOMATIC_FAILED_SAVE_ABANDONMENTS }],
  ])("keeps the lease and the unsaved files as they are when %s", async (_label, options) => {
    const task = await seed(options);
    const before = await workspace(task.workspaceId);
    const outcome = await settle(task.runId);
    expect(outcome.settled).toBe(false);
    expect(await lease(task.leaseId)).toMatchObject({ status: "active" });
    expect((await workspace(task.workspaceId)).metadata).toEqual(before.metadata);
  }, 60_000);

  it("still treats a writer's unsettled SSH lease as an execution owner until it is parked for the set-aside files", async () => {
    const task = await seed({ issueStatus: "backlog" });
    expect(await getConversationOwnershipBlocker(db, companyId, task.taskId)).toMatchObject({ runId: task.runId,
      cause: "execution_owner_active" });
    // A retained SSH lease that was not parked for abandoned files still blocks.
    await db.update(environmentLeases).set({ status: "retained", cleanupStatus: "failed" }).where(eq(environmentLeases.id, task.leaseId));
    expect(await getConversationOwnershipBlocker(db, companyId, task.taskId)).toMatchObject({ runId: task.runId });
    expect(await hasPendingRunCleanup(db, companyId, task.runId)).toBe(true);
  }, 60_000);

  it("treats an SSH lease parked earlier for set-aside files as settled", async () => {
    const task = await seed({ issueStatus: "backlog" });
    await db.update(environmentLeases).set({ status: "retained", cleanupStatus: "failed",
      failureReason: "abandoned_workspace_files_held",
      metadata: { driver: "ssh", abandonedWorkspaceFilesParked: { parkedAt: new Date().toISOString() } } })
      .where(eq(environmentLeases.id, task.leaseId));
    expect(await getConversationOwnershipBlocker(db, companyId, task.taskId)).toBeNull();
    expect(await hasPendingRunCleanup(db, companyId, task.runId)).toBe(false);
  }, 60_000);

  it("frees a workspace whose SSH writer's restore of the saved version failed before any work", async () => {
    const task = await seed();
    const restoreRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: restoreRunId, companyId, agentId, issueId: task.taskId, invocationSource: "automation",
      runtimeMode: "legacy", status: "failed", errorCode: "remote_workspace_restore_failed", nextEventSeq: 1,
      error: "remote_workspace_restore_failed: step=sandbox_restore", finishedAt: new Date(), contextSnapshot: { issueId: task.taskId },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        remoteWorkspaceRestore: { step: "sandbox_restore", retryable: true } } });
    const restoreLeaseId = randomUUID();
    await db.insert(environmentLeases).values({ id: restoreLeaseId, companyId, heartbeatRunId: restoreRunId, issueId: task.taskId,
      environmentId, status: "pending_cleanup", leasePolicy: "ephemeral", provider: "ssh", providerLeaseId: PROVIDER_LEASE_ID,
      metadata: { driver: "ssh" } });
    const authority = { schema: "paperclip.remote-workspace.v1" as const, epoch: 3, snapshotId: task.snapshotId, dirty: false,
      writerRunId: restoreRunId, location: null, source: { kind: "git" as const, repoUrl: "https://example.test/repo.git", ref: "main" } };
    // While its lease is still being cleaned up, the writer keeps the workspace.
    expect((await readRemoteWorkspaceWriterHold(db, { companyId, authority, runId: randomUUID() })).kind).toBe("held");
    await db.update(environmentLeases).set({ status: "expired", cleanupStatus: "success", releasedAt: new Date() })
      .where(eq(environmentLeases.id, restoreLeaseId));
    expect(await readRemoteWorkspaceWriterHold(db, { companyId, authority, runId: randomUUID() })).toEqual({ kind: "free" });
    // A writer that got as far as publishing a root still holds it.
    expect((await readRemoteWorkspaceWriterHold(db, { companyId, authority: { ...authority,
      location: { environmentId, leaseId: restoreLeaseId, providerLeaseId: PROVIDER_LEASE_ID, remoteCwd: "/x" } },
      runId: randomUUID() })).kind).toBe("held");
  }, 60_000);

  it("does not act for a lease whose owner was not proven gone by the caller", async () => {
    const task = await seed();
    const row = await workspace(task.workspaceId);
    // A caller that does not hold the writer's active lease (a new run's reservation) must wait for it.
    const released = await db.transaction(tx => releaseFailedSaveRemoteWorkspaceWriter(tx, {
      workspace: row, authority: readRemoteWorkspaceAuthority(row.metadata)!, callerRunId: randomUUID() }));
    expect(released).toBeNull();
    expect((await workspace(task.workspaceId)).metadata).toEqual(row.metadata);
  }, 60_000);

  it("lets a new run's reservation continue once the writer's lease is no longer active", async () => {
    const task = await seed();
    await db.update(environmentLeases).set({ status: "released", releasedAt: new Date() }).where(eq(environmentLeases.id, task.leaseId));
    const row = await workspace(task.workspaceId);
    const released = await db.transaction(tx => releaseFailedSaveRemoteWorkspaceWriter(tx, {
      workspace: row, authority: readRemoteWorkspaceAuthority(row.metadata)!, callerRunId: randomUUID(), wakeWaiters: false }));
    expect(released?.authority).toMatchObject({ epoch: 2, dirty: false, writerRunId: null, location: null });
  }, 60_000);
});
