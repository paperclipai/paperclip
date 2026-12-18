import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { and, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import type { AdapterSandboxExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { agents, authUsers, companyMemberships, heartbeatRuns, issueComments, issueRecoveryActions, issues, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { executionControlSchedule, registerExecutionControlWork } from "../services/execution-control-work.js";
import { deliverReconciledExecutions, settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import { resetBacklogContinuationPacingForTests } from "../services/fresh-continuation-fallback.js";
import { heartbeatService } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { buildNativeExecutionInput } from "../services/native-runtime/native-execution-input.js";
import { releaseAbandonedNativeOwners } from "../services/native-runtime/native-failed-run-owner-release.js";
import { FILES_NOT_SAVED_NEXT_ACTION, SAVING_FILES_NEXT_ACTION } from "../services/native-runtime/unsaved-workspace-files.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import { automaticFollowUpPacing } from "../services/recovery/automatic-follow-up-pacing.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { registerWorkspaceRecoveryWork } from "../services/workspace-recovery-work.js";
import { reconcileRetainedWorkspaces } from "../services/workspace-recovery.js";
import { advanceStoredTime } from "./helpers/advance-stored-time.js";
import { leasedTaskWorkspace } from "./helpers/leased-task-workspace.js";
import { describeEmbeddedPostgres, nativeRestartFixture, waitForCondition } from "./helpers/native-restart.js";

const fault = vi.hoisted(() => ({ failing: new Map<string, string>() }));
const targets = vi.hoisted(() => new Map<string, AdapterSandboxExecutionTarget>());
vi.mock("../services/environment-execution-target.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/environment-execution-target.js")>();
  return { ...actual, resolveEnvironmentExecutionTarget: async (input: Parameters<typeof actual.resolveEnvironmentExecutionTarget>[0]) =>
    (input.leaseId ? targets.get(input.leaseId) : undefined) ?? actual.resolveEnvironmentExecutionTarget(input) };
});
vi.mock("../services/heartbeat/preparation-timing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat/preparation-timing.js")>();
  return { createHeartbeatPreparationTiming: (runId: string) => {
    const timing = actual.createHeartbeatPreparationTiming(runId);
    return (async (phase, work) => {
      if (fault.failing.get(runId) === phase) {
        fault.failing.delete(runId);
        throw new Error("The sandbox did not answer");
      }
      return timing(phase, work);
    }) as typeof timing;
  } };
});

type Heartbeat = ReturnType<typeof heartbeatService>;
type Workspace = Awaited<ReturnType<typeof leasedTaskWorkspace>>;

async function recoveryPass(db: Db, heartbeat: Heartbeat, runtime: Workspace["environmentRuntime"]) {
  await heartbeat.reapOrphanedRuns({ staleThresholdMs: 0 });
  await heartbeat.drainActiveRunExecutions();
  await releaseAbandonedNativeOwners(db);
  await heartbeat.sweepOrphanedActiveLeases({ backoffMs: 300_000 });
  await heartbeat.sweepPendingCleanupLeases({ backoffMs: 60_000 });
  await settleUnrecoverableExecutions(db);
  await Promise.all(await reconcileRetainedWorkspaces(db, runtime, heartbeat.resumeRemoteStopComments, true) ?? []);
  await deliverReconciledExecutions(db, heartbeat.wakeup);
  await heartbeat.reconcileStrandedAssignedIssues();
  await heartbeat.promoteDueScheduledRetries();
  await heartbeat.resumeQueuedRuns();
  await heartbeat.drainActiveRunExecutions();
}

