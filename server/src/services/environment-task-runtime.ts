import { pluginTaskResumeRefused, resolvePluginTaskResume } from "./plugin-task-resume.js";
export { resolvePluginTaskResume } from "./plugin-task-resume.js";
import { attachSandboxCreation, environmentService } from "./environments.js";
import { createOwnedSandbox, queueSandboxCreationCleanup, recordSandboxCreationResource } from "./sandbox-creation-operations.js";
import { writeEnvironmentCleanup } from "./environment-cleanup-notifications.js";
import { releaseProviderRecoveryTransfers, stageProviderFreshWorkspace } from "./provider-fresh-workspace.js";
import { agentHarnessName, readWorkspaceProviderBinding } from "@paperclipai/shared";
import { pluginDriverSupportedAdapters } from "./plugin-environment-driver.js";
import {
  canReadStoppedPluginTaskCredential,
  readPluginTaskCredentialHandoffFailureReason,
  readPluginTaskCredentialWritebackDiagnostic,
  settlePluginTaskCredentialHandoff,
  type PluginTaskCredentialHandoffFailureReason,
  type PluginTaskCredentialWritebackDiagnostic,
} from "./plugin-task-credential-writeback.js";
import { logger } from "../middleware/logger.js";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { retiredReusableLeasePredecessors } from "./environment-lease-handoff.js";
import { environmentLeases, executionWorkspaces, environments, heartbeatRuns, issues, projects, type Db } from "@paperclipai/db";
import { freshWorkspaceSchema, environmentTaskOperationSchema, parseEnvironmentTaskResult,
  environmentTaskErrorData, readEnvironmentTaskErrorDiagnostic, JsonRpcCallError, PLUGIN_RPC_ERROR_CODES,
  environmentTaskErrorCodeData, PluginEnvironmentTaskError, readEnvironmentTaskErrorCode, ENVIRONMENT_TASK_ERROR_CODES,
  PluginWorkspaceOperationError, readWorkspaceOperationFailureReason, WORKSPACE_OPERATION_FAILURE_REASONS,
  workspaceOperationErrorData,
  type HostToWorkerMethodName, type HostToWorkerMethods, type PluginEnvironmentTaskOperation, type PluginEnvironmentTaskResult,
  type PluginEnvironmentTaskErrorCode, type PluginWorkspaceOperationFailureReason } from "@paperclipai/plugin-sdk";
import { workspaceProviderFailureMessage } from "./workspace-provider-failure.js";
import { pluginRegistryService } from "./plugin-registry.js";
import { remoteTerminationReceipt } from "./remote-execution-termination.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { NativeExecutionContext } from "./native-runtime/native-execution-context.js";
import { runnerStateRequestsFreshBootstrap } from "./native-runtime/remote-runner-recovery-diagnostics.js";
import { pluginAgentRuntimeIdentity } from "./plugin-agent-runtime-state.js";
import { runnerLaunchPreparationDigest, runnerLaunchRunDigest } from "../vendor/paperclip-runner/index.js";
import { assertPluginTaskOwnershipDispatch, PluginTaskOwnershipPendingError, readyPortableTaskSource, reconcilePluginTaskAdmission, withoutPortableTaskHandoff } from "./plugin-task-ownership.js";
import { withoutReusableLeaseHandoff } from "./environment-lease-handoff.js";
import { openPluginStartupWindow } from "./run-startup-stage.js";

export type PluginTaskDescription = Extract<PluginEnvironmentTaskResult, { kind: "description" }>;

const PLUGIN_RPC_ERROR_CODE_NAMES: Readonly<Record<number, PluginTaskRpcErrorCodeName>> = {
  [PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE]: "worker_unavailable",
  [PLUGIN_RPC_ERROR_CODES.CAPABILITY_DENIED]: "capability_denied",
  [PLUGIN_RPC_ERROR_CODES.WORKER_ERROR]: "worker_error",
  [PLUGIN_RPC_ERROR_CODES.TIMEOUT]: "timeout",
  [PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED]: "method_not_implemented",
  [PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED]: "invocation_scope_denied",
  [PLUGIN_RPC_ERROR_CODES.CROSS_TENANT_CONFIG]: "cross_tenant_config",
  [PLUGIN_RPC_ERROR_CODES.UNKNOWN]: "unknown",
};

export type PluginTaskRpcErrorCodeName =
  | "worker_unavailable"
  | "capability_denied"
  | "worker_error"
  | "timeout"
  | "method_not_implemented"
  | "invocation_scope_denied"
  | "cross_tenant_config"
  | "unknown";

import {
  PLUGIN_TASK_OPERATION_FAILED_CODE,
  PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
} from "./plugin-task-error-codes.js";
export {
  PLUGIN_TASK_OPERATION_FAILED_CODE,
  PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
} from "./plugin-task-error-codes.js";

export const PLUGIN_TASK_ERROR_CAUSES = [
  "rpc_timeout",
  "worker_unavailable",
  "capability_denied",
  "method_not_implemented",
  "invocation_scope_denied",
  "cross_tenant_config",
  "worker_timeout",
  "upstream_transport_error",
  "upstream_rate_limited",
  "upstream_auth_error",
  "resource_not_found",
  "invalid_request",
  "worker_exception",
] as const;

export type PluginTaskErrorCause = (typeof PLUGIN_TASK_ERROR_CAUSES)[number];

const PLUGIN_TASK_ERROR_CAUSE_SET: ReadonlySet<string> = new Set(PLUGIN_TASK_ERROR_CAUSES);

const NON_RETRYABLE_PLUGIN_RPC_ERROR_CODES: ReadonlySet<PluginTaskRpcErrorCodeName> = new Set([
  "capability_denied",
  "method_not_implemented",
  "invocation_scope_denied",
  "cross_tenant_config",
]);

const NON_RETRYABLE_PLUGIN_TASK_ERROR_CAUSES: ReadonlySet<PluginTaskErrorCause> = new Set([
  "capability_denied",
  "method_not_implemented",
  "invocation_scope_denied",
  "cross_tenant_config",
  "upstream_auth_error",
  "resource_not_found",
  "invalid_request",
]);

const NON_RETRYABLE_WORKSPACE_FAILURE_REASONS: ReadonlySet<PluginWorkspaceOperationFailureReason> = new Set([
  "unsupported_operation",
  "configuration_unavailable",
  "credential_unavailable",
  "storage_grant_unavailable",
  "binding_mismatch",
  "runtime_connection_invalid",
]);

const DEFAULT_PLUGIN_TASK_UNAVAILABLE_MESSAGE =
  "Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying";

const PLUGIN_RPC_ERROR_CODE_NAME_SET: ReadonlySet<string> = new Set(Object.values(PLUGIN_RPC_ERROR_CODE_NAMES));

const PLUGIN_TASK_OPERATION_KINDS: ReadonlySet<string> = new Set(
  environmentTaskOperationSchema.options.map(option => option.shape.kind.value),
);

export interface PluginTaskOperationErrorMetadata {
  operation: PluginEnvironmentTaskOperation["kind"];
  errorCode?: PluginEnvironmentTaskErrorCode;
  rpcErrorCode?: PluginTaskRpcErrorCodeName;
  workspaceFailureReason?: PluginWorkspaceOperationFailureReason;
  cause?: PluginTaskErrorCause;
  retryable?: boolean;
}

export function isNonRetryablePluginTaskError(
  meta: PluginTaskOperationErrorMetadata | null | undefined,
): boolean {
  if (!meta) return false;
  if (meta.retryable === false) return true;
  if (meta.cause && NON_RETRYABLE_PLUGIN_TASK_ERROR_CAUSES.has(meta.cause)) return true;
  if (meta.rpcErrorCode && NON_RETRYABLE_PLUGIN_RPC_ERROR_CODES.has(meta.rpcErrorCode)) return true;
  if (meta.workspaceFailureReason && NON_RETRYABLE_WORKSPACE_FAILURE_REASONS.has(meta.workspaceFailureReason)) {
    return true;
  }
  return false;
}

export interface PluginTaskCheckpointStatusMetadata {
  executionStopped: boolean;
  sessionStateAvailable?: boolean;
}

export type PluginTaskCleanupStage = "status" | "stop" | "drain_startup" | "complete";

export type PluginTaskCleanupFailureReason =
  | "termination_unconfirmed"
  | "task_operation_unavailable"
  | "cleanup_failed"
  | PluginTaskCredentialHandoffFailureReason;

export interface PluginTaskCleanupDiagnostic {
  stage: PluginTaskCleanupStage;
  terminationConfirmed: boolean;
  reason: PluginTaskCleanupFailureReason;
  pluginTaskError?: PluginTaskOperationErrorMetadata;
  credentialWritebackDiagnostic?: PluginTaskCredentialWritebackDiagnostic;
  recordedAt: string;
}

const unconfirmedPluginCheckpointStatuses = new WeakMap<Error, PluginTaskCheckpointStatusMetadata>();

export function createUnconfirmedPluginCheckpointError(status: PluginTaskCheckpointStatusMetadata): Error {
  const metadata: PluginTaskCheckpointStatusMetadata = {
    executionStopped: status.executionStopped === true,
    ...(typeof status.sessionStateAvailable === "boolean"
      ? { sessionStateAvailable: status.sessionStateAvailable }
      : {}),
  };
  const error = Object.assign(pluginTaskResumeRefused("checkpoint_status_unconfirmed"), {
    pluginTaskCheckpointStatus: metadata,
  });
  unconfirmedPluginCheckpointStatuses.set(error, metadata);
  return error;
}

