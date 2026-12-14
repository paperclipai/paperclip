import { createHash } from "node:crypto";
import { HttpError } from "../../../errors.js";
import { chatRunSourceMessageId, chatRunSourceMessageIds } from "../run-origin.js";
import { and, desc, eq, or, sql, type SQLWrapper } from "drizzle-orm";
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
  const reviews = await db.select({ id: chatGitHubReviews.id, endpointId: chatGitHubReviews.endpointId })
    .from(chatGitHubReviews)
    .where(and(
      eq(chatGitHubReviews.companyId, binding.companyId),
      eq(chatGitHubReviews.issueId, binding.issueId),
      eq(chatGitHubReviews.runId, binding.runId),
      eq(chatGitHubReviews.state, "completed"),
    ));
  if (!reviews.length) return false;
  const [publication] = await db.select({ id: chatActions.id }).from(chatActions).where(and(
    eq(chatActions.companyId, binding.companyId),
    or(...reviews.map(review => and(
      eq(chatActions.endpointId, review.endpointId),
      eq(chatActions.providerActionId, publicationActionId(binding.issueId, review.id)),
    ))),
    eq(chatActions.kind, "github_review_publication"),
    eq(chatActions.status, "processed"),
  )).limit(1);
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

// Keep `assessment` as a raw column inside the `ORDER BY ... LIMIT 1` lateral
// subquery so PostgreSQL carries only the TOAST pointer through `Sort` and
// detoasts `assessment->'reviewedCommit'` in the outer SELECT only for the
// single newest review per key, never for discarded older reviews.
const latestReviewColumns = {
  id: chatGitHubReviews.id, endpointId: chatGitHubReviews.endpointId,
  state: chatGitHubReviews.state, repository: chatGitHubReviews.repository,
  repositoryId: chatGitHubReviews.repositoryId, headSha: chatGitHubReviews.headSha,
  assessment: chatGitHubReviews.assessment,
  runId: chatGitHubReviews.runId,
  pullNumber: chatGitHubReviews.pullNumber, createdAt: chatGitHubReviews.createdAt,
};

function latestGitHubReviewSubquery(db: Db, companyId: string, endpointId: SQLWrapper) {
  return db.select(latestReviewColumns).from(chatGitHubReviews)
    .where(and(eq(chatGitHubReviews.companyId, companyId),
      eq(chatGitHubReviews.endpointId, endpointId),
      eq(chatGitHubReviews.issueId, chatConversations.issueId)))
    .orderBy(desc(chatGitHubReviews.createdAt), desc(chatGitHubReviews.id)).limit(1)
    .as("latest_github_review");
}

const inheritedReviewQueries = new WeakMap<Db, ReturnType<typeof prepareInheritedReviewQuery>>();

function prepareInheritedReviewQuery(db: Db) {
  return db.select(inheritedReviewFields(chatGitHubReviews)).from(chatMessageLinks)
    .innerJoin(chatConversations, and(eq(chatConversations.id, chatMessageLinks.conversationId),
      eq(chatConversations.endpointId, chatMessageLinks.endpointId),
      eq(chatConversations.companyId, sql.placeholder("companyId")), eq(chatConversations.issueId, sql.placeholder("issueId"))))
    .innerJoin(chatEndpoints, and(eq(chatEndpoints.id, chatConversations.endpointId),
      eq(chatEndpoints.companyId, sql.placeholder("companyId")), eq(chatEndpoints.provider, "github"),
      eq(chatEndpoints.assignedAgentId, sql.placeholder("agentId"))))
    .leftJoin(toolConnections, and(eq(toolConnections.id, chatEndpoints.connectionId),
      eq(toolConnections.companyId, sql.placeholder("companyId"))))
    .innerJoin(chatEndpointResources, and(eq(chatEndpointResources.id, chatConversations.resourceId),
      eq(chatEndpointResources.companyId, sql.placeholder("companyId")), eq(chatEndpointResources.endpointId, chatEndpoints.id)))
    .innerJoin(chatGitHubReviews, and(eq(chatGitHubReviews.endpointId, chatEndpoints.id),
      eq(chatGitHubReviews.companyId, sql.placeholder("companyId")), eq(chatGitHubReviews.issueId, sql.placeholder("issueId"))))
    .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, chatGitHubReviews.runId))
    .where(and(eq(chatMessageLinks.companyId, sql.placeholder("companyId")), eq(chatMessageLinks.commentId, sql.placeholder("commentId")),
      eq(chatMessageLinks.direction, "inbound")))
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

const requestedReviewKey = sql.identifier("inherited_review_key");
const requestedKeyCommentId = sql`${requestedReviewKey}."comment_id"`;
const requestedKeyIssueId = sql`${requestedReviewKey}."issue_id"`;
const requestedKeyAgentId = sql`${requestedReviewKey}."agent_id"`;

