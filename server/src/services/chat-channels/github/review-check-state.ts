import { createHash } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { chatActions, chatDeliveries, chatEndpoints, chatEndpointResources,
  chatGitHubConfigurations, chatGitHubReviews, chatMessageLinks, companies,
  heartbeatRuns, type Db } from "@paperclipai/db";
import type { GitHubReviewEventContext } from "@paperclipai/shared";

export function githubPublicationActionKey(issueId: string, operation: string, key: string) {
  const digest = createHash("sha256").update(JSON.stringify(key)).digest("hex");
  return `github_publication:${issueId}:${operation}:${digest}`;
}

export async function publishedGitHubAssessmentForHead(
  db: Db,
  target: {
    companyId: string;
    endpointId: string;
    repositoryId: string;
    pullNumber: number;
    headSha: string;
    issueId?: string;
    excludeRunId?: string;
  },
) {
  const candidates = await db
    .select()
    .from(chatGitHubReviews)
    .where(
      and(
        eq(chatGitHubReviews.companyId, target.companyId),
        eq(chatGitHubReviews.endpointId, target.endpointId),
        eq(chatGitHubReviews.repositoryId, target.repositoryId),
        eq(chatGitHubReviews.pullNumber, target.pullNumber),
        eq(chatGitHubReviews.headSha, target.headSha),
        eq(chatGitHubReviews.state, "completed"),
        isNotNull(chatGitHubReviews.assessment),
        isNotNull(chatGitHubReviews.checkId),
        ...(target.issueId ? [eq(chatGitHubReviews.issueId, target.issueId)] : []),
        ...(target.excludeRunId ? [sql`${chatGitHubReviews.runId} is distinct from ${target.excludeRunId}`] : []),
      ),
    )
    .orderBy(desc(chatGitHubReviews.createdAt))
    .limit(10);
  for (const candidate of candidates) {
    if (!candidate.assessment?.complete || !candidate.checkId) continue;
    // A check ID alone may refer to a lifecycle check published before the
    // assessment. Use the durable receipt of the completed assessment write.
    const [publication] = await db
      .select({ id: chatActions.id })
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, target.companyId),
          eq(chatActions.endpointId, target.endpointId),
          eq(chatActions.kind, "github_review_publication"),
          eq(
            chatActions.providerActionId,
            githubPublicationActionKey(candidate.issueId, "assessment", candidate.id),
          ),
          eq(chatActions.status, "processed"),
        ),
      )
      .limit(1);
    if (publication) return candidate;
  }
  return null;
}

