import { and, desc, eq, lt, ne, or, sql } from "drizzle-orm";
import {
  agentWakeupRequests,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  chatMessageLinks,
  chatPublications,
  heartbeatRuns,
  issueComments,
  statusDecisions,
  statusDecisionEffects,
  type Db,
} from "@paperclipai/db";
import { runTaskContextColumn } from "./run-task-binding.js";
import { columnPlaceholder, preparedStatement, preparedStatements } from "./prepared-statements.js";

export const RECOVERY_SOURCE_ACTION_COLUMNS = {
  id: chatActions.id,
  kind: chatActions.kind,
  status: chatActions.status,
  providerActionId: chatActions.providerActionId,
  endpointId: chatActions.endpointId,
  conversationId: chatActions.conversationId,
  deliveryId: chatActions.deliveryId,
  principalId: chatActions.principalId,
  payload: chatActions.payload,
};

export const nativeParentIntentStatement = preparedStatement<any, Db>((db) =>
  db
    .select({
      id: agentWakeupRequests.id,
      source: agentWakeupRequests.source,
      requestedByActorType: agentWakeupRequests.requestedByActorType,
      requestedByActorId: agentWakeupRequests.requestedByActorId,
      reason: agentWakeupRequests.reason,
      payload: agentWakeupRequests.payload,
    })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.id, sql.placeholder("intentId")),
        eq(agentWakeupRequests.companyId, sql.placeholder("companyId")),
        eq(agentWakeupRequests.agentId, sql.placeholder("agentId")),
      ),
    )
    .limit(1)
    .prepare("chat_control_native_parent_intent"),
);

export const nativeParentProofStatement = preparedStatement<any, Db>((db) =>
  db
    .select({ runId: statusDecisions.runId, agentId: heartbeatRuns.agentId })
    .from(statusDecisions)
    .innerJoin(
      statusDecisionEffects,
      and(
        eq(statusDecisionEffects.companyId, sql.placeholder("companyId")),
        eq(statusDecisionEffects.issueId, sql.placeholder("issueId")),
        eq(statusDecisionEffects.decisionId, statusDecisions.id),
        or(
          and(
            sql`${statusDecisionEffects.effectKind} in ('enqueue_continuation', 'schedule_retry')`,
            sql`${statusDecisionEffects.targetType} = 'agent_wakeup_request'`,
            eq(statusDecisionEffects.targetId, sql.placeholder("intentId")),
          ),
          and(
            sql`${statusDecisionEffects.effectKind} = 'bind_blocker'`,
            sql`${statusDecisionEffects.payload}->>'wakeId' = ${sql.placeholder("intentId")}`,
          ),
        ),
        sql`${statusDecisionEffects.deliveryState} = 'delivered'`,
      ),
    )
    .innerJoin(
      heartbeatRuns,
      and(
        eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
        eq(heartbeatRuns.id, statusDecisions.runId),
      ),
    )
    .where(
      and(
        eq(statusDecisions.companyId, sql.placeholder("companyId")),
        eq(statusDecisions.issueId, sql.placeholder("issueId")),
        eq(statusDecisions.id, sql.placeholder("decisionId")),
        sql`${statusDecisions.applicationState} = 'applied'`,
        sql`${statusDecisions.appliedAt} is not null`,
      ),
    )
    .limit(1)
    .prepare("chat_control_native_parent_proof"),
);

export const recoveryRunStatement = preparedStatement<any, Db>((db) =>
  db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      wakeupRequestId: heartbeatRuns.wakeupRequestId,
      retryOfRunId: heartbeatRuns.retryOfRunId,
      createdAt: heartbeatRuns.createdAt,
      contextSnapshot: runTaskContextColumn,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.id, sql.placeholder("runId")),
        eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
      ),
    )
    .limit(1)
    .prepare("chat_control_recovery_run"),
);

