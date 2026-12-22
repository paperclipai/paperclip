export const DEFAULT_ACPX_STALLED_TOOL_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_ACPX_STALLED_TOOL_MARGIN_MS = 15 * 60 * 1000;
export const ACPX_STALLED_TOOL_ERROR_CODE = "acpx_stalled_tool";

const KNOWN_TOOL_KINDS = new Set([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);

export interface AcpxStalledToolTrip {
  code: typeof ACPX_STALLED_TOOL_ERROR_CODE;
  message: string;
  toolKind: string;
  silentMs: number;
}

export interface AcpxStalledToolWatchdog {
  readonly tripped: AcpxStalledToolTrip | null;
  observe(event: {
    type?: unknown;
    toolCallId?: unknown;
    kind?: unknown;
    status?: unknown;
  }): void;
  observeProgress(): void;
  dispose(): void;
}

interface PendingToolRecord {
  kind: string;
  lastUpdateAt: number;
}

function isPendingToolStatus(status: unknown): boolean {
  return status === undefined || status === null || status === "pending" || status === "in_progress";
}

function normalizeToolKind(kind: unknown): string {
  return typeof kind === "string" && KNOWN_TOOL_KINDS.has(kind) ? kind : "unknown";
}

/**
 * Resolve how long a turn with a pending tool call may remain completely silent
 * before the sidecar cancels it. `PAPERCLIP_ACPX_STALLED_TOOL_TIMEOUT_MS`
 * overrides the default (0 or negative disables). Otherwise keep at least
 * `DEFAULT_ACPX_STALLED_TOOL_MARGIN_MS` above configured bash/MCP tool bounds.
 */
export function resolveAcpxStalledToolTimeoutMs(env: NodeJS.ProcessEnv): number {
  const rawOverride = env.PAPERCLIP_ACPX_STALLED_TOOL_TIMEOUT_MS;
  if (typeof rawOverride === "string" && rawOverride.trim() !== "") {
    const parsed = Number(rawOverride);
    if (Number.isFinite(parsed)) {
      return parsed > 0 ? Math.round(parsed) : 0;
    }
  }
  const toolBounds = [env.MCP_TOOL_TIMEOUT, env.BASH_MAX_TIMEOUT_MS]
    .map((value) => (typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN))
    .filter((value) => Number.isFinite(value) && value > 0);
  return Math.max(
    DEFAULT_ACPX_STALLED_TOOL_TIMEOUT_MS,
    ...toolBounds.map((value) => value + DEFAULT_ACPX_STALLED_TOOL_MARGIN_MS),
  );
}

/**
 * Event-driven watchdog (single armed `setTimeout`, zero idle polling) that
 * detects when an ACPX provider turn goes completely silent while one or more
 * tool calls remain pending (for example, a backgrounded shell command that
 * hangs or fails to wake the agent). Never trips while waiting on a human
 * permission or elicitation gate.
 */
export function createAcpxStalledToolWatchdog(options: {
  timeoutMs: number;
  now?: () => number;
  isWaitingForUser?: () => boolean;
  onStall: (trip: AcpxStalledToolTrip) => void;
}): AcpxStalledToolWatchdog {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.round(options.timeoutMs) : 0;
  const now = options.now ?? (() => Date.now());
  const isWaitingForUser = options.isWaitingForUser ?? (() => false);
  const pendingTools = new Map<string, PendingToolRecord>();
  let lastActivityAt = now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tripped: AcpxStalledToolTrip | null = null;
  let disposed = false;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const arm = (): void => {
    clearTimer();
    if (disposed || tripped !== null || timeoutMs <= 0 || pendingTools.size === 0) return;
    const elapsed = Math.max(0, now() - lastActivityAt);
    const delayMs = Math.max(1, timeoutMs - elapsed);
    timer = setTimeout(check, delayMs);
    timer.unref?.();
  };

  const check = (): void => {
    timer = null;
    if (disposed || tripped !== null || pendingTools.size === 0) return;
    const checkedAt = now();
    if (isWaitingForUser()) {
      // Human approval or elicitation is legitimately holding the turn; re-arm
      // from now so resolving the prompt does not immediately trip.
      lastActivityAt = checkedAt;
      arm();
      return;
    }
    const silentMs = checkedAt - lastActivityAt;
    if (silentMs < timeoutMs) {
      arm();
      return;
    }
    let oldest: PendingToolRecord | null = null;
    for (const tool of pendingTools.values()) {
      if (!oldest || tool.lastUpdateAt < oldest.lastUpdateAt) oldest = tool;
    }
    if (!oldest) return;
    const toolSilentMs = Math.max(silentMs, checkedAt - oldest.lastUpdateAt);
    tripped = {
      code: ACPX_STALLED_TOOL_ERROR_CODE,
      toolKind: oldest.kind,
      silentMs: toolSilentMs,
      message: `A pending tool call (kind ${oldest.kind}) had no update and the turn remained silent for ${Math.round(toolSilentMs / 1000)}s; Paperclip ended the hung turn.`,
    };
    clearTimer();
    options.onStall(tripped);
  };

  return {
    get tripped() {
      return tripped;
    },
    observe(event) {
      if (disposed || tripped !== null || timeoutMs <= 0) return;
      const observedAt = now();
      lastActivityAt = observedAt;
      if (event.type === "tool_call" && typeof event.toolCallId === "string" && event.toolCallId.length > 0) {
        if (isPendingToolStatus(event.status)) {
          const previous = pendingTools.get(event.toolCallId);
          pendingTools.set(event.toolCallId, {
            kind: event.kind !== undefined ? normalizeToolKind(event.kind) : (previous?.kind ?? "unknown"),
            lastUpdateAt: observedAt,
          });
        } else {
          pendingTools.delete(event.toolCallId);
        }
      }
      if (pendingTools.size > 0) arm();
      else clearTimer();
    },
    observeProgress() {
      if (disposed || tripped !== null || timeoutMs <= 0) return;
      lastActivityAt = now();
      if (pendingTools.size > 0) arm();
    },
    dispose() {
      disposed = true;
      pendingTools.clear();
      clearTimer();
    },
  };
}

export function applyAcpxStalledToolTerminal(
  terminal: Record<string, unknown>,
  watchdog: AcpxStalledToolWatchdog | null,
): Record<string, unknown> {
  if (!watchdog?.tripped) return terminal;
  return {
    status: "failed",
    error: {
      code: watchdog.tripped.code,
      message: watchdog.tripped.message,
      retryable: false,
    },
  };
}
