import type { AgentAppearance, RunStartupStage } from "@paperclipai/shared";
import { HEARTBEAT_RUN_LIST_DEFAULT_LIMIT } from "@paperclipai/shared";
import type { IssueRecoveryAction } from "@paperclipai/shared";
import type {
  HeartbeatRun,
  HeartbeatRunEvent,
  WorkspaceOperation,
  ProviderTraceFrame,
  ProviderTraceMetadata,
} from "@paperclipai/shared";
import { tenantSessionRecovery } from "@/lib/tenant-session-recovery";
import { api, type RequestOptions } from "./client";

export interface RunLivenessFields {
  livenessState: HeartbeatRun["livenessState"];
  livenessReason: string | null;
  continuationAttempt: number;
  lastUsefulActionAt: string | Date | null;
  nextAction: string | null;
}

export interface ActiveRunForIssue {
  execution?: HeartbeatRun["execution"];
  id: string;
  runtimeMode?: "legacy" | "native";
  wakeupRequestId?: string | null;
  queuedCommentSourceWakeIds?: string[] | null;
  status: string;
  invocationSource: string;
  triggerDetail: string | null;
  contextCommentId?: string | null;
  contextWakeCommentId?: string | null;
  startedAt: string | Date | null;
  finishedAt: string | Date | null;
  createdAt: string | Date;
  agentId: string;
  agentName: string;
  agentAppearance?: AgentAppearance | null;
  avatarUrl?: string;
  adapterType: string;
  logBytes?: number | null;
  lastOutputBytes?: number | null;
  issueId?: string | null;
  livenessState?: RunLivenessFields["livenessState"];
  livenessReason?: string | null;
  continuationAttempt?: number;
  lastUsefulActionAt?: string | Date | null;
  nextAction?: string | null;
  outputSilence?: HeartbeatRun["outputSilence"];
  currentStatusMessage?: string | null;
  currentStatusUpdatedAt?: string | Date | null;
  currentToolName?: string | null;
  lastAssistantSnippet?: string | null;
  lastEventAt?: string | Date | null;
  startupStage?: RunStartupStage | null;
  startupSessionResumed?: boolean;
}

export interface LiveRunForIssue {
  execution?: HeartbeatRun["execution"];
  id: string;
  runtimeMode?: "legacy" | "native";
  wakeupRequestId?: string | null;
  queuedCommentSourceWakeIds?: string[] | null;
  status: string;
  invocationSource: string;
  triggerDetail: string | null;
  contextCommentId?: string | null;
  contextWakeCommentId?: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  agentId: string;
  agentName: string;
  agentAppearance?: AgentAppearance | null;
  avatarUrl?: string;
  adapterType: string;
  logBytes?: number | null;
  lastOutputBytes?: number | null;
  issueId?: string | null;
  livenessState?: RunLivenessFields["livenessState"];
  livenessReason?: string | null;
  continuationAttempt?: number;
  lastUsefulActionAt?: string | null;
  nextAction?: string | null;
  outputSilence?: HeartbeatRun["outputSilence"];
  currentStatusMessage?: string | null;
  currentStatusUpdatedAt?: string | null;
  currentToolName?: string | null;
  lastAssistantSnippet?: string | null;
  lastEventAt?: string | null;
  startupStage?: RunStartupStage | null;
  startupSessionResumed?: boolean;
}

export interface WatchdogDecisionInput {
  runId: string;
  decision: "snooze" | "continue" | "dismissed_false_positive";
  evaluationIssueId?: string | null;
  reason?: string | null;
  snoozedUntil?: string | null;
}

export type RuntimeRequestKind =
  | "runtime"
  | "command_approval"
  | "file_approval"
  | "permission_approval"
  | "user_input"
  | "elicitation";

export type RuntimeRequestResolution =
  | { action: "accept" | "accept_for_session" | "decline" | "cancel" }
  | { action: "submit"; answers: Record<string, { answers: string[] }> }
  | { action: "submit"; content: Record<string, unknown> }
  | { action: "submit"; response: import("@paperclipai/adapter-utils").PaperclipQuestionResponse };

export interface HeartbeatRunListOptions extends RequestOptions {
  latestFailuresOnly?: boolean;
  summary?: boolean;
  offset?: number;
}

export interface ProviderTraceInspection {
  trace: ProviderTraceMetadata | null;
  entries: Array<Record<string, unknown>>;
}

interface HeartbeatRunLogResponse {
  runId: string;
  store: string;
  logRef: string;
  content: string;
  nextOffset?: number;
}

interface InFlightLogEntry {
  promise: Promise<HeartbeatRunLogResponse>;
  controller: AbortController;
  subscribers: number;
}

const inFlightLogRequests = new Map<string, InFlightLogEntry>();

function toLogAbortError(signal?: AbortSignal): unknown {
  if (signal?.reason !== undefined) return signal.reason;
  return new DOMException("Aborted", "AbortError");
}

