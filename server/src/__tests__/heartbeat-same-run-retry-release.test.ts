import { randomUUID } from "node:crypto";
import { and, eq, ne, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { authUsers, companyMemberships, heartbeatRuns, issueRecoveryActions, issues, nativeRunFinalizations, nativeRunResults } from "@paperclipai/db";
import { heartbeatService } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { buildNativeExecutionInput } from "../services/native-runtime/native-execution-input.js";
import { NativeWorkspaceFinalizationBusyError } from "../services/native-runtime/native-workspace-finalization-ownership.js";
import { preserveNativeFailedWorkspace } from "../services/native-runtime/native-failed-workspace-recovery.js";
import { sameRunResumeClaimEntry } from "../services/native-runtime/scheduled-resume-continuation.js";
import { deliverReconciledExecutions, settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import { describeEmbeddedPostgres, nativeRestartFixture } from "./helpers/native-restart.js";

const preparationFault = vi.hoisted(() => ({
  current: null as null | { runId: string; phase: string; act: () => Promise<void> },
  always: null as null | (() => Promise<void>),
}));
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

  it.each(["workspace_selection", "run_output"])("does not hold the run for the rest of its lease (%s)", async (phase) => {
    const label = `SAME-RUN-RETRY-${phase.replace("_", "-").toUpperCase()}`;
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

    const receipt = await requestTaskRetry({ db: f.db, companyId, issueId: f.issueId, actorId: userId, actorSource: "session",
      idempotencyKey: randomUUID(), observedRunId: successors[0]!.id });
    expect(receipt).toMatchObject({ accepted: true });
    await heartbeat.resumeTaskRetry(companyId, receipt.requestId!);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(backendFactory).toHaveBeenCalledTimes(1);
  }, 90_000);

  it.each(["provider attempt started", "another owner", "expired lease", "result accepted"] as const)(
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
        attempt: variant === "provider attempt started" ? 2 : 1,
        leaseExpiresAt: new Date(Date.now() + (variant === "expired lease" ? -1_000 : 60_000)),
        ...(variant === "result accepted" ? { resultId } : {}) }).where(eq(nativeRunFinalizations.runId, f.runId));
      const profile = { ...f.preparedProfile, nativeWorkspaceSync: { schema: "paperclip.native-workspace-sync/v3", state: "prepared",
        descriptorSha256: "d".repeat(64), baselineSha256: "b".repeat(64), finalHostSha256: null, workspaceId: randomUUID(),
        leaseId: randomUUID(), providerLeaseId: randomUUID(), remoteCwd: "/work", resourceDisposition: "destroy" } };
      const [run] = await f.db.update(heartbeatRuns).set({ runnerProfileJson: profile }).where(eq(heartbeatRuns.id, f.runId)).returning();
      await expect(preserveNativeFailedWorkspace(f.db, run!, { allowPreterminal: true,
        resumeLeaseOwner: variant === "another owner" ? `default:resume:${randomUUID()}` : leaseOwner }))
        .rejects.toBeInstanceOf(NativeWorkspaceFinalizationBusyError);
      const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      expect(owner).toMatchObject({ phase: "observed", leaseOwner });
    }, 60_000);
});
