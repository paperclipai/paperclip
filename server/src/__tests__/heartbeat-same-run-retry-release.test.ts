import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { and, eq, ne, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import type { AdapterSandboxExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { activityLog, authUsers, companyMemberships, heartbeatRuns, issueRecoveryActions, issues, nativeRunFinalizations, nativeRunResults } from "@paperclipai/db";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import * as queues from "../services/heartbeat/queue.js";
import * as wakeQueues from "../modules/wake-queue/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import * as nativeRuntime from "../services/native-runtime/index.js";
import { cancellationIntentId, readUndispatchedStopAcknowledgement } from "../services/native-runtime/native-cancellation-request.js";
import { buildNativeExecutionInput } from "../services/native-runtime/native-execution-input.js";
import { NativeWorkspaceFinalizationBusyError } from "../services/native-runtime/native-workspace-finalization-ownership.js";
import { preserveNativeFailedWorkspace } from "../services/native-runtime/native-failed-workspace-recovery.js";
import { sameRunResumeClaimEntry } from "../services/native-runtime/scheduled-resume-continuation.js";
import { deliverReconciledExecutions, settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import { automaticFollowUpPacing } from "../services/recovery/automatic-follow-up-pacing.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { reconcileRetainedWorkspaces } from "../services/workspace-recovery.js";
import { hasRequiredWorkspaceRecovery } from "../services/workspace-restore-recovery-state.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import { advanceStoredTime } from "./helpers/advance-stored-time.js";
import { leasedTaskWorkspace } from "./helpers/leased-task-workspace.js";
import { describeEmbeddedPostgres, nativeRestartFixture } from "./helpers/native-restart.js";

const preparationFault = vi.hoisted(() => ({
  current: null as null | { runId: string; phase: string; act: () => Promise<void> },
  always: null as null | (() => Promise<void>),
}));
const targets = vi.hoisted(() => new Map<string, AdapterSandboxExecutionTarget>());
vi.mock("../services/environment-execution-target.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/environment-execution-target.js")>();
  return { ...actual, resolveEnvironmentExecutionTarget: async (input: Parameters<typeof actual.resolveEnvironmentExecutionTarget>[0]) =>
    (input.leaseId ? targets.get(input.leaseId) : undefined) ?? actual.resolveEnvironmentExecutionTarget(input) };
});
vi.mock("../services/heartbeat/preparation-timing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat/preparation-timing.js")>();
  return {
    createHeartbeatPreparationTiming: (runId: string) => {
      const timing = actual.createHeartbeatPreparationTiming(runId);
      return (async (phase, work) => {
        const fault = preparationFault.current;
        if (fault?.runId === runId && fault.phase === phase) {
          preparationFault.current = null;
          await fault.act();
        }
        if (phase === "workspace_selection") await preparationFault.always?.();
        return timing(phase, work);
      }) as typeof timing;
    },
  };
});

