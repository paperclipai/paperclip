/**
 * Legacy type definitions retained solely for frozen chat-catalog eval fixtures
 * after Status Cards were removed from Paperclip Core.
 */
export type LegacyCompanySearchQuery = Record<string, unknown>;

export interface StatusCardRefreshPolicy {
  mode: "manual" | "interval" | "reactive";
  intervalMinutes?: number;
  debounceSeconds?: number;
  maxUpdatesPerHour?: number;
  triggers: {
    statusTransitions: boolean;
    membershipChanges: boolean;
    humanComments: boolean;
    assigneeChanges: boolean;
    anyUpdate: boolean;
  };
  activeHours?: {
    start: string;
    end: string;
    timezone: string;
  };
  dailyTokenCap?: number;
}

export interface StatusCard {
  id: string;
  companyId: string;
  createdByUserId: string | null;
  createdByAgentId: string | null;
  title: string | null;
  titlePinned: boolean;
  interestPrompt: string;
  queries: LegacyCompanySearchQuery[];
  queryVersion: number;
  queryCompiledAt: string | null;
  queryCompiledByAgentId: string | null;
  agentId: string | null;
  refreshPolicy: StatusCardRefreshPolicy;
  state: "compiling" | "active" | "error" | "paused_budget" | "paused_hours";
  pendingChangeCount: number;
  lastChangeAt: string | null;
  fingerprint: Record<
    string,
    {
      status: string;
      updatedAt: string;
      latestHumanCommentAt?: string | null;
      identifier?: string | null;
      title?: string;
      assigneeAgentId?: string | null;
      assigneeUserId?: string | null;
    }
  > | null;
  fingerprintAt: string | null;
  mentionedIssueIds: string[];
  documentId: string | null;
  lastUpdateRunKind: "full" | "incremental" | null;
  lastGeneratedAt: string | null;
  lastModel: string | null;
  generatingIssueId: string | null;
  failureReason: string | null;
  nextEvalAt: string | null;
  archivedAt: string | null;
  archivedByUserId: string | null;
  archivedByAgentId: string | null;
  createdAt: string;
  updatedAt: string;
  summaryBody?: string | null;
  watchedIssueCount?: number;
  todayTokens?: number;
  todayCostCents?: number;
  href?: string;
}

export interface StatusCardUpdate {
  id: string;
  cardId: string;
  kind: "compile" | "full" | "incremental";
  trigger: "manual" | "interval" | "reactive" | "restore";
  generationIssueId: string | null;
  runId: string | null;
  changes: Array<{
    issueId: string;
    identifier: string;
    from: string | null;
    to: string | null;
    changeKind: string;
  }>;
  inputTokens: number;
  outputTokens: number;
  costCents: number;
  model: string | null;
  queryVersion: number | null;
  changeSummary: string | null;
  startedAt: string;
  finishedAt: string | null;
  status: "running" | "ok" | "failed";
  error: string | null;
}

export interface StatusCardSummaryRevision {
  id: string;
  revisionNumber: number;
  title: string | null;
  body: string;
  changeSummary: string | null;
  createdAt: string;
}