describeEmbeddedPostgres("unsaved files of a failed run", () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    fault.failing.clear();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });
  const fixture = nativeRestartFixture();

  async function rejectRecords(db: Db, times: number) {
    await db.execute(sql.raw("create sequence if not exists rejected_workspace_records"));
    await db.execute(sql.raw("alter sequence rejected_workspace_records restart"));
    await db.execute(sql.raw(`create or replace function reject_workspace_record() returns trigger language plpgsql as $$
      begin if new.action = 'issue.workspace_recovery_required' and nextval('rejected_workspace_records') <= ${times}
        then raise exception 'workspace record rejected'; end if; return new; end $$`));
    await db.execute(sql.raw("create or replace trigger reject_workspace_record before insert on activity_log for each row execute function reject_workspace_record()"));
    const allow = async () => { await db.execute(sql.raw("drop function if exists reject_workspace_record() cascade")); };
    cleanups.push(allow);
    return allow;
  }

  async function operator(db: Db) {
    const id = randomUUID();
    await db.insert(authUsers).values({ id, name: "Operator", email: `${id}@example.invalid`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: fixture.current.companyId, principalType: "user", principalId: id, membershipRole: "owner" });
    return id;
  }

  async function interruptedRun(label: string, phase: string, existing?: { db: Db; agentId: string }) {
    const f = await fixture.seedRun(label, existing?.db, { agentId: existing?.agentId });
    const { companyId } = fixture.current, agentId = existing?.agentId ?? fixture.current.agentId;
    const userId = await operator(f.db);
    await instanceSettingsService(f.db).updateExperimental({ enableNativeRunner: true });
    const workspace = await leasedTaskWorkspace(f.db, targets, { companyId, agentId, issueId: f.issueId, runId: f.runId });
    cleanups.push(workspace.cleanup);
    const nativeExecutionInput = buildNativeExecutionInput({ companyId, agentId, runId: f.runId,
      issue: { id: f.issueId, identifier: label, title: "Continue after an interrupted start", description: null, workMode: "standard" },
      taskPrompt: "Continue the original task.", provider: "codex",
      workspace: { id: f.runId, cwd: workspace.host, repoUrl: null, repoRef: null, branchName: null },
      normalizedSessionId: f.native.normalizedSessionId, runtimeContext: nativeRuntimeContextFixture(),
      completionContract: { id: randomUUID(), sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
        contract: { revision: "1", objective: "Resume", criteria: [{ id: "objective", requirement: "Resume the session" }] } } });
    await f.db.update(heartbeatRuns).set({ responsibleUserId: userId, completionContractId: null, completionContractSha256: null,
      runnerProfileJson: { ...f.preparedProfile, nativeExecutionInput, sessionCheckpoint: { providerSessionId: "original-provider",
        identity: { companyId, issueId: f.issueId, runId: f.runId, agentId, sessionId: f.native.normalizedSessionId } } } })
      .where(eq(heartbeatRuns.id, f.runId));
    await f.db.update(nativeRunFinalizations).set({ phase: "retryable_failure", attempt: 1, nextAttemptAt: new Date(0),
      recoveryState: "resuming_session", failureCode: "native_session_interrupted",
      failureDetail: { recoveryMode: "exact_checkpoint_resume", originalFailureCode: "native_session_interrupted" } })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    await workspace.prepare();
    fault.failing.set(f.runId, phase);
    cleanups.push(() => f.db.update(issues).set({ status: "done", executionRunId: null }).where(eq(issues.id, f.issueId)));
    cleanups.push(() => f.db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() })
      .where(sql`${heartbeatRuns.status} in ('queued', 'running', 'scheduled_retry')`));
    return { ...f, companyId, agentId, userId, workspace };
  }

  async function retryThatFails(label: string, phase: string) {
    const f = await interruptedRun(label, phase);
    const { companyId, agentId, userId, workspace } = f;
    const starts: Array<{ sameFolder: boolean; saved: boolean }> = [];
    const server = () => {
      const heartbeat = heartbeatService(f.db, { environmentRuntime: workspace.environmentRuntime as never,
        nativeSessionBackendFactory: execution => {
          if (execution.binding.issueId === f.issueId && execution.binding.runId !== f.runId) starts.push({
            sameFolder: execution.workspace.cwd === workspace.host, saved: existsSync(path.join(execution.workspace.cwd ?? "", "saved.txt")) });
          throw new Error("Provider session requested");
        } });
      cleanups.push(() => heartbeat.drainActiveRunExecutions());
      const ownTimers = async () => {
        let running = true;
        const coordinator = createDeliveryWorkCoordinator({ owner: f.db, canRun: () => running, onError: () => {} });
        const schedule = executionControlSchedule(f.db);
        registerWorkspaceRecoveryWork(f.db, coordinator, workspace.environmentRuntime, heartbeat.resumeRemoteStopComments, () => running);
        registerExecutionControlWork(coordinator, [
          { queue: DELIVERY_QUEUES.executionDisposition, run: () => settleUnrecoverableExecutions(f.db), next: schedule.disposition },
          { queue: DELIVERY_QUEUES.executionContinuation, run: () => deliverReconciledExecutions(f.db, heartbeat.wakeup), next: schedule.continuation },
        ], () => running);
        cleanups.push(async () => { running = false; await coordinator.stop(); });
      };
      return Object.assign(async (minutes: number, until: () => boolean = () => false) => {
        for (let minute = 0; minute < minutes && !until(); minute += 1) {
          for (let pass = 0; pass < 2; pass += 1) await recoveryPass(f.db, heartbeat, workspace.environmentRuntime);
          await advanceStoredTime(f.db, 60_000);
        }
      }, { ownTimers, heartbeat, async untilClaimEnds() {
        await recoveryPass(f.db, heartbeat, workspace.environmentRuntime);
        await advanceStoredTime(f.db, 21 * 60_000);
      } });
    };
    const directFollowUps = () => f.db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(ne(heartbeatRuns.id, f.runId),
      sql`${heartbeatRuns.contextSnapshot}->>'previousRunId' = ${f.runId}`));
    const hold = async () => (await f.db.select().from(issueRecoveryActions).where(and(eq(issueRecoveryActions.sourceIssueId, f.issueId),
      eq(issueRecoveryActions.fingerprint, `native-workspace:${f.runId}`))))[0];
    const blocker = () => getExecutionBlocker(f.db, companyId, f.issueId);
    return { ...f, companyId, agentId, userId, workspace, starts, server, directFollowUps, hold, blocker };
  }

  async function sendMessage(f: Awaited<ReturnType<typeof interruptedRun>>, heartbeat: Heartbeat) {
    const [comment] = await f.db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorType: "user",
      authorUserId: f.userId, body: "Please also check the second page." }).returning();
    await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented",
      payload: { issueId: f.issueId, commentId: comment!.id }, requestedByActorType: "user", requestedByActorId: f.userId,
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_commented", wakeCommentId: comment!.id, wakeCommentIds: [comment!.id] } });
  }

  it.each(["workspace_selection", "run_output"])("saves the files late and then continues once after a failure in %s", async phase => {
    const f = await retryThatFails(`LATE-${phase === "run_output" ? "OUTPUT" : "SELECTION"}`, phase);
    await rejectRecords(f.db, 8);
    const run = f.server();
    await run.untilClaimEnds();
    await run(20, () => f.starts.length > 0);
    expect(f.starts[0]).toEqual({ sameFolder: true, saved: true });
    expect(f.starts.every(start => start.saved)).toBe(true);
    expect(await f.directFollowUps()).toHaveLength(1);
  }, 180_000);

  it("does not continue while saving fails, then continues by itself after the outage and a server stop", async () => {
    const f = await retryThatFails("OUTAGE", "run_output");
    const allow = await rejectRecords(f.db, 1_000_000);
    const firstServer = f.server();
    await firstServer.untilClaimEnds();
    await firstServer(3);
    expect(f.starts).toEqual([]);
    expect((await f.hold())?.nextAction).toBe(SAVING_FILES_NEXT_ACTION);
    expect((await f.blocker())?.canRetry).toBe(false);
    await f.server()(12);
    expect(f.starts).toEqual([]);
    expect((await f.hold())?.nextAction).toBe(FILES_NOT_SAVED_NEXT_ACTION);
    expect((await f.blocker())?.canRetry).toBe(true);
    await allow();
    await f.server()(15, () => f.starts.length > 0);
    expect(f.starts[0]).toEqual({ sameFolder: true, saved: true });
    expect(await f.directFollowUps()).toHaveLength(1);
  }, 300_000);

  it("continues on the recovery loop's own timers after a server start", async () => {
    const f = await retryThatFails("TIMERS", "run_output");
    const allow = await rejectRecords(f.db, 1_000_000);
    const firstServer = f.server();
    await firstServer.untilClaimEnds();
    await firstServer(2);
    expect(f.starts).toEqual([]);
    await allow();
    await advanceStoredTime(f.db, 60_000);
    await f.server().ownTimers();
    await waitForCondition("the follow-up", () => f.starts.length > 0, 90_000);
    expect(f.starts[0]).toEqual({ sameFolder: true, saved: true });
    expect(await f.directFollowUps()).toHaveLength(1);
  }, 180_000);

  it.each(["early retry", "late retry", "message"])("a person's %s waits for the newer files and then continues the task", async kind => {
    const f = await retryThatFails(`PERSON-${kind.replace(" ", "-").toUpperCase()}`, "run_output");
    const allow = await rejectRecords(f.db, 1_000_000);
    const server = f.server();
    await server.untilClaimEnds();
    await server(kind === "message" ? 2 : 12);
    if (kind === "late retry") await allow();
    if (kind !== "message") {
      const receipt = await requestTaskRetry({ db: f.db, companyId: f.companyId, issueId: f.issueId, actorId: f.userId,
        idempotencyKey: randomUUID(), observedRunId: f.runId });
      expect(receipt.accepted).toBe(true);
      await server.heartbeat.resumeTaskRetry(f.companyId, receipt.requestId!);
    } else {
      await sendMessage(f, server.heartbeat);
    }
    if (kind !== "late retry") {
      await server(2);
      expect(f.starts).toEqual([]);
      await allow();
    }
    await server(kind === "late retry" ? 3 : 15, () => f.starts.length > 0);
    expect(f.starts[0]).toEqual({ sameFolder: true, saved: true });
    expect(f.starts.every(start => start.saved)).toBe(true);
  }, 300_000);

  it.each(["interrupted", "timed_out"])("keeps the same order for a run that ended as %s", async status => {
    const f = await retryThatFails(`ENDED-${status.replace("_", "-").toUpperCase()}`, "run_output");
    const allow = await rejectRecords(f.db, 1_000_000);
    const server = f.server();
    await server.untilClaimEnds();
    await server(1);
    await f.db.update(heartbeatRuns).set({ status }).where(eq(heartbeatRuns.id, f.runId));
    await server(2);
    expect(f.starts).toEqual([]);
    await allow();
    await server(5, () => f.starts.length > 0);
    expect(f.starts[0]).toEqual({ sameFolder: true, saved: true });
  }, 180_000);

  it.each(["check for assigned work", "message", "queued retry"])("saves the files of a failed run that has no recovery entry before a start by a %s", async trigger => {
    const f = await interruptedRun(`NO-ENTRY-${trigger.replace(/ /g, "-").toUpperCase()}`, "run_output");
    fault.failing.clear();
    await f.db.update(nativeRunFinalizations).set({ phase: "terminal_failure", recoveryState: "blocked", nextAttemptAt: null })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    await f.db.update(heartbeatRuns).set({ status: "failed", nativePhase: "terminal_failure", errorCode: "native_session_interrupted",
      error: "The session was interrupted", startedAt: new Date(), finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
    const starts: Array<{ sameFolder: boolean; saved: boolean }> = [];
    const heartbeat = heartbeatService(f.db, { environmentRuntime: f.workspace.environmentRuntime as never, nativeSessionBackendFactory: execution => {
      if (execution.binding.issueId === f.issueId) starts.push({ sameFolder: execution.workspace.cwd === f.workspace.host,
        saved: existsSync(path.join(execution.workspace.cwd ?? "", "saved.txt")) });
      throw new Error("Provider session requested");
    } });
    cleanups.push(() => heartbeat.drainActiveRunExecutions());
    const allow = await rejectRecords(f.db, 1_000_000);
    const minute = async () => {
      resetBacklogContinuationPacingForTests(f.db);
      automaticFollowUpPacing(f.db).clear();
      await recoveryPass(f.db, heartbeat, f.workspace.environmentRuntime);
      await heartbeat.checkAssignedWorkInvariant({ companyId: f.companyId, issueId: f.issueId });
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      await advanceStoredTime(f.db, 60_000);
    };
    if (trigger === "message") await sendMessage(f, heartbeat);
    if (trigger === "queued retry") await f.db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, issueId: f.issueId,
      status: "queued", invocationSource: "automation", triggerDetail: "system", retryOfRunId: f.runId, responsibleUserId: f.userId,
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, retryOfRunId: f.runId, wakeReason: "transient_failure_retry" } });
    for (let passed = 0; passed < 15; passed += 1) await minute();
    expect(starts).toEqual([]);
    await allow();
    for (let passed = 0; passed < 15 && !starts.length; passed += 1) await minute();
    expect(starts[0]).toEqual({ sameFolder: true, saved: true });
    expect(starts.every(start => start.saved)).toBe(true);
  }, 180_000);

  it("starts at most ten waiting tasks per minute after an outage, each once and with its files", async () => {
    const first = await interruptedRun("MANY-0", "run_output");
    const { db, companyId } = first, tasks = [first];
    for (let index = 1; index < 25; index += 1) {
      const agentId = randomUUID();
      await db.insert(agents).values({ id: agentId, companyId, name: `Runner ${index}`, role: "engineer", status: "active",
        adapterType: "paperclip_runner", adapterConfig: { provider: "codex" }, runtimeConfig: {}, permissions: {} });
      tasks.push(await interruptedRun(`MANY-${index}`, "run_output", { db, agentId }));
    }
    const sources = new Set<string>(tasks.map(task => task.runId));
    const starts: Array<{ issueId: string; minute: number; sameFolder: boolean; saved: boolean }> = [];
    let minute = 0;
    const heartbeat = heartbeatService(db, { environmentRuntime: first.workspace.environmentRuntime as never, nativeSessionBackendFactory: execution => {
      const task = tasks.find(entry => entry.issueId === execution.binding.issueId);
      if (task && !sources.has(execution.binding.runId)) starts.push({ issueId: task.issueId, minute,
        sameFolder: execution.workspace.cwd === task.workspace.host, saved: existsSync(path.join(execution.workspace.cwd ?? "", "saved.txt")) });
      throw new Error("Provider session requested");
    } });
    cleanups.push(() => heartbeat.drainActiveRunExecutions());
    const allow = await rejectRecords(db, 1_000_000);
    const step = async (ms = 60_000) => {
      resetBacklogContinuationPacingForTests(db);
      automaticFollowUpPacing(db).clear();
      for (let pass = 0; pass < 3; pass += 1) {
        await recoveryPass(db, heartbeat, first.workspace.environmentRuntime);
        if (!starts.length) continue;
        await db.update(issues).set({ status: "done" }).where(inArray(issues.id, starts.map(start => start.issueId)));
        await db.update(heartbeatRuns).set({ status: "succeeded", errorCode: null }).where(and(eq(heartbeatRuns.status, "failed"),
          notInArray(heartbeatRuns.id, [...sources])));
      }
      await advanceStoredTime(db, ms);
      minute += 1;
    };
    await step(21 * 60_000);
    while (minute <= 15) await step();
    expect(starts).toEqual([]);
    await allow();
    while (minute < 46 && new Set(starts.map(start => start.issueId)).size < tasks.length) await step();
    expect(new Set(starts.map(start => start.issueId))).toEqual(new Set(tasks.map(task => task.issueId)));
    expect(starts).toHaveLength(tasks.length);
    expect(starts.filter(start => !start.saved || !start.sameFolder)).toEqual([]);
    const perMinute = starts.reduce((counts, start) => counts.set(start.minute, (counts.get(start.minute) ?? 0) + 1), new Map<number, number>());
    expect(Math.max(...perMinute.values())).toBeLessThanOrEqual(10);
  }, 540_000);
});