describeEmbeddedPostgres("same-run retry that fails before its provider starts", () => {
  const fixture = nativeRestartFixture();

  async function interruptedRetry(label: string) {
    const f = await fixture.seedRun(label);
    const { companyId, agentId } = fixture.current;
    await instanceSettingsService(f.db).updateExperimental({ enableNativeRunner: true });
    const userId = randomUUID();
    await f.db.insert(authUsers).values({ id: userId, name: "Operator", email: `${userId}@example.invalid`,
      createdAt: new Date(), updatedAt: new Date() });
    await f.db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, membershipRole: "owner" });
    const execution = buildNativeExecutionInput({ companyId, agentId, runId: f.runId,
      issue: { id: f.issueId, identifier: label, title: "Continue after an interrupted start", description: null, workMode: "standard" },
      taskPrompt: "Continue the original task.", provider: "codex",
      workspace: { id: f.runId, cwd: "/workspace", repoUrl: null, repoRef: null, branchName: null },
      normalizedSessionId: f.native.normalizedSessionId, runtimeContext: nativeRuntimeContextFixture(),
      completionContract: { id: randomUUID(), sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
        contract: { revision: "1", objective: "Resume", criteria: [{ id: "objective", requirement: "Resume the session" }] } } });
    const identity = { companyId, issueId: f.issueId, runId: f.runId, agentId, sessionId: f.native.normalizedSessionId };
    await f.db.update(heartbeatRuns).set({ status: "running", responsibleUserId: userId, completionContractId: null,
      completionContractSha256: null, runnerProfileJson: { ...f.preparedProfile, nativeExecutionInput: execution,
        sessionCheckpoint: { identity, providerSessionId: "original-provider" } } }).where(eq(heartbeatRuns.id, f.runId));
    await f.db.update(nativeRunFinalizations).set({ phase: "retryable_failure", attempt: 1, nextAttemptAt: new Date(0),
      leaseOwner: null, leaseExpiresAt: null, recoveryState: "resuming_session", failureCode: "native_session_interrupted",
      failureDetail: { recoveryMode: "exact_checkpoint_resume", originalFailureCode: "native_session_interrupted" } })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    return { ...f, userId };
  }

  it.each(["workspace_selection", "run_output"])("does not hold the run for the rest of its lease (%s)", async (phase) => {
    const f = await interruptedRetry(`SAME-RUN-RETRY-${phase.replace("_", "-").toUpperCase()}`);
    const { companyId } = fixture.current;
    const { userId } = f;
    let faulted = false;
    preparationFault.current = { runId: f.runId, phase, act: async () => {
      faulted = true;
      await f.db.update(heartbeatRuns).set({ runnerProfileJson: sql`coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb)
        || jsonb_build_object('nativeWorkspaceSync', jsonb_build_object('schema', 'paperclip.native-workspace-sync/v3',
          'state', 'prepared', 'descriptorSha256', ${"d".repeat(64)}::text, 'baselineSha256', ${"b".repeat(64)}::text,
          'finalHostSha256', null, 'workspaceId', ${randomUUID()}::text, 'leaseId', ${randomUUID()}::text,
          'providerLeaseId', ${randomUUID()}::text, 'remoteCwd', '/work', 'resourceDisposition', 'destroy'))` })
        .where(eq(heartbeatRuns.id, f.runId));
      throw new Error("The sandbox did not answer");
    } };
    const backendFactory = vi.fn(() => { throw new Error("Provider session requested"); });
    const heartbeat = heartbeatService(f.db, { nativeSessionBackendFactory: backendFactory });
    try {
      await heartbeat.reapOrphanedRuns({ staleThresholdMs: 0 });
      await heartbeat.drainActiveRunExecutions();
    } finally {
      preparationFault.current = null;
      await heartbeat.drainActiveRunExecutions();
    }
    expect(faulted).toBe(true);
    expect(backendFactory).not.toHaveBeenCalled();
    const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    expect({ status: run.status, phase: owner.phase, leaseOwner: owner.leaseOwner, leaseExpiresAt: owner.leaseExpiresAt })
      .toEqual({ status: "failed", phase: "terminal_failure", leaseOwner: null, leaseExpiresAt: null });
    expect(run.error).toContain("The sandbox did not answer");

    const followUpStarts = vi.fn(async () => { throw new Error("The sandbox still did not answer"); });
    preparationFault.always = followUpStarts;
    try {
      for (let pass = 0; pass < 4; pass += 1) {
        await settleUnrecoverableExecutions(f.db);
        await deliverReconciledExecutions(f.db, heartbeat.wakeup);
        await heartbeat.reconcileStrandedAssignedIssues();
        await heartbeat.checkAssignedWorkInvariant({ companyId, issueId: f.issueId });
        await heartbeat.resumeQueuedRuns();
        await heartbeat.drainActiveRunExecutions();
      }
    } finally {
      preparationFault.always = null;
    }
    expect(followUpStarts).toHaveBeenCalledTimes(1);
    const successors = await f.db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), ne(heartbeatRuns.id, f.runId),
      sql`${heartbeatRuns.contextSnapshot}->>'previousRunId' = ${f.runId}`));
    expect(successors).toHaveLength(1);
    const [task] = await f.db.select({ status: issues.status }).from(issues).where(eq(issues.id, f.issueId));
    expect(task!.status).toBe("blocked");
    const notices = await f.db.select({ nextAction: issueRecoveryActions.nextAction }).from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(notices.some(notice => notice.nextAction?.includes("Press Retry"))).toBe(true);

    const pacing = automaticFollowUpPacing(f.db);
    while (!pacing.heldUntil(new Date())) pacing.record(new Date());
    const receipt = await requestTaskRetry({ db: f.db, companyId, issueId: f.issueId, actorId: userId, actorSource: "session",
      idempotencyKey: randomUUID(), observedRunId: successors[0]!.id });
    expect(receipt).toMatchObject({ accepted: true });
    await heartbeat.resumeTaskRetry(companyId, receipt.requestId!);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(backendFactory).toHaveBeenCalledTimes(1);
    pacing.clear();
  }, 90_000);

  async function leasedWorkspace(f: Awaited<ReturnType<typeof fixture.seedRun>>) {
    const workspace = await leasedTaskWorkspace(f.db, targets, { ...fixture.current, issueId: f.issueId, runId: f.runId });
    await f.db.update(heartbeatRuns).set({ runnerProfileJson: sql`jsonb_set(${heartbeatRuns.runnerProfileJson},
      '{nativeExecutionInput,workspace,cwd}', to_jsonb(${workspace.host}::text))` }).where(eq(heartbeatRuns.id, f.runId));
    return workspace;
  }

  async function readOutcome(f: Awaited<ReturnType<typeof fixture.seedRun>>) {
    const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    const [task] = await f.db.select({ status: issues.status, executionRunId: issues.executionRunId }).from(issues).where(eq(issues.id, f.issueId));
    const followUps = await f.db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, fixture.current.companyId),
      ne(heartbeatRuns.id, f.runId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${f.issueId}`));
    return { run: run!, owner: owner!, task: task!, followUps };
  }

  async function recover(f: Awaited<ReturnType<typeof fixture.seedRun>>, heartbeat: ReturnType<typeof heartbeatService>,
    environmentRuntime: ReturnType<typeof environmentRuntimeService>, passes: number) {
    const { companyId } = fixture.current;
    for (let pass = 0; pass < passes; pass += 1) {
      await settleUnrecoverableExecutions(f.db);
      await Promise.all(await reconcileRetainedWorkspaces(f.db, environmentRuntime, heartbeat.resumeRemoteStopComments, true) ?? []);
      await deliverReconciledExecutions(f.db, heartbeat.wakeup);
      await heartbeat.reconcileStrandedAssignedIssues();
      await heartbeat.checkAssignedWorkInvariant({ companyId, issueId: f.issueId });
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
    }
  }

  it.each(["workspace_selection", "run_output"])("records the leased workspace, releases the claim and continues with the saved files (%s)", async (phase) => {
    const f = await interruptedRetry(`SAME-RUN-RETRY-SAVED-FILES-${phase.replace("_", "-").toUpperCase()}`);
    const workspace = await leasedWorkspace(f);
    if (phase === "workspace_selection") await workspace.prepare();
    const followUpFiles: Array<{ runId: string; cwd: string | null; saved: boolean }> = [];
    const heartbeat = heartbeatService(f.db, { nativeSessionBackendFactory: execution => {
      if (execution.binding.issueId === f.issueId) followUpFiles.push({ runId: execution.binding.runId, cwd: execution.workspace.cwd,
        saved: existsSync(path.join(execution.workspace.cwd ?? "", "saved.txt")) });
      throw new Error("Provider session requested");
    } });
    try {
      preparationFault.current = { runId: f.runId, phase, act: async () => {
        if (phase === "run_output") await workspace.prepare();
        throw new Error("The sandbox did not answer");
      } };
      await heartbeat.reapOrphanedRuns({ staleThresholdMs: 0 });
      await heartbeat.drainActiveRunExecutions();
      const ended = await readOutcome(f);
      expect({ status: ended.run.status, phase: ended.owner.phase, leaseOwner: ended.owner.leaseOwner, leaseExpiresAt: ended.owner.leaseExpiresAt })
        .toEqual({ status: "failed", phase: "terminal_failure", leaseOwner: null, leaseExpiresAt: null });
      expect(hasRequiredWorkspaceRecovery(ended.run.resultJson)).toBe(true);
      expect(await f.db.select({ id: activityLog.id }).from(activityLog).where(and(eq(activityLog.runId, f.runId),
        eq(activityLog.action, "issue.workspace_recovery_required")))).toHaveLength(1);

      let recovered = await readOutcome(f);
      for (let pass = 0; pass < 10 && !recovered.followUps.length; pass += 1) {
        await recover(f, heartbeat, workspace.environmentRuntime, 1);
        await advanceStoredTime(f.db, 60_000);
        recovered = await readOutcome(f);
      }
      const direct = recovered.followUps.filter(run => run.contextSnapshot?.previousRunId === f.runId);
      expect(direct).toHaveLength(1);
      expect(followUpFiles.find(seen => seen.runId === direct[0]!.id)).toMatchObject({ cwd: workspace.host, saved: true });
    } finally {
      preparationFault.current = null;
      await heartbeat.drainActiveRunExecutions();
      await workspace.cleanup();
    }
  }, 90_000);

  it.each(["workspace_selection", "run_output"])("keeps the claim while recording its workspace fails, and continues with the files afterwards (%s)", async (phase) => {
    const f = await interruptedRetry(`SAME-RUN-RETRY-SAVE-FAILURE-${phase.replace("_", "-").toUpperCase()}`);
    const workspace = await leasedWorkspace(f);
    if (phase === "workspace_selection") await workspace.prepare();
    const followUps: Array<{ cwd: string | null; saved: boolean }> = [];
    const heartbeat = heartbeatService(f.db, { nativeSessionBackendFactory: execution => {
      if (execution.binding.issueId === f.issueId) followUps.push({ cwd: execution.workspace.cwd,
        saved: existsSync(path.join(execution.workspace.cwd ?? "", "saved.txt")) });
      throw new Error("Provider session requested");
    } });
    await f.db.execute(sql.raw(`create function reject_workspace_record() returns trigger language plpgsql as $$
      begin if new.action = 'issue.workspace_recovery_required' then raise exception 'workspace record rejected'; end if; return new; end $$`));
    await f.db.execute(sql.raw("create trigger reject_workspace_record before insert on activity_log for each row execute function reject_workspace_record()"));
    const allowRecord = () => f.db.execute(sql.raw("drop function if exists reject_workspace_record() cascade"));
    try {
      preparationFault.current = { runId: f.runId, phase, act: async () => {
        if (phase === "run_output") await workspace.prepare();
        throw new Error("The sandbox did not answer");
      } };
      await heartbeat.reapOrphanedRuns({ staleThresholdMs: 0 });
      await heartbeat.drainActiveRunExecutions();
      await recover(f, heartbeat, workspace.environmentRuntime, 3);
      const held = await readOutcome(f);
      expect({ status: held.run.status, phase: held.owner.phase, followUps: held.followUps.length })
        .toEqual({ status: "running", phase: "observed", followUps: 0 });
      expect(held.owner.leaseOwner).not.toBeNull();
      await allowRecord();
      for (let minute = 0; minute < 30 && !followUps.length; minute += 1) {
        await advanceStoredTime(f.db, 60_000);
        await heartbeat.reapOrphanedRuns({ staleThresholdMs: 0 });
        await heartbeat.drainActiveRunExecutions();
        await recover(f, heartbeat, workspace.environmentRuntime, 1);
      }
      const recovered = await readOutcome(f);
      expect(recovered.followUps.filter(run => run.contextSnapshot?.previousRunId === f.runId)).toHaveLength(1);
      expect(followUps[0]).toEqual({ cwd: workspace.host, saved: true });
    } finally {
      preparationFault.current = null;
      await allowRecord();
      await heartbeat.drainActiveRunExecutions();
      await workspace.cleanup();
    }
  }, 150_000);

  function observeRetryCleanup(f: Awaited<ReturnType<typeof fixture.seedRun>>, failRelease: boolean) {
    const opened: string[] = [];
    const advancesAfterCleanup: boolean[] = [];
    const makeQueue = queues.createHeartbeatQueue;
    const dispatch = vi.spyOn(queues, "createHeartbeatQueue").mockImplementationOnce((...args) => {
      const queue = makeQueue(...args);
      const advance = queue.startNextQueuedRunForAgent;
      queue.startNextQueuedRunForAgent = async (...params) => {
        if (params[0] === fixture.current.agentId) {
          const [run] = await f.db.select({ result: heartbeatRuns.resultJson }).from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
          advancesAfterCleanup.push(typeof run?.result?.startupPreparationSettledAt === "string");
        }
        return advance(...params);
      };
      return queue;
    });
    const makeWakeQueue = wakeQueues.createWakeQueue;
    let releaseFailed = false;
    const release = vi.spyOn(wakeQueues, "createWakeQueue").mockImplementationOnce((...args) => {
      const queue = makeWakeQueue(...args);
      const releaseIssue = queue.releaseIssueExecution;
      queue.releaseIssueExecution = async input => {
        if (failRelease && input.runId === f.runId && !releaseFailed) {
          releaseFailed = true;
          throw new Error("Task release unavailable");
        }
        return releaseIssue(input);
      };
      return queue;
    });
    try {
      const heartbeat = heartbeatService(f.db, { nativeSessionBackendFactory: execution => {
        opened.push(execution.binding.issueId);
        throw new Error("Provider session requested");
      } });
      return { heartbeat, opened, advancesAfterCleanup, failedRelease: () => releaseFailed };
    } finally {
      dispatch.mockRestore();
      release.mockRestore();
    }
  }

  it.each([
    ["workspace_selection", "bootstrap_incomplete"], ["run_output", "resume_dead_runner"],
    ["run_output", "release failure"],
    ["workspace_selection", "emergency stop"], ["run_output", "emergency stop"],
    ["workspace_selection", "no fault"], ["run_output", "no fault"],
    ["workspace_selection", "before acknowledgement"], ["workspace_selection", "after acknowledgement"],
    ["run_output", "before acknowledgement"], ["run_output", "after acknowledgement"],
  ])("stays stopped when cancellation races retry preparation (%s, %s)", async (phase, timing) => {
    const emergency = timing === "emergency stop";
    const requestId = randomUUID();
    const f = await interruptedRetry(`SAME-RUN-RETRY-STOP-${requestId}`);
    const restart = timing === "bootstrap_incomplete" || timing === "resume_dead_runner";
    if (timing === "bootstrap_incomplete") {
      await f.db.update(heartbeatRuns).set({ runnerProfileJson: f.preparedProfile }).where(eq(heartbeatRuns.id, f.runId));
      await f.db.update(nativeRunFinalizations).set({ phase: "observed", attempt: 0, nextAttemptAt: null,
        recoveryState: null, failureCode: null, failureDetail: null }).where(eq(nativeRunFinalizations.runId, f.runId));
    }
    const workspace = timing === "bootstrap_incomplete" ? null : await leasedWorkspace(f);
    if (phase === "workspace_selection") await workspace?.prepare();
    const { heartbeat, opened, advancesAfterCleanup, failedRelease } = observeRetryCleanup(f, timing === "release failure");
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const cancel = nativeRuntime.cancelNativeSession;
    const delivery = vi.spyOn(nativeRuntime, "cancelNativeSession").mockImplementationOnce(async (...args) => {
      const result = timing === "after acknowledgement" ? await cancel(...args) : null;
      entered.resolve();
      if (timing !== "no fault") await proceed.promise;
      return result ?? cancel(...args);
    });
    let stop: Promise<unknown> | undefined;
    try {
      preparationFault.current = { runId: f.runId, phase, act: async () => {
        if (phase === "run_output") await workspace?.prepare();
        stop = emergency ? heartbeat.cancelRun(f.runId, "Company emergency stop", { errorCode: "company_emergency_stop" })
          : heartbeat.cancelRun(f.runId, "Cancelled by a user", { cancellationRequestId: requestId,
            cancellationRequestedByUserId: f.userId, resultJson: { cancelledByActorType: "user", cancelledByUserId: f.userId } });
        if (timing === "no fault") {
          // Keep preparation paused until Stop commits, not just until delivery starts.
          await stop;
          return;
        }
        await Promise.race([entered.promise, stop]);
        throw new Error("The sandbox failed during retry preparation");
      } };
      if (restart) {
        const recovery = await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId], {
          skipDelegatedWork: true, trigger: "same_run_retry",
        });
        expect(recovery.claims).toMatchObject([{ kind: timing, runId: f.runId }]);
      } else {
        await heartbeat.reapOrphanedRuns({ staleThresholdMs: 0 });
      }
      await heartbeat.drainActiveRunExecutions();
      if (!emergency) expect(delivery).toHaveBeenCalledWith(f.runId, "Cancelled by a user", expect.objectContaining({ cancellationRequestId: requestId }));
      if (timing !== "no fault") {
        const pending = await readOutcome(f);
        expect(pending.run.status).toBe("cancelled");
        expect(advancesAfterCleanup).toEqual([true]);
        expect(await readUndispatchedStopAcknowledgement(f.db, pending.run)).toBe(timing === "after acknowledgement");
      }
      proceed.resolve();
      await expect(stop).resolves.toMatchObject({ id: f.runId, status: "cancelled" });
      if (timing === "release failure") {
        expect(failedRelease()).toBe(true);
        const sweep = await heartbeat.sweepStaleIssueLocks({ companyId: fixture.current.companyId, issueId: f.issueId });
        expect(sweep.issueIds).toEqual([f.issueId]);
      }
      await recover(f, heartbeat, workspace?.environmentRuntime ?? environmentRuntimeService(f.db), 4);
      const stopped = await readOutcome(f);
      expect(stopped.run).toMatchObject({ status: "cancelled", resultJson: {
        ...(emergency ? {
          startupCancellation: { errorCode: "company_emergency_stop" },
          cancellation: { source: "control_plane", initiator: { type: "system" } },
        } : {
          startupCancellation: { cancellationRequestId: requestId },
          cancellation: { source: "operator", initiator: { type: "user", id: f.userId } },
          nativeCancellation: { intentId: cancellationIntentId(requestId) },
        }),
        startupPreparationSettledAt: expect.any(String),
      } });
      expect(await readUndispatchedStopAcknowledgement(f.db, stopped.run)).toBe(true);
      expect(hasRequiredWorkspaceRecovery(stopped.run.resultJson)).toBe(Boolean(workspace));
      const records = await f.db.select({ action: activityLog.action }).from(activityLog).where(and(
        eq(activityLog.companyId, fixture.current.companyId), eq(activityLog.runId, f.runId)));
      for (const action of ["native.cancellation_intent_recorded", "native.cancellation_dispatch_acknowledged"]) {
        expect(records.filter(record => record.action === action), action).toHaveLength(1);
      }
      expect(records.filter(record => record.action === "issue.workspace_recovery_required")).toHaveLength(workspace ? 1 : 0);
      expect(stopped.owner).toMatchObject({ leaseOwner: null, leaseExpiresAt: null });
      expect(stopped.task.executionRunId).toBeNull();
      expect(stopped.followUps).toHaveLength(0);
      expect(opened).not.toContain(f.issueId);
    } finally {
      proceed.resolve();
      delivery.mockRestore();
      preparationFault.current = null;
      await Promise.allSettled([stop]);
      await heartbeat.drainActiveRunExecutions();
      await workspace?.cleanup();
    }
  }, 90_000);

  it.each([
    ["another disposition", [{ disposition: "resume_dead_runner", providerAttempt: 1 }]],
    ["no entries", []],
    ["a damaged value", { disposition: "same_run_resume" }],
  ])("releases its own unstarted claim whatever the recorded history holds (%s)", async (label, history) => {
    const f = await interruptedRetry(`SAME-RUN-HISTORY-${label.replace(/\W+/g, "-").toUpperCase()}`);
    const workspace = await leasedWorkspace(f);
    try {
      const leaseOwner = `default:resume:${randomUUID()}`;
      await workspace.prepare();
      await f.db.update(nativeRunFinalizations).set({ phase: "observed", leaseOwner, attempt: 1,
        recoveryHistory: history as Array<Record<string, unknown>>, leaseExpiresAt: new Date(Date.now() + 60_000) })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      const { run } = await readOutcome(f);
      await preserveNativeFailedWorkspace(f.db, run, { allowPreterminal: true, resumeClaim: { leaseOwner, attempt: 1 } });
      const after = await readOutcome(f);
      expect({ phase: after.owner.phase, leaseOwner: after.owner.leaseOwner }).toEqual({ phase: "terminal_failure", leaseOwner: null });
      expect(hasRequiredWorkspaceRecovery(after.run.resultJson)).toBe(true);
    } finally { await workspace.cleanup(); }
  }, 60_000);

  it.each(["server stopped after the attempt was counted", "another owner", "expired lease", "result accepted"] as const)(
    "keeps a claim that is not an unstarted retry of this owner (%s)", async (variant) => {
      const f = await fixture.seedRun(`SAME-RUN-KEEP-${variant.replace(/\W+/g, "-").toUpperCase()}`);
      const leaseOwner = `default:resume:${randomUUID()}`;
      const claim = sameRunResumeClaimEntry({ at: new Date(), controllerBootId: randomUUID(), providerAttempt: 1, failureDetail: null });
      const resultId = randomUUID();
      if (variant === "result accepted") {
        const [source] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
        await f.db.insert(nativeRunResults).values({ id: resultId, companyId: fixture.current.companyId, issueId: f.issueId,
          runId: f.runId, completionContractId: source!.completionContractId!, schemaStatus: "accepted",
          serverFingerprint: "a".repeat(64), canonicalSha256: "b".repeat(64), resultJson: {} });
      }
      await f.db.update(nativeRunFinalizations).set({ phase: "observed", leaseOwner, recoveryHistory: [claim],
        attempt: variant === "server stopped after the attempt was counted" ? 2 : 1,
        leaseExpiresAt: new Date(Date.now() + (variant === "expired lease" ? -1_000 : 60_000)),
        ...(variant === "result accepted" ? { resultId } : {}) }).where(eq(nativeRunFinalizations.runId, f.runId));
      const workspace = await leasedWorkspace(f);
      try {
        await workspace.prepare();
        const { run } = await readOutcome(f);
        await expect(preserveNativeFailedWorkspace(f.db, run, { allowPreterminal: true,
          resumeClaim: { leaseOwner: variant === "another owner" ? `default:resume:${randomUUID()}` : leaseOwner, attempt: 1 } }))
          .rejects.toBeInstanceOf(NativeWorkspaceFinalizationBusyError);
        const kept = await readOutcome(f);
        expect(kept.owner).toMatchObject({ phase: "observed", leaseOwner });
        expect(hasRequiredWorkspaceRecovery(kept.run.resultJson)).toBe(false);
      } finally { await workspace.cleanup(); }
    }, 60_000);
});
