import { notifyNativeResultCommit } from "../native-result-commit-notifications.js";
import { notifyNativeWorkspaceFinalization, releaseNativeWorkspaceFinalization } from "../native-workspace-finalization-notifications.js";
import { notifyNativeStatusReassessment } from "../native-status-reassessment-notifications.js";
import { notifyQueuedRunDispatch } from "../run-dispatch-notifications.js";
import { notifyDeferredExecutionWork } from "../deferred-execution-notifications.js";
import { logger } from "../../middleware/logger.js";
import { beginRunPhase, withWorkspacePhaseTracking, type ExecutionPhase } from "../execution-preparation-timing.js";
import { logActivity } from "../activity-log.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { nativeSha256 } from "./canonical.js";
import { NATIVE_WORKSPACE_OWNER_UNVERIFIED, NATIVE_WORKSPACE_OWNER_WAIT_NEXT_ACTION } from "./native-workspace-finalization-recovery-state.js";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { executionWorkspaces, heartbeatRuns, issues, issueRecoveryActions, nativeRunFinalizations, workspaceOperations, type Db } from "@paperclipai/db";
import { currentNativeWorkspaceRecoveryResult } from "./native-workspace-recovery-binding.js";
import { tryAcquireAdvisoryLockOnHandle, withSingleAdvisoryLock } from "../session-advisory-lock.js";
import { liveNativeFinalizationReserved } from "./live-native-finalization.js";
import {
  currentNativeControllerIdentity,
  type NativeControllerIdentity,
} from "./native-restart-recovery.js";

import { currentWorkspaceWorker, requestWorkspaceWorkerStopProof, type WorkspaceWorker, type WorkspaceWorkerStopProof } from "./native-workspace-platform-proof.js";
import { currentProcessGroupId, proveCopybackOwnerGone, proveLocalWorkspaceOwnerStopped, type LocalWorkspaceOwnerStop } from "./native-workspace-owner-stop-proof.js";
import { currentDeploymentIdentity, proveOwnerGone } from "../owner-proof.js";

const OWNER_KEY = "nativeWorkspaceFinalizationOwner";

export function nativeWorkspaceFinalizationLockKey(companyId: string, runId: string): string {
  return `native-workspace-finalization:${companyId}:${runId}`;
}
export async function tryLockNativeWorkspaceFinalization(tx: Db, input: { companyId: string; runId: string }): Promise<boolean> {
  return tryAcquireAdvisoryLockOnHandle(tx, nativeWorkspaceFinalizationLockKey(input.companyId, input.runId));
}

const activeOwnerTokens = new Set<string>();
const activeRunOwners = new Map<string, { token: string; db: Db }>();
// Positive same-boot evidence, retained only when durable cleanup could not be
// confirmed. Absence from the active set alone never proves another token joined.
const joinedOwnerTokens = new Set<string>();
type Owner = {
  token: string;
  controllerBootId?: string;
  hostname: string;
  pid: number;
  processStartedAt: string;
  /** Copyback children inherit this group; a successor uses it to prove they stopped. */
  processGroupId?: number;
  /** PID space of `pid` (`currentProcessSpaceHash`). Absent on older receipts. */
  hostHash?: string;
  worker?: WorkspaceWorker;
  /** The platform volume this deployment mounted; it binds a later deployment proof. */
  volumeId?: string;
  /** Recorded on Railway receipts; false keeps a later deployment proof from applying. */
  exclusiveVolume?: boolean;
};
export type NativeWorkspaceFinalizationWaitReason =
  | "busy"
  | "owner_active"
  | "platform_stop_pending"
  | "local_stop_pending"
  | "owner_unverified"
  | "binding_changed";

export type NativeWorkspaceFinalizationOwnership = {
  token: string;
  /** Recheck both the physical lock connection and the durable owner before publishing. */
  assertHeld(): Promise<void>;
};
export class NativeWorkspaceFinalizationBusyError extends Error {
  constructor() { super("native_workspace_finalization_busy"); }
}
export class NativeWorkspaceFinalizationOwnershipLostError extends Error {
  constructor(options?: ErrorOptions) {
    super("native_workspace_finalization_ownership_lost", options);
  }
}

