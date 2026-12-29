import { and, eq, ne, notInArray, sql } from "drizzle-orm";
import { afterTransactionCommit, issueComments, issues, issueThreadInteractions, type Db } from "@paperclipai/db";
import { hasUnfinishedBlockers } from "./issue-dependency-wakeups.js";
import {
  ONBOARDING_CHAT_ORIGIN_KIND,
  ONBOARDING_FIRST_TASK_ORIGIN_KIND,
  type AgentChatSurface,
  type IssueUnblockDescriptor,
} from "@paperclipai/shared";
import {
  trackArtifactCreated,
  trackInteractionCreated,
  trackModelConnected,
  trackPlanApproved,
  trackPlanCreated,
  trackTaskBlocked,
  trackTaskCompleted,
  trackTaskCreated,
  type TelemetryClient,
} from "@paperclipai/shared/telemetry";
import { logger } from "../middleware/logger.js";
import { emitServerTelemetryPluginEvent, getTelemetryClient } from "../telemetry.js";
import { resolveTelemetryPerson, withTelemetryActor } from "../telemetry-company-scope.js";

export type TelemetryActorKind = "user" | "agent" | "system";

export function telemetryActorKind(actor: { agentId?: string | null; userId?: string | null }): TelemetryActorKind {
  if (actor.agentId) return "agent";
  if (actor.userId) return "user";
  return "system";
}

export type TelemetryPersonSources = Parameters<typeof resolveTelemetryPerson>[0];

function emitAfterCommit(
  companyId: string,
  personSources: TelemetryPersonSources,
  event: string,
  emit: (client: TelemetryClient) => void,
  // Server-side plugin telemetry context (`task_id`). Not a collector contract
  // dimension, so the open-source collector payload never carries it.
  taskId?: string,
): void {
  const person = resolveTelemetryPerson(personSources);
  afterTransactionCommit(() => {
    try {
      const client = getTelemetryClient();
      if (client) withTelemetryActor({ companyId, person, taskId }, () => emit(client));
    } catch (err) {
      logger.warn({ err, event }, "failed to emit product telemetry");
    }
  });
}

/**
 * Cloud-only event for the moment a person starts a chat with an agent: their
 * first message, or their first answer to a question card (such as the
 * onboarding welcome card), in that chat. Opening or preparing a chat is not
 * enough, because onboarding prepares the chat before the person launches it.
 * `task.created` skips chats on purpose, so without this event a person who
 * only chats has no server-side "chat started" step.
 */
export const CHAT_STARTED_EVENT = "chat.started";

type ChatTurnStore = Pick<Db, "select">;

/**
 * Call inside the transaction that has just written a person's chat message
 * or question answer, passing the ids it wrote. When that write is the chat
 * owner's first turn in the chat, this emits `chat.started` once the
 * transaction commits. It locks the chat's issue row first (a no-op for
 * callers that already hold it), so two concurrent first turns cannot both
 * count. Agent, run, and system writes, other people's writes, and cancelled
 * or skipped question cards never count.
 *
 * It goes through server-side telemetry plugin subscribers only, so it does
 * nothing on installs without an active telemetry plugin. The properties
 * hold no free text: only the chat surface and the agent id that
 * `agent.task_run` also carries.
 */
