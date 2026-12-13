import { and, eq, inArray, sql } from "drizzle-orm";
import {
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  chatEndpointResources,
  chatGitHubConfigurations,
  chatMessageLinks,
  type Db,
  type heartbeatRuns,
} from "@paperclipai/db";
import { deriveCommentId } from "../../../modules/run-dispatch/index.js";
import { githubChatPrincipalAccess } from "../../chat-github-access.js";
import { githubRunReplyState } from "../../chat-run-publications.js";
import { chatRunSourceMessageId } from "../run-origin.js";

export async function assertGitHubInlineReplyComplete(db: Db, run: typeof heartbeatRuns.$inferSelect, issueId: string) {
  if (run.contextSnapshot?.source !== "chat:github" || run.status !== "running") return;
  const sourceCommentId = deriveCommentId(run.contextSnapshot);
  if (!sourceCommentId || sourceCommentId !== await chatRunSourceMessageId(db, run, {
    provider: "github", allowLegacyWakeComment: true,
  })) return;

  const [source] = await db.select({ endpoint: {
    id: chatEndpoints.id, companyId: chatEndpoints.companyId, provider: chatEndpoints.provider,
    allowUnlinkedPeople: chatEndpoints.allowUnlinkedPeople,
  }, principalId: chatDeliveries.principalId }).from(chatMessageLinks)
    .innerJoin(chatDeliveries, and(eq(chatDeliveries.id, chatMessageLinks.deliveryId),
      eq(chatDeliveries.companyId, chatMessageLinks.companyId), eq(chatDeliveries.endpointId, chatMessageLinks.endpointId),
      eq(chatDeliveries.conversationId, chatMessageLinks.conversationId)))
    .innerJoin(chatConversations, and(eq(chatConversations.id, chatMessageLinks.conversationId),
      eq(chatConversations.companyId, chatMessageLinks.companyId), eq(chatConversations.endpointId, chatMessageLinks.endpointId)))
    .innerJoin(chatEndpoints, and(eq(chatEndpoints.id, chatConversations.endpointId), eq(chatEndpoints.companyId, chatConversations.companyId)))
    .innerJoin(chatEndpointResources, and(eq(chatEndpointResources.id, chatConversations.resourceId),
      eq(chatEndpointResources.companyId, chatConversations.companyId), eq(chatEndpointResources.endpointId, chatEndpoints.id)))
    .innerJoin(chatGitHubConfigurations, and(eq(chatGitHubConfigurations.endpointId, chatEndpoints.id),
      eq(chatGitHubConfigurations.companyId, chatEndpoints.companyId)))
    .where(and(eq(chatMessageLinks.companyId, run.companyId), eq(chatMessageLinks.commentId, sourceCommentId),
      eq(chatMessageLinks.direction, "inbound"), eq(chatConversations.issueId, issueId),
      eq(chatEndpoints.provider, "github"), eq(chatEndpoints.assignedAgentId, run.agentId),
      inArray(chatEndpoints.status, ["active", "verifying"]), eq(chatEndpointResources.enabled, true),
      eq(chatEndpointResources.availability, "available"),
      sql`${chatGitHubConfigurations.configuration}->>'toolsEnabled' = 'true'`,
      sql`${chatConversations.externalThreadId} ~ '^github:[^:]+:[1-9][0-9]*:rc:[1-9][0-9]*$'`,
      eq(chatDeliveries.state, "processed"),
      sql`${chatDeliveries.normalizedEvent}->'githubManual'->>'event' in ('comment', 'mention')`,
      sql`not (${chatDeliveries.normalizedEvent} ?| array['githubAutomatic', 'githubIssue'])`)).limit(1);
  if (!source?.principalId || !(await githubChatPrincipalAccess(db, source.endpoint, source.principalId))?.allowed) return;

  const reply = await githubRunReplyState(db, { companyId: run.companyId, issueId, runId: run.id,
    endpointId: source.endpoint.id, sourceCommentId, requireThreadReply: true });
  if (reply === "unsettled") {
    throw new Error("The reply to this inline GitHub thread has no confirmed publication receipt yet. Reconcile the existing publication with its original idempotency key before reporting done.");
  }
  if (reply === "none") {
    throw new Error("Publish a reply in the original inline GitHub thread with the assigned GitHub comment tool before reporting done. You can reply after the pull request closes or merges. For ordinary discussion, skip a fresh assessment. If publication is blocked, report the actual blocker.");
  }
}
