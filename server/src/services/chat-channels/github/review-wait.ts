import { createHash } from "node:crypto";
import { HttpError } from "../../../errors.js";
import { chatRunSourceMessageId, chatRunSourceMessageIds } from "../run-origin.js";
import { and, desc, eq, sql, type SQLWrapper } from "drizzle-orm";
import {
  chatActions,
  chatConversations,
  chatEndpointResources,
  chatEndpoints,
  chatGitHubReviews,
  chatMessageLinks,
  heartbeatRuns,
  toolConnections,
  type Db,
} from "@paperclipai/db";

export async function hasPublishedGitHubReview(db: Db, binding: {
  companyId: string;
  issueId: string;
  runId: string;
}): Promise<boolean> {
  const [publication] = await db.select({ id: chatActions.id })
    .from(chatGitHubReviews)
    .innerJoin(chatActions, and(
      eq(chatActions.companyId, binding.companyId),
      eq(chatActions.endpointId, chatGitHubReviews.endpointId),
      sql`${chatActions.kind} = 'github_review_publication'`,
      sql`${chatActions.status} = 'processed'`,
      eq(chatActions.providerActionId, publicationActionIdSql(chatGitHubReviews.issueId, chatGitHubReviews.id)),
    ))
    .where(and(
      eq(chatGitHubReviews.companyId, binding.companyId),
      eq(chatGitHubReviews.issueId, binding.issueId),
      eq(chatGitHubReviews.runId, binding.runId),
      sql`${chatGitHubReviews.state} = 'completed'`,
    ))
    .limit(1);
  return !!publication;
}

type WaitRun = Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "agentId" | "responsibleUserId" | "activeIdentityContextId" | "nativeIssueId" | "issueId" | "contextSnapshot">;

/** The columns of one inherited review. The single read and the batch read
 * select the same columns. */
function inheritedReviewFields(reviews: typeof chatGitHubReviews) {
  return {
    id: reviews.id, endpointId: reviews.endpointId,
    state: reviews.state, repository: reviews.repository,
    repositoryId: reviews.repositoryId, headSha: reviews.headSha,
    reviewedCommit: sql<unknown>`${reviews.assessment}->'reviewedCommit'`, reviewRunId: reviews.runId,
    connectionEnabled: toolConnections.enabled, connectionStatus: toolConnections.status,
    reviewAgentId: heartbeatRuns.agentId, reviewCompanyId: heartbeatRuns.companyId,
    resourceRepository: chatEndpointResources.providerResourceId,
    resourceRepositoryId: sql<string | null>`${chatEndpointResources.metadata}->>'providerRepositoryId'`,
    pullNumber: reviews.pullNumber, thread: chatConversations.externalThreadId,
  };
}

const inheritedReviewQueries = new WeakMap<Db, ReturnType<typeof prepareInheritedReviewQuery>>();

function prepareInheritedReviewQuery(db: Db) {
  return db.select(inheritedReviewFields(chatGitHubReviews)).from(chatMessageLinks)
    .innerJoin(chatConversations, and(eq(chatConversations.id, chatMessageLinks.conversationId),
      eq(chatConversations.endpointId, chatMessageLinks.endpointId),
      eq(chatConversations.companyId, sql.placeholder("companyId")), eq(chatConversations.issueId, sql.placeholder("issueId"))))
    .innerJoin(chatEndpoints, and(eq(chatEndpoints.id, chatConversations.endpointId),
      eq(chatEndpoints.companyId, sql.placeholder("companyId")), sql`${chatEndpoints.provider} = 'github'`,
      eq(chatEndpoints.assignedAgentId, sql.placeholder("agentId"))))
    .leftJoin(toolConnections, and(eq(toolConnections.id, chatEndpoints.connectionId),
      eq(toolConnections.companyId, sql.placeholder("companyId"))))
    .innerJoin(chatEndpointResources, and(eq(chatEndpointResources.id, chatConversations.resourceId),
      eq(chatEndpointResources.companyId, sql.placeholder("companyId")), eq(chatEndpointResources.endpointId, chatEndpoints.id)))
    .innerJoin(chatGitHubReviews, and(eq(chatGitHubReviews.endpointId, chatEndpoints.id),
      eq(chatGitHubReviews.companyId, sql.placeholder("companyId")), eq(chatGitHubReviews.issueId, sql.placeholder("issueId"))))
    .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, chatGitHubReviews.runId))
    .where(and(eq(chatMessageLinks.companyId, sql.placeholder("companyId")), eq(chatMessageLinks.commentId, sql.placeholder("commentId")),
      sql`${chatMessageLinks.direction} = 'inbound'`))
    .orderBy(desc(chatGitHubReviews.createdAt), desc(chatGitHubReviews.id)).limit(1)
    .prepare("inherited_github_review_wait");
}

