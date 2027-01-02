import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { agents, authUsers, companyMemberships, environmentLeases, environments, executionWorkspaces, heartbeatRunEvents, heartbeatRuns, issues, nativeRunFinalizations, plugins } from "@paperclipai/db";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { beforeAll, expect, it, vi } from "vitest";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { DurablePrpControlPlane } from "../vendor/paperclip-runner/index.js";
import * as storageBackend from "../storage/index.js";
import { getStorageService } from "../storage/index.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { heartbeatService } from "../services/heartbeat.js";
import { environmentRuntimeService, classifyEnvironmentCapabilities, type EnvironmentDriverResumeInput } from "../services/environment-runtime.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { buildNativeExecutionInput } from "../services/native-runtime/native-execution-input.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import { registerNativeRunnerCheckpoint } from "../services/native-runtime/native-runner-checkpoint.js";
import { NATIVE_PLUGIN_TASK_CLEANUP_WAIT, NATIVE_REVIEWED_CHAT_BINDING_WAIT } from "../services/native-runtime/native-controller-recovery.js";
import { deferResumedRunForReviewedChatBinding, REVIEWED_CHAT_RESUME_MAX_DEFERRALS, REVIEWED_CHAT_RESUME_RETRY_MS } from "../services/heartbeat/reviewed-chat-binding-wait.js";
import {
  deferResumedRunForPluginTaskCleanup,
  PLUGIN_TASK_CLEANUP_RESUME_MAX_DEFERRALS,
  PLUGIN_TASK_CLEANUP_RESUME_RETRY_MS,
} from "../services/heartbeat/plugin-task-cleanup-wait.js";
import { claimNativeSessionResumptions } from "../services/native-runtime/native-finalization-reconciler.js";
import { decideScheduledResumeContinuation } from "../services/native-runtime/scheduled-resume-continuation.js";
import { currentControllerProcessStamp } from "../services/controller-process-identity.js";
import { ReviewedChatBindingNotReadyError } from "../services/reviewed-chat-binding-diagnostics.js";
import { describeEmbeddedPostgres, nativeRestartFixture } from "./helpers/native-restart.js";

// Reviewed chat attestation has its own real-database suite
// (external-chat-wait.integration). Here it only reports that its short wait
// ran out, so the resumed run's routing through the real heartbeat is tested.
const attestation = vi.hoisted(() => ({ notReady: 0, calls: 0 }));
vi.mock("../services/heartbeat/run-preparation.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/heartbeat/run-preparation.js")>();
  return {
    ...actual,
    attestReviewedExternalChatRun: async (...args: Parameters<typeof actual.attestReviewedExternalChatRun>) => {
      attestation.calls++;
      if (attestation.notReady > 0) {
        attestation.notReady--;
        throw new ReviewedChatBindingNotReadyError();
      }
      return actual.attestReviewedExternalChatRun(...args);
    },
  };
});

