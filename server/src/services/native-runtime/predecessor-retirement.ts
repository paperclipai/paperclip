import { environmentTaskOperationSchema, environmentTaskResultSchema } from "@paperclipai/plugin-sdk";
import { redactSensitiveText } from "../../redaction.js";
import {
  formatRemoteRunnerRecoveryLabel,
  readRemoteRunnerRecoveryError,
  runnerStateMatchesSettledExitPolicy,
  type SettledRemoteRunnerExitPolicy,
} from "./remote-runner-recovery-diagnostics.js";

/**
 * A new run on a reused sandbox must first retire the previous run's warm
 * Runner there. When that retirement stays unproven (its close failed, or its
 * durable journal cannot prove the owner finished), the new run has done no
 * provider work. It must not fail the task: the next attempt drops the reused
 * sandbox and starts on a fresh one restored from the saved workspace, which
 * cannot meet the old Runner. The old sandbox is kept for the cleanup sweep.
 */
export const NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE = "native_predecessor_retirement_unproven";

/** Lease metadata key: the next acquisition replaces this sandbox instead of resuming it. */
export const REPLACE_BEFORE_REUSE_KEY = "replaceBeforeReuse";
export const REPLACE_BEFORE_REUSE_SCHEMA = "paperclip.replace-before-reuse.v1";

function formatPredecessorRetirementCause(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : String(cause);
  const redacted = redactSensitiveText(raw).replaceAll(/[\r\n]+/g, " ").trim();
  const diagnostic = readRemoteRunnerRecoveryError(cause);
  if (diagnostic) {
    const label = formatRemoteRunnerRecoveryLabel(diagnostic);
    if (!redacted.includes(label)) {
      return redacted ? `${redacted} [${label}]` : `[${label}]`;
    }
  }
  return redacted;
}

export class NativePredecessorRetirementUnprovenError extends Error {
  readonly code = NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE;
  constructor(
    readonly predecessorRunId: string | null,
    /** The sandbox that still holds the unretired owner, when known. */
    readonly providerLeaseId: string | null,
    cause: unknown,
  ) {
    super(`The previous run's session on this sandbox could not be retired (${formatPredecessorRetirementCause(cause)}).`, { cause });
    this.name = "NativePredecessorRetirementUnprovenError";
  }
}

export const NATIVE_PREDECESSOR_RETIREMENT_DIRECTORY_BUSY_CODE = "native_predecessor_retirement_directory_busy";

export class NativePredecessorRetirementDirectoryBusyError extends Error {
  readonly code = NATIVE_PREDECESSOR_RETIREMENT_DIRECTORY_BUSY_CODE;
  constructor(readonly predecessorRunId: string | null, cause: unknown) {
    super("Another run of this agent kept its files busy while the previous run's session was retired. Retry the run.", { cause });
    this.name = "NativePredecessorRetirementDirectoryBusyError";
  }
}

/** The typed error itself or one of its first causes (AggregateError members included). */
export function findNativePredecessorRetirementUnproven(error: unknown): NativePredecessorRetirementUnprovenError | null {
  const pending: unknown[] = [error];
  for (let seen = 0; pending.length > 0 && seen < 16; seen++) {
    const current = pending.shift();
    if (current instanceof NativePredecessorRetirementUnprovenError) return current;
    if (current instanceof AggregateError) pending.push(...current.errors);
    if (current instanceof Error && current.cause !== undefined) pending.push(current.cause);
  }
  return null;
}

/** Durable record on a failed run whose next attempt drops its reused sandbox. */
export const PREDECESSOR_RETIREMENT_FALLBACK_KEY = "predecessorRetirementFallback";

export type PredecessorRetirementFallback = {
  version: 1;
  providerWorkStarted: false;
  predecessorRunId: string | null;
  replacedProviderLeaseIds: string[];
  issueStatusAtFailure?: string;
};

export function readPredecessorRetirementFallback(resultJson: unknown): PredecessorRetirementFallback | null {
  if (typeof resultJson !== "object" || resultJson === null) return null;
  const value = (resultJson as Record<string, unknown>)[PREDECESSOR_RETIREMENT_FALLBACK_KEY];
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  return record.version === 1 && record.providerWorkStarted === false ? record as PredecessorRetirementFallback : null;
}

export type ReplaceBeforeReuseMarker = {
  schema: typeof REPLACE_BEFORE_REUSE_SCHEMA;
  runId: string;
  predecessorRunId: string | null;
  recordedAt: string;
};

export function readReplaceBeforeReuseMarker(metadata: Record<string, unknown> | null | undefined): ReplaceBeforeReuseMarker | null {
  const value = metadata?.[REPLACE_BEFORE_REUSE_KEY];
  if (typeof value !== "object" || value === null) return null;
  const marker = value as Record<string, unknown>;
  return marker.schema === REPLACE_BEFORE_REUSE_SCHEMA && typeof marker.runId === "string"
    ? marker as ReplaceBeforeReuseMarker : null;
}

const settledAdoptedPluginRunnerExitStates = new WeakMap<object, Record<string, unknown>>();

/** Checks that a plugin Runner state record matches the expected durable recovery identity. */
export function pluginRunnerStateMatchesIdentity(
  state: Record<string, unknown>,
  identity: Record<string, unknown>,
): boolean {
  return state.schema === "paperclip.runner.durable.state.v1"
    && Object.entries(identity).every(([key, value]) => state[key] === value);
}

/** Records a verified settled Runner state against an exited plugin-task error. */
export function recordSettledPluginRunnerTaskExitState(
  error: object,
  state: Record<string, unknown>,
): void {
  settledAdoptedPluginRunnerExitStates.set(error, state);
}

/**
 * Returns the verified settled durable Runner state recorded when an adopted
 * plugin task exited cleanly under an authorized recovery policy.
 */
export function readSettledPluginRunnerTaskExitState(
  error: unknown,
): Record<string, unknown> | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const recorded = settledAdoptedPluginRunnerExitStates.get(current);
    if (recorded !== undefined) return recorded;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Reads a stopped plugin task's durable state via `resumeFrom` and verifies
 * both its recovery identity and its settled exit policy before reuse.
 */
export async function readSettledPluginRunnerTaskResumeState(input: {
  task: (operation: unknown) => Promise<unknown>;
  identity: unknown;
  resumeFrom: string;
  policy: SettledRemoteRunnerExitPolicy;
}): Promise<Record<string, unknown> | null> {
  const operation = environmentTaskOperationSchema.parse({
    kind: "read_state",
    identity: input.identity,
    resumeFrom: input.resumeFrom,
  });
  if (operation.kind !== "read_state") return null;
  let raw: unknown;
  try {
    raw = await input.task(operation);
  } catch {
    return null;
  }
  const parsed = environmentTaskResultSchema.safeParse(raw);
  if (!parsed.success || parsed.data.kind !== "state") return null;
  if (!pluginRunnerStateMatchesIdentity(parsed.data.state, operation.identity)) return null;
  return runnerStateMatchesSettledExitPolicy(parsed.data.state, input.policy)
    ? parsed.data.state
    : null;
}
