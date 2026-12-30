import { and, eq, isNull } from "drizzle-orm";
import { agents, authUsers, companyMemberships, issueComments, issues, type Db } from "@paperclipai/db";
import { isUuidLike, type LiveEvent } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { redactActivityDetails } from "../services/activity-log.js";
import { activityToastDetails } from "./activity-toast-details.js";

const TOAST_ACTIONS = new Set(["issue.created", "issue.updated", "issue.comment_added"]);

export async function activityToastIdentity(
  db: Db,
  companyId: string,
  payload: Record<string, unknown>,
) {
  const actorType = typeof payload.actorType === "string" ? payload.actorType : null;
  const actorId = typeof payload.actorId === "string" ? payload.actorId : null;
  const actorIdentity = { actorType, actorId };

  const issueId = payload.entityType === "issue" && typeof payload.entityId === "string"
    ? payload.entityId : null;
  const details = payload.details && typeof payload.details === "object" && !Array.isArray(payload.details)
    ? payload.details as Record<string, unknown> : {};
  if (issueId && payload.action === "issue.queued_comment_steered" && typeof details.commentId === "string" && isUuidLike(details.commentId)) {
    // Signed-in clients need only the affected comment in the authorized task.
    try {
      const [comment] = await db.select({ id: issueComments.id }).from(issueComments).where(and(
        eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
        eq(issueComments.id, details.commentId), isNull(issueComments.deletedAt),
      )).limit(1);
      return { ...actorIdentity, commentInputId: comment?.id };
    } catch (err) {
      logger.warn({ err, companyId, issueId }, "steered comment identity lookup failed");
      return actorIdentity;
    }
  }
  // The committer inspected the locked issue and the final effects. The live
  // hint carries no assessment, run, or linked-task identifiers.
  if (issueId && payload.action === "issue.status_decision_recorded" && actorType === "system" &&
      actorId === "native-status-committer" && payload.chatTaskPanelsUnchanged === true) {
    return { ...actorIdentity, chatTaskPanelsUnchanged: true };
  }
  if (issueId && payload.action === "issue.conversation_opened" && typeof details.conversationProjectId === "string") {
    return { ...actorIdentity, conversationProjectId: details.conversationProjectId };
  }
  if (!TOAST_ACTIONS.has(String(payload.action))) return actorIdentity;
  let issueIdentifier: string | null = null;
  let issueTitle: string | null = null;
  let conversationProjectId: string | null = null;
  let chatTaskPanelsUnchanged = false;
  if (issueId) {
    try {
      const [issue] = await db
        .select({
          identifier: issues.identifier, title: issues.title,
          conversationAgentId: issues.conversationAgentId, conversationProjectId: issues.conversationProjectId,
        })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
        .limit(1);
      issueIdentifier = issue?.identifier ?? null;
      issueTitle = issue?.title ?? null;
      conversationProjectId = issue?.conversationProjectId ?? null;
      if (issue?.conversationAgentId && payload.action === "issue.updated") {
        // A chat's own title and status do not feed its linked-task projections.
        // Unknown edits can change access or scope and must still refresh them.
        chatTaskPanelsUnchanged = (actorType === "system" && actorId === "conversation")
          || (Object.hasOwn(details, "status") || Object.hasOwn(details, "title"))
             && Object.keys(details).every(key => ["status", "title", "identifier", "previousStatus", "source",
               "reopened", "reopenedFrom", "_previous"].includes(key))
             && Object.keys(details._previous ?? {}).every(key => key === "title" || key === "status");
      }
    } catch (err) {
      logger.warn({ err, companyId, issueId }, "task toast identifier lookup failed");
    }
  }
  let notificationDetails = activityToastDetails(payload.action, { ...details, bodySnippet: undefined, origin: undefined });
  let commentAuthorAgentId: string | null = null;
  if (issueId) {
    try {
      let bodySnippet: string | undefined;
      let commentOrigin: "fast_response" | undefined;
      let resolvedCommentAuthorAgentId: string | null = null;
      if (payload.action === "issue.comment_added" && typeof details.commentId === "string") {
        const [comment] = await db.select({
          body: issueComments.body,
          authorAgentId: issueComments.authorAgentId,
          origin: issueComments.origin,
        }).from(issueComments)
          .where(and(eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
            eq(issueComments.id, details.commentId), isNull(issueComments.deletedAt))).limit(1);
        bodySnippet = comment?.body;
        if (comment?.origin === "fast_response") {
          commentOrigin = "fast_response";
          if (actorType === "system" && typeof comment.authorAgentId === "string") {
            resolvedCommentAuthorAgentId = comment.authorAgentId;
          }
        }
      }
      // Task titles are checked for secrets when they are written (see
      // task-title-secrets.ts), so only the comment body needs the task's run
      // secret registry here. A failed body check never hides the task name.
      const registeredSafe = bodySnippet
        ? await createRunSecretRedactionRegistry(db).redactForIssueNotification(companyId, issueId, { bodySnippet })
          .catch((err) => {
            logger.warn({ err, companyId, issueId }, "task notification content redaction failed");
            return {};
          })
        : {};
      if (issueTitle || bodySnippet || commentOrigin) {
        const safe = issueTitle || bodySnippet
          ? await redactActivityDetails(db, { issueTitle, ...registeredSafe })
          : null;
        if (issueTitle) issueTitle = typeof safe?.issueTitle === "string" ? safe.issueTitle : null;
        notificationDetails = activityToastDetails(payload.action, {
          ...details,
          bodySnippet: safe?.bodySnippet,
          origin: commentOrigin,
        });
      }
      commentAuthorAgentId = resolvedCommentAuthorAgentId;
    } catch (err) {
      issueTitle = null;
      commentAuthorAgentId = null;
      logger.warn({ err, companyId, issueId }, "task notification content redaction failed");
    }
  }
  const effectiveActorType = commentAuthorAgentId ? "agent" : actorType;
  const effectiveActorId = commentAuthorAgentId ?? actorId;
  const identity = {
    actorType: effectiveActorType,
    actorId: effectiveActorId,
    ...(issueId ? {
      issueIdentifier, issueTitle, notificationDetails, ...(chatTaskPanelsUnchanged ? { chatTaskPanelsUnchanged: true } : {}),
      ...(conversationProjectId ? { conversationProjectId } : {}),
    } : {}),
  };
  if (!effectiveActorId) return identity;

  if (effectiveActorType === "agent") {
    try {
      const [agent] = await db
        .select({ name: agents.name, appearance: agents.appearance })
        .from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.id, effectiveActorId)))
        .limit(1);
      return { ...identity, actorName: agent?.name, actorAppearance: agent?.appearance };
    } catch (err) {
      logger.warn({ err, companyId, issueId, actorId: effectiveActorId }, "agent toast profile lookup failed");
      return identity;
    }
  }
  if (effectiveActorType === "user") {
    try {
      const [user] = await db
        .select({ name: authUsers.name, image: authUsers.image })
        .from(companyMemberships)
        .innerJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
        .where(and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, effectiveActorId),
          eq(companyMemberships.status, "active"),
        ))
        .limit(1);
      return { ...identity, actorName: user?.name, actorImage: user?.image };
    } catch (err) {
      logger.warn({ err, companyId, issueId, actorId: effectiveActorId }, "user toast profile lookup failed");
      return identity;
    }
  }
  return identity;
}

export function createActivityToastIdentity(db: Db) {
  const identities = new WeakMap<LiveEvent, Promise<Awaited<ReturnType<typeof activityToastIdentity>>>>();
  return (event: LiveEvent) => {
    let identity = identities.get(event);
    if (!identity) {
      identity = activityToastIdentity(db, event.companyId, event.payload);
      identities.set(event, identity);
    }
    return identity;
  };
}
