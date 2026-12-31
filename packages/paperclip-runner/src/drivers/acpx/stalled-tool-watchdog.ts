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
    [key: string]: unknown;
  }): void;
  observeProgress(): void;
  dispose(): void;
}

interface PendingToolRecord {
  kind: string;
  lastUpdateAt: number;
  childSessionId?: string;
}

const MAX_SETTLED_TOOL_IDS = 512;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readGrokSubagentMeta(event: Record<string, unknown>): {
  childSessionId?: string;
  event?: string;
  status?: unknown;
} | null {
  const meta = isRecord(event._meta) ? event._meta : null;
  const subagent = meta && isRecord(meta.paperclipGrokSubagent) ? meta.paperclipGrokSubagent : null;
  if (!subagent) return null;
  return {
    childSessionId: typeof subagent.childSessionId === "string" && subagent.childSessionId.length > 0
      ? subagent.childSessionId
      : undefined,
    event: typeof subagent.event === "string" && subagent.event.length > 0 ? subagent.event : undefined,
    status: subagent.status,
  };
}

function isPendingToolStatus(status: unknown): boolean {
  return status === undefined || status === null || status === "pending" || status === "in_progress";
}

function normalizeToolKind(kind: unknown): string {
  return typeof kind === "string" && KNOWN_TOOL_KINDS.has(kind) ? kind : "unknown";
}

/**
 * Resolve how long a turn with a pending tool call may remain completely silent
 * before the sidecar cancels it. Keeps at least `DEFAULT_ACPX_STALLED_TOOL_MARGIN_MS`
 * above any configured `MCP_TOOL_TIMEOUT` or `BASH_MAX_TIMEOUT_MS` in the
 * effective provider environment (such as Claude's 60-minute MCP timeout).
 */
export function resolveAcpxStalledToolTimeoutMs(env: NodeJS.ProcessEnv): number {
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
  const settledToolIds = new Set<string>();
  let lastActivityAt = now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tripped: AcpxStalledToolTrip | null = null;
  let disposed = false;

  const rememberSettledTool = (toolCallId: string): void => {
    settledToolIds.delete(toolCallId);
    if (settledToolIds.size >= MAX_SETTLED_TOOL_IDS) {
      const oldest = settledToolIds.values().next().value;
      if (oldest !== undefined) settledToolIds.delete(oldest);
    }
    settledToolIds.add(toolCallId);
  };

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
        const grokSubagent = readGrokSubagentMeta(event);
        if (grokSubagent && typeof grokSubagent.event === "string") {
          // Synthetic _x.ai/session_notification lifecycle carriers lack top-level
          // tool status; never let them register or re-open parent pending tools.
          if (grokSubagent.event === "finished") {
            if (grokSubagent.childSessionId) {
              for (const [pendingId, record] of pendingTools) {
                if (record.childSessionId === grokSubagent.childSessionId) {
                  pendingTools.delete(pendingId);
                  rememberSettledTool(pendingId);
                }
              }
            }
            if (grokSubagent.status !== undefined && !isPendingToolStatus(grokSubagent.status)) {
              pendingTools.delete(event.toolCallId);
              rememberSettledTool(event.toolCallId);
            }
          }
          const activeParent = pendingTools.get(event.toolCallId);
          if (activeParent) {
            activeParent.lastUpdateAt = observedAt;
          }
        } else if (isPendingToolStatus(event.status)) {
          // Trailing status-less updates must not re-open an already settled tool call.
          const isTrailingStatuslessUpdate =
            (event.status === undefined || event.status === null) && settledToolIds.has(event.toolCallId);
          if (!isTrailingStatuslessUpdate) {
            settledToolIds.delete(event.toolCallId);
            const previous = pendingTools.get(event.toolCallId);
            const childSessionId = grokSubagent?.childSessionId ?? previous?.childSessionId;
            pendingTools.set(event.toolCallId, {
              kind: event.kind !== undefined ? normalizeToolKind(event.kind) : (previous?.kind ?? "unknown"),
              lastUpdateAt: observedAt,
              ...(childSessionId ? { childSessionId } : {}),
            });
          }
        } else {
          pendingTools.delete(event.toolCallId);
          rememberSettledTool(event.toolCallId);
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
