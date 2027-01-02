import type { heartbeatRuns } from "@paperclipai/db";
import { sql, type SQLWrapper } from "drizzle-orm";
import { currentControllerBootId } from "./controller-process-identity.js";

type Run = Pick<typeof heartbeatRuns.$inferSelect, "status" | "startedAt" | "finishedAt" | "runtimeMode" | "errorCode" | "error" | "resultJson" | "controllerBootId">
  & Partial<Pick<typeof heartbeatRuns.$inferSelect, "runnerProfileJson">>;
const SOURCES = ["operator", "queued_message", "shutdown", "provider", "transport", "control_plane", "controller_lease", "unknown"] as const;
export type CancellationSource = typeof SOURCES[number];
export interface RunCancellation {
  source: CancellationSource;
  expected: boolean;
  initiator: { type: "user" | "agent" | "system" | "provider"; id?: string };
  reason: string;
  recordedAt: string;
}

/** Server-owned local evidence. Sentry receives only the closed labels below. */
export function readRunCancellation(result: Run["resultJson"] | undefined): RunCancellation | null {
  const value = result?.cancellation;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  const initiator = entry.initiator as Record<string, unknown> | undefined;
  if (!SOURCES.includes(entry.source as CancellationSource) || typeof entry.expected !== "boolean" ||
      !initiator || !["user", "agent", "system", "provider"].includes(initiator.type as string) ||
      typeof entry.reason !== "string" || typeof entry.recordedAt !== "string") return null;
  return { source: entry.source as CancellationSource, expected: entry.expected,
    initiator: { type: initiator.type as RunCancellation["initiator"]["type"],
      ...(typeof initiator.id === "string" ? { id: initiator.id } : {}) },
    reason: entry.reason.slice(0, 512), recordedAt: entry.recordedAt };
}

export function requestedRunCancellation(result: Run["resultJson"], reason: string): RunCancellation {
  const queued = typeof result?.queuedCommentInterruptQueueId === "string";
  const actorType = result?.cancelledByActorType ?? result?.interruptedByActorType;
  const user = actorType === "user" || actorType === "board" || typeof result?.cancelledByUserId === "string";
  const agent = actorType === "agent";
  const actorId = result?.cancelledByUserId ?? result?.cancelledByAgentId ?? result?.interruptedByActorId;
  const source: CancellationSource = queued ? "queued_message" : user ? "operator" : "control_plane";
  return { source, expected: true, initiator: {
    type: user ? "user" : agent ? "agent" : "system",
    ...(typeof actorId === "string" ? { id: actorId } : {}),
  }, reason: reason.slice(0, 512), recordedAt: new Date().toISOString() };
}

const LEGACY_CONTROLLER_LEASE_LOSS_CAUSES = ["renewal_rejected", "renewal_deadline", "renewal_error"] as const;
export type LegacyControllerLeaseLossCause = typeof LEGACY_CONTROLLER_LEASE_LOSS_CAUSES[number];
const controllerLeaseLossReason = (cause: LegacyControllerLeaseLossCause) => `Legacy controller lease lost (${cause})`;

/** The host aborted its own adapter after losing durable run ownership. */
export function controllerLeaseLossCancellation(cause: LegacyControllerLeaseLossCause): RunCancellation {
  return { source: "controller_lease", expected: false, initiator: { type: "system" },
    reason: controllerLeaseLossReason(cause), recordedAt: new Date().toISOString() };
}

/** Closed cause label for diagnostics; only the server-written reason matches. */
export function readControllerLeaseLossCause(cancellation: RunCancellation): LegacyControllerLeaseLossCause | null {
  if (cancellation.source !== "controller_lease") return null;
  return LEGACY_CONTROLLER_LEASE_LOSS_CAUSES.find(cause => cancellation.reason === controllerLeaseLossReason(cause)) ?? null;
}

