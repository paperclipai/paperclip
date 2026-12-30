import { randomUUID } from "node:crypto";
import { types as utilTypes } from "node:util";
import { normalizeLegacyRunnerProvider } from "@paperclipai/adapter-utils";
import {
  activityLog,
  agents,
  agentTaskSessions,
  agentWakeupRequests,
  budgetIncidents,
  budgetPolicies,
  chatConversations,
  companies,
  companyMemberships,
  dotAgentBindings,
  dotRunnerAssignments,
  environmentLeases,
  externalAgentHolds,
  heartbeatRuns,
  instanceUserRoles,
  issueComments,
  issueRecoveryActions,
  issueRelations,
  issueRequirementLinks,
  issues,
  issueThreadInteractions,
  issueTreeHolds,
  museRunnerAssignments,
  projects,
  type Db,
} from "@paperclipai/db";
import {
  DATABASE_WORK_CHANNEL,
  withSingleStatementDatabaseWork,
} from "@paperclipai/db/work-signals";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { issueCommentMetadataSchema } from "@paperclipai/shared";
import {
  and,
  eq,
  getTableColumns,
  is,
  isNotNull,
  SQL,
  sql,
} from "drizzle-orm";
import { type AnyPgTable, PgTransaction } from "drizzle-orm/pg-core";
import { textAsUuid } from "../../database-id-filter.js";
import { forbidden } from "../../errors.js";
import {
  agentReportingChainJsonbSubquery,
  type AgentReportingChainRow,
} from "../../lib/agent-reporting-chain.js";
import { DEFERRED_WAKE_CONTEXT_KEY } from "../../lib/queued-comment-context.js";
import { redactCurrentUserText, redactCurrentUserValue } from "../../log-redaction.js";
import { isAgentAwaitingSetup } from "../../modules/agent-lifecycle/index.js";
import {
  allowsIssueInteractionWake,
} from "../../modules/run-dispatch/index.js";
import { sanitizeRecord } from "../../redaction.js";
import type { ActivityPublication } from "../../types/activity-publication.js";
import { nativeSessionCleanupBlock } from "../../vendor/paperclip-runner/index.js";
import { evaluateAgentInvokability } from "../agent-invokability.js";
import { withInteractionDeliveryOrigin } from "../agent-interaction-delivery.js";
import { notifyChatConfirmationWork } from "../chat-confirmation-notifications.js";
import { notifyChatInboundWakeNotices } from "../chat-inbound-wake-notice-notifications.js";
import { notifyChatNativeProgress } from "../chat-native-progress-notifications.js";
import { notifyChatResponseAvailability } from "../chat-response-availability.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { unadmittedChatWakeupCondition } from "../durable-chat-wakeup.js";
import {
  buildExecutionWorkspaceAdapterConfig,
  parseIssueExecutionWorkspaceSettings,
  resolveEffectiveWorkspaceStrategyType,
  resolveExecutionWorkspaceMode,
} from "../execution-workspace-policy.js";
import { notifyExternalConversationSettlement } from "../external-conversation-settlement-notifications.js";
import { redactIssueComment } from "../issue-comment-enrichment.js";
import { notifyIssueGraphRecovery, notifyIssueRecovery } from "../issue-recovery-notifications.js";
import { ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS } from "../issue-tree-control.js";
import { legacyControllerClaim } from "../legacy-controller-lease.js";
import { publishLiveEvent } from "../live-events.js";
import { notifyStrandedAgentStatus } from "../live-run-recovery-notifications.js";
import { notifyNativeResponsePresentation } from "../native-response-presentation-notifications.js";
import { notifyNativeReviewResponse } from "../native-review-response-notifications.js";
import { RECOVERY_ORIGIN_KINDS } from "../recovery/origins.js";
import { notifyAttentionRetentionWork } from "../retention-work-notifications.js";
import { notifyRoutineExecutionStatus } from "../routine-execution-status-notifications.js";
import { notifyQueuedRunDispatch, notifyRunDispatch } from "../run-dispatch-notifications.js";
import { normalizeAgentNameKey } from "./retries.js";
import { enrichWakeContextSnapshot } from "./run-preparation.js";
import {
  getAdapterSessionCodec,
  normalizeSessionParams,
  truncateDisplayId,
} from "./run-state.js";
import { maxConcurrentRunsSql, parseHeartbeatPolicy } from "./timer-policy.js";

const issueCommentColumnEntries = Object.entries(getTableColumns(issueComments));
const heartbeatRunColumnEntries = Object.entries(getTableColumns(heartbeatRuns));

function isLockNotAvailableError(error: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { code?: unknown; cause?: unknown };
    if (candidate.code === "55P03") return true;
    current = candidate.cause;
  }
  return false;
}

export function canUseSingleStatementWarmChatIntake(db: Db): boolean {
  const txFn = (db as { transaction?: unknown }).transaction;
  const hasMockTx = typeof txFn === "function" && "mock" in txFn;
  return (
    !is(db, PgTransaction) &&
    !hasMockTx &&
    !utilTypes.isProxy(db) &&
    typeof (db as { execute?: unknown })?.execute === "function"
  );
}

function decodePrefixedTableRow<T>(
  entries: ReadonlyArray<
    readonly [string, { name: string; mapFromDriverValue: (v: unknown) => unknown }]
  >,
  raw: Record<string, unknown>,
  prefix: string,
): T {
  const decoded: Record<string, unknown> = {};
  for (const [propKey, col] of entries) {
    const value = raw[`${prefix}${col.name}`];
    decoded[propKey] =
      value === null || value === undefined
        ? null
        : value instanceof Date
          ? value
          : col.mapFromDriverValue(value);
  }
  return decoded as T;
}