type InheritedReviewRow = Awaited<ReturnType<ReturnType<typeof prepareInheritedReviewQuery>["execute"]>>[number];

function inheritedReviewQuery(db: Db) {
  let query = inheritedReviewQueries.get(db);
  if (!query) {
    query = prepareInheritedReviewQuery(db);
    inheritedReviewQueries.set(db, query);
  }
  return query;
}

type InheritedReviewKey = { commentId: string; issueId: string; agentId: string };

function inheritedReviewKey(key: InheritedReviewKey) {
  return `${key.commentId}:${key.issueId}:${key.agentId}`;
}

type BatchedInheritedReviewRow = InheritedReviewRow & {
  hasPublication: boolean;
};

type RawBatchedInheritedReviewRow = BatchedInheritedReviewRow & {
  keyCommentId: string | null;
  keyIssueId: string | null;
  keyAgentId: string | null;
};

async function readInheritedReviewsForKeys(db: Db, companyId: string, keys: InheritedReviewKey[]) {
  const commentIds: string[] = [];
  const issueIds: string[] = [];
  const agentIds: string[] = [];
  const seenKeys = new Set<string>();
  for (const key of keys) {
    const id = inheritedReviewKey(key);
    if (seenKeys.has(id)) continue;
    seenKeys.add(id);
    commentIds.push(key.commentId);
    issueIds.push(key.issueId);
    agentIds.push(key.agentId);
  }
  const byKey = new Map<string, BatchedInheritedReviewRow>();
  if (!commentIds.length) return byKey;

  const companyIdParam = sql`${sql.param(companyId)}::uuid`;
  const rows = await db.execute(sql`
    with "inherited_github_endpoints" as materialized (
      select
        "chat_endpoints"."id",
        "chat_endpoints"."assigned_agent_id",
        "tool_connections"."enabled",
        "tool_connections"."status"
      from ${chatEndpoints}
      left join ${toolConnections}
        on ("tool_connections"."id" = "chat_endpoints"."connection_id"
          and "tool_connections"."company_id" = ${companyIdParam})
      where ("chat_endpoints"."company_id" = ${companyIdParam}
        and "chat_endpoints"."provider" = 'github')
    ),
    "matched_links" as materialized (
      select
        "chat_message_links"."comment_id",
        "chat_message_links"."conversation_id",
        "inherited_review_key"."issue_id",
        "inherited_github_endpoints"."id" as "endpoint_id",
        "inherited_github_endpoints"."assigned_agent_id",
        "inherited_github_endpoints"."enabled" as "connection_enabled",
        "inherited_github_endpoints"."status" as "connection_status"
      from ${chatMessageLinks}
      inner join unnest(${sql.param(commentIds)}::uuid[], ${sql.param(issueIds)}::uuid[], ${sql.param(agentIds)}::uuid[])
        as "inherited_review_key"("comment_id", "issue_id", "agent_id")
        on "chat_message_links"."comment_id" = "inherited_review_key"."comment_id"
      inner join "inherited_github_endpoints"
        on ("inherited_github_endpoints"."id" = "chat_message_links"."endpoint_id"
          and "inherited_github_endpoints"."assigned_agent_id" = "inherited_review_key"."agent_id")
      where "chat_message_links"."company_id" = ${companyIdParam}
        and "chat_message_links"."direction" = 'inbound'
        and exists (
          select 1 from "inherited_github_endpoints" "ep_guard"
          where "ep_guard"."assigned_agent_id" = "inherited_review_key"."agent_id"
        )
    ),
    "matched_conversations" as materialized (
      select
        "matched_links"."comment_id",
        "chat_conversations"."issue_id",
        "chat_conversations"."resource_id",
        "chat_conversations"."external_thread_id",
        "matched_links"."endpoint_id",
        "matched_links"."assigned_agent_id",
        "matched_links"."connection_enabled",
        "matched_links"."connection_status"
      from "matched_links"
      inner join ${chatConversations}
        on ("chat_conversations"."id" = "matched_links"."conversation_id"
          and "chat_conversations"."endpoint_id" = "matched_links"."endpoint_id"
          and "chat_conversations"."company_id" = ${companyIdParam}
          and "chat_conversations"."issue_id" = "matched_links"."issue_id")
    ),
    "matched_resources" as materialized (
      select
        "chat_endpoint_resources"."id",
        "chat_endpoint_resources"."endpoint_id",
        "chat_endpoint_resources"."provider_resource_id",
        "chat_endpoint_resources"."metadata"->>'providerRepositoryId' as "resource_repository_id"
      from (
        select distinct "resource_id", "endpoint_id"
        from "matched_conversations"
      ) "needed_resources"
      inner join ${chatEndpointResources}
        on ("chat_endpoint_resources"."id" = "needed_resources"."resource_id"
          and "chat_endpoint_resources"."company_id" = ${companyIdParam}
          and "chat_endpoint_resources"."endpoint_id" = "needed_resources"."endpoint_id")
    )
    select distinct on (
      "matched_conversations"."comment_id",
      "matched_conversations"."issue_id",
      "matched_conversations"."assigned_agent_id"
    )
      "latest_github_review"."id" as "id",
      "latest_github_review"."endpoint_id" as "endpointId",
      "latest_github_review"."state" as "state",
      "latest_github_review"."repository" as "repository",
      "latest_github_review"."repository_id" as "repositoryId",
      "latest_github_review"."head_sha" as "headSha",
      "reviewed_commit_extract"."reviewed_commit" as "reviewedCommit",
      "latest_github_review"."run_id" as "reviewRunId",
      "matched_conversations"."connection_enabled" as "connectionEnabled",
      "matched_conversations"."connection_status" as "connectionStatus",
      "heartbeat_runs"."agent_id" as "reviewAgentId",
      "heartbeat_runs"."company_id" as "reviewCompanyId",
      "matched_resources"."provider_resource_id" as "resourceRepository",
      "matched_resources"."resource_repository_id" as "resourceRepositoryId",
      "latest_github_review"."pull_number" as "pullNumber",
      "matched_conversations"."external_thread_id" as "thread",
      case
        when "reviewed_commit_extract"."reviewed_commit" is not null
          and "reviewed_commit_extract"."reviewed_commit" = to_jsonb("latest_github_review"."head_sha")
        then exists (
          select 1 from ${chatActions}
          where "chat_actions"."company_id" = ${companyIdParam}
            and "chat_actions"."endpoint_id" = "latest_github_review"."endpoint_id"
            and "chat_actions"."kind" = 'github_review_publication'
            and "chat_actions"."status" = 'processed'
            and "chat_actions"."provider_action_id" = 'github_publication:' || "matched_conversations"."issue_id"::text || ':assessment:' ||
              encode(sha256(('"' || "latest_github_review"."id"::text || '"')::bytea), 'hex')
        )
        else false
      end as "hasPublication",
      "matched_conversations"."comment_id" as "keyCommentId",
      "matched_conversations"."issue_id" as "keyIssueId",
      "matched_conversations"."assigned_agent_id" as "keyAgentId"
    from "matched_conversations"
    inner join "matched_resources"
      on ("matched_resources"."id" = "matched_conversations"."resource_id"
        and "matched_resources"."endpoint_id" = "matched_conversations"."endpoint_id")
    cross join lateral (
      select
        "id",
        "endpoint_id",
        "state",
        "repository",
        "repository_id",
        "head_sha",
        "assessment",
        "run_id",
        "pull_number",
        "created_at"
      from ${chatGitHubReviews}
      where ("chat_github_reviews"."company_id" = ${companyIdParam}
        and "chat_github_reviews"."endpoint_id" = "matched_conversations"."endpoint_id"
        and "chat_github_reviews"."issue_id" = "matched_conversations"."issue_id")
      order by "chat_github_reviews"."created_at" desc, "chat_github_reviews"."id" desc
      limit 1
    ) "latest_github_review"
    left join ${heartbeatRuns}
      on "heartbeat_runs"."id" = case
        when "latest_github_review"."state" = 'completed'
          and "matched_conversations"."connection_enabled"
          and "matched_conversations"."connection_status" = 'active'
          and lower("matched_resources"."provider_resource_id") = lower("latest_github_review"."repository")
          and "matched_resources"."resource_repository_id" = "latest_github_review"."repository_id"
          and lower("matched_conversations"."external_thread_id") = lower('github:' || "latest_github_review"."repository" || ':' || "latest_github_review"."pull_number"::text)
        then "latest_github_review"."run_id"
      end
    cross join lateral (
      select case
        when "heartbeat_runs"."company_id" = ${companyIdParam}
          and "heartbeat_runs"."agent_id" = "matched_conversations"."assigned_agent_id"
        then "latest_github_review"."assessment"->'reviewedCommit'
        else null::jsonb
      end as "reviewed_commit"
      offset 0
    ) "reviewed_commit_extract"
    order by
      "matched_conversations"."comment_id",
      "matched_conversations"."issue_id",
      "matched_conversations"."assigned_agent_id",
      "latest_github_review"."created_at" desc,
      "latest_github_review"."id" desc
  `) as unknown as RawBatchedInheritedReviewRow[];

  for (const { keyCommentId, keyIssueId, keyAgentId, ...review } of rows) {
    if (keyCommentId && keyIssueId && keyAgentId) {
      byKey.set(inheritedReviewKey({ commentId: keyCommentId, issueId: keyIssueId, agentId: keyAgentId }), review);
    }
  }
  return byKey;
}