function readOwner(value: unknown): Owner | null {
  if (!value || typeof value !== "object") return null;
  const owner = value as Partial<Owner>;
  return typeof owner.token === "string" && typeof owner.hostname === "string"
    && Number.isInteger(owner.pid) && Number(owner.pid) > 0
    && typeof owner.processStartedAt === "string" && Number.isFinite(Date.parse(owner.processStartedAt))
    ? owner as Owner : null;
}

export function nativeWorkspaceFinalizationOwnerCanUpgrade(profile: Record<string, unknown> | null,
  identity: NativeControllerIdentity, worker: WorkspaceWorker | undefined): boolean {
  const raw = profile?.[OWNER_KEY];
  if (raw == null) return true;
  const owner = readOwner(raw);
  return Boolean(owner && owner.token.length > 0 && owner.token.length <= 200 && worker && owner.worker
    && Object.keys(owner.worker).length === Object.keys(worker).length && owner.controllerBootId === identity.bootId
    && owner.hostname === os.hostname() && owner.pid === identity.pid
    && Date.parse(owner.processStartedAt) === identity.processStartedAt.getTime()
    && Object.keys(worker).every(key => owner.worker![key as keyof WorkspaceWorker] === worker[key as keyof WorkspaceWorker]));
}

function startFinalizationWarnings({ companyId, runId }: { companyId: string; runId: string }, phase: () => ExecutionPhase) {
  const configured = Number(process.env.PAPERCLIP_NATIVE_WORKSPACE_FINALIZATION_WARN_INTERVAL_MS);
  const intervalMs = Number.isInteger(configured) && configured > 0 && configured <= 2_147_483_647 ? configured : 60_000;
  const started = performance.now();
  return setInterval(() => {
    try {
      logger.warn({ companyId, runId, elapsedMs: Math.floor(performance.now() - started), phase: phase() },
        "slow native workspace finalization");
    } catch {}
  }, intervalMs).unref();
}

/**
 * The advisory lock serializes controllers without holding row locks across I/O.
 * The durable receipt additionally prevents a disconnected lock session from
 * authorizing takeover while its controller is still doing physical copyback.
 * There is deliberately no wall-clock timeout that can steal a slow export.
 */
