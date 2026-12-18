import { confirmNativeControllerStopped, requestNativeControllerStopConfirmation } from "../services/native-runtime/native-controller-host-recovery.js";
import { reconcileAbandonedExecutionControl } from "../services/execution-control-reconciliation.js";
import { nativeControllerAuthorityDigest } from "../services/native-runtime/native-runner-ownership.js";
import { cancelHeartbeatNativeRun } from "../services/heartbeat/run-control.js";
import { claimCancellationRequest } from "../services/native-runtime/native-cancellation-request.js";
import express from "express";
import request from "supertest";
import * as heartbeatModule from "../services/heartbeat.js";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/error-handler.js";
import { createStorageService } from "../storage/service.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { processAlive, waitForCondition } from "./helpers/native-restart-fixture.js";
import { readProcessStartedAt } from "../services/hot-restart.js";
import { spawn } from "node:child_process";
import { requestTaskRetry } from "../services/task-retry.js";
import type { HeartbeatServiceOptions } from "../services/heartbeat.js";
import type { NativeRunIdentity, NativeSession, PrpEvent } from "@paperclipai/paperclip-runner";
import { randomUUID } from "node:crypto";
import * as controllerProcess from "../services/controller-process-identity.js";
import { and, eq, sql } from "drizzle-orm";
import { activityLog, agents, controllerInstances, environments, createDb, agentWakeupRequests, authUsers, budgetReservations, companyMemberships, completionContracts, environmentLeases, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, issues, nativeRunFinalizations, nativeRunResults, workspaceOperations } from "@paperclipai/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerControllerInstanceDb, resetControllerInstanceLeaseForTests } from "../services/controller-instance-lease.js";
import { subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { resolveLocalRuntimeApiUrl } from "../runtime-api.js";
import { heartbeatService } from "../services/heartbeat.js";
import { environmentService } from "../services/environments.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { claimNativeRestartRecoveries, classifyNativeRunnerRecoveryEvidence, currentNativeControllerIdentity } from "../services/native-runtime/native-restart-recovery.js";
import type { NativeSessionBackend } from "@paperclipai/paperclip-runner";
import { PaperclipControlPlanePort } from "../services/native-runtime/paperclip-control-plane-port.js";
import { CONTROL_PLANE_CONFORMANCE_OPEN, CONTROL_PLANE_CONFORMANCE_RESULT, CONTROL_PLANE_CONFORMANCE_TERMINAL } from "../vendor/paperclip-runner/testing.js";
import { describeEmbeddedPostgres, nativeRestartFixture } from "./helpers/native-restart.js";
import { currentControllerBootId, currentProcessSpaceHash } from "../services/controller-process-identity.js";
import { createOwnershipReportState, runOwnershipReconciliationPass, settleOwnableKind, type OwnershipReport } from "../services/recovery/ownership-invariant-report.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { reconcileNativeFinalizations, registerOwnershipReconciliationWork } from "../services/native-runtime/native-finalization-reconciler.js";
import { OWNABLE_KINDS, registerNativeRestartRecheck } from "../services/recovery/ownership-registry.js";
import { currentProcessProbe, proveOwnerGone } from "../services/owner-proof.js";
import { createRunLogWriterAuthority } from "../services/heartbeat/run-log-authority.js";
import { resolveHotRestartIntentPath, writeHotRestartIntent } from "../services/hot-restart.js";
import fs from "node:fs/promises";
import { detachNativeSessionsForRestart } from "../services/native-runtime/native-session-executor.js";

import { createNativeRestartSuspensionHarness, deadController } from "./helpers/heartbeat-native-restart-suspension-harness.js";

const preparationFault = vi.hoisted(() => ({
  current: null as null | { runId: string; phase: string; act: () => Promise<void> },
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
        return timing(phase, work);
      }) as typeof timing;
    },
  };
});