function publicationActionId(issueId: string, reviewId: string) {
  return `github_publication:${issueId}:assessment:${createHash("sha256").update(JSON.stringify(reviewId)).digest("hex")}`;
}

/** SQL equivalent of `publicationActionId` for UUID columns; keep both helpers
 * in sync if the publication action key format changes. */
function publicationActionIdSql(issueId: SQLWrapper, reviewId: SQLWrapper) {
  return sql<string>`'github_publication:' || ${issueId}::text || ':assessment:' ||
    encode(sha256(('"' || ${reviewId}::text || '"')::bytea), 'hex')`;
}

/** The accepted GitHub source comment of the run. A changed requester lineage
 * revokes the inherited wait. */
async function inheritedSourceComment(db: Db, run: WaitRun): Promise<{ kind: "revoked" } | { commentId: string } | null> {
  if (!run.activeIdentityContextId || !run.nativeIssueId) return null;
  let commentId: string | null;
  try {
    commentId = await chatRunSourceMessageId(db, run, { provider: "github" });
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) return { kind: "revoked" };
    throw error;
  }
  return commentId ? { commentId } : null;
}

/** `inheritedSourceComment` for the runs of one pass via the shared recursive
 * provenance reader in `run-origin.ts`. */
async function inheritedSourceComments(db: Db, runs: WaitRun[]) {
  const active = runs.flatMap((run, index) => run.activeIdentityContextId && run.nativeIssueId ? [{ index, run }] : []);
  const checked = await chatRunSourceMessageIds(db, active.map(entry => entry.run), { provider: "github" });
  const results: Array<Awaited<ReturnType<typeof inheritedSourceComment>>> = new Array(runs.length).fill(null);
  active.forEach((entry, position) => {
    const result = checked[position]!;
    if ("forbidden" in result) results[entry.index] = { kind: "revoked" };
    else if (result.messageId) results[entry.index] = { commentId: result.messageId };
  });
  return results;
}