/** Watchdog timings at the moment the lease was lost, in milliseconds. */
export interface LegacyControllerLeaseLossTiming {
  sinceRenewalMs: number;
  renewalPendingMs: number | null;
  deadlineLateMs: number | null;
  renewalCount: number;
}
/** Read-side record: a `null` timing is dropped, so every present timing is a number. */
export type LegacyControllerLeaseLoss = { cause: LegacyControllerLeaseLossCause }
  & Partial<Record<keyof LegacyControllerLeaseLossTiming, number>>;

const MAX_LEASE_LOSS_TIMING = 86_400_000;
const leaseLossTimingValue = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(Math.round(value), MAX_LEASE_LOSS_TIMING) : undefined;

/** Closed cause and bounded counters only; unknown keys and values are dropped. */
export function readControllerLeaseLoss(value: unknown): LegacyControllerLeaseLoss | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const cause = LEGACY_CONTROLLER_LEASE_LOSS_CAUSES.find(label => label === record.cause);
  if (!cause) return null;
  const loss: LegacyControllerLeaseLoss = { cause };
  for (const field of ["sinceRenewalMs", "renewalPendingMs", "deadlineLateMs", "renewalCount"] as const) {
    const timing = leaseLossTimingValue(record[field]);
    if (timing !== undefined) loss[field] = timing;
  }
  return loss;
}

/** A queue admission wait has no provider attempt to retry. Historical rows can
 * carry unknown cancellation provenance, so use the queue's original receipt. */
export function isQueuedDependencyWait(run: Pick<Run, "status" | "errorCode" | "resultJson"> & Partial<Pick<Run, "runtimeMode" | "startedAt">>): boolean {
  const source = run.resultJson?.timeoutSource;
  const queueReceipt = (source === "dependency_gate" && run.runtimeMode === "legacy") ||
    (source === "stale_queued_run_gate" && (run.runtimeMode === "legacy" || run.runtimeMode === "native"));
  return run.status === "cancelled" && queueReceipt && run.startedAt === null &&
    run.errorCode === "issue_dependencies_blocked" && run.resultJson?.stopReason === run.errorCode &&
    run.resultJson?.timeoutFired !== true;
}

/** Preserve recorded stop intent when adapter completion replaces resultJson. */
export function cancellationResultJson(run: Run, status: string, patch?: Run["resultJson"], errorCode?: string | null, error?: string | null): Run["resultJson"] {
  if (status !== "cancelled" && status !== "interrupted") return patch ?? run.resultJson;
  const result = { ...run.resultJson, ...patch };
  const previous = readRunCancellation(run.resultJson);
  let cancellation = previous?.expected ? previous : readRunCancellation(patch) ?? previous;
  const code = errorCode ?? run.errorCode;
  if (!cancellation) {
    if (isQueuedDependencyWait({ ...run, status, errorCode: code, resultJson: result })) {
      cancellation = requestedRunCancellation(result, "Waiting for task dependencies to resolve");
    } else if (code === "server_shutdown_interrupted") {
      cancellation = { source: "shutdown", expected: true, initiator: { type: "system" },
        reason: "Server shutdown interrupted execution", recordedAt: new Date().toISOString() };
    } else if (result.cancelledByActorType || result.cancelledByUserId || result.interruptedByActorType || result.queuedCommentInterruptQueueId) {
      cancellation = requestedRunCancellation(result, error ?? run.error ?? "Execution stopped");
    } else {
      const source = code === "duplex_channel_lost" ? "transport" : result.status === "cancelled" ? "provider" : "unknown";
      const description = source === "provider" ? "Provider cancelled execution"
        : source === "transport" ? "Connection to the execution provider was lost"
        : "Execution stopped without a recorded cancellation request";
      const detail = error ?? run.error;
      cancellation = { source, expected: false, initiator: { type: source === "provider" ? "provider" : "system" },
        reason: (!detail || /^cancelled\.?$/i.test(detail) ? description : `${description}: ${detail}`).slice(0, 512),
        recordedAt: new Date().toISOString() };
    }
  }
  return { ...result, cancellation };
}