export const recoveryWakeStatement = preparedStatement<any, Db>((db) =>
  db
    .select({
      source: agentWakeupRequests.source,
      requestedByActorType: agentWakeupRequests.requestedByActorType,
      requestedByActorId: agentWakeupRequests.requestedByActorId,
      reason: agentWakeupRequests.reason,
      runId: agentWakeupRequests.runId,
    })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.id, sql.placeholder("wakeupRequestId")),
        eq(agentWakeupRequests.companyId, sql.placeholder("companyId")),
        eq(agentWakeupRequests.agentId, sql.placeholder("agentId")),
      ),
    )
    .limit(1)
    .prepare("chat_control_recovery_wake"),
);

export const freshBoardCauseStatement = preparedStatement<any, Db>((db) =>
  db
    .select({ id: agentWakeupRequests.id })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, sql.placeholder("companyId")),
        eq(agentWakeupRequests.agentId, sql.placeholder("agentId")),
        eq(agentWakeupRequests.runId, sql.placeholder("runId")),
        sql`${agentWakeupRequests.status} = 'coalesced'`,
        sql`${agentWakeupRequests.requestedByActorType} = 'user'`,
        sql`${agentWakeupRequests.payload}->>'issueId' = ${sql.placeholder("issueId")}`,
        sql`not exists (select 1 from chat_actions chat_cause where chat_cause.company_id = ${sql.placeholder("companyId")}::uuid and chat_cause.id = ${agentWakeupRequests.id})`,
      ),
    )
    .limit(1)
    .prepare("chat_control_fresh_board_cause"),
);

export const recoveryChatActionStatement = preparedStatement<any, Db>((db) =>
  db
    .select(RECOVERY_SOURCE_ACTION_COLUMNS)
    .from(chatActions)
    .where(
      and(
        eq(chatActions.id, sql.placeholder("wakeupRequestId")),
        eq(chatActions.companyId, sql.placeholder("companyId")),
        sql`${chatActions.kind} in ('inbound_wakeup', 'failed_run_retry')`,
      ),
    )
    .limit(1)
    .prepare("chat_control_recovery_action"),
);

export const previousIssueRunStatement = preparedStatement<any, Db>((db) =>
  db
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
        ne(heartbeatRuns.id, sql.placeholder("runId")),
        lt(heartbeatRuns.createdAt, columnPlaceholder("createdAt", heartbeatRuns.createdAt)),
        or(
          eq(heartbeatRuns.issueId, sql.placeholder("issueId")),
          eq(heartbeatRuns.nativeIssueId, sql.placeholder("issueId")),
          sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${sql.placeholder("issueId")}`,
        ),
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(1)
    .prepare("chat_control_previous_issue_run"),
);

export const recoveryConversationStatements = preparedStatements<"read" | "lock", any, Db>((db, shape) => {
  const base = db
    .select({
      id: chatConversations.id,
      sessionGeneration: chatConversations.sessionGeneration,
      externalConversationId: chatConversations.externalConversationId,
      externalThreadId: chatConversations.externalThreadId,
    })
    .from(chatConversations)
    .where(
      and(
        eq(chatConversations.companyId, sql.placeholder("companyId")),
        eq(chatConversations.id, sql.placeholder("conversationId")),
        eq(chatConversations.endpointId, sql.placeholder("endpointId")),
        eq(chatConversations.issueId, sql.placeholder("issueId")),
      ),
    );
  return (shape === "lock" ? base.for("update", { noWait: true }) : base)
    .limit(1)
    .prepare(`chat_control_recovery_conversation_${shape}`);
});

export const recoveryEndpointProviderStatement = preparedStatement<any, Db>((db) =>
  db
    .select({ provider: chatEndpoints.provider })
    .from(chatEndpoints)
    .where(
      and(
        eq(chatEndpoints.companyId, sql.placeholder("companyId")),
        eq(chatEndpoints.id, sql.placeholder("endpointId")),
      ),
    )
    .limit(1)
    .prepare("chat_control_recovery_endpoint_provider"),
);

export const failedRetryParentRunStatement = preparedStatement<any, Db>((db) =>
  db
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.id, sql.placeholder("failedRunId")),
        eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
        eq(heartbeatRuns.agentId, sql.placeholder("agentId")),
        sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${sql.placeholder("issueId")}`,
      ),
    )
    .limit(1)
    .prepare("chat_control_failed_retry_parent_run"),
);