function coalesceHeartbeatRunLog(
  runId: string,
  offset = 0,
  limitBytes = 256000,
  options?: RequestOptions & { alignStartToRecord?: boolean },
): Promise<HeartbeatRunLogResponse> {
  const callerSignal = options?.signal;
  if (callerSignal?.aborted) {
    return Promise.reject(toLogAbortError(callerSignal));
  }

  const alignStartToRecord = Boolean(options?.alignStartToRecord && offset > 0);
  const path = `/heartbeat-runs/${runId}/log?offset=${encodeURIComponent(String(offset))}&limitBytes=${encodeURIComponent(String(limitBytes))}${alignStartToRecord ? "&alignStartToRecord=true" : ""}`;
  if (options?.fresh || options?.timeoutMs !== undefined) {
    return api.get<HeartbeatRunLogResponse>(path, options);
  }

  const key = `${runId}:${offset ?? ""}:${limitBytes ?? ""}${alignStartToRecord ? ":align" : ""}`;
  let entry = inFlightLogRequests.get(key);
  if (!entry) {
    const controller = new AbortController();
    const forwardedOptions: RequestOptions = {
      signal: controller.signal,
      ...(options?.cache ? { cache: options.cache } : {}),
      ...(options?.headers ? { headers: options.headers } : {}),
    };
    const promise = api.get<HeartbeatRunLogResponse>(path, forwardedOptions);
    const created: InFlightLogEntry = {
      promise,
      controller,
      subscribers: 0,
    };
    inFlightLogRequests.set(key, created);
    void promise
      .finally(() => {
        if (inFlightLogRequests.get(key) === created) {
          inFlightLogRequests.delete(key);
        }
      })
      .catch(() => {});
    entry = created;
  }

  const activeEntry = entry;
  activeEntry.subscribers += 1;

  return new Promise<HeartbeatRunLogResponse>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      callerSignal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      activeEntry.subscribers -= 1;
      if (activeEntry.subscribers <= 0) {
        if (inFlightLogRequests.get(key) === activeEntry) {
          inFlightLogRequests.delete(key);
        }
        activeEntry.controller.abort();
      }
      reject(toLogAbortError(callerSignal));
    };
    if (callerSignal) {
      callerSignal.addEventListener("abort", onAbort, { once: true });
    }
    activeEntry.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        activeEntry.subscribers -= 1;
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        activeEntry.subscribers -= 1;
        reject(error);
      },
    );
  });
}