export async function githubReviewCheckState(db: Db, action: typeof chatActions.$inferSelect) {
  const event = action.payload.event as GitHubReviewEventContext;
  const [source] = await db
    .select({
      endpoint: chatEndpoints,
      resource: chatEndpointResources,
      configuration: chatGitHubConfigurations.configuration,
      companyPrefix: companies.issuePrefix,
    })
    .from(chatEndpoints)
    .innerJoin(companies, eq(companies.id, chatEndpoints.companyId))
    .innerJoin(
      chatGitHubConfigurations,
      eq(chatGitHubConfigurations.endpointId, chatEndpoints.id),
    )
    .innerJoin(
      chatEndpointResources,
      eq(chatEndpointResources.endpointId, chatEndpoints.id),
    )
    .where(
      and(
        eq(chatEndpoints.id, action.endpointId),
        eq(chatEndpoints.companyId, action.companyId),
        eq(chatEndpointResources.providerResourceId, event.repository),
      ),
    );
  if (
    !source ||
    !source.configuration.toolsEnabled ||
    !["active", "verifying"].includes(source.endpoint.status) ||
    !source.resource.enabled ||
    source.resource.availability !== "available" ||
    String(source.resource.metadata?.providerRepositoryId) !==
      event.repositoryId ||
    ((source.endpoint.setup as { runtimeGeneration?: number })
      .runtimeGeneration ?? 0) !== action.payload.runtimeGeneration
  ) {
    return { disposition: "connection_changed" as const };
  }
  const [review] = await db
    .select()
    .from(chatGitHubReviews)
    .where(
      and(
        eq(chatGitHubReviews.endpointId, action.endpointId),
        eq(chatGitHubReviews.repositoryId, event.repositoryId),
        eq(chatGitHubReviews.pullNumber, event.pullNumber),
        eq(chatGitHubReviews.headSha, event.headSha),
      ),
    )
    .orderBy(desc(chatGitHubReviews.createdAt))
    .limit(1);
  if (review?.assessment) return { disposition: "assessment_owns_check" as const, reviewId: review.id };
  const isDiscussionCorrection =
    review && (review.event.event === "mention" || review.event.event === "comment");
  if (isDiscussionCorrection) {
    const published = await publishedGitHubAssessmentForHead(db, {
      companyId: action.companyId,
      endpointId: action.endpointId,
      repositoryId: event.repositoryId,
      pullNumber: event.pullNumber,
      headSha: event.headSha,
      issueId: review.issueId,
      excludeRunId: review.runId ?? undefined,
    });
    if (published) return { disposition: "assessment_owns_check" as const, reviewId: published.id };
  }
  let run = review?.runId
    ? (
        await db
          .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, review.runId))
      )[0]
    : undefined;
  if (review && !run) {
    // Read the delivery's few comments first. A join lets the planner walk
    // the agent's whole run history by creation time; a known comment list
    // uses the wake-comment index, and no comment means no run to find.
    const commentIds = [...new Set((await db
      .select({ commentId: chatMessageLinks.commentId })
      .from(chatDeliveries)
      .innerJoin(
        chatMessageLinks,
        eq(chatMessageLinks.deliveryId, chatDeliveries.id),
      )
      .where(
        and(
          eq(chatDeliveries.endpointId, action.endpointId),
          sql`${chatDeliveries.normalizedEvent}->'githubAutomatic'->'context'->>'deliveryId' = ${event.deliveryId}`,
          isNotNull(chatMessageLinks.commentId),
        ),
      )).map(link => link.commentId!))];
    if (commentIds.length) {
      [run] = await db
        .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, action.companyId),
            eq(heartbeatRuns.agentId, source.endpoint.assignedAgentId),
            inArray(sql`${heartbeatRuns.contextSnapshot}->>'wakeCommentId'`, commentIds),
          ),
        )
        .orderBy(desc(heartbeatRuns.createdAt))
        .limit(1);
    }
  }
  const [delivery] = await db
    .select({ state: chatDeliveries.state })
    .from(chatDeliveries)
    .where(
      and(
        eq(chatDeliveries.endpointId, action.endpointId),
        sql`${chatDeliveries.normalizedEvent}->'githubAutomatic'->'context'->>'deliveryId' = ${event.deliveryId}`,
      ),
    )
    .limit(1);
  const admissionEnded =
    !review &&
    (delivery?.state === "filtered" || delivery?.state === "failed");
  const terminal =
    !!run &&
    [
      "succeeded",
      "failed",
      "cancelled",
      "timed_out",
      "interrupted",
    ].includes(run.status);
  const state: (typeof chatGitHubReviews.$inferSelect)["state"] =
    (!action.payload.admitted && !review) || admissionEnded
      ? "manual_required"
      : terminal
        ? run!.status === "succeeded"
          ? "incomplete"
          : "error"
        : run?.status === "running"
          ? "running"
          : "queued";
  // Report both queued and running reviews as `in_progress` on GitHub so the
  // check appears in "In progress checks" with a live timer rather than
  // looking stalled in "Pending checks" alongside unstarted required statuses.
  // Internal `state` still distinguishes `"queued"` from `"running"`.
  const status =
    state === "running" || state === "queued"
      ? "in_progress"
      : "completed";
  return { disposition: "publish" as const, source, review, run, terminal, state, status };
}
