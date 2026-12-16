import { and, eq, isNotNull, sql } from "drizzle-orm";
import {
  chatConversations,
  chatEndpoints,
  chatGitHubReviews,
  heartbeatRuns,
  issues,
  statusDecisions,
  type Db,
} from "@paperclipai/db";
import type { AttentionReviewLivenessTracer } from "../attention-read-timing.js";
import { readInheritedGitHubReviewWaits } from "../chat-channels/github/review-wait.js";
import { authorizeChatConversationsForBoundRuns } from "./chat-attachment-reuse.js";
import { EXTERNAL_CHAT_QUESTION_RESPONSE_KEY } from "./external-chat-question-response.js";

const authorizationContextKeys = [
  "source", "issueId", "wakeReason", "interactionKind", "interactionStatus", "externalChatContinuation",
  "interactionId", "sourceRunId", "sourceCommentId", "wakeCommentId", "wakeCommentIds",
  "paperclipHarnessCheckedOut", "paperclipExternalChatExecutionBound",
  EXTERNAL_CHAT_QUESTION_RESPONSE_KEY,
] as const;

const authorizationContextColumns = sql.join(
  authorizationContextKeys.map((key) => sql`${sql.identifier(key)} jsonb`),
  sql`, `,
);

// Single-detoast projection of the 14 authorization keys from TOASTed
// `heartbeat_runs.context_snapshot`. `jsonb_path_query_first` with `strict`
// mode detoasts the JSONB value at most once and yields SQL NULL for
// non-objects (never unwrapping arrays), after which `jsonb_to_record` reads
// only the listed keys in C without iterating every large prompt/payload field
// and without stripping nested nulls inside `paperclipExternalChatQuestionResponse`.
const authorizationContext = sql<Record<string, unknown> | null>`
  case when ${heartbeatRuns.contextSnapshot} is null then null else (
    select coalesce(to_jsonb(rec), '{}'::jsonb)
    from jsonb_to_record(
      jsonb_path_query_first(${heartbeatRuns.contextSnapshot}, 'strict $ ? (@.type() == "object")')
    ) as rec(${authorizationContextColumns})
  ) end
`;

export type ExternalWaitActiveEndpointRow = {
  id: string;
  assignedAgentId: string;
};

export type ListExternalReviewWaitsOptions = {
  traceSubPhase?: AttentionReviewLivenessTracer;
  activeEndpoints?: readonly ExternalWaitActiveEndpointRow[];
};