// PAPERCLIP-BACKEND-7M: a resumed native chat run re-proves its reviewed chat
// binding before it reaches its Runner again. When that proof's short wait ran
// out, run completion recorded a terminal setup_failed, because its bounded
// retry for this wait only covers runs that never started native execution.
describeEmbeddedPostgres("heartbeat native reviewed chat resume wait", () => {
  const fixture = nativeRestartFixture();
  let runtimeRoot: string, companyId: string, agentId: string;
  beforeAll(() => { ({ runtimeRoot, companyId, agentId } = fixture.current); });

  /** Seeds a running remote native run whose controller was lost, so restart
   * recovery claims it to reattach its original sandbox allocation. Callers
   * restore process state by running `restore` in a `finally`; a setup that
   * fails partway restores what it already changed before rethrowing. */
  type ArrangeOptions = {
    resumeLease: (input: EnvironmentDriverResumeInput) => Promise<EnvironmentDriverResumeInput["lease"] | null>;
    execute: () => Promise<never>;
  };
  async function arrangeRemoteRestart(label: string, options: ArrangeOptions) {
    const restore: Array<() => unknown> = [];
    const restoreAll = async () => { for (const step of restore) { try { await step(); } catch { /* keep restoring */ } } };
    try {
      return { ...(await seedRemoteRestart(restore, label, options)), restore: restoreAll };
    } catch (error) {
      await restoreAll();
      throw error;
    }
  }

  async function seedRemoteRestart(restore: Array<() => unknown>, label: string, options: ArrangeOptions) {
    const f = await fixture.seedRun(label);
    const db = f.db, workspaceId = randomUUID(), environmentId = randomUUID(), leaseId = randomUUID();
    const settings = instanceSettingsService(db), previous = await settings.getExperimental();
    restore.push(() => settings.updateExperimental(previous));
    const priorDatabase = process.env.DATABASE_URL, priorKey = process.env.PAPERCLIP_SECRETS_MASTER_KEY;
    restore.push(() => {
      if (priorDatabase === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = priorDatabase;
      if (priorKey === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY; else process.env.PAPERCLIP_SECRETS_MASTER_KEY = priorKey;
    });
    const localStorage = getStorageService();
    const storage = vi.spyOn(storageBackend, "getStorageService").mockReturnValue({ ...localStorage, provider: "s3" });
    restore.push(() => storage.mockRestore());
    process.env.DATABASE_URL = fixture.current.temporary.connectionString;
    process.env.PAPERCLIP_SECRETS_MASTER_KEY = "71".repeat(32);
    const userId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: "Original operator", email: `${userId}@example.invalid`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, membershipRole: "owner" });
    const remoteCwd = path.join(runtimeRoot, workspaceId), providerLeaseId = `sandbox://fake/${randomUUID()}`;
    await mkdir(remoteCwd, { recursive: true });
    await writeFile(path.join(remoteCwd, "saved.txt"), "unfinished original work\n");
    await db.insert(environments).values({ id: environmentId, name: `Bound original allocation ${label}`, driver: "sandbox",
      config: { provider: "fake", image: "fixture:test" } });
    await db.update(agents).set({ defaultEnvironmentId: environmentId }).where(eq(agents.id, agentId));
    const reference = { schema: "paperclip.remote-workspace-run.v1", workspaceId, leaseId, providerLeaseId,
      remoteCwd, epoch: 1, state: "prepared", snapshotId: null };
    await db.insert(executionWorkspaces).values({ id: workspaceId, companyId, sourceIssueId: f.issueId,
      mode: "isolated_workspace", strategyType: "project_primary", providerType: "cloud_sandbox", name: "Original files",
      cwd: `/workspaces/${workspaceId}`, metadata: { remoteWorkspace: { schema: "paperclip.remote-workspace.v1",
        epoch: 1, snapshotId: null, source: { kind: "empty" }, location: { environmentId, leaseId, providerLeaseId, remoteCwd },
        writerRunId: f.runId, dirty: true } } });
    await db.update(issues).set({ executionWorkspaceId: workspaceId }).where(eq(issues.id, f.issueId));
    await db.insert(environmentLeases).values({ id: leaseId, companyId, issueId: f.issueId, heartbeatRunId: f.runId,
      executionWorkspaceId: workspaceId, environmentId, provider: "fake", providerLeaseId, status: "active",
      leasePolicy: "ephemeral", metadata: { driver: "sandbox", provider: "fake", image: "fixture:test", remoteCwd, agentId } });
    const execution = buildNativeExecutionInput({ companyId, agentId, runId: f.runId,
      issue: { id: f.issueId, identifier: "NRR-REVIEWED-CHAT-RESUME", title: "Preserve original work", description: null, workMode: "standard" },
      taskPrompt: "Continue the original task.", provider: "codex",
      workspace: { id: workspaceId, cwd: remoteCwd, repoUrl: null, repoRef: null, branchName: null },
      normalizedSessionId: f.native.normalizedSessionId, runtimeContext: nativeRuntimeContextFixture(),
      completionContract: { id: randomUUID(), sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
        contract: { revision: "1", objective: "Preserve original work", criteria: [{ id: "objective", requirement: "Retain files" }] } } });
    const identity = { companyId, issueId: f.issueId, runId: f.runId, agentId, sessionId: f.native.normalizedSessionId };
    await db.update(heartbeatRuns).set({ runnerProfileJson: { ...f.preparedProfile, remoteWorkspace: reference,
      nativeExecutionInput: execution, sessionCheckpoint: { identity, providerSessionId: "original-provider" } },
      responsibleUserId: userId, contextSnapshot: { issueId: f.issueId, executionWorkspaceId: workspaceId } }).where(eq(heartbeatRuns.id, f.runId));
    await db.update(nativeRunFinalizations).set({ controllerBootId: fixture.current.successor.bootId,
      controllerGeneration: 1, attempt: 1, leaseOwner: "previous-controller", leaseExpiresAt: new Date(Date.now() + 60_000) })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    const authority = new DurablePrpControlPlane({ stateDirectory: path.join(runtimeRoot, f.runId, "control-plane"),
      identity: fixture.transportOptions(f, runtimeRoot).prpIdentity,
      expectedRunnerVersion: "reviewed-chat-fixture", expectedRunnerDigest: `sha256:${"a".repeat(64)}` });
    await registerNativeRunnerCheckpoint({ db, binding: { companyId, issueId: f.issueId, runId: f.runId },
      bootId: fixture.current.successor.bootId, authority });
    await authority.stop();
    await issueRecoveryActionService(db).upsertSourceScoped({ companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", ownerType: "board", returnOwnerAgentId: agentId, cause: "native_session_interrupted",
      fingerprint: `native-interruption:${f.runId}`, evidence: { runId: f.runId },
      nextAction: "Inspect the interrupted source and preserve its work.", maxAttempts: 3, wakePolicy: null,
      supersedeOnIdentityChange: true });
    await db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(0) })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    const acquireAllocation = vi.fn(async () => { throw new Error("Unexpected new allocation"); });
    const readyAllocation = vi.fn(options.resumeLease);
    const runtime = environmentRuntimeService(db, { drivers: [{ driver: "sandbox",
      acquireRunLease: acquireAllocation,
      resumeRunLease: readyAllocation as never,
      releaseRunLease: async () => { throw new Error("Unexpected destructive cleanup"); },
      retryPendingSandboxTeardown: async () => { throw new Error("Stop must remain separately verified"); },
      realizeWorkspace: async () => { throw new Error("Unexpected workspace realization"); },
      execute: options.execute,
      syncIn: options.execute,
      syncOut: options.execute,
      supportsSync: () => true,
      resolveCapabilities: async () => classifyEnvironmentCapabilities({ verifiedMethods: ["environmentSyncIn", "environmentSyncOut", "environmentExecute"], declared: null, narrowing: null }),
    }] });
    await settings.updateExperimental({ enableNativeRunner: true });
    const heartbeat = heartbeatService(db, { environmentRuntime: runtime,
      nativeSessionBackendFactory: () => { throw new Error("No provider backend may be created"); } });
    restore.unshift(() => heartbeat.drainActiveRunExecutions());
    return { f, db, heartbeat, userId, workspaceId, environmentId, leaseId, providerLeaseId, remoteCwd,
      acquireAllocation, readyAllocation };
  }

  // A remote native run's provider turn failed with a retryable transport error,
  // and restart recovery reattached it. The resume re-proves the run's reviewed
  // chat binding; its short lock wait ran out. The same run waits and re-proves
  // the binding instead of ending as setup_failed, within the bounded retries.
  it("keeps a reattached chat run on its same-run retry while reviewed chat attestation is not ready, within the bound", async () => {
    let arranged: Awaited<ReturnType<typeof arrangeRemoteRestart>> | undefined;
    const execute = vi.fn(async (): Promise<never> => { throw new Error("A resume without an attested binding must not execute"); });
    try {
      arranged = await arrangeRemoteRestart("REVIEWED-CHAT-NOT-READY", { resumeLease: async ({ lease }) => lease, execute });
      const { f, db, heartbeat, readyAllocation } = arranged;
      const commentId = randomUUID();
      const [current] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      await db.update(heartbeatRuns).set({ contextSnapshot: { ...current.contextSnapshot, source: "chat:slack",
        wakeReason: "issue_commented", wakeCommentId: commentId, wakeCommentIds: [commentId] } })
        .where(eq(heartbeatRuns.id, f.runId));
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, f.issueId));
      attestation.calls = 0;
      attestation.notReady = REVIEWED_CHAT_RESUME_MAX_DEFERRALS + 1;
      const read = async () => {
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
        const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
        const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
        return { run, coordinator, task };
      };

      for (let cycle = 1; cycle <= REVIEWED_CHAT_RESUME_MAX_DEFERRALS; cycle++) {
        const started = Date.now();
        const { claims } = await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
        expect(claims).toEqual([expect.objectContaining({ kind: "reattach_remote_runner", runId: f.runId })]);
        await heartbeat.drainActiveRunExecutions();
        expect(attestation.calls).toBe(cycle);
        const { run, coordinator, task } = await read();
        expect(run).toMatchObject({ status: "running", errorCode: null, error: null,
          contextSnapshot: expect.objectContaining({ reviewedChatBindingDeferrals: cycle }) });
        expect(coordinator).toMatchObject({ phase: "retryable_failure", leaseOwner: null, resultId: null,
          failureCode: NATIVE_REVIEWED_CHAT_BINDING_WAIT });
        expect(coordinator.nextAttemptAt!.getTime() - started).toBeGreaterThanOrEqual(REVIEWED_CHAT_RESUME_RETRY_MS);
        expect(task).toMatchObject({ status: "in_review", executionRunId: f.runId });
        expect(await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, f.runId)))
          .toEqual(expect.arrayContaining([expect.objectContaining({ eventType: "lifecycle",
            payload: expect.objectContaining({ retryReasonCode: NATIVE_REVIEWED_CHAT_BINDING_WAIT }) })]));
        // Not due yet: restart recovery leaves the waiting run alone.
        expect((await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId])).claims).toEqual([]);
        // The scheduled re-check becomes due.
        await db.update(nativeRunFinalizations).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
          .where(eq(nativeRunFinalizations.runId, f.runId));
      }
      // After the bound, the wait stays reportable and ends the run as before.
      await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      await heartbeat.drainActiveRunExecutions();
      expect(attestation.calls).toBe(REVIEWED_CHAT_RESUME_MAX_DEFERRALS + 1);
      const { run } = await read();
      expect(run).toMatchObject({ status: "failed", errorCode: "setup_failed", error: "reviewed_chat_execution_binding_not_ready" });
      expect(readyAllocation).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.nativeIssueId, f.issueId))).toHaveLength(1);
    } finally {
      attestation.notReady = 0;
      await arranged?.restore();
    }
  }, 90_000);
  // A local native run whose provider turn was interrupted is claimed for a
  // same-run resume. The claim moves its exact-checkpoint evidence into its
  // claim history and clears the failure detail. When reviewed chat
  // attestation then waits, the next claim must still be allowed to continue
  // the interrupted turn (Greptile review).
  it("keeps a local run's interrupted-turn resume evidence across a reviewed chat wait", async () => {
    const f = await fixture.seedRun("REVIEWED-CHAT-LOCAL-RESUME");
    const db = f.db;
    const execution = buildNativeExecutionInput({ companyId, agentId, runId: f.runId,
      issue: { id: f.issueId, identifier: "NRR-REVIEWED-CHAT-LOCAL-RESUME", title: "Continue the turn", description: null, workMode: "standard" },
      taskPrompt: "Continue the interrupted turn.", provider: "codex",
      workspace: { id: randomUUID(), cwd: path.join(runtimeRoot, f.runId), repoUrl: null, repoRef: null, branchName: null },
      normalizedSessionId: f.native.normalizedSessionId, runtimeContext: nativeRuntimeContextFixture(),
      completionContract: { id: randomUUID(), sha256: `sha256:${"b".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
        contract: { revision: "1", objective: "Continue the turn", criteria: [{ id: "objective", requirement: "Finish" }] } } });
    const identity = { companyId, issueId: f.issueId, runId: f.runId, agentId, sessionId: f.native.normalizedSessionId };
    await db.update(heartbeatRuns).set({ runnerProfileJson: { ...f.preparedProfile, nativeExecutionInput: execution,
      sessionCheckpoint: { identity, providerSessionId: "interrupted-provider" } } }).where(eq(heartbeatRuns.id, f.runId));
    const interrupted = { recoveryMode: "exact_checkpoint_resume", recoverable: true, providerSessionEstablished: true,
      checkpointExists: true, originalFailureCode: "provider_turn_lost_on_restore" };
    await db.update(nativeRunFinalizations).set({ phase: "retryable_failure", attempt: 1, leaseOwner: null,
      leaseExpiresAt: null, nextAttemptAt: null, failureCode: "provider_turn_lost_on_restore", failureDetail: interrupted })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    const continuation = (coordinator: typeof nativeRunFinalizations.$inferSelect) => decideScheduledResumeContinuation({
      restartRecovery: false, targetKind: "local", coordinatorPhase: coordinator.phase, failureDetail: coordinator.failureDetail,
      resumeClaim: (coordinator.recoveryHistory as Record<string, unknown>[]).at(-1) ?? null,
      controllerBootId: currentControllerProcessStamp().bootId, admittedAttempt: 2, localStop: { processPid: null } });
    const read = async () => (await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId)))[0]!;

    const [first] = await claimNativeSessionResumptions({ db, runnerInstanceId: "fixture-runner", runIds: [f.runId] });
    expect(first).toBeDefined();
    expect(continuation(await read())).toEqual({ allowed: true });
    const schedule = vi.fn();
    expect(await deferResumedRunForReviewedChatBinding(db, { run: { id: f.runId, companyId },
      error: new ReviewedChatBindingNotReadyError(), leaseOwner: first!.leaseOwner, schedule,
      record: async () => undefined })).toBe("deferred");
    const [, retryAt] = schedule.mock.calls[0]! as [string, Date];
    const waiting = await read();
    expect(waiting).toMatchObject({ phase: "retryable_failure", failureCode: NATIVE_REVIEWED_CHAT_BINDING_WAIT,
      failureDetail: expect.objectContaining({ recoveryMode: "exact_checkpoint_resume", recoverable: true,
        providerSessionEstablished: true, checkpointExists: true }) });

    const [second] = await claimNativeSessionResumptions({ db, runnerInstanceId: "fixture-runner", runIds: [f.runId], now: retryAt });
    expect(second).toBeDefined();
    expect(continuation(await read())).toEqual({ allowed: true });
  }, 60_000);

  it("defers a resumed native run on retryable plugin task cleanup pending within the bound and refuses non-retryable or exhausted refusals", async () => {
    const f = await fixture.seedRun("PLUGIN-TASK-CLEANUP-RESUME");
    const db = f.db;
    const execution = buildNativeExecutionInput({ companyId, agentId, runId: f.runId,
      issue: { id: f.issueId, identifier: "NRR-PLUGIN-CLEANUP-RESUME", title: "Resume after cleanup", description: null, workMode: "standard" },
      taskPrompt: "Resume after transient plugin stop error.", provider: "codex",
      workspace: { id: randomUUID(), cwd: path.join(runtimeRoot, f.runId), repoUrl: null, repoRef: null, branchName: null },
      normalizedSessionId: f.native.normalizedSessionId, runtimeContext: nativeRuntimeContextFixture(),
      completionContract: { id: randomUUID(), sha256: `sha256:${"c".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
        contract: { revision: "1", objective: "Resume after cleanup", criteria: [{ id: "objective", requirement: "Finish" }] } } });
    const identity = { companyId, issueId: f.issueId, runId: f.runId, agentId, sessionId: f.native.normalizedSessionId };
    await db.update(heartbeatRuns).set({ runnerProfileJson: { ...f.preparedProfile, nativeExecutionInput: execution,
      sessionCheckpoint: { identity, providerSessionId: "carried-provider-session" } } }).where(eq(heartbeatRuns.id, f.runId));
    await db.update(nativeRunFinalizations).set({ phase: "retryable_failure", attempt: 1, leaseOwner: null,
      leaseExpiresAt: null, nextAttemptAt: null, failureCode: "plugin_task_operation_unavailable",
      failureDetail: { recoveryMode: "bootstrap_retry", recoverable: true, providerSessionEstablished: false,
        checkpointExists: true, originalFailureCode: "plugin_task_operation_unavailable" } })
      .where(eq(nativeRunFinalizations.runId, f.runId));

    const retryableErr = Object.assign(
      new Error("native_plugin_recovery_termination_unconfirmed"),
      { code: "native_plugin_recovery_termination_unconfirmed", retryableCleanupPending: true },
    );
    const nonRetryableErr = Object.assign(
      new Error("native_plugin_recovery_termination_unconfirmed"),
      { code: "native_plugin_recovery_termination_unconfirmed", retryableCleanupPending: false },
    );

    const schedule = vi.fn();
    const record = vi.fn(async () => undefined);
    expect(await deferResumedRunForPluginTaskCleanup(db, {
      run: { id: f.runId, companyId }, error: retryableErr, schedule, record,
    })).toBe("not_applicable");

    const expectedBackoffMs = [30_000, 30_000, 45_000, 60_000, 60_000, 60_000];
    expect(PLUGIN_TASK_CLEANUP_RESUME_MAX_DEFERRALS).toBe(expectedBackoffMs.length);
    expect(PLUGIN_TASK_CLEANUP_RESUME_RETRY_MS).toBe(expectedBackoffMs[0]);

    let claimNow = new Date();
    for (let cycle = 1; cycle <= PLUGIN_TASK_CLEANUP_RESUME_MAX_DEFERRALS; cycle++) {
      const [claim] = await claimNativeSessionResumptions({ db, runnerInstanceId: "fixture-runner", runIds: [f.runId], now: claimNow });
      expect(claim).toBeDefined();
      expect(await deferResumedRunForPluginTaskCleanup(db, {
        run: { id: f.runId, companyId }, error: nonRetryableErr, leaseOwner: claim!.leaseOwner, schedule, record,
      })).toBe("not_applicable");

      const started = Date.now();
      expect(await deferResumedRunForPluginTaskCleanup(db, {
        run: { id: f.runId, companyId }, error: retryableErr, leaseOwner: claim!.leaseOwner, schedule, record,
      })).toBe("deferred");
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      expect(run).toMatchObject({ status: "running", errorCode: null, error: null,
        contextSnapshot: expect.objectContaining({ pluginTaskCleanupDeferrals: cycle }) });
      expect(coordinator).toMatchObject({ phase: "retryable_failure", leaseOwner: null, resultId: null,
        failureCode: NATIVE_PLUGIN_TASK_CLEANUP_WAIT,
        failureDetail: expect.objectContaining({ recoveryMode: "bootstrap_retry", providerSessionEstablished: false }) });
      const expectedDelayMs = expectedBackoffMs[cycle - 1]!;
      const observedDelayMs = coordinator!.nextAttemptAt!.getTime() - started;
      expect(observedDelayMs).toBeGreaterThanOrEqual(expectedDelayMs - 100);
      expect(observedDelayMs).toBeLessThan(expectedDelayMs + 5_000);
      claimNow = coordinator!.nextAttemptAt!;
    }

    const [exhaustedClaim] = await claimNativeSessionResumptions({ db, runnerInstanceId: "fixture-runner", runIds: [f.runId], now: claimNow });
    expect(exhaustedClaim).toBeDefined();
    expect(await deferResumedRunForPluginTaskCleanup(db, {
      run: { id: f.runId, companyId }, error: retryableErr, leaseOwner: exhaustedClaim!.leaseOwner, schedule, record,
    })).toBe("refused");
    expect(schedule).toHaveBeenCalledTimes(PLUGIN_TASK_CLEANUP_RESUME_MAX_DEFERRALS);
  }, 60_000);

  it("defers a resumed plugin-task run through heartbeatService on retryable cleanup refusal, preserves the running task, and resumes once cleanup succeeds", async () => {
    const f = await fixture.seedRun("HEARTBEAT-PLUGIN-CLEANUP-RESUME");
    const db = f.db;
    const settings = instanceSettingsService(db);
    const previousExperimental = await settings.getExperimental();
    const previousAgent = (await db.select({ defaultEnvironmentId: agents.defaultEnvironmentId }).from(agents).where(eq(agents.id, agentId)))[0];
    const pluginId = randomUUID();
    const environmentId = randomUUID();
    const workspaceId = randomUUID();
    const oldLeaseId = randomUUID();
    const workspaceCwd = path.join(runtimeRoot, workspaceId);
    let failRelease = true;
    let acquireLeaseCalls = 0;
    const workers = {
      isRunning: () => true,
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
      call: async (_id: string, method: string, params: any) => {
        if (method === "environmentTask") {
          if (params.operation.kind === "status") {
            return { kind: "status", taskId: params.taskId, phase: "cancelled", executionStopped: true, sessionStateAvailable: true };
          }
          if (params.operation.kind === "stop" || params.operation.kind === "complete") {
            return { kind: "accepted", taskId: params.taskId };
          }
          throw new Error("resumed-past-cleanup-refusal");
        }
        if (method === "environmentReleaseLease") {
          if (failRelease) {
            throw new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "HTTP 503 service unavailable" });
          }
          return { providerLeaseId: params.providerLeaseId, state: "stopped" };
        }
        if (method === "environmentAcquireLease") {
          acquireLeaseCalls++;
          return { providerLeaseId: "new-task-after-cleanup", metadata: {} };
        }
        throw new Error(`Unexpected method ${method}`);
      },
    } as unknown as PluginWorkerManager;
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    const heartbeat = heartbeatService(db, {
      environmentRuntime: runtime,
      pluginWorkerManager: workers,
      nativeSessionBackendFactory: () => { throw new Error("No local provider backend may be created"); },
    });
    try {
      await settings.updateExperimental({ enableNativeRunner: true });
      await mkdir(workspaceCwd, { recursive: true });
      await db.insert(plugins).values({
        id: pluginId,
        pluginKey: pluginId,
        packageName: `fixture-${pluginId.slice(0, 8)}`,
        version: "1.0.0",
        status: "ready",
        manifestJson: {
          capabilities: ["environment.drivers.register"],
          environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
        } as never,
      });
      await db.insert(environments).values({
        id: environmentId,
        name: `Plugin task cleanup ${environmentId}`,
        driver: "plugin",
        status: "active",
        config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} },
      });
      await db.update(agents).set({ defaultEnvironmentId: environmentId }).where(eq(agents.id, agentId));
      await db.insert(executionWorkspaces).values({
        id: workspaceId,
        companyId,
        sourceIssueId: f.issueId,
        mode: "isolated_workspace",
        strategyType: "project_primary",
        providerType: "adapter_managed",
        name: "Plugin task cleanup workspace",
        cwd: `/workspaces/${workspaceId}`,
        metadata: {
          runnerTaskWorkspaceOwner: {
            agentId,
            environmentId,
            pluginKey: pluginId,
            driverKey: "tasks",
          },
        },
      });
      await db.update(issues).set({ executionWorkspaceId: workspaceId }).where(eq(issues.id, f.issueId));
      await db.insert(environmentLeases).values({
        id: oldLeaseId,
        companyId,
        issueId: f.issueId,
        heartbeatRunId: f.runId,
        executionWorkspaceId: workspaceId,
        environmentId,
        provider: `plugin:${pluginId}:tasks`,
        providerLeaseId: "old-task-before-cleanup",
        status: "active",
        leasePolicy: "ephemeral",
        metadata: {
          driver: "plugin",
          pluginId,
          pluginKey: pluginId,
          driverKey: "tasks",
          agentId,
          runnerTaskLease: true,
          runnerTaskDispatched: true,
        },
      });
      const execution = buildNativeExecutionInput({
        companyId,
        agentId,
        runId: f.runId,
        issue: { id: f.issueId, identifier: "NRR-HEARTBEAT-PLUGIN-CLEANUP", title: "Resume after cleanup", description: null, workMode: "standard" },
        taskPrompt: "Resume after transient plugin release error.",
        provider: "codex",
        workspace: { id: workspaceId, cwd: workspaceCwd, repoUrl: null, repoRef: null, branchName: null },
        normalizedSessionId: f.native.normalizedSessionId,
        runtimeContext: nativeRuntimeContextFixture(),
        completionContract: {
          id: randomUUID(),
          sha256: `sha256:${"d".repeat(64)}`,
          schemaVersion: "paperclip.run-result.v1",
          contract: { revision: "1", objective: "Resume after cleanup", criteria: [{ id: "objective", requirement: "Finish" }] },
        },
      });
      const identity = { companyId, issueId: f.issueId, runId: f.runId, agentId, sessionId: f.native.normalizedSessionId };
      await db.update(heartbeatRuns).set({
        runnerProfileJson: { ...f.preparedProfile, nativeExecutionInput: execution, sessionCheckpoint: { identity, providerSessionId: "carried-provider-session" } },
        contextSnapshot: { issueId: f.issueId, executionWorkspaceId: workspaceId },
      }).where(eq(heartbeatRuns.id, f.runId));
      await db.update(nativeRunFinalizations).set({
        phase: "retryable_failure",
        recoveryState: "bootstrap_incomplete",
        attempt: 1,
        leaseOwner: null,
        leaseExpiresAt: null,
        nextAttemptAt: new Date(Date.now() - 1_000),
        failureCode: "plugin_task_operation_unavailable",
        failureDetail: {
          recoveryMode: "bootstrap_retry",
          recoverable: true,
          providerSessionEstablished: false,
          checkpointExists: true,
          originalFailureCode: "plugin_task_operation_unavailable",
        },
      }).where(eq(nativeRunFinalizations.runId, f.runId));

      const started = Date.now();
      const firstPass = await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId], {
        skipDelegatedWork: true,
        trigger: "same_run_retry",
      });
      expect(firstPass.claims).toEqual([expect.objectContaining({ kind: "resume_dead_runner", runId: f.runId })]);
      await heartbeat.drainActiveRunExecutions();

      const [deferredRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      const [deferredCoordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      const [deferredTask] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      const [pendingLease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, oldLeaseId));
      expect(deferredRun).toMatchObject({
        status: "running",
        errorCode: null,
        error: null,
        contextSnapshot: expect.objectContaining({ pluginTaskCleanupDeferrals: 1 }),
      });
      expect(deferredCoordinator).toMatchObject({
        phase: "retryable_failure",
        leaseOwner: null,
        resultId: null,
        failureCode: NATIVE_PLUGIN_TASK_CLEANUP_WAIT,
        failureDetail: expect.objectContaining({ recoveryMode: "bootstrap_retry", providerSessionEstablished: false }),
      });
      expect(deferredCoordinator!.nextAttemptAt!.getTime() - started).toBeGreaterThanOrEqual(PLUGIN_TASK_CLEANUP_RESUME_RETRY_MS - 100);
      expect(deferredTask).toMatchObject({ status: "in_progress", executionRunId: f.runId });
      expect(pendingLease).toMatchObject({ status: "pending_cleanup", cleanupStatus: "failed" });
      expect(acquireLeaseCalls).toBe(0);
      expect(await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, f.runId)))
        .toEqual(expect.arrayContaining([expect.objectContaining({
          eventType: "lifecycle",
          payload: expect.objectContaining({ retryReasonCode: NATIVE_PLUGIN_TASK_CLEANUP_WAIT }),
        })]));

      // Not due yet: recovery leaves the waiting run alone.
      expect((await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId], {
        skipDelegatedWork: true,
        trigger: "same_run_retry",
      })).claims).toEqual([]);

      // Cleanup succeeds on the next due attempt: the old lease settles and the run acquires a replacement task.
      failRelease = false;
      await db.update(nativeRunFinalizations).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      const secondPass = await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId], {
        skipDelegatedWork: true,
        trigger: "same_run_retry",
      });
      expect(secondPass.claims).toEqual([expect.objectContaining({ kind: "resume_dead_runner", runId: f.runId })]);
      await heartbeat.drainActiveRunExecutions();

      const [settledLease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, oldLeaseId));
      expect(settledLease).toMatchObject({ status: "released", cleanupStatus: "success" });
      expect(acquireLeaseCalls).toBe(1);
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.nativeIssueId, f.issueId))).toHaveLength(1);
    } finally {
      await heartbeat.drainActiveRunExecutions();
      await db.update(agents).set({ defaultEnvironmentId: previousAgent?.defaultEnvironmentId ?? null }).where(eq(agents.id, agentId));
      await settings.updateExperimental(previousExperimental);
    }
  }, 90_000);
});
