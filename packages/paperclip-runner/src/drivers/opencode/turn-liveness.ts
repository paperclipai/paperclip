export interface OpenCodeTurnLivenessPolicy {
  /** How often to reconcile `/session/status` while an active turn is silent. */
  reconcileIntervalMs: number;
  /** Short delay before reconciling a turn restored from a persisted snapshot. */
  resumeReconcileDelayMs: number;
  /** Minimum silence on a freshly started turn before an `idle`/absent status settles it. */
  idleReconcileGraceMs: number;
  /** Maximum duration OpenCode may stay in `session.status: retry` without progress. */
  maxRetryDurationMs: number;
  /** Maximum consecutive OpenCode retry attempts without progress. */
  maxRetryAttempts: number;
  /** Silence bound when no tool/request is pending and the proxy sees zero in-flight LLM calls. */
  silentNoInflightStallMs: number;
  /** Silence bound when no tool/request is pending while an LLM call is in flight (or unmetered). */
  silentBusyStallMs: number;
}

export const DEFAULT_OPENCODE_TURN_LIVENESS_POLICY: OpenCodeTurnLivenessPolicy = {
  reconcileIntervalMs: 60_000,
  resumeReconcileDelayMs: 5_000,
  idleReconcileGraceMs: 15_000,
  maxRetryDurationMs: 180_000,
  maxRetryAttempts: 8,
  silentNoInflightStallMs: 180_000,
  silentBusyStallMs: 600_000,
};