export async function listExternalReviewWaits(
  db: Db,
  companyId: string,
  issueIds: string[],
  options?: ListExternalReviewWaitsOptions,
) {
  if (!issueIds.length) return [];
  const traceSubPhase = options?.traceSubPhase;
  const runSubPhase = <T>(
    subPhase: "external_waits.candidates" | "external_waits.github_inherited" | "external_waits.chat_authorization",
    work: (setAttrs: (attrs: { "attention.read.review_liveness.row_count"?: number }) => void) => Promise<T>,
  ) => (traceSubPhase ? traceSubPhase(subPhase, work) : work(() => undefined));

  const candidates = await runSubPhase("external_waits.candidates", async (setAttrs) => {
    const activeEndpointRows = options?.activeEndpoints ?? await db
      .select({
        id: chatEndpoints.id,
        assignedAgentId: chatEndpoints.assignedAgentId,
      })
      .from(chatEndpoints)
      .where(and(
        eq(chatEndpoints.companyId, companyId),
        sql`${chatEndpoints.status} = 'active'`,
      ));
    if (activeEndpointRows.length === 0) {
      setAttrs({ "attention.read.review_liveness.row_count": 0 });
      return [];
    }

    // Materialize active chat endpoints for this company once so companies
    // without active endpoints short-circuit immediately and issues assigned
    // to non-chat agents never probe conversations, status decisions, or runs.
    const activeEndpoints = db.$with("external_wait_active_endpoints").as(
      db
        .select({
          id: chatEndpoints.id,
          assignedAgentId: chatEndpoints.assignedAgentId,
        })
        .from(chatEndpoints)
        .where(and(
          eq(chatEndpoints.companyId, companyId),
          sql`${chatEndpoints.status} = 'active'`,
        )),
    );

    const activeEndpointAgents = db.$with("external_wait_active_agents").as(
      db
        .selectDistinct({
          assignedAgentId: activeEndpoints.assignedAgentId,
        })
        .from(activeEndpoints),
    );

    // One matching active/waiting conversation per issue via LATERAL LIMIT 1:
    // eliminates duplicate rows (and thus DISTINCT ON + Sort + Unique) and
    // prevents full-table conversation scans under both custom and generic plans.
    const matchedConversation = db
      .select({
        state: chatConversations.state,
      })
      .from(chatConversations)
      .innerJoin(activeEndpoints, and(
        eq(activeEndpoints.id, chatConversations.endpointId),
        eq(activeEndpoints.assignedAgentId, issues.assigneeAgentId),
      ))
      .where(and(
        eq(chatConversations.companyId, companyId),
        eq(chatConversations.issueId, issues.id),
        sql`${chatConversations.state} in ('active', 'waiting')`,
      ))
      .limit(1)
      .as("matched_conversation");

    // Probe whether an inherited GitHub review could supersede this run's
    // saved context so we skip detoasting `context_snapshot` in the candidate
    // read when an inherited GitHub wait is expected.
    const deferredGitHubReview = db
      .select({
        hasReview: sql<boolean>`true`.as("has_review"),
      })
      .from(chatGitHubReviews)
      .where(and(
        sql`${heartbeatRuns.activeIdentityContextId} is not null`,
        eq(chatGitHubReviews.companyId, companyId),
        eq(chatGitHubReviews.issueId, issues.id),
      ))
      .limit(1)
      .as("deferred_github_review");

    // LATERAL LIMIT 1 anchored on `status_decisions.run_id` and
    // `matched_conversation.state` forces PK lookups on `heartbeat_runs` only
    // after BOTH `status_decisions` and `chat_conversations` filter the
    // candidate set, preventing generic plans from scanning `heartbeat_runs`
    // by `native_issue_id` or detoasting `context_snapshot` for issues whose
    // chat conversation is already completed/inactive.
    const matchedRun = db
      .select({
        id: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        responsibleUserId: heartbeatRuns.responsibleUserId,
        activeIdentityContextId: heartbeatRuns.activeIdentityContextId,
        contextDeferred: sql<boolean>`coalesce(${deferredGitHubReview.hasReview}, false)`.as("context_deferred"),
        contextSnapshot: sql<Record<string, unknown> | null>`case
          when ${deferredGitHubReview.hasReview} then null
          else ${authorizationContext}
        end`.as("context_snapshot"),
      })
      .from(heartbeatRuns)
      .leftJoinLateral(deferredGitHubReview, sql`true`)
      .where(and(
        isNotNull(matchedConversation.state),
        eq(heartbeatRuns.id, statusDecisions.runId),
        eq(heartbeatRuns.companyId, issues.companyId),
        eq(heartbeatRuns.nativeIssueId, issues.id),
        eq(heartbeatRuns.agentId, issues.assigneeAgentId),
        sql`${heartbeatRuns.status} = 'succeeded'`,
      ))
      .limit(1)
      .as("matched_run");

    const rows = await db
      .with(activeEndpoints, activeEndpointAgents)
      .select({
        id: statusDecisions.id,
        companyId: issues.companyId,
        issueId: issues.id,
        status: matchedConversation.state,
        createdAt: statusDecisions.createdAt,
        runId: matchedRun.id,
        agentId: matchedRun.agentId,
        contextDeferred: matchedRun.contextDeferred,
        contextSnapshot: matchedRun.contextSnapshot,
        responsibleUserId: matchedRun.responsibleUserId,
        activeIdentityContextId: matchedRun.activeIdentityContextId,
      })
      .from(issues)
      .innerJoin(activeEndpointAgents, eq(activeEndpointAgents.assignedAgentId, issues.assigneeAgentId))
      .innerJoin(statusDecisions, and(
        eq(statusDecisions.id, issues.lastStatusDecisionId),
        eq(statusDecisions.companyId, issues.companyId),
        eq(statusDecisions.issueId, issues.id),
        sql`${statusDecisions.applicationState} = 'applied'`,
        sql`${statusDecisions.toStatus} = 'in_review'`,
        sql`${statusDecisions.reasonCode} = 'external_chat_response_waiting'`,
      ))
      .crossJoinLateral(matchedConversation)
      .crossJoinLateral(matchedRun)
      .where(and(
        eq(issues.companyId, companyId),
        sql`${issues.id} = any(${sql.param(issueIds)}::uuid[])`,
        sql`${issues.status} = 'in_review'`,
        isNotNull(issues.lastStatusDecisionId),
        isNotNull(issues.assigneeAgentId),
      ));
    setAttrs({ "attention.read.review_liveness.row_count": rows.length });
    return rows;
  });
  if (candidates.length === 0) return [];
  // One recursive provenance read and one combined review/publication read for
  // every wait of the page. Each wait gets the same inherited result as before.
  const inheritedWaits = await runSubPhase("external_waits.github_inherited", async (setAttrs) => {
    const waits = await readInheritedGitHubReviewWaits(db, candidates.map(candidate => ({
      id: candidate.runId, companyId, agentId: candidate.agentId, responsibleUserId: candidate.responsibleUserId,
      activeIdentityContextId: candidate.activeIdentityContextId, nativeIssueId: candidate.issueId,
      issueId: candidate.issueId, contextSnapshot: candidate.contextSnapshot,
    })));
    setAttrs({ "attention.read.review_liveness.row_count": waits.filter(Boolean).length });
    return waits;
  });

  // Load deferred run contexts only for the rare candidate that had a GitHub
  // review row on the task but did not resolve to a published or revoked
  // inherited GitHub wait.
  const deferredContextRunIds = [
    ...new Set(
      candidates
        .filter((candidate, index) => candidate.contextDeferred && inheritedWaits[index] === null)
        .map((candidate) => candidate.runId),
    ),
  ];
  const deferredContextByRunId = new Map<string, Record<string, unknown> | null>();
  if (deferredContextRunIds.length > 0) {
    const deferredRows = await db
      .select({
        id: heartbeatRuns.id,
        contextSnapshot: authorizationContext,
      })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, companyId),
        sql`${heartbeatRuns.id} = any(${sql.param(deferredContextRunIds)}::uuid[])`,
      ));
    for (const row of deferredRows) {
      deferredContextByRunId.set(row.id, row.contextSnapshot);
    }
  }

  const authorizable = candidates.flatMap(({
    runId,
    agentId,
    contextDeferred,
    contextSnapshot,
    responsibleUserId: _user,
    activeIdentityContextId: _context,
    ...wait
  }, index) => {
    const inheritedWait = inheritedWaits[index];
    if (inheritedWait?.kind === "revoked") return [];
    const resolvedContext = inheritedWait?.context
      ?? (contextDeferred ? (deferredContextByRunId.get(runId) ?? null) : contextSnapshot);
    return [{
      wait,
      binding: { companyId, issueId: wait.issueId, runId, agentId },
      contextSnapshot: resolvedContext,
    }];
  });
  if (authorizable.length === 0) return [];
  // Single-statement inbound-link and policy read for every wait of the page.
  const authorized = await runSubPhase("external_waits.chat_authorization", async (setAttrs) => {
    const results = await authorizeChatConversationsForBoundRuns(db, companyId, authorizable);
    setAttrs({ "attention.read.review_liveness.row_count": results.filter(Boolean).length });
    return results;
  });
  return authorizable.filter((_candidate, index) => authorized[index] !== null).map(({ wait }) => wait);
}

