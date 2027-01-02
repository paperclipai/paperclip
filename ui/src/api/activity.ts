import type { ActivityEvent, ExecutionProjection, RunLivenessState } from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

export type { RunLivenessState } from "@paperclipai/shared";

export const ISSUE_HISTORY_PAGE_MAX = 100;

async function fullIssueHistory<T>(
  issueId: string,
  kind: "activity" | "runs",
  getId: (row: T) => string,
  options?: RequestOptions,
  onFirstPage?: (page: T[]) => void,
) {
  const rows: T[] = [];
  let before: string | undefined;
  for (;;) {
    const params = new URLSearchParams({ limit: String(ISSUE_HISTORY_PAGE_MAX) });
    if (before) params.set("before", before);
    const path = `/issues/${issueId}/${kind}?${params}`;
    const page = options ? await api.get<T[]>(path, options) : await api.get<T[]>(path);
    if (before !== undefined && page.length > 0 && getId(page[page.length - 1]!) === before) return rows;
    rows.push(...page);
    if (page.length !== ISSUE_HISTORY_PAGE_MAX) return rows;
    if (before === undefined) onFirstPage?.(page);
    before = getId(page[page.length - 1]!);
  }
}

export interface RunWorkMark {
  at: string;
  name: string | null;
  kind: "tool" | "check" | "progress";
}

export interface RunForIssue {
  runId: string;
  workPreview?: RunWorkMark[];
  execution?: ExecutionProjection | null;
  runtimeMode?: "legacy" | "native";
  wakeupRequestId?: string | null;
  queuedCommentSourceWakeIds?: string[] | null;
  status: string;
  agentId: string;
  adapterType: string;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  invocationSource: string;
  responsibleUserId?: string | null;
  errorCode?: string | null;
  /** Bounded model rejection or the fixed credential-sharing denial message. */
  error?: string | null;
  /** Bounded code naming why a generic failure (such as `adapter_failed`) failed, e.g. `40001`. */
  failureCause?: string | null;
  usageJson: Record<string, unknown> | null;
  resultJson: Record<string, unknown> | null;
  logBytes?: number | null;
  hasLog?: boolean;
  retryOfRunId?: string | null;
  scheduledRetryAt?: string | null;
  scheduledRetryAttempt?: number;
  scheduledRetryReason?: string | null;
  retryExhaustedReason?: string | null;
  /** Who started a retry run: a named person who pressed Retry, or automatic recovery. */
  retriedBy?: { kind: "person"; personName: string; summary: string } | { kind: "automatic"; summary: string } | null;
  livenessState?: RunLivenessState | null;
  livenessReason?: string | null;
  continuationAttempt?: number;
  lastUsefulActionAt?: string | null;
  nextAction?: string | null;
  triggeringChatInputId?: string | null;
  wakeCommentIds?: string[] | null;
  undoneFrom?: string | null;
  /** Queued messages this run's first provider turn took while it was starting. */
  firstTurnCommentIds?: string[] | null;
  wakeCommentId?: string | null;
  contextCommentId?: string | null;
  contextIssueId?: string | null;
  contextSnapshot?: Record<string, unknown> | null;
  environment?: {
    id: string;
    name: string;
    driver: string;
  } | null;
  environmentLease?: {
    id: string;
    status: string;
    leasePolicy: string;
    provider: string | null;
    providerLeaseId: string | null;
    executionWorkspaceId: string | null;
    workspacePath: string | null;
    failureReason: string | null;
    cleanupStatus: string | null;
    acquiredAt: string | Date;
    releasedAt: string | Date | null;
  } | null;
}

export interface IssueForRun {
  issueId: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
}

export const activityApi = {
  list: (
    companyId: string,
    filters?: { entityType?: string; entityId?: string; agentId?: string; limit?: number },
    options?: RequestOptions,
  ) => {
    const params = new URLSearchParams();
    if (filters?.entityType) params.set("entityType", filters.entityType);
    if (filters?.entityId) params.set("entityId", filters.entityId);
    if (filters?.agentId) params.set("agentId", filters.agentId);
    if (filters?.limit) params.set("limit", String(filters.limit));
    const qs = params.toString();
    return api.get<ActivityEvent[]>(`/companies/${companyId}/activity${qs ? `?${qs}` : ""}`, options);
  },
  recentForIssue: (issueId: string, options?: RequestOptions) =>
    options
      ? api.get<ActivityEvent[]>(`/issues/${issueId}/activity?view=recent`, options)
      : api.get<ActivityEvent[]>(`/issues/${issueId}/activity?view=recent`),
  inputFactsForIssue: async (issueId: string, commentIds: string[], options?: RequestOptions) => {
    const batches: Promise<ActivityEvent[]>[] = [];
    const requestOptions = options ? { ...options, fresh: true } : { fresh: true };
    for (let start = 0; start < commentIds.length; start += 100) {
      const params = new URLSearchParams({ view: "comment-inputs", commentIds: commentIds.slice(start, start + 100).join(",") });
      // A steer can replace an in-flight batch. The new query must read the committed receipt.
      batches.push(api.get<ActivityEvent[]>(`/issues/${issueId}/activity?${params}`, requestOptions));
    }
    return (await Promise.all(batches)).flat();
  },
  forIssue: (issueId: string, options?: RequestOptions, onFirstPage?: (page: ActivityEvent[]) => void) =>
    fullIssueHistory<ActivityEvent>(issueId, "activity", (event) => event.id, options, onFirstPage),
  recentRunsForIssue: (issueId: string, options?: RequestOptions) =>
    options
      ? api.get<RunForIssue[]>(`/issues/${issueId}/runs?view=recent`, options)
      : api.get<RunForIssue[]>(`/issues/${issueId}/runs?view=recent`),
  runsForIssue: (issueId: string, options?: RequestOptions, onFirstPage?: (page: RunForIssue[]) => void) =>
    fullIssueHistory<RunForIssue>(issueId, "runs", (run) => run.runId, options, onFirstPage),
  runsByIdsForIssue: (issueId: string, runIds: string[], options?: RequestOptions) => {
    const ids = [...new Set(runIds)];
    return Promise.all(Array.from({ length: Math.ceil(ids.length / 100) }, (_, index) => {
      const path = `/issues/${issueId}/runs?runIds=${ids.slice(index * 100, (index + 1) * 100).join(",")}`;
      return options ? api.get<RunForIssue[]>(path, options) : api.get<RunForIssue[]>(path);
    })).then(pages => pages.flat());
  },
  issuesForRun: (runId: string, options?: RequestOptions) =>
    options
      ? api.get<IssueForRun[]>(`/heartbeat-runs/${runId}/issues`, options)
      : api.get<IssueForRun[]>(`/heartbeat-runs/${runId}/issues`),
};