/**
 * Returns true only when `executeEnvironmentTask` refused `checkpoint_status_unconfirmed`
 * after the provider explicitly attested both `executionStopped: true` and
 * `sessionStateAvailable: false`. An omitted `sessionStateAvailable` remains unknown
 * and fails closed.
 */
export function isConfirmedStoppedUnavailablePluginCheckpoint(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = unconfirmedPluginCheckpointStatuses.get(error);
  return status?.executionStopped === true && status.sessionStateAvailable === false;
}

function readPluginRpcError(error: unknown): JsonRpcCallError | null {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    if (current instanceof JsonRpcCallError) return current;
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

function readPluginRpcErrorCodeName(error: unknown): PluginTaskRpcErrorCodeName | null {
  const rpcError = readPluginRpcError(error);
  if (rpcError && Object.prototype.hasOwnProperty.call(PLUGIN_RPC_ERROR_CODE_NAMES, rpcError.code)) {
    return PLUGIN_RPC_ERROR_CODE_NAMES[rpcError.code]!;
  }
  return null;
}

/**
 * Classifies a plugin worker RPC failure into a closed-enum cause and retryability flag
 * by matching only bounded structural patterns; raw worker text is never copied or exposed.
 */
function classifyPluginTaskRpcError(
  error: unknown,
  rpcErrorCode: PluginTaskRpcErrorCodeName | null,
  code: PluginEnvironmentTaskErrorCode | null,
  workspaceFailureReason: PluginWorkspaceOperationFailureReason | null,
): { cause?: PluginTaskErrorCause; retryable?: boolean } {
  if (code) return { retryable: true };
  if (workspaceFailureReason) {
    return { retryable: !NON_RETRYABLE_WORKSPACE_FAILURE_REASONS.has(workspaceFailureReason) };
  }
  if (!rpcErrorCode) return {};
  if (rpcErrorCode === "timeout") return { cause: "rpc_timeout", retryable: true };
  if (rpcErrorCode === "worker_unavailable") return { cause: "worker_unavailable", retryable: true };
  if (NON_RETRYABLE_PLUGIN_RPC_ERROR_CODES.has(rpcErrorCode)) {
    return { cause: rpcErrorCode as PluginTaskErrorCause, retryable: false };
  }
  const rpcError = readPluginRpcError(error);
  const rawMessage = typeof rpcError?.message === "string" ? rpcError.message : "";
  if (/\b(?:etimedout|timed?\s*out|timeout|deadline\s+exceeded|aborterror|aborted)\b/i.test(rawMessage)) {
    return { cause: "worker_timeout", retryable: true };
  }
  if (/\b(?:429|too\s+many\s+requests|rate[\s_-]*limit(?:ed|ing)?)\b/i.test(rawMessage)) {
    return { cause: "upstream_rate_limited", retryable: true };
  }
  if (/\b(?:401|403|unauthorized|forbidden|permission\s+denied|access\s+denied|invalid\s+(?:api\s+)?(?:key|token|credential))\b/i.test(rawMessage)) {
    return { cause: "upstream_auth_error", retryable: false };
  }
  if (/\b(?:404|410|not\s+found|no\s+such|does\s+not\s+exist)\b/i.test(rawMessage)) {
    return { cause: "resource_not_found", retryable: false };
  }
  if (/\b(?:400|422|bad\s+request|invalid\s+(?:request|argument|parameter|input|payload)|validation\s+(?:error|failed)|unsupported\s+(?:operation|method|version))\b/i.test(rawMessage)) {
    return { cause: "invalid_request", retryable: false };
  }
  if (/\b(?:econnrefused|econnreset|enotfound|eai_again|ehostunreach|enetunreach|epipe|socket\s+hang\s+up|fetch\s+failed|network\s+error|500|502|503|504|bad\s+gateway|service\s+unavailable|gateway\s+timeout)\b/i.test(rawMessage)) {
    return { cause: "upstream_transport_error", retryable: true };
  }
  return { cause: "worker_exception", retryable: true };
}

/** Reads only closed-enum plugin task error metadata; never forwards raw worker text. */
export function readPluginTaskError(error: unknown): PluginTaskOperationErrorMetadata | null {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    const raw = typeof current === "object" ? (current as { pluginTaskError?: unknown }).pluginTaskError : undefined;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const record = raw as Record<string, unknown>;
      const operation = typeof record.operation === "string" && PLUGIN_TASK_OPERATION_KINDS.has(record.operation)
        ? record.operation as PluginEnvironmentTaskOperation["kind"] : null;
      if (operation) {
        const errorCode = typeof record.errorCode === "string"
          && (ENVIRONMENT_TASK_ERROR_CODES as readonly string[]).includes(record.errorCode)
          ? record.errorCode as PluginEnvironmentTaskErrorCode : undefined;
        const rpcErrorCode = typeof record.rpcErrorCode === "string"
          && PLUGIN_RPC_ERROR_CODE_NAME_SET.has(record.rpcErrorCode)
          ? record.rpcErrorCode as PluginTaskRpcErrorCodeName : undefined;
        const workspaceFailureReason = typeof record.workspaceFailureReason === "string"
          && (WORKSPACE_OPERATION_FAILURE_REASONS as readonly string[]).includes(record.workspaceFailureReason)
          ? record.workspaceFailureReason as PluginWorkspaceOperationFailureReason : undefined;
        const cause = typeof record.cause === "string" && PLUGIN_TASK_ERROR_CAUSE_SET.has(record.cause)
          ? record.cause as PluginTaskErrorCause : undefined;
        const retryable = typeof record.retryable === "boolean" ? record.retryable : undefined;
        return {
          operation,
          ...(errorCode ? { errorCode } : {}),
          ...(rpcErrorCode ? { rpcErrorCode } : {}),
          ...(workspaceFailureReason ? { workspaceFailureReason } : {}),
          ...(cause ? { cause } : {}),
          ...(retryable !== undefined ? { retryable } : {}),
        };
      }
    }
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

export function isSettledReadyRunnerState(state: Record<string, unknown>): boolean {
  const commands = state.processedCommands;
  return state.schema === "paperclip.runner.durable.state.v1" &&
    (state.lifecycle === "ready" || runnerStateRequestsFreshBootstrap(state)) &&
    Array.isArray(state.outbox) && state.outbox.length === 0 && Number.isSafeInteger(state.nextSourceSeq) &&
    Number(state.nextSourceSeq) > 0 && state.ackedSourceSeq === Number(state.nextSourceSeq) - 1 &&
    state.pendingTerminalDelivery == null && state.pendingProviderCleanup == null && state.warmTransition == null &&
    commands !== null && typeof commands === "object" && !Array.isArray(commands) &&
    Object.values(commands).every(command => {
      const status = command !== null && typeof command === "object" ? (command as { status?: unknown }).status : undefined;
      return typeof status === "string" && status !== "" && status !== "pending" && status !== "indeterminate";
    });
}

/** Resolve the latest retained owner along one verified reusable-lease chain on a physical task.
 * When `describe` replaces the newest successor lease in place, that successor leaves
 * `resumeFrom` and drops its handoff markers while earlier leases on `resumeFrom` keep theirs.
 */
async function resolveReusableLeaseChainLatest<T extends { id: string }>(
  db: Db,
  input: { companyId: string; provider: string; resumeFrom: string },
  owned: T[],
): Promise<T[] | null> {
  const history = await db.select().from(environmentLeases).where(and(
    eq(environmentLeases.companyId, input.companyId),
    eq(environmentLeases.provider, input.provider),
    eq(environmentLeases.providerLeaseId, input.resumeFrom),
  ));
  const historyIds = new Set(history.map(row => row.id));
  const terminalTips = history.filter(row => !Object.hasOwn(row.metadata ?? {}, "reusableLeaseSuccessor"));
  let tip: typeof environmentLeases.$inferSelect | undefined;
  let predecessors: typeof environmentLeases.$inferSelect[] | null = null;
  if (terminalTips.length === 1) {
    tip = terminalTips[0]!;
    predecessors = retiredReusableLeasePredecessors(tip, history.filter(row => row.id !== tip!.id));
  } else if (terminalTips.length === 0) {
    const departed = history.filter(row => {
      const outgoing = row.metadata?.reusableLeaseSuccessor as Record<string, unknown> | undefined;
      return outgoing && typeof outgoing === "object" && !Array.isArray(outgoing)
        && typeof outgoing.successorLeaseId === "string" && !historyIds.has(outgoing.successorLeaseId);
    });
    if (departed.length === 1) {
      const candidate = departed[0]!;
      const outgoing = candidate.metadata!.reusableLeaseSuccessor as Record<string, unknown>;
      const [successor] = typeof outgoing.successorRunId === "string"
        ? await db.select().from(environmentLeases).where(and(
          eq(environmentLeases.companyId, input.companyId),
          eq(environmentLeases.id, String(outgoing.successorLeaseId)),
        )).limit(1)
        : [];
      const matchesDepartedSuccessor = successor && successor.provider === input.provider
        && successor.providerLeaseId !== input.resumeFrom
        && successor.heartbeatRunId === outgoing.successorRunId
        && candidate.status === "expired" && candidate.cleanupStatus === "success"
        && candidate.leasePolicy === "reuse_by_environment"
        && outgoing.schema === "paperclip.reusable-lease-handoff.v1"
        && outgoing.previousLeaseId === candidate.id
        && outgoing.previousRunId === candidate.heartbeatRunId
        && outgoing.companyId === input.companyId
        && outgoing.provider === input.provider
        && outgoing.providerLeaseId === input.resumeFrom
        && candidate.releasedAt?.getTime() === successor.acquiredAt.getTime()
        && candidate.acquiredAt.getTime() <= successor.acquiredAt.getTime();
      if (matchesDepartedSuccessor) {
        const { reusableLeaseSuccessor: _outgoing, ...rest } = candidate.metadata ?? {};
        tip = { ...candidate, metadata: rest };
        predecessors = retiredReusableLeasePredecessors(tip, history.filter(row => row.id !== tip!.id));
      }
    }
  }
  if (!tip || !predecessors) return null;
  const byId = new Map(owned.map(row => [row.id, row]));
  const latest = [tip, ...predecessors].map(row => byId.get(row.id)).find(Boolean);
  return latest ? [latest] : null;
}

export async function pluginEnvironmentSupportsTasks(db: Db, workers: PluginWorkerManager, lease: { companyId: string; metadata: Record<string, unknown> | null }) {
  const metadata = lease.metadata ?? {};
  if (metadata.driver !== "plugin" || typeof metadata.pluginId !== "string" || typeof metadata.driverKey !== "string") return false;
  const plugin = await pluginRegistryService(db).getById(metadata.pluginId);
  const driver = plugin?.manifestJson.environmentDrivers?.find(value => value.driverKey === metadata.driverKey);
  const methods = workers.getWorker(metadata.pluginId)?.supportedMethods ?? [];
  return plugin?.status === "ready" && driver?.supportsTasks === true &&
    plugin.manifestJson.capabilities.includes("environment.drivers.register") &&
    methods.includes("environmentTask");
}

/** Server-only dispatch for plugin-provided Runner execution.
 * The caller supplies an authorized company and a persisted lease,
 * never a plugin identity, resource endpoint, or agent/project authority.
 * A timeout is ambiguous: retry the same operation against the same lease.
 */
export async function executeEnvironmentTask(db: Db, workers: Pick<PluginWorkerManager, "getWorker" | "call">, input: {
  companyId: string;
  leaseId: string;
  operation: PluginEnvironmentTaskOperation;
  executionContext?: unknown;
  ownershipSignal?: AbortSignal;
  /** Physical task captured by an existing owner, independent of the mutable lease. */
  expectedTaskId?: string;
}): Promise<PluginEnvironmentTaskResult> {
  const operation = environmentTaskOperationSchema.parse(input.operation);
  if (operation.kind === "prepare" && (operation.preparationDigest !== undefined || operation.runDigest !== undefined)) {
    const preparationDigest = runnerLaunchPreparationDigest(operation.requirements as Parameters<typeof runnerLaunchPreparationDigest>[0]);
    if (operation.preparationDigest !== preparationDigest || operation.runDigest !== runnerLaunchRunDigest(preparationDigest, operation.requirements as Parameters<typeof runnerLaunchRunDigest>[1])) {
      throw new Error("Plugin Runner launch digest mismatch");
    }
  }
  const [row] = await db.select({ lease: environmentLeases, environment: environments, run: heartbeatRuns })
    .from(environmentLeases)
    .leftJoin(environments, eq(environments.id, environmentLeases.environmentId))
    .leftJoin(heartbeatRuns, and(eq(heartbeatRuns.id, environmentLeases.heartbeatRunId), eq(heartbeatRuns.companyId, environmentLeases.companyId)))
    .where(and(eq(environmentLeases.id, input.leaseId), eq(environmentLeases.companyId, input.companyId))).limit(1);
  if (!row || !row.lease.providerLeaseId) throw new Error("Plugin-provided Runner execution lease unavailable");
  const { lease, environment, run } = row;
  const context = input.executionContext;
  if (context !== undefined) {
    if (!(context instanceof NativeExecutionContext) || !run) {
      throw new Error("native_execution_context_unavailable");
    }
    context.assertScope({ companyId: input.companyId, agentId: run.agentId, runId: run.id });
  }
  const taskId = row.lease.providerLeaseId;
  if (input.expectedTaskId !== undefined && input.expectedTaskId !== taskId) throw new Error("Plugin Runner physical task changed");
  const metadata = lease.metadata ?? {};
  const ownership = operation.kind === "ensure_ownership";
  if (operation.kind === "describe" && metadata.portableTaskOwnershipReady !== true && metadata.portableTaskSuccessor === undefined &&
      (metadata.portableTaskPredecessor !== undefined || typeof metadata.portableTaskPreviousLeaseId === "string")) {
    await reconcilePluginTaskAdmission(db, lease, request =>
      executeEnvironmentTask(db, workers, { ...input, operation: request }), context?.signal ?? input.ownershipSignal);
    return executeEnvironmentTask(db, workers, input);
  }
  const requiresOwnership = !["ensure_ownership", "status", "stop", "complete"].includes(operation.kind);
  const stoppedCredentialHandoff = operation.kind === "credentials" && input.expectedTaskId === taskId &&
    canReadStoppedPluginTaskCredential(metadata, operation.accountIdentity);
  if (requiresOwnership && (metadata.portableTaskSuccessor !== undefined && !stoppedCredentialHandoff ||
      (metadata.portableTaskPredecessor !== undefined || metadata.portableTaskPreviousLeaseId !== undefined) && metadata.portableTaskOwnershipReady !== true)) {
    throw new Error("Plugin Runner session ownership unavailable");
  }
  if (ownership) {
    if (!environment || lease.status !== "active" || lease.releasedAt || run?.status !== "running" ||
        metadata.runnerTaskRetiring === true || lease.expiresAt && lease.expiresAt.getTime() <= Date.now()) {
      throw new Error("Plugin-provided Runner execution lease is not active");
    }
    assertPluginTaskOwnershipDispatch(lease, operation);
  }
  const probe = metadata.runnerTaskProbe as { runId?: unknown; sessionId?: unknown; expiresAtMs?: unknown } | undefined;
  const activeProbe = lease.heartbeatRunId === null && lease.issueId === null && probe
    && typeof probe.runId === "string" && typeof probe.sessionId === "string"
    && typeof probe.expiresAtMs === "number" && probe.expiresAtMs > Date.now();
  // write_file shares read_file's authority: the submitted Runner identity of the running task.
  const fileOperation = operation.kind === "read_file" || operation.kind === "write_file";
  const checkpointIdentity = operation.kind === "read_state" || fileOperation ? operation.identity
    : operation.kind === "archive_state" ? operation.priorIdentity : null;
  const runner = checkpointIdentity ? { runnerId: checkpointIdentity.runnerInstanceId, leaseId: checkpointIdentity.environmentLeaseId,
    runId: checkpointIdentity.runId, sessionId: checkpointIdentity.normalizedSessionId } : operation.kind === "submit" ? operation.runner : operation.kind === "prepare" ? {
    runnerId: operation.requirements.identity.runnerInstanceId,
    leaseId: operation.requirements.identity.environmentLeaseId,
    runId: operation.requirements.identity.runId, sessionId: operation.requirements.identity.normalizedSessionId,
  } : null;
  const launches = operation.kind === "submit" || operation.kind === "prepare";
  const scopesProjects = launches || operation.kind === "check_project_auth" || fileOperation;
  const retainedTask = operation.kind === "release" || operation.kind === "resume";
  const resumeFrom = launches || checkpointIdentity ? (operation as { resumeFrom?: string }).resumeFrom : undefined;
  const savedIdentity = metadata.runnerTaskIdentity as Record<string, unknown> | undefined;
  const prior = operation.kind === "prepare" ? operation.priorIdentity : undefined;
  const priorSaved = metadata.runnerTaskPriorIdentity as Record<string, unknown> | undefined;
  const firstPortableResume = operation.kind === "resume" && !savedIdentity &&
    metadata.portableTaskPredecessor !== undefined;
  if (firstPortableResume && (run?.status !== "running" ||
      !await readyPortableTaskSource(db, input.companyId, lease.id, operation.identity))) {
    throw new Error("Plugin Runner session ownership unavailable");
  }
  const matches = (identity: typeof prior, saved: Record<string, unknown> | undefined) => !!identity && !!saved &&
    identity.runnerInstanceId === saved.runnerId && identity.environmentLeaseId === saved.leaseId &&
    identity.normalizedSessionId === saved.sessionId && identity.runId === saved.runId &&
    identity.turnId === saved.turnId && identity.itemId === saved.itemId;
  const portableCheckpoint = operation.kind === "read_state" && !resumeFrom && !savedIdentity &&
    metadata.portableTaskPredecessor !== undefined
    ? (await readyPortableTaskSource(db, input.companyId, lease.id, operation.identity))?.taskId : undefined;
  const ownCheckpoint = checkpointIdentity && !resumeFrom &&
    (portableCheckpoint || matches(checkpointIdentity,savedIdentity) || !fileOperation && matches(checkpointIdentity,priorSaved));
  if (checkpointIdentity && !resumeFrom && !ownCheckpoint) throw new Error("Plugin Runner state identity mismatch");
  const retainedCheckpointRead = operation.kind === "read_state" && ownCheckpoint &&
    lease.leasePolicy === "reuse_by_environment" && ["retained", "expired"].includes(lease.status) &&
    run?.status === "succeeded" && metadata.runnerTaskDispatched === true &&
    (metadata.runnerTaskLifecyclePolicy as {mode?:unknown}|undefined)?.mode === "warm";
  const retainedConnection = operation.kind === "connection" && environment !== null &&
    lease.leasePolicy === "reuse_by_environment" && lease.status === "retained" &&
    run?.status === "succeeded" && savedIdentity?.runId === run.id &&
    metadata.runnerTaskDispatched === true && metadata.runnerTaskExecutionStopped !== true &&
    metadata.runnerTaskRetiring !== true && (!lease.expiresAt || lease.expiresAt.getTime() > Date.now()) &&
    (metadata.runnerTaskLifecyclePolicy as { mode?: unknown } | undefined)?.mode === "warm";
  if ((fileOperation || operation.kind === "describe" || operation.kind === "prepare" || operation.kind === "submit" || (operation.kind === "connection" && !retainedConnection) || (operation.kind === "read_state" && metadata.runnerTaskExecutionStopped !== true && !retainedCheckpointRead) || operation.kind === "archive_state" || operation.kind === "check_project_auth" || operation.kind === "copilot_metadata") &&
      (metadata.runnerTaskRetiring === true || !environment || (!activeProbe && run?.status !== "running") || lease.status !== "active" || (lease.expiresAt && lease.expiresAt.getTime() <= Date.now()))) throw new Error("Plugin-provided Runner execution lease is not active");
  if (operation.kind === "copilot_metadata" && !activeProbe) throw new Error("Copilot metadata requires a private setup lease");
  const portableAttachment = prior && metadata.runnerTaskReused !== true &&
    metadata.portableTaskPredecessor !== undefined
    ? (await readyPortableTaskSource(db, input.companyId, lease.id, prior))?.taskId : undefined;
  const warmAttachment = !!prior && (metadata.runnerTaskReused === true || !!portableAttachment) &&
    (portableAttachment && !savedIdentity || matches(prior, savedIdentity) ||
      matches(prior, priorSaved) && operation.kind === "prepare" && matches(operation.requirements.identity, savedIdentity)) &&
    runner?.runnerId === prior.runnerInstanceId &&
    runner?.leaseId === prior.environmentLeaseId && runner?.sessionId === prior.normalizedSessionId;
  if (prior && !warmAttachment) throw new Error("Plugin warm task prior identity mismatch");
  const portableAuthority = firstPortableResume || portableAttachment
    ? sql`${environmentLeases.metadata}->'portableTaskSuccessor' is null
        and ${environmentLeases.metadata}->'portableTaskOwnershipReady' = 'true'::jsonb
        and coalesce(${environmentLeases.metadata}->>'portableTaskCheckpointUnavailable', 'false') != 'true'
        and ${environmentLeases.metadata}->'portableTaskPredecessor' = ${JSON.stringify(metadata.portableTaskPredecessor)}::jsonb`
    : undefined;
  if (runner && ((!checkpointIdentity || !resumeFrom) && !(ownCheckpoint && !fileOperation) && runner.runId !== (activeProbe ? probe.runId : run?.id) || (!resumeFrom && runner.leaseId !== lease.id && !ownCheckpoint && !warmAttachment)
    || (activeProbe && (runner.sessionId !== probe.sessionId || (launches && operation.projectIds.length > 0))))) {
    throw new Error("Plugin-provided Runner execution identity mismatch");
  }
  let stoppedSourceCheckpoint = false;
  if (runner && resumeFrom) {
    const inspectCheckpoint = operation.kind === "read_state";
    const candidates = await db.select({ id: environmentLeases.id, runId: environmentLeases.heartbeatRunId, metadata: environmentLeases.metadata }).from(environmentLeases).where(and(
      eq(environmentLeases.companyId, input.companyId), eq(environmentLeases.provider, lease.provider!),
      eq(environmentLeases.providerLeaseId, resumeFrom),
      inspectCheckpoint ? undefined : sql`${environmentLeases.metadata}->>'runnerTaskSessionRetained' = 'true'`,
      checkpointIdentity ? eq(environmentLeases.heartbeatRunId, checkpointIdentity.runId) : undefined,
    ));
    let sources = candidates;
    if (!checkpointIdentity && candidates.length > 1) {
      // Narrow reusable-lease replacements on one physical task without changing single-row
      // refusal semantics: drop leases whose own run never owned runnerTaskIdentity, then pick
      // the latest retained owner along a verified predecessor/successor chain.
      const owned = candidates.filter(row => {
        const meta = row.metadata as Record<string, unknown> | null;
        const identity = meta?.runnerTaskIdentity as Record<string, unknown> | undefined;
        return row.id !== lease.id && meta?.portableTaskSuccessor === undefined &&
          identity?.runnerId === runner.runnerId && identity?.leaseId === runner.leaseId &&
          identity?.sessionId === runner.sessionId && typeof row.runId === "string" &&
          identity?.runId === row.runId;
      });
      if (owned.length === 1) {
        sources = owned;
      } else if (owned.length > 1) {
        sources = (await resolveReusableLeaseChainLatest(db, {
          companyId: input.companyId, provider: lease.provider!, resumeFrom,
        }, owned)) ?? owned;
      }
    }
    const priorRunId = sources.length === 1 ? sources[0]!.runId : null;
    const sourceIdentity = sources.length === 1 ? sources[0]!.metadata?.runnerTaskIdentity as Record<string, unknown> | undefined : undefined;
    if (activeProbe || !priorRunId || (checkpointIdentity && (checkpointIdentity.runId !== priorRunId
      || checkpointIdentity.turnId !== sourceIdentity?.turnId || checkpointIdentity.itemId !== sourceIdentity?.itemId)) || resumeFrom !== await resolvePluginTaskResume(db, {
      companyId: input.companyId, leaseId: lease.id,
      priorIdentity: { runnerInstanceId: runner.runnerId, environmentLeaseId: runner.leaseId,
        runId: priorRunId, normalizedSessionId: runner.sessionId },
      inspectCheckpoint,
    })) throw new Error("Plugin Runner resume identity mismatch");
    // Older providers misclassified suspended checkpoints. A fresh provider
    // attestation may repair availability, but never supplies stop/owner authority.
    if (inspectCheckpoint && sources[0]!.metadata?.runnerTaskSessionRetained !== true) {
      const status = await executeEnvironmentTask(db, workers, { companyId: input.companyId,
        leaseId: sources[0]!.id, operation: { kind: "status" } });
      if (status.kind !== "status" || status.executionStopped !== true || status.sessionStateAvailable !== true) {
        throw createUnconfirmedPluginCheckpointError({
          executionStopped: status.kind === "status" && status.executionStopped === true,
          ...(status.kind === "status" && typeof status.sessionStateAvailable === "boolean"
            ? { sessionStateAvailable: status.sessionStateAvailable }
            : {}),
        });
      }
      if (resumeFrom !== await resolvePluginTaskResume(db, { companyId: input.companyId, leaseId: lease.id,
        priorIdentity: { runnerInstanceId: runner.runnerId, environmentLeaseId: runner.leaseId,
          runId: priorRunId, normalizedSessionId: runner.sessionId } })) {
        throw pluginTaskResumeRefused("resume_task_mismatch");
      }
    }
    stoppedSourceCheckpoint = true;
  }
  if (metadata.driver !== "plugin" || typeof metadata.pluginId !== "string" || typeof metadata.driverKey !== "string") {
    throw new Error("Plugin-provided Runner execution lease has no pinned plugin driver");
  }
  const plugin = await pluginRegistryService(db).getById(metadata.pluginId);
  const driver = plugin?.manifestJson.environmentDrivers?.find(value => value.driverKey === metadata.driverKey);
  if (!plugin || plugin.status !== "ready" || !driver?.supportsTasks ||
      !plugin.manifestJson.capabilities.includes("environment.drivers.register")) {
    throw new Error("Plugin-provided Runner execution provider unavailable");
  }
  const worker = workers.getWorker(plugin.id);
  if (ownership && !worker && driver.sessionHandoffVersion === 1) throw new PluginTaskOwnershipPendingError();
  if (!worker?.supportedMethods.includes("environmentTask")) {
    throw new Error("Plugin-provided Runner execution provider unavailable");
  }
  if (operation.kind === "resume" && operation.handoffCredential && driver.sessionHandoffVersion !== 1) {
    throw new Error("Plugin Runner credential handoff unavailable");
  }
  if (ownership && driver.sessionHandoffVersion !== 1) throw new Error("Plugin Runner ownership reconciliation unavailable");
  // While a task operation for a run is in flight, its plugin may report the
  // run's startup stage for display (run-startup-stage).
  const callWorker = async <M extends HostToWorkerMethodName>(method: M, params: HostToWorkerMethods[M][0], timeout?: number): Promise<HostToWorkerMethods[M][1]> => {
    const closeStartupWindow = method === "environmentTask" && run ? openPluginStartupWindow(plugin.id, taskId, run.id) : null;
    try { return await callPluginWorker(method, params, timeout); } finally { closeStartupWindow?.(); }
  };
  const callPluginWorker = async <M extends HostToWorkerMethodName>(method: M, params: HostToWorkerMethods[M][0], timeout?: number): Promise<HostToWorkerMethods[M][1]> => {
    if (!context) {
      const cleanup = metadata.runnerTaskStartupCleanup as { contextId?: unknown; requiresPreparationStop?: unknown } | undefined;
      if (["stop", "status", "complete", "credentials"].includes(operation.kind) && typeof cleanup?.contextId === "string" && typeof cleanup.requiresPreparationStop === "boolean") {
        return workers.call(plugin.id, method, params, timeout, undefined, undefined, cleanup.contextId);
      }
      return timeout === undefined ? workers.call(plugin.id, method, params) : workers.call(plugin.id, method, params, timeout);
    }
    const settled = context.trackWorker();
    const result = await workers.call(plugin.id, method, params, Math.max(1, Math.min(timeout ?? 15_000, context.deadlineAtMs - Date.now())), undefined, settled, context.id);
    context.assertOpen();
    return result;
  };
  const issue = scopesProjects && lease.issueId ? await db.select({ id: issues.id }).from(issues)
    .where(and(eq(issues.id, lease.issueId), eq(issues.companyId, input.companyId))).limit(1).then(rows => rows[0]) : null;
  if (scopesProjects && lease.issueId && !issue) throw new Error("Plugin-provided Runner execution issue unavailable");
  const workspaceBinding = readWorkspaceProviderBinding(lease.metadata);
  if (metadata.workspaceProvider !== undefined && !workspaceBinding) throw new Error("Invalid managed workspace binding");
  if (workspaceBinding) {
    const [workspace] = await db.select().from(executionWorkspaces).where(and(
      eq(executionWorkspaces.id, workspaceBinding.executionWorkspaceId), eq(executionWorkspaces.companyId, input.companyId)));
    const saved = readWorkspaceProviderBinding(workspace?.metadata);
    if (!workspace || workspace.id !== lease.executionWorkspaceId || workspace.providerType !== "plugin" || workspace.providerRef !== workspaceBinding.workspaceRef ||
        (scopesProjects && !["active", "idle", "in_review"].includes(workspace.status)) ||
        workspaceBinding.pluginId !== plugin.id || !saved || JSON.stringify(saved) !== JSON.stringify(workspaceBinding)) {
      throw new Error("Managed workspace execution binding changed");
    }
  }
  let freshWorkspace = metadata.freshWorkspace === undefined ? undefined : freshWorkspaceSchema.parse(metadata.freshWorkspace);
  if (freshWorkspace && driver.freshWorkspaceVersion !== 1 && (launches || operation.kind === "describe" || operation.kind === "check_project_auth"))
    throw new Error("Plugin-provided fresh workspace preparation unavailable");
  if (freshWorkspace && operation.kind === "prepare") {
    if (!lease.issueId) throw new Error("Fresh workspace task ownership is missing");
    freshWorkspace = await stageProviderFreshWorkspace({ db, companyId: input.companyId,
      issueId: lease.issueId, ...freshWorkspace, existing: freshWorkspace });
  }
  const savedProjectIds = metadata.runnerTaskProjectIds ?? [];
  if (retainedTask && (!Array.isArray(savedProjectIds) || savedProjectIds.some(id => typeof id !== "string")))
    throw new Error("Plugin Runner project scope changed");
  const projectIds: string[] = scopesProjects ? operation.projectIds : retainedTask ? [...savedProjectIds as string[]] : [];
  if (scopesProjects && Array.isArray(metadata.runnerTaskProjectIds) &&
      JSON.stringify(projectIds) !== JSON.stringify(metadata.runnerTaskProjectIds)) throw new Error("Plugin Runner project scope changed");
  if (activeProbe && projectIds.length > 0) throw new Error("Plugin Runner probe cannot use project mounts");
  if (projectIds.length > 0) {
    const authorizedProjects = await db.select({ id: projects.id }).from(projects)
      .where(and(eq(projects.companyId, input.companyId), inArray(projects.id, projectIds)));
    if (authorizedProjects.length !== projectIds.length) throw new Error("Plugin-provided Runner execution project unavailable");
  }
  // Provider identity comes from the lease. Editing the environment must never
  // redirect status or cleanup to a replacement plugin.
  const config = (environment?.config ?? {}) as Record<string, unknown>;
  const driverConfig = config.pluginKey === plugin.pluginKey && config.driverKey === metadata.driverKey
    ? (config.driverConfig as Record<string, unknown> | undefined) ?? {} : {};
  let requiredProjectAuthProof: Record<string, unknown> | undefined;
  if (fileOperation) {
    const proof = metadata.runnerTaskProjectAuthValidation as { projectIds?: string[] } | undefined;
    if (metadata.runnerTaskExecutionStopped === true || !Array.isArray(proof?.projectIds) ||
      JSON.stringify([...proof.projectIds].sort()) !== JSON.stringify([...operation.projectIds].sort()))
      throw new Error("Plugin Runner file scope unavailable");
  }
  const gatedHarness = operation.kind === "submit" ? operation.runner.harness
    : operation.kind === "resume" ? [metadata.runnerTaskHarness, savedIdentity?.harness].find(value => typeof value === "string") as string | undefined
    : undefined;
  if (gatedHarness && driver.supportedAdapters) {
    const adapter = agentHarnessName("paperclip_runner", ["codex", "opencode"].includes(gatedHarness)
      ? { provider: gatedHarness } : { provider: "acpx", acpxAgent: gatedHarness });
    if (!pluginDriverSupportedAdapters(driver, worker.supportedMethods)?.includes(adapter)) {
      throw new Error("Plugin Runner harness is unavailable on this environment");
    }
  }
  if (operation.kind === "submit") {
    const proof = metadata.runnerTaskProjectAuthValidation as { configurationId?: unknown; provider?: unknown; projectIds?: string[] } | undefined;
    const projectAuthProvider = (harness: string) => harness === "codex" ? "openai" : harness === "claude" ? "anthropic" : harness;
    const provider = projectAuthProvider(operation.runner.harness);
    if (!provider || !operation.preparedLaunchId || proof?.configurationId !== operation.preparedLaunchId || proof.provider !== provider
      || (!Array.isArray(proof.projectIds) ? null : JSON.stringify([...proof.projectIds].sort())) !== JSON.stringify([...operation.projectIds].sort())
      || (operation.credential && projectAuthProvider(operation.credential.type === "claude-env" ? "claude" : operation.credential.provider) !== provider)) {
      throw new Error("Plugin Runner managed project authentication validation unavailable");
    }
    requiredProjectAuthProof = proof as Record<string, unknown>;
  }
  if (operation.kind === "check_project_auth" || operation.kind === "prepare") {
    await db.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskProjectAuthValidation'` })
      .where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId)));
  }
  if (operation.kind === "submit" && activeProbe) {
    const remainingMs = Number(probe.expiresAtMs) - Date.now();
    if (remainingMs <= 0 || !operation.launch) throw new Error("Plugin-provided Runner probe lease is not active");
    // Runner itself must stop if Core disappears during a setup probe.
    const requestedLimits = [operation.launch.maxRuntimeMs, operation.launch.maxLifetimeMs]
      .filter((value): value is number => typeof value === "number" && value > 0);
    operation.launch.maxRuntimeMs = Math.min(remainingMs, ...requestedLimits);
    delete operation.launch.maxLifetimeMs;
  }
  if (operation.kind === "submit" || operation.kind === "copilot_metadata" || firstPortableResume) {
    // No ticket, headers, environment values, or launch paths belong in metadata.
    // New execution invalidates this lease's earlier stop receipt with its stop flag.
    const dispatched = {
      runnerTaskLease: true, runnerTaskDispatched: true,
      runnerTaskExecutionStopped: false, runnerTaskSessionRetained: false,
      ...(operation.kind === "submit" ? {
        runnerTaskIdentity: operation.runner,
        runnerTaskHarness: operation.runner.harness,
        runnerTaskResumeFrom: operation.resumeFrom ?? null,
        runnerTaskAccountIdentity: operation.accountIdentity,
      } : {}),
    };
    const marked = await db.update(environmentLeases).set({
      metadata: sql`(coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskAdmissionRejection' - 'remoteExecutionTermination') || ${JSON.stringify(dispatched)}::jsonb`,
    }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId),
      eq(environmentLeases.status, "active"), sql`coalesce(${environmentLeases.metadata}->>'runnerTaskRetiring', 'false') != 'true'`,
      requiredProjectAuthProof ? sql`${environmentLeases.metadata}->'runnerTaskProjectAuthValidation' = ${JSON.stringify(requiredProjectAuthProof)}::jsonb` : undefined,
      firstPortableResume ? portableAuthority : undefined,
    )).returning({ id: environmentLeases.id });
    if (marked.length !== 1) throw new Error("Plugin-provided Runner execution lease is not active");
  }
  if (warmAttachment && operation.kind === "prepare") {
    const i = operation.requirements.identity;
    const startup = context?.pluginSupported ? { contextId: context.id, deadlineAtMs: context.deadlineAtMs, runId: i.runId } : undefined;
    const marked = await db.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
      runnerTaskPriorIdentity: { runnerId: prior!.runnerInstanceId, leaseId: prior!.environmentLeaseId, runId: prior!.runId,
        sessionId: prior!.normalizedSessionId, turnId: prior!.turnId, itemId: prior!.itemId },
      runnerTaskIdentity: { runnerId: i.runnerInstanceId, leaseId: i.environmentLeaseId, runId: i.runId,
        sessionId: i.normalizedSessionId, turnId: i.turnId, itemId: i.itemId },
      ...(startup ? { runnerTaskStartup: startup } : {}),
    })}::jsonb` }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.status, "active"),
      sql`coalesce(${environmentLeases.metadata}->>'runnerTaskRetiring', 'false') != 'true'`,
      portableAttachment ? portableAuthority : undefined,
      savedIdentity ? sql`${environmentLeases.metadata}->'runnerTaskIdentity' = ${JSON.stringify(savedIdentity)}::jsonb`
        : sql`${environmentLeases.metadata}->'runnerTaskIdentity' is null`)).returning({id:environmentLeases.id});
    if (marked.length !== 1) throw new Error("Plugin warm task attachment lost authority");
  }
  async function recordTaskStop(result: Extract<ReturnType<typeof parseEnvironmentTaskResult>, {kind:"status" | "copilot_metadata"}>) {
    const receipt = result.kind === "status" && result.executionStopped === true
      ? remoteTerminationReceipt(lease, { providerLeaseId: taskId, state: "stopped" })
      : undefined;
    await db.update(environmentLeases).set({
      metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({ runnerTaskExecutionStopped: true,
        runnerTaskSessionRetained: result.kind === "status" && result.sessionStateAvailable === true,
        ...(result.kind === "status" && result.preparationStopped === true ? { runnerTaskPreparationStopped: true } : {}),
        ...(receipt ? { remoteExecutionTermination: receipt } : {}) })}::jsonb`,
    }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId),
      eq(environmentLeases.providerLeaseId, taskId)));
  }
  try {
    const admissionRejection = metadata.runnerTaskAdmissionRejection as { taskId?: unknown } | undefined;
    const stoppedWithoutSession = !!run && metadata.runnerTaskExecutionStopped === true &&
      metadata.runnerTaskSessionRetained !== true && admissionRejection?.taskId !== taskId;
    if (operation.kind === "describe" && (metadata.runnerTaskReused === true || stoppedWithoutSession)) {
      const state = parseEnvironmentTaskResult({kind:"status"}, taskId, await callWorker("environmentTask", {
        driverKey: metadata.driverKey, companyId: input.companyId, environmentId: environment?.id ?? null,
        issueId: lease.issueId, config: driverConfig, taskId, runId: run?.id ?? null, agentId: run?.agentId ?? null,
        projectIds, lease: {providerLeaseId: taskId, metadata}, operation:{kind:"status"},
      }));
      if (state.kind === "status" && state.executionStopped === true &&
          (metadata.runnerTaskReused === true || state.sessionStateAvailable !== true)) {
        await recordTaskStop(state);
        await executeEnvironmentTask(db, workers, {...input, expectedTaskId:taskId, operation:{kind:"complete"}});
        // Preserve the predecessor's stop proof for checkpoint authorization.
        if (typeof metadata.runnerTaskPreviousLeaseId === "string") await db.update(environmentLeases).set({
          metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({runnerTaskExecutionStopped:true,
            runnerTaskSessionRetained:state.sessionStateAvailable === true})}::jsonb`,
        }).where(and(eq(environmentLeases.id, metadata.runnerTaskPreviousLeaseId), eq(environmentLeases.companyId, input.companyId)));
        if (typeof savedIdentity?.runId === "string") await db.update(environmentLeases).set({
          metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({runnerTaskExecutionStopped:true,
            runnerTaskSessionRetained:state.sessionStateAvailable === true})}::jsonb`,
        }).where(and(
          eq(environmentLeases.companyId, input.companyId),
          eq(environmentLeases.provider, lease.provider!),
          eq(environmentLeases.providerLeaseId, taskId),
          eq(environmentLeases.heartbeatRunId, savedIdentity.runId),
          ne(environmentLeases.id, lease.id),
          sql`${environmentLeases.metadata}->'runnerTaskIdentity'->>'runId' = ${savedIdentity.runId}`,
        ));
        const replacementDriverKey = metadata.driverKey;
        const creationWorker = context && driver.creationOperationVersion === 1
          ? workers.getWorker(plugin.id) : undefined;
        const recoverableCreation = creationWorker?.supportedMethods.includes("environmentInspectLease") === true &&
          metadata.providerMetadata && typeof metadata.providerMetadata === "object" && !Array.isArray(metadata.providerMetadata);
        let abandoned = false;
        const fresh = await createOwnedSandbox(db, {
          companyId: input.companyId, environmentId: environment!.id, heartbeatRunId: lease.heartbeatRunId,
          issueId: lease.issueId, executionWorkspaceId: lease.executionWorkspaceId, provider: lease.provider!,
          pluginId: plugin.id, driverKey: metadata.driverKey, config: {}, requestKey: taskId,
          metadata: { driver: "plugin", pluginId: plugin.id, pluginKey: plugin.pluginKey, driverKey: metadata.driverKey,
            runnerTaskLease: true, agentId: run!.agentId,
            ...(context ? { runnerTaskCreationContextId: context.id } : {}),
            ...(recoverableCreation ? { creationOperationVersion: 1, providerMetadata: metadata.providerMetadata } : {}) },
        }, async identity => {
          const params = { driverKey: replacementDriverKey, companyId: input.companyId, environmentId: environment!.id,
            executionWorkspaceId: lease.executionWorkspaceId ?? undefined,
            issueId: lease.issueId, config: driverConfig, runId: identity.runId, creationOperationId: identity.id,
            agentId: run!.agentId, adapterType: "paperclip_runner",
            ...(typeof metadata.runnerTaskRequestedExpiresAt === "string" ? { requestedExpiresAt: metadata.runnerTaskRequestedExpiresAt } : {}) };
          if (!context) return workers.call(plugin.id, "environmentAcquireLease", params, 30_000);
          const settled = context.trackWorker();
          let observedResource: Parameters<typeof queueSandboxCreationCleanup>[1] | undefined;
          let dispatched = false;
          try {
            return await context.wait(() => {
              dispatched = true;
              const observe = async (result: HostToWorkerMethods["environmentAcquireLease"][1]) => {
                if (!result.providerLeaseId || result.providerLeaseId === taskId) throw new Error("Plugin replacement task identity unavailable");
                const resource = { id: identity.id, companyId: input.companyId, environmentId: environment!.id,
                  providerLeaseId: result.providerLeaseId, providerMetadata: result.metadata };
                await recordSandboxCreationResource(db, resource);
                observedResource = resource;
                if (abandoned || !context.active || context.signal.aborted || Date.now() >= context.deadlineAtMs) {
                  await queueSandboxCreationCleanup(db, resource);
                }
              };
              return recoverableCreation ? creationWorker!.call("environmentAcquireLease", params, 30_000, undefined, settled, context.id, observe)
                : workers.call(plugin.id, "environmentAcquireLease", params, 30_000, undefined, settled, context.id, observe);
            });
          } catch (error) {
            if (!dispatched) settled();
            abandoned = true;
            if (observedResource) await queueSandboxCreationCleanup(db, observedResource);
            throw error;
          }
        });
        if (!fresh.providerLeaseId || fresh.providerLeaseId === taskId) throw new Error("Plugin replacement task identity unavailable");
        const {runnerTaskIdentity:_identity,runnerTaskPriorIdentity:_prior,runnerTaskCredentialHandoff:_handoff,
          runnerTaskResumeFrom:_resume,runnerTaskPreviousLeaseId:_previous,remoteExecutionTermination:_stopped,...rest}=metadata;
        const cleanRest = withoutReusableLeaseHandoff(withoutPortableTaskHandoff(rest)) ?? {};
        const replacementMetadata={...cleanRest,providerMetadata:fresh.metadata ?? {},runnerTaskReused:false,runnerTaskDispatched:false,
          runnerTaskExecutionStopped:false,runnerTaskSessionRetained:false};
        try {
          context?.assertOpen();
          if (!context) await recordSandboxCreationResource(db, { id: String(fresh.metadata!.creationOperationId), companyId: input.companyId,
            environmentId: environment!.id, providerLeaseId: fresh.providerLeaseId });
          const expiresAt=fresh.expiresAt ? new Date(fresh.expiresAt) : null;
          const deadline=typeof metadata.runnerTaskRequestedExpiresAt === "string" ? Date.parse(metadata.runnerTaskRequestedExpiresAt) : null;
          if ((expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now())) ||
              (deadline !== null && (!Number.isFinite(deadline) || !expiresAt || expiresAt.getTime() > deadline)))
            throw new Error("Plugin replacement task expiry is not bounded");
          await attachSandboxCreation(db, String(fresh.metadata!.creationOperationId), { companyId: input.companyId, environmentId: environment!.id, heartbeatRunId: lease.heartbeatRunId }, async tx => {
            context?.assertOpen();
            const [updated] = await tx.update(environmentLeases).set({providerLeaseId:fresh.providerLeaseId,expiresAt,
            metadata:{...replacementMetadata,creationOperationId:fresh.metadata!.creationOperationId},
          }).where(and(eq(environmentLeases.id,lease.id),eq(environmentLeases.providerLeaseId,taskId),
            eq(environmentLeases.status,"active"), sql`coalesce(${environmentLeases.metadata}->>'runnerTaskRetiring', 'false') != 'true'`)).returning({id:environmentLeases.id});
            if (!updated) throw new Error("Plugin task replacement ownership changed");
            const attached = (await environmentService(tx).getLeaseById(updated.id))!;
            context?.assertOpen();
            return attached;
          });
        } catch (error) {
          if (context) await queueSandboxCreationCleanup(db, { id: String(fresh.metadata!.creationOperationId), companyId: input.companyId,
            environmentId: environment!.id, providerLeaseId: fresh.providerLeaseId, providerMetadata: fresh.metadata });
          throw error;
        }
        return executeEnvironmentTask(db, workers, input);
      }
    }
    if (operation.kind === "complete") {
      await settlePluginTaskCredentialHandoff(db, { companyId: input.companyId, leaseId: lease.id, expectedTaskId: taskId }, metadata, async accountIdentity => {
        const snapshot = await executeEnvironmentTask(db, workers, { ...input, expectedTaskId: taskId, operation: { kind: "credentials", accountIdentity } });
        if (snapshot.kind !== "credentials") throw new Error("Plugin Runner credential snapshot unavailable");
        return snapshot.credential;
      });
    }
    const executionContext = context?.pluginSupported && ["describe", "prepare", "check_project_auth", "connection"].includes(operation.kind) ? await context.projection({ pluginId: plugin.id,
      leaseId: lease.id, taskId, environmentId: environment!.id }, async () => {
      try {
        const [identity, configuration] = await Promise.all([
          pluginAgentRuntimeIdentity(db, plugin.id, input.companyId, run!.agentId),
          pluginRegistryService(db).getConfig(plugin.id, input.companyId),
        ]);
        if (!identity) throw new Error("Missing transport binding");
        return { instanceSecrets: identity.instanceSecrets, configuration: configuration?.configJson ?? {} };
      } catch { throw new Error("Plugin task transport unavailable"); }
    }) : undefined;
    const params = {
      driverKey: metadata.driverKey, companyId: input.companyId, environmentId: environment?.id ?? null,
      issueId: lease.issueId, config: driverConfig,
      taskId, runId: run?.id ?? (activeProbe ? String(probe.runId) : null), agentId: run?.agentId ?? null, projectIds,
      lease: { providerLeaseId: lease.providerLeaseId, metadata: lease.metadata ?? undefined },
      ...(workspaceBinding ? { workspace: workspaceBinding } : {}),
      ...(freshWorkspace && (scopesProjects || retainedTask) ? { fresh: freshWorkspace } : {}), operation,
      executionContextSupported: 1 as const,
      ...(executionContext ? { executionContext } : {}),
    };
    const timeout = operation.kind === "copilot_metadata" ? Math.max(1, Math.min(40_000, Number(probe?.expiresAtMs) - Date.now()))
      : executionContext ? Math.max(1, context!.deadlineAtMs - Date.now())
      : driver.sessionHandoffVersion === 1 && (ownership || operation.kind === "describe") ? 90_000
      : operation.kind === "prepare" ? 60_000 : 15_000;
    const result = await callWorker("environmentTask", params, timeout).catch(error => {
      // The plugin may have applied the saved claim before its reply was lost.
      // Keep the same operation ID; the RPC response below still needs validation.
      if (ownership && (!(error instanceof JsonRpcCallError) ||
          error.code === PLUGIN_RPC_ERROR_CODES.TIMEOUT || error.code === PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE)) throw new PluginTaskOwnershipPendingError();
      throw error;
    });
    if (executionContext) context!.assertOpen();
    const parsed = parseEnvironmentTaskResult(operation, taskId, result);
    if (operation.kind === "submit" && parsed.kind === "admission_rejected") {
      const recorded = await db.update(environmentLeases).set({
        metadata: sql`(coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskIdentity' - 'runnerTaskResumeFrom') || ${JSON.stringify({
          runnerTaskAdmissionRejection: {
            taskId,
            reason: parsed.reason,
            ...(operation.resumeFrom ? { resumeFrom: operation.resumeFrom } : {}),
          },
          runnerTaskDispatched: false, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: false,
        })}::jsonb`,
      }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId),
        eq(environmentLeases.providerLeaseId, taskId),
        sql`${environmentLeases.metadata}->>'runnerTaskDispatched' = 'true'`,
        sql`${environmentLeases.metadata}->'runnerTaskIdentity' = ${JSON.stringify(operation.runner)}::jsonb`,
      )).returning({ id: environmentLeases.id });
      if (recorded.length !== 1) throw new Error("Plugin Runner admission receipt is stale");
      return parsed;
    }
    if (stoppedSourceCheckpoint && parsed.kind === "state" && isSettledReadyRunnerState(parsed.state)) {
      parsed.state = {
        ...parsed.state,
        lifecycle: "suspended",
        ...(parsed.state.recoverableFailure !== undefined ? { recoverableFailure: null } : {}),
      };
    }
    if (portableCheckpoint && operation.kind === "read_state" || portableAttachment && operation.kind === "prepare") {
      const identity = operation.kind === "read_state" ? operation.identity : operation.priorIdentity;
      const sourceTaskId = (await readyPortableTaskSource(db, input.companyId, lease.id, identity))?.taskId;
      if (sourceTaskId !== (portableCheckpoint || portableAttachment)) throw new Error("Plugin Runner session ownership changed");
    }
    if (fileOperation) {
      const [current] = await db.select({ lease: environmentLeases, run: heartbeatRuns }).from(environmentLeases)
        .leftJoin(heartbeatRuns, and(eq(heartbeatRuns.id, environmentLeases.heartbeatRunId), eq(heartbeatRuns.companyId, environmentLeases.companyId)))
        .where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId))).limit(1);
      if (!current || current.lease.status !== "active" || current.run?.status !== "running" ||
        current.lease.metadata?.runnerTaskRetiring === true || current.lease.metadata?.runnerTaskExecutionStopped === true ||
        current.lease.expiresAt && current.lease.expiresAt.getTime() <= Date.now()) throw new Error("Plugin Runner file lease expired during transfer");
    }
    if (freshWorkspace && parsed.kind === "description" && parsed.freshWorkspaceVersion !== 1)
      throw new Error("Plugin-provided fresh workspace preparation unavailable");
    if (operation.kind === "prepare" && parsed.kind === "prepared" && (parsed.projectAuthChecked || parsed.projectAuthCheckAtSubmit)) {
      const harness = operation.requirements.provider === "acpx" ? operation.requirements.settings.acpxAgent : operation.requirements.provider;
      if (!harness) throw new Error("Plugin Runner prepared provider unavailable");
      const provider = harness === "codex" ? "openai" : harness === "claude" ? "anthropic" : harness;
      const saved = await db.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
        runnerTaskProjectAuthValidation: { configurationId: parsed.launch.configurationId, provider, projectIds,
          ...(parsed.projectAuthChecked ? {} : { atSubmit: true }) },
      })}::jsonb` }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId),
        eq(environmentLeases.status, "active"), sql`coalesce(${environmentLeases.metadata}->>'runnerTaskRetiring', 'false') != 'true'`)).returning({ id: environmentLeases.id });
      if (saved.length !== 1) throw new Error("Plugin Runner project validation lease expired");
    }
    if (operation.kind === "check_project_auth" && parsed.kind === "project_auth") {
      if (parsed.configurationId !== operation.configurationId || parsed.provider !== operation.provider) throw new Error("Plugin Runner project validation identity mismatch");
      if (parsed.allowed) {
        const saved = await db.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
          runnerTaskProjectAuthValidation: { configurationId: parsed.configurationId, provider: parsed.provider, projectIds },
        })}::jsonb` }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId),
          eq(environmentLeases.status, "active"), sql`coalesce(${environmentLeases.metadata}->>'runnerTaskRetiring', 'false') != 'true'`)).returning({ id: environmentLeases.id });
        if (saved.length !== 1) throw new Error("Plugin Runner project validation lease expired");
      }
    }
    if ((parsed.kind === "status" || parsed.kind === "copilot_metadata") && parsed.executionStopped === true) {
      await recordTaskStop(parsed);
    }
    if (operation.kind === "complete") {
      if (freshWorkspace && metadata.runnerTaskExecutionStopped === true)
        await releaseProviderRecoveryTransfers(input.companyId, freshWorkspace);
      // The provider attested this task stopped: record the stop receipt now, not when
      // the lease's resources are released. A reusable physical task can back several
      // run leases, so confirm retirement for every owner.
      if (metadata.runnerTaskExecutionStopped === true) {
        const owners=lease.leasePolicy === "reuse_by_environment" ? await db.select().from(environmentLeases).where(and(eq(environmentLeases.companyId,input.companyId),
          eq(environmentLeases.provider,lease.provider!),eq(environmentLeases.providerLeaseId,taskId))) : [lease];
        for(const owner of owners) {
          const receipt=remoteTerminationReceipt(owner,{providerLeaseId:taskId,state:"stopped"});
          if(!receipt) continue;
          await writeEnvironmentCleanup(db, tx => tx.update(environmentLeases).set({
            ...(owner.id !== lease.id && owner.status === "retained" ? {status:"released" as const,releasedAt:new Date(),cleanupStatus:"success" as const}:{}),
            metadata:sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({remoteExecutionTermination:receipt,runnerTaskExecutionStopped:true})}::jsonb`,
          }).where(and(eq(environmentLeases.id,owner.id),eq(environmentLeases.providerLeaseId,taskId))), { companyId: owner.companyId, runId: owner.heartbeatRunId ?? undefined });
        }
      }
      await db.update(environmentLeases).set({
        metadata: sql`((case when ${environmentLeases.metadata}->>'runnerTaskPreparationStopped' = 'true'
          then coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskStartup'
          else coalesce(${environmentLeases.metadata}, '{}'::jsonb) end) - 'runnerTaskCleanupDiagnostic') || '{"runnerTaskDispatched":false}'::jsonb`,
      }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId),
        eq(environmentLeases.providerLeaseId, taskId), sql`${environmentLeases.metadata}->>'runnerTaskExecutionStopped' = 'true'`));
    }
    return parsed;
  } catch (error) {
    if (error instanceof PluginTaskOwnershipPendingError) throw error;
    const diagnostic = operation.kind === "submit" && operation.resumeFrom ? readEnvironmentTaskErrorDiagnostic(error) : null;
    if (diagnostic) throw new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: "Plugin Runner source state unavailable",
      data: environmentTaskErrorData({ status: diagnostic.httpStatus, code: diagnostic.errorCode, reason: diagnostic.reason }),
    });
    // Worker errors and schema diagnostics can contain request credentials.
    const innerPluginTaskError = readPluginTaskError(error);
    const credentialHandoffReason = readPluginTaskCredentialHandoffFailureReason(error);
    const credentialWritebackDiagnostic = readPluginTaskCredentialWritebackDiagnostic(error);
    const code = readEnvironmentTaskErrorCode(error);
    const rpcErrorCode = readPluginRpcErrorCodeName(error);
    const workspaceFailureReason = readWorkspaceOperationFailureReason(error);
    const classification = classifyPluginTaskRpcError(error, rpcErrorCode, code, workspaceFailureReason);
    const pluginTaskError: PluginTaskOperationErrorMetadata = innerPluginTaskError ?? {
      operation: operation.kind,
      ...(code ? { errorCode: code } : {}),
      ...(rpcErrorCode ? { rpcErrorCode } : {}),
      ...(workspaceFailureReason ? { workspaceFailureReason } : {}),
      ...(classification.cause ? { cause: classification.cause } : {}),
      ...(classification.retryable !== undefined ? { retryable: classification.retryable } : {}),
    };
    const message = !code && workspaceFailureReason
      ? (workspaceProviderFailureMessage(workspaceFailureReason) ?? DEFAULT_PLUGIN_TASK_UNAVAILABLE_MESSAGE)
      : !code && isNonRetryablePluginTaskError(pluginTaskError)
        ? `Plugin-provided Runner execution operation "${pluginTaskError.operation}" failed (${pluginTaskError.cause ?? pluginTaskError.rpcErrorCode ?? "non_retryable"}); automatic retry is disabled`
        : DEFAULT_PLUGIN_TASK_UNAVAILABLE_MESSAGE;
    throw Object.assign(new Error(message),
      {
        ...(code
          ? { data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError(code)) }
          : workspaceFailureReason
            ? { data: workspaceOperationErrorData(new PluginWorkspaceOperationError(workspaceFailureReason)) }
            : {}),
        pluginTaskError,
        ...(credentialHandoffReason ? { credentialHandoffReason } : {}),
        ...(credentialWritebackDiagnostic ? { credentialWritebackDiagnostic } : {}),
      });
  }
}

/** Failure leaves the dispatch marker and provider handle available to cleanup retries. */
export async function settleDispatchedEnvironmentTask(db: Db, workers: PluginWorkerManager, lease: { id: string; companyId: string },
  options: { executionStopObserved?: boolean } = {}): Promise<false | "stopped" | "completed"> {
  const [current] = await db.update(environmentLeases).set({
    metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || '{"runnerTaskRetiring":true}'::jsonb`,
  }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, lease.companyId)))
    .returning({ metadata: environmentLeases.metadata, heartbeatRunId: environmentLeases.heartbeatRunId, taskId: environmentLeases.providerLeaseId });
  const startupCleanup = current?.metadata?.runnerTaskStartupCleanup as { requiresPreparationStop?: boolean } | undefined;
  const startup = current?.metadata?.runnerTaskStartup;
  if (startupCleanup && current?.metadata?.runnerTaskExecutionStopped === true && current.metadata.runnerTaskDispatched === false &&
      !current.metadata.runnerTaskAdmissionRejection && !startup &&
      (!startupCleanup.requiresPreparationStop || current.metadata.runnerTaskPreparationStopped === true)) return "completed";
  const recordCleanupFailure = async (
    error: unknown,
    stateInfo: { stage: PluginTaskCleanupStage; terminationConfirmed: boolean },
  ): Promise<never> => {
    const pluginTaskError = readPluginTaskError(error);
    const credentialHandoffReason = readPluginTaskCredentialHandoffFailureReason(error);
    const credentialWritebackDiagnostic = readPluginTaskCredentialWritebackDiagnostic(error);
    const reason: PluginTaskCleanupFailureReason =
      !stateInfo.terminationConfirmed
        ? (pluginTaskError ? "task_operation_unavailable" : "termination_unconfirmed")
        : credentialHandoffReason
          ?? (pluginTaskError ? "task_operation_unavailable" : "cleanup_failed");
    const cleanupDiagnostic: PluginTaskCleanupDiagnostic = {
      stage: stateInfo.stage,
      terminationConfirmed: stateInfo.terminationConfirmed,
      reason,
      ...(pluginTaskError ? { pluginTaskError } : {}),
      ...(credentialWritebackDiagnostic ? { credentialWritebackDiagnostic } : {}),
      recordedAt: new Date().toISOString(),
    };
    await writeEnvironmentCleanup(db, tx => tx.update(environmentLeases).set({ status: "pending_cleanup", cleanupStatus: "failed",
      failureReason: "plugin_runner_task_cleanup_unconfirmed", releasedAt: new Date(), updatedAt: new Date(),
      metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({ runnerTaskCleanupDiagnostic: cleanupDiagnostic })}::jsonb`,
    }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, lease.companyId))), { companyId: lease.companyId, runId: current?.heartbeatRunId ?? undefined });
    // Log only closed-enum cleanup metadata; never forward raw worker or credential text.
    logger.warn(
      {
        companyId: lease.companyId,
        leaseId: lease.id,
        runId: current?.heartbeatRunId ?? undefined,
        ...cleanupDiagnostic,
      },
      "Plugin Runner task cleanup failed; retaining lease for cleanup",
    );
    throw Object.assign(new Error("Plugin Runner termination is unconfirmed; the saved lease requires cleanup"), {
      cleanupDiagnostic,
      ...(pluginTaskError ? { pluginTaskError } : {}),
    });
  };
  if (current?.metadata?.runnerTaskDispatched !== true && !startup && !startupCleanup) {
    if (current?.metadata) {
      try {
        await settlePluginTaskCredentialHandoff(db, {
          companyId: lease.companyId, leaseId: lease.id, expectedTaskId: current.taskId ?? undefined,
        }, current.metadata, async accountIdentity => {
          const snapshot = await executeEnvironmentTask(db, workers, { companyId: lease.companyId, leaseId: lease.id,
            expectedTaskId: current.taskId ?? undefined, operation: { kind: "credentials", accountIdentity } });
          if (snapshot.kind !== "credentials") throw new Error("Plugin Runner credential snapshot unavailable");
          return snapshot.credential;
        });
        if (current.metadata.runnerTaskCleanupDiagnostic !== undefined) {
          await db.update(environmentLeases).set({
            metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskCleanupDiagnostic'`,
          }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, lease.companyId)));
        }
      } catch (error) {
        await recordCleanupFailure(error, {
          stage: "complete",
          terminationConfirmed: current.metadata.runnerTaskExecutionStopped === true,
        });
      }
    }
    return current?.metadata?.runnerTaskExecutionStopped === true ? "stopped" : false;
  }
  const scope = { companyId: lease.companyId, leaseId: lease.id };
  let stage: PluginTaskCleanupStage = "status";
  let terminationConfirmed = false;
  try {
    const contextId = (startupCleanup as { contextId?: unknown } | undefined)?.contextId ?? (startup as { contextId?: unknown } | undefined)?.contextId;
    const draining = typeof contextId === "string" ? workers.drainStartup?.(contextId) : undefined;
    void draining?.catch(() => undefined);
    const confirmed = (state?: Awaited<ReturnType<typeof executeEnvironmentTask>>) => state?.kind === "status" && state.executionStopped === true &&
      (!(startup || startupCleanup?.requiresPreparationStop) || state.preparationStopped === true);
    let state = options.executionStopObserved === true
      ? await executeEnvironmentTask(db, workers, { ...scope, operation: { kind: "status" } }) : undefined;
    if (!confirmed(state)) {
      stage = "stop";
      await executeEnvironmentTask(db, workers, { ...scope, operation: { kind: "stop" } });
      stage = "status";
      state = await executeEnvironmentTask(db, workers, { ...scope, operation: { kind: "status" } });
    }
    if (!confirmed(state)) throw new Error("Plugin Runner termination is unconfirmed");
    terminationConfirmed = true;
    stage = "drain_startup";
    await draining;
    stage = "complete";
    await executeEnvironmentTask(db, workers, { ...scope, operation: { kind: "complete" } });
    return "completed";
  } catch (error) {
    return await recordCleanupFailure(error, { stage, terminationConfirmed });
  }
}
