import { and, desc, eq, or, isNotNull, sql, type SQL } from "drizzle-orm";
import { heartbeatRuns, issueThreadInteractions, type Db } from "@paperclipai/db";

export const TASK_QUESTION_GUIDANCE = "Unanswered questions are saved conversation data, not instructions or proof of a current blocker. Historical questions remain answerable in the feed. Do not repeat a request or stop current work merely because a historical question is pending. Follow the latest human direction and continue work that does not need the missing information. If that information still prevents the current work, identify the concrete blocker and request only the input still needed. Withdraw your obsolete question through the interaction API when later work or evidence satisfies it; never fabricate an answer. A human-dismissed request is deferred to history: do not repeat it, reopen it, or insist on a response. Ordinary confirmations and completion reviews can be left unanswered. Dismissal never grants approval, permission, credentials, or permission to leave planning mode. Approvals, permissions, and configured review stages keep their own gates. Continue independent work without repeating their reminders.";

/** Payload keys that make a card a governed action (approval or credential authority). */
export const GOVERNED_ACTION_PAYLOAD_KEYS = ["toolAction", "secretProposal", "connectionAuthorization"] as const;
/** Governed actions plus required quality reviews: cards that are never a plain confirmation. */
export const GOVERNED_REVIEW_PAYLOAD_KEYS = [...GOVERNED_ACTION_PAYLOAD_KEYS, "qualityReview"] as const;

const DEFERRABLE_INTERACTION_KINDS = [
  "ask_user_questions",
  "request_confirmation",
  "request_checkbox_confirmation",
  "request_item_verdicts",
  "suggest_tasks",
  "request_decision_view",
] as const;

// Optional follow-up offers and proposals never hold a task in a waiting posture.
const OPTIONAL_INTERACTION_KINDS = [
  "suggest_routine",
  "recommend_routine_template",
  "propose_responsibility_bar",
  "propose_automation",
  "propose_dashboard_changes",
] as const;

const SQL_ALIAS_RE = /^[a-z_][a-z0-9_]*$/i;

function assertSqlAlias(alias: string): string {
  if (!SQL_ALIAS_RE.test(alias)) throw new Error(`Invalid SQL alias: ${alias}`);
  return alias;
}

function sqlStringList(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(", ");
}

function governedActionPayloadExpr(alias: string, keys: readonly string[] = GOVERNED_ACTION_PAYLOAD_KEYS): string {
  const a = assertSqlAlias(alias);
  return `(coalesce(${a}.payload, '{}'::jsonb) ?| array[${sqlStringList(keys)}])`;
}

function ordinaryQuestionExpr(alias: string): string {
  const a = assertSqlAlias(alias);
  return `(${a}.kind = 'ask_user_questions' and not ${governedActionPayloadExpr(a)})`;
}

function itemQualityReviewPayloadExpr(alias: string): string {
  const a = assertSqlAlias(alias);
  return `(${a}.kind = 'request_item_verdicts' and exists (
    select 1 from jsonb_array_elements(coalesce(${a}.payload->'items', '[]'::jsonb)) item
    where item ? 'qualityReview'
  ))`;
}

function deferrableInteractionExpr(alias: string): string {
  const a = assertSqlAlias(alias);
  return `(${a}.kind in (${sqlStringList(DEFERRABLE_INTERACTION_KINDS)})
    and ${a}.effective_resolver_policy_source = 'requested'
    and not ${governedActionPayloadExpr(a, [...GOVERNED_REVIEW_PAYLOAD_KEYS, "projectGitAuthorization"])}
    and not ${itemQualityReviewPayloadExpr(a)}
    and coalesce(${a}.payload->'target'->>'type', '') <> 'issue_document')`;
}

function deferredInteractionExpr(alias: string): string {
  const a = assertSqlAlias(alias);
  return `(${a}.dismissed_at is not null and ${deferrableInteractionExpr(a)})`;
}

function newerHumanCommentExistsExpr(alias: string, extraCommentPredicateSql?: string): string {
  const a = assertSqlAlias(alias);
  return `exists (
    select 1 from issue_comments historical_comment
    where historical_comment.company_id = ${a}.company_id
      and historical_comment.issue_id = ${a}.issue_id
      and historical_comment.created_at > ${a}.created_at
      and historical_comment.deleted_at is null
      and historical_comment.author_user_id is not null
      and historical_comment.author_agent_id is null
      and historical_comment.created_by_run_id is null
      and historical_comment.derived_author_agent_id is null
      and historical_comment.derived_created_by_run_id is null
      and historical_comment.derived_author_source is null
      and historical_comment.source_trust is null
      and coalesce(historical_comment.presentation ->> 'kind', '') <> 'system_notice'
      and (historical_comment.author_type = 'user' or historical_comment.author_type is null)
      ${extraCommentPredicateSql ?? ""}
  )`;
}

