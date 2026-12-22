import { and, desc, eq, sql } from "drizzle-orm";
import {
  agentWakeupRequests,
  chatConversations,
  chatEndpoints,
  environmentLeases,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
  nativeRunFinalizations,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { executionBlockerRowCandidateSql, restoreHoldCandidateSql } from "./execution-blocker-candidates.js";
import { preparedStatement, preparedStatements } from "./prepared-statements.js";

const sqlStringList = (values: readonly string[]) =>
  sql.join(values.map((value) => sql.raw(`'${value.replaceAll("'", "''")}'`)), sql`, `);

const blockerContextKeys = [
  "issueId", "taskId", "source", "connectionIntentResolution",
  "interactionKind", "interactionStatus", "mutation", "interactionId",
] as const;
const blockerProfileKeys = [
  "adapterDispatch", "nativeExecutionInput", "nativeWorkspaceSync",
  "remoteWorkspace", "legacyWorkspaceRecoveryMigration", "finalizedWorkspaceRecoveryMigration",
] as const;
const blockerContextKeysSql = sqlStringList(blockerContextKeys);
const blockerProfileKeysSql = sqlStringList(blockerProfileKeys);

const blockerContextColumn = sql<Record<string, unknown> | null>`case
  when ${heartbeatRuns.contextSnapshot} is null then null else (
    select coalesce(jsonb_object_agg(field.key, field.value), '{}'::jsonb)
    from jsonb_each(case when jsonb_typeof(${heartbeatRuns.contextSnapshot}) = 'object'
      then ${heartbeatRuns.contextSnapshot} else '{}'::jsonb end) as field(key, value)
    where field.key in (${blockerContextKeysSql})
  ) end`;

const blockerProfileColumn = sql<Record<string, unknown> | null>`case
  when ${heartbeatRuns.runnerProfileJson} is null then null else (
    select coalesce(jsonb_object_agg(field.key, case field.key
      when 'adapterDispatch' then jsonb_build_object('adapterType', field.value->'adapterType')
      when 'nativeExecutionInput' then case when jsonb_typeof(field.value) = 'object' then (
        select coalesce(jsonb_object_agg(input_field.key, input_field.value), '{}'::jsonb)
        from jsonb_each(field.value) as input_field(key, value)
        where input_field.key in ('schema', 'binding', 'provider', 'workspace')
      ) else field.value end
      else field.value end), '{}'::jsonb)
    from jsonb_each(case when jsonb_typeof(${heartbeatRuns.runnerProfileJson}) = 'object'
      then ${heartbeatRuns.runnerProfileJson} else '{}'::jsonb end) as field(key, value)
    where field.key in (${blockerProfileKeysSql})
  ) end`;

export const blockerRunFields = {
  id: heartbeatRuns.id,
  companyId: heartbeatRuns.companyId,
  agentId: heartbeatRuns.agentId,
  status: heartbeatRuns.status,
  startedAt: heartbeatRuns.startedAt,
  finishedAt: heartbeatRuns.finishedAt,
  error: heartbeatRuns.error,
  errorCode: heartbeatRuns.errorCode,
  issueId: heartbeatRuns.issueId,
  nativeIssueId: heartbeatRuns.nativeIssueId,
  nativeSessionId: heartbeatRuns.nativeSessionId,
  runtimeMode: heartbeatRuns.runtimeMode,
  runtimeModeResolvedAt: heartbeatRuns.runtimeModeResolvedAt,
  driverKind: heartbeatRuns.driverKind,
  processPid: heartbeatRuns.processPid,
  processGroupId: heartbeatRuns.processGroupId,
  processStartedAt: heartbeatRuns.processStartedAt,
  sessionIdAfter: heartbeatRuns.sessionIdAfter,
  controllerBootId: heartbeatRuns.controllerBootId,
  controllerLeaseExpiresAt: heartbeatRuns.controllerLeaseExpiresAt,
  executionStage: heartbeatRuns.executionStage,
  resultJson: heartbeatRuns.resultJson,
  contextSnapshot: blockerContextColumn,
  runnerProfileJson: blockerProfileColumn,
};

export const blockerIssueFields = {
  id: issues.id,
  companyId: issues.companyId,
  conversationAgentId: issues.conversationAgentId,
  conversationBoundaryCommentId: issues.conversationBoundaryCommentId,
  status: issues.status,
  assigneeAgentId: issues.assigneeAgentId,
  statusVersion: issues.statusVersion,
  executionRunId: issues.executionRunId,
  checkoutRunId: issues.checkoutRunId,
};

export type BlockerIssue = Pick<typeof issues.$inferSelect, keyof typeof blockerIssueFields>;
export type BlockerAction = typeof issueRecoveryActions.$inferSelect;
export type BlockerRun = Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "agentId" | "status" | "startedAt" | "finishedAt" | "error" | "errorCode" |
  "issueId" | "nativeIssueId" | "nativeSessionId" | "runtimeMode" | "runtimeModeResolvedAt" |
  "driverKind" | "processPid" | "processGroupId" | "processStartedAt" | "sessionIdAfter" |
  "controllerBootId" | "controllerLeaseExpiresAt" | "executionStage" | "resultJson" |
  "contextSnapshot" | "runnerProfileJson">;

export type CandidateRecoveryActionShape = "single_all" | "multi_all" | "single_restore" | "multi_restore";
export type SingleOrMultiShape = "single" | "multi";

const wakeIssueSql = sql<string>`${agentWakeupRequests.payload}->>'issueId'`;
const chatBindingSelectFields = {
  issueId: chatConversations.issueId,
  state: chatConversations.state,
  endpointStatus: chatEndpoints.status,
  connectionStatus: toolConnections.status,
  connectionEnabled: toolConnections.enabled,
};

export const cancelledNativeFinalizationsStatement = preparedStatement((db: Db) =>
  db
    .select()
    .from(nativeRunFinalizations)
    .where(and(
      eq(nativeRunFinalizations.companyId, sql.placeholder("companyId")),
      sql`${nativeRunFinalizations.runId} = any(${sql.placeholder("runIds")}::uuid[])`,
    ))
    .prepare("exec_blocker_cancelled_native_finalizations"),
);

export const candidateRecoveryActionsStatements = preparedStatements((db: Db, shape: CandidateRecoveryActionShape) => {
  const isSingle = shape === "single_all" || shape === "single_restore";
  const restoreOnly = shape === "single_restore" || shape === "multi_restore";
  return db
    .select()
    .from(issueRecoveryActions)
    .where(and(
      eq(issueRecoveryActions.companyId, sql.placeholder("companyId")),
      isSingle
        ? eq(issueRecoveryActions.sourceIssueId, sql.placeholder("issueId"))
        : sql`${issueRecoveryActions.sourceIssueId} = any(${sql.placeholder("issueIds")}::uuid[])`,
      ...(restoreOnly ? [restoreHoldCandidateSql()] : []),
      executionBlockerRowCandidateSql(),
    ))
    .orderBy(issueRecoveryActions.sourceIssueId, desc(issueRecoveryActions.updatedAt), desc(issueRecoveryActions.id))
    .prepare(`exec_blocker_candidate_actions_${shape}`);
});

export const blockerIssuesStatements = preparedStatements((db: Db, shape: SingleOrMultiShape) =>
  db
    .select(blockerIssueFields)
    .from(issues)
    .where(and(
      eq(issues.companyId, sql.placeholder("companyId")),
      shape === "single"
        ? eq(issues.id, sql.placeholder("issueId"))
        : sql`${issues.id} = any(${sql.placeholder("issueIds")}::uuid[])`,
    ))
    .prepare(`exec_blocker_issues_${shape}`),
);

export const blockerWakeupsStatements = preparedStatements((db: Db, shape: SingleOrMultiShape) =>
  db
    .select({
      id: agentWakeupRequests.id,
      issueId: wakeIssueSql,
      reason: agentWakeupRequests.reason,
      runId: agentWakeupRequests.runId,
      requestedAt: agentWakeupRequests.requestedAt,
      commentId: sql<string | null>`${agentWakeupRequests.payload}->>'commentId'`,
      wakeCommentId: sql<string | null>`${agentWakeupRequests.payload}#>>'{_paperclipWakeContext,wakeCommentId}'`,
      wakeCommentIds: sql<unknown>`${agentWakeupRequests.payload}#>'{_paperclipWakeContext,wakeCommentIds}'`,
      taskRetrySourceRunId: sql<string | null>`${agentWakeupRequests.payload}#>>'{taskRetry,sourceRunId}'`,
      executionWaitReason: sql<string | null>`${agentWakeupRequests.payload}#>>'{executionWait,reason}'`,
    })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, sql.placeholder("companyId")),
      sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
      shape === "single"
        ? eq(wakeIssueSql, sql.placeholder("issueId"))
        : sql`${wakeIssueSql} = any(${sql.placeholder("issueIds")}::text[])`,
    ))
    .prepare(`exec_blocker_wakeups_${shape}`),
);

