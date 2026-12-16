import { notifyAttentionRetentionWork, notifyIssueAttentionRetentionWork } from "./retention-work-notifications.js";
import { notifyNativeResultCommit } from "./native-result-commit-notifications.js";
import { notifyNativeWorkspaceFinalization } from "./native-workspace-finalization-notifications.js";
import { notifyNativeStatusReassessment } from "./native-status-reassessment-notifications.js";
import { notifyTerminalWorkspaceWork } from "./terminal-workspace-work.js";
import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { workspaceOperations } from "@paperclipai/db";
import type { WorkspaceOperation, WorkspaceOperationPhase, WorkspaceOperationStatus } from "@paperclipai/shared";
import { asc, desc, eq, gte, inArray, isNull, lt, and } from "drizzle-orm";
import { conflict, notFound } from "../errors.js";
import { redactCurrentUserText, redactCurrentUserValue } from "../log-redaction.js";
import { instanceSettingsService } from "./instance-settings.js";
import { currentControllerProcessStamp } from "./controller-process-identity.js";
import { proveOwnerGone, type LocalOwnerStamp, type OwnerProof } from "./owner-proof.js";
import { getWorkspaceOperationLogStore } from "./workspace-operation-log-store.js";
import { persistActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { crashPoint } from "@paperclipai/shared/crash-points";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { retryTransientLockContention } from "./transient-lock-contention.js";

type WorkspaceOperationRow = typeof workspaceOperations.$inferSelect;

/**
 * Managed runtime control actions. Every one of these mutates the runtime rows and
 * local listeners of a single execution workspace, so only one may be live at a time.
 */
const RUNTIME_CONTROL_ACTIONS = new Set(["start", "stop", "restart", "repair", "run"]);

/**
 * Identity of this server process. A `running` runtime-control operation stamped with a
 * different owner id can only have been left behind by another (now gone) process, which
 * is what makes bounded recovery safe: we never guess about our own live operations.
 */
const RUNTIME_CONTROL_OWNER_ID = randomUUID();

/** How often a live operation refreshes its ownership stamp. */
export const RUNTIME_CONTROL_HEARTBEAT_MS = 10_000;

/**
 * How long an operation may go without a heartbeat before another owner may terminalize
 * it. Deliberately several heartbeat intervals so a slow-but-live start is never stolen.
 */
export const RUNTIME_CONTROL_STALE_AFTER_MS = 60_000;

/**
 * Last-resort ceiling for a managed runtime lifecycle control. Past this the operation is
 * failed by its own owner so it always reaches a terminal state, even when the underlying
 * start hangs on an unresponsive process or provider that keeps the owner alive. Generous
 * enough to cover a cold runtime provision (a full dependency install) on a large repo.
 */
export const RUNTIME_CONTROL_MAX_DURATION_MS = 30 * 60_000;

/**
 * Workspace jobs are operator-authored commands (builds, migrations, test suites) that can
 * legitimately run far longer than a lifecycle control, so they get a much wider ceiling —
 * still finite, so a wedged job cannot hold the workspace forever.
 */
export const WORKSPACE_JOB_MAX_DURATION_MS = 4 * 60 * 60_000;

function defaultRuntimeControlTimeoutMs(action: string | null) {
  if (!action) return null;
  return action === "run" ? WORKSPACE_JOB_MAX_DURATION_MS : RUNTIME_CONTROL_MAX_DURATION_MS;
}

export class WorkspaceOperationTimeoutError extends Error {
  constructor(public readonly timeoutMs: number, action: string | null) {
    super(
      `Managed workspace ${action ?? "runtime"} operation exceeded its ${Math.round(timeoutMs / 1000)}s time budget and was failed so it can be retried or stopped.`,
    );
    this.name = "WorkspaceOperationTimeoutError";
  }
}

type RuntimeControlOwnerStamp = {
  ownerId: string;
  pid: number;
  action: string;
  heartbeatAt: string;
  /** PID space of `pid`. Absent on stamps written before it was recorded. */
  hostHash?: string;
  /** Server boot id and process start time. Absent on stamps written before
   * they were recorded; such an owner with a live PID stays unprovable. */
  bootId?: string;
  processStartedAt?: string | null;
};

function currentRuntimeControlOwner(action: string, heartbeatAt: Date): RuntimeControlOwnerStamp {
  const controller = currentControllerProcessStamp();
  return {
    ownerId: RUNTIME_CONTROL_OWNER_ID, pid: controller.pid, hostHash: controller.hostHash,
    bootId: controller.bootId, processStartedAt: controller.processStartedAt,
    action, heartbeatAt: heartbeatAt.toISOString(),
  };
}

function readRuntimeControlAction(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const action = (metadata as Record<string, unknown>).action;
  if (typeof action !== "string" || !RUNTIME_CONTROL_ACTIONS.has(action)) return null;
  return action;
}

function readRuntimeControlOwner(metadata: unknown): RuntimeControlOwnerStamp | null {
  if (!metadata || typeof metadata !== "object") return null;
  const owner = (metadata as Record<string, unknown>).runtimeControlOwner;
  if (!owner || typeof owner !== "object") return null;
  const record = owner as Record<string, unknown>;
  if (typeof record.ownerId !== "string") return null;
  return {
    ownerId: record.ownerId,
    pid: typeof record.pid === "number" ? record.pid : 0,
    action: typeof record.action === "string" ? record.action : "start",
    heartbeatAt: typeof record.heartbeatAt === "string" ? record.heartbeatAt : new Date(0).toISOString(),
    ...(typeof record.hostHash === "string" ? { hostHash: record.hostHash } : {}),
    ...(typeof record.bootId === "string" ? { bootId: record.bootId } : {}),
    ...(typeof record.processStartedAt === "string" ? { processStartedAt: record.processStartedAt } : {}),
  };
}

/**
 * The shared ownership stamp of a runtime-control operation's owner, or null
 * when the row names no owner process. Used by the sweep below and by the
 * ownership registry, so both judge the owner with the same prover.
 */
export function runtimeControlOperationOwnerStamp(metadata: unknown): LocalOwnerStamp | null {
  const owner = readRuntimeControlOwner(metadata);
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return null;
  return {
    kind: "local", scope: "workspace_runtime_control_operation", generation: null, host: null,
    processSpace: owner.hostHash ?? null, bootId: owner.bootId ?? null, pid: owner.pid,
    processStartedAt: owner.processStartedAt ?? null, processGroupId: null,
  };
}

/**
 * Operation ids this process is actively driving. An operation owned by this process but
 * missing from this set can only be a leftover from a request that died without unwinding,
 * so it is safe to terminalize immediately instead of waiting out the staleness window.
 */
const liveRuntimeControlOperationIds = new Set<string>();

const liveOwnerStampedOperationIds = new Set<string>();

export function isOwnerStampedWorkspaceOperationLive(operationId: string): boolean {
  return liveOwnerStampedOperationIds.has(operationId);
}

export const LOCAL_WORKSPACE_COMMAND_PHASES: readonly WorkspaceOperationPhase[] = ["worktree_prepare",
  "workspace_config_freshness", "workspace_provision", "workspace_seed", "workspace_runtime_provision",
  "workspace_repair", "workspace_teardown", "worktree_cleanup"];

type NativeFinalizationActivityScope = {
  operationId: string;
  companyId: string;
  runId: string;
  issueId: string;
};
// Presentation-only positive proof. Persisted running rows can outlive a crash;
// this registry only exists while this process awaits the actual export callback.
const liveNativeFinalizationOperations = new Map<string, NativeFinalizationActivityScope>();

export function isNativeWorkspaceFinalizationOperationActive(scope: NativeFinalizationActivityScope): boolean {
  const active = liveNativeFinalizationOperations.get(scope.operationId);
  return Boolean(active && active.companyId === scope.companyId
    && active.runId === scope.runId && active.issueId === scope.issueId);
}

/**
 * Compare-and-swap predicate for an operation's `updated_at`.
 *
 * Postgres stores `timestamptz` at microsecond precision but the driver hands JS a
 * millisecond-precision `Date`, so an `=` against the value we just read never matches a row
 * whose timestamp came from the column's `defaultNow()` — which is exactly the shape of every
 * row a pre-recovery build left behind, i.e. the stranded operations this sweep exists to
 * clear. Matching the millisecond bucket instead is still a true CAS: a concurrent heartbeat
 * writes a `Date` in a different millisecond, so it still wins the row.
 */
function updatedAtUnchanged(updatedAt: Date) {
  return and(
    gte(workspaceOperations.updatedAt, updatedAt),
    lt(workspaceOperations.updatedAt, new Date(updatedAt.getTime() + 1)),
  );
}

export function resetWorkspaceRuntimeControlStateForTests() {
  liveRuntimeControlOperationIds.clear();
  liveOwnerStampedOperationIds.clear();
}

export function workspaceRuntimeControlOwnerIdForTests() {
  return RUNTIME_CONTROL_OWNER_ID;
}

/**
 * Same-process serialization of managed runtime controls. The durable sweep below is what
 * recovers stranded operations across processes; this in-memory claim is the cheaper first
 * line of defense that rejects an overlapping control in this process before any row is
 * written. Kept from the runtime-lease chain (PAP-17205) and composed with the ownership
 * machinery above: the claim is taken before the operation row exists, so a recovery sweep
 * can never see a live control it is not yet tracking.
 */
const activeRuntimeControls = new Map<string, { action: string; startedAt: Date }>();

export async function runExclusiveWorkspaceRuntimeControl<T>(input: {
  executionWorkspaceId: string;
  action: string;
  run: () => Promise<T>;
}): Promise<T> {
  const active = activeRuntimeControls.get(input.executionWorkspaceId);
  if (active) {
    throw conflict("A managed runtime control operation is already in progress for this execution workspace.", {
      code: "workspace_runtime_control_in_progress",
      executionWorkspaceId: input.executionWorkspaceId,
      activeAction: active.action,
      requestedAction: input.action,
      startedAt: active.startedAt.toISOString(),
      remediation: "Wait for the active operation to reach a terminal state before retrying.",
    });
  }

  const claim = { action: input.action, startedAt: new Date() };
  activeRuntimeControls.set(input.executionWorkspaceId, claim);
  try {
    return await input.run();
  } finally {
    if (activeRuntimeControls.get(input.executionWorkspaceId) === claim) {
      activeRuntimeControls.delete(input.executionWorkspaceId);
    }
  }
}

export function resetWorkspaceRuntimeControlLocksForTests() {
  activeRuntimeControls.clear();
}

function toWorkspaceOperation(row: WorkspaceOperationRow): WorkspaceOperation {
  return {
    id: row.id,
    companyId: row.companyId,
    executionWorkspaceId: row.executionWorkspaceId ?? null,
    heartbeatRunId: row.heartbeatRunId ?? null,
    issueId: row.issueId ?? null,
    phase: row.phase as WorkspaceOperationPhase,
    command: row.command ?? null,
    cwd: row.cwd ?? null,
    status: row.status as WorkspaceOperationStatus,
    exitCode: row.exitCode ?? null,
    logStore: row.logStore ?? null,
    logRef: row.logRef ?? null,
    logBytes: row.logBytes ?? null,
    logSha256: row.logSha256 ?? null,
    logCompressed: row.logCompressed,
    stdoutExcerpt: row.stdoutExcerpt ?? null,
    stderrExcerpt: row.stderrExcerpt ?? null,
    metadata: (row.metadata as Record<string, unknown> | null) ?? null,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function appendExcerpt(current: string, chunk: string) {
  return `${current}${chunk}`.slice(-4096);
}

function combineMetadata(
  base: Record<string, unknown> | null | undefined,
  patch: Record<string, unknown> | null | undefined,
) {
  if (!base && !patch) return null;
  return {
    ...(base ?? {}),
    ...(patch ?? {}),
  };
}

export interface WorkspaceOperationRecorder {
  attachExecutionWorkspaceId(executionWorkspaceId: string | null): Promise<void>;
  recordOperation(input: {
    phase: WorkspaceOperationPhase;
    command?: string | null;
    cwd?: string | null;
    metadata?: Record<string, unknown> | null;
    /**
     * Wall-clock ceiling for `run`. On expiry the operation is failed (terminal) and the
     * timeout error is rethrown, so a hung provider can never leave an active operation.
     */
    timeoutMs?: number | null;
    /** Publish the running row under a caller-owned admission fence before run starts. */
    admit?: (publish: () => Promise<void>) => Promise<void>;
    run: (reportProgress: (input: {
      metadata?: Record<string, unknown> | null;
      system?: string | null;
    }) => Promise<void>) => Promise<{
      status?: WorkspaceOperationStatus;
      exitCode?: number | null;
      stdout?: string | null;
      stderr?: string | null;
      system?: string | null;
      metadata?: Record<string, unknown> | null;
    }>;
  }): Promise<WorkspaceOperation>;
}

/**
 * Compare-and-swap a `running` runtime-control operation to `failed`. A live owner that
 * heartbeats between the caller's read and this write moves `updated_at` and keeps it.
 */
async function claimRuntimeControlTermination(db: Db, candidate: WorkspaceOperationRow, input: {
  reason: string; message: string; finishedAt: Date; provenance?: Record<string, unknown>;
}): Promise<boolean> {
  const claimed = await db
    .update(workspaceOperations)
    .set({
      status: "failed",
      stderrExcerpt: appendExcerpt(candidate.stderrExcerpt ?? "", input.message),
      metadata: combineMetadata(candidate.metadata as Record<string, unknown> | null, {
        reconciled: true,
        reconciliationReason: input.reason,
        reconciledAt: input.finishedAt.toISOString(),
        ...(input.provenance ?? {}),
      }),
      finishedAt: input.finishedAt,
      updatedAt: input.finishedAt,
    })
    .where(
      and(
        eq(workspaceOperations.id, candidate.id),
        eq(workspaceOperations.status, "running"),
        candidate.updatedAt
          ? updatedAtUnchanged(candidate.updatedAt)
          : isNull(workspaceOperations.updatedAt),
      ),
    )
    .returning({ id: workspaceOperations.id })
    .then((rows) => rows[0] ?? null);
  if (claimed) liveRuntimeControlOperationIds.delete(candidate.id);
  return claimed !== null;
}

async function appendRuntimeControlReconciliationLog(db: Db, candidate: WorkspaceOperationRow, message: string,
  finishedAt: Date) {
  if (!candidate.logStore || !candidate.logRef) return;
  const logStore = getWorkspaceOperationLogStore();
  const handle = { store: candidate.logStore as "local_file", logRef: candidate.logRef };
  try {
    await logStore.append(handle, { stream: "stderr", chunk: message, ts: finishedAt.toISOString() });
    const finalized = await logStore.finalize(handle);
    await db
      .update(workspaceOperations)
      .set({
        logBytes: finalized.bytes,
        logSha256: finalized.sha256,
        logCompressed: finalized.compressed,
        updatedAt: new Date(),
      })
      .where(eq(workspaceOperations.id, candidate.id));
  } catch {
    // The terminal row and stderr excerpt stay inspectable even when the external log
    // file from the previous process is gone.
  }
}

/**
 * Settle of the `workspace_runtime_control_operation` ownership kind (plan Phase 2).
 *
 * The shared reconciler calls this only after the stamped owner process was proven gone
 * (dead or reused PID in its own PID space). It fails exactly that operation, the same
 * way the pre-control sweep does, so a workspace stranded by a crashed server frees
 * itself without waiting for the next control request. It never touches an operation
 * this process is driving, and an owner that re-stamped since the proof keeps its row.
 */
export async function settleRuntimeControlOperation(db: Db, record: { recordId: string; owner: { kind: string; stamp?: unknown } },
  context: { now: Date; proof: OwnerProof }): Promise<{ settled: boolean; reason: string }> {
  if (liveRuntimeControlOperationIds.has(record.recordId)) return { settled: false, reason: "operation_live_in_this_process" };
  if (record.owner.kind !== "process") return { settled: false, reason: "owner_not_provable" };
  const proven = record.owner.stamp as LocalOwnerStamp;
  const candidate = await db.select().from(workspaceOperations)
    .where(and(eq(workspaceOperations.id, record.recordId), eq(workspaceOperations.status, "running")))
    .then((rows) => rows[0] ?? null);
  if (!candidate) return { settled: false, reason: "operation_no_longer_running" };
  const action = readRuntimeControlAction(candidate.metadata);
  const current = runtimeControlOperationOwnerStamp(candidate.metadata);
  if (!action || !current || current.pid !== proven.pid || current.bootId !== proven.bootId
    || current.processSpace !== proven.processSpace || current.processStartedAt !== proven.processStartedAt) {
    return { settled: false, reason: "owner_changed_since_proof" };
  }
  const finishedAt = context.now;
  const message = `Reconciled stale managed runtime ${action} operation: the owning server process (pid ${current.pid}) `
    + `is gone (${context.proof.reason}), so the operation was failed to release the execution workspace for retry or stop.\n`;
  let publication: ActivityPublication | undefined;
  const claimed = await db.transaction(async (transaction) => {
    const tx = transaction as unknown as Db;
    if (!await claimRuntimeControlTermination(tx, candidate, {
      reason: "orphaned_runtime_control", message, finishedAt,
      provenance: { reconciledBy: "ownership-reconciler", ownerProof: context.proof.reason },
    })) return false;
    publication = (await persistActivity(tx, {
      companyId: candidate.companyId, actorType: "system", actorId: "ownership-reconciler",
      action: "workspace_operation.reconciled", entityType: "workspace_operation", entityId: candidate.id,
      runId: candidate.heartbeatRunId, issueId: candidate.issueId,
      details: { reason: "orphaned_runtime_control", action, proof: context.proof.reason,
        executionWorkspaceId: candidate.executionWorkspaceId },
    })).publication;
    return true;
  });
  if (!claimed) return { settled: false, reason: "operation_no_longer_running" };
  if (publication) publishActivity(publication);
  await appendRuntimeControlReconciliationLog(db, candidate, message, finishedAt);
  return { settled: true, reason: context.proof.reason };
}

export function workspaceOperationService(db: Db) {
  const instanceSettings = instanceSettingsService(db);
  const logStore = getWorkspaceOperationLogStore();

  async function getById(id: string) {
    const row = await db
      .select()
      .from(workspaceOperations)
      .where(eq(workspaceOperations.id, id))
      .then((rows) => rows[0] ?? null);
    return row ? toWorkspaceOperation(row) : null;
  }

  /**
   * Terminalize `running` managed runtime-control operations that no live owner can still
   * be driving, and return the ones that are genuinely still live.
   *
   * Recovery is bounded on both axes: an operation owned by another server process is only
   * reclaimed after {@link RUNTIME_CONTROL_STALE_AFTER_MS} without a heartbeat, and the
   * terminalizing UPDATE is a compare-and-swap on `updated_at`, so an owner that heartbeats
   * concurrently keeps its operation. Only this process's own abandoned operations (owned
   * by us but no longer tracked in-process) are reclaimed without waiting.
   */
  async function sweepRuntimeControlOperations(
    executionWorkspaceId: string | null | undefined,
    options?: { now?: Date; staleAfterMs?: number },
  ) {
    const now = options?.now ?? new Date();
    const staleAfterMs = options?.staleAfterMs ?? RUNTIME_CONTROL_STALE_AFTER_MS;
    const candidates = await db
      .select()
      .from(workspaceOperations)
      .where(
        executionWorkspaceId
          ? and(
              eq(workspaceOperations.executionWorkspaceId, executionWorkspaceId),
              eq(workspaceOperations.status, "running"),
            )
          : eq(workspaceOperations.status, "running"),
      );

    const reconciledIds: string[] = [];
    const live: WorkspaceOperation[] = [];

    for (const candidate of candidates) {
      // Migration owns the workspace until its explicit publication/repair. It
      // has no runtime-control action stamp and must never be swept as abandoned.
      if (candidate.phase === "remote_workspace_migration") {
        live.push(toWorkspaceOperation(candidate));
        continue;
      }
      const action = readRuntimeControlAction(candidate.metadata);
      if (!action) continue;

      const owner = readRuntimeControlOwner(candidate.metadata);
      const lastSignalAt = owner
        ? new Date(owner.heartbeatAt)
        : (candidate.updatedAt ?? candidate.startedAt ?? new Date(0));
      const silentForMs = now.getTime() - lastSignalAt.getTime();

      const ownedByThisProcess = owner?.ownerId === RUNTIME_CONTROL_OWNER_ID;
      const abandonedByThisProcess = ownedByThisProcess && !liveRuntimeControlOperationIds.has(candidate.id);
      const ownedHereAndLive = ownedByThisProcess && liveRuntimeControlOperationIds.has(candidate.id);
      // A previous server process proven gone (shared prover: dead or reused PID in
      // this PID space) cannot heartbeat again, so its operation is recoverable at
      // once. An unprovable owner (another host, no recorded PID space, a live PID
      // with no start time) keeps the heartbeat lease below as its takeover fence.
      const ownerStamp = owner && !ownedByThisProcess ? runtimeControlOperationOwnerStamp(candidate.metadata) : null;
      const ownerProcessGone = ownerStamp !== null && (await proveOwnerGone(ownerStamp)).verdict === "gone";

      if (ownedHereAndLive) {
        // This process is driving it right now; its own time budget is what terminalizes it.
        live.push(toWorkspaceOperation(candidate));
        continue;
      }
      if (!abandonedByThisProcess && !ownerProcessGone && silentForMs < staleAfterMs) {
        live.push(toWorkspaceOperation(candidate));
        continue;
      }

      const finishedAt = new Date();
      const reconciliationMessage =
        `Reconciled stale managed runtime ${action} operation: ${
          ownerProcessGone
            ? `the owning server process (pid ${owner?.pid}) is gone`
            : abandonedByThisProcess
              ? "the owning request no longer exists"
              : `no live owner has reported progress for ${Math.round(silentForMs / 1000)}s`
        }, so the operation was failed to release the execution workspace for retry or stop.\n`;
      const claimed = await claimRuntimeControlTermination(db, candidate, {
        reason: abandonedByThisProcess ? "abandoned_runtime_control" : "orphaned_runtime_control",
        message: reconciliationMessage, finishedAt,
      });
      if (!claimed) {
        // Someone else moved the row; re-read so callers see the current truth.
        const refreshed = await getById(candidate.id);
        if (refreshed?.status === "running") live.push(refreshed);
        continue;
      }
      reconciledIds.push(candidate.id);
      await appendRuntimeControlReconciliationLog(db, candidate, reconciliationMessage, finishedAt);
    }

    return { reconciled: reconciledIds.length, operationIds: reconciledIds, live };
  }

  return {
    getById,

    /**
     * Bounded recovery entrypoint. Safe to call on startup and before every managed control.
     */
    async reconcileStaleRuntimeControlOperations(
      executionWorkspaceId?: string | null,
      options?: { now?: Date; staleAfterMs?: number },
    ) {
      const result = await sweepRuntimeControlOperations(executionWorkspaceId, options);
      return { reconciled: result.reconciled, operationIds: result.operationIds };
    },

    /**
     * Refuse a managed runtime control while another one is genuinely live for the same
     * execution workspace. Stale operations are recovered first, so a workspace stranded by
     * a dead request or a previous server process becomes controllable again on its own.
     */
    async assertRuntimeControlAvailable(input: {
      executionWorkspaceId: string;
      action: string;
      options?: { now?: Date; staleAfterMs?: number };
    }) {
      const { live } = await sweepRuntimeControlOperations(input.executionWorkspaceId, input.options);
      const blocking = live[0];
      if (!blocking) return;
      const owner = readRuntimeControlOwner(blocking.metadata);
      throw conflict("A managed runtime control operation is already in progress for this execution workspace.", {
        code: "workspace_runtime_control_in_progress",
        executionWorkspaceId: input.executionWorkspaceId,
        activeAction: readRuntimeControlAction(blocking.metadata) ?? owner?.action ?? null,
        requestedAction: input.action,
        activeOperationId: blocking.id,
        startedAt: blocking.startedAt instanceof Date ? blocking.startedAt.toISOString() : blocking.startedAt,
        remediation:
          "Wait for the active operation to reach a terminal state before retrying; abandoned operations are recovered automatically.",
      });
    },

    createRecorder(input: {
      companyId: string;
      heartbeatRunId?: string | null;
      executionWorkspaceId?: string | null;
      issueId?: string | null;
    }): WorkspaceOperationRecorder {
      let executionWorkspaceId = input.executionWorkspaceId ?? null;
      const createdIds: string[] = [];
      let hasFinalization = false;

      return {
        async attachExecutionWorkspaceId(nextExecutionWorkspaceId) {
          executionWorkspaceId = nextExecutionWorkspaceId ?? null;
          if (!executionWorkspaceId || createdIds.length === 0) return;
          await db.transaction(async tx => {
            if (hasFinalization) await notifyTerminalWorkspaceWork(tx, `workspace:${executionWorkspaceId}`);
            await tx
              .update(workspaceOperations)
              .set({ executionWorkspaceId, updatedAt: new Date() })
              .where(and(eq(workspaceOperations.companyId, input.companyId), inArray(workspaceOperations.id, createdIds)));
          });
        },

        async recordOperation(recordInput) {
          async function writeState<T>(write: (database: Db) => Promise<T>): Promise<T> {
            if (recordInput.phase !== "workspace_finalize" || (!input.heartbeatRunId && !executionWorkspaceId && !input.issueId)) return write(db);
            return retryTransientLockContention(() => db.transaction(async tx => {
              if (executionWorkspaceId) await notifyTerminalWorkspaceWork(tx, `workspace:${executionWorkspaceId}`);
              else if (input.issueId) await notifyTerminalWorkspaceWork(tx, `issue:${input.issueId}`);
              if (!input.heartbeatRunId) {
                // An export clears barriers for every issue sharing this workspace.
                if (executionWorkspaceId) await notifyAttentionRetentionWork(tx, { companyId: input.companyId, sourceKind: "blocker_attention" });
                else await notifyIssueAttentionRetentionWork(tx, { companyId: input.companyId, issueId: input.issueId ?? undefined });
                return write(tx as unknown as Db);
              }
              await notifyNativeResultCommit(tx, { companyId: input.companyId,
                runId: input.heartbeatRunId!, issueId: input.issueId ?? undefined });
              await notifyNativeWorkspaceFinalization(tx, { companyId: input.companyId,
                runId: input.heartbeatRunId!, issueId: input.issueId ?? undefined });
              await notifyNativeStatusReassessment(tx, { companyId: input.companyId,
                runId: input.heartbeatRunId!, issueId: input.issueId ?? undefined });
              return write(tx as unknown as Db);
            }));
          }
          const currentUserRedactionOptions = {
            enabled: (await instanceSettings.getGeneral()).censorUsernameInLogs,
          };
          const startedAt = new Date();
          const id = randomUUID();
          const handle = await logStore.begin({
            companyId: input.companyId,
            operationId: id,
          });

          let stdoutExcerpt = "";
          let stderrExcerpt = "";
          const append = async (stream: "stdout" | "stderr" | "system", chunk: string | null | undefined) => {
            if (!chunk) return;
            const sanitizedChunk = redactCurrentUserText(chunk, currentUserRedactionOptions);
            if (stream === "stdout") stdoutExcerpt = appendExcerpt(stdoutExcerpt, sanitizedChunk);
            if (stream === "stderr") stderrExcerpt = appendExcerpt(stderrExcerpt, sanitizedChunk);
            await logStore.append(handle, {
              stream,
              chunk: sanitizedChunk,
              ts: new Date().toISOString(),
            });
          };

          // Managed runtime controls get an ownership stamp so bounded recovery can tell a
          // slow-but-live operation from one abandoned by a dead request or server process.
          const runtimeControlAction = readRuntimeControlAction(recordInput.metadata);
          let currentMetadata = runtimeControlAction
            ? {
                ...(recordInput.metadata ?? {}),
                runtimeControlOwner: currentRuntimeControlOwner(runtimeControlAction, startedAt),
              }
            : recordInput.metadata ?? null;
          // Finalize attempts record the process that runs them (no I/O), so
          // the shared ownership path can settle one whose owner died mid-copyback.
          const finalizeAttempt = recordInput.phase === "workspace_finalize";
          const localCommand = !runtimeControlAction && LOCAL_WORKSPACE_COMMAND_PHASES.includes(recordInput.phase);
          if (finalizeAttempt) {
            currentMetadata = { ...(currentMetadata ?? {}), finalizeOwner: currentControllerProcessStamp() };
            liveOwnerStampedOperationIds.add(id);
          } else if (localCommand) {
            currentMetadata = { ...(currentMetadata ?? {}), commandOwner: currentControllerProcessStamp() };
            liveOwnerStampedOperationIds.add(id);
          }

          // Claim in-process before the row exists, so there is no ordering in which a recovery
          // sweep can observe an operation stamped by this process but not yet tracked by it —
          // which is the one state that would let recovery terminalize a genuinely live start.
          if (runtimeControlAction) liveRuntimeControlOperationIds.add(id);

          try {
            let published = false;
            const insertRunning = (database: Db) => database.insert(workspaceOperations).values({
              id,
              companyId: input.companyId,
              executionWorkspaceId,
              heartbeatRunId: input.heartbeatRunId ?? null,
              issueId: input.issueId ?? null,
              phase: recordInput.phase,
              command: recordInput.command ?? null,
              cwd: recordInput.cwd ?? null,
              status: "running",
              logStore: handle.store,
              logRef: handle.logRef,
              metadata: redactCurrentUserValue(
                currentMetadata,
                currentUserRedactionOptions,
              ) as Record<string, unknown> | null,
              startedAt,
              updatedAt: startedAt,
            });
            const publish = async () => {
              if (runtimeControlAction || localCommand) {
                // Wake the ownership worker (on any server) before the row it
                // announces, so a quiet worker starts watching this owner.
                await db.transaction(async tx => {
                  await notifyDeliveryWork(tx, DELIVERY_QUEUES.ownershipInvariantReport,
                    JSON.stringify({ companyId: input.companyId, operationId: id }));
                  await insertRunning(tx as unknown as Db);
                });
              } else {
                await writeState(insertRunning);
              }
              published = true;
            };
            if (recordInput.admit) await recordInput.admit(publish);
            else await publish();
            if (!published) throw new Error("Workspace operation admission did not publish its running row");
          } catch (insertError) {
            liveRuntimeControlOperationIds.delete(id);
            liveOwnerStampedOperationIds.delete(id);
            throw insertError;
          }
          createdIds.push(id);
          if (recordInput.phase === "workspace_finalize") {
            hasFinalization = true;
            crashPoint("workspace.finalize.after_start_before_copyback");
          }

          let heartbeatTimer: NodeJS.Timeout | null = null;
          let timeoutTimer: NodeJS.Timeout | null = null;
          if (runtimeControlAction) {
            heartbeatTimer = setInterval(() => {
              const heartbeatAt = new Date();
              currentMetadata = combineMetadata(currentMetadata, {
                runtimeControlOwner: currentRuntimeControlOwner(runtimeControlAction, heartbeatAt),
              });
              void db
                .update(workspaceOperations)
                .set({
                  metadata: redactCurrentUserValue(
                    currentMetadata,
                    currentUserRedactionOptions,
                  ) as Record<string, unknown> | null,
                  updatedAt: heartbeatAt,
                })
                .where(and(eq(workspaceOperations.id, id), eq(workspaceOperations.status, "running")))
                .catch(() => undefined);
            }, RUNTIME_CONTROL_HEARTBEAT_MS);
            heartbeatTimer.unref?.();
          }

          const reportProgress = async (progress: {
            metadata?: Record<string, unknown> | null;
            system?: string | null;
          }) => {
            await append("system", progress.system ?? null);
            currentMetadata = combineMetadata(currentMetadata, progress.metadata);
            await db
              .update(workspaceOperations)
              .set({
                metadata: redactCurrentUserValue(
                  currentMetadata,
                  currentUserRedactionOptions,
                ) as Record<string, unknown> | null,
                stdoutExcerpt: stdoutExcerpt || null,
                stderrExcerpt: stderrExcerpt || null,
                updatedAt: new Date(),
              })
              .where(and(eq(workspaceOperations.id, id), eq(workspaceOperations.status, "running")));
          };

          const timeoutMs = recordInput.timeoutMs ?? defaultRuntimeControlTimeoutMs(runtimeControlAction);
          const runWithActivity = async () => {
            const nativeFinalization = recordInput.phase === "workspace_finalize"
              && recordInput.metadata?.owningService === "native_workspace_finalizer"
              && input.heartbeatRunId && input.issueId;
            if (nativeFinalization) liveNativeFinalizationOperations.set(id, {
              operationId: id, companyId: input.companyId,
              runId: input.heartbeatRunId!, issueId: input.issueId!,
            });
            try {
              return await recordInput.run(reportProgress);
            } finally {
              // Join the underlying callback, even if the recorder's timeout
              // already fired. A deadline cannot prove physical export stopped.
              liveNativeFinalizationOperations.delete(id);
            }
          };
          const settle = async () => {
            if (!timeoutMs || timeoutMs <= 0) return await runWithActivity();
            const timeout = new Promise<never>((_resolve, reject) => {
              timeoutTimer = setTimeout(
                () => reject(new WorkspaceOperationTimeoutError(timeoutMs, runtimeControlAction)),
                timeoutMs,
              );
              timeoutTimer.unref?.();
            });
            return await Promise.race([runWithActivity(), timeout]);
          };

          try {
            const result = await settle();
            if (recordInput.phase === "workspace_finalize") crashPoint("workspace.finalize.after_copyback_before_done");
            await append("system", result.system ?? null);
            await append("stdout", result.stdout ?? null);
            await append("stderr", result.stderr ?? null);
            const finalized = await logStore.finalize(handle);
            const finishedAt = new Date();
            const row = await writeState(database => database
              .update(workspaceOperations)
              .set({
                executionWorkspaceId,
                status: result.status ?? "succeeded",
                exitCode: result.exitCode ?? null,
                stdoutExcerpt: stdoutExcerpt || null,
                stderrExcerpt: stderrExcerpt || null,
                logBytes: finalized.bytes,
                logSha256: finalized.sha256,
                logCompressed: finalized.compressed,
                metadata: redactCurrentUserValue(
                  combineMetadata(currentMetadata, result.metadata),
                  currentUserRedactionOptions,
                ) as Record<string, unknown> | null,
                finishedAt,
                updatedAt: finishedAt,
              })
              .where(eq(workspaceOperations.id, id))
              .returning()
              .then((rows) => rows[0] ?? null));
            if (!row) throw notFound("Workspace operation not found");
            return toWorkspaceOperation(row);
          } catch (error) {
            // The log file is best-effort once the operation has failed: a log write error (for
            // example ENOSPC on a full disk) must neither strand this row in `running` nor replace
            // the operation's own error. The excerpt still records the message.
            await append("stderr", error instanceof Error ? error.message : String(error)).catch(() => undefined);
            const finalized = await logStore.finalize(handle).catch(() => null);
            const finishedAt = new Date();
            await writeState(database => database
              .update(workspaceOperations)
              .set({
                executionWorkspaceId,
                status: "failed",
                stdoutExcerpt: stdoutExcerpt || null,
                stderrExcerpt: stderrExcerpt || null,
                logBytes: finalized?.bytes ?? null,
                logSha256: finalized?.sha256 ?? null,
                logCompressed: finalized?.compressed ?? false,
                // Only managed controls carry a failure reason; other phases keep the metadata
                // they were recorded with.
                ...(runtimeControlAction
                  ? {
                      metadata: redactCurrentUserValue(
                        combineMetadata(currentMetadata, {
                          failureReason: error instanceof WorkspaceOperationTimeoutError
                            ? "runtime_control_timeout"
                            : "runtime_control_error",
                        }),
                        currentUserRedactionOptions,
                      ) as Record<string, unknown> | null,
                    }
                  : {}),
                finishedAt,
                updatedAt: finishedAt,
              })
              .where(eq(workspaceOperations.id, id)));
            throw error;
          } finally {
            // Releasing the in-process claim before the request unwinds is what lets the very
            // next control call proceed, and lets recovery treat a leftover row as abandoned.
            if (heartbeatTimer) clearInterval(heartbeatTimer);
            if (timeoutTimer) clearTimeout(timeoutTimer);
            liveRuntimeControlOperationIds.delete(id);
            liveOwnerStampedOperationIds.delete(id);
          }
        },
      };
    },

    listForRun: async (runId: string, executionWorkspaceId?: string | null, companyId?: string | null) => {
      const runCondition = companyId
        ? and(eq(workspaceOperations.companyId, companyId), eq(workspaceOperations.heartbeatRunId, runId))!
        : eq(workspaceOperations.heartbeatRunId, runId);

      const queryRunRows = () => db
        .select()
        .from(workspaceOperations)
        .where(runCondition)
        .orderBy(asc(workspaceOperations.startedAt), asc(workspaceOperations.createdAt), asc(workspaceOperations.id));

      if (!executionWorkspaceId) {
        const rows = await queryRunRows();
        return rows.map(toWorkspaceOperation);
      }

      const cleanupCondition = companyId
        ? and(
            eq(workspaceOperations.companyId, companyId),
            eq(workspaceOperations.executionWorkspaceId, executionWorkspaceId),
            isNull(workspaceOperations.heartbeatRunId),
          )!
        : and(
            eq(workspaceOperations.executionWorkspaceId, executionWorkspaceId),
            isNull(workspaceOperations.heartbeatRunId),
          )!;

      // Split the disjoint run-scoped and workspace-null-run predicates into two
      // parallel indexed queries instead of a single OR/BitmapOr plan.
      const [runRows, cleanupRows] = await Promise.all([
        queryRunRows(),
        db
          .select()
          .from(workspaceOperations)
          .where(cleanupCondition)
          .orderBy(asc(workspaceOperations.startedAt), asc(workspaceOperations.createdAt), asc(workspaceOperations.id)),
      ]);

      if (cleanupRows.length === 0) return runRows.map(toWorkspaceOperation);
      if (runRows.length === 0) return cleanupRows.map(toWorkspaceOperation);

      const toEpochMs = (value: Date | string) => (value instanceof Date ? value.getTime() : new Date(value).getTime());
      const merged = [...runRows, ...cleanupRows].sort((a, b) => {
        const startedDiff = toEpochMs(a.startedAt) - toEpochMs(b.startedAt);
        if (startedDiff !== 0) return startedDiff;
        const createdDiff = toEpochMs(a.createdAt) - toEpochMs(b.createdAt);
        if (createdDiff !== 0) return createdDiff;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });

      return merged.map(toWorkspaceOperation);
    },

    listForExecutionWorkspace: async (executionWorkspaceId: string, companyId?: string | null) => {
      const rows = await db
        .select()
        .from(workspaceOperations)
        .where(
          companyId
            ? and(
                eq(workspaceOperations.companyId, companyId),
                eq(workspaceOperations.executionWorkspaceId, executionWorkspaceId),
              )!
            : eq(workspaceOperations.executionWorkspaceId, executionWorkspaceId),
        )
        .orderBy(desc(workspaceOperations.startedAt), desc(workspaceOperations.createdAt));
      return rows.map(toWorkspaceOperation);
    },

    readLog: async (operationId: string, opts?: { offset?: number; limitBytes?: number }) => {
      const operation = await getById(operationId);
      if (!operation) throw notFound("Workspace operation not found");
      if (!operation.logStore || !operation.logRef) throw notFound("Workspace operation log not found");

      const result = await logStore.read(
        {
          store: operation.logStore as "local_file",
          logRef: operation.logRef,
        },
        opts,
      );

      return {
        operationId,
        store: operation.logStore,
        logRef: operation.logRef,
        ...result,
        // Workspace-operation log chunks are sanitized before append-time storage.
        // Returning the stored chunk avoids another whole-string rewrite per poll.
        content: result.content,
      };
    },
  };
}

export { toWorkspaceOperation };
