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

describeEmbeddedPostgres("heartbeat native recovery interrupted by graceful shutdown (part 2)", () => {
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

  describe("restart claim process-space authority", () => {
    const priorPid = 2_000_000_001;
    async function seedClaim(label: string, expires: "live" | "expired", hash: string | null, isolatedAgent = false) {
      const f = await seedRecoverableRun(label, isolatedAgent);
      await f.db.update(nativeRunFinalizations).set({
        leaseOwner: `old-controller:${randomUUID()}`, leaseExpiresAt: new Date(Date.now() + (expires === "live" ? 1_200_000 : -1_000)),
        controllerBootId: randomUUID(), controllerHostHash: hash, controllerPid: priorPid,
        controllerProcessStartedAt: new Date(Date.now() - 60_000), controllerGeneration: 1,
      }).where(eq(nativeRunFinalizations.runId, f.runId));
      return f;
    }
    function observeOwnerPid(alive = false) {
      const original = process.kill.bind(process);
      const observed: number[] = [];
      const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid === priorPid && signal === 0) {
          observed.push(pid);
          if (alive) return true;
          throw Object.assign(new Error("controlled recorded owner absent in this PID space"), { code: "ESRCH" });
        }
        return original(pid, signal);
      });
      return { observed, restore: () => spy.mockRestore() };
    }
    it.each([
      { mode: "null", expires: "live" }, { mode: "foreign", expires: "live" },
      { mode: "unknown-current", expires: "live" }, { mode: "foreign", expires: "expired" },
    ] as const)("holds $mode $expires local restart claim without an owner PID probe", async ({ mode, expires }) => {
      const actual = await controllerProcess.currentControllerProcess();
      expect(actual.hostHash).not.toBe("unknown");
      const f = await seedClaim(`CLAIM-SPACE-${mode}-${expires}`, expires,
        mode === "null" ? null : mode === "foreign" ? `foreign:${actual.hostHash}` : actual.hostHash);
      const [before] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      expect(before.resultId).toBeNull();
      const unknown = mode === "unknown-current" ? vi.spyOn(controllerProcess, "currentProcessSpaceHash")
        .mockReturnValue("unknown") : null;
      const probe = observeOwnerPid();
      const onClaim = vi.fn();
      try {
        const dispositions = await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId], onClaim });
        expect(probe.observed).toEqual([]);
        // Only a lapsed lease starts the bounded wait that ends the run.
        expect(dispositions).toEqual([{ kind: "awaiting_evidence", runId: f.runId, reason: "controller_process_space_unverified",
          // Every wait is rechecked; only a lapsed lease starts the bounded end.
          retryAt: expect.any(Date) }]);
        expect(onClaim).not.toHaveBeenCalled();
        const [after] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
        expect(after).toMatchObject({ leaseOwner: before.leaseOwner, leaseExpiresAt: before.leaseExpiresAt,
          controllerBootId: before.controllerBootId, controllerPid: before.controllerPid, controllerHostHash: before.controllerHostHash,
          controllerGeneration: before.controllerGeneration, attempt: before.attempt, phase: before.phase, resultId: null });
        expect((await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0].status).toBe("running");
        expect(await f.db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, f.runId))).toEqual([]);
      } finally { probe.restore(); unknown?.mockRestore(); }
    }, 60_000);

    it("ends an unverifiable run on the first look once its controller's lease lapsed longer ago than the bound", async () => {
      // A successor that boots (or first scans) minutes after the old server left
      // must not restart the 2-minute wait from its own first observation.
      const f = await seedClaim("CLAIM-SPACE-LAPSED-LONG-AGO", "expired", "foreign-process-space");
      await f.db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(Date.now() - 3 * 60_000) })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      const probe = observeOwnerPid(), onClaim = vi.fn();
      try {
        const dispositions = await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId], onClaim });
        expect(dispositions).toEqual([{ kind: "blocked", runId: f.runId, reason: "controller_process_space_unverified" }]);
        expect(probe.observed).toEqual([]);
        expect(onClaim).not.toHaveBeenCalled();
        expect((await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0])
          .toMatchObject({ status: "failed", errorCode: "native_restart_recovery_blocked" });
      } finally { probe.restore(); }
    }, 60_000);

    it("ends at once a run whose controller boot is fenced, even with its 20-minute claim lease unexpired (N1)", async () => {
      // N1 cell: old server SIGKILLed mid-overlap at 22:09:31; its boot was fenced at 22:13:02, and the
      // run still waited a further 2 minutes from that first look. A fenced boot already outlived its lease.
      const f = await seedClaim("CLAIM-SPACE-FENCED-BOOT", "live", "foreign-process-space");
      const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      await f.db.insert(controllerInstances).values({ bootId: owner!.controllerBootId!, processSpace: "foreign-process-space",
        pid: priorPid, leaseExpiresAt: new Date(Date.now() - 3 * 60_000), fencedAt: new Date(Date.now() - 10_000) });
      registerControllerInstanceDb(f.db);
      const probe = observeOwnerPid();
      try {
        expect(await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId], onClaim: vi.fn() }))
          .toEqual([{ kind: "blocked", runId: f.runId, reason: "controller_process_space_unverified" }]);
      } finally { probe.restore(); resetControllerInstanceLeaseForTests(); }
    }, 60_000);

    it("keeps waiting for a controller whose boot is still live, whatever the run's own lease says", async () => {
      const f = await seedClaim("CLAIM-SPACE-LIVE-BOOT", "expired", "foreign-process-space");
      const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      await f.db.insert(controllerInstances).values({ bootId: owner!.controllerBootId!, processSpace: "foreign-process-space",
        pid: priorPid, leaseExpiresAt: new Date(Date.now() + 60_000) });
      registerControllerInstanceDb(f.db);
      const probe = observeOwnerPid();
      try {
        expect(await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId], onClaim: vi.fn() }))
          .toMatchObject([{ kind: "awaiting_evidence", runId: f.runId }]);
        expect((await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0].status).toBe("running");
      } finally { probe.restore(); resetControllerInstanceLeaseForTests(); }
    }, 60_000);

    it("never moves the owner's last sign of life when a successor records its wait (fence time unchanged)", async () => {
      // N1: the successor's awaiting-evidence write bumped updated_at, which the prover reads as the dead
      // owner's last write, and the fence slipped from about 2 minutes to 3.5 after the crash.
      const f = await seedClaim("CLAIM-SPACE-OWNER-TOUCH", "expired", "foreign-process-space");
      const ownerLastWrite = new Date(Date.now() - 5 * 60_000);
      await f.db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(Date.now() - 60_000), updatedAt: ownerLastWrite })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      const probe = observeOwnerPid();
      try {
        expect(await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId], onClaim: vi.fn() }))
          .toMatchObject([{ kind: "awaiting_evidence", reason: "controller_process_space_unverified" }]);
        const [after] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
        expect(after!.recoveryState).toBe("awaiting_evidence");
        expect(after!.updatedAt.getTime()).toBe(ownerLastWrite.getTime());
      } finally { probe.restore(); }
    }, 60_000);

    it("schedules the recheck for the end of the bound measured from the lease lapse", async () => {
      const f = await seedClaim("CLAIM-SPACE-LAPSED-RECENTLY", "expired", "foreign-process-space");
      const lapsedAt = Date.now() - 30_000;
      await f.db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(lapsedAt) }).where(eq(nativeRunFinalizations.runId, f.runId));
      const probe = observeOwnerPid();
      try {
        const [disposition] = await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId], onClaim: vi.fn() });
        expect(disposition).toMatchObject({ kind: "awaiting_evidence", reason: "controller_process_space_unverified" });
        const retryAt = (disposition as { retryAt: Date }).retryAt.getTime();
        expect(Math.abs(retryAt - (lapsedAt + 2 * 60_000))).toBeLessThan(5_000);
      } finally { probe.restore(); }
    }, 60_000);

    it("keeps a real controller-only attestation from authorizing an in-flight claim", async () => {
      const f = await seedClaim("CLAIM-CONTROLLER-ONLY", "expired", "foreign-process-space");
      const [before] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      await requestNativeControllerStopConfirmation(f.db, before);
      const [action] = await f.db.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.sourceIssueId, f.issueId), eq(issueRecoveryActions.status, "active")));
      expect(action.cause).toBe("native_controller_host_unverified");
      await expect(confirmNativeControllerStopped({ db: f.db, companyId: fixture.current.companyId,
        issueId: f.issueId, runId: f.runId, actionId: action.id, actorId: "board-user",
        stopEvidence: "The original controller stopped; provider effects have not been contained." }))
        .resolves.toEqual({ runId: f.runId, status: "queued" });
      const probe = observeOwnerPid(), onClaim = vi.fn();
      try {
        expect(await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId], onClaim }))
          .toEqual([{ kind: "awaiting_evidence", runId: f.runId, reason: "controller_process_space_unverified", retryAt: expect.any(Date) }]);
        expect(probe.observed).toEqual([]);
        expect(onClaim).not.toHaveBeenCalled();
        const [after] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
        expect(after).toMatchObject({ leaseOwner: before.leaseOwner, leaseExpiresAt: before.leaseExpiresAt,
          controllerGeneration: before.controllerGeneration, attempt: before.attempt, resultId: null,
          controllerHostHash: "operator_attested" });
        expect((await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0])
          .toMatchObject({ status: "running", resultJson: null });
        expect(await f.db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, f.runId))).toEqual([]);
      } finally { probe.restore(); }
    }, 60_000);

    it.each(["live", "expired"] as const)("claims a same-space dead owner with a %s lease and stamps the pending claim", async expires => {
      const actual = await controllerProcess.currentControllerProcess();
      expect(actual.hostHash).not.toBe("unknown");
      const f = await seedClaim(`CLAIM-LOCAL-${expires}`, expires, actual.hostHash);
      const probe = observeOwnerPid();
      const onClaim = vi.fn();
      try {
        const dispositions = await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId], onClaim });
        expect(probe.observed).toEqual([priorPid]);
        expect(onClaim).toHaveBeenCalledOnce();
        expect(dispositions).toHaveLength(1);
        expect(dispositions[0]).toMatchObject({ runId: f.runId, leaseOwner: expect.any(String) });
        const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
        expect(owner.controllerHostHash).toBe(actual.hostHash);
        expect(owner.controllerPid).toBe(process.pid);
        expect(owner.controllerBootId).toBe((await currentNativeControllerIdentity()).bootId);
        expect(owner.resultId).toBeNull();
        expect(await f.db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, f.runId))).toEqual([]);
      } finally { probe.restore(); }
    }, 60_000);

    it("keeps this boot's actual PID fenced even when its old stamp is NULL", async () => {
      const f = await seedClaim("CLAIM-CURRENT-NULL", "live", null);
      const current = await currentNativeControllerIdentity();
      await f.db.update(nativeRunFinalizations).set({ controllerBootId: current.bootId,
        controllerPid: current.pid, controllerProcessStartedAt: current.processStartedAt })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      const onClaim = vi.fn();
      expect(await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId], onClaim }))
        .toEqual([{ kind: "awaiting_evidence", runId: f.runId, reason: "controller_still_alive",
          // This process's own live lease lapses by itself; recovery looks again then.
          retryAt: expect.any(Date) }]);
      expect(onClaim).not.toHaveBeenCalled();
    }, 60_000);

    it("does not let a same-space expired lease replace a live owner", async () => {
      const actual = await controllerProcess.currentControllerProcess();
      expect(actual.hostHash).not.toBe("unknown");
      const f = await seedClaim("CLAIM-EXPIRED-LIVE", "expired", actual.hostHash);
      // A real current PID and birth keep the original evaluator's live-owner
      // contract; no expiry-only takeover is introduced by the new fence.
      const current = await currentNativeControllerIdentity();
      await f.db.update(nativeRunFinalizations).set({ controllerPid: current.pid,
        controllerProcessStartedAt: current.processStartedAt }).where(eq(nativeRunFinalizations.runId, f.runId));
      const onClaim = vi.fn();
      const dispositions = await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId], onClaim });
      expect(dispositions).toEqual([{ kind: "awaiting_evidence", runId: f.runId, reason: "controller_still_alive", retryAt: expect.any(Date) }]);
      expect(onClaim).not.toHaveBeenCalled();
    }, 60_000);

    async function namespaceHold(label: string, live = false, isolatedAgent = false) {
      const f = await seedClaim(label, live ? "live" : "expired", "foreign-process-space", isolatedAgent);
      const [source] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      if (!source.responsibleUserId) throw new Error("A genuine responsible operator is required");
      await f.db.update(issues).set({ responsibleUserId: source.responsibleUserId }).where(eq(issues.id, f.issueId));
      await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId] });
      const [action] = await f.db.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, fixture.current.companyId), eq(issueRecoveryActions.sourceIssueId, f.issueId),
        eq(issueRecoveryActions.status, "active")));
      const authority = action?.evidence.controllerAuthority;
      if (!authority || typeof authority !== "object" || Array.isArray(authority)
        || !("digest" in authority) || typeof authority.digest !== "string") throw new Error("Expected exact server-owned controller authority");
      return { ...f, action, digest: authority.digest, userId: source.responsibleUserId };
    }
    function boardRoutes(f: Pick<Awaited<ReturnType<typeof namespaceHold>>, "db" | "userId">, actor?: Express.Request["actor"]) {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = actor ?? { type: "board", userId: f.userId, source: "session", companyIds: [fixture.current.companyId],
          memberships: [{ companyId: fixture.current.companyId, membershipRole: "owner", status: "active" }] };
        next();
      });
      app.use("/api", issueRoutes(f.db, createStorageService(createLocalDiskStorageProvider(fixture.current.runtimeRoot))));
      app.use(errorHandler);
      return app;
    }
    const containmentEvidence = "Deployment operator verified the original host controller, provider and tools are stopped; external action outcomes were reviewed.";
    function confirmation(f: Awaited<ReturnType<typeof namespaceHold>>) {
      return { actionId: f.action.id, outcome: "restored", sourceIssueStatus: "in_progress",
        executionReconciliation: { runId: f.runId, controllerStopped: true, providerStopped: true,
          controllerAuthorityDigest: f.digest, actionOutcome: "mixed", outcomeEvidence: containmentEvidence } };
    }

    it("keeps repeated namespace attention idempotent without spending a recovery budget", async () => {
      const f = await namespaceHold("CLAIM-ATTENTION-IDEMPOTENT");
      const [owner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      for (let scan = 0; scan < 3; scan++) await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId] });
      const rows = await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: f.action.id, attemptCount: 0, maxAttempts: null, wakePolicy: null, monitorPolicy: null,
        updatedAt: f.action.updatedAt, lastAttemptAt: f.action.lastAttemptAt });
      expect(JSON.stringify(rows)).not.toContain(owner.leaseOwner!);
      expect(rows[0].fingerprint).toBe(`native-controller-space:${f.runId}:${f.digest}`);
    }, 60_000);

    it("supersedes exact namespace attention after a microsecond renewal without overwriting its history", async () => {
      const f = await namespaceHold("CLAIM-ATTENTION-RENEWAL");
      const [before] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      await f.db.update(nativeRunFinalizations).set({ leaseExpiresAt: sql`${nativeRunFinalizations.leaseExpiresAt} + interval '1 microsecond'` })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      const [renewed] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      expect(renewed.leaseOwner).toBe(before.leaseOwner);
      expect(renewed.leaseExpiresAt).toEqual(before.leaseExpiresAt); // JS drops the changed microsecond.
      await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId] });
      const rows = await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
      expect(rows).toHaveLength(2);
      expect(rows.find(row => row.id === f.action.id)).toMatchObject({ status: "cancelled", evidence: f.action.evidence });
      const current = rows.find(row => row.status === "active");
      expect(current).toMatchObject({ attemptCount: 0, maxAttempts: null, wakePolicy: null, monitorPolicy: null });
      expect(current?.fingerprint).not.toBe(f.action.fingerprint);
    }, 60_000);

    it("does not overwrite an unrelated active recovery identity with namespace attention", async () => {
      const f = await seedClaim("CLAIM-OTHER-ATTENTION", "expired", "foreign-process-space");
      const [prior] = await f.db.insert(issueRecoveryActions).values({ companyId: fixture.current.companyId,
        sourceIssueId: f.issueId, kind: "active_run_watchdog", ownerType: "board", cause: "uncertain_external_action",
        fingerprint: `other:${f.runId}`, evidence: { runId: f.runId, originalEvidence: "keep this exact incident" },
        nextAction: "Review this independent external action first.", attemptCount: 2, maxAttempts: 3 }).returning();
      await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId] });
      expect(await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId))).toEqual([prior]);
    }, 60_000);

    it("rejects a stale dialog after a same-token microsecond-only lease renewal", async () => {
      const f = await namespaceHold("CLAIM-CONTAINMENT-MICROSECOND-CAS");
      await f.db.update(nativeRunFinalizations).set({ leaseExpiresAt: sql`${nativeRunFinalizations.leaseExpiresAt} + interval '1 microsecond'` })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      const response = await request(boardRoutes(f)).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send(confirmation(f));
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.details?.code).toBe("native_controller_containment_stale");
      expect((await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0].status).toBe("running");
      expect((await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.action.id)))[0].status).toBe("active");
    }, 60_000);

    it.each(["token", "boot", "generation", "namespace", "assignee", "renewed-live-lease"] as const)
    ("rejects controller containment after the %s fence changes", async changed => {
      const f = await namespaceHold(`CLAIM-CONTAINMENT-${changed}`);
      if (changed === "assignee") await f.db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId));
      else await f.db.update(nativeRunFinalizations).set(changed === "token" ? { leaseOwner: randomUUID() }
        : changed === "boot" ? { controllerBootId: randomUUID() }
        : changed === "generation" ? { controllerGeneration: sql`${nativeRunFinalizations.controllerGeneration} + 1` }
        : changed === "namespace" ? { controllerHostHash: "replaced-space" } : { leaseExpiresAt: new Date(Date.now() + 60_000) })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      const response = await request(boardRoutes(f)).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send(confirmation(f));
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect((await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0].status).toBe("running");
    }, 60_000);

    it("rejects the old provider-only confirmation for the new controller hold", async () => {
      const f = await namespaceHold("CLAIM-CONTAINMENT-EXPLICIT-CONTROLLER");
      const body = confirmation(f);
      const { controllerStopped: _stopped, controllerAuthorityDigest: _digest, ...providerOnly } = body.executionReconciliation;
      const response = await request(boardRoutes(f)).post(`/api/issues/${f.issueId}/recovery-actions/resolve`)
        .send({ ...body, sourceIssueStatus: "todo", executionReconciliation: providerOnly });
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect((await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId)))[0].leaseOwner).not.toBeNull();
    }, 60_000);

    it("rejects unknown action outcomes instead of turning containment into replay permission", async () => {
      const f = await namespaceHold("CLAIM-CONTAINMENT-UNKNOWN-OUTCOME");
      const body = confirmation(f);
      const response = await request(boardRoutes(f)).post(`/api/issues/${f.issueId}/recovery-actions/resolve`)
        .send({ ...body, executionReconciliation: { ...body.executionReconciliation, actionOutcome: "unknown" } });
      expect(response.status, JSON.stringify(response.body)).toBe(400);
      expect((await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0].status).toBe("running");
    }, 60_000);

    it.each(["native-finalizer", "native-cleanup"] as const)("never uses an executor's PID to claim %s authority", async holder => {
      const actual = await controllerProcess.currentControllerProcess();
      const f = await seedClaim(`CLAIM-NONEXECUTOR-${holder}`, "expired", actual.hostHash);
      await f.db.update(nativeRunFinalizations).set({ leaseOwner: `${holder}:${randomUUID()}` })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      const probe = observeOwnerPid();
      try {
        expect(await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId] }))
          .toEqual([{ kind: "awaiting_evidence", runId: f.runId, reason: "native_finalization_or_cleanup_owner", retryAt: expect.any(Date) }]);
        expect(probe.observed).toEqual([]);
        expect(await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId))).toEqual([]);
      } finally { probe.restore(); }
    }, 60_000);

    it("keeps remote-marked no-checkpoint ownership out of the local containment form", async () => {
      const f = await seedClaim("CLAIM-REMOTE-NO-CHECKPOINT", "expired", "foreign-process-space");
      // The claim route treats any retained remote-workspace field as remote;
      // an incomplete descriptor must never grant a local containment bypass.
      await f.db.update(heartbeatRuns).set({ runnerProfileJson: { ...f.preparedProfile, remoteWorkspace: { state: "prepared" } } })
        .where(eq(heartbeatRuns.id, f.runId));
      const probe = observeOwnerPid();
      try {
        expect(await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId] }))
          .toEqual([{ kind: "awaiting_evidence", runId: f.runId, reason: "remote_controller_process_space_unverified", retryAt: expect.any(Date) }]);
        expect(probe.observed).toEqual([]);
        const [action] = await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
        expect(action.evidence.controllerAuthority).toBeUndefined();
        expect(action.nextAction).toContain("ordinary Stop");
      } finally { probe.restore(); }
    }, 60_000);

    // A controlled provider uses the normal SDK event/result contract. It does
    // not write an accepted result, task status, usage, or finalization directly.
    function retryBackend(db: Awaited<ReturnType<typeof seedRecoverableRun>>["db"], opened: string[]) {
      const factory: NonNullable<HeartbeatServiceOptions["nativeSessionBackendFactory"]> = execution => {
        const capabilities = { resume: true, typedEvents: true, steering: false, interruption: true, structuredResult: true };
        let identity: NativeRunIdentity;
        let sourceInstanceId = "";
        const turnId = randomUUID();
        let begin: () => void = () => {};
        const started = new Promise<void>(resolve => { begin = resolve; });
        const result = { ...CONTROL_PLANE_CONFORMANCE_RESULT, summary: "The explicitly retried task produced this useful completion.",
          completionClaim: { ...CONTROL_PLANE_CONFORMANCE_RESULT.completionClaim,
            contractRevision: execution.completionContract.contract.revision,
            criteria: execution.completionContract.contract.criteria.map(criterion => ({ criterionId: criterion.id,
              status: "satisfied" as const, evidenceRefs: ["event:2"] })) } };
        const session: NativeSession = {
          identity: () => identity, capabilities: async () => capabilities,
          startTurn: async () => { begin(); return { turnId }; },
          async *events() {
            await started;
            const event = (sourceSeq: number, eventType: PrpEvent["eventType"], payload: Record<string, unknown>): PrpEvent => ({
              schema: "paperclip.prp.event.v1", sourceKind: "runner", sourceInstanceId,
              sourceEventId: `${sourceInstanceId}:${sourceSeq}`, sourceSeq, runId: identity.runId,
              normalizedSessionId: identity.sessionId, turnId, schemaVersion: 1, priority: 0,
              emittedAt: new Date().toISOString(), eventType, payload });
            yield event(1, "turn.started", {});
            yield event(2, "item.completed", { kind: "agentMessage", channel: "final", text: result.summary });
            yield event(3, "turn.completed", { status: "completed" });
          },
          result: async () => ({ result, terminal: CONTROL_PLANE_CONFORMANCE_TERMINAL, turnId }),
          snapshot: async () => ({ backendKind: "mock", sessionId: "contained-retry-session", identity,
            providerSessionId: "contained-retry-provider", cursor: null, activeTurnId: null, pendingRuntimeRequests: [], lineage: [] }),
          close: async () => {},
        };
        return { descriptor: async () => {
          const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, execution.binding.runId));
          if (!run.runnerInstanceId) throw new Error("A real admitted runner identity is required");
          sourceInstanceId = run.runnerInstanceId;
          return { kind: "mock", name: "contained-retry", version: "1", capabilities,
            runtimeContextCapabilities: { instructions: "native", skills: "native", mcp: "native" } };
        }, openSession: async input => { identity = input.identity; opened.push(identity.runId); return session; },
          recoverSession: async snapshot => { identity = snapshot.identity; opened.push(identity.runId); return { recovered: true, session }; } };
      };
      return factory;
    }

    async function completeContainedRetry(f: Awaited<ReturnType<typeof namespaceHold>>) {
      const [before] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      const oldClick = await requestTaskRetry({ db: f.db, companyId: fixture.current.companyId, issueId: f.issueId,
        actorId: f.userId, actorSource: "session", observedRunId: f.runId, idempotencyKey: randomUUID() });
      expect(oldClick.accepted).toBe(true);
      const opened: string[] = [];
      const services: ReturnType<typeof heartbeatService>[] = [];
      const actualFactory = heartbeatModule.heartbeatService;
      const factory = vi.spyOn(heartbeatModule, "heartbeatService").mockImplementation((db, options) => {
        const service = actualFactory(db, { ...options, nativeSessionBackendFactory: retryBackend(db, opened) });
        services.push(service); return service;
      });
      try {
        const app = boardRoutes(f);
        const [currentTask] = await f.db.select().from(issues).where(eq(issues.id, f.issueId));
        const response = await request(app).post(`/api/issues/${f.issueId}/recovery-actions/resolve`)
          .send({ ...confirmation(f), sourceIssueStatus: currentTask.status });
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        const [source] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
        expect(source).toMatchObject({ status: "failed", usageJson: before.usageJson, costAccountingPending: before.costAccountingPending });
        const [coordinator] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
        expect(coordinator).toMatchObject({ phase: "terminal_failure", resultId: null, leaseOwner: null,
          failureDetail: { releasedOwner: { actionOutcome: "mixed", outcomeEvidence: containmentEvidence } } });
        const [action] = await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.action.id));
        expect(action.evidence.continuationDelivery).toBe("not_requested");
        expect(action.evidence.executionReconciliation).toMatchObject({ controllerAuthorityDigest: f.digest });
        expect(action.evidence.executionReconciliation).toMatchObject({ controllerStopped: true, providerStopped: true,
          actionOutcome: "mixed", outcomeEvidence: containmentEvidence });
        const [old] = await f.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, oldClick.requestId!));
        // A Retry while the source is running already coalesced into that
        // accepted run. It is not an unadmitted receipt and must stay history.
        expect(old).toMatchObject(before.status === "running"
          ? { status: "coalesced", runId: f.runId }
          : { status: "skipped", runId: null, error: "controller_containment_requires_new_retry" });
        expect(opened).toEqual([]);
        expect(await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.nativeIssueId, f.issueId))).toHaveLength(1);
        const retried = await request(app).post(`/api/issues/${f.issueId}/retry`).send({ observedRunId: f.runId, idempotencyKey: randomUUID() });
        expect(retried.status, JSON.stringify(retried.body)).toBe(202);
        expect(retried.body.requestId).not.toBe(oldClick.requestId);
        await waitForCondition("normal explicit Retry terminal successor and wakes to settle", async () => {
          const [wake] = await f.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, retried.body.requestId));
          if (!wake?.runId || wake.runId === f.runId) return false;
          const [successor] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wake.runId));
          return !!successor?.finishedAt
            && ["succeeded", "interrupted", "failed", "cancelled", "timed_out"].includes(successor.status)
            && services.every(service => service.getTaskDrainStatus().quiescent);
        });
        const [wake] = await f.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, retried.body.requestId));
        expect(wake.runId).not.toBeNull();
        expect(wake.runId).not.toBe(f.runId);
        expect(opened).toEqual([wake.runId]);
        const [successor] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wake.runId!));
        expect(successor.status).toBe("succeeded");
        expect(successor.contextSnapshot?.executionContinuation).toMatchObject({ recoveryOutcomes: expect.arrayContaining([
          { recoveryActionId: f.action.id, decision: expect.objectContaining({ actionOutcome: "mixed", outcomeEvidence: containmentEvidence }) },
        ]) });
        expect(successor.resultJson?.nativeResult).toMatchObject({ summary: "The explicitly retried task produced this useful completion." });
        const [task] = await f.db.select().from(issues).where(eq(issues.id, f.issueId));
        expect(task.status).toBe("done");
        expect(await f.db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, f.runId))).toEqual([]);
        expect(await f.db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, successor.id))).toHaveLength(1);
      } finally {
        factory.mockRestore();
        for (const service of services) await service.drainActiveRunExecutions();
      }
    }

    it("records original-host containment then completes one useful successor only after a new ordinary Retry", async () => {
      await completeContainedRetry(await namespaceHold("CLAIM-CONTAINMENT-ORDINARY-RETRY", false, true));
    }, 90_000);

    /** Historical INITIAL fixture, not a failed execution manufactured by the
     * tested owners. Preparation produced the normal contract/profile; these
     * are the complete persisted abandoned-source facts at journey start:
     * failed+finished, setup_failed, no result/usage added, cleared issue and
     * checkout pointers, same assignee/responsible operator, observed resultless
     * expired foreign claim with its original token/generation/PID/birth. */
    async function seedHistoricalFailedForeignSource(label: string, isolatedAgent = false) {
      const f = await seedClaim(label, "expired", "foreign-process-space", isolatedAgent);
      const [source] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      if (!source.responsibleUserId) throw new Error("A genuine responsible operator is required");
      await f.db.transaction(async tx => {
        await tx.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(), errorCode: "setup_failed",
          error: "Historical pre-executor failure with retained foreign ownership", controllerLeaseExpiresAt: null })
          .where(eq(heartbeatRuns.id, f.runId));
        await tx.update(issues).set({ executionRunId: null, checkoutRunId: null, responsibleUserId: source.responsibleUserId })
          .where(eq(issues.id, f.issueId));
      });
      const [initialRun] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      const [initialOwner] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      const [initialTask] = await f.db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(initialRun).toMatchObject({ status: "failed", errorCode: "setup_failed", usageJson: source.usageJson });
      expect(initialRun.finishedAt).not.toBeNull();
      expect(initialOwner).toMatchObject({ phase: "observed", resultId: null, controllerHostHash: "foreign-process-space" });
      expect(initialOwner.leaseOwner).not.toBeNull();
      expect(initialOwner.leaseExpiresAt!.getTime()).toBeLessThan(Date.now());
      expect(initialTask).toMatchObject({ executionRunId: null, checkoutRunId: null, assigneeAgentId: initialRun.agentId });
      expect(await f.db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, f.runId))).toEqual([]);
      return { ...f, userId: source.responsibleUserId, initialRun, initialOwner, initialTask };
    }

    async function inspectHistoricalFailedSource(f: Awaited<ReturnType<typeof seedHistoricalFailedForeignSource>>) {
      // Actual normal startup/mutation finalization duty. No status, token,
      // lease, provider result or usage is rewritten by this fixture now.
      const inspected = await reconcileAbandonedExecutionControl(f.db);
      expect(inspected.releasedOwners).toBe(0);
      expect((await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId)))[0]).toEqual(f.initialOwner);
      const [action] = await f.db.select().from(issueRecoveryActions).where(and(eq(issueRecoveryActions.sourceIssueId, f.issueId),
        eq(issueRecoveryActions.status, "active")));
      const authority = action?.evidence.controllerAuthority;
      if (!authority || typeof authority !== "object" || Array.isArray(authority)
        || !("digest" in authority) || typeof authority.digest !== "string")
        throw new Error("Normal historical failed-owner inspection must publish exact containment authority");
      return { ...f, action, digest: authority.digest };
    }

    it("contains a historical already-failed foreign source with cleared pointer then completes a new ordinary Retry", async () => {
      const initial = await seedHistoricalFailedForeignSource("CLAIM-HISTORICAL-FAILED-CLEARED-RETRY", true);
      // The journey begins after the declared INITIAL state above exists.
      await completeContainedRetry(await inspectHistoricalFailedSource(initial));
    }, 90_000);

    it("rejects cleared-pointer containment when a newer canonical Native coordinator binds the issue", async () => {
      const f = await inspectHistoricalFailedSource(await seedHistoricalFailedForeignSource("CLAIM-CONTAINMENT-NEWER-COORDINATOR"));
      const [before] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      const newerId = randomUUID();
      await f.db.insert(heartbeatRuns).values({ id: newerId, companyId: fixture.current.companyId,
        agentId: fixture.current.agentId, status: "queued", runtimeMode: "native", contextSnapshot: { issueId: f.issueId }, nativeIssueId: f.issueId });
      await f.db.insert(nativeRunFinalizations).values({ runId: newerId, companyId: fixture.current.companyId,
        issueId: f.issueId, phase: "observed", attempt: 0 });
      const [currentTask] = await f.db.select().from(issues).where(eq(issues.id, f.issueId));
      const response = await request(boardRoutes(f)).post(`/api/issues/${f.issueId}/recovery-actions/resolve`)
        .send({ ...confirmation(f), sourceIssueStatus: currentTask.status });
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect((await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId)))[0]).toEqual(before);
      expect((await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.action.id)))[0].status).toBe("active");
      expect(await f.db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, f.runId))).toEqual([]);
    }, 90_000);

    it("automatically completes one useful successor after a first-admission preparation failure without containment", async () => {
      const isolated = await freshExecutionAgent();
      const userId = randomUUID();
      await isolated.db.insert(authUsers).values({ id: userId, name: "Operator", email: `${userId}@example.invalid`,
        createdAt: new Date(), updatedAt: new Date() });
      await isolated.db.insert(companyMemberships).values({ companyId: fixture.current.companyId,
        principalType: "user", principalId: userId, membershipRole: "owner" });
      await instanceSettingsService(isolated.db).updateExperimental({ enableNativeRunner: true });
      const [task] = await isolated.db.insert(issues).values({ companyId: fixture.current.companyId,
        title: "Recover a genuine first preparation failure", status: "in_progress", workMode: "standard",
        assigneeAgentId: isolated.agentId, responsibleUserId: userId }).returning();
      const opened: string[] = [];
      const backend = vi.fn(retryBackend(isolated.db, opened));
      let failedPreparationRunId: string | null = null;
      const service = heartbeatService(isolated.db, { nativeSessionBackendFactory: backend,
        beforeNativeRuntimeSelection: async runId => {
          // A single dependency failure belongs to the original admission. The
          // normal automatic successor must use the real controlled SDK backend.
          if (failedPreparationRunId !== null) return;
          failedPreparationRunId = runId;
          expect(await isolated.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, runId))).toEqual([]);
          throw new Error("Controlled first-admission preparation failure before native selection and provider dispatch");
        } });
      try {
        const admitted = await service.wakeup(isolated.agentId, { source: "on_demand", triggerDetail: "manual",
          reason: "issue_assigned", requestedByActorType: "user", requestedByActorId: userId, manualUserWake: true,
          payload: { issueId: task.id }, contextSnapshot: { issueId: task.id, actorId: userId, responsibleUserId: userId } });
        expect(admitted).not.toBeNull();
        await waitForCondition("normal automatic preparation-recovery terminal successor and wakes to settle", async () => {
          const successors = await isolated.db.select().from(heartbeatRuns).where(and(
            eq(heartbeatRuns.companyId, fixture.current.companyId), eq(heartbeatRuns.agentId, isolated.agentId),
            eq(heartbeatRuns.retryOfRunId, admitted!.id)));
          return successors.length === 1 && !!successors[0].finishedAt
            && ["succeeded", "interrupted", "failed", "cancelled", "timed_out"].includes(successors[0].status)
            && service.getTaskDrainStatus().quiescent;
        });
        expect(failedPreparationRunId).toBe(admitted!.id);
        const [source] = await isolated.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, admitted!.id));
        expect(source).toMatchObject({ status: "failed", responsibleUserId: userId, processPid: null });
        expect(source.resultJson?.executionRecovery).toMatchObject({ kind: "bootstrap", providerWorkStarted: false });
        expect(await isolated.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, source.id))).toEqual([]);
        const successors = await isolated.db.select().from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, fixture.current.companyId), eq(heartbeatRuns.agentId, isolated.agentId),
          eq(heartbeatRuns.retryOfRunId, source.id)));
        expect(successors).toHaveLength(1);
        const successor = successors[0];
        expect(successor).toMatchObject({ status: "succeeded", retryOfRunId: source.id,
          responsibleUserId: userId, nativeIssueId: task.id });
        expect(successor.id).not.toBe(source.id);
        expect(opened).toEqual([successor.id]);
        expect(backend.mock.calls.map(([execution]) => execution.binding.runId)).not.toContain(source.id);
        expect(successor.resultJson?.nativeResult).toMatchObject({ summary: "The explicitly retried task produced this useful completion." });
        const wakes = await isolated.db.select().from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.companyId, fixture.current.companyId), eq(agentWakeupRequests.runId, successor.id),
          eq(agentWakeupRequests.reason, "issue_continuation_needed")));
        expect(wakes).toHaveLength(1);
        expect((await isolated.db.select().from(issues).where(eq(issues.id, task.id)))[0].status).toBe("done");
        expect(await isolated.db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, source.id))).toEqual([]);
        expect(await isolated.db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, successor.id))).toHaveLength(1);
        const actions = await isolated.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, task.id));
        expect(actions.every(action => action.evidence.reason !== "controller_process_space_unverified"
          && action.evidence.controllerAuthority === undefined)).toBe(true);
      } finally { await service.drainActiveRunExecutions(); }
    }, 90_000);

    it("requires new Retry only for exact unadmitted receipts and keeps other accepted work", async () => {
      const f = await namespaceHold("CLAIM-CONTAINMENT-UNADMITTED");
      // Existing failed-owner fixtures model the supported failure outside the
      // executor: status failed with the result-less observed claim still held.
      // No provider outcome, accepted result or cost is supplied by this setup.
      await f.db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(), errorCode: "native_session_resume_failed" })
        .where(eq(heartbeatRuns.id, f.runId));
      const old = await requestTaskRetry({ db: f.db, companyId: fixture.current.companyId, issueId: f.issueId,
        actorId: f.userId, actorSource: "session", observedRunId: f.runId, idempotencyKey: randomUUID() });
      const [before] = await f.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, old.requestId!));
      expect(before).toMatchObject({ status: "deferred_issue_execution", runId: null });
      const other = await namespaceHold("CLAIM-OTHER-ACCEPTED-WORK");
      const accepted = await requestTaskRetry({ db: other.db, companyId: fixture.current.companyId, issueId: other.issueId,
        actorId: other.userId, actorSource: "session", observedRunId: other.runId, idempotencyKey: randomUUID() });
      const [unrelatedBefore] = await f.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, accepted.requestId!));
      const response = await request(boardRoutes(f)).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send(confirmation(f));
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect((await f.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, old.requestId!)))[0])
        .toMatchObject({ status: "skipped", runId: null, error: "controller_containment_requires_new_retry", payload: before.payload });
      expect((await f.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, accepted.requestId!)))[0]).toEqual(unrelatedBefore);
      const next = await requestTaskRetry({ db: f.db, companyId: fixture.current.companyId, issueId: f.issueId,
        actorId: f.userId, actorSource: "session", observedRunId: f.runId, idempotencyKey: randomUUID() });
      expect(next.accepted).toBe(true);
      expect(next.requestId).not.toBe(old.requestId);
    }, 60_000);

    it.each(["environment", "workspace"] as const)("retains containment authority while %s cleanup is unsettled", async kind => {
      const f = await namespaceHold(`CLAIM-CONTAINMENT-CLEANUP-${kind}`);
      if (kind === "environment") await f.db.insert(environmentLeases).values({ companyId: fixture.current.companyId,
        issueId: f.issueId, heartbeatRunId: f.runId, provider: "local", status: "active" });
      else await f.db.insert(workspaceOperations).values({ companyId: fixture.current.companyId, issueId: f.issueId,
        heartbeatRunId: f.runId, phase: "workspace_finalize", status: "running", cwd: fixture.current.runtimeRoot });
      const response = await request(boardRoutes(f)).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send(confirmation(f));
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect((await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0].status).toBe("running");
      expect((await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId)))[0].leaseOwner).not.toBeNull();
    }, 60_000);

    it("preserves a result actually accepted after the namespace attention was published", async () => {
      const f = await namespaceHold("CLAIM-CONTAINMENT-ACCEPTED-RESULT", true);
      const [contract] = await f.db.select().from(completionContracts).where(eq(completionContracts.issueId, f.issueId));
      await f.db.update(heartbeatRuns).set({ completionContractId: contract.id, completionContractSha256: contract.canonicalSha256 })
        .where(eq(heartbeatRuns.id, f.runId));
      const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      const identity = { companyId: fixture.current.companyId, issueId: f.issueId, runId: f.runId,
        agentId: fixture.current.agentId, sessionId: run.nativeSessionId! };
      const port = new PaperclipControlPlanePort(f.db, { ...identity, completionContractId: contract.id,
        completionContractSha256: contract.canonicalSha256, sourceInstanceId: run.runnerInstanceId!,
        controlPlaneSourceInstanceId: `accepted-after-attention:${f.runId}` });
      await port.openRun({ ...CONTROL_PLANE_CONFORMANCE_OPEN, identity, sourceInstanceId: run.runnerInstanceId! });
      await port.completeRun({ result: { ...CONTROL_PLANE_CONFORMANCE_RESULT, completionClaim: {
        ...CONTROL_PLANE_CONFORMANCE_RESULT.completionClaim, contractRevision: f.native.completionContract.revision,
        criteria: f.native.completionContract.criterionIds.map(criterionId => ({ criterionId, status: "satisfied" as const, evidenceRefs: ["event:2"] })),
      } }, terminal: CONTROL_PLANE_CONFORMANCE_TERMINAL, callerResultId: `accepted-after-attention:${f.runId}` });
      const [accepted] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
      expect(accepted.resultId).not.toBeNull();
      const response = await request(boardRoutes(f)).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send(confirmation(f));
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect((await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId)))[0].resultId).toBe(accepted.resultId);
      expect(await f.db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, f.runId))).toHaveLength(1);
    }, 60_000);

    it.each([false, true] as const)("keeps a correlated Stop from automatically releasing foreign ownership (ephemeral: %s)", async ephemeral => {
      const previous = process.env.PAPERCLIP_EPHEMERAL_SERVER;
      if (ephemeral) process.env.PAPERCLIP_EPHEMERAL_SERVER = "true";
      else delete process.env.PAPERCLIP_EPHEMERAL_SERVER;
      try {
        const f = await namespaceHold(`CLAIM-CONTAINMENT-STOP-${ephemeral}`);
        const [before] = await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
        const requestId = randomUUID();
        await claimCancellationRequest(f.db, f.runId, fixture.current.companyId, requestId, f.userId);
        const cancellation = cancelHeartbeatNativeRun({ db: f.db, runId: f.runId, reason: "Operator requested Stop",
          runtimeMode: "native", cancellationRequestId: requestId });
        if (ephemeral) {
          // The actual frontend waits its existing20s for the real owner's ACK;
          // this isolated foreign-owner fixture has no local delivery handle.
          await expect(cancellation).rejects.toThrow("native_cancellation_pending_recovery");
        } else {
          const acknowledgement = await cancellation;
          expect(acknowledgement).toMatchObject({ dispatched: false });
          expect(acknowledgement.auditId).toEqual(expect.any(String));
        }
        const [pending] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
        expect(pending.status).toBe("running");
        expect(pending.resultJson?.startupCancellation).toMatchObject({ cancellationRequestId: requestId,
          requestedBy: { type: "board", userId: f.userId } });
        const intent = pending.resultJson?.nativeCancellation;
        expect(intent).toMatchObject({ dispatchState: ephemeral ? "pending" : "acknowledged", dispatched: false });
        if (!intent || typeof intent !== "object" || Array.isArray(intent) || !("intentAuditId" in intent))
          throw new Error("The normal cancellation owner must persist an audited intent");
        expect(intent.intentAuditId).toEqual(expect.any(String));
        if (!ephemeral) {
          if (!("acknowledgementAuditId" in intent)) throw new Error("The local no-op acknowledgement must have its own audit");
          expect(intent.acknowledgementAuditId).toEqual(expect.any(String));
          expect(intent.acknowledgementAuditId).not.toBe(intent.intentAuditId);
        }
        if (ephemeral) {
          const response = await request(boardRoutes(f)).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send(confirmation(f));
          expect(response.status, JSON.stringify(response.body)).toBe(409);
        }
        expect((await f.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId)))[0]).toEqual(before);
        expect((await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.action.id)))[0].status).toBe("active");
      } finally {
        if (previous === undefined) delete process.env.PAPERCLIP_EPHEMERAL_SERVER;
        else process.env.PAPERCLIP_EPHEMERAL_SERVER = previous;
      }
    }, 60_000);

    it("keeps the authority digest stable across PostgreSQL session time zones", async () => {
      const f = await namespaceHold("CLAIM-CONTAINMENT-TIMEZONE");
      await f.db.transaction(async tx => {
        await tx.execute(sql`set local time zone 'Pacific/Honolulu'`);
        const [row] = await tx.select({ owner: nativeRunFinalizations,
          expiryEpoch: sql<string>`extract(epoch from ${nativeRunFinalizations.leaseExpiresAt})::numeric::text` })
          .from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
        expect(nativeControllerAuthorityDigest(row.owner, row.expiryEpoch)).toBe(f.digest);
      });
    }, 60_000);

    it("keeps plugin-runner leases without a checkpoint in their normal Stop recovery", async () => {
      const f = await seedClaim("CLAIM-PLUGIN-NO-CHECKPOINT", "expired", "foreign-process-space");
      await f.db.insert(environmentLeases).values({ companyId: fixture.current.companyId, issueId: f.issueId,
        heartbeatRunId: f.runId, provider: "plugin", status: "active", metadata: { runnerTaskLease: true } });
      const probe = observeOwnerPid();
      try {
        expect(await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId] }))
          .toEqual([{ kind: "awaiting_evidence", runId: f.runId, reason: "remote_controller_process_space_unverified", retryAt: expect.any(Date) }]);
        expect(probe.observed).toEqual([]);
        const [action] = await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
        expect(action.evidence.controllerAuthority).toBeUndefined();
        expect(action.nextAction).toContain("ordinary Stop");
      } finally { probe.restore(); }
    }, 60_000);

    it("retires exact namespace attention when real current identity becomes readable and normal recovery claims", async () => {
      const actual = await controllerProcess.currentControllerProcess();
      expect(actual.hostHash).not.toBe("unknown");
      const f = await seedClaim("CLAIM-SPACE-READABLE-AGAIN", "expired", actual.hostHash);
      // Degrade evidence for the first scan; never fabricate a stronger hash.
      const unreadable = vi.spyOn(controllerProcess, "currentProcessSpaceHash").mockReturnValue("unknown");
      try {
        expect(await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId] }))
          .toEqual([{ kind: "awaiting_evidence", runId: f.runId, reason: "controller_process_space_unverified", retryAt: expect.any(Date) }]);
      } finally { unreadable.mockRestore(); }
      const [attention] = await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
      const probe = observeOwnerPid();
      const onClaim = vi.fn();
      try {
        await claimNativeRestartRecoveries({ db: f.db, restartKind: "hard", runIds: [f.runId], onClaim });
        expect(onClaim).toHaveBeenCalledOnce();
        expect(probe.observed).toEqual([priorPid]);
        const [settled] = await f.db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, attention.id));
        expect(settled).toMatchObject({ status: "resolved", outcome: "restored", evidence: attention.evidence });
        expect(settled.evidence.executionReconciliation).toBeUndefined();
      } finally { probe.restore(); }
    }, 60_000);
  });
});