type BatchedInheritedReviewRow = InheritedReviewRow & {
  hasPublication: boolean;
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

  // Resolve this company's GitHub endpoints and their tool connections once
  // rather than probing `tool_connections` per matched comment.
  const githubEndpoints = db.$with("inherited_github_endpoints").as(
    db.select({
      id: chatEndpoints.id,
      assignedAgentId: chatEndpoints.assignedAgentId,
      connectionEnabled: toolConnections.enabled,
      connectionStatus: toolConnections.status,
    })
      .from(chatEndpoints)
      .leftJoin(toolConnections, and(
        eq(toolConnections.id, chatEndpoints.connectionId),
        eq(toolConnections.companyId, companyId),
      ))
      .where(and(
        eq(chatEndpoints.companyId, companyId),
        sql`${chatEndpoints.provider} = 'github'`,
      ))
      .offset(0),
  );

  const latestReview = latestGitHubReviewSubquery(db, companyId, githubEndpoints.id);

  // Fold the `chat_actions` publication check into the same statement via
  // `chat_actions_provider_action_uq (endpoint_id, provider_action_id)` and
  // guard it behind `state = 'completed'` so non-completed reviews skip it.
  const hasPublication = sql<boolean>`case
    when ${latestReview.state} = 'completed' then exists (
      select 1 from ${chatActions}
      where ${chatActions.companyId} = ${companyId}
        and ${chatActions.endpointId} = ${latestReview.endpointId}
        and ${chatActions.kind} = 'github_review_publication'
        and ${chatActions.status} = 'processed'
        and ${chatActions.providerActionId} = ${publicationActionIdSql(chatConversations.issueId, latestReview.id)}
    )
    else false
  end`;

  const rows = await db
    .with(githubEndpoints)
    .selectDistinctOn([chatMessageLinks.commentId, chatConversations.issueId, githubEndpoints.assignedAgentId], {
      id: latestReview.id,
      endpointId: latestReview.endpointId,
      state: latestReview.state,
      repository: latestReview.repository,
      repositoryId: latestReview.repositoryId,
      headSha: latestReview.headSha,
      reviewedCommit: sql<unknown>`${latestReview.assessment}->'reviewedCommit'`,
      reviewRunId: latestReview.runId,
      connectionEnabled: githubEndpoints.connectionEnabled,
      connectionStatus: githubEndpoints.connectionStatus,
      reviewAgentId: heartbeatRuns.agentId,
      reviewCompanyId: heartbeatRuns.companyId,
      resourceRepository: chatEndpointResources.providerResourceId,
      resourceRepositoryId: sql<string | null>`${chatEndpointResources.metadata}->>'providerRepositoryId'`,
      pullNumber: latestReview.pullNumber,
      thread: chatConversations.externalThreadId,
      hasPublication,
      keyCommentId: chatMessageLinks.commentId,
      keyIssueId: chatConversations.issueId,
      keyAgentId: githubEndpoints.assignedAgentId,
    })
    .from(chatMessageLinks)
    .innerJoin(sql`unnest(${sql.param(commentIds)}::uuid[], ${sql.param(issueIds)}::uuid[], ${sql.param(agentIds)}::uuid[]) as ${requestedReviewKey}("comment_id", "issue_id", "agent_id")`,
      eq(chatMessageLinks.commentId, requestedKeyCommentId))
    .innerJoin(chatConversations, and(
      eq(chatConversations.id, chatMessageLinks.conversationId),
      eq(chatConversations.endpointId, chatMessageLinks.endpointId),
      eq(chatConversations.companyId, companyId),
      eq(chatConversations.issueId, requestedKeyIssueId),
    ))
    .innerJoin(githubEndpoints, and(
      eq(githubEndpoints.id, chatConversations.endpointId),
      eq(githubEndpoints.assignedAgentId, requestedKeyAgentId),
    ))
    .innerJoin(chatEndpointResources, and(
      eq(chatEndpointResources.id, chatConversations.resourceId),
      eq(chatEndpointResources.companyId, companyId),
      eq(chatEndpointResources.endpointId, githubEndpoints.id),
    ))
    .crossJoinLateral(latestReview)
    .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, latestReview.runId))
    .where(and(
      eq(chatMessageLinks.companyId, companyId),
      sql`${chatMessageLinks.direction} = 'inbound'`,
    ))
    .orderBy(
      chatMessageLinks.commentId,
      chatConversations.issueId,
      githubEndpoints.assignedAgentId,
      desc(latestReview.createdAt),
      desc(latestReview.id),
    );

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
    eq(chatActions.kind, "github_review_publication"), eq(chatActions.status, "processed"),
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