export const inboundSourceActionsStatement = preparedStatement<any, Db>((db) =>
  db
    .select({ source: RECOVERY_SOURCE_ACTION_COLUMNS })
    .from(chatActions)
    .innerJoin(
      agentWakeupRequests,
      and(
        eq(agentWakeupRequests.id, chatActions.id),
        eq(agentWakeupRequests.companyId, sql.placeholder("companyId")),
        eq(agentWakeupRequests.agentId, sql.placeholder("agentId")),
      ),
    )
    .where(
      and(
        eq(chatActions.companyId, sql.placeholder("companyId")),
        sql`${chatActions.kind} = 'inbound_wakeup'`,
        or(
          eq(agentWakeupRequests.runId, sql.placeholder("runId")),
          eq(agentWakeupRequests.id, sql.placeholder("actionId")),
          sql`${agentWakeupRequests.payload}->>'coalescedIntoWakeupRequestId' = ${sql.placeholder("actionId")}`,
        ),
      ),
    )
    .limit(51)
    .prepare("chat_control_inbound_source_actions"),
);

export const failedRetrySourceActionsStatement = preparedStatement<any, Db>((db) =>
  db
    .select(RECOVERY_SOURCE_ACTION_COLUMNS)
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, sql.placeholder("companyId")),
        sql`${chatActions.id} = any(${sql.placeholder("ids")}::uuid[])`,
      ),
    )
    .prepare("chat_control_failed_retry_source_actions"),
);

export const sourceWakeStatement = preparedStatement<any, Db>((db) =>
  db
    .select({
      id: agentWakeupRequests.id,
      status: agentWakeupRequests.status,
      requestedByActorType: agentWakeupRequests.requestedByActorType,
      requestedByActorId: agentWakeupRequests.requestedByActorId,
      payload: agentWakeupRequests.payload,
    })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.id, sql.placeholder("sourceId")),
        eq(agentWakeupRequests.companyId, sql.placeholder("companyId")),
        eq(agentWakeupRequests.agentId, sql.placeholder("agentId")),
      ),
    )
    .limit(1)
    .prepare("chat_control_source_wake"),
);

export const sourceBindingStatement = preparedStatement<any, Db>((db) =>
  db
    .select({ id: chatMessageLinks.id })
    .from(chatMessageLinks)
    .innerJoin(
      chatDeliveries,
      and(
        eq(chatDeliveries.id, chatMessageLinks.deliveryId),
        eq(chatDeliveries.companyId, sql.placeholder("companyId")),
        eq(chatDeliveries.endpointId, sql.placeholder("endpointId")),
        eq(chatDeliveries.conversationId, sql.placeholder("conversationId")),
        eq(chatDeliveries.principalId, sql.placeholder("principalId")),
        sql`${chatDeliveries.state} = 'processed'`,
      ),
    )
    .innerJoin(
      issueComments,
      and(
        eq(issueComments.id, chatMessageLinks.commentId),
        eq(issueComments.companyId, sql.placeholder("companyId")),
        eq(issueComments.issueId, sql.placeholder("issueId")),
      ),
    )
    .where(
      and(
        eq(chatMessageLinks.companyId, sql.placeholder("companyId")),
        eq(chatMessageLinks.endpointId, sql.placeholder("endpointId")),
        eq(chatMessageLinks.conversationId, sql.placeholder("conversationId")),
        sql`${chatMessageLinks.direction} = 'inbound'`,
        eq(chatMessageLinks.commentId, sql.placeholder("commentId")),
        eq(chatMessageLinks.deliveryId, sql.placeholder("deliveryId")),
      ),
    )
    .limit(1)
    .prepare("chat_control_source_binding"),
);