/** A lease loss this process's own watchdog caused: the run was still stamped
 * with this boot's controller id, so the loss is a stalled renewal (an event
 * loop or database stall), not an ownership change. A loss recorded by an
 * earlier boot is not retryable here: this process cannot prove what that
 * controller left behind, so the run keeps its reconciliation hold. */
function isSameBootControllerLeaseLoss(run: Run, cancellation: RunCancellation): boolean {
  if (cancellation.source !== "controller_lease") return false;
  // A rejected renewal is the watcher's proof that the durable row no longer
  // carries this boot's lease (revoked, reaped or expired), so its abort is an
  // ownership change, not a stalled renewal. Never retry it.
  if (readControllerLeaseLossCause(cancellation) === "renewal_rejected") return false;
  return Boolean(run.controllerBootId) && run.controllerBootId === currentControllerBootId();
}

/** A same-boot controller-lease loss that aborted the run before provider
 * settlement is a transport interruption, like a lost duplex channel. Only a
 * foreign lease loss or an earlier boot's hold stays a reconciliation hold. */
function isRetryableCancellationSource(run: Run, cancellation: RunCancellation): boolean {
  return cancellation.source === "provider" || cancellation.source === "transport" ||
    isSameBootControllerLeaseLoss(run, cancellation);
}

function hasCompletedEmptyToolInventory(run: Run): boolean {
  return run.resultJson?.acpToolInventoryComplete === true && run.resultJson?.acpPendingToolCount === 0;
}

/** Explicit inventory evidence of outstanding provider work. When the record
 * says tools are pending or the inventory never closed, no retry path may
 * override it. */
function hasPendingToolInventory(run: Run): boolean {
  if (run.resultJson?.acpToolInventoryComplete === false) return true;
  return typeof run.resultJson?.acpPendingToolCount === "number" && run.resultJson.acpPendingToolCount > 0;
}

const GATEWAY_EXECUTION_BOUNDARIES = ["pre_dispatch", "settled"] as const;
const GATEWAY_TERMINAL_STATUSES = ["ok", "error", "failed", "cancelled"] as const;

/** Read-side view of the adapter-written gateway remote-work receipt. Unknown
 * boundaries, non-terminal statuses and malformed shapes are dropped, so only
 * provable receipts pass. A "timeout" settlement is deliberately not terminal:
 * the gateway may still be running the attempt. */
function readGatewayExecutionReceipt(result: Run["resultJson"]): {
  boundary: (typeof GATEWAY_EXECUTION_BOUNDARIES)[number];
} | null {
  const value = result?.gatewayExecution;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const boundary = GATEWAY_EXECUTION_BOUNDARIES.find(label => label === record.boundary);
  if (!boundary) return null;
  if (boundary === "settled" && !(GATEWAY_TERMINAL_STATUSES as readonly unknown[]).includes(record.status)) return null;
  return { boundary };
}

/** The OpenClaw gateway adapter does not record ACP tool inventory, so the
 * adapter-written remote-work receipt is the termination evidence: "settled"
 * carries a terminal gateway status, "pre_dispatch" attests the agent request
 * never crossed the wire. Adapter type plus same-boot alone proves nothing:
 * a mid-flight kill leaves no receipt, so the reconciliation hold stays
 * (fail-closed for historical rows too). Explicit pending inventory holds
 * every adapter; other adapters still require a complete, empty inventory. */
function hasGatewaySafeRecovery(run: Run, cancellation: RunCancellation): boolean {
  const dispatch = run.runnerProfileJson?.adapterDispatch as Record<string, unknown> | undefined;
  if (dispatch?.adapterType !== "openclaw_gateway" || !isSameBootControllerLeaseLoss(run, cancellation)) return false;
  if (hasPendingToolInventory(run)) return false;
  return readGatewayExecutionReceipt(run.resultJson) !== null;
}

/** Eligibility only; admission still verifies process/lease shutdown and gates.
 * Historical ambiguous cancellations and outstanding tools stay held.
 */