export const blockerRunsStatements = preparedStatements((db: Db, shape: SingleOrMultiShape) =>
  db
    .select(blockerRunFields)
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
      shape === "single"
        ? eq(heartbeatRuns.id, sql.placeholder("runId"))
        : sql`${heartbeatRuns.id} = any(${sql.placeholder("runIds")}::uuid[])`,
    ))
    .prepare(`exec_blocker_runs_${shape}`),
);

export const blockerChatBindingsStatements = preparedStatements((db: Db, shape: SingleOrMultiShape) =>
  shape === "single"
    ? db
        .select(chatBindingSelectFields)
        .from(chatConversations)
        .leftJoin(chatEndpoints, and(eq(chatEndpoints.companyId, sql.placeholder("companyId")), eq(chatEndpoints.id, chatConversations.endpointId)))
        .leftJoin(toolConnections, and(eq(toolConnections.companyId, sql.placeholder("companyId")), eq(toolConnections.id, chatEndpoints.connectionId)))
        .where(and(eq(chatConversations.companyId, sql.placeholder("companyId")), eq(chatConversations.issueId, sql.placeholder("issueId"))))
        .limit(1)
        .prepare("exec_blocker_chat_bindings_single")
    : db
        .selectDistinctOn([chatConversations.issueId], chatBindingSelectFields)
        .from(chatConversations)
        .leftJoin(chatEndpoints, and(eq(chatEndpoints.companyId, sql.placeholder("companyId")), eq(chatEndpoints.id, chatConversations.endpointId)))
        .leftJoin(toolConnections, and(eq(toolConnections.companyId, sql.placeholder("companyId")), eq(toolConnections.id, chatEndpoints.connectionId)))
        .where(and(
          eq(chatConversations.companyId, sql.placeholder("companyId")),
          sql`${chatConversations.issueId} = any(${sql.placeholder("issueIds")}::uuid[])`,
        ))
        .orderBy(chatConversations.issueId)
        .prepare("exec_blocker_chat_bindings_multi"),
);