export async function withNativeWorkspaceFinalizationOwnership<T>(
  input: { db: Db; companyId: string; runId: string; retainedRepairActionId?: string; remoteWorkspaceId?: string;
    /** The run's own live heartbeat; every other caller yields to it. */
    liveHeartbeat?: boolean },
  action: (ownership: NativeWorkspaceFinalizationOwnership) => Promise<T>,
): Promise<{ acquired: false; reason: NativeWorkspaceFinalizationWaitReason } | { acquired: true; value: T }> {
  // Its release wakes the workers again.
  if (!input.liveHeartbeat && liveNativeFinalizationReserved(input.runId)) return { acquired: false, reason: "owner_active" };
  const identity = await currentNativeControllerIdentity();
  const processGroupId = await currentProcessGroupId();
  const deployment = currentDeploymentIdentity();
  const owner: Owner = {
    token: randomUUID(), controllerBootId: identity.bootId, hostname: os.hostname(), pid: identity.pid,
    processStartedAt: identity.processStartedAt.toISOString(),
    ...(processGroupId ? { processGroupId } : {}), ...(identity.hostHash ? { hostHash: identity.hostHash } : {}),
    worker: currentWorkspaceWorker(),
    // Record a volume only when this deployment is volume-exclusive by the same rule the proof uses.
    ...(deployment ? { exclusiveVolume: deployment.exclusiveVolume } : {}),
    ...(deployment?.exclusiveVolume && deployment.volumeId ? { volumeId: deployment.volumeId } : {}),
  };
  const remoteLegacy = input.remoteWorkspaceId ? and(eq(heartbeatRuns.runtimeMode, "legacy"),
    sql`${heartbeatRuns.runnerProfileJson}#>>'{remoteWorkspace,schema}' = 'paperclip.remote-workspace-run.v1'`,
    sql`${heartbeatRuns.runnerProfileJson}#>>'{remoteWorkspace,workspaceId}' = ${input.remoteWorkspaceId}`,
    sql`exists (select 1 from ${executionWorkspaces} where ${executionWorkspaces.id} = ${input.remoteWorkspaceId}::uuid
      and ${executionWorkspaces.companyId} = ${heartbeatRuns.companyId}
      and ${executionWorkspaces.metadata}#>>'{remoteWorkspace,schema}' = 'paperclip.remote-workspace.v1'
      and (${executionWorkspaces.metadata}#>>'{remoteWorkspace,writerRunId}' = ${heartbeatRuns.id}::text
        or (${executionWorkspaces.metadata}#>>'{remoteWorkspace,writerRunId}' is null
          and ${heartbeatRuns.runnerProfileJson}#>>'{remoteWorkspace,state}' = 'saved'))
      and ${executionWorkspaces.metadata}#>>'{remoteWorkspace,epoch}' = ${heartbeatRuns.runnerProfileJson}#>>'{remoteWorkspace,epoch}'
      and ${executionWorkspaces.metadata}#>>'{remoteWorkspace,location,leaseId}' = ${heartbeatRuns.runnerProfileJson}#>>'{remoteWorkspace,leaseId}')`) : undefined;
  const runScope = and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId),
    input.retainedRepairActionId || input.remoteWorkspaceId ? inArray(heartbeatRuns.runtimeMode, ["native", "legacy"])
      : eq(heartbeatRuns.runtimeMode, "native"));
  const claimScope = and(runScope, input.retainedRepairActionId ? undefined : or(eq(heartbeatRuns.runtimeMode, "native"), remoteLegacy));
  const owned = and(runScope, sql`${heartbeatRuns.runnerProfileJson}->${OWNER_KEY}->>'token' = ${owner.token}`);
  const runKey = nativeWorkspaceFinalizationLockKey(input.companyId, input.runId);
  let warning: NodeJS.Timeout | undefined;
  const active: { phase: ExecutionPhase }[] = [];
  let claimed = false;
  let actionPromise: Promise<T> | undefined;
  const finishAcquisition = beginRunPhase("execution.workspace_ownership_wait");
  try {
    return await withSingleAdvisoryLock(
      input.db,
      runKey,
      {
        tryOnly: true,
        onBusy: () => ({
          acquired: false as const,
          reason: !input.retainedRepairActionId && activeRunOwners.get(runKey)?.db === input.db ? "owner_active" as const : "busy" as const,
        }),
      },
      async ({ assertHeld: assertLockHeld }) => {
        warning = startFinalizationWarnings(input, () => active.at(-1)?.phase ??
          (claimed ? "execution.workspace_finalize" : "execution.workspace_ownership"));
        // Reads and durable progress use the ordinary pool, not the lock connection.
        const [run] = await input.db.select({ profile: heartbeatRuns.runnerProfileJson,
          issueId: sql<string | null>`coalesce(${heartbeatRuns.nativeIssueId}::text, ${heartbeatRuns.issueId}::text, ${heartbeatRuns.contextSnapshot}->>'issueId')`,
          agentId: heartbeatRuns.agentId }).from(heartbeatRuns).where(claimScope).limit(1);
        if (!run) throw new Error("native_workspace_finalization_binding_missing");
        const rawPrior = run.profile?.[OWNER_KEY];
        const prior = readOwner(rawPrior);
        let automaticResultId: string | undefined;
        const currentRecoveryResult = async (db: Db) => {
          if (!run.issueId) return null;
          // Use the arbiter's lock order and release row locks before copyback I/O.
          const [coordinator] = await db.select().from(nativeRunFinalizations).where(and(
            eq(nativeRunFinalizations.companyId, input.companyId), eq(nativeRunFinalizations.runId, input.runId),
            eq(nativeRunFinalizations.issueId, run.issueId),
          )).for("update");
          const [issue] = await db.select().from(issues).where(and(
            eq(issues.companyId, input.companyId), eq(issues.id, run.issueId),
          )).for("update");
          const [currentRun] = await db.select().from(heartbeatRuns).where(claimScope).for("update");
          if (input.retainedRepairActionId) {
            const [repair] = await db.select().from(issueRecoveryActions).where(and(
              eq(issueRecoveryActions.companyId, input.companyId), eq(issueRecoveryActions.sourceIssueId, run.issueId),
              eq(issueRecoveryActions.id, input.retainedRepairActionId),
            )).for("update");
            const continuation = repair?.evidence.explicitUserContinuation as {
              runId?: string; readiness?: { mode?: string; sourceRunId?: string };
            } | undefined;
            const independentRun = continuation?.readiness?.mode === "fresh_isolated_workspace"
              && continuation.readiness.sourceRunId === input.runId ? continuation.runId : undefined;
            return currentRun && issue && repair && repair.evidence.runId === currentRun.id
              && repair.evidence.workspaceRecovery && !coordinator?.leaseOwner
              && ["failed", "interrupted", "timed_out", "cancelled", "succeeded"].includes(currentRun.status)
              && (!issue.executionRunId || issue.executionRunId === independentRun)
              && (!issue.checkoutRunId || issue.checkoutRunId === independentRun) ? repair : null;
          }
          return coordinator && issue && currentRun ? currentNativeWorkspaceRecoveryResult(db, {
            companyId: input.companyId, coordinator, issue, run: currentRun,
          }) : null;
        };
        let platformProof: WorkspaceWorkerStopProof | null = null;
        let platformStopPending = false;
        let localProof: Extract<LocalWorkspaceOwnerStop, { status: "verified" }>["proof"] | null = null;
        let localStopPending = false;
        let deploymentProof: { reason: "deployment_replaced"; previousDeploymentId: string; worker: WorkspaceWorker } | null = null;
        const waitReason = () => platformStopPending ? "platform_stop_pending" as const
          : localStopPending ? "local_stop_pending" as const : "owner_unverified" as const;
        if (rawPrior != null) {
          const requireStopVerification = async () => {
            if (input.retainedRepairActionId) return { acquired: false, reason: "owner_unverified" } as const;
            const fingerprint = nativeSha256({ runId: input.runId, owner: rawPrior });
            const nextAction = NATIVE_WORKSPACE_OWNER_WAIT_NEXT_ACTION;
            const recovery = issueRecoveryActionService(input.db);
            const existing = run.issueId ? await recovery.getActiveForIssue(input.companyId, run.issueId) : null;
            // Rechecking the same physical owner is not a new recovery attempt.
            if (existing?.cause === NATIVE_WORKSPACE_OWNER_UNVERIFIED && existing.fingerprint === fingerprint) {
              if (!existing.evidence?.workspaceOwnerStop) {
                await input.db.update(issueRecoveryActions).set({ nextAction, updatedAt: new Date(),
                  evidence: sql`jsonb_set(coalesce(${issueRecoveryActions.evidence}, '{}'::jsonb), '{workspaceOwnerRecovery}', '{"state":"operator_required"}'::jsonb)`,
                }).where(and(
                  eq(issueRecoveryActions.companyId, input.companyId), eq(issueRecoveryActions.id, existing.id),
                  eq(issueRecoveryActions.fingerprint, fingerprint), eq(issueRecoveryActions.cause, NATIVE_WORKSPACE_OWNER_UNVERIFIED),
                  inArray(issueRecoveryActions.status, ["active", "escalated"]),
                  sql`${issueRecoveryActions.evidence}->'workspaceOwnerStop' is null`,
                  sql`(${issueRecoveryActions.nextAction} is distinct from ${nextAction} or ${issueRecoveryActions.evidence}#>>'{workspaceOwnerRecovery,state}' is distinct from 'operator_required')`,
                ));
              }
              return { acquired: false, reason: waitReason() } as const;
            }
            if (run.issueId) await recovery.upsertSourceScoped({
              companyId: input.companyId, sourceIssueId: run.issueId,
              kind: "active_run_watchdog", ownerType: "board", returnOwnerAgentId: run.agentId,
              cause: NATIVE_WORKSPACE_OWNER_UNVERIFIED,
              fingerprint,
              evidence: { runId: input.runId, owner: rawPrior, workspaceOwnerRecovery: { state: "operator_required" } },
              nextAction,
              wakePolicy: null, maxAttempts: 1, supersedeOnIdentityChange: true,
            });
            return { acquired: false, reason: waitReason() } as const;
          };
          // The harness checks the exact owned deployment, including orphaned children.
          // A live deployment, unsigned answer or older receipt stays fenced.
          if (prior?.controllerBootId === identity.bootId && prior.pid === identity.pid
            && activeOwnerTokens.has(prior.token)) {
            return { acquired: false, reason: input.retainedRepairActionId ? "owner_unverified"
              : activeRunOwners.get(runKey)?.db === input.db ? "owner_active" : "busy" } as const;
          }
          if (prior?.worker) {
            // A restart onto a newer deployment of a volume-backed service is
            // proof by itself: the platform stopped the old deployment first.
            const replaced = await proveOwnerGone({ kind: "local", scope: "native_workspace_finalization", generation: null,
              host: prior.hostname, processSpace: null, bootId: prior.controllerBootId ?? null, pid: prior.pid,
              processStartedAt: prior.processStartedAt, worker: prior.worker,
              volumeId: typeof prior.volumeId === "string" ? prior.volumeId : null,
              exclusiveVolume: typeof prior.exclusiveVolume === "boolean" ? prior.exclusiveVolume : null });
            if (replaced.verdict === "gone" && replaced.reason === "deployment_replaced")
              deploymentProof = { reason: "deployment_replaced", previousDeploymentId: prior.worker.deploymentId, worker: prior.worker };
            if (!deploymentProof) {
              const check = await requestWorkspaceWorkerStopProof({ runId: input.runId, ownerToken: prior.token, worker: prior.worker });
              platformProof = check.status === "verified" ? check.proof : null;
              platformStopPending = check.status === "pending";
            }
          }
          if (!prior) return requireStopVerification();
          const knownJoinedHere = prior.controllerBootId === identity.bootId
            && prior.pid === identity.pid && joinedOwnerTokens.has(prior.token)
            && !activeOwnerTokens.has(prior.token);
          if (!platformProof && !deploymentProof && !knownJoinedHere) {
            // Shared prover: the receipt's PID space, or this host for older receipts.
            if ((await proveCopybackOwnerGone(prior)).verdict !== "gone") return requireStopVerification();
            // A dead parent may have orphaned tar/Git children. Only a durable
            // completed-copyback barrier proves they joined; otherwise board proof
            // is required even on the same host. Both callers reuse this barrier.
            const [completedCopyback] = await input.db.select({ id: workspaceOperations.id }).from(workspaceOperations).where(and(
              eq(workspaceOperations.companyId, input.companyId),
              eq(workspaceOperations.heartbeatRunId, input.runId),
              eq(workspaceOperations.issueId, run.issueId!),
              eq(workspaceOperations.phase, "workspace_finalize"),
              eq(workspaceOperations.status, "succeeded"),
            )).limit(1);
            if (!completedCopyback) {
              // A restart can kill the controller mid-copyback. It can never
              // confirm its own stop, so prove on this host that it and every
              // copyback child in its process group exited (RC-47).
              const local = await proveLocalWorkspaceOwnerStopped({ owner: prior, identity });
              if (local.status !== "verified") {
                localStopPending = local.status === "pending";
                return requireStopVerification();
              }
              localProof = local.proof;
            }
          }
        }
        // Claim before the potentially ambiguous write so finally can remove
        // only our token even if the server committed but its response was lost.
        const claimOwner = async (db: Db) => {
          activeOwnerTokens.add(owner.token);
          activeRunOwners.set(runKey, { token: owner.token, db: input.db });
          claimed = true;
          const [claimedRun] = await db.update(heartbeatRuns).set({
            runnerProfileJson: sql`jsonb_set(coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb), array[${OWNER_KEY}], ${JSON.stringify(owner)}::jsonb) || ${JSON.stringify(platformProof ? { nativeWorkspaceOwnerStopProof: platformProof } : {})}::jsonb`,
          }).where(and(claimScope, prior
            ? sql`${heartbeatRuns.runnerProfileJson}->${OWNER_KEY} = ${JSON.stringify(rawPrior)}::jsonb`
            : sql`${heartbeatRuns.runnerProfileJson}->>${OWNER_KEY} is null`
          )).returning({ id: heartbeatRuns.id });
          return claimedRun;
        };
        // A stop proof (platform or local) shows the old worker exited, not that its
        // task is still current. Revalidate after the proof and atomically with the CAS.
        const claimedRun = platformProof || localProof || deploymentProof ? await input.db.transaction(async tx => {
          const result = await currentRecoveryResult(tx as unknown as Db);
          if (!result) return null;
          const claimedRun = await claimOwner(tx as unknown as Db);
          if (claimedRun) automaticResultId = result.id;
          return claimedRun;
        }) : await claimOwner(input.db);
        if (!claimedRun) {


          activeOwnerTokens.delete(owner.token);
          if (activeRunOwners.get(runKey)?.token === owner.token) activeRunOwners.delete(runKey);
          claimed = false;
          return { acquired: false, reason: "binding_changed" } as const;
        }
        if ((platformProof || localProof || deploymentProof) && run.issueId) await logActivity(input.db, {
          companyId: input.companyId, actorType: "system", actorId: "workspace-recovery",
          action: "issue.workspace_owner_stop_verified", entityType: "issue", entityId: run.issueId,
          runId: input.runId, details: platformProof ? { proof: platformProof } : deploymentProof ? { deploymentProof } : { localProof },
        });
        if (prior) joinedOwnerTokens.delete(prior.token);
        const ownership: NativeWorkspaceFinalizationOwnership = {
          token: owner.token,
          assertHeld: async () => {
            try {
              // Verify the physical lock session and advisory lock are still held.
              if (!await assertLockHeld()) throw new Error("lock_session_lost");
              const [current] = await input.db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(owned).limit(1);
              if (!current) throw new Error("owner_replaced");
              if (automaticResultId) {
                const result = await input.db.transaction(tx => currentRecoveryResult(tx as unknown as Db));
                if (result?.id !== automaticResultId) throw new Error("task_replaced");
              }
            } catch (cause) {
              throw new NativeWorkspaceFinalizationOwnershipLostError({ cause });
            }
          },
        };
        await ownership.assertHeld();
        if ((platformProof || localProof || deploymentProof) && run.issueId) await input.db.update(issueRecoveryActions).set({
          evidence: sql`jsonb_set(coalesce(${issueRecoveryActions.evidence}, '{}'::jsonb), '{workspaceOwnerRecovery}', '{"state":"resuming"}'::jsonb)`,
          updatedAt: new Date(),
        }).where(and(
          eq(issueRecoveryActions.companyId, input.companyId), eq(issueRecoveryActions.sourceIssueId, run.issueId),
          eq(issueRecoveryActions.cause, NATIVE_WORKSPACE_OWNER_UNVERIFIED),
          eq(issueRecoveryActions.fingerprint, nativeSha256({ runId: input.runId, owner: rawPrior })),
          inArray(issueRecoveryActions.status, ["active", "escalated"]),
        ));
        finishAcquisition();
        actionPromise = withWorkspacePhaseTracking(active, () => action(ownership));
        const value = await actionPromise;
        await ownership.assertHeld();
        return { acquired: true, value } as const;
      },
    );
  } catch (error) {
    finishAcquisition(true);
    throw error;
  } finally {
    clearInterval(warning);
    finishAcquisition();
    // postgres.js may reject the transaction when the socket dies before the
    // callback settles. Join that callback before releasing its durable fence.
    await actionPromise?.catch(() => undefined);
    if (claimed) {
      activeOwnerTokens.delete(owner.token);
      if (activeRunOwners.get(runKey)?.token === owner.token) activeRunOwners.delete(runKey);
      joinedOwnerTokens.add(owner.token);
      try {
        await input.db.transaction(async tx => {
          await notifyNativeResultCommit(tx, { companyId: input.companyId, runId: input.runId });
          await notifyNativeWorkspaceFinalization(tx, { companyId: input.companyId, runId: input.runId });
          await notifyNativeStatusReassessment(tx, { companyId: input.companyId, runId: input.runId });
          await notifyQueuedRunDispatch(tx, { companyId: input.companyId });
          // Saved messages also wait on this owner after the run finished.
          await notifyDeferredExecutionWork(tx, { companyId: input.companyId });
          await tx.update(heartbeatRuns).set({
            runnerProfileJson: sql`coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) - ${OWNER_KEY}`,
          }).where(owned);
        });
        joinedOwnerTokens.delete(owner.token);
      } catch {
        // A reconnect in this exact controller boot can use the positive join
        // receipt. A new boot still needs durable barrier or operator proof.
      } finally {
        releaseNativeWorkspaceFinalization(input.db, { companyId: input.companyId, runId: input.runId });
      }
    }
  }
}