export function canContinueCancelledRun(run: Run): boolean {
  const cancellation = readRunCancellation(run.resultJson);
  return run.status === "cancelled" && run.runtimeMode === "legacy" && Boolean(run.startedAt && run.finishedAt) &&
    cancellation?.expected === false && isRetryableCancellationSource(run, cancellation) &&
    (hasCompletedEmptyToolInventory(run) || (cancellation !== null && hasGatewaySafeRecovery(run, cancellation)));
}

/** The user's recorded Stop or interrupt on a settled run. A stopped native
 * run whose runner was unreachable can settle as `failed` once its transport
 * fails closed; the user's Stop request still bounds which messages are new. */
export function recordedUserStop(run: Pick<Run, "status" | "resultJson">) {
  if (run.status !== "cancelled" && run.status !== "failed") return null;
  const cancellation = readRunCancellation(run.resultJson);
  return cancellation && cancellation.initiator.type === "user" &&
    ["operator", "queued_message"].includes(cancellation.source) ? cancellation : null;
}

/** Presentation of a settled operator Stop; this does not grant replay authority. */
export function isAcknowledgedLegacyUserStop(run: Pick<Run, "status" | "resultJson"> & Partial<Pick<Run, "runtimeMode" | "startedAt" | "finishedAt">>): boolean {
  const cancellation = recordedUserStop(run);
  const receipt = run.resultJson?.executionCancellation as Record<string, unknown> | undefined;
  return run.status === "cancelled" && run.runtimeMode === "legacy" && Boolean(run.finishedAt)
    && cancellation?.source === "operator" && cancellation.expected
    && receipt?.state === "acknowledged" && (receipt.proof === "preparation_settled"
      || (receipt.proof === "cancelled_before_start" && run.startedAt === null));
}

/** The same bounded Stop evidence from already-extracted `cancellation` and `executionCancellation` fields. */
export function runStopPresentationFieldsJson(cancellation: SQLWrapper, executionCancellation: SQLWrapper) {
  return sql<Record<string, unknown>>`jsonb_build_object(
    'cancellation', jsonb_build_object(
      'source', left(${cancellation}->>'source', 32),
      'expected', ${cancellation}->'expected',
      'initiator', jsonb_build_object('type', left(${cancellation}->'initiator'->>'type', 32)),
      'reason', left(${cancellation}->>'reason', 512),
      'recordedAt', left(${cancellation}->>'recordedAt', 64)),
    'executionCancellation', jsonb_build_object(
      'state', left(${executionCancellation}->>'state', 32),
      'proof', left(${executionCancellation}->>'proof', 64)))`;
}

/** The same bounded Stop evidence for both task-page projections. */
export function runStopPresentationJson(result: SQLWrapper) {
  return runStopPresentationFieldsJson(sql`${result}->'cancellation'`, sql`${result}->'executionCancellation'`);
}

/** When a user's Stop or interrupt took effect for message ordering. A native
 * run finishes only after its provider stop and workspace save settle, which
 * can take many seconds. A message written after the Stop request is a new
 * direction even when that settlement finished later, so compare against the
 * recorded request rather than `finishedAt`. Other cancellations keep
 * `finishedAt`. */
export function userStopBoundaryAt(run: Pick<Run, "status" | "finishedAt" | "resultJson">): Date | null {
  if (!run.finishedAt) return null;
  const cancellation = recordedUserStop(run);
  if (!cancellation) return run.finishedAt;
  const requestedAt = new Date(cancellation.recordedAt);
  return Number.isFinite(requestedAt.getTime()) && requestedAt < run.finishedAt ? requestedAt : run.finishedAt;
}

export function isUnexpectedRunCancellation(run: Run): boolean {
  const bootstrap = run.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  return run.status === "cancelled" && Boolean(run.startedAt) &&
    !(bootstrap?.kind === "bootstrap" && bootstrap.providerWorkStarted === false) &&
    readRunCancellation(run.resultJson)?.expected !== true;
}
