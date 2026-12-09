export const STRANDED_SUCCEEDED_IN_PROGRESS_SOURCE =
  "issue.stranded_succeeded_in_progress_recovery";

export const DEFAULT_STRANDED_SUCCEEDED_IDLE_MS = 30 * 60 * 1000;
export const DEFAULT_STRANDED_SUCCEEDED_MAX_PER_SWEEP = 10;
export const DEFAULT_STRANDED_SUCCEEDED_MAX_ATTEMPTS = 2;

const MIN_ENV_IDLE_MS = 60_000;
const MAX_BACKOFF_MULTIPLIER = 4;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readPositiveInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed) && parsed >= 1) return parsed;
  }
  return null;
}

function readNonNegativeInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function readStrandedSucceededIdleMs(override?: number): number {
  const fromOverride = readNonNegativeInt(override);
  if (fromOverride !== null) return fromOverride;
  const fromEnv = readPositiveInt(process.env.PAPERCLIP_STRANDED_SUCCEEDED_IDLE_MS);
  if (fromEnv !== null) return Math.max(MIN_ENV_IDLE_MS, fromEnv);
  return DEFAULT_STRANDED_SUCCEEDED_IDLE_MS;
}

export function readStrandedSucceededMaxPerSweep(override?: number): number {
  const fromOverride = readPositiveInt(override);
  if (fromOverride !== null) return fromOverride;
  const fromEnv = readPositiveInt(process.env.PAPERCLIP_STRANDED_SUCCEEDED_MAX_PER_SWEEP);
  if (fromEnv !== null) return fromEnv;
  return DEFAULT_STRANDED_SUCCEEDED_MAX_PER_SWEEP;
}

export function readStrandedSucceededMaxAttempts(override?: number): number {
  const fromOverride = readPositiveInt(override);
  if (fromOverride !== null) return fromOverride;
  const fromEnv = readPositiveInt(process.env.PAPERCLIP_STRANDED_SUCCEEDED_MAX_ATTEMPTS);
  if (fromEnv !== null) return fromEnv;
  return DEFAULT_STRANDED_SUCCEEDED_MAX_ATTEMPTS;
}

export type StrandedSucceededInProgressDecision =
  | { kind: "skip"; reason: "liveness_blocked" }
  | { kind: "defer"; deferUntilMs: number }
  | { kind: "escalate"; attempt: number; maxAttempts: number }
  | {
      kind: "enqueue";
      nextAttempt: number;
      maxAttempts: number;
      episodeSourceRunId: string;
    };

export function decideStrandedSucceededInProgressRecovery(input: {
  issueUpdatedAt: Date;
  runId: string;
  runFinishedAt: Date | null;
  runCreatedAt: Date;
  runLivenessState: string | null;
  runContextSnapshot: unknown;
  durableAttemptCount?: number;
  now: Date;
  idleMs?: number;
  maxAttempts?: number;
}): StrandedSucceededInProgressDecision {
  if (input.runLivenessState === "blocked") {
    return { kind: "skip", reason: "liveness_blocked" };
  }

  const context = asRecord(input.runContextSnapshot);
  const contextAttempt =
    readNonNegativeInt(context.strandedSucceededAttempt) ??
    (readNonEmptyString(context.source) === "issue.productive_terminal_continuation_recovery"
      ? 1
      : 0);
  const durableAttempt = readNonNegativeInt(input.durableAttemptCount) ?? 0;
  const currentAttempt = Math.max(contextAttempt, durableAttempt);
  const effectiveMaxAttempts =
    readPositiveInt(context.strandedSucceededMaxAttempts) ??
    readStrandedSucceededMaxAttempts(input.maxAttempts);
  const episodeSourceRunId =
    readNonEmptyString(context.strandedSucceededSourceRunId) ?? input.runId;

  const idleMs = readStrandedSucceededIdleMs(input.idleMs);
  const lastActivityMs = Math.max(
    input.issueUpdatedAt.getTime(),
    (input.runFinishedAt ?? input.runCreatedAt).getTime(),
  );
  const requiredIdleMs = idleMs * Math.min(MAX_BACKOFF_MULTIPLIER, 2 ** currentAttempt);
  if (input.now.getTime() - lastActivityMs < requiredIdleMs) {
    return { kind: "defer", deferUntilMs: lastActivityMs + requiredIdleMs };
  }

  if (currentAttempt >= effectiveMaxAttempts) {
    return {
      kind: "escalate",
      attempt: currentAttempt,
      maxAttempts: effectiveMaxAttempts,
    };
  }

  return {
    kind: "enqueue",
    nextAttempt: currentAttempt + 1,
    maxAttempts: effectiveMaxAttempts,
    episodeSourceRunId,
  };
}