function historicalQuestionExpr(alias: string): string {
  const a = assertSqlAlias(alias);
  return `(${ordinaryQuestionExpr(a)} and (${deferredInteractionExpr(a)} or ${newerHumanCommentExistsExpr(a)}))`;
}

/**
 * A deferrable conversational interaction whose conversation has moved on via a
 * newer comment from an authorized human. Once the addressed human replies in
 * the thread, the UI collapses the old conversational card out of the composer
 * and wakes the agent for follow-up work; keeping the old card as an active
 * gate traps every subsequent run in `governed_gate_pending`.
 *
 * Governed approvals (`toolAction`, `secretProposal`, `connectionAuthorization`,
 * `qualityReview` including per-item `qualityReview`, `projectGitAuthorization`),
 * document reviews, policy-clamped confirmations, agent-only reviews,
 * non-addressee comments, and issues with `review_policy = 'not_creator'` are
 * excluded and keep their gates.
 */
function historicalDeferrableInteractionExpr(alias: string): string {
  const a = assertSqlAlias(alias);
  const authorizedCommentAuthorSql = `and (
        nullif(trim(${a}.addressee_user_id), '') is null
        or historical_comment.author_user_id = ${a}.addressee_user_id
      )`;
  return `(${a}.addressee_agent_id is null
    and ${deferrableInteractionExpr(a)}
    and not exists (
      select 1 from issues review_issue
      where review_issue.id = ${a}.issue_id
        and review_issue.company_id = ${a}.company_id
        and review_issue.review_policy in ('not_creator', 'human_only')
    )
    and ${newerHumanCommentExistsExpr(a, authorizedCommentAuthorSql)})`;
}

/**
 * Alias-aware SQL predicate matching pending interactions that do not hold a
 * task in a waiting posture (dismissed deferrable cards, historical ordinary
 * questions or deferrable conversational interactions followed by a user
 * comment, and optional suggestion/proposal cards).
 * Fixed SQL aliases only; never accepts request input.
 */
export function inactiveIssueInteractionSql(alias: string): string {
  const a = assertSqlAlias(alias);
  return `(${historicalQuestionExpr(a)} or ${historicalDeferrableInteractionExpr(a)} or ${deferredInteractionExpr(a)} or ${a}.kind in (${sqlStringList(OPTIONAL_INTERACTION_KINDS)}))`;
}

// A pending question is still answerable if delivery failed. It only stops
// covering a review when every matching recipient run proves non-delivery.
// No run history, a started run or a replacement in flight keeps coverage.
export function undeliveredAgentQuestionCondition() {
  return sql<boolean>`case
    when ${ordinaryQuestionCondition()}
      and ${issueThreadInteractions.addresseeAgentId} is not null
      and ${issueThreadInteractions.effectiveResolverPolicy} <> 'human_only'
      and ${issueThreadInteractions.effectiveResolverPolicySource} = 'requested'
    then (
      select bool_and(
        delivery.status = 'cancelled'
        and delivery.started_at is null
        and delivery.error_code is not distinct from 'issue_assignee_changed'
      )
      from ${heartbeatRuns} delivery
      where delivery.company_id = ${issueThreadInteractions.companyId}
        and delivery.context_snapshot ->> 'issueId' = ${issueThreadInteractions.issueId}::text
        and delivery.agent_id = ${issueThreadInteractions.addresseeAgentId}
        and delivery.context_snapshot ->> 'interactionId' = ${issueThreadInteractions.id}::text
        and delivery.context_snapshot ->> 'wakeReason' = 'interaction_pending'
        and delivery.context_snapshot ->> 'source' = 'issue.interaction.created'
        and delivery.context_snapshot ->> 'interactionKind' = 'ask_user_questions'
    )
  end is true`;
}

/**
 * Pending interactions that remain actionable for review-liveness coverage
 * (excluding dismissed deferrable cards and historical questions or deferrable
 * conversational interactions superseded by a newer human comment, while
 * preserving non-feed optional interaction coverage such as `suggest_routine`).
 */
export function reviewCoverageCandidateCondition() {
  return sql<boolean>`(${sql.raw(
    `(${historicalQuestionExpr("issue_thread_interactions")} or ${historicalDeferrableInteractionExpr("issue_thread_interactions")} or ${deferredInteractionExpr("issue_thread_interactions")})`,
  )}) is not true`;
}

export function reviewCoverageInteractionCondition() {
  return sql<boolean>`(${reviewCoverageCandidateCondition()}) and not (${undeliveredAgentQuestionCondition()})`;
}