function inheritedReviewRevoked(run: WaitRun, review: InheritedReviewRow) {
  return !review.connectionEnabled || review.connectionStatus !== "active" || review.state !== "completed" ||
    review.reviewCompanyId !== run.companyId || review.reviewAgentId !== run.agentId ||
    review.reviewedCommit !== review.headSha ||
    review.resourceRepository.toLowerCase() !== review.repository.toLowerCase() ||
    review.resourceRepositoryId !== review.repositoryId ||
    review.thread.toLowerCase() !== `github:${review.repository}:${review.pullNumber}`.toLowerCase();
}

function publishedInheritedWait(run: WaitRun, commentId: string, review: InheritedReviewRow) {
  // The caller must still verify live task ownership, destination and principal
  // policy. This normalized source is used only by the passive-wait boundary.
  return { kind: "published" as const, endpointId: review.endpointId, reviewId: review.id, reviewRunId: review.reviewRunId,
    headSha: review.headSha, context: {
    source: "chat:github", paperclipHarnessCheckedOut: true,
    wakeCommentId: commentId, wakeCommentIds: [commentId],
    paperclipWake: { checkedOutByHarness: true, externalChatProvider: "github",
      issue: { id: run.nativeIssueId }, commentIds: [commentId] },
  } };
}

export type InheritedGitHubReviewWait = { kind: "revoked" } | ReturnType<typeof publishedInheritedWait> | null;

