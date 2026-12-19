import { and, eq, isNull } from "drizzle-orm";
import { issues, issueThreadInteractions } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { resolvePendingReviewInteractionRestriction } from "./issue-review-policy.js";
import { issueReadSqlCondition } from "./authorization.js";
import { issueThreadInteractionAttentionAgentAllowed } from "./issue-thread-interaction-resolution.js";

/** A pending card is permission to answer that card only. Re-read it at each dispatch boundary. */
export async function pendingInteractionWake(db: Parameters<typeof issueReadSqlCondition>[0], input: {
  companyId: string;
  issueId: string;
  agentId: string;
  context: Record<string, unknown> | null;
}): Promise<"verified" | "stale" | null> {
  const { companyId, issueId, agentId, context } = input;
  if (context?.wakeReason !== "interaction_pending") return null;
  if (context.source !== "issue.interaction.created" || context.issueId !== issueId ||
      typeof context.interactionId !== "string" || !isUuidLike(context.interactionId) ||
      typeof context.interactionKind !== "string" || context.interactionStatus != null) return "stale";

  const readable = await issueReadSqlCondition(db, { type: "agent", companyId, agentId });
  const [row] = await db.select({
    card: issueThreadInteractions,
    issue: {
      id: issues.id,
      companyId: issues.companyId,
      status: issues.status,
      reviewPolicy: issues.reviewPolicy,
      createdByAgentId: issues.createdByAgentId,
      createdByUserId: issues.createdByUserId,
    },
  })
    .from(issueThreadInteractions)
    .innerJoin(issues, and(eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, companyId)))
    .where(and(
      eq(issueThreadInteractions.companyId, companyId),
      eq(issueThreadInteractions.issueId, issueId),
      eq(issueThreadInteractions.id, context.interactionId),
      eq(issueThreadInteractions.kind, context.interactionKind),
      eq(issueThreadInteractions.addresseeAgentId, agentId),
      eq(issueThreadInteractions.status, "pending"),
      isNull(issueThreadInteractions.resolvedAt),
      isNull(issueThreadInteractions.dismissedAt),
      readable,
    )).limit(1);
  if (!row) return "stale";
  const { card, issue } = row;
  const review = await resolvePendingReviewInteractionRestriction(db, issue, card);
  return issueThreadInteractionAttentionAgentAllowed({
    agentId,
    interaction: card,
    additionalRestriction: review?.restriction,
    governedAction: card.kind === "request_confirmation" && card.payload != null && "toolAction" in card.payload,
  }) ? "verified" : "stale";
}
