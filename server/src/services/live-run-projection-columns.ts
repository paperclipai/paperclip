import { sql } from "drizzle-orm";
import { heartbeatRuns } from "@paperclipai/db";
import { runStopPresentationJson } from "./run-cancellation.js";

export const executionRunColumns = {
  id: heartbeatRuns.id,
  agentId: heartbeatRuns.agentId,
  driverKind: heartbeatRuns.driverKind,
  errorCode: heartbeatRuns.errorCode,
  executionControlDeadlineAt: heartbeatRuns.executionControlDeadlineAt,
  finishedAt: heartbeatRuns.finishedAt,
  lastOutputAt: heartbeatRuns.lastOutputAt,
  lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt,
  nativeIssueId: heartbeatRuns.nativeIssueId,
  nextAction: heartbeatRuns.nextAction,
  processPid: heartbeatRuns.processPid,
  retryOfRunId: heartbeatRuns.retryOfRunId,
  runtimeMode: heartbeatRuns.runtimeMode,
  scheduledRetryAt: heartbeatRuns.scheduledRetryAt,
  scheduledRetryAttempt: heartbeatRuns.scheduledRetryAttempt,
  scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
  startedAt: heartbeatRuns.startedAt,
  status: heartbeatRuns.status,
  contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object(
    'issueId', ${heartbeatRuns.contextSnapshot}->'issueId',
    'wakeReason', ${heartbeatRuns.contextSnapshot}->'wakeReason',
    'failureRetriesBeforeAiConnectionWait', ${heartbeatRuns.contextSnapshot}->'failureRetriesBeforeAiConnectionWait',
    'failureRetriesBeforeWorkspaceWait', ${heartbeatRuns.contextSnapshot}->'failureRetriesBeforeWorkspaceWait',
    'executionRetryAccounting', ${heartbeatRuns.contextSnapshot}->'executionRetryAccounting')`,
  resultJson: sql<Record<string, unknown> | null>`case when ${heartbeatRuns.resultJson} is null then null else ${runStopPresentationJson(heartbeatRuns.resultJson)} || jsonb_build_object(
    'finalizationPhase', ${heartbeatRuns.resultJson}->'finalizationPhase',
    'finalizationReasonCode', ${heartbeatRuns.resultJson}->'finalizationReasonCode') end`,
};

export type ExecutionProjectionRunInput = Pick<
  typeof heartbeatRuns.$inferSelect,
  keyof typeof executionRunColumns
>;

/** Extra scalar columns on `heartbeat_runs` needed to build `ExecutionProjectionRunInput` without re-querying. */
export const executionProjectionExtraScalarColumns = {
  _driverKind: heartbeatRuns.driverKind,
  _errorCode: heartbeatRuns.errorCode,
  _executionControlDeadlineAt: heartbeatRuns.executionControlDeadlineAt,
  _nativeIssueId: heartbeatRuns.nativeIssueId,
  _processPid: heartbeatRuns.processPid,
  _retryOfRunId: heartbeatRuns.retryOfRunId,
  _scheduledRetryAt: heartbeatRuns.scheduledRetryAt,
  _scheduledRetryAttempt: heartbeatRuns.scheduledRetryAttempt,
  _scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
} as const;

/**
 * Extracts cost + execution stop/finalization fields from `result_json` in a
 * single `jsonb_to_record` pass so PostgreSQL detoasts the TOASTed JSONB column
 * once per row instead of 10+ times across separate SQL queries.
 */
export function singlePassLiveRunResultJsonSql() {
  return sql<Record<string, unknown> | null>`case when ${heartbeatRuns.resultJson} is null then null else (
    select jsonb_build_object(
      'costUsd', coalesce(
        (r."costUsd")::numeric,
        (r."cost_usd")::numeric,
        (r."total_cost_usd")::numeric
      )::text,
      'cancellation', jsonb_build_object(
        'source', left(r.cancellation->>'source', 32),
        'expected', r.cancellation->'expected',
        'initiator', jsonb_build_object('type', left(r.cancellation->'initiator'->>'type', 32)),
        'reason', left(r.cancellation->>'reason', 512),
        'recordedAt', left(r.cancellation->>'recordedAt', 64)
      ),
      'executionCancellation', jsonb_build_object(
        'state', left(r."executionCancellation"->>'state', 32),
        'proof', left(r."executionCancellation"->>'proof', 64)
      ),
      'finalizationPhase', r."finalizationPhase",
      'finalizationReasonCode', r."finalizationReasonCode"
    )
    from jsonb_to_record(
      case when jsonb_typeof(${heartbeatRuns.resultJson}) = 'object'
        then ${heartbeatRuns.resultJson} else '{}'::jsonb end
    ) as r(
      "costUsd" text,
      "cost_usd" text,
      "total_cost_usd" text,
      cancellation jsonb,
      "executionCancellation" jsonb,
      "finalizationPhase" jsonb,
      "finalizationReasonCode" jsonb
    )
  ) end`;
}

/**
 * Extracts live-run summary, execution projection, and optional redaction or
 * wake-id fields from `context_snapshot` in a single `jsonb_to_record` pass so
 * PostgreSQL detoasts the TOASTed JSONB column once per row.
 */
export function singlePassLiveRunContextSnapshotSql(options: {
  includeSecretRedactions?: boolean;
  includeQueuedCommentSourceWakeIds?: boolean;
} = {}) {
  const extraBuild = [
    ...(options.includeSecretRedactions
      ? [sql`'paperclipSecretRedactions', c."paperclipSecretRedactions"`]
      : []),
    ...(options.includeQueuedCommentSourceWakeIds
      ? [sql`'queuedCommentSourceWakeIds', c."queuedCommentSourceWakeIds"`]
      : []),
  ];
  const extraCols = [
    ...(options.includeSecretRedactions ? [sql`"paperclipSecretRedactions" jsonb`] : []),
    ...(options.includeQueuedCommentSourceWakeIds ? [sql`"queuedCommentSourceWakeIds" jsonb`] : []),
  ];
  return sql<Record<string, unknown> | null>`case when ${heartbeatRuns.contextSnapshot} is null then null else (
    select jsonb_build_object(
      'commentId', c."commentId",
      'wakeCommentId', c."wakeCommentId",
      'issueId', c."issueId",
      'wakeReason', c."wakeReason",
      'failureRetriesBeforeAiConnectionWait', c."failureRetriesBeforeAiConnectionWait",
      'failureRetriesBeforeWorkspaceWait', c."failureRetriesBeforeWorkspaceWait",
      'executionRetryAccounting', c."executionRetryAccounting"
      ${extraBuild.length ? sql`, ${sql.join(extraBuild, sql`, `)}` : sql``}
    )
    from jsonb_to_record(
      case when jsonb_typeof(${heartbeatRuns.contextSnapshot}) = 'object'
        then ${heartbeatRuns.contextSnapshot} else '{}'::jsonb end
    ) as c(
      "commentId" text,
      "wakeCommentId" text,
      "issueId" jsonb,
      "wakeReason" jsonb,
      "failureRetriesBeforeAiConnectionWait" jsonb,
      "failureRetriesBeforeWorkspaceWait" jsonb,
      "executionRetryAccounting" jsonb
      ${extraCols.length ? sql`, ${sql.join(extraCols, sql`, `)}` : sql``}
    )
  ) end`;
}

/**
 * Extracts token usage fields from `usage_json` in a single `jsonb_to_record`
 * pass, preserving `numeric` string representation for wire compatibility.
 */
export function singlePassLiveRunUsageJsonSql() {
  return sql<Record<string, string | null> | null>`case when ${heartbeatRuns.usageJson} is null then null else (
    select jsonb_build_object(
      'inputTokens', (u."inputTokens")::numeric::text,
      'cachedInputTokens', (u."cachedInputTokens")::numeric::text,
      'outputTokens', (u."outputTokens")::numeric::text,
      'totalTokens', (u."totalTokens")::numeric::text
    )
    from jsonb_to_record(
      case when jsonb_typeof(${heartbeatRuns.usageJson}) = 'object'
        then ${heartbeatRuns.usageJson} else '{}'::jsonb end
    ) as u("inputTokens" text, "cachedInputTokens" text, "outputTokens" text, "totalTokens" text)
  ) end`;
}

export function buildPreloadedExecutionProjectionRun(row: {
  id: string;
  agentId: string;
  finishedAt: Date | null;
  lastOutputAt: Date | null;
  lastUsefulActionAt: Date | null;
  nextAction: string | null;
  runtimeMode: string;
  startedAt: Date | null;
  status: string;
  _driverKind: string | null;
  _errorCode: string | null;
  _executionControlDeadlineAt: Date | null;
  _nativeIssueId: string | null;
  _processPid: number | null;
  _retryOfRunId: string | null;
  _scheduledRetryAt: Date | null;
  _scheduledRetryAttempt: number;
  _scheduledRetryReason: string | null;
  _ctx: Record<string, unknown> | null;
  _result: Record<string, unknown> | null;
}): ExecutionProjectionRunInput {
  const ctx = row._ctx ?? {};
  const result = row._result;
  return {
    id: row.id,
    agentId: row.agentId,
    driverKind: row._driverKind,
    errorCode: row._errorCode,
    executionControlDeadlineAt: row._executionControlDeadlineAt,
    finishedAt: row.finishedAt,
    lastOutputAt: row.lastOutputAt,
    lastUsefulActionAt: row.lastUsefulActionAt,
    nativeIssueId: row._nativeIssueId,
    nextAction: row.nextAction,
    processPid: row._processPid,
    retryOfRunId: row._retryOfRunId,
    runtimeMode: row.runtimeMode,
    scheduledRetryAt: row._scheduledRetryAt,
    scheduledRetryAttempt: row._scheduledRetryAttempt,
    scheduledRetryReason: row._scheduledRetryReason,
    startedAt: row.startedAt,
    status: row.status,
    contextSnapshot: {
      issueId: ctx.issueId ?? null,
      wakeReason: ctx.wakeReason ?? null,
      failureRetriesBeforeAiConnectionWait: ctx.failureRetriesBeforeAiConnectionWait ?? null,
      failureRetriesBeforeWorkspaceWait: ctx.failureRetriesBeforeWorkspaceWait ?? null,
      executionRetryAccounting: ctx.executionRetryAccounting ?? null,
    },
    resultJson: result
      ? {
          cancellation: result.cancellation,
          executionCancellation: result.executionCancellation,
          finalizationPhase: result.finalizationPhase ?? null,
          finalizationReasonCode: result.finalizationReasonCode ?? null,
        }
      : null,
  };
}