export async function emitChatStartedIfFirstOwnerTurn(
  tx: ChatTurnStore,
  input: {
    issueId: string;
    actor: { userId?: string | null; agentId?: string | null; runId?: string | null; systemId?: string | null };
    /** Owner comments this transaction wrote in the chat. */
    commentIds?: string[];
    /** The question card this transaction answered. */
    interactionId?: string;
  },
): Promise<void> {
  const { actor, issueId } = input;
  if (!actor.userId || actor.agentId || actor.runId || actor.systemId) return;
  const [chat] = await tx.select({
    companyId: issues.companyId,
    originKind: issues.originKind,
    conversationAgentId: issues.conversationAgentId,
    conversationUserId: issues.conversationUserId,
  }).from(issues).where(eq(issues.id, issueId)).for("update");
  if (!chat?.conversationAgentId || chat.conversationUserId !== actor.userId) return;
  const person = resolveTelemetryPerson({ taskCreatedByUserId: chat.conversationUserId });
  if (!person) return;
  const commentIds = input.commentIds ?? [];
  const [priorMessage] = await tx.select({ id: issueComments.id }).from(issueComments).where(and(
    eq(issueComments.companyId, chat.companyId),
    eq(issueComments.issueId, issueId),
    eq(issueComments.authorType, "user"),
    eq(issueComments.authorUserId, person.userId),
    ...(commentIds.length > 0 ? [notInArray(issueComments.id, commentIds)] : []),
    // A headless skip of a question card writes a user comment that only
    // records the skip (its id is in the card's result). It is not a chat
    // turn. Comments linked from other cards, such as a real message that
    // resolved a confirmation card, still count.
    sql`not exists (select 1 from ${issueThreadInteractions} skipped
      where skipped.company_id = ${chat.companyId}::uuid and skipped.issue_id = ${issueId}::uuid
        and skipped.kind = 'ask_user_questions' and skipped.status = 'rejected'
        and skipped.result->>'commentId' = ${issueComments.id}::text)`,
  )).limit(1);
  if (priorMessage) return;
  const [priorAnswer] = await tx.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, chat.companyId),
    eq(issueThreadInteractions.issueId, issueId),
    eq(issueThreadInteractions.status, "answered"),
    eq(issueThreadInteractions.resolvedByUserId, person.userId),
    ...(input.interactionId ? [ne(issueThreadInteractions.id, input.interactionId)] : []),
  )).limit(1);
  if (priorAnswer) return;
  const surface: AgentChatSurface = chat.originKind === ONBOARDING_CHAT_ORIGIN_KIND ? "onboarding_chat" : "agent_chat";
  const properties = { surface, agent_id: chat.conversationAgentId };
  const context = { userId: person.userId, companyId: chat.companyId };
  afterTransactionCommit(() => {
    try {
      void emitServerTelemetryPluginEvent(CHAT_STARTED_EVENT, properties, context);
    } catch (err) {
      logger.warn({ err, event: CHAT_STARTED_EVENT }, "failed to emit product telemetry");
    }
  });
}

export function emitVerifiedFirstChatOwnerTurnStarted(chat: {
  companyId: string;
  originKind: string | null;
  conversationAgentId: string | null;
  conversationUserId: string | null;
}): void {
  if (!chat.conversationAgentId || !chat.conversationUserId) return;
  const person = resolveTelemetryPerson({ taskCreatedByUserId: chat.conversationUserId });
  if (!person) return;
  const surface: AgentChatSurface =
    chat.originKind === ONBOARDING_CHAT_ORIGIN_KIND ? "onboarding_chat" : "agent_chat";
  const properties = { surface, agent_id: chat.conversationAgentId };
  const context = { userId: person.userId, companyId: chat.companyId };
  try {
    void emitServerTelemetryPluginEvent(CHAT_STARTED_EVENT, properties, context);
  } catch (err) {
    logger.warn({ err, event: CHAT_STARTED_EVENT }, "failed to emit product telemetry");
  }
}

export function emitTaskCreatedAfterCommit(issue: {
  companyId: string;
  originKind: string | null;
  parentId: string | null;
  conversationAgentId: string | null;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  responsibleUserId: string | null;
}): void {
  if (issue.conversationAgentId) return;
  const createdByKind = issue.originKind === "routine_execution"
    ? "routine"
    : issue.originKind === ONBOARDING_FIRST_TASK_ORIGIN_KIND
      ? "onboarding"
      : telemetryActorKind({ agentId: issue.createdByAgentId, userId: issue.createdByUserId });
  const personSources = { taskCreatedByUserId: issue.createdByUserId, taskAssignedByUserId: issue.responsibleUserId };
  emitAfterCommit(issue.companyId, personSources, "task.created", (client) =>
    trackTaskCreated(client, { createdByKind, isSubtask: Boolean(issue.parentId) }));
}