describeEmbeddedPostgres("heartbeat native recovery interrupted by graceful shutdown", () => {
  const fixture = nativeRestartFixture();
  const {
    freshExecutionAgent,
    seedRecoverableRun,
    shutdownDispositions,
    seedAcceptedResult,
    killedController,
    acceptedRunKinds,
    restart,
  } = createNativeRestartSuspensionHarness(fixture);

  it.each(["before_budget_reservation", "before_dispatch_gate"] as const)(
    "leaves a recovery execution suspended %s for the next controller",
    async (point) => {
      const f = await seedRecoverableRun(`SUSPENDED-${point}`);
      if (point === "before_dispatch_gate") await f.db.update(heartbeatRuns)
        .set({ scheduledRetryReason: "native_provider_overloaded" }).where(eq(heartbeatRuns.id, f.runId));
      const dying = vi.fn(() => { throw new Error("A suspended recovery must not open a provider session"); });
      let drained: unknown;
      const drain = async () => {
        if (drained) return;
        drained = await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date(), [f.runId]);
      };
      const heartbeat = heartbeatService(f.db, {
        nativeSessionBackendFactory: dying,
        ...(point === "before_budget_reservation"
          ? { beforeNativeRuntimeSelection: drain }
          : { afterResolvedInteractionContinuationDispatchCheck: drain }),
      });
      try {
        const { claims } = await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
        expect(claims).toEqual([expect.objectContaining({ runId: f.runId })]);
      } finally { await heartbeat.drainActiveRunExecutions(); }
      expect(drained).toMatchObject({ restartSuspendedRunIds: [f.runId] });
      expect(dying).not.toHaveBeenCalled();

      const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      const [task] = await f.db.select().from(issues).where(eq(issues.id, f.issueId));
      expect({ status: run.status, errorCode: run.errorCode, finishedAt: run.finishedAt }).toEqual({
        status: "running", errorCode: null, finishedAt: null });
      expect(owner).toMatchObject({ phase: "observed", resultId: null, recoveryState: "awaiting_runner_reattach" });
      expect(task.executionRunId).toBe(f.runId);
      expect(await f.db.select().from(workspaceOperations).where(and(
        eq(workspaceOperations.heartbeatRunId, f.runId), eq(workspaceOperations.status, "failed")))).toEqual([]);
      expect(await f.db.select().from(budgetReservations).where(and(eq(budgetReservations.runId, f.runId),
        eq(budgetReservations.state, "released")))).toEqual([]);
      await f.db.update(nativeRunFinalizations).set({ controllerPid: 2_000_000_001 })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      const resumed = vi.fn(() => { throw new Error("next boot reached provider dispatch"); });
      const next = heartbeatService(f.db, { nativeSessionBackendFactory: resumed });
      try {
        const { claims } = await next.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
        expect(claims).toEqual([expect.objectContaining({ runId: f.runId })]);
      } finally { await next.drainActiveRunExecutions(); }
      expect(resumed).toHaveBeenCalledOnce();
      expect(await f.db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.nativeIssueId, f.issueId))).toHaveLength(1);
    },
    90_000,
  );

  it.each([
    // Attempt 0: no execution claimed the run yet, so its first start is counted.
    { drainedAttempt: 0, charges: true, ownershipWait: false },
    { drainedAttempt: 1, charges: false, ownershipWait: false },
    // The third attempt may continue after a drain; it does not start a fourth.
    { drainedAttempt: 3, charges: false, ownershipWait: false },
    // Scans that wait for the old controller to exit keep the drain record.
    { drainedAttempt: 3, charges: false, ownershipWait: true },
  ])("charges a resume after a clean drain only for the first execution (attempt $drainedAttempt, ownership wait $ownershipWait)", async ({ drainedAttempt, charges, ownershipWait }) => {
    // RC-22: each graceful restart cost one of the three recovery attempts, so
    // infrastructure restarts the run did not cause exhausted its budget.
    const f = await seedRecoverableRun(`DRAIN-BUDGET-${drainedAttempt}${ownershipWait ? "-WAIT" : ""}`);
    let drained: unknown;
    const heartbeat = heartbeatService(f.db, {
      nativeSessionBackendFactory: vi.fn(() => { throw new Error("A suspended recovery must not open a provider session"); }),
      beforeNativeRuntimeSelection: async () => {
        if (!drained) drained = await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date(), [f.runId]);
      },
    });
    try {
      // A crash leaves no drain record, so its resume still charges an attempt.
      const { claims } = await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      expect(claims).toEqual([expect.objectContaining({ runId: f.runId, chargesProviderAttempt: true })]);
    } finally { await heartbeat.drainActiveRunExecutions(); }
    expect(drained).toMatchObject({ restartSuspendedRunIds: [f.runId] });

    await f.db.update(nativeRunFinalizations).set({ attempt: drainedAttempt })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    if (ownershipWait) {
      // The drained controller (this test process) is still alive, so the new
      // server's scans wait for ownership evidence instead of claiming.
      const waiting = heartbeatService(f.db, { nativeSessionBackendFactory: vi.fn(() => { throw new Error("no claim while the owner lives"); }) });
      for (let scan = 0; scan < 2; scan += 1) {
        try { expect((await waiting.recoverNativeRunsAfterRestart(new Date(), [f.runId])).claims).toEqual([]); }
        finally { await waiting.drainActiveRunExecutions(); }
      }
      const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      expect(owner.recoveryState).toBe("awaiting_evidence");
      expect((owner.recoveryHistory as Array<{ disposition?: string }>).slice(-2).map(entry => entry.disposition))
        .toEqual(["restart_suspended", "awaiting_evidence"]);
    }
    await f.db.update(nativeRunFinalizations).set({ controllerPid: 2_000_000_001 })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    // Let the executor take its execution lease, then record the attempt it
    // saved when it reaches the provider session.
    const savedAttempts: number[] = [];
    const reachedProvider = async () => {
      const [owner] = await f.db.select({ attempt: nativeRunFinalizations.attempt,
        controllerHostHash: nativeRunFinalizations.controllerHostHash }).from(nativeRunFinalizations)
        .where(eq(nativeRunFinalizations.runId, f.runId));
      const actualProcess = await controllerProcess.currentControllerProcess();
      expect(actualProcess.hostHash).not.toBe("unknown");
      expect(owner.controllerHostHash).toBe(actualProcess.hostHash);
      savedAttempts.push(owner.attempt);
      throw new Error("stop at provider dispatch");
    };
    const backend = vi.fn((): NativeSessionBackend => ({
      async descriptor() {
        return { kind: "mock", name: "drained-budget", version: "1", capabilities: {
          resume: true, typedEvents: true, steering: false, interruption: true, structuredResult: true },
          runtimeContextCapabilities: { instructions: "native", skills: "native", mcp: "native" } };
      },
      openSession: reachedProvider,
      recoverSession: reachedProvider,
    }));
    const next = heartbeatService(f.db, { nativeSessionBackendFactory: backend });
    try {
      const { claims } = await next.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      expect(claims).toEqual([expect.objectContaining({ runId: f.runId, chargesProviderAttempt: charges })]);
    } finally { await next.drainActiveRunExecutions(); }
    expect(backend).toHaveBeenCalledOnce();
    expect(savedAttempts).toEqual([charges ? drainedAttempt + 1 : drainedAttempt]);
  }, 90_000);

  it.each([false, true])("still refuses a fourth attempt after a crash (remote bootstrap %s)", (remote) => {
    const evidence = remote
      ? { remoteSandbox: true, remoteBootstrapProvenIncomplete: true, runnerPidAlive: false, runnerGroupAlive: false,
        processStartMatches: false, hasCheckpoint: false, hasProviderEvidence: false, providerAttempt: 3 }
      : { runnerPidAlive: false, runnerGroupAlive: false, processStartMatches: false,
        hasCheckpoint: true, checkpointIdentityMatches: true, hasProviderEvidence: true, providerAttempt: 3 };
    expect(classifyNativeRunnerRecoveryEvidence(evidence).reason).toBe("execution_recovery_budget_exhausted");
    expect(classifyNativeRunnerRecoveryEvidence({ ...evidence, resumeChargesAttempt: false }).reason)
      .not.toBe("execution_recovery_budget_exhausted");
  });

  it("hands a recovery to the next controller when shutdown closed the listener before backend setup", async () => {
    const f = await seedRecoverableRun("LISTENER-CLOSED");
    const listener = fixture.current.server!;
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP runtime API listener");
    let listenerClosed: Promise<void> | undefined;
    // Graceful shutdown closes HTTP admission before it drains heartbeat runs.
    // Backend setup then asks for the callback origin, as runnerd setup does.
    const dying = vi.fn(() => ({
      descriptor: async () => { resolveLocalRuntimeApiUrl(); throw new Error("unreachable"); },
      openSession: async () => { resolveLocalRuntimeApiUrl(); throw new Error("unreachable"); },
    }));
    const heartbeat = heartbeatService(f.db, {
      nativeSessionBackendFactory: dying as never,
      beforeNativeRuntimeSelection: async () => {
        listener.closeIdleConnections();
        listenerClosed = new Promise<void>(resolve => listener.close(() => resolve()));
      },
    });
    let drained: unknown;
    try {
      try {
        const { claims } = await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
        expect(claims).toEqual([expect.objectContaining({ runId: f.runId })]);
      } finally { await heartbeat.drainActiveRunExecutions(); }
      expect(dying).toHaveBeenCalled();
      drained = await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date(), [f.runId]);
      await heartbeat.drainActiveRunExecutions();
    } finally {
      await listenerClosed;
      await new Promise<void>(resolve => listener.listen(address.port, "127.0.0.1", resolve));
    }
    expect(drained).toMatchObject({ restartSuspendedRunIds: [f.runId] });
    const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    expect({ status: run.status, errorCode: run.errorCode, finishedAt: run.finishedAt }).toEqual({
      status: "running", errorCode: null, finishedAt: null });
    expect(owner).toMatchObject({ phase: "observed", resultId: null, recoveryState: "awaiting_runner_reattach" });

    await f.db.update(nativeRunFinalizations).set({ controllerPid: 2_000_000_001 })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    const resumed = vi.fn(() => { throw new Error("next boot reached provider dispatch"); });
    const next = heartbeatService(f.db, { nativeSessionBackendFactory: resumed });
    try {
      const { claims } = await next.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      expect(claims).toEqual([expect.objectContaining({ runId: f.runId })]);
    } finally { await next.drainActiveRunExecutions(); }
    expect(resumed).toHaveBeenCalledOnce();
  }, 90_000);

  it.each([
    { mode: "drain", stage: "run_output" },
    { mode: "drain", stage: "task_context" },
    { mode: "hot_restart", stage: "run_output" },
    { mode: "lease_expired", stage: "run_output" },
    { mode: "restart_detach_only", stage: "run_output" },
    { mode: "begin_failed", stage: "run_output" },
  ] as const)("leaves a preparing recovery that lost run-log writer authority to the next controller only after a drain ($mode, $stage)", async ({ mode, stage }) => {
    const f = await seedRecoverableRun(`PREPARING-AUTHORITY-${mode}-${stage}`);
    const dying = vi.fn(() => { throw new Error("A preparing recovery must not open a provider session"); });
    let drained: unknown;
    const loseAuthority = async () => {
      if (mode === "drain") drained = await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date(), [f.runId]);
      else if (mode === "hot_restart") {
        await writeHotRestartIntent({ previousServerPid: process.pid, previousServerVersion: "previous" });
        try {
          expect(await heartbeat.prepareHotRestartShutdown("SIGTERM")).toMatchObject({ mode: "hot_restart", skipDrain: true });
        } finally { await fs.rm(resolveHotRestartIntentPath(), { force: true }); }
        await f.db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(0) })
          .where(eq(nativeRunFinalizations.runId, f.runId));
      } else if (mode === "restart_detach_only") {
        await detachNativeSessionsForRestart([f.runId]);
        await f.db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(0) })
          .where(eq(nativeRunFinalizations.runId, f.runId));
      } else await f.db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(0) })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      const [admitted] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      await createRunLogWriterAuthority(f.db, admitted)();
    };
    if (stage === "task_context") preparationFault.current = { runId: f.runId, phase: stage, act: loseAuthority };
    if (mode === "begin_failed") preparationFault.current = { runId: f.runId, phase: "run_output",
      act: async () => { throw new Error("Object storage is unavailable"); } };
    const heartbeat = heartbeatService(f.db, {
      nativeSessionBackendFactory: dying,
      ...(stage === "run_output" && mode !== "begin_failed" ? { beforeNativeRuntimeSelection: loseAuthority } : {}),
    });
    try {
      const { claims } = await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      expect(claims).toEqual([expect.objectContaining({ runId: f.runId })]);
    } finally {
      await heartbeat.drainActiveRunExecutions();
      preparationFault.current = null;
    }
    expect(dying).not.toHaveBeenCalled();
    const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    const handoffEvents = await f.db.select().from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.runId, f.runId),
      eq(heartbeatRunEvents.eventType, "lifecycle"), sql`${heartbeatRunEvents.payload}->>'disposition' = 'left_to_next_controller'`));
    if (mode !== "drain" && mode !== "hot_restart") {
      expect(run.status).toBe("failed");
      expect(handoffEvents).toEqual([]);
      return;
    }
    expect({ status: run.status, errorCode: run.errorCode, finishedAt: run.finishedAt }).toEqual({
      status: "running", errorCode: null, finishedAt: null });
    expect(handoffEvents).toHaveLength(1);
    if (mode === "hot_restart") return;
    expect(drained).toMatchObject({ restartSuspendedRunIds: [f.runId] });
    expect(owner).toMatchObject({ phase: "observed", resultId: null, recoveryState: "awaiting_runner_reattach" });
    expect(handoffEvents).toEqual([expect.objectContaining({ payload: expect.objectContaining({
      errorCode: "run_log_writer_authority_lost", processPid: process.pid }) })]);

    await f.db.update(nativeRunFinalizations).set({ controllerPid: 2_000_000_001 })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    const resumed = vi.fn(() => { throw new Error("next boot reached provider dispatch"); });
    const next = heartbeatService(f.db, { nativeSessionBackendFactory: resumed });
    try {
      const { claims } = await next.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      expect(claims).toEqual([expect.objectContaining({ runId: f.runId })]);
    } finally { await next.drainActiveRunExecutions(); }
    expect(resumed).toHaveBeenCalledOnce();
  }, 90_000);

  it("still settles a recovery whose expired claim another actor recorded on, without a shutdown suspension", async () => {
    const f = await seedRecoverableRun("EXPIRED-NOT-SUSPENDED");
    const dying = vi.fn(() => { throw new Error("An expired claim must not open a provider session"); });
    const heartbeat = heartbeatService(f.db, {
      nativeSessionBackendFactory: dying,
      beforeNativeRuntimeSelection: async () => {
        await f.db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(0), recoveryState: "awaiting_evidence" })
          .where(eq(nativeRunFinalizations.runId, f.runId));
      },
    });
    try {
      const { claims } = await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      expect(claims).toEqual([expect.objectContaining({ runId: f.runId })]);
    } finally { await heartbeat.drainActiveRunExecutions(); }
    expect(dying).not.toHaveBeenCalled();
    const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect(run.status).toBe("failed");
  }, 60_000);

  it("dispatches its own restart claim whose lease lapsed untouched before dispatch (host sleep)", async () => {
    const f = await seedRecoverableRun("EXPIRED-UNTOUCHED");
    const reached = vi.fn(() => { throw new Error("provider reached after the untouched claim was taken back"); });
    const heartbeat = heartbeatService(f.db, {
      nativeSessionBackendFactory: reached,
      beforeNativeRuntimeSelection: async () => {
        await f.db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(0) })
          .where(eq(nativeRunFinalizations.runId, f.runId));
      },
    });
    try {
      const { claims } = await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      expect(claims).toEqual([expect.objectContaining({ runId: f.runId })]);
    } finally { await heartbeat.drainActiveRunExecutions(); }
    expect(reached).toHaveBeenCalled();
  }, 60_000);

  // Daytona waves s9330 and s9331 (TM1): stalls of the same server outlived
  // the execution lease. Renewal found the lease lapsed and detached the
  // executor for "the next controller" with no shutdown handoff, and the
  // executor returned with the run still running. The next controller is this
  // same process; nothing may leave the run running with no recovery.
  it("recovers a run whose executor detached after its own lease lapsed, with no restart", async () => {
    const f = await seedRecoverableRun("SELF-DETACHED-LAPSED");
    let opened = 0;
    const reachedAgain = vi.fn();
    const backend = vi.fn((): NativeSessionBackend => {
      opened += 1;
      const first = opened === 1;
      const open = async () => {
        if (first) {
          // What the remote renewal's loss does: the lease lapsed during the
          // stall, and the executor is detached for the next controller.
          await f.db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
            .where(eq(nativeRunFinalizations.runId, f.runId));
          void detachNativeSessionsForRestart([f.runId]);
          throw new Error("runner stream lost while the controller was stopped");
        }
        reachedAgain();
        throw new Error("stop at provider dispatch");
      };
      return {
        async descriptor() {
          return { kind: "mock", name: "self-detached", version: "1", capabilities: {
            resume: true, typedEvents: true, steering: false, interruption: true, structuredResult: true },
            runtimeContextCapabilities: { instructions: "native", skills: "native", mcp: "native" } };
        },
        openSession: open,
        recoverSession: open,
      } as unknown as NativeSessionBackend;
    });
    const heartbeat = heartbeatService(f.db, { nativeSessionBackendFactory: backend });
    try {
      const { claims } = await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      expect(claims).toEqual([expect.objectContaining({ runId: f.runId })]);
      await heartbeat.drainActiveRunExecutions();
      // The same process takes the run back on its own, without a restart.
      await waitForCondition("the same process to take the run back", () => reachedAgain.mock.calls.length > 0, 15_000);
    } finally { await heartbeat.drainActiveRunExecutions(); }
    expect(reachedAgain).toHaveBeenCalled();
    const transitions = await f.db.select().from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.runId, f.runId),
      eq(heartbeatRunEvents.eventType, "native.recovery.transition")));
    expect(transitions.map(event => (event.payload as Record<string, unknown>).reason))
      .not.toContain("controller_still_alive");
  }, 60_000);


  // Production shape (staging, 2026-11-12): during an upgrade the old and the
  // new server serve together. The old server started a run after the new one
  // booted. Its runtime selection wrote the coordinator without a controller
  // or lease, and its executor claimed it only ~19 s later. In that window the
  // new server's orphan sweep marked the run ownership-unverified. The old
  // server then got SIGTERM 3 s after its claim and handed the run to the next
  // controller, before any checkpoint. Nothing re-adopted it: no later sweep
  // looks at a handed-off run without a checkpoint, and this follow-up carried
  // its predecessor's Runner identity.
  describe("a run the old server started during an upgrade overlap", () => {
    const oldBootId = randomUUID();
    const oldServer = { bootId: oldBootId, pid: 3, hostHash: "old-server-container",
      processStartedAt: new Date(Date.now() - 20 * 60_000).toISOString() };

    async function seedOverlapRun(label: string) {
      const f = await seedRecoverableRun(label);
      await f.db.insert(controllerInstances).values({ bootId: oldBootId, processSpace: oldServer.hostHash,
        pid: oldServer.pid, leaseExpiresAt: new Date(Date.now() + 60_000) })
        .onConflictDoUpdate({ target: controllerInstances.bootId,
          set: { leaseExpiresAt: new Date(Date.now() + 60_000), stoppedAt: null } });
      registerControllerInstanceDb(f.db);
      // What runtime selection on the old server leaves: the run names its
      // server process, the coordinator names no controller and no lease.
      await f.db.update(heartbeatRuns).set({ controllerProcess: oldServer, controllerBootId: null,
        controllerLeaseExpiresAt: null, nativePhase: "observed", nativePhaseUpdatedAt: new Date(),
        // A follow-up keeps its predecessor's Runner identity.
        processPid: 2_000_000_050, processStartedAt: new Date(Date.now() - 35 * 60_000) })
        .where(eq(heartbeatRuns.id, f.runId));
      return f;
    }

    /** The old server's executor claims the run, then a graceful shutdown hands it on. */
    async function claimThenShutDown(f: Awaited<ReturnType<typeof seedOverlapRun>>) {
      await f.db.update(nativeRunFinalizations).set({ attempt: 1, controllerGeneration: 1,
        leaseOwner: `${oldBootId}:1:${randomUUID()}`, leaseExpiresAt: new Date(Date.now() + 20 * 60_000),
        // Same PID space as this test process, with a PID that no longer runs.
        controllerBootId: oldBootId, controllerPid: 2_000_000_001, controllerHostHash: currentProcessSpaceHash(),
        controllerProcessStartedAt: new Date(oldServer.processStartedAt) })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      const now = new Date();
      await f.db.update(nativeRunFinalizations).set({ leaseExpiresAt: now, recoveryState: "awaiting_runner_reattach",
        recoveryHistory: [{ at: now.toISOString(), restartKind: "graceful", disposition: "restart_suspended", reason: "SIGTERM" }] })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      await f.db.update(controllerInstances).set({ stoppedAt: now }).where(eq(controllerInstances.bootId, oldBootId));
    }

    afterEach(() => resetControllerInstanceLeaseForTests());

    it("leaves the run with its live preparing server, then re-adopts it after that server hands it off", async () => {
      const f = await seedOverlapRun("OVERLAP-START");
      const resumed = vi.fn(() => { throw new Error("re-adopted run reached provider dispatch"); });
      const newServer = heartbeatService(f.db, { nativeSessionBackendFactory: resumed });
      try {
        await Promise.all([newServer.reapOrphanedRuns(), newServer.reapOrphanedRuns()]);
        await newServer.drainActiveRunExecutions();
        const [kept] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
        expect(kept).toMatchObject({ status: "running", errorCode: null, error: null });
        expect(await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId)))
          .toEqual([expect.objectContaining({ phase: "observed", leaseOwner: null, controllerBootId: null })]);
        expect(resumed).not.toHaveBeenCalled();

        await claimThenShutDown(f);
        await newServer.reapOrphanedRuns();
        await newServer.drainActiveRunExecutions();
      } finally { await newServer.drainActiveRunExecutions(); }
      // The new server re-adopted the handed-off run itself, without a reboot.
      expect(resumed).toHaveBeenCalled();
      const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      expect(owner.controllerBootId).not.toBe(oldBootId);
    }, 90_000);

    it("keeps a handed-off run eligible while the departing server is still alive, and re-adopts it once it exits", async () => {
      const f = await seedOverlapRun("OVERLAP-EARLY-SWEEP");
      // The departing server's process: alive in this PID space until it exits.
      const departing = spawn("sleep", ["60"], { stdio: "ignore" });
      try {
        const departingStartedAt = await readProcessStartedAt(departing.pid!);
        await claimThenShutDown(f);
        await f.db.update(nativeRunFinalizations).set({ controllerPid: departing.pid!,
          controllerProcessStartedAt: departingStartedAt ? new Date(departingStartedAt) : null })
          .where(eq(nativeRunFinalizations.runId, f.runId));
        const resumed = vi.fn(() => { throw new Error("re-adopted run reached provider dispatch"); });
        const newServer = heartbeatService(f.db, { nativeSessionBackendFactory: resumed });
        try {
          // The notification of the handoff arrives before the old server exits.
          await newServer.reapOrphanedRuns();
          await newServer.drainActiveRunExecutions();
          expect(resumed).not.toHaveBeenCalled();
          expect(await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId)))
            .toEqual([expect.objectContaining({ controllerBootId: oldBootId, recoveryState: "awaiting_evidence" })]);

          departing.kill("SIGKILL");
          await waitForCondition("the departing server to exit", () => !processAlive(departing.pid!));
          await newServer.reapOrphanedRuns();
        } finally { await newServer.drainActiveRunExecutions(); }
        expect(resumed).toHaveBeenCalled();
      } finally { departing.kill("SIGKILL"); }
    }, 90_000);

    it("re-adopts a handed-off run that an older release already marked ownership-unverified", async () => {
      const f = await seedOverlapRun("OVERLAP-MARKED");
      await claimThenShutDown(f);
      await f.db.update(heartbeatRuns).set({ errorCode: "native_execution_ownership_unverified",
        error: "Native execution ownership could not be verified; automatic recovery is blocked" })
        .where(eq(heartbeatRuns.id, f.runId));
      const resumed = vi.fn(() => { throw new Error("re-adopted run reached provider dispatch"); });
      const newServer = heartbeatService(f.db, { nativeSessionBackendFactory: resumed });
      try {
        await newServer.reapOrphanedRuns();
      } finally { await newServer.drainActiveRunExecutions(); }
      expect(resumed).toHaveBeenCalled();
      const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      expect(owner.controllerBootId).not.toBe(oldBootId);
    }, 90_000);
  });

  it("finalizes an accepted terminal result whose controller was suspended by a graceful shutdown", async () => {
    // RC-30: SIGTERM lands after run.result.accepted/run.terminal but before the
    // controller finalizes. The run must not stay `running` behind the old
    // controller's execution lease once the next boot starts recovery.
    const f = await seedAcceptedResult("ACCEPTED-THEN-SIGTERM", (runner) => `${runner}:${randomUUID()}`);
    const dying = heartbeatService(f.db);
    const drained = await dying.drainRunningRunsForShutdown("SIGTERM", new Date(), [f.runId]);
    expect(drained).toMatchObject({ restartSuspendedRunIds: [f.runId] });
    const [released] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    // Finalization, not a runner reattach, is what remains.
    expect(released.recoveryState).toBeNull();
    expect(await shutdownDispositions(f.db, f.runId)).toEqual(["awaiting_result_finalization"]);

    const providerDispatch = vi.fn(() => { throw new Error("an accepted result must not open another provider turn"); });
    const next = heartbeatService(f.db, { nativeSessionBackendFactory: providerDispatch });
    try {
      await next.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      await reconcileNativeFinalizations(f.db, [f.runId]);
    } finally { await next.drainActiveRunExecutions(); }
    expect(providerDispatch).not.toHaveBeenCalled();

    const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    const [task] = await f.db.select().from(issues).where(eq(issues.id, f.issueId));
    expect({ status: run.status, phase: owner.phase }).toEqual({ status: "succeeded", phase: "committed" });
    expect(task.status).toBe("done");
    expect(await f.db.select({ id: nativeRunResults.id }).from(nativeRunResults)
      .where(eq(nativeRunResults.runId, f.runId))).toHaveLength(1);
    expect(await f.db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.nativeIssueId, f.issueId))).toHaveLength(1);
  }, 90_000);

  it("keeps a finalizer lease already settling the accepted result through a graceful shutdown", async () => {
    // The shutdown drain waits for in-process finalizers; releasing their
    // lease would let the next controller finalize the same result concurrently.
    const f = await seedAcceptedResult("FINALIZER-THEN-SIGTERM", () => `native-finalizer:${randomUUID()}`);
    const dying = heartbeatService(f.db);
    await dying.drainRunningRunsForShutdown("SIGTERM", new Date(), [f.runId]);
    const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    expect(owner).toMatchObject({ phase: "workspace_finalizing", leaseExpiresAt: f.leaseExpiresAt, recoveryState: null });
    expect(await shutdownDispositions(f.db, f.runId)).toEqual(["finalizer_in_progress"]);
    const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect(run.status).toBe("running");
  }, 60_000);


  it.each([
    { holder: "runner execution", leaseOwner: (runner: string) => `${runner}:${randomUUID()}` },
    { holder: "restart-claimed execution", leaseOwner: () => `${randomUUID()}:2:${randomUUID()}` },
    // An executor that adopted a finalization-resume claim keeps that token.
    { holder: "resumed execution", leaseOwner: (runner: string) => `${runner}:resume:${randomUUID()}` },
  ])("finalizes an accepted result promptly when a hard kill left its $holder lease to a dead controller", async ({ holder, leaseOwner }) => {
    // RC-41: K1 lands after run.result is committed but before finalization.
    // The dead boot's 20-minute lease must not hold the run `running`.
    const f = await seedAcceptedResult(`ACCEPTED-THEN-SIGKILL-${holder}`, leaseOwner);
    await killedController(f, { bootId: randomUUID(), pid: 2_000_000_001, processStartedAt: new Date(Date.now() - 60_000) });
    const { run, owner } = await restart(f);
    const [task] = await f.db.select().from(issues).where(eq(issues.id, f.issueId));
    expect({ status: run.status, phase: owner.phase }).toEqual({ status: "succeeded", phase: "committed" });
    expect(task.status).toBe("done");
    expect(await f.db.select({ id: nativeRunResults.id }).from(nativeRunResults)
      .where(eq(nativeRunResults.runId, f.runId))).toHaveLength(1);
    expect(await f.db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.nativeIssueId, f.issueId))).toHaveLength(1);
  }, 90_000);

  // H1 bug A: a budget pause cancelled the run 0.36 s after its result was
  // accepted, then a hard kill took the controller. The dead controller's
  // result lease held finalization, and with it the agent's pause, for the
  // lease's 20 minutes.
  it("finalizes an accepted result whose run a pause cancelled before a hard kill took its controller", async () => {
    const f = await seedAcceptedResult("ACCEPTED-CANCELLED-THEN-SIGKILL", (runner) => `${runner}:${randomUUID()}`);
    await killedController(f, deadController(currentProcessSpaceHash()));
    await f.db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date(), errorCode: "cancelled" })
      .where(eq(heartbeatRuns.id, f.runId));
    const { owner } = await restart(f);
    // The agent's pause waits only while an accepted result stays leased
    // (agentExecutionsHaveStopped); finalization has now released it.
    expect(owner.leaseOwner).toBeNull();
    expect(owner.phase).not.toBe("workspace_finalizing");
  }, 90_000);

  it("releases a dead controller's lease whose expiry Postgres stored with microsecond precision", async () => {
    // The controller writes its lease with SQL time arithmetic, so the stored
    // expiry carries microseconds that a JavaScript Date cannot round-trip.
    const f = await seedAcceptedResult("ACCEPTED-THEN-SIGKILL-MICROS", (runner) => `${runner}:${randomUUID()}`);
    await killedController(f, { bootId: randomUUID(), pid: 2_000_000_001, processStartedAt: new Date(Date.now() - 60_000) });
    await f.db.update(nativeRunFinalizations).set({
      leaseExpiresAt: sql`date_trunc('second', now()) + interval '20 minutes 0.123456 seconds'`,
    }).where(eq(nativeRunFinalizations.runId, f.runId));
    const { run, owner } = await restart(f);
    expect({ status: run.status, phase: owner.phase }).toEqual({ status: "succeeded", phase: "committed" });
  }, 90_000);

  it("keeps an unexpired accepted-result executor lease without process-space proof", async () => {
    const f = await seedAcceptedResult("ACCEPTED-UNPROVEN-PROCESS-SPACE", runner => `${runner}:${randomUUID()}`);
    await killedController(f, { bootId: randomUUID(), pid: 2_000_000_001,
      processStartedAt: new Date(Date.now() - 60_000) });
    await f.db.update(nativeRunFinalizations).set({ controllerHostHash: null })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    const [before] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    expect(before.controllerHostHash).toBeNull();
    const now = new Date();
    expect(before.leaseExpiresAt?.getTime()).toBeGreaterThan(now.getTime());
    expect(before).toMatchObject({ phase: "workspace_finalizing", resultId: expect.any(String) });
    const isProcessAlive = vi.fn(() => false);
    const readProcessStartedAt = vi.fn(async () => null);
    const released = await settleOwnableKind(f.db, "native_accepted_result_lease", {
      now, runIds: [f.runId], probe: { ...currentProcessProbe(), deployment: null, controllerInstance: undefined, pidExists: isProcessAlive, readStartedAt: readProcessStartedAt },
    });
    expect(released).toEqual([]);
    expect(isProcessAlive).not.toHaveBeenCalled();
    expect(readProcessStartedAt).not.toHaveBeenCalled();
    const [after] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    expect(after).toMatchObject({ leaseOwner: before.leaseOwner, leaseExpiresAt: before.leaseExpiresAt,
      controllerBootId: before.controllerBootId, controllerPid: before.controllerPid,
      phase: before.phase, resultId: before.resultId });
    const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect(run.status).toBe("running");
    expect(await f.db.select({ id: nativeRunResults.id }).from(nativeRunResults)
      .where(eq(nativeRunResults.runId, f.runId))).toHaveLength(1);
  }, 60_000);

  it.each(["foreign", "unknown-current"] as const)("retains an accepted-result lease without probing an owner in %s process space", async mode => {
    const f = await seedAcceptedResult(`ACCEPTED-SPACE-${mode}`, runner => `${runner}:${randomUUID()}`);
    await killedController(f, { bootId: randomUUID(), pid: 2_000_000_001, processStartedAt: new Date(Date.now() - 60_000) });
    const actual = await controllerProcess.currentControllerProcess();
    if (mode === "foreign") await f.db.update(nativeRunFinalizations).set({ controllerHostHash: `foreign:${actual.hostHash}` })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    const [before] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    const isProcessAlive = vi.fn(() => false), readProcessStartedAt = vi.fn(async () => null);
      expect(await settleOwnableKind(f.db, "native_accepted_result_lease", { now: new Date(), runIds: [f.runId], probe: { ...currentProcessProbe(), processSpace: mode === "unknown-current" ? "unknown" : actual.hostHash, deployment: null, controllerInstance: undefined, pidExists: isProcessAlive, readStartedAt: readProcessStartedAt } })).toEqual([]);
      expect(isProcessAlive).not.toHaveBeenCalled();
      expect(readProcessStartedAt).not.toHaveBeenCalled();
      expect((await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId)))[0])
        .toMatchObject({ leaseOwner: before.leaseOwner, leaseExpiresAt: before.leaseExpiresAt, controllerHostHash: before.controllerHostHash });
  }, 60_000);

  it.each(["dead", "recycled"] as const)("releases only the exact same-space %s owner and finalizes its accepted result once", async mode => {
    const f = await seedAcceptedResult(`ACCEPTED-LOCAL-${mode}`, runner => `${runner}:${randomUUID()}`);
    const birth = new Date(Date.now() - 60_000);
    await killedController(f, { bootId: randomUUID(), pid: 2_000_000_001, processStartedAt: birth });
    const [before] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    expect(before.controllerHostHash).toBe((await controllerProcess.currentControllerProcess()).hostHash);
    const now = new Date();
    const isProcessAlive = vi.fn(() => mode === "recycled");
    const readProcessStartedAt = vi.fn(async () => new Date(birth.getTime() + 2_000));
    expect(await settleOwnableKind(f.db, "native_accepted_result_lease", { now, runIds: [f.runId], probe: { ...currentProcessProbe(), deployment: null, controllerInstance: undefined, pidExists: isProcessAlive, readStartedAt: readProcessStartedAt } }))
      .toEqual([{ kind: "native_accepted_result_lease", recordId: f.runId, runId: f.runId,
        reason: mode === "dead" ? "pid_dead" : "pid_reused" }]);
    expect(isProcessAlive).toHaveBeenCalledExactlyOnceWith(2_000_000_001);
    const [released] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    expect(released).toMatchObject({ leaseOwner: before.leaseOwner, leaseExpiresAt: now, resultId: before.resultId });
    for (let attempt = 0; attempt < 2; attempt++) {
      const { run, owner } = await restart(f);
      expect({ status: run.status, phase: owner.phase }).toEqual({ status: "succeeded", phase: "committed" });
    }
    expect((await f.db.select().from(issues).where(eq(issues.id, f.issueId)))[0].status).toBe("done");
    expect(await f.db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, f.runId))).toHaveLength(1);
    expect(await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.nativeIssueId, f.issueId))).toHaveLength(1);
  }, 90_000);

  it.each(["same-birth", "unreadable-birth", "missing-recorded-birth", "ambiguous-birth"] as const)(
    "retains a same-space live owner with %s evidence", async mode => {
    const f = await seedAcceptedResult(`ACCEPTED-HOLD-${mode}`, runner => `${runner}:${randomUUID()}`);
    const birth = new Date(Date.now() - 60_000);
    await killedController(f, { bootId: randomUUID(), pid: 2_000_000_001,
      processStartedAt: mode === "missing-recorded-birth" ? null : birth });
    const isProcessAlive = vi.fn(() => true);
    const readProcessStartedAt = vi.fn(async () => mode === "unreadable-birth" ? null
      : new Date(birth.getTime() + (mode === "ambiguous-birth" ? 500 : 0)));
    expect(await settleOwnableKind(f.db, "native_accepted_result_lease", { now: new Date(), runIds: [f.runId], probe: { ...currentProcessProbe(), deployment: null, controllerInstance: undefined, pidExists: isProcessAlive, readStartedAt: readProcessStartedAt } })).toEqual([]);
    expect(isProcessAlive).toHaveBeenCalledExactlyOnceWith(2_000_000_001);
    expect((await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId)))[0].leaseExpiresAt)
      .toEqual(f.leaseExpiresAt);
  }, 60_000);

  it.each(["lease-token", "boot", "namespace"] as const)("loses dead-owner compare-and-set when %s changes after observation", async changed => {
    const f = await seedAcceptedResult(`ACCEPTED-CAS-${changed}`, runner => `${runner}:${randomUUID()}`);
    const birth = new Date(Date.now() - 60_000);
    await killedController(f, { bootId: randomUUID(), pid: 2_000_000_001, processStartedAt: birth });
    const replacement = randomUUID();
    const readProcessStartedAt = vi.fn(async () => {
      await f.db.update(nativeRunFinalizations).set(changed === "lease-token" ? { leaseOwner: `new-owner:${replacement}` }
        : changed === "boot" ? { controllerBootId: replacement } : { controllerHostHash: `new-space:${replacement}` })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      return new Date(birth.getTime() + 2_000);
    });
    expect(await settleOwnableKind(f.db, "native_accepted_result_lease", { now: new Date(), runIds: [f.runId],
      probe: { ...currentProcessProbe(), deployment: null, controllerInstance: undefined,
        pidExists: () => true, readStartedAt: readProcessStartedAt } })).toEqual([]);
    expect(readProcessStartedAt).toHaveBeenCalledExactlyOnceWith(2_000_000_001);
    const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    expect(owner.leaseExpiresAt).toEqual(f.leaseExpiresAt);
    expect(changed === "lease-token" ? owner.leaseOwner : changed === "boot" ? owner.controllerBootId : owner.controllerHostHash)
      .toBe(changed === "lease-token" ? `new-owner:${replacement}` : changed === "boot" ? replacement : `new-space:${replacement}`);
  }, 60_000);

  it.each(["current-boot", "live-owner", "finalizer", "cleanup", "remote-sync", "remote-workspace"] as const)(
    "never probes or releases excluded accepted-result authority: %s", async exclusion => {
    const prefix = exclusion === "finalizer" ? "native-finalizer" : exclusion === "cleanup" ? "native-cleanup" : "executor";
    const f = await seedAcceptedResult(`ACCEPTED-EXCLUDE-${exclusion}`, () => `${prefix}:${randomUUID()}`);
    const self = await currentNativeControllerIdentity();
    await killedController(f, { bootId: exclusion === "current-boot" ? self.bootId : randomUUID(),
      pid: 2_000_000_001, processStartedAt: new Date(Date.now() - 60_000) });
    if (exclusion.startsWith("remote-")) await f.db.update(heartbeatRuns).set({ runnerProfileJson: {
      ...f.preparedProfile, [exclusion === "remote-sync" ? "nativeWorkspaceSync" : "remoteWorkspace"]: {},
    } }).where(eq(heartbeatRuns.id, f.runId));
    const isProcessAlive = vi.fn(() => false), readProcessStartedAt = vi.fn(async () => null);
    expect(await settleOwnableKind(f.db, "native_accepted_result_lease", { now: new Date(), runIds: [f.runId], probe: { ...currentProcessProbe(), deployment: null, controllerInstance: undefined, pidExists: isProcessAlive, readStartedAt: readProcessStartedAt },
      skipRunIds: { has: runId => exclusion === "live-owner" && runId === f.runId } })).toEqual([]);
    expect(isProcessAlive).not.toHaveBeenCalled(); expect(readProcessStartedAt).not.toHaveBeenCalled();
    expect((await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId)))[0].leaseExpiresAt)
      .toEqual(f.leaseExpiresAt);
  }, 60_000);

  it("finalizes a legacy NULL-proof accepted result by ordinary expiry without provider replay", async () => {
    const f = await seedAcceptedResult("ACCEPTED-LEGACY-EXPIRED", runner => `${runner}:${randomUUID()}`);
    await killedController(f, { bootId: randomUUID(), pid: 2_000_000_001, processStartedAt: null });
    await f.db.update(nativeRunFinalizations).set({ controllerHostHash: null, leaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    const isProcessAlive = vi.fn(() => false), readProcessStartedAt = vi.fn(async () => null);
    expect(await settleOwnableKind(f.db, "native_accepted_result_lease", { now: new Date(), runIds: [f.runId], probe: { ...currentProcessProbe(), deployment: null, controllerInstance: undefined, pidExists: isProcessAlive, readStartedAt: readProcessStartedAt } })).toEqual([]);
    expect(isProcessAlive).not.toHaveBeenCalled(); expect(readProcessStartedAt).not.toHaveBeenCalled();
    const { run, owner } = await restart(f);
    expect({ status: run.status, phase: owner.phase }).toEqual({ status: "succeeded", phase: "committed" });
    expect(await f.db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, f.runId))).toHaveLength(1);
  }, 90_000);

  it("keeps the accepted result leased while its earlier-boot controller process is still alive", async () => {
    // Another live server (or an orphaned controller of an earlier boot) can
    // still be finalizing. Age and boot ID alone never prove that it stopped.
    const f = await seedAcceptedResult("ACCEPTED-LIVE-FOREIGN", () => `native-finalizer:${randomUUID()}`);
    const self = await currentNativeControllerIdentity();
    await killedController(f, { bootId: randomUUID(), pid: process.pid, processStartedAt: self.processStartedAt });
    const { run, owner } = await restart(f);
    expect({ status: run.status, phase: owner.phase, leaseExpiresAt: owner.leaseExpiresAt })
      .toEqual({ status: "running", phase: "workspace_finalizing", leaseExpiresAt: f.leaseExpiresAt });
  }, 60_000);

  it.each(["native-finalizer", "native-cleanup"])("keeps a %s lease whose controller identity names an earlier executor", async (prefix) => {
    // These claims do not rewrite the controller identity, so the dead earlier
    // executor proves nothing about the process that holds the lease now.
    const f = await seedAcceptedResult(`ACCEPTED-${prefix}-OF-LIVE-CLAIMANT`, () => `${prefix}:${randomUUID()}`);
    await killedController(f, { bootId: randomUUID(), pid: 2_000_000_001, processStartedAt: new Date(Date.now() - 60_000) });
    const { run, owner } = await restart(f);
    expect({ status: run.status, phase: owner.phase, leaseExpiresAt: owner.leaseExpiresAt })
      .toEqual({ status: "running", phase: "workspace_finalizing", leaseExpiresAt: f.leaseExpiresAt });
  }, 60_000);

  it("keeps a finalizer lease that belongs to the current boot", async () => {
    const f = await seedAcceptedResult("ACCEPTED-CURRENT-BOOT", () => `native-finalizer:${randomUUID()}`);
    const { run, owner } = await restart(f);
    expect({ status: run.status, phase: owner.phase, leaseExpiresAt: owner.leaseExpiresAt })
      .toEqual({ status: "running", phase: "workspace_finalizing", leaseExpiresAt: f.leaseExpiresAt });
  }, 60_000);


  // Phase 2: the accepted-result lease settles on the shared ownership path
  // (proveOwnerGone + registry settle), never by lease age.
  const legacyProofs = async (f: Awaited<ReturnType<typeof seedAcceptedResult>>) => f.db.select({ id: activityLog.id })
    .from(activityLog).where(and(eq(activityLog.action, "legacy_host_unknown_dead_pid_proof"), eq(activityLog.runId, f.runId)));

  it("finalizes a result leased to a dead controller stamped with this PID space, without the legacy fallback", async () => {
    const f = await seedAcceptedResult("ACCEPTED-STAMPED-DEAD", (runner) => `${runner}:${randomUUID()}`);
    await killedController(f, deadController(currentProcessSpaceHash()));
    const { run, owner } = await restart(f);
    expect({ status: run.status, phase: owner.phase }).toEqual({ status: "succeeded", phase: "committed" });
    expect(await legacyProofs(f)).toHaveLength(0);
  }, 90_000);

  it("keeps an accepted Native result without a recorded PID space out of the generic single-host fallback", async () => {
    const f = await seedAcceptedResult("ACCEPTED-LEGACY-DEAD", (runner) => `${runner}:${randomUUID()}`);
    await killedController(f, deadController(null));
    const { run, owner } = await restart(f);
    expect({ status: run.status, phase: owner.phase, leaseExpiresAt: owner.leaseExpiresAt })
      .toEqual({ status: "running", phase: "workspace_finalizing", leaseExpiresAt: f.leaseExpiresAt });
    expect(await legacyProofs(f)).toHaveLength(0);
    expect(await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId)))
      .toEqual([expect.objectContaining({ cause: "native_controller_host_unverified", status: "active" })]);
  }, 90_000);

  it("keeps a result leased to a dead PID recorded in another PID space: another host is never proof", async () => {
    const f = await seedAcceptedResult("ACCEPTED-FOREIGN-SPACE", (runner) => `${runner}:${randomUUID()}`);
    await killedController(f, deadController("another-pid-space"));
    const { run, owner } = await restart(f);
    expect({ status: run.status, phase: owner.phase, leaseExpiresAt: owner.leaseExpiresAt })
      .toEqual({ status: "running", phase: "workspace_finalizing", leaseExpiresAt: f.leaseExpiresAt });
  }, 60_000);

  it("keeps an unrecorded-host lease on an ephemeral server and asks the board to confirm the stop", async () => {
    const f = await seedAcceptedResult("ACCEPTED-LEGACY-EPHEMERAL", (runner) => `${runner}:${randomUUID()}`);
    await killedController(f, deadController(null));
    vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true");
    try {
      const report = await runOwnershipReconciliationPass(f.db, { kinds: acceptedRunKinds(f), state: createOwnershipReportState() });
      expect(report.kinds.find(kind => kind.kind === "native_accepted_result_lease"))
        .toMatchObject({ settled: 0, reasons: { process_space_unrecorded: 1 } });
    } finally { vi.unstubAllEnvs(); }
    const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    expect(owner.leaseExpiresAt).toEqual(f.leaseExpiresAt);
    const actions = await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(actions.map(action => [action.cause, action.ownerType, action.status]))
      .toEqual([["native_controller_host_unverified", "board", "active"]]);
  }, 60_000);

  it("finalizes the accepted result after the board confirms its actual unrecorded-controller action", async () => {
    const f = await seedAcceptedResult("ACCEPTED-OPERATOR-ATTESTED", (runner) => `${runner}:${randomUUID()}`);
    await killedController(f, deadController(null));
    vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true");
    try {
      const [before] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      const report = await runOwnershipReconciliationPass(f.db, { kinds: acceptedRunKinds(f), state: createOwnershipReportState() });
      expect(report.kinds.find(kind => kind.kind === "native_accepted_result_lease"))
        .toMatchObject({ settled: 0, reasons: { process_space_unrecorded: 1 } });
      const [action] = await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
      expect(action).toMatchObject({ cause: "native_controller_host_unverified", status: "active" });
      await expect(confirmNativeControllerStopped({ db: f.db, companyId: fixture.current.companyId,
        issueId: f.issueId, runId: f.runId, actionId: action.id, actorId: "board-user",
        stopEvidence: "The original server container is stopped; the accepted provider result is retained." }))
        .resolves.toEqual({ runId: f.runId, status: "queued" });
      const [attested] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      expect(attested).toMatchObject({ phase: before.phase, resultId: before.resultId, leaseOwner: before.leaseOwner,
        leaseExpiresAt: before.leaseExpiresAt, controllerGeneration: before.controllerGeneration,
        attempt: before.attempt, controllerHostHash: "operator_attested" });
      expect(await f.db.select().from(issueRecoveryActions).where(and(eq(issueRecoveryActions.sourceIssueId, f.issueId),
        eq(issueRecoveryActions.status, "active")))).toEqual([]);
      const { run, owner } = await restart(f);
      expect({ status: run.status, phase: owner.phase, resultId: owner.resultId })
        .toEqual({ status: "succeeded", phase: "committed", resultId: before.resultId });
      const second = await restart(f);
      expect(second.owner.resultId).toBe(before.resultId);
      expect(await f.db.select({ id: nativeRunResults.id }).from(nativeRunResults)
        .where(eq(nativeRunResults.runId, f.runId))).toHaveLength(1);
      expect(await f.db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.nativeIssueId, f.issueId))).toHaveLength(1);
      expect((await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, action.id)))[0])
        .toMatchObject({ status: "resolved", outcome: "restored" });
    } finally { vi.unstubAllEnvs(); }
  }, 90_000);

  it("settles a dead controller's result lease in the reconciler pass when restart recovery missed it", async () => {
    // Crash point: the controller died after the result was accepted and the
    // lease written, and this boot's restart sweep did not see it (it started
    // before the row, or failed). The next reconciler pass settles it.
    const f = await seedAcceptedResult("ACCEPTED-RECONCILER-PASS", (runner) => `${runner}:${randomUUID()}`);
    await killedController(f, deadController(currentProcessSpaceHash()));
    const readOnly = await runOwnershipReconciliationPass(f.db, { kinds: acceptedRunKinds(f), state: createOwnershipReportState(), record: false });
    expect(readOnly.kinds.find(kind => kind.kind === "native_accepted_result_lease"))
      .toMatchObject({ settled: 0, verdicts: { gone: 1 } });
    const [held] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    expect(held.leaseExpiresAt).toEqual(f.leaseExpiresAt);
    const state = createOwnershipReportState();
    const first = await runOwnershipReconciliationPass(f.db, { kinds: acceptedRunKinds(f), state });
    expect(first.kinds.find(kind => kind.kind === "native_accepted_result_lease")).toMatchObject({ settled: 1 });
    const [released] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    expect(released.leaseExpiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
    // Settled records are no longer in progress, so rule I2 never fires.
    const second = await runOwnershipReconciliationPass(f.db, { kinds: acceptedRunKinds(f), state });
    expect(second.violations.filter(violation => violation.kind === "native_accepted_result_lease")).toEqual([]);
  }, 60_000);

  it("hands a run awaiting evidence to restart recovery once the reconciler proves its controller gone (crash mid-overlap)", async () => {
    // A crashed old server's run was classified by the new server's startup pass while the
    // old server lived, so no restart re-check was scheduled for it. Only the reconciler
    // sees the controller die; it must hand the run to restart recovery on the live server.
    const f = await seedRecoverableRun("AWAITING-CRASHED-CONTROLLER");
    await f.db.update(nativeRunFinalizations).set({ recoveryState: "awaiting_evidence",
      leaseOwner: `old-controller:${randomUUID()}`, leaseExpiresAt: new Date(Date.now() + 15 * 60_000),
      controllerBootId: randomUUID(), controllerPid: 2_000_000_001, controllerHostHash: currentProcessSpaceHash(),
      controllerProcessStartedAt: new Date(Date.now() - 60_000) }).where(eq(nativeRunFinalizations.runId, f.runId));
    const kind = OWNABLE_KINDS.find(candidate => candidate.id === "native_awaiting_evidence")!;
    const kinds = [{ ...kind, listInProgress: async (db: typeof f.db) => ({ records: await kind.listForRuns!(db, [f.runId]), truncated: false }) }];
    const recheck = vi.fn(async () => undefined);
    const unregister = registerNativeRestartRecheck(recheck);
    const original = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === 2_000_000_001 && signal === 0) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      return original(pid, signal);
    });
    try {
      const state = createOwnershipReportState();
      const first = await runOwnershipReconciliationPass(f.db, { kinds, state });
      expect(first.kinds[0]).toMatchObject({ verdicts: { gone: 1 } });
      expect(recheck).toHaveBeenCalledWith([f.runId]);
      // The next 30 s pass does not hand it over again; restart recovery schedules its own re-checks.
      await runOwnershipReconciliationPass(f.db, { kinds, state });
      expect(recheck).toHaveBeenCalledTimes(1);
    } finally { kill.mockRestore(); unregister(); }
  }, 60_000);

  it("keeps a live earlier-boot controller's result lease in the reconciler pass", async () => {
    const f = await seedAcceptedResult("ACCEPTED-RECONCILER-LIVE", (runner) => `${runner}:${randomUUID()}`);
    const self = await currentNativeControllerIdentity();
    await killedController(f, { bootId: randomUUID(), pid: process.pid, processStartedAt: self.processStartedAt,
      hostHash: currentProcessSpaceHash() });
    const report = await runOwnershipReconciliationPass(f.db, { kinds: acceptedRunKinds(f), state: createOwnershipReportState() });
    expect(report.kinds.find(kind => kind.kind === "native_accepted_result_lease"))
      .toMatchObject({ settled: 0, verdicts: { alive: 1 } });
    const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    expect(owner.leaseExpiresAt).toEqual(f.leaseExpiresAt);
  }, 60_000);

  it("drops an expired executor lease from the kind and asks the board nothing for it", async () => {
    const f = await seedAcceptedResult("ACCEPTED-EXPIRED-LEGACY", (runner) => `${runner}:${randomUUID()}`);
    await killedController(f, deadController(null));
    await f.db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true");
    try {
      const kind = OWNABLE_KINDS.find(candidate => candidate.id === "native_accepted_result_lease")!;
      expect(await kind.listForRuns!(f.db, [f.runId])).toEqual([]);
      await runOwnershipReconciliationPass(f.db, { kinds: acceptedRunKinds(f), state: createOwnershipReportState() });
    } finally { vi.unstubAllEnvs(); }
    expect(await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId))).toEqual([]);
  }, 60_000);

  it("lists a requested run's lease directly, so a run-scoped settle never misses it", async () => {
    const f = await seedAcceptedResult("ACCEPTED-RUN-SCOPED", (runner) => `${runner}:${randomUUID()}`);
    await killedController(f, deadController(currentProcessSpaceHash()));
    const kind = OWNABLE_KINDS.find(candidate => candidate.id === "native_accepted_result_lease")!;
    expect((await kind.listForRuns!(f.db, [f.runId, randomUUID()])).map(record => record.runId)).toEqual([f.runId]);
    const settled = await settleOwnableKind(f.db, "native_accepted_result_lease", { runIds: [f.runId] });
    expect(settled.map(record => record.runId)).toEqual([f.runId]);
  }, 60_000);

  it("settles a result lease whose live controller dies after the worker went quiet, with no signal", async () => {
    // The set stays unchanged across passes, so only the settle watch keeps a
    // re-check due. The controller then dies without writing anything.
    const f = await seedAcceptedResult("ACCEPTED-DIES-AFTER-QUIET", (runner) => `${runner}:${randomUUID()}`);
    const self = await currentNativeControllerIdentity();
    const liveBoot = randomUUID();
    await killedController(f, { bootId: liveBoot, pid: process.pid, processStartedAt: self.processStartedAt,
      hostHash: currentProcessSpaceHash() });
    const reports: OwnershipReport[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: f.db, canRun: () => true, onError: () => undefined });
    const worker = registerOwnershipReconciliationWork(f.db, coordinator, () => true, { onReport: report => reports.push(report) });
    try {
      await worker.ready;
      await expect.poll(() => reports.length, { timeout: 70_000, interval: 250 }).toBeGreaterThanOrEqual(2);
      const lease = (report: OwnershipReport) => report.kinds.find(kind => kind.kind === "native_accepted_result_lease")!;
      expect(lease(reports[1]!)).toMatchObject({ settled: 0, verdicts: { alive: expect.any(Number) } });
      expect(reports[1]!.settleWatch).toBeGreaterThan(0);
      // Gone quiet would mean no deadline; the watch keeps one due.
      expect(coordinator.nextWakeAt()).not.toBeNull();
      await killedController(f, deadController(currentProcessSpaceHash()));
      await expect.poll(async () => {
        const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
        return owner.leaseExpiresAt!.getTime() <= Date.now();
      }, { timeout: 70_000, interval: 500 }).toBe(true);
    } finally {
      await coordinator.stop();
    }
  }, 180_000);

  it("keeps an idle issue's grace deadline while only the settle watch is due", async () => {
    // Rule I7: an in-progress issue with no next action becomes checkable when
    // its grace window ends. While a live result-lease owner keeps the worker
    // on light re-checks, that deadline must still trigger a full pass.
    const f = await seedAcceptedResult("ACCEPTED-WATCH-WITH-GRACE", (runner) => `${runner}:${randomUUID()}`);
    const self = await currentNativeControllerIdentity();
    await killedController(f, { bootId: randomUUID(), pid: process.pid, processStartedAt: self.processStartedAt,
      hostHash: currentProcessSpaceHash() });
    // Grace (5 min) ends about 50 s from now: after the worker turns watch-only.
    await f.db.insert(issues).values({ id: randomUUID(), companyId: fixture.current.companyId, title: "Idle in progress",
      status: "in_progress", assigneeAgentId: fixture.current.agentId, updatedAt: new Date(Date.now() - 5 * 60_000 + 50_000) });
    const reports: OwnershipReport[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: f.db, canRun: () => true, onError: () => undefined });
    const worker = registerOwnershipReconciliationWork(f.db, coordinator, () => true, { onReport: report => reports.push(report) });
    try {
      await worker.ready;
      await expect.poll(() => reports.length, { timeout: 70_000, interval: 250 }).toBeGreaterThanOrEqual(2);
      expect(reports[1]!.settleWatch).toBeGreaterThan(0);
      // The third pass is due by the grace deadline, so it is a full pass.
      await expect.poll(() => reports.length, { timeout: 70_000, interval: 250 }).toBeGreaterThanOrEqual(3);
    } finally {
      await coordinator.stop();
    }
  }, 180_000);

  // Phase 2: the token-only finalizer and cleanup leases record their holder
  // process (`lease_holder`, bound to the token) and settle on the shared
  // ownership path when it is proven gone, never by lease age.
  type Holder = { bootId: string; pid: number; hostHash: string; processStartedAt: string | null };
  const deadHolder = (hostHash = currentProcessSpaceHash()): Holder => ({ bootId: randomUUID(), pid: 2_000_000_001,
    hostHash, processStartedAt: new Date(Date.now() - 60_000).toISOString() });
  async function heldBy(f: Awaited<ReturnType<typeof seedAcceptedResult>>, holder: Holder, token?: string) {
    const [row] = await f.db.select({ leaseOwner: nativeRunFinalizations.leaseOwner }).from(nativeRunFinalizations)
      .where(eq(nativeRunFinalizations.runId, f.runId));
    await f.db.update(nativeRunFinalizations).set({ leaseHolder: { token: token ?? row.leaseOwner, ...holder } })
      .where(eq(nativeRunFinalizations.runId, f.runId));
  }
  const tokenKindId = (prefix: string) => prefix === "native-finalizer" ? "native_finalizer_lease" : "native_cleanup_lease";
  /** This run's record of the kind and its proof (the fixture database is shared across cases). */
  async function proofOf(f: Awaited<ReturnType<typeof seedAcceptedResult>>, prefix: string) {
    const kind = OWNABLE_KINDS.find(candidate => candidate.id === tokenKindId(prefix))!;
    const records = await kind.listForRuns!(f.db, [f.runId]);
    if (!records.length) return null;
    const owner = records[0]!.owner;
    if (owner.kind === "process") return { owner: owner.kind, ...await proveOwnerGone(owner.stamp) };
    if (owner.kind === "fence") return { owner: owner.kind, ...await proveOwnerGone(owner.stamp, owner.fence) };
    return { owner: owner.kind };
  }
  async function leaseOf(f: Awaited<ReturnType<typeof seedAcceptedResult>>) {
    const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    return owner;
  }

  it("finalizes promptly when a hard kill left the finalizer lease to its dead holder, and stamps the next holder", async () => {
    // Crash point: the finalizer claimed the accepted result (lease written)
    // and the server was killed before it committed. The 5-minute lease must
    // not hold the run `running`; the next boot proves the holder gone.
    const f = await seedAcceptedResult("FINALIZER-THEN-SIGKILL", () => `native-finalizer:${randomUUID()}`);
    await heldBy(f, deadHolder());
    // A claim wakes the ownership worker, which may have gone quiet, so it
    // watches the new holder.
    const ownershipWakes: string[] = [];
    const stop = subscribeDatabaseWork(f.db, DELIVERY_QUEUES.ownershipInvariantReport, (event, hints) => {
      if (event === "settled") ownershipWakes.push(...(hints ?? []));
    });
    const { run, owner } = await restart(f).finally(stop);
    expect(ownershipWakes.some(hint => hint.includes(f.runId))).toBe(true);
    expect({ status: run.status, phase: owner.phase }).toEqual({ status: "succeeded", phase: "committed" });
    // This boot's own finalizer claim recorded itself as the holder of its token,
    // without rewriting the executor's controller identity.
    expect(owner.leaseHolder).toMatchObject({ token: expect.stringMatching(/^native-finalizer:/),
      bootId: currentControllerBootId(), pid: process.pid, hostHash: currentProcessSpaceHash() });
    expect(owner.controllerPid).toBe((await currentNativeControllerIdentity()).pid);
  }, 90_000);

  it.each(["native-finalizer", "native-cleanup"])("settles a dead %s holder in the reconciler pass, never in a read-only pass", async (prefix) => {
    const f = await seedAcceptedResult(`TOKEN-PASS-${prefix}`, () => `${prefix}:${randomUUID()}`);
    await heldBy(f, deadHolder());
    expect(await proofOf(f, prefix)).toEqual({ owner: "process", verdict: "gone", reason: "pid_dead" });
    await runOwnershipReconciliationPass(f.db, { state: createOwnershipReportState(), record: false });
    expect((await leaseOf(f)).leaseExpiresAt).toEqual(f.leaseExpiresAt);
    const pass = await runOwnershipReconciliationPass(f.db, { state: createOwnershipReportState() });
    expect(pass.kinds.find(kind => kind.kind === tokenKindId(prefix))!.settled).toBeGreaterThanOrEqual(1);
    const released = await leaseOf(f);
    expect(released.leaseExpiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
    // Ownership only: the accepted result and its workspace work are untouched.
    expect({ phase: released.phase, resultId: released.resultId }).toEqual({ phase: "workspace_finalizing",
      resultId: expect.any(String) });
    // An expired lease is free for the next claim and no longer in progress.
    expect(await proofOf(f, prefix)).toBeNull();
  }, 60_000);

  it.each([
    { label: "live earlier-boot holder", proof: { verdict: "alive", reason: "pid_alive" }, holder: async (): Promise<Holder> => ({ bootId: randomUUID(),
      pid: process.pid, hostHash: currentProcessSpaceHash(),
      processStartedAt: (await currentNativeControllerIdentity()).processStartedAt.toISOString() }) },
    { label: "current boot", proof: { verdict: "alive", reason: "current_process" }, holder: async (): Promise<Holder> => ({ bootId: currentControllerBootId(),
      pid: process.pid, hostHash: currentProcessSpaceHash(), processStartedAt: null }) },
    { label: "dead PID in another PID space", proof: { verdict: "unprovable", reason: "different_process_space" }, holder: async () => deadHolder("another-pid-space") },
  ])("keeps a finalizer lease held by a $label", async ({ holder, proof }) => {
    const f = await seedAcceptedResult(`FINALIZER-KEPT-${randomUUID()}`, () => `native-finalizer:${randomUUID()}`);
    await heldBy(f, await holder());
    expect(await proofOf(f, "native-finalizer")).toEqual({ owner: "process", ...proof });
    await runOwnershipReconciliationPass(f.db, { state: createOwnershipReportState() });
    await restart(f);
    expect((await leaseOf(f)).leaseExpiresAt).toEqual(f.leaseExpiresAt);
  }, 60_000);

  it("never lets a later lease inherit an earlier holder, and keeps holderless leases of the previous release", async () => {
    // A holder written for another token names nobody; a row saved by the
    // previous release has none. Both stay token fences until expiry, also on
    // an ephemeral server.
    const f = await seedAcceptedResult("FINALIZER-STALE-HOLDER", () => `native-finalizer:${randomUUID()}`);
    await heldBy(f, deadHolder(), `native-finalizer:${randomUUID()}`);
    const legacy = await seedAcceptedResult("FINALIZER-PREVIOUS-RELEASE", () => `native-finalizer:${randomUUID()}`);
    vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true");
    try {
      for (const row of [f, legacy]) {
        expect(await proofOf(row, "native-finalizer")).toEqual({ owner: "fence", verdict: "alive", reason: "fence_held" });
      }
      await runOwnershipReconciliationPass(f.db, { state: createOwnershipReportState() });
    } finally { vi.unstubAllEnvs(); }
    await restart(f);
    expect((await leaseOf(f)).leaseExpiresAt).toEqual(f.leaseExpiresAt);
    expect((await leaseOf(legacy)).leaseExpiresAt).toEqual(legacy.leaseExpiresAt);
  }, 90_000);

  it("settles only the exact lease it proved: a takeover after the proof is kept", async () => {
    const f = await seedAcceptedResult("FINALIZER-TAKEN-OVER", () => `native-finalizer:${randomUUID()}`);
    await heldBy(f, deadHolder());
    const kind = OWNABLE_KINDS.find(candidate => candidate.id === "native_finalizer_lease")!;
    const [record] = await kind.listForRuns!(f.db, [f.runId]);
    const successor = `native-finalizer:${randomUUID()}`;
    await f.db.update(nativeRunFinalizations).set({ leaseOwner: successor,
      leaseHolder: { token: successor, ...deadHolder() } }).where(eq(nativeRunFinalizations.runId, f.runId));
    const outcome = await kind.settle!(f.db, record!, { now: new Date(), proof: { verdict: "gone", reason: "pid_dead" } });
    expect(outcome).toEqual({ settled: false, reason: "owner_changed_since_proof" });
    expect((await leaseOf(f)).leaseExpiresAt).toEqual(f.leaseExpiresAt);
  }, 60_000);

  it.each([
    { settledBy: "lease release", signalled: true, startWithinMs: 5_000 },
    { settledBy: "unsignalled write", signalled: false, startWithinMs: 75_000 },
  ])("starts a continuation that queued behind its predecessor's sandbox release after a graceful restart ($settledBy)", async ({ settledBy, signalled, startWithinMs }) => {
    const f = await seedRecoverableRun(`ACCEPTED-CONTINUE-THEN-SIGTERM-${settledBy}`, true);
    const [contract] = await f.db.select().from(completionContracts).where(eq(completionContracts.issueId, f.issueId));
    await f.db.update(heartbeatRuns).set({ completionContractId: contract.id,
      completionContractSha256: contract.canonicalSha256 }).where(eq(heartbeatRuns.id, f.runId));
    const controller = await currentNativeControllerIdentity();
    await f.db.update(nativeRunFinalizations).set({
      leaseOwner: `${f.native.runnerInstanceId}:${randomUUID()}`, leaseExpiresAt: new Date(Date.now() + 20 * 60_000),
      controllerBootId: controller.bootId, controllerHostHash: (await controllerProcess.currentControllerProcess()).hostHash,
      controllerPid: controller.pid, controllerProcessStartedAt: controller.processStartedAt, controllerGeneration: 1,
    }).where(eq(nativeRunFinalizations.runId, f.runId));
    const [prepared] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const identity = { companyId: fixture.current.companyId, issueId: f.issueId, runId: f.runId,
      agentId: prepared.agentId, sessionId: prepared.nativeSessionId! };
    const port = new PaperclipControlPlanePort(f.db, { ...identity, completionContractId: prepared.completionContractId!,
      completionContractSha256: prepared.completionContractSha256!, sourceInstanceId: prepared.runnerInstanceId!,
      controlPlaneSourceInstanceId: "continue-after-restart-control" });
    await port.openRun({ ...CONTROL_PLANE_CONFORMANCE_OPEN, identity, sourceInstanceId: prepared.runnerInstanceId! });
    const { revision, criterionIds } = f.native.completionContract;
    await port.completeRun({
      result: { ...CONTROL_PLANE_CONFORMANCE_RESULT, reportedWorkDisposition: "yielded",
        continuation: { kind: "same_agent", summary: "Continue with phase two.", idempotencyKey: `continue-${f.runId}` },
        completionClaim: { ...CONTROL_PLANE_CONFORMANCE_RESULT.completionClaim, contractRevision: revision,
          criteria: criterionIds.map((criterionId) => ({ criterionId, status: "satisfied" as const, evidenceRefs: ["event:2"] })) } },
      terminal: { ...CONTROL_PLANE_CONFORMANCE_TERMINAL, reportedWorkDisposition: "yielded" },
      callerResultId: "continue-after-restart-result",
    });
    await f.db.insert(workspaceOperations).values({ companyId: fixture.current.companyId, issueId: f.issueId,
      heartbeatRunId: f.runId, phase: "workspace_finalize", status: "running", cwd: fixture.current.runtimeRoot });
    const [environment] = await f.db.insert(environments).values({
      name: `Warm sandbox ${settledBy}`, driver: "sandbox", config: { provider: "daytona", reuseLease: true } }).returning();
    const [warmLease] = await f.db.insert(environmentLeases).values({ environmentId: environment!.id,
      companyId: fixture.current.companyId, issueId: f.issueId, heartbeatRunId: f.runId, status: "active",
      leasePolicy: "reuse_by_environment", provider: "daytona", providerLeaseId: `sandbox-${randomUUID()}` }).returning();

    await heartbeatService(f.db).drainRunningRunsForShutdown("SIGTERM", new Date(), [f.runId]);
    const providerDispatch = vi.fn(() => { throw new Error("the continuation does not reach a provider here"); });
    const next = heartbeatService(f.db, { nativeSessionBackendFactory: providerDispatch });
    try {
      await next.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      await reconcileNativeFinalizations(f.db, [f.runId]);
      await next.dispatchPendingNativeStatusWakeups();
    } finally { await next.drainActiveRunExecutions(); }
    const successors = () => f.db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.agentId, prepared.agentId), eq(heartbeatRuns.retryOfRunId, f.runId)));
    const [queued] = await successors();
    expect(queued).toMatchObject({ status: "queued", startedAt: null });
    expect((await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0]?.status).toBe("succeeded");

    if (!signalled) await f.db.update(heartbeatRuns).set({ createdAt: new Date(Date.now() - 2 * 60_000) })
      .where(eq(heartbeatRuns.id, queued!.id));
    const coordinator = createDeliveryWorkCoordinator({ owner: f.db, canRun: () => true, onError: () => undefined });
    const later = heartbeatService(f.db, { nativeSessionBackendFactory: providerDispatch });
    try {
      await later.registerRunDispatchWork(coordinator, () => true).ready;
      expect((await successors())[0]?.status).toBe("queued");
      const settledAt = Date.now();
      if (signalled) await environmentService(f.db).releaseLease(warmLease!.id, "retained", { cleanupStatus: "success" });
      else await f.db.update(environmentLeases).set({ status: "retained", cleanupStatus: "success" })
        .where(eq(environmentLeases.id, warmLease!.id));
      await expect.poll(async () => (await successors())[0]?.startedAt ?? null, { timeout: startWithinMs, interval: 250 })
        .not.toBeNull();
      expect(Date.now() - settledAt).toBeLessThan(startWithinMs);
    } finally { await coordinator.stop(); await later.drainActiveRunExecutions(); }
  }, 150_000);
});
