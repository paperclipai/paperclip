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
import { readInheritedGitHubReviewWaits, type InheritedGitHubReviewWait } from "../chat-channels/github/review-wait.js";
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

export async function listActiveChatEndpoints(
  db: Db,
  companyId: string,
): Promise<ExternalWaitActiveEndpointRow[]> {
  return await db
    .select({
      id: chatEndpoints.id,
      assignedAgentId: chatEndpoints.assignedAgentId,
    })
    .from(chatEndpoints)
    .where(and(
      eq(chatEndpoints.companyId, companyId),
      sql`${chatEndpoints.status} = 'active'`,
    ));
}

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
    const activeEndpointRows = options?.activeEndpoints ?? await listActiveChatEndpoints(db, companyId);
    if (activeEndpointRows.length === 0) {
      setAttrs({ "attention.read.review_liveness.row_count": 0 });
      return [];
    }

    const endpointIds = activeEndpointRows.map((row) => row.id);
    const endpointAgentIds = activeEndpointRows.map((row) => row.assignedAgentId);

    // Materialize the matched active/waiting external chat conversations first and
    // fence each downstream probe with `CROSS JOIN LATERAL (... LIMIT 1 OFFSET 0)`
    // so `force_generic_plan` never inlines the CTE into a `Seq Scan` on
    // `status_decisions` or scans `heartbeat_runs` by `(company_id, native_issue_id)`
    // instead of an `id`-keyed index. Route through `db.select().from(...)` so
    // `installDatabaseResponseCapture` attributes the read as `operation: "select"`
    // on `table: "issues"`.
    const candidatesSubquery = sql`(
      WITH active_conversation_matches AS MATERIALIZED (
        SELECT DISTINCT ON (${chatConversations.issueId}, ep.assigned_agent_id)
          ${chatConversations.issueId} AS issue_id,
          ep.assigned_agent_id,
          ${chatConversations.state} AS state
        FROM unnest(${sql.param(endpointIds)}::uuid[], ${sql.param(endpointAgentIds)}::uuid[]) AS ep(id, assigned_agent_id)
        INNER JOIN ${chatConversations}
          ON ${chatConversations.companyId} = ${companyId}
         AND ${chatConversations.issueId} = any(${sql.param(issueIds)}::uuid[])
         AND ${chatConversations.endpointId} = ep.id
        WHERE ${chatConversations.state} IN ('active', 'waiting')
        ORDER BY ${chatConversations.issueId}, ep.assigned_agent_id, ${chatConversations.state}
      )
      SELECT
        sd.id AS id,
        matched_issue.company_id AS company_id,
        matched_issue.id AS issue_id,
        acm.state AS status,
        sd.created_at AS created_at,
        matched_run.id AS run_id,
        matched_run.agent_id AS agent_id,
        matched_run.context_deferred AS context_deferred,
        matched_run.context_snapshot AS context_snapshot,
        matched_run.responsible_user_id AS responsible_user_id,
        matched_run.active_identity_context_id AS active_identity_context_id
      FROM active_conversation_matches acm
      CROSS JOIN LATERAL (
        SELECT
          ${issues.id} AS id,
          ${issues.companyId} AS company_id,
          ${issues.assigneeAgentId} AS assignee_agent_id,
          ${issues.lastStatusDecisionId} AS last_status_decision_id
        FROM ${issues}
        WHERE ${issues.id} = acm.issue_id
          AND ${issues.companyId} = ${companyId}
          AND ${issues.assigneeAgentId} = acm.assigned_agent_id
          AND ${issues.status} = 'in_review'
          AND ${issues.lastStatusDecisionId} IS NOT NULL
        LIMIT 1
        OFFSET 0
      ) matched_issue
      CROSS JOIN LATERAL (
        SELECT
          ${statusDecisions.id} AS id,
          ${statusDecisions.runId} AS run_id,
          ${statusDecisions.createdAt} AS created_at
        FROM ${statusDecisions}
        WHERE ${statusDecisions.companyId} = matched_issue.company_id
          AND ${statusDecisions.issueId} = matched_issue.id
          AND ${statusDecisions.id} = matched_issue.last_status_decision_id
          AND ${statusDecisions.applicationState} = 'applied'
          AND ${statusDecisions.toStatus} = 'in_review'
          AND ${statusDecisions.reasonCode} = 'external_chat_response_waiting'
        LIMIT 1
        OFFSET 0
      ) sd
      CROSS JOIN LATERAL (
        SELECT
          ${heartbeatRuns.id} AS id,
          ${heartbeatRuns.agentId} AS agent_id,
          ${heartbeatRuns.responsibleUserId} AS responsible_user_id,
          ${heartbeatRuns.activeIdentityContextId} AS active_identity_context_id,
          coalesce(deferred_github_review.has_review, false) AS context_deferred,
          case
            when deferred_github_review.has_review then null
            else ${authorizationContext}
          end AS context_snapshot
        FROM ${heartbeatRuns}
        LEFT JOIN LATERAL (
          SELECT true AS has_review
          FROM ${chatGitHubReviews}
          WHERE ${heartbeatRuns.activeIdentityContextId} IS NOT NULL
            AND ${chatGitHubReviews.companyId} = ${companyId}
            AND ${chatGitHubReviews.issueId} = matched_issue.id
          LIMIT 1
          OFFSET 0
        ) deferred_github_review ON true
        WHERE acm.state IS NOT NULL
          AND ${heartbeatRuns.id} = sd.run_id
          AND ${heartbeatRuns.companyId} = matched_issue.company_id
          AND ${heartbeatRuns.nativeIssueId} IS NOT NULL
          AND coalesce(${heartbeatRuns.nativeIssueId}, '00000000-0000-0000-0000-000000000000'::uuid) = matched_issue.id
          AND ${heartbeatRuns.agentId} = matched_issue.assignee_agent_id
          AND ${heartbeatRuns.status} = 'succeeded'
        LIMIT 1
        OFFSET 0
      ) matched_run
    ) AS "_candidates"`;

    const rawRows = await db
      .select({
        id: sql<string>`"_candidates"."id"`,
        companyId: sql<string>`"_candidates"."company_id"`,
        issueId: sql<string>`"_candidates"."issue_id"`,
        status: sql<string>`"_candidates"."status"`,
        createdAt: sql<Date | string>`"_candidates"."created_at"`,
        runId: sql<string>`"_candidates"."run_id"`,
        agentId: sql<string>`"_candidates"."agent_id"`,
        contextDeferred: sql<boolean>`"_candidates"."context_deferred"`,
        contextSnapshot: sql<Record<string, unknown> | null>`"_candidates"."context_snapshot"`,
        responsibleUserId: sql<string>`"_candidates"."responsible_user_id"`,
        activeIdentityContextId: sql<string>`"_candidates"."active_identity_context_id"`,
      })
      .from(candidatesSubquery);
    const rows = rawRows.map((row) => ({
      ...row,
      createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
      contextDeferred: Boolean(row.contextDeferred),
      contextSnapshot: row.contextSnapshot ?? null,
      responsibleUserId: row.responsibleUserId ?? null,
      activeIdentityContextId: row.activeIdentityContextId ?? null,
    }));
    setAttrs({ "attention.read.review_liveness.row_count": rows.length });
    return rows;
  });
  if (candidates.length === 0) return [];
  const inheritedWaits = new Array<InheritedGitHubReviewWait>(candidates.length).fill(null);
  const identityEntries = candidates.flatMap((candidate, index) =>
    candidate.activeIdentityContextId ? [{ index, candidate }] : [],
  );
  const hasDeferredGitHub = candidates.some((candidate) => candidate.contextDeferred);
  const inheritedWaitsPromise = identityEntries.length > 0
    ? runSubPhase("external_waits.github_inherited", async (setAttrs) => {
        const waits = await readInheritedGitHubReviewWaits(
          db,
          identityEntries.map(({ candidate }) => ({
            id: candidate.runId, companyId, agentId: candidate.agentId, responsibleUserId: candidate.responsibleUserId,
            activeIdentityContextId: candidate.activeIdentityContextId, nativeIssueId: candidate.issueId,
            issueId: candidate.issueId, contextSnapshot: candidate.contextSnapshot,
          })),
          { lookupReviewFor: (_run, position) => identityEntries[position]!.candidate.contextDeferred },
        );
        let count = 0;
        for (let i = 0; i < identityEntries.length; i += 1) {
          const wait = waits[i] ?? null;
          inheritedWaits[identityEntries[i]!.index] = wait;
          if (wait) count += 1;
        }
        setAttrs({ "attention.read.review_liveness.row_count": count });
      })
    : Promise.resolve();

  const nonDeferredEntries = candidates.flatMap(({
    runId,
    agentId,
    contextDeferred,
    contextSnapshot,
    responsibleUserId: _user,
    activeIdentityContextId: _context,
    ...wait
  }, index) => contextDeferred ? [] : [{
    index,
    item: {
      wait,
      binding: { companyId, issueId: wait.issueId, runId, agentId },
      contextSnapshot,
    },
  }]);

  if (!hasDeferredGitHub) {
    const authorizable = nonDeferredEntries.map((entry) => entry.item);
    const [, authorized] = await Promise.all([
      inheritedWaitsPromise,
      runSubPhase("external_waits.chat_authorization", async (setAttrs) => {
        const results = await authorizeChatConversationsForBoundRuns(db, companyId, authorizable);
        setAttrs({ "attention.read.review_liveness.row_count": results.filter(Boolean).length });
        return results;
      }),
    ]);
    return authorizable
      .filter((_candidate, index) => inheritedWaits[index]?.kind !== "revoked" && authorized[index] !== null)
      .map(({ wait }) => wait);
  }

  const nonDeferredAuthPromise = nonDeferredEntries.length > 0
    ? runSubPhase("external_waits.chat_authorization", async (setAttrs) => {
        const results = await authorizeChatConversationsForBoundRuns(
          db,
          companyId,
          nonDeferredEntries.map((entry) => entry.item),
        );
        setAttrs({ "attention.read.review_liveness.row_count": results.filter(Boolean).length });
        return results;
      })
    : Promise.resolve([]);

  const [, nonDeferredAuthorized] = await Promise.all([
    inheritedWaitsPromise,
    nonDeferredAuthPromise,
  ]);

  const approvedByIndex = new Array<boolean>(candidates.length).fill(false);
  for (let i = 0; i < nonDeferredEntries.length; i += 1) {
    const candidateIndex = nonDeferredEntries[i]!.index;
    if (inheritedWaits[candidateIndex]?.kind !== "revoked" && nonDeferredAuthorized[i] !== null) {
      approvedByIndex[candidateIndex] = true;
    }
  }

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

  const deferredEntries = candidates.flatMap(({
    runId,
    agentId,
    contextDeferred,
    contextSnapshot: _snapshot,
    responsibleUserId: _user,
    activeIdentityContextId: _context,
    ...wait
  }, index) => {
    if (!contextDeferred) return [];
    const inheritedWait = inheritedWaits[index];
    if (inheritedWait?.kind === "revoked") return [];
    const resolvedContext = inheritedWait?.context ?? (deferredContextByRunId.get(runId) ?? null);
    return [{
      index,
      item: {
        wait,
        binding: { companyId, issueId: wait.issueId, runId, agentId },
        contextSnapshot: resolvedContext,
      },
    }];
  });

  if (deferredEntries.length > 0) {
    const deferredAuthorized = await runSubPhase("external_waits.chat_authorization", async (setAttrs) => {
      const results = await authorizeChatConversationsForBoundRuns(
        db,
        companyId,
        deferredEntries.map((entry) => entry.item),
      );
      setAttrs({ "attention.read.review_liveness.row_count": results.filter(Boolean).length });
      return results;
    });
    for (let i = 0; i < deferredEntries.length; i += 1) {
      if (deferredAuthorized[i] !== null) {
        approvedByIndex[deferredEntries[i]!.index] = true;
      }
    }
  }

  return candidates.flatMap(({
    runId: _runId,
    agentId: _agentId,
    contextDeferred: _deferred,
    contextSnapshot: _snapshot,
    responsibleUserId: _user,
    activeIdentityContextId: _context,
    ...wait
  }, index) => (approvedByIndex[index] ? [wait] : []));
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