export const controlPublicationsStatement = preparedStatement<any, Db>((db) =>
  db
    .select({
      publication: {
        id: chatPublications.id,
        idempotencyKey: chatPublications.idempotencyKey,
      },
      authorization: {
        principalId: chatActions.principalId,
      },
    })
    .from(chatPublications)
    .innerJoin(
      chatActions,
      and(
        eq(chatActions.companyId, sql.placeholder("companyId")),
        eq(chatActions.endpointId, sql.placeholder("endpointId")),
        eq(chatActions.conversationId, sql.placeholder("conversationId")),
        sql`${chatActions.kind} = 'task_control_authorization'`,
        sql`${chatActions.status} = 'processed'`,
        sql`${chatActions.providerActionId} = 'task-control-authorization:' || ${chatPublications.id}::text`,
        sql`${chatActions.payload}->>'publicationId' = ${chatPublications.id}::text`,
        sql`${chatActions.result}->>'code' = 'task_control_authorized_and_sent'`,
      ),
    )
    .innerJoin(
      chatMessageLinks,
      and(
        eq(chatMessageLinks.companyId, sql.placeholder("companyId")),
        eq(chatMessageLinks.endpointId, sql.placeholder("endpointId")),
        eq(chatMessageLinks.conversationId, sql.placeholder("conversationId")),
        eq(chatMessageLinks.publicationId, chatPublications.id),
        eq(chatMessageLinks.providerMessageId, chatPublications.providerMessageId),
        sql`${chatMessageLinks.direction} = 'outbound'`,
        sql`${chatMessageLinks.commentId} is null`,
      ),
    )
    .where(
      and(
        eq(chatPublications.companyId, sql.placeholder("companyId")),
        eq(chatPublications.endpointId, sql.placeholder("endpointId")),
        eq(chatPublications.conversationId, sql.placeholder("conversationId")),
        eq(chatPublications.issueId, sql.placeholder("issueId")),
        sql`${chatPublications.state} = 'published'`,
        sql`${chatPublications.idempotencyKey} ~ '^control:(close|new):'`,
        sql`length(${chatPublications.providerMessageId}) > 0`,
        sql`${chatPublications.publishedAt} is not null`,
        sql`not exists (select 1 from chat_actions admitted_source where admitted_source.company_id = ${sql.placeholder("companyId")}::uuid and admitted_source.id = any(${sql.placeholder("sourceIds")}::uuid[]) and admitted_source.created_at > ${chatPublications.createdAt})`,
      ),
    )
    .limit(51)
    .prepare("chat_control_publications"),
);

export const controlDeliveryStatement = preparedStatement<any, Db>((db) =>
  db
    .select({
      eventKind: chatDeliveries.eventKind,
      providerEventId: chatDeliveries.providerEventId,
      normalizedEvent: chatDeliveries.normalizedEvent,
    })
    .from(chatDeliveries)
    .where(
      and(
        eq(chatDeliveries.id, sql.placeholder("deliveryId")),
        eq(chatDeliveries.companyId, sql.placeholder("companyId")),
        eq(chatDeliveries.endpointId, sql.placeholder("endpointId")),
        eq(chatDeliveries.conversationId, sql.placeholder("conversationId")),
        eq(chatDeliveries.principalId, sql.placeholder("principalId")),
        sql`${chatDeliveries.state} = 'processed'`,
      ),
    )
    .limit(1)
    .prepare("chat_control_delivery"),
);

export const discordControlActionsStatement = preparedStatement<any, Db>((db) =>
  db
    .select({
      providerActionId: chatActions.providerActionId,
      payload: chatActions.payload,
      result: chatActions.result,
    })
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, sql.placeholder("companyId")),
        eq(chatActions.endpointId, sql.placeholder("endpointId")),
        eq(chatActions.conversationId, sql.placeholder("conversationId")),
        sql`${chatActions.kind} = 'discord_native_command'`,
        sql`${chatActions.status} = 'processed'`,
        eq(chatActions.principalId, sql.placeholder("principalId")),
        sql`${chatActions.result}->>'publicationId' = ${sql.placeholder("publicationId")}::text`,
      ),
    )
    .limit(2)
    .prepare("chat_control_discord_actions"),
);