export type TaskBlockedReason = "waiting_on_task" | "waiting_for_person" | "waiting_for_agent" | "needs_recovery" | "unspecified";

export function taskBlockedReason(input: {
  hasOpenBlockers: boolean;
  unblockDescriptor: IssueUnblockDescriptor | null | undefined;
  actorKind: TelemetryActorKind;
}): TaskBlockedReason {
  if (input.hasOpenBlockers) return "waiting_on_task";
  const owner = input.unblockDescriptor?.owner;
  if (owner === "board" || (owner && typeof owner === "object" && "userId" in owner)) return "waiting_for_person";
  if (owner && typeof owner === "object" && "agentId" in owner) return "waiting_for_agent";
  return input.actorKind === "system" ? "needs_recovery" : "unspecified";
}

export function emitTaskStatusTransitionAfterCommit(input: {
  companyId: string;
  taskId: string;
  previousStatus: string;
  nextStatus: string;
  parentId: string | null;
  conversationAgentId: string | null;
  actorAgentId: string | null | undefined;
  actorUserId: string | null | undefined;
  hasOpenBlockers: boolean;
  unblockDescriptor: IssueUnblockDescriptor | null | undefined;
  taskCreatedByUserId: string | null;
  taskResponsibleUserId: string | null;
  runOwnerUserId: string | null | undefined;
}): void {
  if (input.previousStatus === input.nextStatus || input.conversationAgentId) return;
  const actorKind = telemetryActorKind({ agentId: input.actorAgentId, userId: input.actorUserId });
  const personSources = {
    taskCreatedByUserId: input.taskCreatedByUserId,
    taskAssignedByUserId: input.taskResponsibleUserId,
    runOwnerUserId: input.runOwnerUserId,
  };
  if (input.nextStatus === "done") {
    emitAfterCommit(input.companyId, personSources, "task.completed", (client) =>
      trackTaskCompleted(client, { completedByKind: actorKind, isSubtask: Boolean(input.parentId) }), input.taskId);
  } else if (input.nextStatus === "blocked") {
    const blockedReason = taskBlockedReason({
      hasOpenBlockers: input.hasOpenBlockers,
      unblockDescriptor: input.unblockDescriptor,
      actorKind,
    });
    emitAfterCommit(input.companyId, personSources, "task.blocked", (client) =>
      trackTaskBlocked(client, { blockedReason, blockedByKind: actorKind }), input.taskId);
  }
}

export async function emitSystemTaskBlockedAfterCommit(
  tx: Parameters<typeof hasUnfinishedBlockers>[0],
  task: {
    id: string;
    companyId: string;
    parentId: string | null;
    conversationAgentId: string | null;
    unblockDescriptor: IssueUnblockDescriptor | null;
    createdByUserId: string | null;
    responsibleUserId: string | null;
  },
  previousStatus: string,
): Promise<void> {
  if (previousStatus === "blocked") return;
  emitTaskStatusTransitionAfterCommit({
    companyId: task.companyId,
    taskId: task.id,
    previousStatus,
    nextStatus: "blocked",
    parentId: task.parentId,
    conversationAgentId: task.conversationAgentId,
    actorAgentId: null,
    actorUserId: null,
    hasOpenBlockers: await hasUnfinishedBlockers(tx, task),
    unblockDescriptor: task.unblockDescriptor,
    taskCreatedByUserId: task.createdByUserId,
    taskResponsibleUserId: task.responsibleUserId,
    runOwnerUserId: null,
  });
}