export function resolveOpenCodeTurnLivenessPolicy(
  overrides?: Partial<OpenCodeTurnLivenessPolicy>,
): OpenCodeTurnLivenessPolicy {
  const clamp = (value: number | undefined, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 1
      ? Math.floor(value)
      : fallback;
  return {
    reconcileIntervalMs: clamp(overrides?.reconcileIntervalMs, DEFAULT_OPENCODE_TURN_LIVENESS_POLICY.reconcileIntervalMs),
    resumeReconcileDelayMs: clamp(overrides?.resumeReconcileDelayMs, DEFAULT_OPENCODE_TURN_LIVENESS_POLICY.resumeReconcileDelayMs),
    idleReconcileGraceMs: clamp(overrides?.idleReconcileGraceMs, DEFAULT_OPENCODE_TURN_LIVENESS_POLICY.idleReconcileGraceMs),
    maxRetryDurationMs: clamp(overrides?.maxRetryDurationMs, DEFAULT_OPENCODE_TURN_LIVENESS_POLICY.maxRetryDurationMs),
    maxRetryAttempts: clamp(overrides?.maxRetryAttempts, DEFAULT_OPENCODE_TURN_LIVENESS_POLICY.maxRetryAttempts),
    silentNoInflightStallMs: clamp(overrides?.silentNoInflightStallMs, DEFAULT_OPENCODE_TURN_LIVENESS_POLICY.silentNoInflightStallMs),
    silentBusyStallMs: clamp(overrides?.silentBusyStallMs, DEFAULT_OPENCODE_TURN_LIVENESS_POLICY.silentBusyStallMs),
  };
}

export type OpenCodeStallCode = "opencode_turn_stalled" | "opencode_retry_stalled";

export interface OpenCodeTurnStallDecision {
  code: OpenCodeStallCode;
  message: string;
  silentMs: number;
  retryAttempts?: number;
  retryDurationMs?: number;
  lastRetryMessage?: string;
  providerInflightResponses?: number;
}

export type OpenCodeReconcileDecision =
  | { action: "wait" }
  | { action: "retry_diagnostic"; attempt: number; message: string }
  | { action: "reconcile_idle" }
  | { action: "fail_stall"; stall: OpenCodeTurnStallDecision };

export interface OpenCodeRetryObservation {
  emitDiagnostic: boolean;
  attempt: number;
  message: string;
  stall: OpenCodeTurnStallDecision | null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

export function parseOpenCodeSessionStatus(value: unknown):
  | { type: "busy" }
  | { type: "idle" }
  | { type: "retry"; attempt: number; message: string; next?: number }
  | null {
  const status = record(value);
  const type = text(status.type);
  if (type === "busy") return { type: "busy" };
  if (type === "idle") return { type: "idle" };
  if (type === "retry") {
    const attempt = typeof status.attempt === "number" && Number.isFinite(status.attempt) && status.attempt >= 1
      ? Math.floor(status.attempt)
      : 1;
    const message = text(status.message, "OpenCode is retrying the model request.");
    const next = typeof status.next === "number" && Number.isFinite(status.next) ? status.next : undefined;
    return { type: "retry", attempt, message, ...(next !== undefined ? { next } : {}) };
  }
  return null;
}

export interface ReconciledOpenCodeAssistantMessage {
  info: Record<string, unknown>;
  parts: Record<string, unknown>[];
  error: Record<string, unknown> | null;
}

/**
 * Inspect the tail of `GET /session/{id}/message` after OpenCode reports idle
 * to recover either a missed assistant error or missed final assistant parts
 * created during the current turn.
 */
export function extractLatestTurnAssistantMessage(
  messages: unknown,
  priorTurnMessageIds: ReadonlySet<string>,
): ReconciledOpenCodeAssistantMessage | null {
  if (!Array.isArray(messages)) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = record(messages[index]);
    const info = record(entry.info);
    const role = text(info.role);
    // Stop at the latest user prompt so an earlier turn's assistant reply or
    // error can never settle a newer turn that produced no assistant message.
    if (role === "user") return null;
    if (role !== "assistant") continue;
    const messageId = text(info.id, text(info.messageID, text(info.messageId)));
    if (messageId && priorTurnMessageIds.has(messageId)) return null;
    const parts = Array.isArray(entry.parts)
      ? entry.parts.map((part) => record(part)).filter((part) => Object.keys(part).length > 0)
      : [];
    const errorObj = record(info.error);
    const error = Object.keys(errorObj).length > 0 ? errorObj : null;
    return { info, parts, error };
  }
  return null;
}

export class OpenCodeTurnLivenessTracker {
  readonly policy: OpenCodeTurnLivenessPolicy;
  #turnId: string | null = null;
  #lastProgressAtMs = 0;
  #resumed = false;
  #retryStartedAtMs: number | null = null;
  #retryAttempts = 0;
  #retryDiagnosticEmitted = false;
  #lastRetryMessage: string | null = null;

  constructor(policy?: Partial<OpenCodeTurnLivenessPolicy>) {
    this.policy = resolveOpenCodeTurnLivenessPolicy(policy);
  }

  get activeTurnId(): string | null {
    return this.#turnId;
  }

  onTurnStarted(turnId: string, nowMs: number, options: { resumed?: boolean } = {}): void {
    this.#turnId = turnId;
    this.#lastProgressAtMs = nowMs;
    this.#resumed = Boolean(options.resumed);
    this.#clearRetryState();
  }

  remainingIdleGraceMs(turnId: string, nowMs: number): number | null {
    if (this.#turnId !== turnId) return null;
    if (this.#resumed) return 0;
    const silentMs = Math.max(0, nowMs - this.#lastProgressAtMs);
    return Math.max(0, this.policy.idleReconcileGraceMs - silentMs);
  }

  onProgressEvent(turnId: string, nowMs: number): void {
    if (this.#turnId !== turnId) return;
    this.#lastProgressAtMs = nowMs;
    this.#resumed = false;
    this.#clearRetryState();
  }

  onTurnSettled(turnId?: string): void {
    if (turnId !== undefined && this.#turnId !== turnId) return;
    this.#turnId = null;
    this.#resumed = false;
    this.#clearRetryState();
  }

  onRetryStatus(
    turnId: string,
    input: { attempt: number; message: string; nowMs: number; fromPoll?: boolean },
  ): OpenCodeRetryObservation | null {
    if (this.#turnId !== turnId) return null;
    if (this.#retryStartedAtMs === null) this.#retryStartedAtMs = input.nowMs;
    this.#retryAttempts = input.fromPoll
      ? Math.max(this.#retryAttempts, input.attempt)
      : Math.max(this.#retryAttempts + 1, input.attempt);
    this.#lastRetryMessage = input.message;
    const emitDiagnostic = !this.#retryDiagnosticEmitted;
    this.#retryDiagnosticEmitted = true;
    const retryDurationMs = Math.max(0, input.nowMs - this.#retryStartedAtMs);
    const silentMs = Math.max(0, input.nowMs - this.#lastProgressAtMs);
    const exceeded =
      this.#retryAttempts >= this.policy.maxRetryAttempts ||
      retryDurationMs >= this.policy.maxRetryDurationMs;
    return {
      emitDiagnostic,
      attempt: this.#retryAttempts,
      message: input.message,
      stall: exceeded
        ? {
            code: "opencode_retry_stalled",
            message: `OpenCode remained in a provider retry loop without progress (${this.#retryAttempts} attempts over ${Math.round(retryDurationMs / 1000)}s).`,
            silentMs,
            retryAttempts: this.#retryAttempts,
            retryDurationMs,
            lastRetryMessage: input.message,
          }
        : null,
    };
  }

  evaluateReconcileStatus(
    turnId: string,
    rawStatus: unknown,
    context: {
      nowMs: number;
      hasPendingWork: boolean;
      hasActiveNativeTools?: boolean;
      providerInflightResponses?: number;
      statusQueryFailed?: boolean;
    },
  ): OpenCodeReconcileDecision {
    if (this.#turnId !== turnId) return { action: "wait" };
    if (context.hasPendingWork) {
      // Driver-owned pending work (in-flight prompt submission, MCP tool call,
      // or pending user request) is active work; refresh the inactivity baseline.
      this.#lastProgressAtMs = context.nowMs;
      return { action: "wait" };
    }
    const silentMs = Math.max(0, context.nowMs - this.#lastProgressAtMs);
    const parsed = context.statusQueryFailed ? null : parseOpenCodeSessionStatus(rawStatus);
    if (!context.statusQueryFailed && (parsed === null || parsed.type === "idle")) {
      // Even if a native tool part still appears running locally, OpenCode
      // reporting idle means the tool-completion SSE event was lost; reconcile
      // once the grace window (or resume flag) allows it.
      if (this.#resumed || silentMs >= this.policy.idleReconcileGraceMs) {
        return { action: "reconcile_idle" };
      }
      return { action: "wait" };
    }
    if (parsed?.type === "retry") {
      const obs = this.onRetryStatus(turnId, {
        attempt: parsed.attempt,
        message: parsed.message,
        nowMs: context.nowMs,
        fromPoll: true,
      });
      if (obs?.stall) return { action: "fail_stall", stall: obs.stall };
      if (obs?.emitDiagnostic) {
        return { action: "retry_diagnostic", attempt: obs.attempt, message: obs.message };
      }
      return { action: "wait" };
    }
    if (context.hasActiveNativeTools) {
      // OpenCode is still busy (or status could not be read) while a native tool
      // is running; keep the stall exemption and refresh the progress baseline.
      this.#lastProgressAtMs = context.nowMs;
      return { action: "wait" };
    }
    const threshold =
      context.providerInflightResponses === 0
        ? this.policy.silentNoInflightStallMs
        : this.policy.silentBusyStallMs;
    if (silentMs >= threshold) {
      const detail =
        context.providerInflightResponses === 0
          ? "no active tool calls or in-flight model requests"
          : "no provider events or tool activity";
      return {
        action: "fail_stall",
        stall: {
          code: "opencode_turn_stalled",
          message: `OpenCode turn produced no progress for ${Math.round(silentMs / 1000)}s with ${detail}.`,
          silentMs,
          ...(context.providerInflightResponses !== undefined
            ? { providerInflightResponses: context.providerInflightResponses }
            : {}),
        },
      };
    }
    return { action: "wait" };
  }

  #clearRetryState(): void {
    this.#retryStartedAtMs = null;
    this.#retryAttempts = 0;
    this.#retryDiagnosticEmitted = false;
    this.#lastRetryMessage = null;
  }
}

export interface OpenCodeTurnLivenessControllerHost {
  nowMs: () => number;
  isClosed: () => boolean;
  activeTurnId: () => string | null;
  isTurnTerminal: (turnId: string) => boolean;
  isTurnInterrupted: (turnId: string) => boolean;
  isEmptyResponseRecoveryArmed: () => boolean;
  hasPendingWork: () => boolean;
  hasActiveNativeTools: () => boolean;
  clearStaleNativeTools: () => void;
  providerInflightResponses: () => number | undefined;
  awaitCompletionSettlement: () => Promise<void>;
  readSessionStatus: () => Promise<unknown>;
  readRecentMessages: () => Promise<unknown>;
  priorTurnMessageIds: () => ReadonlySet<string>;
  emitRetryDiagnostic: (turnId: string, attempt: number, message: string) => void;
  replayReconciledEvent: (event: Record<string, unknown>) => void;
  failStalledTurn: (turnId: string, stall: OpenCodeTurnStallDecision) => void;
  providerSessionId: string;
}

export interface OpenCodeTurnLivenessController {
  readonly policy: OpenCodeTurnLivenessPolicy;
  onTurnStarted(turnId: string, options?: { resumed?: boolean }): void;
  onStreamReconnected(turnId: string): void;
  onProgressEvent(turnId: string): void;
  onRetryStatus(turnId: string, input: { attempt: number; message: string }): boolean;
  arm(delayMs?: number): void;
  clear(turnId?: string): void;
  checkNow(): Promise<void>;
}

/**
 * Owns the periodic `/session/status` reconciliation timer and silent-turn /
 * retry-loop stall detection for an active OpenCode session.
 */
export function createOpenCodeTurnLivenessController(
  host: OpenCodeTurnLivenessControllerHost,
  policyOverrides?: Partial<OpenCodeTurnLivenessPolicy>,
): OpenCodeTurnLivenessController {
  const tracker = new OpenCodeTurnLivenessTracker(policyOverrides);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking = false;

  const stopTimer = () => {
    clearTimeout(timer);
    timer = undefined;
  };

  const arm = (delayMs?: number) => {
    stopTimer();
    if (host.isClosed() || !host.activeTurnId()) return;
    timer = setTimeout(() => {
      timer = undefined;
      void checkNow();
    }, delayMs ?? tracker.policy.reconcileIntervalMs);
    timer.unref?.();
  };

  const canStillAct = (turnId: string): boolean =>
    !host.isClosed() &&
    host.activeTurnId() === turnId &&
    !host.isTurnTerminal(turnId) &&
    !host.isTurnInterrupted(turnId);

  const settleStalled = async (turnId: string, stall: OpenCodeTurnStallDecision) => {
    await host.awaitCompletionSettlement();
    if (!canStillAct(turnId)) return;
    clear(turnId);
    host.failStalledTurn(turnId, stall);
  };

  const reconcileIdle = async (turnId: string) => {
    await host.awaitCompletionSettlement();
    if (!canStillAct(turnId) || host.hasPendingWork() || host.isEmptyResponseRecoveryArmed()) return;
    let messages: unknown;
    try {
      messages = await host.readRecentMessages();
    } catch {
      // Do not synthesize session.idle when stored messages cannot be read:
      // a missed session.error could be hidden. Retry on the next check.
      return;
    }
    if (!Array.isArray(messages)) return;
    if (!canStillAct(turnId) || host.hasPendingWork() || host.isEmptyResponseRecoveryArmed()) return;
    const latest = extractLatestTurnAssistantMessage(messages, host.priorTurnMessageIds());
    if (latest?.error) {
      host.clearStaleNativeTools();
      host.replayReconciledEvent({
        type: "session.error",
        properties: { sessionID: host.providerSessionId, error: latest.error },
      });
      return;
    }
    if (latest) {
      host.replayReconciledEvent({
        type: "message.updated",
        properties: { info: { ...latest.info, sessionID: host.providerSessionId } },
      });
      for (const part of latest.parts) {
        host.replayReconciledEvent({
          type: "message.part.updated",
          properties: { part: { ...part, sessionID: host.providerSessionId } },
        });
      }
    }
    host.clearStaleNativeTools();
    host.replayReconciledEvent({
      type: "session.idle",
      properties: { sessionID: host.providerSessionId },
    });
  };

  const checkNow = async () => {
    if (host.isClosed() || checking) return;
    const turnId = host.activeTurnId();
    if (!turnId || host.isTurnTerminal(turnId)) return;
    if (host.isTurnInterrupted(turnId) || host.isEmptyResponseRecoveryArmed()) {
      arm();
      return;
    }
    if (host.hasPendingWork()) {
      tracker.onProgressEvent(turnId, host.nowMs());
      arm();
      return;
    }
    checking = true;
    try {
      let rawStatus: unknown = null;
      let statusQueryFailed = false;
      try {
        rawStatus = await host.readSessionStatus();
      } catch {
        statusQueryFailed = true;
      }
      if (!canStillAct(turnId) || host.isEmptyResponseRecoveryArmed()) return;
      const decision = tracker.evaluateReconcileStatus(turnId, rawStatus, {
        nowMs: host.nowMs(),
        hasPendingWork: host.hasPendingWork(),
        hasActiveNativeTools: host.hasActiveNativeTools(),
        providerInflightResponses: host.providerInflightResponses(),
        statusQueryFailed,
      });
      if (decision.action === "retry_diagnostic") {
        host.emitRetryDiagnostic(turnId, decision.attempt, decision.message);
      } else if (decision.action === "reconcile_idle") {
        await reconcileIdle(turnId);
      } else if (decision.action === "fail_stall") {
        await settleStalled(turnId, decision.stall);
      }
    } finally {
      checking = false;
      const active = host.activeTurnId();
      if (!host.isClosed() && active && !host.isTurnTerminal(active)) {
        arm();
      }
    }
  };

  const clear = (turnId?: string) => {
    stopTimer();
    tracker.onTurnSettled(turnId);
  };

  return {
    policy: tracker.policy,
    onTurnStarted(turnId, options) {
      tracker.onTurnStarted(turnId, host.nowMs(), options);
    },
    onStreamReconnected(turnId) {
      if (host.isClosed() || host.activeTurnId() !== turnId || host.isTurnTerminal(turnId)) return;
      const remainingGraceMs = tracker.remainingIdleGraceMs(turnId, host.nowMs());
      if (remainingGraceMs === null) return;
      if (remainingGraceMs === 0) {
        void checkNow();
      } else {
        arm(Math.min(remainingGraceMs, tracker.policy.reconcileIntervalMs));
      }
    },
    onProgressEvent(turnId) {
      tracker.onProgressEvent(turnId, host.nowMs());
    },
    onRetryStatus(turnId, input) {
      const obs = tracker.onRetryStatus(turnId, { ...input, nowMs: host.nowMs() });
      if (!obs) return false;
      if (obs.emitDiagnostic) host.emitRetryDiagnostic(turnId, obs.attempt, obs.message);
      if (obs.stall) {
        void settleStalled(turnId, obs.stall);
        return true;
      }
      return false;
    },
    arm,
    clear,
    checkNow,
  };
}