export const blockerResetCommentsStatement = preparedStatement((db: Db) =>
  db
    .select({
      id: issueComments.id,
      issueId: issueComments.issueId,
      authorUserId: issueComments.authorUserId,
      deletedAt: issueComments.deletedAt,
      body: issueComments.body,
    })
    .from(issueComments)
    .where(and(
      eq(issueComments.companyId, sql.placeholder("companyId")),
      sql`${issueComments.issueId} = any(${sql.placeholder("issueIds")}::uuid[])`,
      sql`${issueComments.id} = any(${sql.placeholder("commentIds")}::uuid[])`,
    ))
    .prepare("exec_blocker_reset_comments"),
);

export const blockerBoundaryCommentsStatement = preparedStatement((db: Db) =>
  db
    .select({
      id: issueComments.id,
      issueId: issueComments.issueId,
      createdAt: issueComments.createdAt,
    })
    .from(issueComments)
    .where(and(
      eq(issueComments.companyId, sql.placeholder("companyId")),
      sql`${issueComments.issueId} = any(${sql.placeholder("issueIds")}::uuid[])`,
      sql`${issueComments.id} = any(${sql.placeholder("commentIds")}::uuid[])`,
    ))
    .prepare("exec_blocker_boundary_comments"),
);

export const blockerNativeRunsStatement = preparedStatement((db: Db) =>
  db
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
      sql`${heartbeatRuns.id} = any(${sql.placeholder("runIds")}::uuid[])`,
      sql`${heartbeatRuns.runtimeMode} = 'native'`,
    ))
    .prepare("exec_blocker_native_runs"),
);

export const blockerExportLeasesStatement = preparedStatement((db: Db) =>
  db
    .select({
      id: environmentLeases.id,
      companyId: environmentLeases.companyId,
      heartbeatRunId: environmentLeases.heartbeatRunId,
      provider: environmentLeases.provider,
      providerLeaseId: environmentLeases.providerLeaseId,
      releasedAt: environmentLeases.releasedAt,
      cleanupStatus: environmentLeases.cleanupStatus,
      status: environmentLeases.status,
      metadata: sql<Record<string, unknown> | null>`case when ${environmentLeases.metadata} is null then null else jsonb_build_object(
        'remoteExecutionTermination', ${environmentLeases.metadata}->'remoteExecutionTermination'
      ) end`,
    })
    .from(environmentLeases)
    .where(and(
      eq(environmentLeases.companyId, sql.placeholder("companyId")),
      sql`${environmentLeases.id} = any(${sql.placeholder("leaseIds")}::uuid[])`,
    ))
    .prepare("exec_blocker_export_leases"),
);

export const blockerSavedCommentsStatement = preparedStatement((db: Db) =>
  db
    .select({ id: issueComments.id, issueId: issueComments.issueId })
    .from(issueComments)
    .where(and(
      eq(issueComments.companyId, sql.placeholder("companyId")),
      sql`${issueComments.issueId} = any(${sql.placeholder("issueIds")}::uuid[])`,
      sql`${issueComments.id} = any(${sql.placeholder("commentIds")}::uuid[])`,
      sql`${issueComments.authorType} = 'user'`,
      sql`${issueComments.deletedAt} is null`,
      sql`not exists (select 1 from (
        select consumed.context_snapshot->>'issueId' as issue_id,
          consumed.context_snapshot->>'wakeCommentId' as comment_id,
          consumed.context_snapshot->'wakeCommentIds' as comment_ids
        from ${heartbeatRuns} consumed where consumed.company_id = ${sql.placeholder("companyId")}
          and consumed.context_snapshot->>'issueId' = any(${sql.placeholder("issueIdTexts")}::text[])
          and not (consumed.status = 'cancelled' and consumed.started_at is null)
        offset 0
      ) consumed where consumed.issue_id = ${issueComments.issueId}::text
        and (consumed.comment_id = ${issueComments.id}::text
          or consumed.comment_ids @> jsonb_build_array(${issueComments.id}::text)))`,
    ))
    .prepare("exec_blocker_saved_comments"),
);