export function emitPlanCreatedAfterCommit(input: {
  companyId: string;
  createdByAgentId: string | null | undefined;
  createdByUserId: string | null | undefined;
  atTaskCreation: boolean;
  task: { id: string; createdByUserId: string | null; responsibleUserId: string | null };
}): void {
  const createdByKind = telemetryActorKind({ agentId: input.createdByAgentId, userId: input.createdByUserId });
  const personSources = {
    taskCreatedByUserId: input.task.createdByUserId,
    taskAssignedByUserId: input.task.responsibleUserId,
    runOwnerUserId: input.createdByUserId,
  };
  emitAfterCommit(input.companyId, personSources, "plan.created", (client) =>
    trackPlanCreated(client, { createdByKind, atTaskCreation: input.atTaskCreation }), input.task.id);
}

export function emitPlanApprovedAfterCommit(input: {
  companyId: string;
  actor: { agentId?: string | null; userId?: string | null };
  startsExecution: boolean;
  task: { createdByUserId: string | null; responsibleUserId: string | null };
}): void {
  const approvedByKind = telemetryActorKind(input.actor);
  const personSources = {
    taskCreatedByUserId: input.task.createdByUserId,
    taskAssignedByUserId: input.task.responsibleUserId,
    runOwnerUserId: input.actor.userId,
  };
  emitAfterCommit(input.companyId, personSources, "plan.approved", (client) =>
    trackPlanApproved(client, { approvedByKind, startsExecution: input.startsExecution }));
}

const CATALOG_ARTIFACT_PROVIDERS = new Set(["paperclip", "github", "vercel", "s3"]);

export function artifactTelemetryProvider(provider: string): "paperclip" | "github" | "vercel" | "s3" | "custom" {
  return CATALOG_ARTIFACT_PROVIDERS.has(provider) ? provider as "paperclip" | "github" | "vercel" | "s3" : "custom";
}

export function emitArtifactCreatedAfterCommit(input: {
  companyId: string;
  type: string;
  provider: string;
  creationFlow: "direct" | "promotion" | "run_deliverable";
  taskId: string;
  task: { createdByUserId: string | null; responsibleUserId: string | null } | null;
  runOwnerUserId: string | null | undefined;
}): void {
  const personSources = {
    taskCreatedByUserId: input.task?.createdByUserId,
    taskAssignedByUserId: input.task?.responsibleUserId,
    runOwnerUserId: input.runOwnerUserId,
  };
  emitAfterCommit(input.companyId, personSources, "artifact.created", (client) =>
    trackArtifactCreated(client, {
      artifactType: input.type,
      provider: artifactTelemetryProvider(input.provider),
      creationFlow: input.creationFlow,
    }), input.taskId);
}

export function emitInteractionCreatedAfterCommit(input: {
  companyId: string;
  taskId: string;
  interactionKind: string;
  usedDeprecatedResolverPolicyAlias: boolean;
  task: { createdByUserId: string | null; responsibleUserId: string | null } | null;
}): void {
  const personSources = {
    taskCreatedByUserId: input.task?.createdByUserId,
    taskAssignedByUserId: input.task?.responsibleUserId,
  };
  emitAfterCommit(input.companyId, personSources, "interaction.created", (client) =>
    trackInteractionCreated(client, {
      interactionKind: input.interactionKind,
      usedDeprecatedResolverPolicyAlias: input.usedDeprecatedResolverPolicyAlias,
    }), input.taskId);
}

export function emitModelConnectedAfterCommit(input: {
  companyId: string;
  provider: string;
  method: string;
  ownership: string;
  routingKind: string | null | undefined;
  firstForCompany: boolean;
  ownerUserId: string;
}): void {
  emitAfterCommit(input.companyId, { runOwnerUserId: input.ownerUserId }, "model.connected", (client) =>
    trackModelConnected(client, {
      provider: input.provider,
      connectionMethod: input.method,
      ownership: input.ownership,
      routingKind: input.routingKind ?? null,
      firstForCompany: input.firstForCompany,
    }));
}