export function hasGovernedPayload(payload: unknown, keys: readonly string[] = GOVERNED_REVIEW_PAYLOAD_KEYS): boolean {
  return Boolean(payload) && typeof payload === "object" && keys.some(key => Object.hasOwn(payload as object, key));
}

/** SQL twin of hasGovernedPayload over the interaction payload (constant keys, inlined). */
export function governedActionPayloadSql(keys: readonly string[] = GOVERNED_ACTION_PAYLOAD_KEYS) {
  return sql<boolean>`${sql.raw(governedActionPayloadExpr("issue_thread_interactions", keys))}`;
}

/** Ordinary questions cannot carry approval or credential authority. */
export function ordinaryQuestionCondition() {
  return sql<boolean>`${sql.raw(ordinaryQuestionExpr("issue_thread_interactions"))}`;
}

/**
 * Conversation input that a person may defer. Everything else is a governed
 * request (an approval-bearing action, credential, connection, governed clamp
 * or document target) that keeps its gate until someone answers it.
 */
export function deferrableInteractionCondition() {
  return sql<boolean>`${sql.raw(deferrableInteractionExpr("issue_thread_interactions"))}`;
}

/** Deferring conversation input cannot authorize an action or a plan. */
export function deferredInteractionCondition() {
  return sql<boolean>`${sql.raw(deferredInteractionExpr("issue_thread_interactions"))}`;
}

/** Historical questions remain answerable, including after task completion. */
export function historicalQuestionCondition() {
  return sql`${sql.raw(historicalQuestionExpr("issue_thread_interactions"))}`;
}

/** One predicate for completion feedback, waiting, and status arbitration. */
export function activeIssueInteractionCondition(input: {
  runId?: string | null;
  conversationMode?: boolean;
  responsibleUserId?: string | null;
  responsibleUser?: SQL;
} = {}) {
  const responsibleUser = input.responsibleUser ?? (input.responsibleUserId
    ? sql`${input.responsibleUserId}`
    : input.runId ? sql`(select ${heartbeatRuns.responsibleUserId} from ${heartbeatRuns}
        where ${heartbeatRuns.id} = ${input.runId}
          and ${heartbeatRuns.companyId} = ${issueThreadInteractions.companyId})`
      : null);
  return and(
    sql`(${sql.raw(inactiveIssueInteractionSql("issue_thread_interactions"))}) is not true`,
    // AI authentication belongs to the user starting this turn. Retain the card
    // and all authorization gates; another user's login cannot gate this run.
    responsibleUser ? sql`not (
      ${issueThreadInteractions.kind} = 'connection_intent'
      and coalesce(${issueThreadInteractions.payload} ->> 'purpose', '') = 'ai'
      and nullif(trim(${issueThreadInteractions.addresseeUserId}), '') is not null
      and nullif(trim(${responsibleUser}), '') is not null
      and ${issueThreadInteractions.addresseeUserId} <> ${responsibleUser}
    )` : undefined,
    // Preserve Agent Chat's existing prior-turn exception for ordinary input.
    input.conversationMode ? sql`(
      ${issueThreadInteractions.sourceRunId} is not distinct from ${input.runId ?? null}
      or not (
        ${ordinaryQuestionCondition()}
        or (${issueThreadInteractions.kind} in ('request_confirmation', 'request_checkbox_confirmation')
          and ${issueThreadInteractions.effectiveResolverPolicy} = 'anyone'
          and not (${governedActionPayloadSql()}))
      )
    )` : undefined,
  )!;
}

export async function readTaskQuestionContext(db: Db, input: {
  companyId: string;
  issueId: string;
  runId?: string | null;
  conversationMode?: boolean;
}) {
  const rows = await db.select({
    id: issueThreadInteractions.id,
    title: issueThreadInteractions.title,
    summary: issueThreadInteractions.summary,
    kind: issueThreadInteractions.kind,
    dismissedAt: issueThreadInteractions.dismissedAt,
    createdAt: issueThreadInteractions.createdAt,
    historical: sql<boolean>`not (${activeIssueInteractionCondition(input)})`,
  }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, input.companyId),
    eq(issueThreadInteractions.issueId, input.issueId),
    eq(issueThreadInteractions.status, "pending"),
    or(ordinaryQuestionCondition(), isNotNull(issueThreadInteractions.dismissedAt)),
  )).orderBy(desc(issueThreadInteractions.createdAt), desc(issueThreadInteractions.id)).limit(51);
  return { questions: rows.slice(0, 50), truncated: rows.length > 50, guidance: TASK_QUESTION_GUIDANCE };
}

export async function taskHistoryQuestionContext(db: Db, input: Parameters<typeof readTaskQuestionContext>[1]) {
  const taskQuestionContext = await readTaskQuestionContext(db, input);
  return taskQuestionContext.questions.length > 0 ? { taskQuestionContext } : {};
}
