import { sql } from "drizzle-orm";
import { heartbeatRuns } from "@paperclipai/db";
import { runStopPresentationJson } from "./run-cancellation.js";

/**
 * Scalar columns on `heartbeat_runs` that are both required by
 * `executionProjectionsForRuns` and already selected on public live-run rows.
 */
const sharedLiveRunExecutionScalarColumns = {
  id: heartbeatRuns.id,
  agentId: heartbeatRuns.agentId,
  finishedAt: heartbeatRuns.finishedAt,
  lastOutputAt: heartbeatRuns.lastOutputAt,
  lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt,
  nextAction: heartbeatRuns.nextAction,
  runtimeMode: heartbeatRuns.runtimeMode,
  startedAt: heartbeatRuns.startedAt,
  status: heartbeatRuns.status,
} as const;

/**
 * Additional scalar columns on `heartbeat_runs` required by
 * `executionProjectionsForRuns` (including `companyId` for tenant scoping)
 * that are not exposed uniformly across all live-run response shapes.
 *
 * Adding a column here automatically updates `executionRunColumns`,
 * `executionProjectionExtraScalarColumns`, `buildPreloadedExecutionProjectionRun`,
 * and `stripLiveRunProjectionInternals`.
 */
const extraExecutionScalarColumns = {
  companyId: heartbeatRuns.companyId,
  driverKind: heartbeatRuns.driverKind,
  errorCode: heartbeatRuns.errorCode,
  executionControlDeadlineAt: heartbeatRuns.executionControlDeadlineAt,
  nativeIssueId: heartbeatRuns.nativeIssueId,
  processPid: heartbeatRuns.processPid,
  retryOfRunId: heartbeatRuns.retryOfRunId,
  scheduledRetryAt: heartbeatRuns.scheduledRetryAt,
  scheduledRetryAttempt: heartbeatRuns.scheduledRetryAttempt,
  scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
} as const;

type SharedScalarKey = keyof typeof sharedLiveRunExecutionScalarColumns;
type ExtraScalarKey = keyof typeof extraExecutionScalarColumns;
type PrefixedExtraScalarColumns = {
  [K in ExtraScalarKey as `_${K}`]: (typeof extraExecutionScalarColumns)[K];
};

export const executionRunColumns = {
  ...sharedLiveRunExecutionScalarColumns,
  ...extraExecutionScalarColumns,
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

const extraScalarKeys = Object.keys(extraExecutionScalarColumns) as ExtraScalarKey[];

/** Prefixed extra scalar columns derived directly from `extraExecutionScalarColumns`. */
export const executionProjectionExtraScalarColumns = Object.fromEntries(
  extraScalarKeys.map((key) => [`_${key}`, extraExecutionScalarColumns[key]]),
) as PrefixedExtraScalarColumns;

const internalProjectionKeys = new Set<string>([
  ...extraScalarKeys.map((key) => `_${key}`),
  "_ctx",
  "_usage",
  "_result",
]);

type PrefixedExtraScalarValues = {
  [K in ExtraScalarKey as `_${K}`]: (typeof heartbeatRuns.$inferSelect)[K];
};

export type PreloadedLiveRunProjectionRow = Pick<typeof heartbeatRuns.$inferSelect, SharedScalarKey>
  & PrefixedExtraScalarValues
  & {
    _ctx: Record<string, unknown> | null;
    _result: Record<string, unknown> | null;
  };

/** Removes internal `_`-prefixed single-pass projection columns before emitting a public run row. */
export function stripLiveRunProjectionInternals<T extends Record<string, unknown>>(
  row: T,
): Omit<T, keyof PrefixedExtraScalarColumns | "_ctx" | "_usage" | "_result"> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (!internalProjectionKeys.has(key)) out[key] = value;
  }
  return out as Omit<T, keyof PrefixedExtraScalarColumns | "_ctx" | "_usage" | "_result">;
}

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
      'interactionId', c."interactionId",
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
      "interactionId" text,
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
 * The input a live run started from. An answered question also carries the
 * original request's comment id, so `triggeringChatInputId` names the actual
 * trigger, by the same rule as the finished-run projection in
 * `activity-run-projection.ts`.
 */
export function liveRunInputContext(ctx: Record<string, unknown>) {
  const text = (key: string) => typeof ctx[key] === "string" ? ctx[key] as string : null;
  const contextCommentId = text("commentId");
  const contextWakeCommentId = text("wakeCommentId");
  return {
    contextCommentId,
    contextWakeCommentId,
    triggeringChatInputId: ctx.wakeReason === "issue_commented"
      ? text("interactionId") ?? contextWakeCommentId ?? contextCommentId
      : null,
  };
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

export function buildPreloadedExecutionProjectionRun(
  row: PreloadedLiveRunProjectionRow,
): ExecutionProjectionRunInput {
  const ctx = row._ctx ?? {};
  const result = row._result;
  const scalars: Record<string, unknown> = {
    id: row.id,
    agentId: row.agentId,
    finishedAt: row.finishedAt,
    lastOutputAt: row.lastOutputAt,
    lastUsefulActionAt: row.lastUsefulActionAt,
    nextAction: row.nextAction,
    runtimeMode: row.runtimeMode,
    startedAt: row.startedAt,
    status: row.status,
  };
  for (const key of extraScalarKeys) {
    scalars[key] = row[`_${key}` as keyof PrefixedExtraScalarValues];
  }
  return {
    ...(scalars as Pick<typeof heartbeatRuns.$inferSelect, SharedScalarKey | ExtraScalarKey>),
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
