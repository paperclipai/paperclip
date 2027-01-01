import { createHash } from "node:crypto";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { chatActions, chatDeliveries, chatEndpoints, chatEndpointResources,
  chatGitHubConfigurations, chatGitHubReviews, chatMessageLinks, companies,
  heartbeatRuns, type Db } from "@paperclipai/db";
import type { GitHubReviewEventContext } from "@paperclipai/shared";
import { preparedStatement, preparedStatements } from "../../prepared-statements.js";

type PublishedAssessmentShape = "base" | "issue" | "exclude" | "issue_exclude";

const publishedAssessmentCandidatesStatements = preparedStatements((db, shape: PublishedAssessmentShape) =>
  db
    .select()
    .from(chatGitHubReviews)
    .where(
      and(
        eq(chatGitHubReviews.companyId, sql.placeholder("companyId")),
        eq(chatGitHubReviews.endpointId, sql.placeholder("endpointId")),
        eq(chatGitHubReviews.repositoryId, sql.placeholder("repositoryId")),
        eq(chatGitHubReviews.pullNumber, sql.placeholder("pullNumber")),
        eq(chatGitHubReviews.headSha, sql.placeholder("headSha")),
        sql`${chatGitHubReviews.state} = 'completed'`,
        isNotNull(chatGitHubReviews.assessment),
        isNotNull(chatGitHubReviews.checkId),
        ...(shape === "issue" || shape === "issue_exclude"
          ? [eq(chatGitHubReviews.issueId, sql.placeholder("issueId"))]
          : []),
        ...(shape === "exclude" || shape === "issue_exclude"
          ? [sql`${chatGitHubReviews.runId} is distinct from ${sql.placeholder("excludeRunId")}`]
          : []),
      ),
    )
    .orderBy(desc(chatGitHubReviews.createdAt))
    .limit(10)
    .prepare(`github_review_check_published_candidates_${shape}`),
);

const assessmentPublicationStatement = preparedStatement((db) =>
  db
    .select({ id: chatActions.id })
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, sql.placeholder("companyId")),
        eq(chatActions.endpointId, sql.placeholder("endpointId")),
        sql`${chatActions.kind} = 'github_review_publication'`,
        eq(chatActions.providerActionId, sql.placeholder("providerActionId")),
        sql`${chatActions.status} = 'processed'`,
      ),
    )
    .limit(1)
    .prepare("github_review_check_assessment_publication"),
);

const reviewCheckSourceStatement = preparedStatement((db) =>
  db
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
        eq(chatEndpoints.id, sql.placeholder("endpointId")),
        eq(chatEndpoints.companyId, sql.placeholder("companyId")),
        eq(chatEndpointResources.providerResourceId, sql.placeholder("repository")),
      ),
    )
    .prepare("github_review_check_source"),
);

const latestReviewStatement = preparedStatement((db) =>
  db
    .select()
    .from(chatGitHubReviews)
    .where(
      and(
        eq(chatGitHubReviews.endpointId, sql.placeholder("endpointId")),
        eq(chatGitHubReviews.repositoryId, sql.placeholder("repositoryId")),
        eq(chatGitHubReviews.pullNumber, sql.placeholder("pullNumber")),
        eq(chatGitHubReviews.headSha, sql.placeholder("headSha")),
      ),
    )
    .orderBy(desc(chatGitHubReviews.createdAt))
    .limit(1)
    .prepare("github_review_check_latest_review"),
);

const runByIdStatement = preparedStatement((db) =>
  db
    .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, sql.placeholder("runId")))
    .prepare("github_review_check_run_by_id"),
);

const deliveryCommentsStatement = preparedStatement((db) =>
  db
    .select({ commentId: chatMessageLinks.commentId })
    .from(chatDeliveries)
    .innerJoin(
      chatMessageLinks,
      eq(chatMessageLinks.deliveryId, chatDeliveries.id),
    )
    .where(
      and(
        eq(chatDeliveries.endpointId, sql.placeholder("endpointId")),
        sql`${chatDeliveries.normalizedEvent}->'githubAutomatic'->'context'->>'deliveryId' = ${sql.placeholder("deliveryId")}`,
        isNotNull(chatMessageLinks.commentId),
      ),
    )
    .prepare("github_review_check_delivery_comments"),
);