function buildGuardedInsertFromCteSql(
  table: AnyPgTable,
  values: Record<string, unknown>,
  guardCteName: string,
): SQL {
  const columns = getTableColumns(table);
  const colSqls: SQL[] = [];
  const valSqls: SQL[] = [];
  for (const [propKey, col] of Object.entries(columns)) {
    const rawVal = values[propKey];
    if (rawVal === undefined) continue;
    colSqls.push(sql.raw(`"${col.name}"`));
    if (is(rawVal, SQL)) {
      valSqls.push(rawVal);
    } else {
      const sqlType = col.getSQLType();
      if (rawVal === null) {
        valSqls.push(sql`null::${sql.raw(sqlType)}`);
      } else {
        const mapped = col.mapToDriverValue(rawVal);
        if (sqlType === "jsonb") {
          const jsonText = typeof mapped === "string" ? mapped : JSON.stringify(mapped);
          valSqls.push(sql`${jsonText}::jsonb`);
        } else {
          valSqls.push(sql`${mapped}::${sql.raw(sqlType)}`);
        }
      }
    }
  }
  return sql`INSERT INTO ${table} (${sql.join(colSqls, sql`, `)}) SELECT ${sql.join(valSqls, sql`, `)} FROM ${sql.raw(guardCteName)}`;
}

export function readWarmBoardChatPreflight(
  db: Db,
  input: {
    issueId: string;
    userId: string;
    checkInstanceAdmin: boolean;
  },
) {
  if (!canUseSingleStatementWarmChatIntake(db)) {
    return Promise.resolve(null);
  }
  const { issueId, userId, checkInstanceAdmin } = input;
  return db
    .select({
      agent: agents,
      companyStatus: companies.status,
      companyPausedAt: companies.pausedAt,
      projectFound: sql<boolean>`(${projects.id} is not null)`,
      projectPausedAt: projects.pausedAt,
      hasActiveMembership: sql<boolean>`exists (
        select 1 from ${companyMemberships} cm
        where cm.company_id = ${issues.companyId}
          and cm.principal_type = 'user'
          and cm.principal_id = ${userId}
          and cm.status = 'active'
      )`,
      isInstanceAdmin: checkInstanceAdmin
        ? sql<boolean>`exists (
            select 1 from ${instanceUserRoles} iur
            where iur.user_id = ${userId}
              and iur.role = 'instance_admin'
          )`
        : sql<boolean>`false`,
      hasActivePauseHoldInCompany: sql<boolean>`exists (
        select 1 from ${issueTreeHolds} hold
        where hold.company_id = ${issues.companyId}
          and hold.status = 'active'
          and hold.mode = 'pause'
      )`,
      hasAnyApplicableBudgetPolicy: sql<boolean>`(
        exists (
          select 1 from ${budgetPolicies} bp
          where bp.company_id = ${issues.companyId}
            and (
              (bp.scope_type = 'company' and bp.scope_id = ${issues.companyId})
              or (bp.scope_type = 'agent' and bp.scope_id = ${issues.conversationAgentId})
              or (${issues.projectId} is not null and bp.scope_type = 'project' and bp.scope_id = ${issues.projectId})
              or bp.scope_type = 'team'
            )
        )
        or exists (
          select 1 from ${budgetIncidents} bi
          where bi.company_id = ${issues.companyId}
            and bi.scope_type = 'team'
            and bi.threshold_type = 'hard'
            and bi.status = 'open'
        )
      )`,
      hasAnyDependencyCandidate: sql<boolean>`(
        exists (
          select 1 from ${issueRelations} ir
          where ir.company_id = ${issues.companyId}
            and ir.type = 'blocks'
            and (ir.related_issue_id = ${issues.id} or ir.issue_id = ${issues.id})
        )
        or exists (
          select 1 from ${issueRequirementLinks} irl
          where irl.company_id = ${issues.companyId}
            and irl.role = 'blocked_by'
            and irl.issue_id = ${issues.id}
        )
      )`,
      hasPendingPluginCleanup: sql<boolean>`exists (
        select 1 from ${environmentLeases} el
        where el.company_id = ${issues.companyId}
          and el.issue_id = ${issues.id}
          and el.status = 'pending_cleanup'
      )`,
      reportingChain: sql<AgentReportingChainRow[] | string>`case
        when ${agents.reportsTo} is not null
        then ${agentReportingChainJsonbSubquery(sql`${issues.companyId}`, sql`${agents.reportsTo}`)}
        else '[]'::jsonb
      end`,
      taskSession: sql<{
        id: string;
        updatedAtMicros: string;
        sessionDisplayId: string | null;
        sessionParamsJson: Record<string, unknown> | null;
      } | null>`(
        select jsonb_build_object(
          'id', ats.id,
          'updatedAtMicros', (extract(epoch from ats.updated_at) * 1000000)::bigint::text,
          'sessionDisplayId', ats.session_display_id,
          'sessionParamsJson', ats.session_params_json
        )
        from ${agentTaskSessions} ats
        where ats.company_id = ${issues.companyId}
          and ats.agent_id = ${issues.conversationAgentId}
          and ats.adapter_type = ${agents.adapterType}
          and ats.task_key = ${issueId}
        limit 1
      )`,
    })
    .from(issues)
    .innerJoin(companies, eq(companies.id, issues.companyId))
    .innerJoin(
      agents,
      and(
        eq(agents.id, issues.conversationAgentId),
        eq(agents.companyId, issues.companyId),
      ),
    )
    .leftJoin(
      projects,
      and(
        eq(projects.id, issues.projectId),
        eq(projects.companyId, issues.companyId),
      ),
    )
    .where(
      and(
        eq(issues.id, issueId),
        eq(issues.conversationUserId, userId),
        isNotNull(issues.conversationAgentId),
      ),
    )
    .limit(1)
    .then((rows) => (rows[0] as (typeof rows)[number] | undefined) ?? null);
}