export type ExternalReviewWait = Awaited<ReturnType<typeof listExternalReviewWaits>>[number];
export type ExternalReviewWaitReader = (issueIds: string[]) => Promise<ExternalReviewWait[]>;

/** Share one company's wait reads between callers that serve one request.
 * Each issue's wait is independent of the other requested issues, so an issue
 * is read at most once. Do not keep a reader beyond its request. */
export function createExternalReviewWaitReader(
  db: Db,
  companyId: string,
  list: typeof listExternalReviewWaits = listExternalReviewWaits,
  options?: ListExternalReviewWaitsOptions,
): ExternalReviewWaitReader {
  const byIssueId = new Map<string, Promise<ExternalReviewWait | null>>();
  return async (issueIds) => {
    const requested = [...new Set(issueIds)];
    const missing = requested.filter(issueId => !byIssueId.has(issueId));
    if (missing.length) {
      const read = (options ? list(db, companyId, missing, options) : list(db, companyId, missing))
        .then(waits => new Map(waits.map(wait => [wait.issueId, wait])));
      for (const issueId of missing) {
        byIssueId.set(issueId, read.then(waits => waits.get(issueId) ?? null));
      }
    }
    const waits = await Promise.all(requested.map(issueId => byIssueId.get(issueId)!));
    return waits.filter((wait): wait is ExternalReviewWait => wait !== null);
  };
}