export const heartbeatsApi = {
  executionForIssue: (issueId: string) => api.get<{ runId: string; agentId: string; recoveryAction: IssueRecoveryAction | null; execution: HeartbeatRun["execution"] } | null>(`/issues/${issueId}/execution`),
  list: (
    companyId: string,
    agentId?: string,
    limit = HEARTBEAT_RUN_LIST_DEFAULT_LIMIT,
    options: HeartbeatRunListOptions = {},
  ) => {
    const searchParams = new URLSearchParams();
    if (agentId) searchParams.set("agentId", agentId);
    if (limit) searchParams.set("limit", String(limit));
    if (typeof options.offset === "number" && Number.isFinite(options.offset) && options.offset > 0) {
      searchParams.set("offset", String(Math.floor(options.offset)));
    }
    if (options.summary) searchParams.set("summary", "true");
    if (options.latestFailuresOnly) searchParams.set("latestFailuresOnly", "true");
    const qs = searchParams.toString();
    const path = `/companies/${companyId}/heartbeat-runs${qs ? `?${qs}` : ""}`;
    return options.signal
      ? api.get<HeartbeatRun[]>(path, { signal: options.signal })
      : api.get<HeartbeatRun[]>(path);
  },
  get: (runId: string, options?: RequestOptions) =>
    options
      ? api.get<HeartbeatRun>(`/heartbeat-runs/${runId}`, options)
      : api.get<HeartbeatRun>(`/heartbeat-runs/${runId}`),
  conversationEvents: (runId: string, afterSeq = 0, limit = 200, options?: RequestOptions) =>
    api.get<HeartbeatRunEvent[]>(
      `/heartbeat-runs/${runId}/events?view=conversation&afterSeq=${encodeURIComponent(String(afterSeq))}&limit=${encodeURIComponent(String(limit))}`,
      options,
    ),
  taskPanelActivations: (runId: string, options?: RequestOptions) =>
    api.get<Array<{ pluginKey: string; slotId: string }>>(`/heartbeat-runs/${encodeURIComponent(runId)}/events?view=plugin-panels`, options),
  events: (runId: string, afterSeq = 0, limit = 200, options?: RequestOptions) =>
    api.get<HeartbeatRunEvent[]>(
      `/heartbeat-runs/${runId}/events?afterSeq=${encodeURIComponent(String(afterSeq))}&limit=${encodeURIComponent(String(limit))}`,
      options,
    ),
  log: (runId: string, offset = 0, limitBytes = 256000, options?: RequestOptions & { alignStartToRecord?: boolean }) =>
    coalesceHeartbeatRunLog(runId, offset, limitBytes, options),
  workspaceOperations: (runId: string, options?: RequestOptions) =>
    options
      ? api.get<WorkspaceOperation[]>(`/heartbeat-runs/${runId}/workspace-operations`, options)
      : api.get<WorkspaceOperation[]>(`/heartbeat-runs/${runId}/workspace-operations`),
  providerTrace: (runId: string) =>
    api.get<ProviderTraceInspection>(`/heartbeat-runs/${runId}/provider-trace`),
  providerTraceMetadata: (companyId: string, runIds: string[], options?: RequestOptions) => {
    const params = new URLSearchParams({ runIds: runIds.slice(0, 100).join(",") });
    const path = `/companies/${companyId}/provider-traces?${params.toString()}`;
    return options
      ? api.get<ProviderTraceMetadata[]>(path, options)
      : api.get<ProviderTraceMetadata[]>(path);
  },
  revealProviderTraceFrame: (runId: string, frameId: number) =>
    api.post<ProviderTraceFrame>(
      `/heartbeat-runs/${runId}/provider-trace/frames/${frameId}/reveal`,
      {},
    ),
  deleteProviderTrace: (runId: string) =>
    api.delete<{ ok: true }>(`/heartbeat-runs/${runId}/provider-trace`),
  downloadProviderTrace: async (runId: string): Promise<Blob> => {
    const response = await fetch(
      `/api/heartbeat-runs/${runId}/provider-trace/download`,
      {
        credentials: "include",
        headers: { Accept: "application/x-ndjson" },
      },
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      const recovery = tenantSessionRecovery.recoverIfNeeded(response.status, body);
      if (recovery) return recovery;
      throw new Error(
        body?.error ?? `Trace download failed: ${response.status}`,
      );
    }
    return response.blob();
  },
  workspaceOperationLog: (
    operationId: string,
    offset = 0,
    limitBytes = 256000,
  ) =>
    api.get<{
      operationId: string;
      store: string;
      logRef: string;
      content: string;
      nextOffset?: number;
    }>(
      `/workspace-operations/${operationId}/log?offset=${encodeURIComponent(String(offset))}&limitBytes=${encodeURIComponent(String(limitBytes))}`,
    ),
  cancel: async (runId: string, options?: { cancellationRequestId: string }) => {
    const run = await api.post<HeartbeatRun | null>(`/heartbeat-runs/${runId}/cancel`, options ?? {});
    if (options && run?.status !== "cancelled") {
      const value = run?.resultJson?.nativeCancellation;
      const intent = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
      const pending = run?.id === runId && intent?.schema === "paperclip.native-cancellation.v1"
        && intent.runId === runId && intent.companyId === run.companyId
        && intent.intentId === `native-cancellation:${options.cancellationRequestId}` && intent.scope === "run"
        && intent.dispatchState === "pending" && intent.dispatched === false
        && typeof intent.intentAuditId === "string" && intent.intentAuditId.length > 0;
      if (!pending) throw new Error("Stop was not accepted because the run changed.");
    }
    return run;
  },
  resolveRuntimeRequest: (input: {
    runId: string;
    requestId: string;
    turnId: string;
    requestKind: RuntimeRequestKind;
    resolution: RuntimeRequestResolution;
  }) =>
    api.post<{ accepted: true; commandId: string }>(
      `/heartbeat-runs/${input.runId}/runtime-requests/${encodeURIComponent(input.requestId)}/resolve`,
      {
        turnId: input.turnId,
        requestKind: input.requestKind,
        resolution: input.resolution,
      },
    ),
  recordWatchdogDecision: (input: WatchdogDecisionInput) =>
    api.post(`/heartbeat-runs/${input.runId}/watchdog-decisions`, {
      decision: input.decision,
      evaluationIssueId: input.evaluationIssueId ?? null,
      reason: input.reason ?? null,
      snoozedUntil: input.snoozedUntil ?? null,
    }),
  liveRunsForIssue: (issueId: string, options?: RequestOptions) =>
    options
      ? api.get<LiveRunForIssue[]>(`/issues/${issueId}/live-runs`, options)
      : api.get<LiveRunForIssue[]>(`/issues/${issueId}/live-runs`),
  activeRunForIssue: (issueId: string, options?: RequestOptions) =>
    options
      ? api.get<ActiveRunForIssue | null>(`/issues/${issueId}/active-run`, options)
      : api.get<ActiveRunForIssue | null>(`/issues/${issueId}/active-run`),
  liveRunsForCompany: (
    companyId: string,
    options?: number | { minCount?: number; limit?: number; distinctTasks?: boolean },
  ) => {
    const searchParams = new URLSearchParams();
    if (typeof options === "number") {
      searchParams.set("minCount", String(options));
    } else if (options) {
      if (options.minCount)
        searchParams.set("minCount", String(options.minCount));
      if (options.limit) searchParams.set("limit", String(options.limit));
      if (options.distinctTasks) searchParams.set("distinctTasks", "true");
    }
    const qs = searchParams.toString();
    return api.get<LiveRunForIssue[]>(
      `/companies/${companyId}/live-runs${qs ? `?${qs}` : ""}`,
    );
  },
};