export type WarmBoardChatPreflightResult = NonNullable<
  Awaited<ReturnType<typeof readWarmBoardChatPreflight>>
>;

export interface WarmChatIntakeDependencies {
  refreshRunAdmission?: () => Promise<void> | null;
  isRunAdmissionClosed: () => boolean;
  activeRunExecutions: ReadonlySet<string>;
  requiresManualPickup: (
    agent: Pick<typeof agents.$inferSelect, "adapterType" | "adapterConfig">,
  ) => boolean;
  canStartNewExternalBotWork: (
    agent: typeof agents.$inferSelect,
    runId?: string,
  ) => Promise<boolean>;
  attachQueuedSetupRequest: (agent: typeof agents.$inferSelect) => Promise<void>;
  releaseRunClaimedJustBeforeSuppression: (runId: string) => Promise<unknown>;
  publishRunLifecyclePluginEvent: (run: typeof heartbeatRuns.$inferSelect) => void;
  startClaimedRun: (
    claimedRun: typeof heartbeatRuns.$inferSelect,
    claimedAgent: typeof agents.$inferSelect,
  ) => void;
}

export async function tryDirectClaimWarmBoardChatComment(
  db: Db,
  deps: WarmChatIntakeDependencies,
  input: {
    preflight: WarmBoardChatPreflightResult;
    issue: {
      id: string;
      companyId: string;
      identifier: string | null;
      parentId: string | null;
      status: string;
      assigneeAgentId: string | null;
      conversationAgentId: string | null;
      conversationUserId: string | null;
      executionRunId: string | null;
      workspacePendingSelection: unknown;
      originKind: string | null;
      projectId: string | null;
      projectWorkspaceId: string | null;
      executionWorkspaceSettings: unknown;
    };
    userId: string;
    actorType: "user" | "agent" | "system" | "plugin";
    actorId: string;
    body: string;
    clientRequestId: string;
    metadata?: unknown;
    kvLabels?: Record<string, string>;
    censorUsernameInLogs: boolean;
    experimentalSettings: { enableIsolatedWorkspaces?: boolean } | null | undefined;
    schedulingSuppression: { suppressed: boolean };
  },
): Promise<{
  comment: ReturnType<typeof redactIssueComment<typeof issueComments.$inferSelect>>;
  publications: ActivityPublication[];
  dispatchAfterCommit: () => Promise<void>;
} | null> {
  if (!canUseSingleStatementWarmChatIntake(db)) return null;

  const { preflight, issue, userId } = input;
  const agent = preflight.agent;
  await deps.refreshRunAdmission?.();
  const hasDisallowedOriginKind =
    typeof issue.originKind === "string" &&
    (issue.originKind.startsWith("routine") ||
      issue.originKind === RECOVERY_ORIGIN_KINDS.strandedIssueRecovery ||
      issue.originKind === RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation);

  if (
    input.schedulingSuppression.suppressed ||
    deps.isRunAdmissionClosed() ||
    issue.parentId !== null ||
    hasDisallowedOriginKind ||
    preflight.hasActivePauseHoldInCompany ||
    preflight.companyStatus !== "active" ||
    Boolean(preflight.companyPausedAt) ||
    (issue.projectId !== null && (!preflight.projectFound || Boolean(preflight.projectPausedAt))) ||
    preflight.hasAnyApplicableBudgetPolicy ||
    preflight.hasAnyDependencyCandidate ||
    preflight.hasPendingPluginCleanup ||
    agent.companyId !== issue.companyId ||
    agent.lifecycleState !== "ready" ||
    ["paused", "terminated", "pending_approval"].includes(agent.status) ||
    nativeSessionCleanupBlock({ companyId: issue.companyId, issueId: issue.id }) !== null
  ) {
    return null;
  }

  const policy = parseHeartbeatPolicy(agent);
  if (
    deps.requiresManualPickup(agent) ||
    !policy.wakeOnDemand ||
    policy.maxDailyRuns != null ||
    policy.maxDailyCostCents != null ||
    isAgentAwaitingSetup(agent)
  ) {
    return null;
  }

  if (agent.adapterType === "paperclip_runner") {
    const oldConfig =
      agent.adapterConfig && typeof agent.adapterConfig === "object"
        ? (agent.adapterConfig as Record<string, unknown>)
        : {};
    if (normalizeLegacyRunnerProvider(oldConfig) !== oldConfig) {
      return null;
    }
  }

  if (input.experimentalSettings?.enableIsolatedWorkspaces === true) {
    const issueSettings = parseIssueExecutionWorkspaceSettings(
      issue.executionWorkspaceSettings,
    );
    const agentConfig =
      agent.adapterConfig && typeof agent.adapterConfig === "object"
        ? (agent.adapterConfig as Record<string, unknown>)
        : {};
    const resolvedMode = resolveExecutionWorkspaceMode({
      projectPolicy: null,
      issueSettings,
      legacyUseProjectWorkspace: null,
    });
    const workspaceManagedConfig = buildExecutionWorkspaceAdapterConfig({
      agentConfig,
      projectPolicy: null,
      issueSettings,
      mode: resolvedMode,
      legacyUseProjectWorkspace: null,
    });
    const resolvedStrategy = resolveEffectiveWorkspaceStrategyType(
      resolvedMode,
      workspaceManagedConfig,
    );
    if (
      (resolvedMode === "isolated_workspace" || resolvedMode === "operator_branch") &&
      resolvedStrategy === "git_worktree" &&
      !issue.projectId &&
      !issue.projectWorkspaceId
    ) {
      return null;
    }
  }

  const parsedChain: AgentReportingChainRow[] = Array.isArray(preflight.reportingChain)
    ? preflight.reportingChain
    : typeof preflight.reportingChain === "string"
      ? (JSON.parse(preflight.reportingChain) as AgentReportingChainRow[])
      : [];
  const invokability = evaluateAgentInvokability(agent, [agent, ...parsedChain]);
  if (!invokability.invokable) return null;
  if (!(await deps.canStartNewExternalBotWork(agent))) return null;

  if ((input.metadata as Record<string, unknown> | null | undefined)?.chatMessage) {
    throw forbidden("Chat message provenance is server-owned");
  }

  const codec = getAdapterSessionCodec(agent.adapterType);
  const parsedSessionParams = normalizeSessionParams(
    codec.deserialize(preflight.taskSession?.sessionParamsJson ?? null),
  );
  const preloadedSessionIdBefore = truncateDisplayId(
    preflight.taskSession?.sessionDisplayId ??
      (codec.getDisplayId ? codec.getDisplayId(parsedSessionParams) : null) ??
      (typeof parsedSessionParams?.sessionId === "string" &&
      parsedSessionParams.sessionId.trim().length > 0
        ? parsedSessionParams.sessionId.trim()
        : null),
  );

  const commentId = randomUUID();
  const wakeId = randomUUID();
  const newRunId = randomUUID();
  const nowSql = sql`statement_timestamp()`;

  const redactedBody = redactCurrentUserText(input.body, {
    enabled: input.censorUsernameInLogs,
  });
  const parsedMetadata = issueCommentMetadataSchema.nullable().parse(input.metadata ?? null);
  const commentValues: Record<string, unknown> = {
    id: commentId,
    replyToCommentId: null,
    companyId: issue.companyId,
    issueId: issue.id,
    authorAgentId: null,
    authorUserId: userId,
    onBehalfOfUserId: null,
    authorType: "user",
    createdByRunId: null,
    body: redactedBody,
    clientRequestId: input.clientRequestId,
    presentation: null,
    metadata: parsedMetadata,
    ...(input.kvLabels !== undefined ? { kvLabels: input.kvLabels } : {}),
    sourceTrust: null,
    createdAt: nowSql,
    updatedAt: nowSql,
  };

  const rawActivityDetails: Record<string, unknown> = {
    commentId,
    identifier: issue.identifier,
  };
  const redactedActivityDetails = redactCurrentUserValue(
    sanitizeRecord(rawActivityDetails),
    { enabled: input.censorUsernameInLogs },
  );
  const responsibleUserId = input.actorType === "user" ? input.actorId : userId;
  const activityValues: Record<string, unknown> = {
    companyId: issue.companyId,
    actorType: input.actorType,
    actorId: input.actorId,
    action: "issue.comment_added",
    entityType: "issue",
    entityId: issue.id,
    agentId: null,
    runId: null,
    responsibleUserId,
    details: redactedActivityDetails,
  };
  const pluginEvent: PluginEvent = {
    eventId: randomUUID(),
    eventType: "issue.comment.created",
    occurredAt: new Date().toISOString(),
    actorId: input.actorId,
    actorType: input.actorType,
    entityId: issue.id,
    entityType: "issue",
    companyId: issue.companyId,
    payload: {
      ...redactedActivityDetails,
      agentId: null,
      runId: null,
      responsibleUserId,
    },
  };
  const activityPublication: ActivityPublication = {
    companyId: issue.companyId,
    payload: {
      issueId: issue.id,
      actorType: input.actorType,
      actorId: input.actorId,
      action: "issue.comment_added",
      entityType: "issue",
      entityId: issue.id,
      agentId: null,
      runId: null,
      responsibleUserId,
      details: redactedActivityDetails,
    },
    pluginEvent,
  };

  const basePayload = {
    issueId: issue.id,
    commentId,
  };
  const baseContext: Record<string, unknown> = {
    issueId: issue.id,
    ...(issue.projectId ? { projectId: issue.projectId } : {}),
    taskKey: issue.id,
    commentId,
    wakeCommentId: commentId,
    wakeCommentIds: [commentId],
    source: "issue.comment",
  };
  const { contextSnapshot: enrichedContextSnapshot } = enrichWakeContextSnapshot({
    contextSnapshot: baseContext,
    reason: "issue_commented",
    source: "on_demand",
    triggerDetail: "manual",
    payload: basePayload,
  });
  const agentRuntimeConfig =
    agent.runtimeConfig && typeof agent.runtimeConfig === "object"
      ? (agent.runtimeConfig as Record<string, unknown>)
      : {};
  const agentDebug =
    agentRuntimeConfig.debug && typeof agentRuntimeConfig.debug === "object"
      ? (agentRuntimeConfig.debug as Record<string, unknown>)
      : {};
  const runDebug =
    enrichedContextSnapshot.debug && typeof enrichedContextSnapshot.debug === "object"
      ? (enrichedContextSnapshot.debug as Record<string, unknown>)
      : {};
  if (agentDebug.providerTrace === "raw" && runDebug.providerTrace !== "raw") {
    enrichedContextSnapshot.debug = { ...runDebug, providerTrace: "raw" };
    enrichedContextSnapshot.providerTraceRequestedBy = `agent:${agent.id}:debug-setting`;
    enrichedContextSnapshot.providerTraceRequestSource = "agent_debug_setting";
  }
  const enrichedPayload = withInteractionDeliveryOrigin(
    { ...basePayload, [DEFERRED_WAKE_CONTEXT_KEY]: { ...enrichedContextSnapshot } },
    "user",
    userId,
    undefined,
    undefined,
  );
  const runnerProfileJson: Record<string, unknown> = {
    ...(allowsIssueInteractionWake(
      enrichedContextSnapshot,
      ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS,
    )
      ? { aiConnectionNonAssigneeCommentWake: false }
      : {}),
    adapterDispatch: { adapterType: agent.adapterType },
  };
  const wakeValues: Record<string, unknown> = {
    id: wakeId,
    companyId: agent.companyId,
    agentId: agent.id,
    source: "on_demand",
    triggerDetail: "manual",
    reason: "issue_commented",
    payload: enrichedPayload,
    status: "claimed",
    requestedByActorType: "user",
    requestedByActorId: userId,
    idempotencyKey: `conversation-comment:${commentId}`,
    runId: newRunId,
    requestedAt: nowSql,
    claimedAt: nowSql,
    createdAt: nowSql,
    updatedAt: nowSql,
  };
  const runValues: Record<string, unknown> = {
    id: newRunId,
    companyId: agent.companyId,
    agentId: agent.id,
    scopeKind: "issue",
    issueId: issue.id,
    invocationSource: "on_demand",
    triggerDetail: "manual",
    status: "running",
    responsibleUserId: userId,
    wakeupRequestId: wakeId,
    contextSnapshot: enrichedContextSnapshot,
    sessionIdBefore: preloadedSessionIdBefore,
    continuationAttempt: 0,
    runnerProfileJson,
    ...legacyControllerClaim("legacy"),
    createdAt: nowSql,
    startedAt: nowSql,
    updatedAt: nowSql,
  };

  const agentNameKey = normalizeAgentNameKey(agent.name);
  const expectedSessionId = preflight.taskSession?.id ?? null;
  const expectedSessionMicros = preflight.taskSession?.updatedAtMicros ?? null;
  const expectedWorkspaceSettingsJson =
    issue.executionWorkspaceSettings != null
      ? JSON.stringify(issue.executionWorkspaceSettings)
      : null;
  const selectCommentCols = sql.join(
    issueCommentColumnEntries.map(([, col]) =>
      sql.raw(`ic."${col.name}" AS "ic__${col.name}"`),
    ),
    sql`, `,
  );
  const selectRunCols = sql.join(
    heartbeatRunColumnEntries.map(([, col]) =>
      sql.raw(`ir."${col.name}" AS "ir__${col.name}"`),
    ),
    sql`, `,
  );

  let cteRow: Record<string, unknown> | undefined;
  try {
    cteRow = await withSingleStatementDatabaseWork(
      db,
      async (workConn, { statementFenceToken, getCommitNotifications }) => {
        await notifyIssueRecovery(workConn, {
          companyId: issue.companyId,
          issueId: issue.id,
        });
        await notifyDeliveryWork(
          workConn,
          DELIVERY_QUEUES.dotEvents,
          `company:${issue.companyId}`,
        );
        await notifyDeliveryWork(
          workConn,
          DELIVERY_QUEUES.mcpEvents,
          `task:${issue.id}`,
        );
        await notifyQueuedRunDispatch(workConn, {
          companyId: agent.companyId,
          agentId: agent.id,
        });
        // Closed-form equivalent of notifyChatRunMilestones(workConn, { companyId, runId, issueId })
        // for a root direct-conversation issue (parentId === null, originKind === null, and zero
        // inbound/outbound `blocks` relations, enforced both in preflight and in the CTE below),
        // avoiding an extra recursive `readIssueAttentionRetentionGraph` DB round-trip before the CTE.
        const issueReviewScope = { companyId: agent.companyId, issueId: issue.id };
        const chatMilestoneScope = {
          companyId: agent.companyId,
          runId: newRunId,
          issueId: issue.id,
        };
        await notifyRunDispatch(workConn, issueReviewScope);
        await notifyRoutineExecutionStatus(workConn, issue.id, agent.companyId);
        await notifyDeliveryWork(workConn, DELIVERY_QUEUES.issueMonitors);
        await notifyExternalConversationSettlement(workConn, issueReviewScope);
        await notifyNativeReviewResponse(workConn, issueReviewScope);
        await notifyAttentionRetentionWork(workConn, {
          companyId: agent.companyId,
          issueIds: [issue.id],
        });
        await notifyIssueGraphRecovery(workConn, issueReviewScope);
        await notifyDeliveryWork(
          workConn,
          DELIVERY_QUEUES.nativeStatusReassessment,
          JSON.stringify({ companyId: agent.companyId, issueId: issue.id }),
        );
        await notifyNativeResponsePresentation(workConn, issueReviewScope);
        await notifyDeliveryWork(
          workConn,
          DELIVERY_QUEUES.chatGitHubReviewChecks,
          JSON.stringify(issueReviewScope),
        );
        await notifyDeliveryWork(
          workConn,
          DELIVERY_QUEUES.chatRunMilestones,
          JSON.stringify(issueReviewScope),
        );
        await notifyChatNativeProgress(workConn, chatMilestoneScope);
        await notifyChatInboundWakeNotices(workConn, chatMilestoneScope, {
          notifySettlement: false,
        });
        await notifyChatConfirmationWork(workConn, chatMilestoneScope);
        await notifyChatResponseAvailability(workConn, chatMilestoneScope, {
          notifySettlement: false,
        });
        await notifyExternalConversationSettlement(workConn, {
          companyId: agent.companyId,
          issueId: issue.id,
          runId: newRunId,
        });
        await notifyStrandedAgentStatus(workConn, {
          companyId: agent.companyId,
          agentId: agent.id,
        });

        const commitNotifications = getCommitNotifications();
        const activeRunIds = [...deps.activeRunExecutions];
        const cteRawRows = await db.execute<Record<string, unknown>>(sql`
          WITH statement_fence AS MATERIALIZED (
            SELECT pg_advisory_xact_lock(hashtextextended(${statementFenceToken}, 0)) AS fenced
          ),
          snap_agent AS MATERIALIZED (
            SELECT a.id, a.xmin AS snap_xmin
            FROM ${agents} AS a
            WHERE EXISTS (SELECT 1 FROM statement_fence)
              AND a.id = ${agent.id}::uuid
              AND a.company_id = ${issue.companyId}::uuid
          ),
          locked_issue AS MATERIALIZED (
            SELECT i.id, i.company_id
            FROM ${issues} AS i
            WHERE EXISTS (SELECT 1 FROM snap_agent)
              AND i.id = ${issue.id}::uuid
              AND i.company_id = ${issue.companyId}::uuid
              AND i.assignee_agent_id = ${agent.id}::uuid
              AND i.conversation_agent_id = ${agent.id}::uuid
              AND i.conversation_user_id = ${userId}
              AND i.execution_run_id IS NULL
              AND i.workspace_pending_selection IS NULL
              AND i.parent_id IS NULL
              AND (
                i.origin_kind IS NULL
                OR (
                  NOT starts_with(i.origin_kind, 'routine')
                  AND i.origin_kind NOT IN (
                    ${RECOVERY_ORIGIN_KINDS.strandedIssueRecovery},
                    ${RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation}
                  )
                )
              )
              AND i.status IN ('todo', 'in_progress', 'in_review')
              AND i.project_id IS NOT DISTINCT FROM ${issue.projectId}::uuid
              AND i.project_workspace_id IS NOT DISTINCT FROM ${issue.projectWorkspaceId}::uuid
              AND i.execution_workspace_settings IS NOT DISTINCT FROM ${expectedWorkspaceSettingsJson}::jsonb
              AND NOT EXISTS (
                SELECT 1 FROM ${issueRelations} AS ir_rel
                WHERE ir_rel.company_id = i.company_id
                  AND ir_rel.type = 'blocks'
                  AND (ir_rel.related_issue_id = i.id OR ir_rel.issue_id = i.id)
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${issueRequirementLinks} AS irl_rel
                WHERE irl_rel.company_id = i.company_id
                  AND irl_rel.role = 'blocked_by'
                  AND irl_rel.issue_id = i.id
              )
              AND NOT (${unadmittedChatWakeupCondition(sql`i.id`, sql`i.company_id`)})
              AND NOT EXISTS (
                SELECT 1 FROM ${chatConversations} AS cc
                WHERE cc.company_id = i.company_id
                  AND cc.issue_id = i.id
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${issueThreadInteractions} AS pending_ti
                WHERE pending_ti.company_id = i.company_id
                  AND pending_ti.issue_id = i.id
                  AND pending_ti.status = 'pending'
              )
              AND (
                EXISTS (
                  SELECT 1 FROM ${issueComments} AS prior_c
                  WHERE prior_c.company_id = i.company_id
                    AND prior_c.issue_id = i.id
                    AND prior_c.author_type = 'user'
                    AND prior_c.author_user_id = ${userId}
                    AND NOT EXISTS (
                      SELECT 1 FROM ${issueThreadInteractions} AS skipped
                      WHERE skipped.company_id = i.company_id
                        AND skipped.issue_id = i.id
                        AND skipped.kind = 'ask_user_questions'
                        AND skipped.status = 'rejected'
                        AND ${textAsUuid(sql`skipped.result->>'commentId'`)} = prior_c.id
                    )
                )
                OR EXISTS (
                  SELECT 1 FROM ${issueThreadInteractions} AS prior_i
                  WHERE prior_i.company_id = i.company_id
                    AND prior_i.issue_id = i.id
                    AND prior_i.status = 'answered'
                    AND prior_i.resolved_by_user_id = ${userId}
                )
              )
            FOR UPDATE
          ),
          agent_locks AS MATERIALIZED (
            SELECT
              li.id AS issue_id,
              li.company_id,
              pg_try_advisory_xact_lock(hashtextextended(${"conversation-delivery:" + issue.id}, 0)) AS delivery_locked,
              pg_try_advisory_xact_lock(hashtextextended(${`paperclip:external-admission:${issue.companyId}:${agent.id}`}, 0)) AS admission_locked
            FROM locked_issue AS li
          ),
          locked_agent AS MATERIALIZED (
            SELECT a.id
            FROM ${agents} AS a
            INNER JOIN snap_agent AS sa ON sa.id = a.id
            WHERE EXISTS (
              SELECT 1 FROM agent_locks AS al
              WHERE al.delivery_locked = true
                AND al.admission_locked = true
            )
              AND a.id = ${agent.id}::uuid
              AND a.company_id = ${issue.companyId}::uuid
              AND a.xmin = sa.snap_xmin
              AND a.lifecycle_state = 'ready'
              AND a.status NOT IN ('paused', 'terminated', 'pending_approval')
              AND coalesce(jsonb_array_length(a.lifecycle_holds), 0) = 0
            FOR NO KEY UPDATE NOWAIT
          ),
          admitted AS MATERIALIZED (
            SELECT al.issue_id, al.company_id
            FROM agent_locks AS al
            INNER JOIN locked_agent AS la ON la.id = ${agent.id}::uuid
            WHERE al.delivery_locked = true
              AND al.admission_locked = true
              AND NOT EXISTS (
                SELECT 1 FROM ${issueComments} AS ec
                WHERE ec.issue_id = al.issue_id
                  AND ec.author_user_id = ${userId}
                  AND ec.client_request_id = ${input.clientRequestId}
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${issueComments} AS uc
                WHERE uc.company_id = al.company_id
                  AND uc.issue_id = al.issue_id
                  AND uc.deleted_at IS NULL
                  AND uc.author_user_id IS NOT NULL
                  AND uc.author_agent_id IS NULL
                  AND uc.origin = 'comment'
                  AND uc.client_request_id IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM ${agentWakeupRequests} AS awr
                    WHERE awr.company_id = uc.company_id
                      AND awr.idempotency_key IS NOT NULL
                      AND starts_with(awr.idempotency_key, 'conversation-comment:')
                      AND ${textAsUuid(
                        sql`CASE WHEN starts_with(awr.idempotency_key, 'conversation-comment:') THEN substring(awr.idempotency_key from 22) END`,
                      )} = uc.id
                  )
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${issueTreeHolds} AS hold
                WHERE hold.company_id = al.company_id
                  AND hold.status = 'active'
                  AND hold.mode = 'pause'
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${budgetPolicies} AS bp
                WHERE bp.company_id = al.company_id
                  AND (
                    (bp.scope_type = 'company' AND bp.scope_id = al.company_id)
                    OR (bp.scope_type = 'agent' AND bp.scope_id = ${agent.id}::uuid)
                    OR (${issue.projectId !== null} AND bp.scope_type = 'project' AND bp.scope_id = ${issue.projectId}::uuid)
                    OR bp.scope_type = 'team'
                  )
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${budgetIncidents} AS bi
                WHERE bi.company_id = al.company_id
                  AND bi.scope_type = 'team'
                  AND bi.threshold_type = 'hard'
                  AND bi.status = 'open'
              )
              AND EXISTS (
                SELECT 1 FROM ${companies} AS c
                WHERE c.id = al.company_id
                  AND c.status = 'active'
                  AND c.paused_at IS NULL
              )
              AND (
                ${issue.projectId === null}
                OR EXISTS (
                  SELECT 1 FROM ${projects} AS p
                  WHERE p.id = ${issue.projectId}::uuid
                    AND p.company_id = al.company_id
                    AND p.paused_at IS NULL
                )
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${issueRecoveryActions} AS ira
                WHERE ira.company_id = al.company_id
                  AND ira.source_issue_id = al.issue_id
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${heartbeatRuns} AS ar
                WHERE ar.company_id = al.company_id
                  AND (
                    ar.status IN ('queued', 'running', 'scheduled_retry')
                    ${
                      activeRunIds.length > 0
                        ? sql`OR (ar.runtime_mode = 'native' AND ar.id = ANY(${sql.param(activeRunIds)}::uuid[]))`
                        : sql``
                    }
                  )
                  AND (
                    ar.issue_id = al.issue_id
                    OR ar.native_issue_id = al.issue_id
                    OR ar.context_snapshot->>'issueId' = ${issue.id}
                  )
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${heartbeatRuns} AS prev
                WHERE prev.company_id = al.company_id
                  AND prev.runtime_mode = 'legacy'
                  AND prev.status IN ('failed', 'timed_out', 'interrupted', 'cancelled')
                  AND (
                    prev.native_issue_id = al.issue_id
                    OR (prev.native_issue_id IS NULL AND prev.context_snapshot->>'issueId' = ${issue.id})
                  )
                  AND (
                    prev.process_pid IS NOT NULL
                    OR prev.process_group_id IS NOT NULL
                    OR prev.result_json->'workspaceRestoreRecovery'->>'schema' = 'paperclip.workspace-restore-recovery.v1'
                    OR EXISTS (
                      SELECT 1 FROM ${environmentLeases} AS el
                      WHERE el.company_id = prev.company_id
                        AND el.heartbeat_run_id = prev.id
                        AND (el.released_at IS NULL OR el.status = 'pending_cleanup' OR el.cleanup_status = 'failed')
                    )
                  )
              )
              AND (
                SELECT count(*)::int FROM ${heartbeatRuns} AS r_slot
                WHERE r_slot.company_id = al.company_id
                  AND r_slot.agent_id = ${agent.id}::uuid
                  AND r_slot.status = 'running'
                  AND r_slot.id <> ${newRunId}::uuid
              ) < COALESCE(
                (
                  SELECT ${maxConcurrentRunsSql()} FROM ${agents}
                  WHERE ${agents.id} = ${agent.id}::uuid
                    AND ${agents.companyId} = al.company_id
                ),
                1
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${dotAgentBindings} AS dab
                WHERE dab.company_id = al.company_id
                  AND dab.agent_id = ${agent.id}::uuid
                  AND dab.provider_kind IN ('grok_bot', 'openai_dot', 'claude_duet')
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${externalAgentHolds} AS eah
                WHERE eah.company_id = al.company_id
                  AND eah.agent_id = ${agent.id}::uuid
                  AND eah.released_at IS NULL
                  AND (eah.worker_unknown = true OR eah.native_effects_unknown = true)
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${museRunnerAssignments} AS mra
                WHERE mra.company_id = al.company_id
                  AND mra.agent_id = ${agent.id}::uuid
                  AND mra.status IN ('offered', 'claimed', 'accepted')
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${dotRunnerAssignments} AS dra
                WHERE dra.company_id = al.company_id
                  AND dra.agent_id = ${agent.id}::uuid
                  AND dra.status IN ('offered', 'accepted')
              )
              AND (
                SELECT ats.id
                FROM ${agentTaskSessions} AS ats
                WHERE ats.company_id = al.company_id
                  AND ats.agent_id = ${agent.id}::uuid
                  AND ats.adapter_type = ${agent.adapterType}
                  AND ats.task_key = ${issue.id}
                LIMIT 1
              ) IS NOT DISTINCT FROM ${expectedSessionId}::uuid
              AND (
                SELECT (extract(epoch from ats.updated_at) * 1000000)::bigint::text
                FROM ${agentTaskSessions} AS ats
                WHERE ats.company_id = al.company_id
                  AND ats.agent_id = ${agent.id}::uuid
                  AND ats.adapter_type = ${agent.adapterType}
                  AND ats.task_key = ${issue.id}
                LIMIT 1
              ) IS NOT DISTINCT FROM ${expectedSessionMicros}
          ),
          inserted_comment AS (
            ${buildGuardedInsertFromCteSql(issueComments, commentValues, "admitted")}
            RETURNING *
          ),
          inserted_activity AS (
            ${buildGuardedInsertFromCteSql(activityLog, activityValues, "admitted")}
            RETURNING id
          ),
          inserted_wake AS (
            ${buildGuardedInsertFromCteSql(agentWakeupRequests, wakeValues, "admitted")}
            RETURNING id
          ),
          inserted_run AS (
            ${buildGuardedInsertFromCteSql(heartbeatRuns, runValues, "admitted")}
            RETURNING *
          ),
          updated_issue AS (
            UPDATE ${issues} AS iss
            SET
              execution_run_id = ${newRunId}::uuid,
              execution_agent_name_key = ${agentNameKey},
              execution_locked_at = statement_timestamp(),
              updated_at = statement_timestamp(),
              conversation_state = 'active'
            FROM admitted
            WHERE iss.id = admitted.issue_id
              AND iss.company_id = admitted.company_id
            RETURNING iss.id
          ),
          updated_agent AS (
            UPDATE ${agents} AS ag
            SET
              status = CASE WHEN ag.status = 'idle' THEN 'running' ELSE ag.status END,
              updated_at = statement_timestamp()
            FROM admitted
            WHERE ag.id = ${agent.id}::uuid
              AND ag.company_id = admitted.company_id
            RETURNING ag.id
          ),
          notified AS (
            SELECT count((pg_notify(${DATABASE_WORK_CHANNEL}, payload))::text) AS notified_count
            FROM admitted
            CROSS JOIN jsonb_array_elements_text(${JSON.stringify(commitNotifications)}::jsonb) AS notification(payload)
          )
          SELECT
            ia.id AS "activity__id",
            ${selectCommentCols},
            ${selectRunCols}
          FROM inserted_comment AS ic
          CROSS JOIN inserted_activity AS ia
          CROSS JOIN inserted_wake AS iw
          CROSS JOIN inserted_run AS ir
          CROSS JOIN updated_issue AS ui
          CROSS JOIN updated_agent AS ua
          CROSS JOIN notified AS nf
        `);

        const cteRows = Array.isArray(cteRawRows)
          ? cteRawRows
          : ((cteRawRows as { rows?: Array<Record<string, unknown>> } | null | undefined)?.rows ?? []);
        return cteRows[0];
      },
    );
  } catch (error) {
    if (isLockNotAvailableError(error)) return null;
    throw error;
  }

  if (!cteRow) return null;

  const decodedComment = decodePrefixedTableRow<typeof issueComments.$inferSelect>(
    issueCommentColumnEntries,
    cteRow,
    "ic__",
  );
  const claimedRun = decodePrefixedTableRow<typeof heartbeatRuns.$inferSelect>(
    heartbeatRunColumnEntries,
    cteRow,
    "ir__",
  );
  const savedComment = redactIssueComment(decodedComment, input.censorUsernameInLogs);

  return {
    comment: savedComment,
    publications: [activityPublication],
    dispatchAfterCommit: async () => {
      publishLiveEvent({
        companyId: claimedRun.companyId,
        type: "heartbeat.run.queued",
        payload: {
          runId: claimedRun.id,
          agentId: claimedRun.agentId,
          invocationSource: claimedRun.invocationSource,
          triggerDetail: claimedRun.triggerDetail,
          wakeupRequestId: claimedRun.wakeupRequestId,
        },
      });
      if (isAgentAwaitingSetup(agent)) {
        await deps.attachQueuedSetupRequest(agent);
      }
      if (deps.isRunAdmissionClosed()) {
        await deps.releaseRunClaimedJustBeforeSuppression(claimedRun.id);
        return;
      }
      publishLiveEvent({
        companyId: claimedRun.companyId,
        type: "heartbeat.run.status",
        payload: {
          runId: claimedRun.id,
          agentId: claimedRun.agentId,
          status: claimedRun.status,
          invocationSource: claimedRun.invocationSource,
          triggerDetail: claimedRun.triggerDetail,
          error: claimedRun.error ?? null,
          errorCode: claimedRun.errorCode ?? null,
          startedAt: claimedRun.startedAt
            ? new Date(claimedRun.startedAt).toISOString()
            : null,
          finishedAt: claimedRun.finishedAt
            ? new Date(claimedRun.finishedAt).toISOString()
            : null,
        },
      });
      deps.publishRunLifecyclePluginEvent(claimedRun);
      deps.startClaimedRun(claimedRun, agent);
    },
  };
}