const wakeCommentRunStatement = preparedStatement((db) =>
  db
    .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
        eq(heartbeatRuns.agentId, sql.placeholder("agentId")),
        sql`(${heartbeatRuns.contextSnapshot}->>'wakeCommentId') = any(${sql.placeholder("commentIds")}::text[])`,
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt))
    .limit(1)
    .prepare("github_review_check_wake_comment_run"),
);

const deliveryStateStatement = preparedStatement((db) =>
  db
    .select({ state: chatDeliveries.state })
    .from(chatDeliveries)
    .where(
      and(
        eq(chatDeliveries.endpointId, sql.placeholder("endpointId")),
        sql`${chatDeliveries.normalizedEvent}->'githubAutomatic'->'context'->>'deliveryId' = ${sql.placeholder("deliveryId")}`,
      ),
    )
    .limit(1)
    .prepare("github_review_check_delivery_state"),
);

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
  const shape: PublishedAssessmentShape =
    target.issueId && target.excludeRunId
      ? "issue_exclude"
      : target.issueId
        ? "issue"
        : target.excludeRunId
          ? "exclude"
          : "base";
  const candidates = await publishedAssessmentCandidatesStatements(db, shape).execute({
    companyId: target.companyId,
    endpointId: target.endpointId,
    repositoryId: target.repositoryId,
    pullNumber: target.pullNumber,
    headSha: target.headSha,
    ...(target.issueId ? { issueId: target.issueId } : {}),
    ...(target.excludeRunId ? { excludeRunId: target.excludeRunId } : {}),
  });
  for (const candidate of candidates) {
    if (!candidate.assessment?.complete || !candidate.checkId) continue;
    // A check ID alone may refer to a lifecycle check published before the
    // assessment. Use the durable receipt of the completed assessment write.
    const [publication] = await assessmentPublicationStatement(db).execute({
      companyId: target.companyId,
      endpointId: target.endpointId,
      providerActionId: githubPublicationActionKey(candidate.issueId, "assessment", candidate.id),
    });
    if (publication) return candidate;
  }
  return null;
}

export async function githubReviewCheckState(db: Db, action: typeof chatActions.$inferSelect) {
  const event = action.payload.event as GitHubReviewEventContext;
  const [source] = await reviewCheckSourceStatement(db).execute({
    endpointId: action.endpointId,
    companyId: action.companyId,
    repository: event.repository,
  });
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
  const [review] = await latestReviewStatement(db).execute({
    endpointId: action.endpointId,
    repositoryId: event.repositoryId,
    pullNumber: event.pullNumber,
    headSha: event.headSha,
  });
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
    ? (await runByIdStatement(db).execute({ runId: review.runId }))[0]
    : undefined;
  if (review && !run) {
    // Read the delivery's few comments first. A join lets the planner walk
    // the agent's whole run history by creation time; a known comment list
    // uses the wake-comment index, and no comment means no run to find.
    const commentIds = [...new Set((await deliveryCommentsStatement(db).execute({
      endpointId: action.endpointId,
      deliveryId: event.deliveryId,
    })).map(link => link.commentId!))];
    if (commentIds.length) {
      [run] = await wakeCommentRunStatement(db).execute({
        companyId: action.companyId,
        agentId: source.endpoint.assignedAgentId,
        commentIds,
      });
    }
  }
  // `delivery.state` only affects `admissionEnded`, which is only evaluated
  // when no review exists yet and the action was admitted (otherwise `state`
  // is already `manual_required` or driven by `review`/`run`).
  const delivery = !review && action.payload.admitted
    ? (await deliveryStateStatement(db).execute({
        endpointId: action.endpointId,
        deliveryId: event.deliveryId,
      }))[0]
    : undefined;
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