/** Passive review waits inherit the same accepted requester lineage as GitHub
 * tools. This is not a grant to publish, run a monitor, or reuse attachments. */
export async function readInheritedGitHubReviewWait(db: Db, run: WaitRun): Promise<InheritedGitHubReviewWait> {
  const source = await inheritedSourceComment(db, run);
  if (!source || !("commentId" in source)) return source;
  const { commentId } = source;
  const [review] = await inheritedReviewQuery(db).execute({
    companyId: run.companyId, issueId: run.nativeIssueId, agentId: run.agentId, commentId,
  });
  // A newer unreviewed head cannot inherit the prior head's publication.
  if (!review) return null;
  if (inheritedReviewRevoked(run, review)) return { kind: "revoked" };
  const [publication] = await db.select({ id: chatActions.id }).from(chatActions).where(and(
    eq(chatActions.companyId, run.companyId), eq(chatActions.endpointId, review.endpointId),
    sql`${chatActions.kind} = 'github_review_publication'`, sql`${chatActions.status} = 'processed'`,
    eq(chatActions.providerActionId, publicationActionId(run.nativeIssueId!, review.id)),
  )).limit(1);
  if (!publication) return { kind: "revoked" };
  return publishedInheritedWait(run, commentId, review);
}

/** `readInheritedGitHubReviewWait` for the runs of one read-only pass, such
 * as the waits of an issue page. Each run gets the same result as a separate
 * call. The source lineage is still checked for each run, with the same
 * decision. All lineage walks share one recursive statement, and the reviews
 * and publications of one company share one combined statement, so the
 * statement count stays constant regardless of run count or lineage depth. */
export async function readInheritedGitHubReviewWaits(db: Db, runs: WaitRun[]): Promise<InheritedGitHubReviewWait[]> {
  if (runs.length === 0) return [];
  const sources = await inheritedSourceComments(db, runs);
  const results: InheritedGitHubReviewWait[] = sources.map(source => source && !("commentId" in source) ? source : null);
  const byCompany = new Map<string, Array<{ index: number; run: WaitRun; commentId: string }>>();
  runs.forEach((run, index) => {
    const source = sources[index];
    if (!source || !("commentId" in source)) return;
    const entries = byCompany.get(run.companyId) ?? [];
    entries.push({ index, run, commentId: source.commentId });
    byCompany.set(run.companyId, entries);
  });
  await Promise.all([...byCompany.entries()].map(async ([companyId, entries]) => {
    const keyOf = ({ run, commentId }: { run: WaitRun; commentId: string }) =>
      ({ commentId, issueId: run.nativeIssueId!, agentId: run.agentId });
    const reviews = await readInheritedReviewsForKeys(db, companyId, entries.map(keyOf));
    for (const entry of entries) {
      const review = reviews.get(inheritedReviewKey(keyOf(entry)));
      // A newer unreviewed head cannot inherit the prior head's publication.
      if (!review) continue;
      if (inheritedReviewRevoked(entry.run, review) || !review.hasPublication) {
        results[entry.index] = { kind: "revoked" };
        continue;
      }
      results[entry.index] = publishedInheritedWait(entry.run, entry.commentId, review);
    }
  }));
  return results;
}
