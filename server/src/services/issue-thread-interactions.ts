import { randomUUID } from "node:crypto";
import { completionReviewStageEntry } from "./issue-execution-policy.js";
import { agentConfigurationChangeTargetId } from "./change-consent-gate.js";
import { assertAgentInteraction } from "./agent-interaction-policy.js";
import { resolveNewTaskParent } from "./issue-hierarchy.js";
import { notifyMergeConfirmationWork, type MergeConfirmationScope } from "./merged-pr-confirmation-notifications.js";
import { notifyNativeStatusReassessment } from "./native-status-reassessment-notifications.js";
import { notifyIssueReviewState } from "./issue-review-state-notifications.js";
import { notifyChatConfirmationResolution } from "./chat-confirmation-notifications.js";
import { releaseDecisionHeldExecution } from "./deferred-execution-wait.js";
import { notifyChatRunMilestones } from "./chat-run-milestone-notifications.js";
import { notifyToolReviewChange } from "./tool-review-work-notifications.js";
import { projectGitHubInteractionErrors } from "./tool-access/github-action-error-projection.js";
import { normalizeEscapedLineBreaks } from "@paperclipai/shared/validators/text";
import { notifyDeliveryWork, DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { decisionPrioritizationService } from "./decision-prioritization.js";
import { hasGovernedPayload, historicalQuestionCondition } from "./issue-question-context.js";
import {
  currentContinuationOrigins,
  deliveredContinuationCommentIds,
} from "./execution-continuation.js";
import { parseQuestionInteractionAnswers, pendingReviewQuestionPayload } from "./question-interaction-answers.js";
import { bindQualityReview, requiredQualityReview } from "./required-quality-review.js";
import { resolveChatTaskAssignment } from "./chat-task-assignment.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";
import {
  findStandardTrustAgentMembersForPrivateProject,
  findStandardTrustAgentReadersForIssue,
} from "./low-trust-privacy.js";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { cascadeRejectDependentProposals } from "./secret-proposal-interactions.js";
import { assertCanResolveProposal } from "./secret-proposal-authorization.js";
import { isUniqueViolation } from "../db-errors.js";
import { inUuidArray } from "../database-id-filter.js";
import { assertAgentRunWriteAllowed } from "../agent-run-cancellation.js";
import { connectionIntentDeliveries } from "@paperclipai/db";
import { isDeepStrictEqual } from "node:util";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  assets,
  channels,
  chatVoiceSessions,
  authUsers,
  companySecretProposals,
  companies,
  documents,
  heartbeatRuns,
  runIdentityContexts,
  issueComments,
  issueAttachments,
  issueDocuments,
  issueQuestionResponseDeliveries,
  issueThreadInteractions,
  issueThreadInteractionIdempotencyKeys,
  issues,
  toolActionRequests,
  toolOauthStates,
  workspaceOperations,
} from "@paperclipai/db";
import {
  trackInteractionResolved,
} from "@paperclipai/shared/telemetry";
import type {
  AcceptIssueThreadInteraction,
  AskUserQuestionsAnswer,
  AskUserQuestionsInteraction,
  CancelIssueThreadInteraction,
  ConnectionIntentInteraction,
  CreateIssueThreadInteraction,
  CreateIssueThreadInteractionInput,
  InteractionResolverGovernance,
  IssueReviewPolicy,
  IssueThreadInteraction,
  IssueThreadInteractionCanonicalResolverPolicy,
  IssueThreadInteractionEffectiveResolverPolicySource,
  IssueThreadInteractionKind,
  IssueThreadInteractionResolverPolicy,
  IssueThreadInteractionResolverPolicyProvenance,
  RequestCheckboxConfirmationInteraction,
  RequestConfirmationInteraction,
  RequestConfirmationTarget,
  RequestDecisionViewInteraction,
  RequestDecisionViewResult,
  RequestItemVerdictsInteraction,
  RequestItemVerdictsResult,
  RequestItemVerdictsResultItem,
  RejectIssueThreadInteraction,
  SkipIssueThreadInteraction,
  RespondIssueThreadInteraction,
  SubmitIssueThreadInteractionDecision,
  SuggestRoutineInteraction,
  SuggestRoutinePayload,
  SuggestRoutineResult,
  RecommendRoutineTemplateInteraction,
  RecommendRoutineTemplatePayload,
  RecommendRoutineTemplateResult,
  ProposeResponsibilityBarInteraction,
  ProposeResponsibilityBarPayload,
  ProposeResponsibilityBarResult,
  ProposeAutomationInteraction,
  ProposeAutomationPayload,
  ProposeAutomationResult,
  ProposeDashboardChangesInteraction,
  ProposeDashboardChangesPayload,
  ProposeDashboardChangesResult,
  SuggestTasksInteraction,
  SuggestTasksResultCreatedTask,
  SubmitIssueThreadInteractionVerdicts,
  WithdrawIssueThreadInteraction,
} from "@paperclipai/shared";
import {
  acceptIssueThreadInteractionSchema,
  askUserQuestionsPayloadSchema,
  ONBOARDING_WELCOME_CHOICE_KEY_PREFIX,
  onboardingWelcomeQuestionPayload,
  askUserQuestionsResultSchema,
  cancelIssueThreadInteractionSchema,
  connectionIntentPayloadSchema,
  connectionIntentResultSchema,
  createIssueThreadInteractionSchema,
  legacyIssueThreadInteractionResolverPolicyAlias,
  normalizeIssueThreadInteractionResolverPolicy,
  rejectIssueThreadInteractionSchema,
  requestCheckboxConfirmationPayloadSchema,
  requestCheckboxConfirmationResultSchema,
  requestConfirmationPayloadSchema,
  requestConfirmationCustomTargetSchema,
  requestConfirmationIssueAttachmentTargetSchema,
  requestConfirmationIssueDocumentTargetSchema,
  requestConfirmationResultSchema,
  requestDecisionViewPayloadSchema,
  requestDecisionViewResultSchema,
  requestItemVerdictsPayloadSchema,
  requestItemVerdictsResultSchema,
  skipIssueThreadInteractionSchema,
  submitIssueThreadInteractionDecisionSchema,
  suggestRoutinePayloadSchema,
  suggestRoutineResultSchema,
  recommendRoutineTemplatePayloadSchema,
  recommendRoutineTemplateResultSchema,
  proposeResponsibilityBarPayloadSchema,
  proposeResponsibilityBarResultSchema,
  proposeAutomationPayloadSchema,
  proposeAutomationResultSchema,
  proposeDashboardChangesPayloadSchema,
  proposeDashboardChangesResultSchema,
  RESPONSIBILITY_BAR_ORIGIN_KIND,
  RESPONSIBILITY_DASHBOARD_ORIGIN_KIND,
  AUTOMATION_CONVERSATION_ORIGIN_KIND,
  suggestTasksPayloadSchema,
  suggestTasksResultSchema,
  submitIssueThreadInteractionVerdictsSchema,
  withdrawIssueThreadInteractionSchema,
} from "@paperclipai/shared";
import { z } from "zod";
import { logger } from "../middleware/logger.js";
import { conflict, forbidden, HttpError, notFound, unprocessable } from "../errors.js";
import { getTelemetryClient } from "../telemetry.js";
import { withTelemetryCompany } from "../telemetry-company-scope.js";
import {
  appendBoardEvent,
  publishCommittedBoardEvent,
} from "./headless-common.js";
import type { BoardEventView } from "@paperclipai/shared";
import { emitAgentTaskCompleted } from "./agent-task-run-telemetry.js";
import { emitPlanApprovedAfterCommit, emitChatStartedIfFirstOwnerTurn, emitInteractionCreatedAfterCommit } from "./product-telemetry.js";
import { projectGitAuthorizationService } from "./project-git-authorization.js";
import { authorizationDeniedDetails, authorizationService, type AuthorizationActor } from "./authorization.js";
import { isCloudManagedInstance } from "./cloud-instance.js";
import { resolveDeploymentMode } from "../config-file.js";
import {
  logActivity,
  publishActivity,
  type ActivityPublication,
} from "./activity-log.js";
import { evaluateAgentInvokabilityFromDb } from "./agent-invokability.js";
import { getNativeReviewAssignment } from "./native-runtime/native-review-participant.js";
import {
  assertIssueReviewVerdictActorAllowed,
  isIssueReviewVerdictInteraction,
} from "./issue-review-policy.js";
import {
  issueService,
  listIssueDependencyReadinessMap,
  executeIssuePostCommitActions,
  type IssuePostCommitAction,
  ensureAssignmentIssueAccessGrant,
  readAcceptedPlanConfirmationTarget,
  runWorkspaceIsFinalized,
  TERMINAL_HEARTBEAT_RUN_STATUSES,
} from "./issues.js";
import { questionResponseDeliveryValues } from "./question-response-delivery.js";
import { lockAcceptedChatHandoffSource } from "./chat-completion-delivery.js";
import {
  cancelPendingIssueInteractionChatPublications,
  enqueueIssueInteractionChatPublications,
  enqueueTerminalIssueInteractionChatPublications,
} from "./chat-interaction-publications.js";
import {
  assertIssueThreadInteractionResolverAudience,
  canonicalizeStoredResolverPolicy,
  issueThreadInteractionResolutionError,
  type IssueThreadInteractionResolverRestriction,
} from "./issue-thread-interaction-resolution.js";
import {
  createPullRequestMergeStateResolver,
  extractGitHubPullRequestReferences,
  setBoundedPullRequestCacheEntry,
  type GitHubPullRequestReference,
  type PullRequestMergeState,
} from "./github-pull-request-merge.js";

export { extractGitHubPullRequestReferences } from "./github-pull-request-merge.js";
export type { GitHubPullRequestReference } from "./github-pull-request-merge.js";

type InteractionActor = {
  authorizationActor?: AuthorizationActor;
  identityContextId?: string | null;
  agentId?: string | null;
  runId?: string | null;
  userId?: string | null;
  systemId?: string | null;
  source?: string | null;
  resolverPolicyRestriction?:
    | IssueThreadInteractionCanonicalResolverPolicy
    | IssueThreadInteractionResolverRestriction
    | null;
  suggestedTaskEffectsAuthorized?: boolean;
  resolutionDetails?: Record<string, unknown>;
  /** Set only by resolveConfirmationFromComment for its verified reply author. */
  relayedHumanUserId?: string | null;
};

async function assertInteractionRunWriteAllowed(tx: Db, issue: { id: string; companyId: string }, actor: InteractionActor, texts: string[] = []) {
  await assertAgentInteraction(tx, { companyId: issue.companyId, actorAgentId: actor.agentId,
    operation: "edit", issueId: issue.id, lock: true });
  await assertAgentInteraction(tx, { companyId: issue.companyId, actorAgentId: actor.agentId,
    operation: "comment", issueId: issue.id, texts, lock: true });
  const runId = actor.runId ?? (actor.authorizationActor?.type === "agent" ? actor.authorizationActor.runId : null);
  if (!actor.agentId || !runId) return;
  // Keep the same issue -> run lock order as task mutation and checkout.
  await tx.select({ id: issues.id }).from(issues)
    .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId))).for("update");
  const source =
    actor.source ??
    (actor.authorizationActor?.type === "agent" ? actor.authorizationActor.source : null);
  await assertAgentRunWriteAllowed(tx, issue.companyId, {
    agentId: actor.agentId,
    runId,
    source,
  });
}

type CreateInteractionOptions = {
  /** Keep independently owned pending cards actionable. Internal runtime bridges use this. */
  supersedePendingSiblingInteractions?: boolean;
  /** Allow internal server-owned bridges (e.g. provider-native question bridge, MCP elicitation) to create human_only ask_user_questions attributed to an agent. */
  allowAgentHumanOnlyQuestion?: boolean;
  replayAcceptedInteractionIds?: readonly string[];
  requireAcceptedReplay?: boolean;
  /**
   * Run that proves the creating agent is working this issue, for callers that
   * cannot record it as sourceRunId (that would change replay identity and add
   * source-run validation). Only consulted for ownerless wake-target adoption.
   */
  wakeTargetRunId?: string;
  /** Runs before an ownerless issue is assigned to the creating agent. Throw to deny. */
  authorizeWakeTargetAdoption?: (scope: {
    issueId: string;
    projectId: string | null;
    parentIssueId: string | null;
    assigneeAgentId: string;
    assigneeUserId: null;
  }) => Promise<void>;
  /** Runs once, in the insert transaction, only when this call created the card (never on an idempotent replay). */
  afterInsertInTransaction?: (tx: Db, row: IssueThreadInteractionRow) => Promise<void>;
};

type InteractionWakeup = (
  agentId: string,
  options: {
    source: "automation";
    triggerDetail: "system";
    reason: "issue_commented";
    payload: Record<string, unknown>;
    idempotencyKey: string;
    allowRunCoalescing?: boolean;
    requestedByActorType: "system";
    requestedByActorId: string;
    contextSnapshot: Record<string, unknown>;
  },
) => Promise<unknown>;

export type IssueThreadInteractionServiceOptions = {
  resolvePullRequestState?: (
    companyId: string,
    reference: GitHubPullRequestReference,
    signal?: AbortSignal,
  ) => Promise<PullRequestMergeState>;
  wakeup?: InteractionWakeup;
  pullRequestCacheTtlMs?: number;
  now?: () => Date;
};

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type InteractionResolutionMutationOptions = {
  /** Confirmation accept/reject nested in an outer transaction must defer these
   * effects and flush them with the root database only after its commit. */
  deferConfirmationCommitEffects?: (effect: (committedDb: Db) => Promise<void>) => void;
  beforeResolveInTransaction?: (tx: DbTransaction) => Promise<void>;
  afterResolveInTransaction?: (
    tx: DbTransaction,
    interaction: IssueThreadInteraction,
  ) => Promise<void>;
};

const GITHUB_PULL_REQUEST_URL_PATTERN =
  /https:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)/gi;
const GITHUB_PULL_REQUEST_SHORTHAND_PATTERN =
  /(^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9][0-9]*)\b/g;
const MERGE_CONFIRMATION_INTENT_PATTERN =
  /^(?:please\s+)?(?:confirm(?:\s+that)?\s+.{0,80}\s+)?(?:merge|merged)\b|\bready\s+to\s+merge\b/i;
const MERGE_CONFIRMATION_ALLOWED_WORDS = new Set([
  "all",
  "and",
  "approved",
  "are",
  "both",
  "checks",
  "ci",
  "confirm",
  "github",
  "green",
  "is",
  "it",
  "link",
  "linked",
  "links",
  "merge",
  "merged",
  "merging",
  "passed",
  "passing",
  "please",
  "pr",
  "primary",
  "prs",
  "pull",
  "ready",
  "reference",
  "references",
  "request",
  "requests",
  "review",
  "secondary",
  "tests",
  "that",
  "the",
  "these",
  "this",
  "to",
  "url",
]);

function isMergeConfirmationOnlyText(value: string) {
  GITHUB_PULL_REQUEST_URL_PATTERN.lastIndex = 0;
  const withoutUrls = value.replace(
    GITHUB_PULL_REQUEST_URL_PATTERN,
    " pr_reference ",
  );
  GITHUB_PULL_REQUEST_SHORTHAND_PATTERN.lastIndex = 0;
  const withoutReferences = withoutUrls.replace(
    GITHUB_PULL_REQUEST_SHORTHAND_PATTERN,
    (_match, prefix: string) => `${prefix} pr_reference `,
  );
  const normalized = withoutReferences
    .replace(/\b(?:github-)?pr-[1-9][0-9]*\b/gi, " pr_reference ")
    .replace(/[`*_\[\]{}()<>:;,.!?"'=+&|\\/-]+/g, " ")
    .trim()
    .toLowerCase();
  if (!normalized) return true;
  return normalized
    .split(/\s+/)
    .every(
      (word) =>
        word === "pr_reference" || MERGE_CONFIRMATION_ALLOWED_WORDS.has(word),
    );
}

export function getMergeConfirmationPullRequestReferences(
  row: Pick<
    IssueThreadInteractionRow,
    "kind" | "title" | "summary" | "payload"
  >,
) {
  if (row.kind !== "request_confirmation") return [];
  const payload =
    row.payload &&
    typeof row.payload === "object" &&
    !Array.isArray(row.payload)
      ? (row.payload as unknown as Record<string, unknown>)
      : null;
  if (
    !payload ||
    payload.toolAction !== undefined ||
    payload.secretProposal !== undefined ||
    payload.projectGitAuthorization !== undefined
  )
    return [];

  const target =
    payload.target &&
    typeof payload.target === "object" &&
    !Array.isArray(payload.target)
      ? (payload.target as Record<string, unknown>)
      : null;
  // Plan/document confirmations and governed action cards must never inherit
  // merge-confirmation authority merely because their prose links to a PR.
  if (target?.type === "issue_document" || target?.type === "issue_attachment") return [];

  const intentValues = [
    row.title,
    row.summary,
    payload.prompt,
    payload.acceptLabel,
  ];
  const intentText = intentValues
    .filter((value): value is string => typeof value === "string")
    .join("\n");
  if (!MERGE_CONFIRMATION_INTENT_PATTERN.test(intentText)) return [];

  const trustedTextValues = [
    ...intentValues,
    payload.detailsMarkdown,
    target?.key,
    target?.label,
    target?.href,
  ];
  // System acceptance is intentionally fail-closed: after replacing recognized
  // PR references, every trusted field must contain merge-only vocabulary. This
  // prevents an otherwise valid merge prompt from smuggling an additional action
  // that a governed-action denylist did not anticipate.
  if (
    !trustedTextValues.every(
      (value) =>
        typeof value !== "string" || isMergeConfirmationOnlyText(value),
    )
  ) {
    return [];
  }

  return extractGitHubPullRequestReferences(trustedTextValues);
}

const ISSUE_THREAD_INTERACTION_IDEMPOTENCY_CONSTRAINT =
  "issue_thread_interactions_company_issue_idempotency_uq";

type IssueWakeTarget = {
  id: string;
  assigneeAgentId: string | null;
  assigneeUserId?: string | null;
  status: string;
  workMode?: string;
};

type ResolvedInteractionResult = {
  interaction: IssueThreadInteraction;
  createdIssues: IssueWakeTarget[];
  continuationIssue?: IssueWakeTarget | null;
};

export type IssueThreadInteractionRow = typeof issueThreadInteractions.$inferSelect;
type IssueTouchDb = Pick<Db, "update" | "transaction">;

function isNativeCompletionReview(
  row: Pick<IssueThreadInteractionRow, "kind" | "payload">,
) {
  if (row.kind !== "request_confirmation") return false;
  const payload =
    row.payload &&
    typeof row.payload === "object" &&
    !Array.isArray(row.payload)
      ? (row.payload as unknown as Record<string, unknown>)
      : {};
  const target =
    payload.target &&
    typeof payload.target === "object" &&
    !Array.isArray(payload.target)
      ? (payload.target as Record<string, unknown>)
      : {};
  return target.type === "custom" && target.key === "native_completion_review";
}

export const DEFAULT_RESOLVER_POLICY_BY_KIND: Record<
  IssueThreadInteractionKind,
  IssueThreadInteractionCanonicalResolverPolicy
> = {
  suggest_tasks: "anyone",
  ask_user_questions: "anyone",
  request_confirmation: "anyone",
  request_checkbox_confirmation: "anyone",
  request_item_verdicts: "anyone",
  request_decision_view: "anyone",
  connection_intent: "human_only",
  suggest_routine: "human_only",
  recommend_routine_template: "human_only",
  propose_responsibility_bar: "human_only",
  propose_automation: "human_only",
  propose_dashboard_changes: "human_only",
};

const RESOLVER_POLICY_RESTRICTION_RANK: Record<
  IssueThreadInteractionCanonicalResolverPolicy,
  number
> = {
  anyone: 0,
  not_creator: 1,
  human_only: 2,
};

export function resolveInteractionPolicy(args: {
  kind: IssueThreadInteractionKind;
  requested?: IssueThreadInteractionResolverPolicy;
  governance: InteractionResolverGovernance;
  hasToolAction: boolean;
  hasSecretProposal?: boolean;
}) {
  const kindGovernance = args.governance[args.kind];
  const requestedPolicyInput =
    args.requested ??
    kindGovernance?.defaultPolicy ??
    DEFAULT_RESOLVER_POLICY_BY_KIND[args.kind];
  const requestedResolverPolicy =
    normalizeIssueThreadInteractionResolverPolicy(requestedPolicyInput);
  const resolverPolicyProvenance: IssueThreadInteractionResolverPolicyProvenance =
    args.requested === undefined ? "inherited" : "explicit";

  let effectiveResolverPolicy = requestedResolverPolicy;
  let effectiveResolverPolicySource: IssueThreadInteractionEffectiveResolverPolicySource =
    "requested";
  if (args.hasToolAction || args.hasSecretProposal) {
    effectiveResolverPolicy = "human_only";
    effectiveResolverPolicySource = "governed_action";
  } else if (kindGovernance?.cap) {
    const cap = normalizeIssueThreadInteractionResolverPolicy(
      kindGovernance.cap,
    );
    if (
      RESOLVER_POLICY_RESTRICTION_RANK[cap] >
      RESOLVER_POLICY_RESTRICTION_RANK[effectiveResolverPolicy]
    ) {
      effectiveResolverPolicy = cap;
      effectiveResolverPolicySource = "company_cap";
    }
  }
  return {
    requestedResolverPolicy,
    effectiveResolverPolicy,
    resolverPolicyProvenance,
    effectiveResolverPolicySource,
  } as const;
}

function resolverActor(actor: InteractionActor) {
  if (actor.systemId)
    return { type: "system" as const, systemId: actor.systemId };
  if (actor.agentId) {
    return {
      type: "agent" as const,
      agentId: actor.agentId,
      runId: actor.runId,
      relayedHumanUserId: actor.relayedHumanUserId ?? null,
    };
  }
  if (actor.userId) return { type: "user" as const, userId: actor.userId };
  // Missing principals must fail closed. Internal maintenance paths that are
  // intentionally system-owned provide an explicit systemId.
  return { type: "agent" as const, agentId: null, runId: null };
}

function assertInteractionResolutionAllowed(
  current: IssueThreadInteractionRow,
  actor: InteractionActor,
) {
  return assertIssueThreadInteractionResolverAudience({
    actor: resolverActor(actor),
    interaction: current,
    additionalRestriction: actor.resolverPolicyRestriction,
    governedAction:
      current.kind === "request_confirmation" &&
      current.payload !== null &&
      typeof current.payload === "object" &&
      (("toolAction" in current.payload &&
        current.payload.toolAction !== undefined) ||
        ("secretProposal" in current.payload &&
          current.payload.secretProposal !== undefined) ||
        ("projectGitAuthorization" in current.payload && current.payload.projectGitAuthorization !== undefined)),
  });
}

type IssueResolutionContext = {
  id: string;
  companyId: string;
  identifier?: string | null;
  channelId?: string | null;
  status: string;
  executionRunId: string | null;
  hiddenAt?: Date | null;
  workMode: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  reviewPolicy: IssueReviewPolicy | null;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  responsibleUserId?: string | null;
  executionPolicy?: unknown;
  executionState?: unknown;
};

async function assertRequestConfirmationResolutionAllowedUnderLock(
  tx: Db,
  issue: IssueResolutionContext,
  interaction: IssueThreadInteractionRow,
  actor: InteractionActor,
) {
  if (isTerminalIssueStatus(issue.status)) {
    throw conflict(
      "Interaction is no longer actionable because the issue is closed",
    );
  }

  const isReviewVerdict =
    issue.status === "in_review" &&
    isRequestConfirmationLikeKind(interaction.kind) &&
    (await isIssueReviewVerdictInteraction(tx, { issue, interaction }));

  assertInteractionResolutionAllowed(interaction, actor);
  if (actor.agentId && isNativeCompletionReview(interaction)) {
    const target = (interaction.payload as { target?: { revisionId?: string } }).target;
    if (!actor.runId || !await getNativeReviewAssignment(tx, {
      companyId: issue.companyId, issueId: issue.id, agentId: actor.agentId,
      contextSnapshot: { nativeReviewInteractionId: interaction.id, nativeReviewDecisionId: target?.revisionId },
      actingRunId: actor.runId,
      issueExecutionRunId: issue.executionRunId,
    })) throw conflict("This completion review is no longer current or assigned to this agent.");
  }
  if (!isReviewVerdict) return;

  const verdictActor = actor.agentId
    ? { type: "agent" as const, id: actor.agentId }
    : actor.userId
      ? { type: "user" as const, id: actor.userId }
      : null;
  if (!verdictActor) {
    throw forbidden("A review verdict requires an authenticated agent or user");
  }
  await assertIssueReviewVerdictActorAllowed(tx, {
    issue,
    actor: verdictActor,
  });
}

const REQUEST_CONFIRMATION_INTERACTION_KINDS = [
  "request_confirmation",
  "request_checkbox_confirmation",
] as const;
type RequestConfirmationLikeKind =
  (typeof REQUEST_CONFIRMATION_INTERACTION_KINDS)[number];
type RequestConfirmationLikeInteraction =
  RequestConfirmationInteraction | RequestCheckboxConfirmationInteraction;

const TARGET_BOUND_INTERACTION_KINDS = [
  ...REQUEST_CONFIRMATION_INTERACTION_KINDS,
  "request_item_verdicts",
  "request_decision_view",
] as const;
type TargetBoundInteractionKind =
  (typeof TARGET_BOUND_INTERACTION_KINDS)[number];
type TargetBoundInteraction =
  | RequestConfirmationLikeInteraction
  | RequestItemVerdictsInteraction
  | RequestDecisionViewInteraction;

const USER_COMMENT_SUPERSEDABLE_INTERACTION_KINDS = [
  ...TARGET_BOUND_INTERACTION_KINDS,
  "ask_user_questions",
  "connection_intent",
] as const;
type UserCommentSupersedableKind =
  (typeof USER_COMMENT_SUPERSEDABLE_INTERACTION_KINDS)[number];
type UserCommentSupersedableInteraction =
  | TargetBoundInteraction
  | AskUserQuestionsInteraction
  | ConnectionIntentInteraction;

function isRequestConfirmationLikeKind(
  kind: string,
): kind is RequestConfirmationLikeKind {
  return (REQUEST_CONFIRMATION_INTERACTION_KINDS as readonly string[]).includes(
    kind,
  );
}

function isTargetBoundInteractionKind(
  kind: string,
): kind is TargetBoundInteractionKind {
  return (TARGET_BOUND_INTERACTION_KINDS as readonly string[]).includes(kind);
}

function isUserCommentSupersedableKind(
  kind: string,
): kind is UserCommentSupersedableKind {
  return (
    USER_COMMENT_SUPERSEDABLE_INTERACTION_KINDS as readonly string[]
  ).includes(kind);
}

function isEquivalentCreateRequest(
  row: IssueThreadInteractionRow,
  input: CreateIssueThreadInteraction,
  actor: InteractionActor,
  defaultAddresseeUserId: string | null = null,
) {
  return (
    row.kind === input.kind &&
    row.requestedResolverPolicy === input.resolverPolicy &&
    (row.addresseeAgentId ?? null) === (input.addresseeAgentId ?? null) &&
    (row.addresseeUserId ?? defaultAddresseeUserId) === (input.addresseeUserId ?? defaultAddresseeUserId) &&
    row.continuationPolicy === input.continuationPolicy &&
    (row.sourceCommentId ?? null) === (input.sourceCommentId ?? null) &&
    (row.sourceRunId ?? null) === (input.sourceRunId ?? null) &&
    (row.title ?? null) === (input.title ?? null) &&
    (row.summary ?? null) === (input.summary ?? null) &&
    (row.createdByAgentId ?? null) === (actor.agentId ?? null) &&
    (row.createdByUserId ?? null) === (actor.userId ?? null) &&
    isDeepStrictEqual(row.payload, input.payload)
  );
}

async function isEquivalentAcceptedReplay(
  db: Db,
  row: IssueThreadInteractionRow,
  input: CreateIssueThreadInteraction,
  actor: InteractionActor,
  replayAcceptedInteractionIds: readonly string[] = [],
  defaultAddresseeUserId: string | null = null,
) {
  if (
    !replayAcceptedInteractionIds.includes(row.id)
    || !isRequestConfirmationLikeKind(row.kind)
    || hasGovernedPayload(row.payload)
    || row.status !== "accepted"
    || row.result?.outcome !== "accepted"
    || !row.resolvedAt
    || !actor.agentId
    || !actor.runId
    || input.sourceRunId !== actor.runId
    || !row.sourceRunId
    || row.sourceRunId === actor.runId
    || !isEquivalentCreateRequest(row, { ...input, sourceRunId: row.sourceRunId }, actor, defaultAddresseeUserId)
  ) return false;
  const [latest] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, row.companyId),
    eq(issueThreadInteractions.issueId, row.issueId),
    inArray(issueThreadInteractions.kind, [...REQUEST_CONFIRMATION_INTERACTION_KINDS]),
  )).orderBy(desc(issueThreadInteractions.createdAt), desc(issueThreadInteractions.id)).limit(1);
  return latest?.id === row.id;
}

/**
 * Parse a stored interaction `result` blob tolerantly. Rows persisted by older
 * builds can carry a `result` shape that predates the current schema — e.g. a
 * legacy `outcome` value ("withdrawn_by_creator") no longer in the enum.
 * `hydrateInteraction` runs over every row in `listForIssue`, so a hard
 * `.parse()` on one stale row throws and 500s the *entire* issue's interaction
 * list — which bricks both the web thread and plugin consumers such as the
 * Slack gateway's notifier/digest/aging loops (LOOA-629). Degrade an
 * unparseable `result` to `null` (the interaction still lists; a
 * resolved-but-unparseable result is treated as absent) instead of throwing.
 */
function parseStoredInteractionResult<S extends z.ZodTypeAny>(
  schema: S,
  raw: unknown,
  row: Pick<IssueThreadInteractionRow, "id" | "kind">,
): z.infer<S> | null {
  if (raw == null) return null;
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  console.warn(
    `[paperclip] Dropping unparseable ${row.kind} interaction result for interaction ${row.id}`,
    parsed.error.issues,
  );
  return null;
}

// Older internal writers persisted custom identity and display text without the
// input length limits. Read those exact values across upgrades; never truncate
// an identity or relax target types, URLs, revisions, or resolution authority.
// New writes still use the strict shared payload schema.
const storedRequestConfirmationPayloadSchema = requestConfirmationPayloadSchema.extend({
  target: z.discriminatedUnion("type", [
    requestConfirmationIssueDocumentTargetSchema,
    requestConfirmationIssueAttachmentTargetSchema,
    requestConfirmationCustomTargetSchema.extend({
      key: z.string().trim().min(1),
      label: z.string().trim().min(1).nullable().optional(),
    }),
  ]).nullable().optional(),
});

function hydrateInteractionForIssue(
  row: IssueThreadInteractionRow,
  issue?: { status: string },
): IssueThreadInteraction {
  return hydrateInteraction(
    issue &&
      isTerminalIssueStatus(issue.status) &&
      row.status === "pending" &&
      !staysOpenOnTerminalIssue(row, issue.status)
      ? {
          ...row,
          status: "expired",
          result: buildAdministrativeOutcomeResult(row, "issue_closed"),
          resolvedAt: row.updatedAt,
        }
      : row,
  );
}

export function hydrateInteraction(
  row: IssueThreadInteractionRow,
): IssueThreadInteraction {
  const storedRequestedResolverPolicy =
    row.requestedResolverPolicy as IssueThreadInteractionResolverPolicy;
  const storedEffectiveResolverPolicy =
    row.effectiveResolverPolicy as IssueThreadInteractionResolverPolicy;
  const resolverPolicyProvenance =
    row.resolverPolicyProvenance ??
    (storedRequestedResolverPolicy === "board_only" ||
    storedRequestedResolverPolicy === "board_or_agents"
      ? "legacy_inherited_restriction"
      : "inherited");
  const canonicalizeStoredPolicy = (
    policy: IssueThreadInteractionResolverPolicy,
  ): IssueThreadInteractionCanonicalResolverPolicy =>
    canonicalizeStoredResolverPolicy(policy, resolverPolicyProvenance);
  const requestedResolverPolicy = canonicalizeStoredPolicy(
    storedRequestedResolverPolicy,
  );
  const effectiveResolverPolicy = canonicalizeStoredPolicy(
    storedEffectiveResolverPolicy,
  );
  const base = {
    ...row,
    idempotencyKey: row.idempotencyKey ?? null,
    addresseeAgentId: row.addresseeAgentId ?? null,
    addresseeUserId: row.addresseeUserId ?? null,
    status: row.status as IssueThreadInteraction["status"],
    continuationPolicy:
      row.continuationPolicy as IssueThreadInteraction["continuationPolicy"],
    resolverPolicy: requestedResolverPolicy,
    requestedResolverPolicy,
    effectiveResolverPolicy,
    resolverPolicyProvenance,
    effectiveResolverPolicySource:
      row.effectiveResolverPolicySource ?? "requested",
    legacyResolverPolicyAliases: {
      requested: legacyIssueThreadInteractionResolverPolicyAlias(
        requestedResolverPolicy,
      ),
      effective: legacyIssueThreadInteractionResolverPolicyAlias(
        effectiveResolverPolicy,
      ),
    },
  };

  switch (row.kind) {
    case "suggest_tasks":
      return {
        ...base,
        kind: "suggest_tasks",
        payload: suggestTasksPayloadSchema.parse(row.payload),
        result: parseStoredInteractionResult(
          suggestTasksResultSchema,
          row.result,
          row,
        ),
      } satisfies SuggestTasksInteraction;
    case "ask_user_questions":
      return {
        ...base,
        kind: "ask_user_questions",
        payload: askUserQuestionsPayloadSchema.parse(row.payload),
        result: parseStoredInteractionResult(
          askUserQuestionsResultSchema,
          row.result,
          row,
        ),
      } satisfies AskUserQuestionsInteraction;
    case "request_confirmation": {
      const payload = storedRequestConfirmationPayloadSchema.parse(row.payload);
      return {
        ...base,
        kind: "request_confirmation",
        payload,
        result: parseStoredInteractionResult(
          requestConfirmationResultSchema,
          row.result,
          row,
        ),
      } satisfies RequestConfirmationInteraction;
    }
    case "request_checkbox_confirmation":
      return {
        ...base,
        kind: "request_checkbox_confirmation",
        payload: requestCheckboxConfirmationPayloadSchema.parse(row.payload),
        result: parseStoredInteractionResult(
          requestCheckboxConfirmationResultSchema,
          row.result,
          row,
        ),
      } satisfies RequestCheckboxConfirmationInteraction;
    case "request_item_verdicts":
      return {
        ...base,
        kind: "request_item_verdicts",
        payload: requestItemVerdictsPayloadSchema.parse(row.payload),
        result: parseStoredInteractionResult(
          requestItemVerdictsResultSchema,
          row.result,
          row,
        ),
      } satisfies RequestItemVerdictsInteraction;
    case "request_decision_view":
      return {
        ...base,
        kind: "request_decision_view",
        payload: requestDecisionViewPayloadSchema.parse(row.payload),
        result: parseStoredInteractionResult(
          requestDecisionViewResultSchema,
          row.result,
          row,
        ),
      } satisfies RequestDecisionViewInteraction;
    case "connection_intent":
      return {
        ...base,
        kind: "connection_intent",
        payload: connectionIntentPayloadSchema.parse(row.payload),
        result: parseStoredInteractionResult(
          connectionIntentResultSchema,
          row.result,
          row,
        ),
      } satisfies ConnectionIntentInteraction;
    case "suggest_routine":
      return {
        ...base,
        kind: "suggest_routine",
        payload: suggestRoutinePayloadSchema.parse(row.payload),
        result: parseStoredInteractionResult(
          suggestRoutineResultSchema,
          row.result,
          row,
        ),
      } satisfies SuggestRoutineInteraction;
    case "recommend_routine_template":
      return {
        ...base,
        kind: "recommend_routine_template",
        payload: recommendRoutineTemplatePayloadSchema.parse(row.payload),
        result: parseStoredInteractionResult(
          recommendRoutineTemplateResultSchema,
          row.result,
          row,
        ),
      } satisfies RecommendRoutineTemplateInteraction;
    case "propose_responsibility_bar":
      return {
        ...base,
        kind: "propose_responsibility_bar",
        payload: proposeResponsibilityBarPayloadSchema.parse(row.payload),
        result: parseStoredInteractionResult(
          proposeResponsibilityBarResultSchema,
          row.result,
          row,
        ),
      } satisfies ProposeResponsibilityBarInteraction;
    case "propose_automation":
      return {
        ...base,
        kind: "propose_automation",
        payload: proposeAutomationPayloadSchema.parse(row.payload),
        result: parseStoredInteractionResult(
          proposeAutomationResultSchema,
          row.result,
          row,
        ),
      } satisfies ProposeAutomationInteraction;
    case "propose_dashboard_changes":
      return {
        ...base,
        kind: "propose_dashboard_changes",
        payload: proposeDashboardChangesPayloadSchema.parse(row.payload),
        result: parseStoredInteractionResult(
          proposeDashboardChangesResultSchema,
          row.result,
          row,
        ),
      } satisfies ProposeDashboardChangesInteraction;
    default:
      throw unprocessable(`Unknown interaction kind: ${row.kind}`);
  }
}

function interactionForCommentSupersession(row: IssueThreadInteractionRow) {
  try {
    return hydrateInteraction(row) as UserCommentSupersedableInteraction;
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    // The comment is useful even when a saved request cannot be decoded. Keep
    // that gate pending, refuse its normal resolution, and report only schema
    // locations, never payload/credential values. Valid siblings still expire.
    logger.warn({
      companyId: row.companyId, issueId: row.issueId, interactionId: row.id,
      kind: row.kind,
      validationIssues: error.issues.map(issue => ({ code: issue.code, path: issue.path })),
    }, "Saved interaction is invalid; leaving it pending while saving a comment");
    return null;
  }
}

async function touchIssue(db: IssueTouchDb, issueId: string, companyId: string) {
  await db.transaction(async tx => {
    await tx.update(issues).set({ updatedAt: new Date() }).where(eq(issues.id, issueId));
  });
}

function isTerminalIssueStatus(status: string) {
  return status === "done" || status === "cancelled";
}

/**
 * Throws 422 unless `userId` is a person who may answer requests on this task.
 * Interaction create (an explicit addressee) and attention transfer ("Route to
 * @x") both use it, so a card never goes to someone who cannot answer it.
 */
export async function assertInteractionAddresseeUserAvailable(
  db: Db,
  issue: { id: string; companyId: string },
  issueRow: Record<string, unknown> | undefined,
  userId: string,
) {
  const [user] = await db.select({ id: authUsers.id }).from(authUsers)
    .where(eq(authUsers.id, userId));
  const cloudManaged = isCloudManagedInstance();
  // No-login installs have an implicit board, which need not have an
  // auth row. Never infer this authority in authenticated/Cloud mode.
  const localImplicit = userId === "local-board"
    && !cloudManaged && resolveDeploymentMode() === "local_trusted";
  // Use the normal board mutation policy, including viewer restrictions,
  // local/instance-admin eligibility and Cloud's no-stale-admin rule.
  const decision = user || localImplicit ? await authorizationService(db).decide({
    actor: {
      type: "board",
      userId,
      source: localImplicit ? "local_implicit" : cloudManaged ? "cloud_tenant" : "session",
    },
    action: "issue:mutate",
    resource: { type: "issue", companyId: issue.companyId, issueId: issue.id, ...issueRow },
  }) : null;
  if (!decision?.allowed) {
    throw unprocessable("addresseeUserId must identify a user authorized to respond in this company", {
      code: "interaction_addressee_user_unavailable",
    });
  }
}

/** Routing changes the resolver addressee. Call under the task and interaction
 * row locks, and validate the proposed recipient with the resolution owner's
 * canonical audience and review-policy checks before changing that field. */
export async function assertInteractionRoutingRecipientAllowed(
  db: Db,
  issue: IssueResolutionContext,
  interaction: IssueThreadInteractionRow,
  userId: string,
) {
  await assertInteractionAddresseeUserAvailable(db, issue, issue, userId);
  await assertRequestConfirmationResolutionAllowedUnderLock(db, issue, {
    ...interaction, addresseeUserId: userId, addresseeAgentId: null,
  }, { userId });
}

/**
 * A routine offer belongs to finished work. It is actionable (and stays
 * pending) only while its task is done; an offer made before the agent's
 * completion lands is held out of the conversation until then.
 */
function isRoutineSuggestionOpenOnIssue(row: Pick<IssueThreadInteractionRow, "kind">, issueStatus: string) {
  return row.kind === "suggest_routine" && issueStatus === "done";
}

/**
 * A bar proposal is an optional card in a bar conversation: it never holds the
 * conversation open, and it stays actionable after the conversation task is
 * done (the agent may finish right after proposing). Only cancelling the
 * conversation withdraws it.
 */
function isBarProposalOpenOnIssue(row: Pick<IssueThreadInteractionRow, "kind">, issueStatus: string) {
  return row.kind === "propose_responsibility_bar" && issueStatus !== "cancelled";
}

/**
 * An automation proposal is, like a bar proposal, an optional card in its
 * conversation: it never holds the conversation open and stays actionable
 * after the conversation task is done. Only cancelling it withdraws it.
 */
function isAutomationProposalOpenOnIssue(row: Pick<IssueThreadInteractionRow, "kind">, issueStatus: string) {
  return row.kind === "propose_automation" && issueStatus !== "cancelled";
}

/**
 * Proposed dashboard changes are, like a bar proposal, an optional card in
 * their conversation: they never hold it open and stay actionable after the
 * conversation task is done. Only cancelling it withdraws them.
 */
function isDashboardChangesOpenOnIssue(row: Pick<IssueThreadInteractionRow, "kind">, issueStatus: string) {
  return row.kind === "propose_dashboard_changes" && issueStatus !== "cancelled";
}

/**
 * A routine template recommendation is an optional inline card: it never holds
 * the conversation open and stays actionable after the task is done. Only
 * cancelling the task withdraws it.
 */
function isRoutineTemplateOfferOpenOnIssue(row: Pick<IssueThreadInteractionRow, "kind">, issueStatus: string) {
  return row.kind === "recommend_routine_template" && issueStatus !== "cancelled";
}

/** Cards that stay pending on a finished task instead of reading as expired. */
function staysOpenOnTerminalIssue(row: Pick<IssueThreadInteractionRow, "kind">, issueStatus: string) {
  return isRoutineSuggestionOpenOnIssue(row, issueStatus) || isRoutineTemplateOfferOpenOnIssue(row, issueStatus)
    || isBarProposalOpenOnIssue(row, issueStatus)
    || isAutomationProposalOpenOnIssue(row, issueStatus) || isDashboardChangesOpenOnIssue(row, issueStatus);
}

function isHeldRoutineSuggestion(row: Pick<IssueThreadInteractionRow, "kind" | "status">, issueStatus: string | undefined) {
  return row.kind === "suggest_routine" && row.status === "pending"
    && issueStatus !== undefined && !isTerminalIssueStatus(issueStatus);
}

function interactionNotFoundError() {
  return notFound("Interaction not found", { code: "interaction_not_found" });
}

function interactionIssueClosedError() {
  return issueThreadInteractionResolutionError(
    409,
    "interaction_issue_closed",
    "Interaction is no longer actionable because the issue is closed",
  );
}

function interactionAlreadyResolvedError() {
  return issueThreadInteractionResolutionError(
    409,
    "interaction_already_resolved",
    "Interaction has already been resolved",
  );
}

function interactionTerminalError(row: { status: string; result?: unknown }) {
  const result =
    row.result && typeof row.result === "object" && !Array.isArray(row.result)
      ? (row.result as unknown as Record<string, unknown>)
      : null;
  if (result?.outcome === "stale_target") {
    return issueThreadInteractionResolutionError(
      409,
      "interaction_stale_target",
      "Interaction target is stale",
    );
  }
  if (
    result?.outcome === "superseded_by_comment" ||
    result?.outcome === "superseded_by_newer_request"
  ) {
    return issueThreadInteractionResolutionError(
      409,
      "interaction_superseded",
      "Interaction has been superseded",
    );
  }
  if (result?.outcome === "issue_closed") return interactionIssueClosedError();
  return issueThreadInteractionResolutionError(
    409,
    "interaction_already_resolved",
    "Interaction has already been resolved",
  );
}

function shouldReturnAcceptedConfirmationToCreatorAgent(args: {
  issue: IssueResolutionContext;
  current: IssueThreadInteractionRow;
  actor: InteractionActor;
}) {
  if (!isRequestConfirmationLikeKind(args.current.kind)) return false;
  if (!args.current.createdByAgentId) return false;
  if (!args.actor.userId) return false;
  if (isTerminalIssueStatus(args.issue.status)) return false;
  if (args.issue.assigneeAgentId) {
    return (
      args.issue.status === "in_review" &&
      args.issue.assigneeAgentId === args.current.createdByAgentId
    );
  }
  return Boolean(args.issue.assigneeUserId);
}

function shouldSupersedeInteractionOnUserComment(interaction: UserCommentSupersedableInteraction) {
  if (interaction.kind === "connection_intent") return false;
  if (interaction.kind === "request_confirmation" && (interaction.payload.toolAction || interaction.payload.projectGitAuthorization)) return false;
  return interaction.payload.supersedeOnUserComment === true;
}

function normalizeCreateInteractionInput(
  input: CreateIssueThreadInteraction,
): CreateIssueThreadInteraction {
  switch (input.kind) {
    case "ask_user_questions":
      return {
        ...input,
        payload: {
          ...input.payload,
          supersedeOnUserComment: input.payload.supersedeOnUserComment ?? false,
        },
      };
    case "request_confirmation":
      return {
        ...input,
        payload: {
          ...input.payload,
          supersedeOnUserComment: input.payload.supersedeOnUserComment ?? false,
        },
      };
    case "request_checkbox_confirmation":
      return {
        ...input,
        payload: {
          ...input.payload,
          supersedeOnUserComment: input.payload.supersedeOnUserComment ?? false,
        },
      };
    case "request_item_verdicts":
      return {
        ...input,
        payload: {
          ...input.payload,
          supersedeOnUserComment: input.payload.supersedeOnUserComment ?? false,
        },
      };
    case "request_decision_view":
      return {
        ...input,
        payload: {
          ...input.payload,
          supersedeOnUserComment: input.payload.supersedeOnUserComment ?? false,
        },
      };
    default:
      return input;
  }
}

function buildSupersededByCommentResult(
  row: IssueThreadInteractionRow,
  commentId: string,
) {
  if (row.kind === "connection_intent") {
    return {
      version: 1,
      outcome: "expired",
      reason: "Superseded by a newer user comment",
    } as const;
  }
  if (row.kind === "ask_user_questions") {
    return {
      version: 1,
      answers: [],
      expirationReason: "superseded_by_comment",
      commentId,
      summaryMarkdown: null,
    } as const;
  }

  if (row.kind === "request_item_verdicts") {
    const interaction = hydrateInteraction(
      row,
    ) as RequestItemVerdictsInteraction;
    return {
      version: 1,
      outcome: "superseded_by_comment",
      complete: false,
      items: interaction.result?.items ?? [],
      commentId,
    } satisfies RequestItemVerdictsResult;
  }

  return {
    version: 1,
    outcome: "superseded_by_comment",
    commentId,
  } as const;
}

function buildStaleTargetResult(
  row: IssueThreadInteractionRow,
  staleTarget: RequestConfirmationTarget | null,
) {
  if (row.kind === "request_item_verdicts") {
    const interaction = hydrateInteraction(
      row,
    ) as RequestItemVerdictsInteraction;
    return {
      version: 1,
      outcome: "stale_target",
      complete: false,
      items: interaction.result?.items ?? [],
      staleTarget,
    } satisfies RequestItemVerdictsResult;
  }

  return {
    version: 1,
    outcome: "stale_target",
    staleTarget,
  } as const;
}

function buildSupersededByNewerRequestResult(replacementInteractionId: string) {
  return {
    version: 1,
    outcome: "superseded_by_newer_request",
    supersededByInteractionId: replacementInteractionId,
  } as const;
}

// An agent that posts a fresh ask_user_questions while its own earlier ones on
// the same issue are still pending has replaced them — the newer card carries
// the real ask, so the stale siblings auto-expire (PAP-437). Mirrors the
// `superseded_by_comment` shape (ask_user_questions results key expiry off
// `expirationReason`, not `outcome`) so the UI can hide them cleanly.
function buildSupersededByNewerInteractionResult(
  replacementInteractionId: string,
) {
  return {
    version: 1,
    answers: [],
    expirationReason: "superseded_by_newer_interaction",
    supersededByInteractionId: replacementInteractionId,
    summaryMarkdown: null,
  } as const;
}

// Scope matches the chat's direct-task projection (conversation-decision-receipts):
// the onboarding task this chat's user created and assigned to this agent.
async function supersedeOnboardingTaskQuestionsMovedToChat(
  tx: Db,
  input: {
    companyId: string;
    agentId: string;
    conversationUserId: string;
    replacementInteractionId: string;
    actor: InteractionActor;
    conversationIssue: { id: string; identifier: string | null };
    postCommitActivityPublications: ActivityPublication[];
    postCommitIssueActions: IssuePostCommitAction[];
  },
) {
  // Lock the onboarding tasks before their questions, matching the
  // task-then-question order of question creation on the task itself.
  const onboardingTaskIds = (await tx.select({ id: issues.id }).from(issues).where(and(
    eq(issues.companyId, input.companyId),
    eq(issues.originKind, "onboarding_first_task"),
    isNull(issues.conversationAgentId),
    eq(issues.assigneeAgentId, input.agentId),
    eq(issues.createdByUserId, input.conversationUserId),
  )).orderBy(asc(issues.id)).for("update")).map(task => task.id);
  if (onboardingTaskIds.length === 0) return [];
  const now = new Date();
  const rows = await tx
    .update(issueThreadInteractions)
    .set({
      status: "expired",
      result: buildSupersededByNewerInteractionResult(input.replacementInteractionId),
      resolvedByAgentId: input.agentId,
      resolvedByUserId: input.actor.userId ?? null,
      resolvedAt: now,
      updatedAt: now,
    })
    .where(and(
      eq(issueThreadInteractions.companyId, input.companyId),
      inArray(issueThreadInteractions.issueId, onboardingTaskIds),
      eq(issueThreadInteractions.kind, "ask_user_questions"),
      eq(issueThreadInteractions.createdByAgentId, input.agentId),
      eq(issueThreadInteractions.status, "pending"),
      // Only cards the chat owner sees mirrored in this chat; a question for
      // another person or agent is not replaced by this chat's card.
      isNull(issueThreadInteractions.addresseeAgentId),
      or(isNull(issueThreadInteractions.addresseeUserId),
        eq(issueThreadInteractions.addresseeUserId, input.conversationUserId)),
    ))
    .returning();
  for (const issueId of new Set(rows.map(row => row.issueId))) {
    await cancelPendingIssueInteractionChatPublications(tx, {
      companyId: input.companyId,
      issueId,
      interactionIds: rows.filter(row => row.issueId === issueId).map(row => row.id),
    });
  }
  for (const row of rows) {
    await enqueueTerminalIssueInteractionChatPublications(tx, hydrateInteraction(row));
  }
  for (const issueId of new Set(rows.map(row => row.issueId))) {
    await completeOnboardingTaskMovedToChat(tx, { ...input, issueId });
  }
  return rows;
}

// The onboarding task was waiting in review on the interview that just moved
// to chat. Nothing drives it any more, so it would surface as a stalled review
// asking the user how an internal task continues. Close it with a link to the
// chat instead. A task still waiting on another pending card stays open.
async function completeOnboardingTaskMovedToChat(
  tx: Db,
  input: {
    companyId: string;
    agentId: string;
    issueId: string;
    conversationIssue: { id: string; identifier: string | null };
    postCommitActivityPublications: ActivityPublication[];
    postCommitIssueActions: IssuePostCommitAction[];
  },
) {
  // The caller already holds this task's row lock.
  const [task] = await tx.select({ id: issues.id, status: issues.status, identifier: issues.identifier })
    .from(issues)
    .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)));
  if (task?.status !== "in_review") return;
  const [stillPending] = await tx.select({ id: issueThreadInteractions.id })
    .from(issueThreadInteractions)
    .where(and(
      eq(issueThreadInteractions.companyId, input.companyId),
      eq(issueThreadInteractions.issueId, task.id),
      eq(issueThreadInteractions.status, "pending"),
    ))
    .limit(1);
  if (stillPending) return;
  const chatRef = input.conversationIssue.identifier ?? input.conversationIssue.id;
  const svc = issueService(tx);
  const comment = await svc.addComment(
    task.id,
    `Onboarding continues in [chat](/issues/${chatRef}). This task is closed so nothing is left waiting here.`,
    {},
    { authorType: "system" },
    tx,
  );
  const updated = await svc.update(task.id, { status: "done", actorAgentId: input.agentId }, tx,
    input.postCommitActivityPublications, input.postCommitIssueActions);
  if (!updated) return;
  await logActivity(tx, {
    companyId: input.companyId,
    actorType: "agent",
    actorId: input.agentId,
    agentId: input.agentId,
    action: "issue.updated",
    entityType: "issue",
    entityId: task.id,
    issueId: task.id,
    details: {
      status: "done",
      identifier: task.identifier,
      source: "onboarding_moved_to_chat",
      conversationIssueId: input.conversationIssue.id,
      commentId: comment.id,
      _previous: { status: task.status },
    },
  }, input.postCommitActivityPublications);
}

function buildAdministrativeOutcomeResult(
  row: IssueThreadInteractionRow,
  outcome: "withdrawn" | "issue_closed" | "addressee_deleted",
  reason: string | null = null,
) {
  if (row.kind === "connection_intent") {
    return { version: 1, outcome: "expired", reason } as const;
  }
  if (row.kind === "ask_user_questions") {
    return {
      version: 1,
      outcome,
      reason,
      answers: [],
      summaryMarkdown: null,
    } as const;
  }
  if (row.kind === "request_item_verdicts") {
    const interaction = hydrateInteraction(
      row,
    ) as RequestItemVerdictsInteraction;
    return {
      version: 1,
      outcome,
      reason,
      complete: false,
      items: interaction.result?.items ?? [],
    } satisfies RequestItemVerdictsResult;
  }
  return {
    version: 1,
    outcome,
    reason,
    ...(linkedSecretProposalId(row)
      ? {
          secretProposal: {
            version: 1,
            status: outcome === "withdrawn" ? "withdrawn" : "expired",
            updatedAt: new Date().toISOString(),
          },
        }
      : {}),
  } as const;
}

function buildSkippedOutcomeResult(
  row: IssueThreadInteractionRow,
  reason: string | null,
) {
  if (row.kind === "ask_user_questions") {
    return {
      version: 1,
      outcome: "skipped",
      reason,
      answers: [],
      cancelled: true,
      cancellationReason: reason,
      summaryMarkdown: null,
    } as const;
  }
  if (row.kind === "request_item_verdicts") {
    const interaction = hydrateInteraction(
      row,
    ) as RequestItemVerdictsInteraction;
    return {
      version: 1,
      outcome: "skipped",
      reason,
      complete: false,
      items: interaction.result?.items ?? [],
    } satisfies RequestItemVerdictsResult;
  }
  if (row.kind === "suggest_tasks") {
    return {
      version: 1,
      outcome: "skipped",
      reason,
      createdTasks: [],
      skippedClientKeys: [],
    } as const;
  }
  return { version: 1, outcome: "skipped", reason } as const;
}

// Rollback sentinel: the interaction was resolved by another actor between the
// pending-rows read and the conditional update, so the enclosing transaction's
// tool-action revocation must be undone.
class InteractionResolvedConcurrentlyError extends Error {
  constructor() {
    super("Interaction was resolved concurrently");
  }
}

// A request_confirmation card can govern a parked tool call via a linked
// tool_action_requests row. Administrative resolutions (withdraw, terminal-issue
// expiry) must settle that row too, or the parked call stays approvable under
// its own one-hour lifecycle after its card is gone.
async function hasLinkedToolActionRequests(db: Pick<Db, "select">, companyId: string, interactionIds: string[]) {
  if (interactionIds.length === 0) return false;
  const [request] = await db.select({ id: toolActionRequests.id }).from(toolActionRequests)
    .where(and(eq(toolActionRequests.companyId, companyId), inArray(toolActionRequests.interactionId, interactionIds)))
    .limit(1);
  return request !== undefined;
}

async function notifyToolProjectionForInteractions(db: Pick<Db, "select">, companyId: string, interactionIds: string[]) {
  // The persisted link also covers legacy cards without current payload flags.
  if (await hasLinkedToolActionRequests(db, companyId, interactionIds))
    await notifyDeliveryWork(db, DELIVERY_QUEUES.toolReviewProjection, companyId);
}

async function resolveLinkedToolActionRequests(
  db: Pick<Db, "select" | "update">,
  interaction: Pick<IssueThreadInteractionRow, "id" | "companyId" | "kind">,
  outcome: {
    status: "expired" | "cancelled";
    fromStatuses: Array<"pending" | "approved">;
    actor: InteractionActor;
    now: Date;
  },
) {
  if (interaction.kind !== "request_confirmation" ||
    !(await hasLinkedToolActionRequests(db, interaction.companyId, [interaction.id]))) return;
  await notifyToolReviewChange(db, interaction.companyId);
  await db
    .update(toolActionRequests)
    .set({
      status: outcome.status,
      resolvedByAgentId: outcome.actor.agentId ?? null,
      resolvedByUserId: outcome.actor.userId ?? null,
      resolvedAt: outcome.now,
      updatedAt: outcome.now,
    })
    .where(
      and(
        eq(toolActionRequests.companyId, interaction.companyId),
        eq(toolActionRequests.interactionId, interaction.id),
        inArray(toolActionRequests.status, outcome.fromStatuses),
      ),
    );
}

function linkedSecretProposalId(
  interaction: Pick<IssueThreadInteractionRow, "kind" | "payload">,
) {
  if (interaction.kind !== "request_confirmation") return null;
  const payload =
    interaction.payload &&
    typeof interaction.payload === "object" &&
    !Array.isArray(interaction.payload)
      ? (interaction.payload as unknown as Record<string, unknown>)
      : null;
  const secretProposal =
    payload?.secretProposal &&
    typeof payload.secretProposal === "object" &&
    !Array.isArray(payload.secretProposal)
      ? (payload.secretProposal as Record<string, unknown>)
      : null;
  return typeof secretProposal?.proposalId === "string"
    ? secretProposal.proposalId
    : null;
}

function toSecretProposalAuthorizationActor(
  actor: InteractionActor,
  companyId: string,
): AuthorizationActor | null {
  if (actor.authorizationActor) return actor.authorizationActor;
  if (actor.userId) {
    return {
      type: "board",
      userId: actor.userId,
      ...(actor.source
        ? { source: actor.source as AuthorizationActor["source"] }
        : {}),
    };
  }
  if (actor.agentId) {
    return {
      type: "agent",
      agentId: actor.agentId,
      companyId,
      runId: actor.runId ?? null,
    };
  }
  return null;
}

async function assertLinkedSecretProposalActorAllowed(
  db: Db,
  companyId: string,
  proposal: {
    kind: string;
    targetId: string | null;
    proposedByAgentId: string;
    selfEnvVarName?: string | null;
  },
  actor: InteractionActor,
  mode: "resolve" | "withdraw",
) {
  if (mode === "withdraw") {
    const isAgentActor =
      actor.authorizationActor?.type === "agent" ||
      (!actor.authorizationActor && Boolean(actor.agentId) && !actor.userId);
    if (isAgentActor) {
      const agentId = actor.agentId ?? actor.authorizationActor?.agentId ?? null;
      if (agentId && proposal.proposedByAgentId === agentId) return;
      throw forbidden(
        "Only the proposing agent or an authorized resolver may withdraw a secret proposal interaction",
      );
    }
  }
  const authActor = toSecretProposalAuthorizationActor(actor, companyId);
  if (!authActor) {
    throw forbidden(
      "Authorized resolver required for secret proposal interaction",
    );
  }
  await assertCanResolveProposal({
    db,
    actor: authActor,
    companyId,
    proposal,
  });
}

async function lockLinkedSecretProposal(
  db: Db,
  interaction: Pick<
    IssueThreadInteractionRow,
    "id" | "companyId" | "kind" | "payload"
  >,
) {
  const proposalId = linkedSecretProposalId(interaction);
  if (!proposalId) return null;
  const [proposal] = await db
    .select({
      id: companySecretProposals.id,
      kind: companySecretProposals.kind,
      targetId: companySecretProposals.targetId,
      proposedByAgentId: companySecretProposals.proposedByAgentId,
      selfEnvVarName: companySecretProposals.selfEnvVarName,
      status: companySecretProposals.status,
    })
    .from(companySecretProposals)
    .where(
      and(
        eq(companySecretProposals.id, proposalId),
        eq(companySecretProposals.companyId, interaction.companyId),
        eq(companySecretProposals.interactionId, interaction.id),
      ),
    )
    .for("update");
  return proposal ?? null;
}

async function resolveLinkedSecretProposal(
  db: Db,
  interaction: Pick<
    IssueThreadInteractionRow,
    "id" | "companyId" | "kind" | "payload"
  >,
  outcome: {
    status: "rejected" | "withdrawn" | "expired";
    authorizationMode?: "resolve" | "withdraw";
    actor: InteractionActor;
    reason?: string | null;
    now: Date;
  },
) {
  const proposalId = linkedSecretProposalId(interaction);
  if (!proposalId) return;
  const existingProposal = await lockLinkedSecretProposal(db, interaction);
  if (!existingProposal || existingProposal.status !== "pending") {
    throw conflict("Linked secret proposal is no longer pending");
  }
  const authMode =
    outcome.authorizationMode ??
    (outcome.status === "withdrawn" ? "withdraw" : "resolve");
  await assertLinkedSecretProposalActorAllowed(
    db,
    interaction.companyId,
    existingProposal,
    outcome.actor,
    authMode,
  );
  await notifyDeliveryWork(db, DELIVERY_QUEUES.secretProposalExpiry, interaction.companyId);
  const [proposal] = await db
    .update(companySecretProposals)
    .set({
      status: outcome.status,
      resolvedByUserId: outcome.actor.userId ?? null,
      resolvedAt: outcome.now,
      resolutionReason: outcome.reason ?? null,
      valueCiphertext: null,
      ciphertextScrubbedAt: outcome.now,
      updatedAt: outcome.now,
    })
    .where(
      and(
        eq(companySecretProposals.id, proposalId),
        eq(companySecretProposals.companyId, interaction.companyId),
        eq(companySecretProposals.interactionId, interaction.id),
        eq(companySecretProposals.status, "pending"),
      ),
    )
    .returning();
  if (!proposal) throw conflict("Linked secret proposal is no longer pending");
  const actorType = outcome.actor.userId
    ? ("user" as const)
    : outcome.actor.agentId
      ? ("agent" as const)
      : ("system" as const);
  const actorId =
    outcome.actor.userId ??
    outcome.actor.agentId ??
    outcome.actor.systemId ??
    "system";
  await cascadeRejectDependentProposals(db, proposal, outcome.status, {
    actorType,
    actorId,
    resolvedByUserId: outcome.actor.userId ?? null,
    now: outcome.now,
  });
  await logActivity(db, {
    companyId: interaction.companyId,
    actorType,
    actorId,
    action: `secret.proposal.${outcome.status}`,
    entityType: "company_secret_proposal",
    entityId: proposal.id,
    agentId: proposal.proposedByAgentId,
    runId: proposal.originRunId,
    details: {
      ciphertextScrubbed: true,
      issueId: proposal.originIssueId,
      interactionId: interaction.id,
      reason: outcome.reason ?? null,
    },
  });
}

function resolveActorKind(
  interaction: Pick<
    IssueThreadInteraction,
    "resolvedByAgentId" | "resolvedByUserId"
  >,
) {
  if (interaction.resolvedByAgentId) return "agent";
  if (interaction.resolvedByUserId) return "user";
  return "system";
}

function resolveCreatorKind(
  interaction: Pick<
    IssueThreadInteraction,
    "createdByAgentId" | "createdByUserId"
  >,
) {
  if (interaction.createdByAgentId) return "agent";
  if (interaction.createdByUserId) return "user";
  return undefined;
}

function deriveTargetType(interaction: IssueThreadInteraction) {
  switch (interaction.kind) {
    case "request_confirmation":
    case "request_checkbox_confirmation":
    case "request_item_verdicts":
    case "request_decision_view":
      return interaction.payload.target?.type ?? "none";
    default:
      return "none";
  }
}

function deriveResolutionReason(interaction: IssueThreadInteraction) {
  switch (interaction.status) {
    case "accepted":
      return "accepted";
    case "rejected":
      return "rejected";
    case "cancelled":
      if (
        interaction.result &&
        "outcome" in interaction.result &&
        interaction.result.outcome === "skipped"
      ) {
        return "skipped";
      }
      return "cancelled";
    case "expired": {
      if (interaction.kind === "connection_intent") {
        return interaction.result?.outcome ?? "expired";
      }
      if (interaction.kind === "ask_user_questions") {
        return interaction.result?.expirationReason ?? "expired";
      }
      if (
        interaction.kind === "request_confirmation" ||
        interaction.kind === "request_checkbox_confirmation"
      ) {
        return interaction.result?.outcome ?? "expired";
      }
      if (interaction.kind === "request_item_verdicts" || interaction.kind === "request_decision_view") {
        return interaction.result?.outcome ?? "expired";
      }
      return "expired";
    }
    case "answered": {
      if (interaction.kind === "request_item_verdicts" || interaction.kind === "request_decision_view") {
        return interaction.result?.outcome ?? "answered";
      }
      return "answered";
    }
    default:
      return undefined;
  }
}

function nonNegativeInteger(value: number) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

function buildInteractionResolvedCounts(
  interaction: IssueThreadInteraction,
  args?: {
    createdTaskCount?: number;
  },
) {
  switch (interaction.kind) {
    case "suggest_tasks":
      return {
        createdTaskCount: nonNegativeInteger(args?.createdTaskCount ?? 0),
        skippedTaskCount: nonNegativeInteger(
          interaction.result?.skippedClientKeys?.length ?? 0,
        ),
      };
    case "request_checkbox_confirmation":
      return {
        optionCount: nonNegativeInteger(interaction.payload.options.length),
        selectedOptionCount: nonNegativeInteger(
          interaction.result?.selectedOptionIds?.length ?? 0,
        ),
      };
    case "ask_user_questions":
      return {
        questionCount: nonNegativeInteger(interaction.payload.questions.length),
        answeredQuestionCount: nonNegativeInteger(
          interaction.result?.answers?.length ?? 0,
        ),
      };
    case "request_item_verdicts":
      return {
        itemCount: nonNegativeInteger(interaction.payload.items.length),
        resolvedItemCount: nonNegativeInteger(
          interaction.result?.items?.length ?? 0,
        ),
      };
    default:
      return {};
  }
}

async function fetchCreatorAgentRoleById(
  db: Pick<Db, "select">,
  interactions: readonly IssueThreadInteraction[],
) {
  const creatorAgentIds = [
    ...new Set(
      interactions
        .map((interaction) => interaction.createdByAgentId)
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  if (creatorAgentIds.length === 0) return new Map<string, string | null>();

  const rows = await db
    .select({
      id: agents.id,
      role: agents.role,
    })
    .from(agents)
    .where(inArray(agents.id, creatorAgentIds));

  return new Map(rows.map((row) => [row.id, row.role] as const));
}

const HUMAN_RESOLVED_INTERACTION_STATUSES = new Set([
  "accepted",
  "rejected",
  "answered",
  "responded",
  "decided",
]);

async function emitInteractionResolvedTelemetry(
  db: Pick<Db, "select">,
  interaction: IssueThreadInteraction,
  args?: {
    createdTaskCount?: number;
    creatorRoleByAgentId?: ReadonlyMap<string, string | null>;
  },
) {
  if (
    interaction.resolvedByUserId &&
    HUMAN_RESOLVED_INTERACTION_STATUSES.has(interaction.status) &&
    typeof (db as Partial<Db>).transaction === "function"
  ) {
    void decisionPrioritizationService(db as Db)
      .recordBehaviorForCard({
        companyId: interaction.companyId,
        userId: interaction.resolvedByUserId,
        sourceKind: "issue_thread_interaction",
        sourceId: interaction.id,
        action: "resolved",
        fallbackTitle: interaction.title,
      })
      .catch(() => {});
  }

  const telemetryClient = getTelemetryClient();
  if (!telemetryClient) return;

  try {
    let roleByAgentId =
      args?.creatorRoleByAgentId ?? new Map<string, string | null>();
    if (!args?.creatorRoleByAgentId) {
      try {
        roleByAgentId = await fetchCreatorAgentRoleById(db, [interaction]);
      } catch (error) {
        console.error(
          "[paperclip] Failed to load interaction.resolved creator role",
          error,
        );
      }
    }
    const creatorAgentRole = interaction.createdByAgentId
      ? (roleByAgentId.get(interaction.createdByAgentId) ?? undefined)
      : undefined;

    withTelemetryCompany(interaction.companyId, () => trackInteractionResolved(telemetryClient, {
      interactionKind:
        interaction.kind === "connection_intent" || interaction.kind === "suggest_routine"
          || interaction.kind === "recommend_routine_template"
          || interaction.kind === "propose_responsibility_bar" || interaction.kind === "propose_automation"
          || interaction.kind === "propose_dashboard_changes" ? "other" : interaction.kind,
      status: interaction.status,
      resolvedByKind: resolveActorKind(interaction),
      resolutionReason: deriveResolutionReason(interaction),
      createdByKind: resolveCreatorKind(interaction),
      creatorAgentRole,
      continuationPolicy: interaction.continuationPolicy,
      targetType: deriveTargetType(interaction),
      ...buildInteractionResolvedCounts(interaction, {
        createdTaskCount: args?.createdTaskCount,
      }),
      legacyInheritedRestriction:
        interaction.resolverPolicyProvenance === "legacy_inherited_restriction",
    }));
  } catch (error) {
    console.error(
      "[paperclip] Failed to emit interaction.resolved telemetry",
      error,
    );
  }
}

function telemetryInteractionKind(kind: IssueThreadInteractionKind) {
  return kind === "connection_intent" || kind === "suggest_routine"
    || kind === "recommend_routine_template"
    || kind === "propose_responsibility_bar" || kind === "propose_automation"
    || kind === "propose_dashboard_changes"
    ? "other"
    : kind;
}

export async function emitInteractionCreatedTelemetry(
  db: Pick<Db, "transaction">,
  { issue, ...args }: {
    issue: { id: string; companyId: string };
    interactionKind: IssueThreadInteractionKind;
    usedDeprecatedResolverPolicyAlias: boolean;
  },
) {
  const telemetryClient = getTelemetryClient();
  if (!telemetryClient) return;
  // Only Cloud direct delivery attributes events to a person, so only it needs
  // the task owner. Self-hosted installs make no extra read.
  const task = telemetryClient.privateRefsHashed === false
    ? await readTaskOwnerForTelemetry(db, issue)
    : null;
  emitInteractionCreatedAfterCommit({
    companyId: issue.companyId,
    taskId: issue.id,
    task,
    usedDeprecatedResolverPolicyAlias: args.usedDeprecatedResolverPolicyAlias,
    interactionKind: telemetryInteractionKind(args.interactionKind),
  });
}

// Callers may hand us an open transaction. Run this best-effort read in its
// own (nested => savepoint) transaction so a failed telemetry read can never
// abort the caller's transaction and roll back the interaction.
function readTaskOwnerForTelemetry(
  db: Pick<Db, "transaction">,
  issue: { id: string; companyId: string },
) {
  return db
    .transaction(async (read) => (await read
      .select({ createdByUserId: issues.createdByUserId, responsibleUserId: issues.responsibleUserId })
      .from(issues)
      .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
      .limit(1))[0] ?? null)
    .catch((err: unknown) => {
      logger.warn({ err, issueId: issue.id }, "failed to read task owner for interaction telemetry");
      return null;
    });
}

async function emitResolvedInteractionsTelemetry(
  db: Pick<Db, "select">,
  interactions: readonly IssueThreadInteraction[],
) {
  if (interactions.length === 0 || !getTelemetryClient()) return;
  let roleByAgentId = new Map<string, string | null>();
  try {
    roleByAgentId = await fetchCreatorAgentRoleById(db, interactions);
  } catch (error) {
    console.error(
      "[paperclip] Failed to load interaction.resolved creator roles",
      error,
    );
  }
  await Promise.all(
    interactions.map((interaction) =>
      emitInteractionResolvedTelemetry(db, interaction, {
        creatorRoleByAgentId: roleByAgentId,
      }),
    ),
  );
}

function isCommentAtOrAfterInteraction(args: {
  commentCreatedAt: Date | string;
  interactionCreatedAt: Date | string;
}) {
  const commentCreatedAtMs = new Date(args.commentCreatedAt).getTime();
  const interactionCreatedAtMs = new Date(args.interactionCreatedAt).getTime();
  if (
    !Number.isFinite(commentCreatedAtMs) ||
    !Number.isFinite(interactionCreatedAtMs)
  )
    return false;
  return commentCreatedAtMs >= interactionCreatedAtMs;
}

function buildTaskCreationOrder(
  tasks: ReadonlyArray<SuggestTasksInteraction["payload"]["tasks"][number]>,
) {
  const taskByClientKey = new Map(
    tasks.map((task) => [task.clientKey, task] as const),
  );
  const ordered: Array<SuggestTasksInteraction["payload"]["tasks"][number]> =
    [];
  const state = new Map<string, "visiting" | "done">();

  const visit = (clientKey: string) => {
    const currentState = state.get(clientKey);
    if (currentState === "done") return;
    if (currentState === "visiting") {
      throw unprocessable("Suggested tasks contain a parentClientKey cycle");
    }

    const task = taskByClientKey.get(clientKey);
    if (!task) {
      throw unprocessable(`Unknown parentClientKey: ${clientKey}`);
    }

    state.set(clientKey, "visiting");
    if (task.parentClientKey) {
      visit(task.parentClientKey);
    }
    state.set(clientKey, "done");
    ordered.push(task);
  };

  for (const task of tasks) {
    visit(task.clientKey);
  }

  return ordered;
}

export function resolveSelectedSuggestedTasks(args: {
  interaction: SuggestTasksInteraction;
  selectedClientKeys?: AcceptIssueThreadInteraction["selectedClientKeys"];
}) {
  const taskByClientKey = new Map(
    args.interaction.payload.tasks.map(
      (task) => [task.clientKey, task] as const,
    ),
  );
  const selectedClientKeys =
    args.selectedClientKeys ??
    args.interaction.payload.tasks.map((task) => task.clientKey);
  const selectedClientKeySet = new Set<string>();

  for (const clientKey of selectedClientKeys) {
    const task = taskByClientKey.get(clientKey);
    if (!task) {
      throw unprocessable(`Unknown suggested task clientKey: ${clientKey}`);
    }
    selectedClientKeySet.add(clientKey);
  }

  if (selectedClientKeySet.size === 0) {
    throw unprocessable("Select at least one suggested task to accept");
  }

  for (const clientKey of selectedClientKeySet) {
    let parentClientKey =
      taskByClientKey.get(clientKey)?.parentClientKey ?? null;
    while (parentClientKey) {
      if (!selectedClientKeySet.has(parentClientKey)) {
        throw unprocessable(
          `Suggested task ${clientKey} requires its parent ${parentClientKey} to also be selected`,
        );
      }
      parentClientKey =
        taskByClientKey.get(parentClientKey)?.parentClientKey ?? null;
    }
  }

  return {
    selectedTasks: args.interaction.payload.tasks.filter((task) =>
      selectedClientKeySet.has(task.clientKey),
    ),
    skippedClientKeys: args.interaction.payload.tasks
      .filter((task) => !selectedClientKeySet.has(task.clientKey))
      .map((task) => task.clientKey),
  };
}

function resolveSelectedCheckboxConfirmationOptions(args: {
  interaction: RequestCheckboxConfirmationInteraction;
  selectedOptionIds?: AcceptIssueThreadInteraction["selectedOptionIds"];
}) {
  const optionIds = new Set(
    args.interaction.payload.options.map((option) => option.id),
  );
  const selectedOptionIds =
    args.selectedOptionIds ??
    args.interaction.payload.defaultSelectedOptionIds ??
    [];
  const selectedOptionIdSet = new Set<string>();

  for (const optionId of selectedOptionIds) {
    if (!optionIds.has(optionId)) {
      throw unprocessable(
        `Unknown checkbox confirmation optionId: ${optionId}`,
      );
    }
    selectedOptionIdSet.add(optionId);
  }

  const selectedCount = selectedOptionIdSet.size;
  const minSelected = args.interaction.payload.minSelected ?? 0;
  const maxSelected = args.interaction.payload.maxSelected ?? null;
  if (selectedCount < minSelected) {
    throw unprocessable(
      `Select at least ${minSelected} checkbox confirmation option(s)`,
    );
  }
  if (maxSelected != null && selectedCount > maxSelected) {
    throw unprocessable(
      `Select no more than ${maxSelected} checkbox confirmation option(s)`,
    );
  }

  return args.interaction.payload.options
    .filter((option) => selectedOptionIdSet.has(option.id))
    .map((option) => option.id);
}

function resolveRequestItemVerdictSubmissions(args: {
  interaction: RequestItemVerdictsInteraction;
  input: SubmitIssueThreadInteractionVerdicts;
  actor: InteractionActor;
  now: Date;
}) {
  const existingItems = args.interaction.result?.items ?? [];
  const existingById = new Map(
    existingItems.map((item) => [item.id, item] as const),
  );
  const payloadItemIds = new Set(
    args.interaction.payload.items.map((item) => item.id),
  );
  const enabledVerdicts = new Set(
    args.interaction.payload.verdicts ?? ["approve", "reject"],
  );
  const requireReasonOn = new Set(
    args.interaction.payload.requireReasonOn ?? ["reject"],
  );
  const newlyResolvedById = new Map<string, RequestItemVerdictsResultItem>();
  const newlyResolvedItemIds: string[] = [];

  for (const submitted of args.input.verdicts) {
    if (!payloadItemIds.has(submitted.id)) {
      throw unprocessable(`Unknown item verdict id: ${submitted.id}`);
    }
    if (existingById.has(submitted.id)) {
      continue;
    }
    if (!enabledVerdicts.has(submitted.verdict)) {
      throw unprocessable(
        `Verdict ${submitted.verdict} is not enabled for this item verdict request`,
      );
    }

    const reason = submitted.reason?.trim() ?? "";
    if (requireReasonOn.has(submitted.verdict) && reason.length === 0) {
      throw unprocessable(
        `A reason is required when verdict is ${submitted.verdict}`,
      );
    }

    if (newlyResolvedById.has(submitted.id)) {
      continue;
    }
    newlyResolvedById.set(submitted.id, {
      id: submitted.id,
      verdict: submitted.verdict,
      ...(reason ? { reason } : {}),
      ...(args.actor.userId ? { resolvedByUserId: args.actor.userId } : {}),
      ...(args.actor.agentId ? { resolvedByAgentId: args.actor.agentId } : {}),
      ...(args.actor.runId ? { resolvedByRunId: args.actor.runId } : {}),
      resolvedAt: args.now,
    });
    newlyResolvedItemIds.push(submitted.id);
  }

  const nextById = new Map<string, RequestItemVerdictsResultItem>(
    existingItems.map((item) => [item.id, item]),
  );
  for (const [id, item] of newlyResolvedById) {
    nextById.set(id, item);
  }
  const items = args.interaction.payload.items
    .map((item) => nextById.get(item.id))
    .filter((item): item is RequestItemVerdictsResultItem => Boolean(item));

  return {
    items,
    complete: items.length === args.interaction.payload.items.length,
    newlyResolvedItemIds,
  };
}

function normalizeQuestionAnswers(args: {
  questions: AskUserQuestionsInteraction["payload"]["questions"];
  textQuestionIds?: ReadonlySet<string>;
  answers: RespondIssueThreadInteraction["answers"];
}) {
  const questionById = new Map(
    args.questions.map((question) => [question.id, question] as const),
  );
  const answerByQuestionId = new Map<string, AskUserQuestionsAnswer>();

  for (const answer of args.answers) {
    const question = questionById.get(answer.questionId);
    if (!question) {
      throw unprocessable(`Unknown questionId: ${answer.questionId}`);
    }
    if (answerByQuestionId.has(answer.questionId)) {
      throw unprocessable(
        `Duplicate answer for questionId: ${answer.questionId}`,
      );
    }

    const uniqueOptionIds = [...new Set(answer.optionIds)];
    const validOptionIds = new Set(question.options.map((option) => option.id));
    for (const optionId of uniqueOptionIds) {
      if (!validOptionIds.has(optionId)) {
        throw unprocessable(
          `Unknown optionId for question ${answer.questionId}: ${optionId}`,
        );
      }
    }

    if (question.selectionMode === "single" && uniqueOptionIds.length > 1) {
      throw unprocessable(
        `Question ${answer.questionId} only allows one answer`,
      );
    }

    // Canonical text fields may contain code or intentional whitespace. The
    // legacy custom-answer path keeps its historical newline/trim behavior.
    const otherText = args.textQuestionIds?.has(answer.questionId)
      ? answer.otherText ?? ""
      : normalizeEscapedLineBreaks(answer.otherText ?? "").trim();
    if (otherText && question.allowOther === false && !question.options.some(option => option.freeText)) {
      throw unprocessable(`Question ${answer.questionId} only allows listed options`);
    }
    answerByQuestionId.set(answer.questionId, {
      questionId: answer.questionId,
      optionIds: uniqueOptionIds,
      ...(otherText ? { otherText } : {}),
    });
  }

  for (const question of args.questions) {
    const answer = answerByQuestionId.get(question.id);
    if (
      question.required &&
      (!answer || (answer.optionIds.length === 0 && !answer.otherText?.trim()))
    ) {
      throw unprocessable(`Question ${question.id} requires an answer`);
    }
  }

  return args.questions
    .map((question) => answerByQuestionId.get(question.id))
    .filter((answer): answer is AskUserQuestionsAnswer => Boolean(answer));
}

async function getIssueDocumentTargetSnapshot(
  db: Db | any,
  args: {
    companyId: string;
    issueId: string;
    target: RequestConfirmationTarget;
    // When true, take a FOR UPDATE row lock on the joined document so a concurrent
    // revision publish (which updates documents.latestRevisionId) must serialize
    // behind the caller's transaction. Only meaningful inside a transaction.
    lockForUpdate?: boolean;
  },
) {
  if (args.target.type !== "issue_document") return null;
  const targetIssueId = args.target.issueId ?? args.issueId;
  const query = db
    .select({
      issueId: issueDocuments.issueId,
      documentId: issueDocuments.documentId,
      key: issueDocuments.key,
      latestRevisionId: documents.latestRevisionId,
      latestRevisionNumber: documents.latestRevisionNumber,
    })
    .from(issueDocuments)
    .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
    .where(
      and(
        eq(issueDocuments.companyId, args.companyId),
        eq(issueDocuments.issueId, targetIssueId),
        eq(issueDocuments.key, args.target.key),
      ),
    );
  const row = await (
    args.lockForUpdate ? query.for("update", { of: documents }) : query
  ).then(
    (
      rows: Array<{
        issueId: string;
        documentId: string;
        key: string;
        latestRevisionId: string | null;
        latestRevisionNumber: number;
      }>,
    ) => rows[0] ?? null,
  );

  if (!row) return null;
  if (args.target.documentId && args.target.documentId !== row.documentId)
    return null;
  return row;
}

async function getIssueAttachmentTargetSnapshot(db: Db | any, args: {
  companyId: string; issueId: string; target: RequestConfirmationTarget; lockForUpdate?: boolean;
}) {
  if (args.target.type !== "issue_attachment") return null;
  // Approval is scoped to the containing task; an arbitrary private task's
  // attachment cannot be made visible through a confirmation elsewhere.
  if (args.target.issueId && args.target.issueId !== args.issueId) return null;
  const query = db.select({ attachmentId: issueAttachments.id, assetId: assets.id, sha256: assets.sha256 })
    .from(issueAttachments).innerJoin(assets, and(eq(assets.id, issueAttachments.assetId), eq(assets.companyId, args.companyId)))
    .where(and(eq(issueAttachments.companyId, args.companyId), eq(issueAttachments.issueId, args.issueId),
      eq(issueAttachments.id, args.target.attachmentId), eq(assets.id, args.target.assetId), eq(assets.sha256, args.target.sha256)));
  const rows = await (args.lockForUpdate ? query.for("update", { of: [issueAttachments, assets] }) : query);
  return rows[0] ?? null;
}

function buildIssueDocumentTargetFromSnapshot(args: {
  issueId: string;
  snapshot: {
    issueId: string;
    documentId: string;
    key: string;
    latestRevisionId: string | null;
    latestRevisionNumber: number;
  } | null;
}): RequestConfirmationTarget | null {
  if (!args.snapshot?.latestRevisionId) return null;
  return {
    type: "issue_document",
    issueId: args.snapshot.issueId ?? args.issueId,
    documentId: args.snapshot.documentId,
    key: args.snapshot.key,
    revisionId: args.snapshot.latestRevisionId,
    revisionNumber: args.snapshot.latestRevisionNumber,
  };
}

function buildIssueDocumentTargetFromDocument(args: {
  issueId: string;
  document: {
    id: string;
    key: string;
    latestRevisionId?: string | null;
    latestRevisionNumber?: number | null;
  } | null;
}): RequestConfirmationTarget | null {
  if (!args.document?.latestRevisionId) return null;
  return {
    type: "issue_document",
    issueId: args.issueId,
    documentId: args.document.id,
    key: args.document.key,
    revisionId: args.document.latestRevisionId,
    revisionNumber: args.document.latestRevisionNumber ?? null,
  };
}

async function assertRequestConfirmationTargetIsCurrent(
  db: Db | any,
  args: {
    companyId: string;
    issueId: string;
    target?: RequestConfirmationTarget | null;
    // Forwarded to getIssueDocumentTargetSnapshot; pass true when validating
    // inside the create transaction so the revision read locks the document row
    // and stays atomic with the interaction insert.
    lockForUpdate?: boolean;
  },
) {
  if (!args.target) return;
  if (args.target.type === "issue_attachment") {
    if (!await getIssueAttachmentTargetSnapshot(db, { ...args, target: args.target })) {
      throw unprocessable("request_confirmation target must reference the exact attachment bytes on this task");
    }
    return;
  }
  if (args.target.type !== "issue_document") return;
  const snapshot = await getIssueDocumentTargetSnapshot(db, {
    companyId: args.companyId,
    issueId: args.issueId,
    target: args.target,
    lockForUpdate: args.lockForUpdate,
  });
  if (!snapshot || snapshot.latestRevisionId !== args.target.revisionId) {
    throw unprocessable(
      "request_confirmation target must reference the current issue document revision",
    );
  }
  if (
    args.target.revisionNumber &&
    snapshot.latestRevisionNumber !== args.target.revisionNumber
  ) {
    throw unprocessable(
      "request_confirmation target revisionNumber must match the current issue document revision",
    );
  }
}

async function expireStaleRequestConfirmationTarget(
  db: Db | any,
  args: {
    row: IssueThreadInteractionRow;
    actor: InteractionActor;
  },
): Promise<IssueThreadInteraction | null> {
  if (
    !isTargetBoundInteractionKind(args.row.kind) ||
    args.row.status !== "pending"
  )
    return null;
  const interaction = hydrateInteraction(args.row) as TargetBoundInteraction;
  const target = interaction.payload.target ?? null;
  if (!target) return null;
  if (target.type !== "issue_document" && target.type !== "issue_attachment") return null;

  const snapshot = target.type === "issue_document" ? await getIssueDocumentTargetSnapshot(db, {
    companyId: args.row.companyId,
    issueId: args.row.issueId,
    target,
  }) : null;
  const isCurrent = target.type === "issue_attachment"
    ? await getIssueAttachmentTargetSnapshot(db, { companyId: args.row.companyId, issueId: args.row.issueId, target })
    :
    snapshot &&
    snapshot.latestRevisionId === target.revisionId &&
    (!target.revisionNumber ||
      snapshot.latestRevisionNumber === target.revisionNumber);
  if (isCurrent) return null;

  const now = new Date();
  const currentTarget = buildIssueDocumentTargetFromSnapshot({
    issueId: args.row.issueId,
    snapshot,
  });
  const expireInTransaction = async (tx: Db | any) => {
    await notifyChatConfirmationResolution(tx, args.row);
    if (args.row.kind === "request_confirmation") await notifyChatRunMilestones(tx, args.row);
    else await notifyIssueReviewState(tx, args.row);
    const [updated] = await tx
      .update(issueThreadInteractions)
      .set({
        status: "expired",
        payload: currentTarget
          ? {
              ...interaction.payload,
              target: currentTarget,
            }
          : interaction.payload,
        result: {
          ...buildStaleTargetResult(args.row, target),
        },
        resolvedByAgentId: args.actor.agentId ?? null,
        resolvedByRunId: args.actor.runId ?? null,
        resolvedByUserId: args.actor.userId ?? null,
        resolvedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(issueThreadInteractions.id, args.row.id),
          eq(issueThreadInteractions.status, "pending"),
        ),
      )
      .returning();

    if (!updated) {
      throw issueThreadInteractionResolutionError(
        409,
        "interaction_already_resolved",
        "Interaction has already been resolved",
      );
    }
    await touchIssue(tx, args.row.issueId, args.row.companyId);
    const expired = hydrateInteraction(updated);
    await enqueueTerminalIssueInteractionChatPublications(tx, expired);
    return expired;
  };

  const expired =
    typeof db.transaction === "function"
      ? await db.transaction(expireInTransaction)
      : await expireInTransaction(db);
  await emitInteractionResolvedTelemetry(db, expired);
  return expired;
}

/**
 * An accept claim on a routine offer or automation proposal holds the card
 * while its routine is made. When the routine was never recorded (the server
 * stopped midway), another accept may take the claim over after this long.
 */
export const STRANDED_ACCEPT_CLAIM_MS = 2 * 60_000;

function strandedAcceptClaim(
  current: Pick<IssueThreadInteractionRow, "status" | "result" | "updatedAt">,
  outcome: "accepted" | "declined",
  at: Date,
): boolean {
  if (outcome !== "accepted" || current.status !== "accepted") return false;
  const result = current.result as { routineId?: unknown } | null;
  if (result && typeof result.routineId === "string") return false;
  return at.getTime() - new Date(current.updatedAt).getTime() >= STRANDED_ACCEPT_CLAIM_MS;
}

/**
 * Who holds an accept claim. Each accept gets its own `claimId`, written on
 * the card; recording, releasing and noting its routine all require it, so a
 * slow accept that was taken over can no longer change the card.
 * `strandedRoutineId` is the routine the taken-over accept had made, if any.
 */
export interface AcceptClaim {
  claimId: string;
  tookOver: boolean;
  strandedRoutineId: string | null;
}

function pendingRoutineIdOf(result: unknown): string | null {
  const value = (result as { pendingRoutineId?: unknown } | null)?.pendingRoutineId;
  return typeof value === "string" ? value : null;
}

const ACCEPT_CLAIM_LOST_CODE = "accept_claim_taken_over";

/** The accept no longer holds its claim: another accept took the card over. */
function acceptClaimLostError() {
  return conflict("Another accept took this over", { code: ACCEPT_CLAIM_LOST_CODE });
}

export function isAcceptClaimLost(error: unknown): boolean {
  const details = (error as { details?: { code?: unknown } } | null)?.details;
  return (error as { status?: unknown } | null)?.status === 409 && details?.code === ACCEPT_CLAIM_LOST_CODE;
}

function claimIdMatches(claimId: string) {
  return sql`${issueThreadInteractions.result} ->> 'claimId' = ${claimId}`;
}

type RunBinding = {
  contextSnapshot: Record<string, unknown> | null;
  agentId: string;
  nativeIssueId: string | null;
};

function runBoundIssueIds(run: RunBinding) {
  const snapshot = run.contextSnapshot ?? {};
  return [run.nativeIssueId, snapshot.issueId, snapshot.taskId]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
}

function isRunBoundToIssue(run: RunBinding, issueId: string, actorAgentId: string | null | undefined) {
  const boundIssueIds = runBoundIssueIds(run);
  return boundIssueIds.length > 0 &&
    boundIssueIds.every((boundIssueId) => boundIssueId === issueId) &&
    (!actorAgentId || run.agentId === actorAgentId);
}

export function issueThreadInteractionService(
  db: Db,
  opts: IssueThreadInteractionServiceOptions = {},
) {
  const pullRequestStateCache = new Map<
    string,
    { state: PullRequestMergeState; checkedAt: number }
  >();
  const now = opts.now ?? (() => new Date());
  const defaultPullRequestStateResolver = opts.resolvePullRequestState
    ? null
    : createPullRequestMergeStateResolver(db);

  async function resolvePullRequestState(
    companyId: string,
    reference: GitHubPullRequestReference,
    signal?: AbortSignal,
  ): Promise<PullRequestMergeState> {
    if (opts.resolvePullRequestState)
      return opts.resolvePullRequestState(companyId, reference, signal);
    return defaultPullRequestStateResolver?.(companyId, reference, signal) ?? "unknown";
  }

  async function resolvePullRequestStates(
    entries: Array<{
      key: string;
      companyId: string;
      reference: GitHubPullRequestReference;
    }>,
    signal?: AbortSignal,
  ) {
    const states = new Map<string, PullRequestMergeState>();
    const pending = entries.slice();
    const workerCount = Math.min(8, pending.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (pending.length > 0) {
          signal?.throwIfAborted();
          const entry = pending.shift();
          if (!entry) return;
          const state = await resolvePullRequestState(
            entry.companyId,
            entry.reference,
            signal,
          );
          states.set(entry.key, state);
        }
      }),
    );
    return states;
  }
  async function mergedPullRequestConfirmationPage(scope?: MergeConfirmationScope, after?: string) {
    const rows = await db.select({ interaction: issueThreadInteractions, issue: {
      id: issues.id, companyId: issues.companyId, projectId: issues.projectId, goalId: issues.goalId,
      status: issues.status, assigneeAgentId: issues.assigneeAgentId,
    } }).from(issueThreadInteractions).innerJoin(issues, and(
      eq(issueThreadInteractions.issueId, issues.id), eq(issueThreadInteractions.companyId, issues.companyId),
    )).where(and(
      eq(issueThreadInteractions.kind, "request_confirmation"), eq(issueThreadInteractions.status, "pending"),
      isNull(issues.hiddenAt), sql`${issues.status} NOT IN ('done', 'cancelled')`,
      scope ? eq(issueThreadInteractions.companyId, scope.companyId) : undefined,
      scope?.issueId ? eq(issueThreadInteractions.issueId, scope.issueId) : undefined,
      scope?.interactionId ? eq(issueThreadInteractions.id, scope.interactionId) : undefined,
      after ? sql`${issueThreadInteractions.id} > ${after}::uuid` : undefined,
      sql`NOT EXISTS (SELECT 1 FROM ${toolActionRequests} WHERE ${toolActionRequests.interactionId} = ${issueThreadInteractions.id})`,
    )).orderBy(asc(issueThreadInteractions.id)).limit(100);
    return { rows: rows.flatMap(row => {
      const references = getMergeConfirmationPullRequestReferences(row.interaction);
      return references.length ? [{ ...row, references }] : [];
    }), after: rows.at(-1)?.interaction.id, complete: rows.length < 100 };
  }

  async function mergedPullRequestConfirmationCandidates(scope?: MergeConfirmationScope) {
    const candidates: Awaited<ReturnType<typeof mergedPullRequestConfirmationPage>>["rows"] = [];
    let after: string | undefined;
    while (true) {
      const page = await mergedPullRequestConfirmationPage(scope, after);
      candidates.push(...page.rows);
      if (page.complete) return candidates;
      after = page.after;
    }
  }

  async function getIdempotentInteraction(args: {
    issueId: string;
    companyId: string;
    idempotencyKey: string;
  }, handle: Db = db) {
    const [original] = await handle.select().from(issueThreadInteractions).where(and(
      eq(issueThreadInteractions.companyId, args.companyId), eq(issueThreadInteractions.issueId, args.issueId),
      eq(issueThreadInteractions.idempotencyKey, args.idempotencyKey),
    )).limit(1);
    if (original) return original;
    const [alias] = await handle.select({ interaction: issueThreadInteractions }).from(issueThreadInteractionIdempotencyKeys)
      .innerJoin(issueThreadInteractions, and(eq(issueThreadInteractions.id, issueThreadInteractionIdempotencyKeys.interactionId),
        eq(issueThreadInteractions.companyId, args.companyId), eq(issueThreadInteractions.issueId, args.issueId)))
      .where(and(eq(issueThreadInteractionIdempotencyKeys.companyId, args.companyId),
        eq(issueThreadInteractionIdempotencyKeys.issueId, args.issueId), eq(issueThreadInteractionIdempotencyKeys.idempotencyKey, args.idempotencyKey))).limit(1);
    return alias?.interaction ?? null;
  }

  // Readiness is a projection, not durable interaction state. Use the same
  // source-run predicate as accept so another run cannot hold a ready card back.
  async function withAcceptanceReadiness(
    interactions: IssueThreadInteraction[],
    issueWorkspaceOrMap?:
      | { companyId: string; executionWorkspaceId: string | null }
      | ReadonlyMap<string, { companyId: string; executionWorkspaceId: string | null }>,
  ): Promise<IssueThreadInteraction[]> {
    interactions = await projectGitHubInteractionErrors(db, interactions);
    const guarded = interactions.filter((interaction) =>
      interaction.status === "pending"
      && interaction.sourceRunId
      && (interaction.kind === "request_checkbox_confirmation"
        || (interaction.kind === "request_confirmation"
          // Tool reviews resolve through their own route while the originating
          // run may be waiting for the user's decision.
          && !interaction.payload.toolAction && !interaction.payload.projectGitAuthorization)),
    );
    if (guarded.length === 0) return interactions;

    const workspaceByIssueId = new Map<string, { companyId: string; executionWorkspaceId: string | null }>();
    if (issueWorkspaceOrMap && "companyId" in issueWorkspaceOrMap) {
      for (const interaction of guarded) {
        workspaceByIssueId.set(interaction.issueId, issueWorkspaceOrMap);
      }
    } else if (issueWorkspaceOrMap) {
      for (const [id, ws] of issueWorkspaceOrMap.entries()) {
        workspaceByIssueId.set(id, ws);
      }
    }

    const missingIssueIds = [...new Set(
      guarded
        .map((interaction) => interaction.issueId)
        .filter((issueId) => !workspaceByIssueId.has(issueId)),
    )];
    if (missingIssueIds.length > 0) {
      const missingCompanies = [...new Set(guarded.map((interaction) => interaction.companyId))];
      const fetchedWorkspaces = await db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          executionWorkspaceId: issues.executionWorkspaceId,
        })
        .from(issues)
        .where(and(
          inUuidArray(issues.id, missingIssueIds),
          inUuidArray(issues.companyId, missingCompanies),
        ));
      for (const row of fetchedWorkspaces) {
        workspaceByIssueId.set(row.id, {
          companyId: row.companyId,
          executionWorkspaceId: row.executionWorkspaceId,
        });
      }
    }

    // Batch workspace finalization checks across all guarded interactions in the
    // page so N workspace-backed confirmation cards execute 1 workspace_operations
    // query (+ at most 1 heartbeat_runs query when a finalize is still marked running)
    // instead of N per-issue queries.
    const pairsByCompany = new Map<string, Map<string, { executionWorkspaceId: string; runId: string }>>();
    for (const interaction of guarded) {
      const workspace = workspaceByIssueId.get(interaction.issueId);
      if (!workspace?.executionWorkspaceId || workspace.companyId !== interaction.companyId) continue;
      const runId = interaction.sourceRunId!;
      let companyPairs = pairsByCompany.get(workspace.companyId);
      if (!companyPairs) {
        companyPairs = new Map();
        pairsByCompany.set(workspace.companyId, companyPairs);
      }
      companyPairs.set(`${workspace.executionWorkspaceId}:${runId}`, {
        executionWorkspaceId: workspace.executionWorkspaceId,
        runId,
      });
    }
    if (pairsByCompany.size === 0) return interactions;

    const pendingTriples = new Set<string>();
    for (const [companyId, companyPairs] of pairsByCompany.entries()) {
      const pairs = [...companyPairs.values()];
      const uniqueRunIds = [...new Set(pairs.map((pair) => pair.runId))];
      const uniqueWorkspaceIds = [...new Set(pairs.map((pair) => pair.executionWorkspaceId))];
      const opRows = await db
        .select({
          executionWorkspaceId: workspaceOperations.executionWorkspaceId,
          heartbeatRunId: workspaceOperations.heartbeatRunId,
          phase: workspaceOperations.phase,
          status: workspaceOperations.status,
        })
        .from(workspaceOperations)
        .where(and(
          eq(workspaceOperations.companyId, companyId),
          inUuidArray(workspaceOperations.heartbeatRunId, uniqueRunIds),
          inUuidArray(workspaceOperations.executionWorkspaceId, uniqueWorkspaceIds),
        ))
        .orderBy(
          asc(workspaceOperations.startedAt),
          asc(workspaceOperations.createdAt),
          asc(workspaceOperations.id),
        );

      const opsByPair = new Map<string, Array<{ phase: string; status: string }>>();
      for (const row of opRows) {
        if (!row.executionWorkspaceId || !row.heartbeatRunId) continue;
        const key = `${row.executionWorkspaceId}:${row.heartbeatRunId}`;
        const list = opsByPair.get(key);
        if (list) list.push(row);
        else opsByPair.set(key, [row]);
      }

      const runningFinalizePairs: Array<{ executionWorkspaceId: string; runId: string }> = [];
      for (const pair of pairs) {
        const pairOps = opsByPair.get(`${pair.executionWorkspaceId}:${pair.runId}`);
        if (!pairOps || pairOps.length === 0) continue;
        let latestFinalize: { status: string } | null = null;
        for (const op of pairOps) {
          if (op.phase === "workspace_finalize") latestFinalize = op;
        }
        if (!latestFinalize) {
          pendingTriples.add(`${companyId}:${pair.executionWorkspaceId}:${pair.runId}`);
        } else if (latestFinalize.status === "running") {
          runningFinalizePairs.push(pair);
        }
      }

      if (runningFinalizePairs.length > 0) {
        const runningRunIds = [...new Set(runningFinalizePairs.map((pair) => pair.runId))];
        const runRows = await db
          .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(inUuidArray(heartbeatRuns.id, runningRunIds));
        const runStatusById = new Map(runRows.map((row) => [row.id, row.status]));
        for (const pair of runningFinalizePairs) {
          const runStatus = runStatusById.get(pair.runId);
          const isTerminalOrMissing = !runStatus || TERMINAL_HEARTBEAT_RUN_STATUSES.has(runStatus);
          if (!isTerminalOrMissing) {
            pendingTriples.add(`${companyId}:${pair.executionWorkspaceId}:${pair.runId}`);
          }
        }
      }
    }

    if (pendingTriples.size === 0) return interactions;
    const guardedIds = new Set(guarded.map((interaction) => interaction.id));
    return interactions.map((interaction) => {
      if (!guardedIds.has(interaction.id)) return interaction;
      const workspace = workspaceByIssueId.get(interaction.issueId);
      if (!workspace?.executionWorkspaceId) return interaction;
      return pendingTriples.has(`${workspace.companyId}:${workspace.executionWorkspaceId}:${interaction.sourceRunId!}`)
        ? { ...interaction, acceptanceBlocker: "workspace_sync_pending" }
        : interaction;
    });
  }

  async function getForIssue(
    issue: { id: string; companyId: string },
    interactionId: string,
  ) {
    const current = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interactionId))
      .then((rows) => rows[0] ?? null);
    if (
      !current ||
      current.companyId !== issue.companyId ||
      current.issueId !== issue.id
    ) {
      throw interactionNotFoundError();
    }
    return (await withAcceptanceReadiness([hydrateInteraction(current)]))[0];
  }

  async function assertIssueWorkspaceFinalizedForAccept(args: {
    db: Pick<Db, "select">;
    issue: { id: string; companyId: string };
    sourceRunId: string | null;
  }) {
    if (!args.sourceRunId) return;

    const executionWorkspaceId = await args.db
      .select({ executionWorkspaceId: issues.executionWorkspaceId })
      .from(issues)
      .where(eq(issues.id, args.issue.id))
      .then(
        (rows: Array<{ executionWorkspaceId: string | null }>) =>
          rows[0]?.executionWorkspaceId ?? null,
      );

    if (!executionWorkspaceId) return;

    // Block only while the source run's worktree sync-back is genuinely still
    // pending or in flight. A finalize that reached a terminal outcome — including
    // a `failed` sync-back or a stale `running` record left by an ended run — is
    // treated as settled by `runWorkspaceIsFinalized`, so a dead run can no longer
    // wedge this confirmation forever.
    const isFinalized = await runWorkspaceIsFinalized(
      args.db,
      args.issue.companyId,
      executionWorkspaceId,
      args.sourceRunId,
    );
    if (isFinalized) return;

    throw conflict(
      "Cannot accept interaction: the run that created this interaction has not finished syncing its workspace. " +
        "Retry once the local worktree has finished syncing.",
      { executionWorkspaceId, sourceRunId: args.sourceRunId },
    );
  }

  async function getPendingInteractionForResolution(args: {
    issue: { id: string; companyId: string; status?: string };
    interactionId: string;
  }) {
    const current = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, args.interactionId))
      .then((rows) => rows[0] ?? null);

    if (!current) throw interactionNotFoundError();
    if (
      current.companyId !== args.issue.companyId ||
      current.issueId !== args.issue.id
    ) {
      throw interactionNotFoundError();
    }
    if (args.issue.status && isTerminalIssueStatus(args.issue.status)) {
      throw interactionIssueClosedError();
    }
    if (current.status !== "pending") {
      throw interactionTerminalError(current);
    }
    return current;
  }

  function assertIssueOpenForInteractionResolution(issue: {
    id: string;
    companyId: string;
    status?: string;
  }) {
    if (issue.status && isTerminalIssueStatus(issue.status)) {
      throw interactionIssueClosedError();
    }
  }

  function toInteractionBoardEventActor(actor: InteractionActor) {
    return actor.agentId
      ? {
          principalType: "agent" as const,
          userId: null,
          agentId: actor.agentId,
          agentName: null,
          actorProfile: null,
        }
      : {
          principalType: "user" as const,
          userId: actor.userId ?? null,
          agentId: null,
          agentName: null,
          actorProfile: null,
        };
  }

  async function resolveChannelPathForIssue(
    tx: Db,
    channelId: string | null | undefined,
  ): Promise<string | null> {
    if (!channelId) return null;
    const [ch] = await tx
      .select({ path: channels.path })
      .from(channels)
      .where(eq(channels.id, channelId))
      .limit(1);
    return ch?.path ?? null;
  }

  const hasRelationalBoardEventStore = Boolean(
    (db as unknown as { $client?: unknown; _?: unknown })?.$client ||
      (db as unknown as { _?: unknown })?._,
  );

  async function appendInteractionResolvedBoardEvent(
    tx: Db,
    args: {
      issue: {
        id: string;
        companyId: string;
        channelId?: string | null;
        identifier?: string | null;
      };
      interaction: Pick<IssueThreadInteractionRow, "id" | "kind" | "status">;
      decision: "approve" | "reject";
      actor: InteractionActor;
      note?: string | null;
    },
  ): Promise<BoardEventView | null> {
    if (!hasRelationalBoardEventStore) return null;
    const channelPath = await resolveChannelPathForIssue(tx, args.issue.channelId);
    const trimmedNote = args.note?.trim();
    return appendBoardEvent(tx, {
      companyId: args.issue.companyId,
      type: "interaction.resolved",
      channelId: args.issue.channelId ?? null,
      channelPath,
      issueId: args.issue.id,
      identifier: args.issue.identifier ?? args.issue.id,
      actor: toInteractionBoardEventActor(args.actor),
      payload: {
        interactionId: args.interaction.id,
        kind: args.interaction.kind,
        status: args.interaction.status,
        decision: args.decision,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      },
    });
  }

  async function requeuePoolTaskOnResolve(
    tx: Db,
    args: {
      issueId: string;
      companyId: string;
      interaction: Pick<IssueThreadInteractionRow, "id" | "continuationPolicy">;
      actor: InteractionActor;
      publications: ActivityPublication[];
      boardEventsOut: BoardEventView[];
    },
  ): Promise<void> {
    if (args.interaction.continuationPolicy !== "requeue_on_resolve") return;
    const [freshIssue] = await tx
      .select({
        id: issues.id,
        companyId: issues.companyId,
        status: issues.status,
        channelId: issues.channelId,
        identifier: issues.identifier,
        kvLabels: issues.kvLabels,
      })
      .from(issues)
      .where(and(eq(issues.id, args.issueId), eq(issues.companyId, args.companyId)))
      .limit(1);
    if (!freshIssue || freshIssue.status !== "blocked") return;

    const [otherPending] = await tx
      .select({ id: issueThreadInteractions.id })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, args.companyId),
          eq(issueThreadInteractions.issueId, args.issueId),
          eq(issueThreadInteractions.status, "pending"),
        ),
      )
      .limit(1);
    if (otherPending) return;

    const readiness = (
      await listIssueDependencyReadinessMap(
        tx as unknown as Db,
        args.companyId,
        [args.issueId],
        false,
      )
    ).get(args.issueId);
    if (readiness && !readiness.isDependencyReady) return;

    await issueService(db).update(
      args.issueId,
      {
        status: "todo",
        actorAgentId: args.actor.agentId ?? null,
        actorUserId: args.actor.userId ?? null,
      },
      tx,
      args.publications,
    );

    const channelPath = await resolveChannelPathForIssue(tx, freshIssue.channelId);
    const eventActor = toInteractionBoardEventActor(args.actor);
    const identifier = freshIssue.identifier ?? freshIssue.id;
    const payload = {
      interactionId: args.interaction.id,
      kvLabels: freshIssue.kvLabels ?? {},
    };
    args.boardEventsOut.push(
      await appendBoardEvent(tx, {
        companyId: args.companyId,
        type: "task.unblocked",
        channelId: freshIssue.channelId,
        channelPath,
        issueId: freshIssue.id,
        identifier,
        actor: eventActor,
        payload,
      }),
    );
    args.boardEventsOut.push(
      await appendBoardEvent(tx, {
        companyId: args.companyId,
        type: "task.ready",
        channelId: freshIssue.channelId,
        channelPath,
        issueId: freshIssue.id,
        identifier,
        actor: eventActor,
        payload,
      }),
    );
  }

  async function acceptRequestConfirmation(args: {
    issue: { id: string; companyId: string };
    current: IssueThreadInteractionRow;
    input: AcceptIssueThreadInteraction;
    actor: InteractionActor;
    mutationOptions?: InteractionResolutionMutationOptions;
    signal?: AbortSignal;
  }): Promise<{
    interaction: IssueThreadInteraction;
    continuationIssue: IssueWakeTarget | null;
  }> {
    args.signal?.throwIfAborted();
    const expired = await expireStaleRequestConfirmationTarget(db, {
      row: args.current,
      actor: args.actor,
    });
    if (expired)
      throw interactionTerminalError({
        status: expired.status,
        result: expired.result,
      });

    const cloudAuthority = args.current.kind === "request_confirmation" &&
      "projectGitAuthorization" in args.current.payload && args.current.payload.projectGitAuthorization &&
      args.actor.userId && !args.actor.agentId && !args.actor.relayedHumanUserId
      ? await projectGitAuthorizationService(db).loadConsentAuthority(args.actor.userId, args.actor.authorizationActor)
      : null;
    args.signal?.throwIfAborted();

    const now = new Date();
    const postCommitActivityPublications: ActivityPublication[] = [];
    const postCommitBoardEvents: BoardEventView[] = [];
    let completedTask: Parameters<typeof emitAgentTaskCompleted>[1] | null = null;
    const result = await db.transaction(async (tx) => {
      await assertInteractionRunWriteAllowed(tx as unknown as Db, args.issue, args.actor, [JSON.stringify(args.input)]);
      await notifyChatConfirmationResolution(tx, args.current);
      if (args.current.kind === "request_confirmation") await notifyChatRunMilestones(tx, args.current);
      else await notifyIssueReviewState(tx, args.current);
      await args.mutationOptions?.beforeResolveInTransaction?.(tx);
      // Policy mutations and review transitions use the same issue-row lock,
      // so the authoritative review policy and requester are stable through
      // the verdict write. Terminal issue transitions also lock the issue
      // before expiring linked proposals, so keep issue -> proposal ->
      // interaction as the shared lifecycle order.
      const issueContext = await tx
        .select({
          id: issues.id,
          companyId: issues.companyId,
          identifier: issues.identifier,
          channelId: issues.channelId,
          status: issues.status,
          executionRunId: issues.executionRunId,
          hiddenAt: issues.hiddenAt,
          workMode: issues.workMode,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          reviewPolicy: issues.reviewPolicy,
          createdByAgentId: issues.createdByAgentId,
          createdByUserId: issues.createdByUserId,
          responsibleUserId: issues.responsibleUserId,
          executionPolicy: issues.executionPolicy,
          executionState: issues.executionState,
        })
        .from(issues)
        .where(eq(issues.id, args.issue.id))
        .for("update")
        .then((rows: IssueResolutionContext[]) => rows[0] ?? null);

      args.signal?.throwIfAborted();
      if (!issueContext || issueContext.companyId !== args.issue.companyId) {
        throw notFound("Issue not found");
      }

      const lockedSecretProposal = await lockLinkedSecretProposal(
        tx as unknown as Db,
        args.current,
      );

      const lockedCurrent = await tx
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, args.current.id))
        .for("update")
        .then((rows) => rows[0] ?? null);
      if (
        !lockedCurrent ||
        lockedCurrent.companyId !== args.issue.companyId ||
        lockedCurrent.issueId !== args.issue.id
      ) {
        throw notFound("Interaction not found");
      }
      if (lockedCurrent.status !== "pending") {
        throw issueThreadInteractionResolutionError(
          409,
          "interaction_already_resolved",
          "Interaction has already been resolved",
        );
      }
      if (args.actor.systemId === "system:pr-merged" &&
          (issueContext.hiddenAt || getMergeConfirmationPullRequestReferences(lockedCurrent).length === 0)) {
        throw conflict("Merge confirmation is no longer actionable");
      }
      await assertRequestConfirmationResolutionAllowedUnderLock(
        tx as unknown as Db,
        issueContext,
        lockedCurrent,
        args.actor,
      );
      if (lockedSecretProposal) {
        await assertLinkedSecretProposalActorAllowed(
          tx as unknown as Db,
          lockedCurrent.companyId,
          lockedSecretProposal,
          args.actor,
          "resolve",
        );
      }

      const lockedTarget = (hydrateInteraction(lockedCurrent) as RequestConfirmationLikeInteraction).payload.target;
      await assertRequestConfirmationTargetIsCurrent(tx, {
        companyId: args.issue.companyId, issueId: args.issue.id, target: lockedTarget, lockForUpdate: true,
      });

      const interaction = hydrateInteraction(lockedCurrent);
      if (interaction.kind === "request_confirmation" && interaction.payload.projectGitAuthorization) {
        if (!args.actor.userId || args.actor.agentId || args.actor.relayedHumanUserId)
          throw forbidden("A person must choose their own GitHub connection");
        const selected = args.input.selectedOptionIds;
        if (selected?.length !== 1) throw unprocessable("Choose one GitHub connection for this project");
        const publication = await projectGitAuthorizationService(tx as unknown as Db).authorizeInteraction(
          args.issue.companyId, interaction.payload.projectGitAuthorization.projectId, args.actor.userId, selected[0]!, args.actor.authorizationActor, cloudAuthority);
        postCommitActivityPublications.push(publication);
      }
      const selectedOptionIds =
        interaction.kind === "request_checkbox_confirmation"
          ? resolveSelectedCheckboxConfirmationOptions({
              interaction,
              selectedOptionIds: args.input.selectedOptionIds,
            })
          : undefined;

      if (lockedCurrent.kind === "request_confirmation") await notifyToolProjectionForInteractions(tx, lockedCurrent.companyId, [lockedCurrent.id]);
      args.signal?.throwIfAborted();
      const [updated] = await tx
        .update(issueThreadInteractions)
        .set({
          status: "accepted",
          result: {
            version: 1,
            outcome: "accepted",
            ...(selectedOptionIds ? { selectedOptionIds } : {}),
          },
          resolvedByAgentId: args.actor.agentId ?? null,
          resolvedByRunId: args.actor.runId ?? null,
          resolvedByUserId: args.actor.userId ?? null,
          resolvedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(issueThreadInteractions.id, lockedCurrent.id),
            eq(issueThreadInteractions.status, "pending"),
          ),
        )
        .returning();

      if (!updated) {
        throw issueThreadInteractionResolutionError(
          409,
          "interaction_already_resolved",
          "Interaction has already been resolved",
        );
      }

      const acceptedInteraction = hydrateInteraction(updated);
      await args.mutationOptions?.afterResolveInTransaction?.(
        tx,
        acceptedInteraction,
      );
      const acceptedBoardEvent = await appendInteractionResolvedBoardEvent(
        tx as unknown as Db,
        {
          issue: issueContext,
          interaction: updated,
          decision: "approve",
          actor: args.actor,
        },
      );
      if (acceptedBoardEvent) {
        postCommitBoardEvents.push(acceptedBoardEvent);
      }

      let continuationIssue: IssueWakeTarget | null = null;
      const projectGit = interaction.kind === "request_confirmation" ? interaction.payload.projectGitAuthorization : undefined;
      const restoreProjectPreparation = projectGit && issueContext.status === "blocked"
        && await projectGitAuthorizationService(tx as unknown as Db).resolvePreparationBlock(args.issue.companyId, args.issue.id, projectGit.projectId);
      const acceptedPlanTarget = readAcceptedPlanConfirmationTarget(
        lockedCurrent.payload,
        issueContext.id,
      );
      const acceptedPlanStartsExecution =
        lockedCurrent.kind === "request_confirmation" &&
        acceptedPlanTarget?.issueId === issueContext.id &&
        acceptedPlanTarget.key === "plan" &&
        issueContext.workMode === "planning";
      if (lockedCurrent.kind === "request_confirmation" && acceptedPlanTarget?.issueId === issueContext.id
        && acceptedPlanTarget.key === "plan") {
        emitPlanApprovedAfterCommit({
          companyId: issueContext.companyId,
          actor: args.actor,
          startsExecution: acceptedPlanStartsExecution,
          task: { createdByUserId: issueContext.createdByUserId ?? null, responsibleUserId: issueContext.responsibleUserId ?? null },
        });
      }
      if (restoreProjectPreparation) {
        const readiness = await issueService(tx as unknown as Db).listDependencyReadiness(args.issue.companyId, [args.issue.id]);
        if (readiness.get(args.issue.id)?.isDependencyReady === true) {
          const resumed = await issueService(db).update(args.issue.id, { status: "in_progress", actorUserId: args.actor.userId ?? null }, tx, postCommitActivityPublications);
          if (resumed) continuationIssue = { id: resumed.id, status: resumed.status,
            assigneeAgentId: resumed.assigneeAgentId, assigneeUserId: resumed.assigneeUserId };
        }
      } else if (isNativeCompletionReview(lockedCurrent)) {
        const otherPending = await tx.select({ id: issueThreadInteractions.id })
          .from(issueThreadInteractions).where(and(
            eq(issueThreadInteractions.companyId, issueContext.companyId),
            eq(issueThreadInteractions.issueId, issueContext.id),
            ne(issueThreadInteractions.id, lockedCurrent.id),
            or(
              eq(issueThreadInteractions.status, "pending"),
              and(
                ne(issueThreadInteractions.status, "accepted"),
                sql`${issueThreadInteractions.payload}->'target'->>'key' = 'native_completion_review'`,
                sql`${issueThreadInteractions.payload}->'target'->>'revisionId' = ${JSON.stringify(lockedCurrent.payload)}::jsonb->'target'->>'revisionId'`,
              ),
            ),
          )).limit(1);
        // Each explicit reviewer must be able to answer independently. Completing
        // on the first answer would cancel the other pending decisions.
        // A task whose configured review stage has not run cannot be closed by
        // this card (for example an early review of unfinished work): the
        // answer resumes the worker, whose finished work then enters that stage.
        const configuredReviewPending = completionReviewStageEntry({
          status: issueContext.status, assigneeAgentId: issueContext.assigneeAgentId, assigneeUserId: issueContext.assigneeUserId,
          executionPolicy: issueContext.executionPolicy as Record<string, unknown> | null,
          executionState: issueContext.executionState as Record<string, unknown> | null,
        }, issueContext.assigneeAgentId ?? "").kind !== "none";
        const completedIssue = otherPending.length > 0 || issueContext.status !== "in_review" ? null : await issueService(db).update(
          args.issue.id,
          {
            status: configuredReviewPending ? "todo" : "done",
            actorAgentId: args.actor.agentId ?? null,
            actorUserId: args.actor.userId ?? null,
          },
          tx,
          postCommitActivityPublications,
        );
        if (completedIssue) {
          continuationIssue = {
            id: completedIssue.id,
            assigneeAgentId: completedIssue.assigneeAgentId ?? null,
            assigneeUserId: completedIssue.assigneeUserId ?? null,
            status: completedIssue.status,
          };
          if (issueContext.status !== "done" && completedIssue.status === "done" && args.actor.agentId) {
            completedTask = {
              companyId: args.issue.companyId,
              agentId: args.actor.agentId,
              issueId: args.issue.id,
              taskCreatedByUserId: completedIssue.createdByUserId,
              taskAssignedByUserId: completedIssue.responsibleUserId,
              runOwnerUserId: null,
            };
          }
        }
      } else if (
        shouldReturnAcceptedConfirmationToCreatorAgent({
          issue: issueContext,
          current: lockedCurrent,
          actor: args.actor,
        })
      ) {
        const returnStatus =
          issueContext.status === "blocked" ? "blocked" : "todo";
        const returnedIssue = await issueService(db).update(
          args.issue.id,
          {
            status: returnStatus,
            ...(acceptedPlanStartsExecution ? { workMode: "standard" } : {}),
            assigneeAgentId: lockedCurrent.createdByAgentId,
            assigneeUserId: null,
            actorAgentId: args.actor.agentId ?? null,
            actorUserId: args.actor.userId ?? null,
          },
          tx,
          postCommitActivityPublications,
        );

        if (returnedIssue) {
          continuationIssue = {
            id: returnedIssue.id,
            assigneeAgentId: returnedIssue.assigneeAgentId ?? null,
            assigneeUserId: returnedIssue.assigneeUserId ?? null,
            status: returnedIssue.status,
            ...(acceptedPlanStartsExecution
              ? { workMode: returnedIssue.workMode }
              : {}),
          };
        }
      } else if (acceptedPlanStartsExecution) {
        const executionIssue = await issueService(db).update(
          args.issue.id,
          {
            workMode: "standard",
            actorAgentId: args.actor.agentId ?? null,
            actorUserId: args.actor.userId ?? null,
          },
          tx,
          postCommitActivityPublications,
        );
        if (executionIssue) {
          continuationIssue = {
            id: executionIssue.id,
            assigneeAgentId: executionIssue.assigneeAgentId ?? null,
            assigneeUserId: executionIssue.assigneeUserId ?? null,
            status: executionIssue.status,
            workMode: executionIssue.workMode,
          };
        }
      } else if (
        lockedCurrent.continuationPolicy === "requeue_on_resolve" &&
        issueContext.status === "blocked"
      ) {
        const eventsBeforeRequeue = postCommitBoardEvents.length;
        await requeuePoolTaskOnResolve(tx as unknown as Db, {
          issueId: args.issue.id,
          companyId: args.issue.companyId,
          interaction: lockedCurrent,
          actor: args.actor,
          publications: postCommitActivityPublications,
          boardEventsOut: postCommitBoardEvents,
        });
        if (postCommitBoardEvents.length === eventsBeforeRequeue) {
          await touchIssue(tx, args.issue.id, args.issue.companyId);
        }
      } else {
        await touchIssue(tx, args.issue.id, args.issue.companyId);
      }

      // Snapshot the continuation target only after every lifecycle mutation
      // above has settled. Accepted plans and creator-return confirmations can
      // reassign the issue; enqueueing earlier leaves a durable wake addressed
      // to the stale assignee, which the worker must (correctly) discard.
      await enqueueTerminalIssueInteractionChatPublications(
        tx as unknown as Db,
        acceptedInteraction,
      );

      if (args.actor.systemId) {
        await logActivity(tx as unknown as Db, {
          companyId: args.issue.companyId,
          actorType: "system",
          actorId: args.actor.systemId,
          agentId: null,
          runId: null,
          action: "issue.thread_interaction_accepted",
          entityType: "issue",
          entityId: args.issue.id,
          details: {
            interactionId: lockedCurrent.id,
            interactionKind: lockedCurrent.kind,
            interactionStatus: "accepted",
            resolutionActorKind: "system",
            requestedResolverPolicy: lockedCurrent.requestedResolverPolicy,
            effectiveResolverPolicy: lockedCurrent.effectiveResolverPolicy,
            ...(args.actor.resolutionDetails ?? {}),
          },
        });
      }

      args.signal?.throwIfAborted();
      return {
        interaction: acceptedInteraction,
        continuationIssue,
      };
    });
    const publish = async (committedDb: Db) => {
      for (const publication of postCommitActivityPublications) publishActivity(publication);
      for (const event of postCommitBoardEvents) publishCommittedBoardEvent(event);
      await emitInteractionResolvedTelemetry(committedDb, result.interaction);
      if (completedTask) void emitAgentTaskCompleted(committedDb, completedTask);
    };
    if (args.mutationOptions?.deferConfirmationCommitEffects) args.mutationOptions.deferConfirmationCommitEffects(publish);
    else await publish(db);
    return result;
  }

  async function rejectRequestConfirmation(args: {
    issue: { id: string; companyId: string };
    current: IssueThreadInteractionRow;
    input: RejectIssueThreadInteraction;
    actor: InteractionActor;
    mutationOptions?: InteractionResolutionMutationOptions;
  }): Promise<IssueThreadInteraction> {
    const expired = await expireStaleRequestConfirmationTarget(db, {
      row: args.current,
      actor: args.actor,
    });
    if (expired)
      throw interactionTerminalError({
        status: expired.status,
        result: expired.result,
      });

    const interaction = hydrateInteraction(
      args.current,
    ) as RequestConfirmationLikeInteraction;
    const reason = args.input.reason?.trim() ?? "";
    if (
      interaction.payload.rejectRequiresReason === true &&
      reason.length === 0
    ) {
      throw unprocessable("A decline reason is required for this confirmation");
    }

    const now = new Date();
    const rejectPostCommitActivityPublications: ActivityPublication[] = [];
    const rejectPostCommitBoardEvents: BoardEventView[] = [];
    const updated = await db.transaction(async (tx) => {
      await assertInteractionRunWriteAllowed(tx as unknown as Db, args.issue, args.actor, [JSON.stringify(args.input)]);
      await notifyChatConfirmationResolution(tx, args.current);
      if (args.current.kind === "request_confirmation") await notifyChatRunMilestones(tx, args.current);
      else await notifyIssueReviewState(tx, args.current);
      await args.mutationOptions?.beforeResolveInTransaction?.(tx);
      const issueContext = await tx
        .select({
          id: issues.id,
          companyId: issues.companyId,
          identifier: issues.identifier,
          channelId: issues.channelId,
          status: issues.status,
          executionRunId: issues.executionRunId,
          workMode: issues.workMode,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          reviewPolicy: issues.reviewPolicy,
          createdByAgentId: issues.createdByAgentId,
          createdByUserId: issues.createdByUserId,
          executionPolicy: issues.executionPolicy,
          executionState: issues.executionState,
        })
        .from(issues)
        .where(eq(issues.id, args.issue.id))
        .for("update")
        .then((rows: IssueResolutionContext[]) => rows[0] ?? null);
      if (!issueContext || issueContext.companyId !== args.issue.companyId) {
        throw notFound("Issue not found");
      }

      // Terminal issue transitions expire linked proposals while holding this
      // issue row. Match their issue -> proposal -> interaction order so a
      // close/cancel race cannot invert the first two locks.
      await lockLinkedSecretProposal(tx as unknown as Db, args.current);

      const lockedCurrent = await tx
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, args.current.id))
        .for("update")
        .then((rows) => rows[0] ?? null);
      if (
        !lockedCurrent ||
        lockedCurrent.companyId !== args.issue.companyId ||
        lockedCurrent.issueId !== args.issue.id
      ) {
        throw notFound("Interaction not found");
      }
      if (lockedCurrent.status !== "pending") {
        throw issueThreadInteractionResolutionError(
          409,
          "interaction_already_resolved",
          "Interaction has already been resolved",
        );
      }
      await assertRequestConfirmationResolutionAllowedUnderLock(
        tx as unknown as Db,
        issueContext,
        lockedCurrent,
        args.actor,
      );

      await resolveLinkedSecretProposal(tx as unknown as Db, lockedCurrent, {
        status: "rejected",
        actor: args.actor,
        reason: reason || null,
        now,
      });

      if (lockedCurrent.kind === "request_confirmation") await notifyToolProjectionForInteractions(tx, lockedCurrent.companyId, [lockedCurrent.id]);
      const [resolved] = await tx
        .update(issueThreadInteractions)
        .set({
          status: "rejected",
          result: {
            version: 1,
            outcome: "rejected",
            reason: reason || null,
            ...(linkedSecretProposalId(lockedCurrent)
              ? {
                  secretProposal: {
                    version: 1,
                    status: "rejected",
                    updatedAt: now.toISOString(),
                  },
                }
              : {}),
          },
          resolvedByAgentId: args.actor.agentId ?? null,
          resolvedByRunId: args.actor.runId ?? null,
          resolvedByUserId: args.actor.userId ?? null,
          resolvedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(issueThreadInteractions.id, lockedCurrent.id),
            eq(issueThreadInteractions.status, "pending"),
          ),
        )
        .returning();

      if (!resolved) {
        throw issueThreadInteractionResolutionError(
          409,
          "interaction_already_resolved",
          "Interaction has already been resolved",
        );
      }
      const rejectedInteraction = hydrateInteraction(resolved);
      await args.mutationOptions?.afterResolveInTransaction?.(
        tx,
        rejectedInteraction,
      );
      const rejectedBoardEvent = await appendInteractionResolvedBoardEvent(
        tx as unknown as Db,
        {
          issue: issueContext,
          interaction: resolved,
          decision: "reject",
          actor: args.actor,
          note: reason || null,
        },
      );
      if (rejectedBoardEvent) {
        rejectPostCommitBoardEvents.push(rejectedBoardEvent);
      }
      const rejectedPlanNeedsRevision =
        lockedCurrent.kind === "request_confirmation" &&
        readAcceptedPlanConfirmationTarget(
          lockedCurrent.payload,
          issueContext.id,
        )?.key === "plan";
      // A response turn can reject its predecessor's proposal before replacing
      // it. Requeueing here would revoke that responding run's tool ownership.
      // Both identities are read under the issue/interaction locks above.
      const activeResponseIsRevisingOlderProposal =
        args.actor.agentId != null &&
        args.actor.runId != null &&
        args.actor.runId === issueContext.executionRunId &&
        lockedCurrent.sourceRunId != null &&
        lockedCurrent.sourceRunId !== issueContext.executionRunId;
      const shouldResumeReviewedIssue =
        issueContext.status === "in_review" &&
        !activeResponseIsRevisingOlderProposal &&
        (lockedCurrent.continuationPolicy === "wake_assignee" ||
          rejectedPlanNeedsRevision);
      if (
        isNativeCompletionReview(lockedCurrent) ||
        shouldResumeReviewedIssue
      ) {
        await issueService(db).update(
          args.issue.id,
          {
            status: "todo",
            assigneeAgentId: issueContext.assigneeAgentId,
            assigneeUserId: null,
            actorAgentId: args.actor.agentId ?? null,
            actorUserId: args.actor.userId ?? null,
          },
          tx,
          rejectPostCommitActivityPublications,
        );
      } else if (
        lockedCurrent.continuationPolicy === "requeue_on_resolve" &&
        issueContext.status === "blocked"
      ) {
        const eventsBeforeRequeue = rejectPostCommitBoardEvents.length;
        await requeuePoolTaskOnResolve(tx as unknown as Db, {
          issueId: args.issue.id,
          companyId: args.issue.companyId,
          interaction: lockedCurrent,
          actor: args.actor,
          publications: rejectPostCommitActivityPublications,
          boardEventsOut: rejectPostCommitBoardEvents,
        });
        if (rejectPostCommitBoardEvents.length === eventsBeforeRequeue) {
          await touchIssue(tx, args.issue.id, args.issue.companyId);
        }
      } else {
        await touchIssue(tx, args.issue.id, args.issue.companyId);
      }
      await enqueueTerminalIssueInteractionChatPublications(
        tx as unknown as Db,
        rejectedInteraction,
      );
      return resolved;
    });

    const rejected = hydrateInteraction(updated);
    const publish = async (committedDb: Db) => {
      for (const publication of rejectPostCommitActivityPublications) publishActivity(publication);
      for (const event of rejectPostCommitBoardEvents) publishCommittedBoardEvent(event);
      await emitInteractionResolvedTelemetry(committedDb, rejected);
    };
    if (args.mutationOptions?.deferConfirmationCommitEffects) args.mutationOptions.deferConfirmationCommitEffects(publish);
    else await publish(db);
    return rejected;
  }

  async function expirePendingInteractionRows(
    issue: { id: string; companyId: string },
    rows: IssueThreadInteractionRow[],
    actor: InteractionActor,
    close: { outcome: "issue_closed" | "withdrawn"; reason: string | null; secretProposalReason: string },
  ): Promise<IssueThreadInteraction[]> {
    if (rows.length === 0) return [];

    const now = new Date();
    const expired: IssueThreadInteraction[] = [];
    for (const row of rows) {
      // Same ordering as withdrawal: revoke the linked tool action before
      // resolving the card, inside one transaction. A concurrent gateway
      // claim (approved -> executing) blocks on the revocation's row lock
      // and then aborts; if the card was concurrently resolved instead, the
      // no-row update below rolls the revocation back. A claim that already
      // committed is in flight and cannot be recalled — the card still
      // expires and the execution result lands on it via the gateway's
      // lifecycle reflection.
      const updated = await db
        .transaction(async (tx) => {
          await notifyChatConfirmationResolution(tx, row);
          if (["ask_user_questions", "request_confirmation"].includes(row.kind)) await notifyChatRunMilestones(tx, row);
          else await notifyIssueReviewState(tx, row);
          if (row.kind === "connection_intent") {
            await tx
              .delete(toolOauthStates)
              .where(eq(toolOauthStates.interactionId, row.id));
          }
          await resolveLinkedToolActionRequests(tx, row, {
            status: "expired",
            fromStatuses: ["pending", "approved"],
            actor,
            now,
          });
          await resolveLinkedSecretProposal(tx as unknown as Db, row, {
            status: "expired",
            actor,
            reason: close.secretProposalReason,
            now,
          });
          const [resolved] = await tx
            .update(issueThreadInteractions)
            .set({
              status: "expired",
              result: buildAdministrativeOutcomeResult(row, close.outcome, close.reason),
              resolvedByAgentId: actor.agentId ?? null,
              resolvedByUserId: actor.userId ?? null,
              resolvedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(issueThreadInteractions.id, row.id),
                eq(issueThreadInteractions.status, "pending"),
              ),
            )
            .returning();
          if (!resolved) throw new InteractionResolvedConcurrentlyError();
          await enqueueTerminalIssueInteractionChatPublications(
            tx as unknown as Db,
            hydrateInteraction(resolved),
          );
          return resolved;
        })
        .catch((err: unknown) => {
          if (err instanceof InteractionResolvedConcurrentlyError)
            return null;
          if (
            linkedSecretProposalId(row) &&
            err instanceof HttpError &&
            (err.status === 403 || err.status === 409)
          ) {
            return null;
          }
          throw err;
        });
      if (updated) expired.push(hydrateInteraction(updated));
    }
    if (expired.length > 0) {
      await touchIssue(db, issue.id, issue.companyId);
      await emitResolvedInteractionsTelemetry(db, expired);
    }
    return expired;
  }

  return {
    getForIssue,
    createConnectionIntent: async (
      issue: { id: string; companyId: string },
      input: {
        payload: ConnectionIntentInteraction["payload"];
        sourceRunId: string;
        sourceIdentityContextId?: string | null;
        addresseeUserId: string;
        idempotencyKey: string;
      },
    ) => {
      const payload = connectionIntentPayloadSchema.parse(input.payload);
      const sameSavedSetup = (candidate: typeof payload) =>
        candidate.agentSetup === payload.agentSetup
        && candidate.agentSetupOperationId === payload.agentSetupOperationId
        && candidate.savedSetup?.endpointId === payload.savedSetup?.endpointId
        && candidate.savedSetup?.connectionId === payload.savedSetup?.connectionId
        && candidate.savedSetup?.action === payload.savedSetup?.action
        && Boolean(candidate.savedSetup?.credentialRotation) === Boolean(payload.savedSetup?.credentialRotation)
        && candidate.savedSetup?.credentialEntry?.requireAll === payload.savedSetup?.credentialEntry?.requireAll
        // Preserve the original generation boundary on retries, while keeping
        // requests for different credential fields distinct.
        && isDeepStrictEqual(Object.keys(candidate.savedSetup?.credentialEntry?.previousGenerations ?? {}).sort(),
          Object.keys(payload.savedSetup?.credentialEntry?.previousGenerations ?? {}).sort());
      const existing = await getIdempotentInteraction({
        issueId: issue.id,
        companyId: issue.companyId,
        idempotencyKey: input.idempotencyKey,
      });
      if (existing) {
        if (
          existing.kind !== "connection_intent"
          || existing.sourceRunId !== input.sourceRunId
          || existing.addresseeUserId !== input.addresseeUserId
          || (existing.kind === "connection_intent"
            ? (connectionIntentPayloadSchema.parse(existing.payload).serviceSlug !== payload.serviceSlug || connectionIntentPayloadSchema.parse(existing.payload).purpose !== payload.purpose || !sameSavedSetup(connectionIntentPayloadSchema.parse(existing.payload)) || !isDeepStrictEqual(connectionIntentPayloadSchema.parse(existing.payload).accessRequest, payload.accessRequest))
            : !isDeepStrictEqual(existing.payload, payload))
        ) {
          throw conflict(
            "Interaction idempotency key already exists for a different request",
            {
              idempotencyKey: input.idempotencyKey,
            },
          );
        }
        const interaction = hydrateInteraction(existing) as ConnectionIntentInteraction;
        await enqueueIssueInteractionChatPublications(db, interaction);
        return interaction;
      }

      let inserted = false;
      const created = await db.transaction(async (tx) => {
        const issueRow = await tx
          .select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId })
          .from(issues)
          .where(
            and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)),
          )
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (!issueRow || isTerminalIssueStatus(issueRow.status) || issueRow.assigneeAgentId !== payload.requestingAgentId) {
          throw conflict("Cannot create an interaction on a closed issue");
        }

        const [qualityAlias] = await tx.select({ id: issueThreadInteractionIdempotencyKeys.id }).from(issueThreadInteractionIdempotencyKeys)
          .where(and(eq(issueThreadInteractionIdempotencyKeys.companyId, issue.companyId), eq(issueThreadInteractionIdempotencyKeys.issueId, issue.id),
            eq(issueThreadInteractionIdempotencyKeys.idempotencyKey, input.idempotencyKey))).limit(1);
        if (qualityAlias) throw conflict("Interaction idempotency key already exists for a different request", { idempotencyKey: input.idempotencyKey });

        // Generic requests share live cards across runs. Setup cards stay bound
        // to the queued turn that their delivery can repair.
        const pending = await tx.select().from(issueThreadInteractions).where(and(
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
          eq(issueThreadInteractions.kind, "connection_intent"),
          eq(issueThreadInteractions.status, "pending"),
          eq(issueThreadInteractions.createdByAgentId, payload.requestingAgentId),
          eq(issueThreadInteractions.addresseeUserId, input.addresseeUserId),
        ));
        const reusable = pending.find((candidate) =>
          (!payload.agentSetup || candidate.sourceRunId === input.sourceRunId)
          && connectionIntentPayloadSchema.parse(candidate.payload).serviceSlug === payload.serviceSlug && connectionIntentPayloadSchema.parse(candidate.payload).purpose === payload.purpose && sameSavedSetup(connectionIntentPayloadSchema.parse(candidate.payload)) && isDeepStrictEqual(connectionIntentPayloadSchema.parse(candidate.payload).accessRequest, payload.accessRequest));
        if (reusable) {
          await enqueueIssueInteractionChatPublications(tx as unknown as Db, hydrateInteraction(reusable));
          return reusable;
        }

        const sourceQuery = tx.select({ context: heartbeatRuns.contextSnapshot, status: heartbeatRuns.status,
          agentId: heartbeatRuns.agentId, startedAt: heartbeatRuns.startedAt, runtimeMode: heartbeatRuns.runtimeMode }).from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, input.sourceRunId), eq(heartbeatRuns.companyId, issue.companyId)));
        const [sourceRun] = await (payload.agentSetup ? sourceQuery.for("no key update") : sourceQuery);
        if (payload.agentSetup && (payload.purpose !== "ai" || sourceRun?.agentId !== payload.requestingAgentId
          || sourceRun.status !== "queued" || sourceRun.startedAt !== null || sourceRun.runtimeMode !== "legacy")) {
          throw conflict("Agent setup requests require an unstarted queued turn");
        }
        if (!sourceRun) throw unprocessable("Interaction source run is unavailable");
        const originCommentIds = await currentContinuationOrigins(tx as unknown as Db, issue.companyId, issue.id, sourceRun.context);
        await notifyIssueReviewState(tx, { companyId: issue.companyId, issueId: issue.id });
        const [row] = await tx
          .insert(issueThreadInteractions)
          .values({
            companyId: issue.companyId,
            issueId: issue.id,
            kind: "connection_intent",
            status: "pending",
            continuationPolicy: "wake_assignee",
            requestedResolverPolicy: "human_only",
            effectiveResolverPolicy: "human_only",
            resolverPolicyProvenance: "explicit",
            effectiveResolverPolicySource: "governed_action",
            idempotencyKey: input.idempotencyKey,
            sourceRunId: input.sourceRunId,
            originCommentIds,
            sourceIdentityContextId: input.sourceIdentityContextId ?? null,
            title: payload.accessRequest ? `Grant ${payload.serviceName} access to ${payload.requestingAgentName}?`
              : payload.savedSetup?.action === "rotate_credentials" ? `Rotate ${payload.serviceName} webhook secret` : `Connect ${payload.serviceName}`,
            summary: payload.savedSetup?.action === "rotate_credentials"
              ? `${payload.requestingAgentName} needs you to rotate the signing secret and reconnect the saved App.`
              : `${payload.requestingAgentName} needs this connection to continue.`,
            createdByAgentId: payload.requestingAgentId,
            addresseeUserId: input.addresseeUserId,
            payload,
          })
          .returning();

        const olderPending = await tx
          .select()
          .from(issueThreadInteractions)
          .where(
            and(
              eq(issueThreadInteractions.companyId, issue.companyId),
              eq(issueThreadInteractions.issueId, issue.id),
              eq(issueThreadInteractions.kind, "connection_intent"),
              eq(
                issueThreadInteractions.createdByAgentId,
                payload.requestingAgentId,
              ),
              eq(issueThreadInteractions.status, "pending"),
              ne(issueThreadInteractions.id, row.id),
            ),
          );
        const supersededIds = olderPending
          .filter((candidate) => {
            const candidatePayload = connectionIntentPayloadSchema.safeParse(
              candidate.payload,
            );
            return (
              candidatePayload.success &&
              candidatePayload.data.serviceSlug === payload.serviceSlug && candidatePayload.data.purpose === payload.purpose
            );
          })
          .map((candidate) => candidate.id);
        if (supersededIds.length > 0) {
          await notifyChatConfirmationResolution(tx, { companyId: issue.companyId, issueId: issue.id, kind: "connection_intent" });
          await tx
            .delete(toolOauthStates)
            .where(inArray(toolOauthStates.interactionId, supersededIds));
          const superseded = await tx
            .update(issueThreadInteractions)
            .set({
              status: "expired",
              result: {
                version: 1,
                outcome: "superseded",
                supersededByInteractionId: row.id,
              },
              resolvedAt: now(),
              updatedAt: now(),
            })
            .where(inArray(issueThreadInteractions.id, supersededIds))
            .returning();
          for (const previous of superseded) {
            await enqueueTerminalIssueInteractionChatPublications(tx as unknown as Db, hydrateInteraction(previous));
          }
        }
        await touchIssue(tx, issue.id, issue.companyId);
        inserted = true;
        await enqueueIssueInteractionChatPublications(tx as unknown as Db, hydrateInteraction(row));
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.connection);
        return row;
      });

      const interaction = hydrateInteraction(created) as ConnectionIntentInteraction;
      if (inserted) await emitInteractionCreatedTelemetry(db, {
        issue,
        interactionKind: "connection_intent",
        usedDeprecatedResolverPolicyAlias: false,
      });
      return interaction;
    },
    updateConnectionIntentPhase: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      phase: ConnectionIntentInteraction["payload"]["phase"],
      actor: InteractionActor,
      setupAccess?: ConnectionIntentInteraction["payload"]["setupAccess"],
    ) => {
      const current = await getPendingInteractionForResolution({
        issue,
        interactionId,
      });
      if (current.kind !== "connection_intent") {
        throw unprocessable(
          "Only connection_intent interactions have a connection phase",
        );
      }
      assertInteractionResolutionAllowed(current, actor);
      connectionIntentPayloadSchema.parse(current.payload);
      const [updated] = await db
        .update(issueThreadInteractions)
        .set({ payload: sql`${issueThreadInteractions.payload} || ${JSON.stringify({ phase, ...(setupAccess ? { setupAccess } : {}) })}::jsonb`, updatedAt: now() })
        .where(
          and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.status, "pending"),
          ),
        )
        .returning();
      if (!updated) throw interactionAlreadyResolvedError();
      await touchIssue(db, issue.id, issue.companyId);
      return hydrateInteraction(updated) as ConnectionIntentInteraction;
    },
    resolveConnectionIntent: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      resultInput: ConnectionIntentInteraction["result"] extends infer T
        ? NonNullable<T>
        : never,
      actor: InteractionActor,
      mutationOptions: InteractionResolutionMutationOptions = {},
    ) => {
      const result = connectionIntentResultSchema.parse(resultInput);
      const current = await getPendingInteractionForResolution({
        issue,
        interactionId,
      });
      if (current.kind !== "connection_intent") {
        throw unprocessable(
          "Only connection_intent interactions can be resolved by this operation",
        );
      }
      if (!actor.userId)
        throw forbidden("Connection intents require a human resolver");
      assertInteractionResolutionAllowed(current, actor);
      const status =
        result.outcome === "connected"
          ? "accepted"
          : result.outcome === "declined"
            ? "rejected"
            : "expired";
      const resolvedAt = now();
      const updated = await db.transaction(async (tx) => {
        await notifyChatConfirmationResolution(tx, current);
        await mutationOptions.beforeResolveInTransaction?.(tx);
        await notifyIssueReviewState(tx, current);
        const [row] = await tx
        .update(issueThreadInteractions)
        .set({
          status,
          result,
          resolvedByUserId: actor.userId,
          resolvedAt,
          updatedAt: resolvedAt,
        })
        .where(
          and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.status, "pending"),
          ),
        )
        .returning();
        if (!row) throw interactionAlreadyResolvedError();
        if (status === "accepted" || status === "rejected") {
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.connection);
          await tx.insert(connectionIntentDeliveries).values({ interactionId, companyId: issue.companyId }).onConflictDoNothing();
        }
        await mutationOptions.afterResolveInTransaction?.(tx, hydrateInteraction(row));
        await enqueueTerminalIssueInteractionChatPublications(tx as unknown as Db, hydrateInteraction(row));
        return row;
      });
      if (!updated) throw interactionAlreadyResolvedError();
      await touchIssue(db, issue.id, issue.companyId);
      const interaction = hydrateInteraction(
        updated,
      ) as ConnectionIntentInteraction;
      await emitInteractionResolvedTelemetry(db, interaction);
      return interaction;
    },
    /**
     * Insert the one routine offer a finished task may carry. The routines
     * module validates the offer and its product guardrails; this method owns
     * the card row and the invariants that need the task lock: the task is
     * done, the offering agent is its assignee, and the task has never carried
     * an offer before (whatever became of it).
     */
    createRoutineSuggestion: async (
      issue: { id: string; companyId: string },
      input: {
        payload: SuggestRoutinePayload;
        title: string;
        summary: string | null;
        createdByAgentId: string;
        sourceRunId: string | null;
      },
    ): Promise<SuggestRoutineInteraction> => {
      const payload = suggestRoutinePayloadSchema.parse(input.payload);
      const created = await db.transaction(async (tx) => {
        const [issueRow] = await tx
          .select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
          .for("update");
        if (!issueRow) throw notFound("Issue not found");
        // An offer made while the agent's completion is still settling is held
        // until the task is done; a cancelled task never gets one.
        if (issueRow.status === "cancelled") {
          throw conflict("A routine cannot be offered for a cancelled task", {
            code: "routine_suggestion_task_not_done",
          });
        }
        if (issueRow.assigneeAgentId !== input.createdByAgentId) {
          throw forbidden("Only the agent assigned to the task can offer a routine for it");
        }
        const [existing] = await tx
          .select({ id: issueThreadInteractions.id })
          .from(issueThreadInteractions)
          .where(and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.kind, "suggest_routine"),
          ))
          .limit(1);
        if (existing) {
          throw conflict("This task already has a routine offer", {
            code: "routine_suggestion_exists",
            interactionId: existing.id,
          });
        }
        let sourceRunId: string | null = null;
        if (input.sourceRunId) {
          const [run] = await tx
            .select({ id: heartbeatRuns.id })
            .from(heartbeatRuns)
            .where(and(
              eq(heartbeatRuns.id, input.sourceRunId),
              eq(heartbeatRuns.companyId, issue.companyId),
              eq(heartbeatRuns.agentId, input.createdByAgentId),
            ));
          sourceRunId = run?.id ?? null;
        }
        const [row] = await tx
          .insert(issueThreadInteractions)
          .values({
            companyId: issue.companyId,
            issueId: issue.id,
            kind: "suggest_routine",
            status: "pending",
            continuationPolicy: "none",
            requestedResolverPolicy: "human_only",
            effectiveResolverPolicy: "human_only",
            resolverPolicyProvenance: "explicit",
            effectiveResolverPolicySource: "requested",
            sourceRunId,
            title: input.title,
            summary: input.summary,
            createdByAgentId: input.createdByAgentId,
            payload,
          })
          .returning();
        await touchIssue(tx, issue.id, issue.companyId);
        return row!;
      });
      await emitInteractionCreatedTelemetry(db, {
        issue,
        interactionKind: "suggest_routine",
        usedDeprecatedResolverPolicyAlias: false,
      });
      return hydrateInteraction(created) as SuggestRoutineInteraction;
    },

    /**
     * Settle a pending routine offer for a person. Accepting claims the card
     * (pending -> accepted) before the routine exists, so concurrent accepts
     * create one routine; the caller then records the routine with
     * `recordAcceptedRoutineSuggestion`, or `releaseRoutineSuggestionClaim`
     * when creating it failed. Declining is final.
     */
    claimRoutineSuggestion: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      outcome: "accepted" | "declined",
      actor: InteractionActor,
    ): Promise<SuggestRoutineInteraction & { claim: AcceptClaim | null }> => {
      let claim: string | null = null;
      let tookOver = false;
      let strandedRoutineId: string | null = null;
      const updated = await db.transaction(async (tx) => {
        const [issueRow] = await tx
          .select({ status: issues.status })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
          .for("update");
        if (!issueRow) throw notFound("Issue not found");
        const [current] = await tx
          .select()
          .from(issueThreadInteractions)
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
          ));
        if (!current || current.kind !== "suggest_routine") throw interactionNotFoundError();
        const claimedAt = now();
        const stranded = strandedAcceptClaim(current, outcome, claimedAt);
        if (current.status !== "pending" && !stranded) throw interactionTerminalError(current);
        if (issueRow.status === "cancelled") throw interactionIssueClosedError();
        if (!isRoutineSuggestionOpenOnIssue(current, issueRow.status)) {
          throw conflict("This offer opens once the task is done", { code: "routine_suggestion_task_not_done" });
        }
        assertInteractionResolutionAllowed(current, actor);
        const claimId = outcome === "accepted" ? randomUUID() : null;
        const result = { version: 1, outcome, ...(claimId ? { claimId } : {}) } as SuggestRoutineResult;
        strandedRoutineId = stranded ? pendingRoutineIdOf(current.result) : null;
        tookOver = stranded;
        claim = claimId;
        const [row] = await tx
          .update(issueThreadInteractions)
          .set(stranded
            ? { result, resolvedByUserId: actor.userId ?? null, updatedAt: claimedAt }
            : {
              status: outcome === "accepted" ? "accepted" : "rejected",
              result,
              resolvedByUserId: actor.userId ?? null,
              resolvedByAgentId: null,
              resolvedAt: claimedAt,
              updatedAt: claimedAt,
            })
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            stranded
              ? and(eq(issueThreadInteractions.status, "accepted"), eq(issueThreadInteractions.updatedAt, current.updatedAt))
              : eq(issueThreadInteractions.status, "pending"),
          ))
          .returning();
        if (!row) throw interactionAlreadyResolvedError();
        return row;
      });
      await touchIssue(db, issue.id, issue.companyId);
      const interaction = hydrateInteraction(updated) as SuggestRoutineInteraction;
      if (outcome === "declined") await emitInteractionResolvedTelemetry(db, interaction);
      const accepted: SuggestRoutineInteraction & { claim: AcceptClaim | null } = Object.assign(interaction, {
        claim: claim ? { claimId: claim, tookOver, strandedRoutineId } : null,
      });
      return accepted;
    },

    recordAcceptedRoutineSuggestion: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      claimId: string,
      result: Omit<SuggestRoutineResult, "version" | "outcome">,
    ): Promise<SuggestRoutineInteraction> => {
      const parsed = suggestRoutineResultSchema.parse({ version: 1, outcome: "accepted", ...result });
      const [row] = await db
        .update(issueThreadInteractions)
        .set({ result: parsed, updatedAt: now() })
        .where(and(
          eq(issueThreadInteractions.id, interactionId),
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
          eq(issueThreadInteractions.kind, "suggest_routine"),
          eq(issueThreadInteractions.status, "accepted"),
          claimIdMatches(claimId),
        ))
        .returning();
      if (!row) throw acceptClaimLostError();
      const interaction = hydrateInteraction(row) as SuggestRoutineInteraction;
      // The acceptance is saved: what follows must not undo it.
      try {
        await touchIssue(db, issue.id, issue.companyId);
        await emitInteractionResolvedTelemetry(db, interaction);
      } catch (error) {
        logger.warn({ err: error, interactionId }, "Saved an accepted card but could not refresh its task");
      }
      return interaction;
    },

    /**
     * The routine offers on many tasks in one query, for the responsibilities
     * automation read: pending ones (open only once the task is done, which
     * the caller checks) and accepted ones (the task already repeats).
     * Declined, withdrawn and expired offers are left out.
     */
    routineSuggestionsForIssues: async (
      companyId: string,
      issueIds: readonly string[],
    ): Promise<Array<{
      id: string;
      issueId: string;
      status: "pending" | "accepted";
      createdByAgentId: string | null;
      payload: SuggestRoutinePayload;
    }>> => {
      if (issueIds.length === 0) return [];
      const rows = await db
        .select({
          id: issueThreadInteractions.id,
          issueId: issueThreadInteractions.issueId,
          status: issueThreadInteractions.status,
          createdByAgentId: issueThreadInteractions.createdByAgentId,
          payload: issueThreadInteractions.payload,
        })
        .from(issueThreadInteractions)
        .where(and(
          eq(issueThreadInteractions.companyId, companyId),
          inArray(issueThreadInteractions.issueId, [...new Set(issueIds)]),
          eq(issueThreadInteractions.kind, "suggest_routine"),
          inArray(issueThreadInteractions.status, ["pending", "accepted"]),
        ))
        .orderBy(desc(issueThreadInteractions.createdAt));
      return rows.flatMap((row) => {
        const payload = suggestRoutinePayloadSchema.safeParse(row.payload);
        if (!payload.success) return [];
        return [{
          id: row.id,
          issueId: row.issueId,
          status: row.status as "pending" | "accepted",
          createdByAgentId: row.createdByAgentId,
          payload: payload.data,
        }];
      });
    },

    /**
     * Note on the card the routine an accept claim just made, before its
     * trigger and filing, so an accept that takes the claim over can archive
     * it. False when the claim is no longer this accept's.
     */
    noteAcceptClaimRoutine: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      claimId: string,
      routineId: string,
    ): Promise<boolean> => {
      const rows = await db
        .update(issueThreadInteractions)
        .set({
          result: sql`jsonb_set(${issueThreadInteractions.result}, '{pendingRoutineId}', to_jsonb(${routineId}::text))`,
          updatedAt: now(),
        })
        .where(and(
          eq(issueThreadInteractions.id, interactionId),
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
          inArray(issueThreadInteractions.kind, ["suggest_routine", "propose_automation"]),
          eq(issueThreadInteractions.status, "accepted"),
          claimIdMatches(claimId),
        ))
        .returning({ id: issueThreadInteractions.id });
      return rows.length > 0;
    },

    /** Close an accept claim that has nothing left to do: the task already repeats. */
    expireAcceptClaim: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      claimId: string,
    ) => {
      await db
        .update(issueThreadInteractions)
        .set({ status: "expired", result: null, updatedAt: now() })
        .where(and(
          eq(issueThreadInteractions.id, interactionId),
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
          inArray(issueThreadInteractions.kind, ["suggest_routine", "propose_automation"]),
          eq(issueThreadInteractions.status, "accepted"),
          claimIdMatches(claimId),
        ));
      await touchIssue(db, issue.id, issue.companyId);
    },

    /** Reopen an accepted offer whose routine could not be created. */
    releaseRoutineSuggestionClaim: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      claimId: string,
    ) => {
      await db
        .update(issueThreadInteractions)
        .set({ status: "pending", result: null, resolvedByUserId: null, resolvedAt: null, updatedAt: now() })
        .where(and(
          eq(issueThreadInteractions.id, interactionId),
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
          eq(issueThreadInteractions.kind, "suggest_routine"),
          eq(issueThreadInteractions.status, "accepted"),
          claimIdMatches(claimId),
          sql`${issueThreadInteractions.result} ->> 'routineId' is null`,
        ));
      await touchIssue(db, issue.id, issue.companyId);
    },
    /**
     * Insert a bar proposal in a responsibility's bar conversation. The
     * responsibility-bars module validates the bar and derives its plain
     * words; this method owns the card row and the invariants that need the
     * task lock: the task is a bar conversation that is not cancelled, the
     * proposing agent is its assignee, and only one proposal is pending (a
     * new one replaces the old, which reads as `replaced`).
     */
    createBarProposal: async (
      issue: { id: string; companyId: string },
      input: {
        payload: ProposeResponsibilityBarPayload;
        title: string;
        summary: string | null;
        createdByAgentId: string;
        sourceRunId: string | null;
      },
    ): Promise<{ interaction: ProposeResponsibilityBarInteraction; replacedIds: string[] }> => {
      const payload = proposeResponsibilityBarPayloadSchema.parse(input.payload);
      const created = await db.transaction(async (tx) => {
        const [issueRow] = await tx
          .select({
            status: issues.status,
            assigneeAgentId: issues.assigneeAgentId,
            originKind: issues.originKind,
            originId: issues.originId,
          })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
          .for("update");
        if (!issueRow) throw notFound("Issue not found");
        if (issueRow.originKind !== RESPONSIBILITY_BAR_ORIGIN_KIND || issueRow.originId !== payload.responsibilityId) {
          throw unprocessable("A bar can only be proposed in that responsibility's bar conversation", {
            code: "responsibility_bar_not_bar_conversation",
          });
        }
        if (issueRow.status === "cancelled") {
          throw conflict("This bar conversation was cancelled", { code: "responsibility_bar_conversation_cancelled" });
        }
        if (issueRow.assigneeAgentId !== input.createdByAgentId) {
          throw forbidden("Only the agent in this bar conversation can propose a bar");
        }
        let sourceRunId: string | null = null;
        if (input.sourceRunId) {
          const [run] = await tx
            .select({ id: heartbeatRuns.id })
            .from(heartbeatRuns)
            .where(and(
              eq(heartbeatRuns.id, input.sourceRunId),
              eq(heartbeatRuns.companyId, issue.companyId),
              eq(heartbeatRuns.agentId, input.createdByAgentId),
            ));
          sourceRunId = run?.id ?? null;
        }
        const [row] = await tx
          .insert(issueThreadInteractions)
          .values({
            companyId: issue.companyId,
            issueId: issue.id,
            kind: "propose_responsibility_bar",
            status: "pending",
            continuationPolicy: "none",
            requestedResolverPolicy: "human_only",
            effectiveResolverPolicy: "human_only",
            resolverPolicyProvenance: "explicit",
            effectiveResolverPolicySource: "requested",
            sourceRunId,
            title: input.title,
            summary: input.summary,
            createdByAgentId: input.createdByAgentId,
            payload,
          })
          .returning();
        const resolvedAt = now();
        const replaced = await tx
          .update(issueThreadInteractions)
          .set({
            status: "expired",
            result: {
              version: 1,
              outcome: "replaced",
              replacedByInteractionId: row!.id,
            } satisfies ProposeResponsibilityBarResult,
            resolvedAt,
            updatedAt: resolvedAt,
          })
          .where(and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.kind, "propose_responsibility_bar"),
            eq(issueThreadInteractions.status, "pending"),
            ne(issueThreadInteractions.id, row!.id),
          ))
          .returning({ id: issueThreadInteractions.id });
        await touchIssue(tx, issue.id, issue.companyId);
        return { row: row!, replacedIds: replaced.map((entry) => entry.id) };
      });
      await emitInteractionCreatedTelemetry(db, {
        issue,
        interactionKind: "propose_responsibility_bar",
        usedDeprecatedResolverPolicyAlias: false,
      });
      return {
        interaction: hydrateInteraction(created.row) as ProposeResponsibilityBarInteraction,
        replacedIds: created.replacedIds,
      };
    },

    /**
     * Settle a pending bar proposal for a person. `applyInTransaction` runs in
     * the same transaction, after the card is locked as pending and before it
     * is marked accepted, so applying the bar and settling the card commit or
     * fail together. Declining is quiet: the conversation simply continues.
     */
    resolveBarProposal: async <T>(
      issue: { id: string; companyId: string },
      interactionId: string,
      outcome: "accepted" | "declined",
      actor: InteractionActor,
      applyInTransaction?: (tx: DbTransaction, interaction: ProposeResponsibilityBarInteraction) => Promise<T>,
      /** What an accepted card records beyond its outcome (the supporting metrics the person dropped). */
      acceptedDetails?: (interaction: ProposeResponsibilityBarInteraction) => Pick<ProposeResponsibilityBarResult, "droppedMetrics">,
    ): Promise<{ interaction: ProposeResponsibilityBarInteraction; applied: T | null }> => {
      const settled = await db.transaction(async (tx) => {
        const [issueRow] = await tx
          .select({ status: issues.status })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
          .for("update");
        if (!issueRow) throw notFound("Issue not found");
        const [current] = await tx
          .select()
          .from(issueThreadInteractions)
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
          ))
          .for("update");
        if (!current || current.kind !== "propose_responsibility_bar") throw interactionNotFoundError();
        if (current.status !== "pending") throw interactionTerminalError(current);
        if (!isBarProposalOpenOnIssue(current, issueRow.status)) throw interactionIssueClosedError();
        assertInteractionResolutionAllowed(current, actor);
        const hydrated = hydrateInteraction(current) as ProposeResponsibilityBarInteraction;
        const applied = outcome === "accepted" && applyInTransaction
          ? await applyInTransaction(tx as unknown as DbTransaction, hydrated)
          : null;
        const resolvedAt = now();
        const result: ProposeResponsibilityBarResult = outcome === "accepted"
          ? { version: 1, outcome, responsibilityId: hydrated.payload.responsibilityId, ...acceptedDetails?.(hydrated) }
          : { version: 1, outcome };
        const [row] = await tx
          .update(issueThreadInteractions)
          .set({
            status: outcome === "accepted" ? "accepted" : "rejected",
            result,
            resolvedByUserId: actor.userId ?? null,
            resolvedByAgentId: null,
            resolvedAt,
            updatedAt: resolvedAt,
          })
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.status, "pending"),
          ))
          .returning();
        if (!row) throw interactionAlreadyResolvedError();
        await touchIssue(tx, issue.id, issue.companyId);
        return { row, applied };
      });
      const interaction = hydrateInteraction(settled.row) as ProposeResponsibilityBarInteraction;
      await emitInteractionResolvedTelemetry(db, interaction);
      return { interaction, applied: settled.applied };
    },

    /**
     * Insert proposed dashboard changes in a person's dashboard conversation.
     * The responsibility-dashboard module validates the change set and
     * derives its plain words; this method owns the card row and the
     * invariants that need the task lock: the task is that person's dashboard
     * conversation and not cancelled, the proposing agent is its assignee, and
     * only one proposal is pending (a new one replaces the old, which reads as
     * `replaced`).
     */
    createDashboardChangesProposal: async (
      issue: { id: string; companyId: string },
      input: {
        payload: ProposeDashboardChangesPayload;
        title: string;
        summary: string | null;
        createdByAgentId: string;
        sourceRunId: string | null;
      },
    ): Promise<{ interaction: ProposeDashboardChangesInteraction; replacedIds: string[] }> => {
      const payload = proposeDashboardChangesPayloadSchema.parse(input.payload) as ProposeDashboardChangesPayload;
      const created = await db.transaction(async (tx) => {
        const [issueRow] = await tx
          .select({
            status: issues.status,
            assigneeAgentId: issues.assigneeAgentId,
            originKind: issues.originKind,
            originId: issues.originId,
          })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
          .for("update");
        if (!issueRow) throw notFound("Issue not found");
        if (issueRow.originKind !== RESPONSIBILITY_DASHBOARD_ORIGIN_KIND || issueRow.originId !== payload.ownerUserId) {
          throw unprocessable("Dashboard changes can only be proposed in that person's dashboard conversation", {
            code: "responsibility_dashboard_not_dashboard_conversation",
          });
        }
        if (issueRow.status === "cancelled") {
          throw conflict("This dashboard conversation was cancelled", { code: "responsibility_dashboard_conversation_cancelled" });
        }
        if (issueRow.assigneeAgentId !== input.createdByAgentId) {
          throw forbidden("Only the agent in this dashboard conversation can propose changes");
        }
        let sourceRunId: string | null = null;
        if (input.sourceRunId) {
          const [run] = await tx
            .select({ id: heartbeatRuns.id })
            .from(heartbeatRuns)
            .where(and(
              eq(heartbeatRuns.id, input.sourceRunId),
              eq(heartbeatRuns.companyId, issue.companyId),
              eq(heartbeatRuns.agentId, input.createdByAgentId),
            ));
          sourceRunId = run?.id ?? null;
        }
        const [row] = await tx
          .insert(issueThreadInteractions)
          .values({
            companyId: issue.companyId,
            issueId: issue.id,
            kind: "propose_dashboard_changes",
            status: "pending",
            continuationPolicy: "none",
            requestedResolverPolicy: "human_only",
            effectiveResolverPolicy: "human_only",
            resolverPolicyProvenance: "explicit",
            effectiveResolverPolicySource: "requested",
            sourceRunId,
            title: input.title,
            summary: input.summary,
            createdByAgentId: input.createdByAgentId,
            payload,
          })
          .returning();
        const resolvedAt = now();
        const replaced = await tx
          .update(issueThreadInteractions)
          .set({
            status: "expired",
            result: {
              version: 1,
              outcome: "replaced",
              replacedByInteractionId: row!.id,
            } satisfies ProposeDashboardChangesResult,
            resolvedAt,
            updatedAt: resolvedAt,
          })
          .where(and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.kind, "propose_dashboard_changes"),
            eq(issueThreadInteractions.status, "pending"),
            ne(issueThreadInteractions.id, row!.id),
          ))
          .returning({ id: issueThreadInteractions.id });
        await touchIssue(tx, issue.id, issue.companyId);
        return { row: row!, replacedIds: replaced.map((entry) => entry.id) };
      });
      await emitInteractionCreatedTelemetry(db, {
        issue,
        interactionKind: "propose_dashboard_changes",
        usedDeprecatedResolverPolicyAlias: false,
      });
      return {
        interaction: hydrateInteraction(created.row) as ProposeDashboardChangesInteraction,
        replacedIds: created.replacedIds,
      };
    },

    /**
     * Settle pending dashboard changes for a person. `applyInTransaction`
     * runs in the same transaction, after the card is locked as pending and
     * before it is marked accepted, so applying the changes, saving the
     * versions and settling the card commit or fail together. Declining is
     * quiet: the conversation simply continues.
     */
    resolveDashboardChangesProposal: async <T>(
      issue: { id: string; companyId: string },
      interactionId: string,
      outcome: "accepted" | "declined",
      actor: InteractionActor,
      applyInTransaction?: (tx: DbTransaction, interaction: ProposeDashboardChangesInteraction) => Promise<T>,
      /** What an accepted card records beyond its outcome. */
      acceptedDetails?: (applied: T) => Omit<ProposeDashboardChangesResult, "version" | "outcome">,
    ): Promise<{ interaction: ProposeDashboardChangesInteraction; applied: T | null }> => {
      const settled = await db.transaction(async (tx) => {
        const [issueRow] = await tx
          .select({ status: issues.status })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
          .for("update");
        if (!issueRow) throw notFound("Issue not found");
        const [current] = await tx
          .select()
          .from(issueThreadInteractions)
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
          ))
          .for("update");
        if (!current || current.kind !== "propose_dashboard_changes") throw interactionNotFoundError();
        if (current.status !== "pending") throw interactionTerminalError(current);
        if (!isDashboardChangesOpenOnIssue(current, issueRow.status)) throw interactionIssueClosedError();
        assertInteractionResolutionAllowed(current, actor);
        const hydrated = hydrateInteraction(current) as ProposeDashboardChangesInteraction;
        const applied = outcome === "accepted" && applyInTransaction
          ? await applyInTransaction(tx as unknown as DbTransaction, hydrated)
          : null;
        const resolvedAt = now();
        const result: ProposeDashboardChangesResult = outcome === "accepted"
          ? { version: 1, outcome, ...(applied !== null && acceptedDetails ? acceptedDetails(applied) : {}) }
          : { version: 1, outcome };
        const [row] = await tx
          .update(issueThreadInteractions)
          .set({
            status: outcome === "accepted" ? "accepted" : "rejected",
            result,
            resolvedByUserId: actor.userId ?? null,
            resolvedByAgentId: null,
            resolvedAt,
            updatedAt: resolvedAt,
          })
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.status, "pending"),
          ))
          .returning();
        if (!row) throw interactionAlreadyResolvedError();
        await touchIssue(tx, issue.id, issue.companyId);
        return { row, applied };
      });
      const interaction = hydrateInteraction(settled.row) as ProposeDashboardChangesInteraction;
      await emitInteractionResolvedTelemetry(db, interaction);
      return { interaction, applied: settled.applied };
    },

    /**
     * Insert an automation proposal in a task's automation conversation. The
     * automation-conversations module validates it and derives its plain
     * words; this method owns the card row and the invariants that need the
     * task lock: the task is that automation conversation and not cancelled,
     * the proposing agent is its assignee, and only one proposal is pending (a
     * new one replaces the old, which reads as `replaced`).
     */
    createAutomationProposal: async (
      issue: { id: string; companyId: string },
      input: {
        payload: ProposeAutomationPayload;
        title: string;
        summary: string | null;
        createdByAgentId: string;
        sourceRunId: string | null;
      },
    ): Promise<{ interaction: ProposeAutomationInteraction; replacedIds: string[] }> => {
      const payload = proposeAutomationPayloadSchema.parse(input.payload);
      const created = await db.transaction(async (tx) => {
        const [issueRow] = await tx
          .select({
            status: issues.status,
            assigneeAgentId: issues.assigneeAgentId,
            originKind: issues.originKind,
            originId: issues.originId,
          })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
          .for("update");
        if (!issueRow) throw notFound("Issue not found");
        if (issueRow.originKind !== AUTOMATION_CONVERSATION_ORIGIN_KIND || issueRow.originId !== payload.sourceIssueId) {
          throw unprocessable("An automation can only be proposed in that task's automation conversation", {
            code: "automation_not_automation_conversation",
          });
        }
        if (issueRow.status === "cancelled") {
          throw conflict("This automation conversation was cancelled", { code: "automation_conversation_cancelled" });
        }
        if (issueRow.assigneeAgentId !== input.createdByAgentId) {
          throw forbidden("Only the agent in this automation conversation can propose an automation");
        }
        let sourceRunId: string | null = null;
        if (input.sourceRunId) {
          const [run] = await tx
            .select({ id: heartbeatRuns.id })
            .from(heartbeatRuns)
            .where(and(
              eq(heartbeatRuns.id, input.sourceRunId),
              eq(heartbeatRuns.companyId, issue.companyId),
              eq(heartbeatRuns.agentId, input.createdByAgentId),
            ));
          sourceRunId = run?.id ?? null;
        }
        const [row] = await tx
          .insert(issueThreadInteractions)
          .values({
            companyId: issue.companyId,
            issueId: issue.id,
            kind: "propose_automation",
            status: "pending",
            continuationPolicy: "none",
            requestedResolverPolicy: "human_only",
            effectiveResolverPolicy: "human_only",
            resolverPolicyProvenance: "explicit",
            effectiveResolverPolicySource: "requested",
            sourceRunId,
            title: input.title,
            summary: input.summary,
            createdByAgentId: input.createdByAgentId,
            payload,
          })
          .returning();
        const resolvedAt = now();
        const replaced = await tx
          .update(issueThreadInteractions)
          .set({
            status: "expired",
            result: {
              version: 1,
              outcome: "replaced",
              replacedByInteractionId: row!.id,
            } satisfies ProposeAutomationResult,
            resolvedAt,
            updatedAt: resolvedAt,
          })
          .where(and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.kind, "propose_automation"),
            eq(issueThreadInteractions.status, "pending"),
            ne(issueThreadInteractions.id, row!.id),
          ))
          .returning({ id: issueThreadInteractions.id });
        await touchIssue(tx, issue.id, issue.companyId);
        return { row: row!, replacedIds: replaced.map((entry) => entry.id) };
      });
      await emitInteractionCreatedTelemetry(db, {
        issue,
        interactionKind: "propose_automation",
        usedDeprecatedResolverPolicyAlias: false,
      });
      return {
        interaction: hydrateInteraction(created.row) as ProposeAutomationInteraction,
        replacedIds: created.replacedIds,
      };
    },

    /**
     * Settle a pending automation proposal for a person. Accepting claims the
     * card (pending -> accepted) before the automation exists, so concurrent
     * accepts create one; the caller then records it with
     * `recordAcceptedAutomationProposal`, or `releaseAutomationProposalClaim`
     * when creating it failed. Declining is quiet: the conversation continues.
     */
    claimAutomationProposal: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      outcome: "accepted" | "declined",
      actor: InteractionActor,
    ): Promise<ProposeAutomationInteraction & { claim: AcceptClaim | null }> => {
      let claim: string | null = null;
      let tookOver = false;
      let strandedRoutineId: string | null = null;
      const updated = await db.transaction(async (tx) => {
        const [issueRow] = await tx
          .select({ status: issues.status })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
          .for("update");
        if (!issueRow) throw notFound("Issue not found");
        const [current] = await tx
          .select()
          .from(issueThreadInteractions)
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
          ))
          .for("update");
        if (!current || current.kind !== "propose_automation") throw interactionNotFoundError();
        const claimedAt = now();
        const stranded = strandedAcceptClaim(current, outcome, claimedAt);
        if (current.status !== "pending" && !stranded) throw interactionTerminalError(current);
        if (!isAutomationProposalOpenOnIssue(current, issueRow.status)) throw interactionIssueClosedError();
        assertInteractionResolutionAllowed(current, actor);
        const claimId = outcome === "accepted" ? randomUUID() : null;
        const result = { version: 1, outcome, ...(claimId ? { claimId } : {}) } as ProposeAutomationResult;
        strandedRoutineId = stranded ? pendingRoutineIdOf(current.result) : null;
        tookOver = stranded;
        claim = claimId;
        const [row] = await tx
          .update(issueThreadInteractions)
          .set(stranded
            ? { result, resolvedByUserId: actor.userId ?? null, updatedAt: claimedAt }
            : {
              status: outcome === "accepted" ? "accepted" : "rejected",
              result,
              resolvedByUserId: actor.userId ?? null,
              resolvedByAgentId: null,
              resolvedAt: claimedAt,
              updatedAt: claimedAt,
            })
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            stranded
              ? and(eq(issueThreadInteractions.status, "accepted"), eq(issueThreadInteractions.updatedAt, current.updatedAt))
              : eq(issueThreadInteractions.status, "pending"),
          ))
          .returning();
        if (!row) throw interactionAlreadyResolvedError();
        return row;
      });
      await touchIssue(db, issue.id, issue.companyId);
      const interaction = hydrateInteraction(updated) as ProposeAutomationInteraction;
      if (outcome === "declined") await emitInteractionResolvedTelemetry(db, interaction);
      const accepted: ProposeAutomationInteraction & { claim: AcceptClaim | null } = Object.assign(interaction, {
        claim: claim ? { claimId: claim, tookOver, strandedRoutineId } : null,
      });
      return accepted;
    },

    recordAcceptedAutomationProposal: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      claimId: string,
      result: Omit<ProposeAutomationResult, "version" | "outcome">,
    ): Promise<ProposeAutomationInteraction> => {
      const parsed = proposeAutomationResultSchema.parse({ version: 1, outcome: "accepted", ...result });
      const [row] = await db
        .update(issueThreadInteractions)
        .set({ result: parsed, updatedAt: now() })
        .where(and(
          eq(issueThreadInteractions.id, interactionId),
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
          eq(issueThreadInteractions.kind, "propose_automation"),
          eq(issueThreadInteractions.status, "accepted"),
          claimIdMatches(claimId),
        ))
        .returning();
      if (!row) throw acceptClaimLostError();
      const interaction = hydrateInteraction(row) as ProposeAutomationInteraction;
      // The acceptance is saved: what follows must not undo it.
      try {
        await touchIssue(db, issue.id, issue.companyId);
        await emitInteractionResolvedTelemetry(db, interaction);
      } catch (error) {
        logger.warn({ err: error, interactionId }, "Saved an accepted card but could not refresh its task");
      }
      return interaction;
    },

    /** Reopen an accepted proposal whose automation could not be created. */
    releaseAutomationProposalClaim: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      claimId: string,
    ) => {
      await db
        .update(issueThreadInteractions)
        .set({ status: "pending", result: null, resolvedByUserId: null, resolvedAt: null, updatedAt: now() })
        .where(and(
          eq(issueThreadInteractions.id, interactionId),
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
          eq(issueThreadInteractions.kind, "propose_automation"),
          eq(issueThreadInteractions.status, "accepted"),
          claimIdMatches(claimId),
          sql`${issueThreadInteractions.result} ->> 'routineId' is null`,
        ));
      await touchIssue(db, issue.id, issue.companyId);
    },

    /**
     * Create or idempotently reuse a pending inline routine template offer on
     * an issue. Reuses an existing interaction with the same idempotencyKey or
     * an existing pending offer for the same templateKey on the issue.
     */
    createRoutineTemplateOfferInteraction: async (
      issue: { id: string; companyId: string },
      input: {
        payload: RecommendRoutineTemplatePayload;
        title: string;
        summary: string | null;
        createdByAgentId: string | null;
        createdByUserId: string | null;
        sourceRunId: string | null;
        idempotencyKey?: string | null;
      },
    ): Promise<{ interaction: RecommendRoutineTemplateInteraction; created: boolean }> => {
      const payload = recommendRoutineTemplatePayloadSchema.parse(input.payload);
      const idempotencyKey = input.idempotencyKey?.trim() || null;
      const result = await db.transaction(async (tx) => {
        const [issueRow] = await tx
          .select({ status: issues.status })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
          .for("update");
        if (!issueRow) throw notFound("Issue not found");
        if (issueRow.status === "cancelled") {
          throw conflict("A routine template cannot be recommended on a cancelled task", {
            code: "routine_template_offer_issue_cancelled",
          });
        }

        if (idempotencyKey) {
          const [existingByKey] = await tx
            .select()
            .from(issueThreadInteractions)
            .where(and(
              eq(issueThreadInteractions.companyId, issue.companyId),
              eq(issueThreadInteractions.issueId, issue.id),
              eq(issueThreadInteractions.idempotencyKey, idempotencyKey),
            ))
            .limit(1);
          if (existingByKey) {
            if (existingByKey.kind !== "recommend_routine_template") {
              throw conflict("Idempotency key is already used by another interaction", {
                code: "interaction_idempotency_conflict",
              });
            }
            return { row: existingByKey, created: false };
          }
        }

        const [existingPending] = await tx
          .select()
          .from(issueThreadInteractions)
          .where(and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.kind, "recommend_routine_template"),
            eq(issueThreadInteractions.status, "pending"),
            sql`${issueThreadInteractions.payload} ->> 'templateKey' = ${payload.templateKey}`,
          ))
          .orderBy(desc(issueThreadInteractions.createdAt))
          .limit(1);
        if (existingPending) {
          return { row: existingPending, created: false };
        }

        let sourceRunId: string | null = null;
        if (input.sourceRunId && input.createdByAgentId) {
          const [run] = await tx
            .select({ id: heartbeatRuns.id })
            .from(heartbeatRuns)
            .where(and(
              eq(heartbeatRuns.id, input.sourceRunId),
              eq(heartbeatRuns.companyId, issue.companyId),
              eq(heartbeatRuns.agentId, input.createdByAgentId),
            ));
          sourceRunId = run?.id ?? null;
        }

        const [row] = await tx
          .insert(issueThreadInteractions)
          .values({
            companyId: issue.companyId,
            issueId: issue.id,
            kind: "recommend_routine_template",
            status: "pending",
            continuationPolicy: "none",
            requestedResolverPolicy: "human_only",
            effectiveResolverPolicy: "human_only",
            resolverPolicyProvenance: "explicit",
            effectiveResolverPolicySource: "requested",
            idempotencyKey,
            sourceRunId,
            title: input.title,
            summary: input.summary,
            createdByAgentId: input.createdByAgentId,
            createdByUserId: input.createdByUserId,
            payload,
          })
          .returning();
        await touchIssue(tx, issue.id, issue.companyId);
        return { row: row!, created: true };
      });

      if (result.created) {
        await emitInteractionCreatedTelemetry(db, {
          issue,
          interactionKind: "recommend_routine_template",
          usedDeprecatedResolverPolicyAlias: false,
        });
      }
      return {
        interaction: hydrateInteraction(result.row) as RecommendRoutineTemplateInteraction,
        created: result.created,
      };
    },

    /**
     * Atomically accept a pending routine template offer: locks the interaction
     * row, installs the routine inside the same database transaction, and
     * records `result.routineId` before committing so concurrent or retried
     * accepts can never install a duplicate routine. Returns idempotently when
     * the offer has already been accepted.
     */
    acceptRoutineTemplateOfferInteraction: async <TInstalled>(
      issue: { id: string; companyId: string },
      interactionId: string,
      actor: InteractionActor,
      install: (
        payload: RecommendRoutineTemplatePayload,
        context: { tx: Db; strandedRoutineId: string | null },
      ) => Promise<{
        installed: TInstalled;
        result: Omit<RecommendRoutineTemplateResult, "version" | "decision">;
      }>,
    ): Promise<{
      interaction: RecommendRoutineTemplateInteraction;
      alreadyAccepted: boolean;
      installed: TInstalled | null;
    }> => {
      const txResult = await db.transaction(async (tx) => {
        const [issueRow] = await tx
          .select({ status: issues.status })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
          .for("update");
        if (!issueRow) throw notFound("Issue not found");
        const [current] = await tx
          .select()
          .from(issueThreadInteractions)
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
          ))
          .for("update");
        if (!current || current.kind !== "recommend_routine_template") throw interactionNotFoundError();
        assertInteractionResolutionAllowed(current, actor);

        if (current.status === "accepted") {
          const parsedExisting = recommendRoutineTemplateResultSchema.safeParse(current.result);
          if (parsedExisting.success && parsedExisting.data.routineId) {
            return { alreadyAccepted: true as const, row: current, installed: null as TInstalled | null };
          }
        }

        const acceptedAt = now();
        const stranded = strandedAcceptClaim(current, "accepted", acceptedAt);
        if (current.status !== "pending" && !stranded) throw interactionTerminalError(current);
        if (!isRoutineTemplateOfferOpenOnIssue(current, issueRow.status)) throw interactionIssueClosedError();

        const payload = recommendRoutineTemplatePayloadSchema.parse(current.payload);
        const strandedRoutineId = stranded ? pendingRoutineIdOf(current.result) : null;
        const outcome = await install(payload, {
          tx: tx as unknown as Db,
          strandedRoutineId,
        });

        const finalResult = recommendRoutineTemplateResultSchema.parse({
          version: 1,
          outcome: "accepted",
          decision: "accepted",
          ...outcome.result,
        });
        const [finalRow] = await tx
          .update(issueThreadInteractions)
          .set({
            status: "accepted",
            result: finalResult,
            resolvedByUserId: actor.userId ?? null,
            resolvedByAgentId: null,
            resolvedAt: current.resolvedAt ?? acceptedAt,
            updatedAt: acceptedAt,
          })
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.kind, "recommend_routine_template"),
            stranded
              ? and(eq(issueThreadInteractions.status, "accepted"), eq(issueThreadInteractions.updatedAt, current.updatedAt))
              : eq(issueThreadInteractions.status, "pending"),
          ))
          .returning();
        if (!finalRow) throw acceptClaimLostError();
        await touchIssue(tx, issue.id, issue.companyId);
        return { alreadyAccepted: false as const, row: finalRow, installed: outcome.installed };
      });

      const interaction = hydrateInteraction(txResult.row) as RecommendRoutineTemplateInteraction;
      if (txResult.alreadyAccepted) {
        return {
          interaction,
          alreadyAccepted: true,
          installed: null,
        };
      }

      try {
        await emitInteractionResolvedTelemetry(db, interaction);
      } catch (error) {
        logger.warn({ err: error, interactionId }, "Saved an accepted routine template offer but could not emit telemetry");
      }
      return {
        interaction,
        alreadyAccepted: false,
        installed: txResult.installed,
      };
    },

    /** Decline a pending routine template offer. */
    declineRoutineTemplateOfferInteraction: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      input: { reason?: string },
      actor: InteractionActor,
    ): Promise<RecommendRoutineTemplateInteraction> => {
      const updated = await db.transaction(async (tx) => {
        const [issueRow] = await tx
          .select({ status: issues.status })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
          .for("update");
        if (!issueRow) throw notFound("Issue not found");
        const [current] = await tx
          .select()
          .from(issueThreadInteractions)
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
          ))
          .for("update");
        if (!current || current.kind !== "recommend_routine_template") throw interactionNotFoundError();
        if (current.status !== "pending") throw interactionTerminalError(current);
        if (!isRoutineTemplateOfferOpenOnIssue(current, issueRow.status)) throw interactionIssueClosedError();
        assertInteractionResolutionAllowed(current, actor);

        const resolvedAt = now();
        const result = recommendRoutineTemplateResultSchema.parse({
          version: 1,
          outcome: "declined",
          decision: "declined",
          ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        });
        const [row] = await tx
          .update(issueThreadInteractions)
          .set({
            status: "rejected",
            result,
            resolvedByUserId: actor.userId ?? null,
            resolvedByAgentId: null,
            resolvedAt,
            updatedAt: resolvedAt,
          })
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.status, "pending"),
          ))
          .returning();
        if (!row) throw interactionAlreadyResolvedError();
        await touchIssue(tx, issue.id, issue.companyId);
        return row;
      });
      const interaction = hydrateInteraction(updated) as RecommendRoutineTemplateInteraction;
      await emitInteractionResolvedTelemetry(db, interaction);
      return interaction;
    },

    /** Reopen a declined routine template offer back to pending for inline Undo. */
    undoDeclineRoutineTemplateOfferInteraction: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      actor: InteractionActor,
    ): Promise<RecommendRoutineTemplateInteraction> => {
      const updated = await db.transaction(async (tx) => {
        const [issueRow] = await tx
          .select({ status: issues.status })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
          .for("update");
        if (!issueRow) throw notFound("Issue not found");
        const [current] = await tx
          .select()
          .from(issueThreadInteractions)
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
          ))
          .for("update");
        if (!current || current.kind !== "recommend_routine_template") throw interactionNotFoundError();
        if (!isRoutineTemplateOfferOpenOnIssue(current, issueRow.status)) throw interactionIssueClosedError();
        assertInteractionResolutionAllowed(current, actor);
        if (current.status === "pending") return current;
        if (current.status !== "rejected") {
          throw conflict("Only a declined routine template offer can be reopened", {
            code: "interaction_cannot_undo_decline",
          });
        }

        const reopenedAt = now();
        const [row] = await tx
          .update(issueThreadInteractions)
          .set({
            status: "pending",
            result: null,
            resolvedByUserId: null,
            resolvedByAgentId: null,
            resolvedByRunId: null,
            resolvedAt: null,
            updatedAt: reopenedAt,
          })
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.status, "rejected"),
          ))
          .returning();
        if (!row) throw interactionAlreadyResolvedError();
        await touchIssue(tx, issue.id, issue.companyId);
        return row;
      });
      return hydrateInteraction(updated) as RecommendRoutineTemplateInteraction;
    },

    mergedPullRequestConfirmationPage,
    mergedPullRequestConfirmationCandidates,
    sweepMergedPullRequestConfirmations: async (
      mergedHints: Array<{
        companyId: string;
        owner: string;
        repo: string;
        number: number;
      }> = [],
      scope?: MergeConfirmationScope,
      signal?: AbortSignal,
      mutationOptions: InteractionResolutionMutationOptions = {},
    ) => {
      const scopes = scope ? [scope] : mergedHints.length
        ? [...new Set(mergedHints.map(hint => hint.companyId))].map(companyId => ({ companyId }))
        : [undefined];
      const candidates: Awaited<ReturnType<typeof mergedPullRequestConfirmationCandidates>> = [];
      for (const candidateScope of scopes) candidates.push(...await mergedPullRequestConfirmationCandidates(candidateScope));
      const eligible = mergedHints.length ? candidates.filter(candidate => mergedHints.some(hint =>
        hint.companyId === candidate.issue.companyId && candidate.references.some(reference =>
          hint.owner.toLowerCase() === reference.owner.toLowerCase() &&
          hint.repo.toLowerCase() === reference.repo.toLowerCase() && hint.number === reference.number),
      )) : candidates;
      if (eligible.length === 0) return { checked: 0, candidates: 0, accepted: 0, woken: 0 };

      const checkedAt = now().getTime();
      const cacheTtlMs = opts.pullRequestCacheTtlMs ?? 5 * 60 * 1000;
      for (const hint of mergedHints) {
        const key = `${hint.companyId}:${hint.owner.toLowerCase()}/${hint.repo.toLowerCase()}#${hint.number}`;
        setBoundedPullRequestCacheEntry(pullRequestStateCache, key, {
          state: "merged",
          checkedAt,
        });
      }
      const uniqueReferences = new Map<
        string,
        {
          key: string;
          companyId: string;
          reference: GitHubPullRequestReference;
        }
      >();
      for (const candidate of eligible) {
        for (const reference of candidate.references) {
          const key = `${candidate.issue.companyId}:${reference.owner.toLowerCase()}/${reference.repo.toLowerCase()}#${reference.number}`;
          const cached = pullRequestStateCache.get(key);
          if (cached && checkedAt - cached.checkedAt < cacheTtlMs) continue;
          uniqueReferences.set(key, {
            key,
            companyId: candidate.issue.companyId,
            reference,
          });
        }
      }

      const refreshedStates = await resolvePullRequestStates([
        ...uniqueReferences.values(),
      ], signal);
      if (scope && [...refreshedStates.values()].some(state => state === "unknown")) {
        throw new Error("Merge confirmation provider state is unavailable");
      }
      for (const [key, state] of refreshedStates) {
        setBoundedPullRequestCacheEntry(pullRequestStateCache, key, {
          state,
          checkedAt,
        });
      }

      let accepted = 0;
      let woken = 0;
      for (const candidate of eligible) {
        if (signal?.aborted) break;
        const allMerged = candidate.references.every((reference) => {
          const key = `${candidate.issue.companyId}:${reference.owner.toLowerCase()}/${reference.repo.toLowerCase()}#${reference.number}`;
          return pullRequestStateCache.get(key)?.state === "merged";
        });
        if (!allMerged) continue;

        let resolved: Awaited<ReturnType<typeof acceptRequestConfirmation>>;
        try {
          resolved = await acceptRequestConfirmation({
            issue: candidate.issue,
            current: candidate.interaction,
            signal,
            input: {},
            mutationOptions,
            actor: {
              systemId: "system:pr-merged",
              resolutionDetails: {
                source: "merged_pull_request_sweep",
                pullRequests: candidate.references.map(
                  (reference) =>
                    `${reference.owner}/${reference.repo}#${reference.number}`,
                ),
              },
            },
          });
        } catch (error) {
          if (
            error &&
            typeof error === "object" &&
            "status" in error &&
            error.status === 409
          )
            continue;
          throw error;
        }
        if (resolved.interaction.status !== "accepted") continue;
        accepted += 1;

        const wakeIssue = resolved.continuationIssue ?? await db.select({
          id: issues.id, assigneeAgentId: issues.assigneeAgentId, status: issues.status,
        }).from(issues).where(and(eq(issues.id, candidate.issue.id),
          eq(issues.companyId, candidate.issue.companyId), isNull(issues.hiddenAt))).then(rows => rows[0]);
        const shouldWake =
          resolved.interaction.continuationPolicy === "wake_assignee" ||
          resolved.interaction.continuationPolicy === "wake_assignee_on_accept";
        if (
          !opts.wakeup ||
          !wakeIssue ||
          !shouldWake ||
          !wakeIssue.assigneeAgentId ||
          isTerminalIssueStatus(wakeIssue.status)
        ) {
          continue;
        }
        const wake = async () => { await opts.wakeup!(wakeIssue.assigneeAgentId!, {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_commented",
          payload: {
            issueId: wakeIssue.id,
            interactionId: resolved.interaction.id,
            interactionKind: resolved.interaction.kind,
            interactionStatus: resolved.interaction.status,
            sourceCommentId: resolved.interaction.sourceCommentId ?? null,
            sourceRunId: resolved.interaction.sourceRunId ?? null,
            mutation: "interaction",
            resolutionSource: "merged_pull_request_sweep",
          },
          idempotencyKey: `interaction:${resolved.interaction.id}:accepted`,
          // A merged-PR confirmation may already be visible in an external
          // provider conversation. Keep its continuation causally isolated
          // from unrelated queued chat/internal work on the same task.
          allowRunCoalescing: false,
          requestedByActorType: "system",
          requestedByActorId: "system:pr-merged",
          contextSnapshot: {
            issueId: wakeIssue.id,
            taskId: wakeIssue.id,
            interactionId: resolved.interaction.id,
            interactionKind: resolved.interaction.kind,
            interactionStatus: resolved.interaction.status,
            wakeReason: "issue_commented",
            source: "merged_pull_request_sweep",
          },
        });
        };
        if (mutationOptions.deferConfirmationCommitEffects) mutationOptions.deferConfirmationCommitEffects(wake);
        else await wake();
        woken += 1;
      }

      return {
        checked: candidates.length,
        candidates: eligible.length,
        accepted,
        woken,
      };
    },
    listForIssue: async (
      issueId: string,
      known?: { status: string; companyId: string; executionWorkspaceId: string | null },
    ) => {
      const [rows, issue] = await Promise.all([
        db
          .select()
          .from(issueThreadInteractions)
          .where(known?.companyId
            ? and(eq(issueThreadInteractions.companyId, known.companyId), eq(issueThreadInteractions.issueId, issueId))
            : eq(issueThreadInteractions.issueId, issueId))
          .orderBy(
            asc(issueThreadInteractions.createdAt),
            asc(issueThreadInteractions.id),
          ),
        known ? { status: known.status, companyId: known.companyId, executionWorkspaceId: known.executionWorkspaceId } : db
          .select({
            status: issues.status,
            companyId: issues.companyId,
            executionWorkspaceId: issues.executionWorkspaceId,
          })
          .from(issues)
          .where(eq(issues.id, issueId))
          .then((issueRows) => issueRows[0]),
      ]);

      const interactions = rows
        .filter((row) => !isHeldRoutineSuggestion(row, issue?.status))
        .map((row) => hydrateInteractionForIssue(row, issue));
      return withAcceptanceReadiness(interactions, issue);
    },

    listForIssues: async (
      companyId: string,
      issuesList: ReadonlyArray<{ id: string; status: string; companyId: string; executionWorkspaceId: string | null }>,
    ) => {
      const issueById = new Map(issuesList.map((issue) => [issue.id, issue]));
      const uniqueIds = [...issueById.keys()];
      const byIssue = new Map<string, IssueThreadInteraction[]>(uniqueIds.map((id) => [id, []]));
      if (uniqueIds.length === 0) return byIssue;
      const rows = await db
        .select()
        .from(issueThreadInteractions)
        .where(and(
          eq(issueThreadInteractions.companyId, companyId),
          inArray(issueThreadInteractions.issueId, uniqueIds),
        ))
        .orderBy(
          asc(issueThreadInteractions.createdAt),
          asc(issueThreadInteractions.id),
        );
      const hydratedItems: IssueThreadInteraction[] = [];
      for (const row of rows) {
        const issue = issueById.get(row.issueId);
        if (isHeldRoutineSuggestion(row, issue?.status)) continue;
        hydratedItems.push(hydrateInteractionForIssue(row, issue));
      }
      const readyItems = await withAcceptanceReadiness(hydratedItems, issueById);
      for (const item of readyItems) {
        byIssue.get(item.issueId)?.push(item);
      }
      return byIssue;
    },

    getById: async (interactionId: string) => {
      const row = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interactionId))
        .then((rows) => rows[0] ?? null);

      return row ? (await withAcceptanceReadiness([hydrateInteraction(row)]))[0] : null;
    },

    listByIds: async (
      companyId: string,
      interactionIds: readonly string[],
      options?: {
        preloadedIssuesById?:
          | ReadonlyMap<string, { status: string; companyId: string; executionWorkspaceId: string | null }>
          | Promise<ReadonlyMap<string, { status: string; companyId: string; executionWorkspaceId: string | null }>>;
      },
    ) => {
      const uniqueIds = [...new Set(interactionIds.filter(Boolean))];
      if (uniqueIds.length === 0) return new Map<string, IssueThreadInteraction>();
      const rows = await db
        .select()
        .from(issueThreadInteractions)
        .where(and(
          eq(issueThreadInteractions.companyId, companyId),
          inUuidArray(issueThreadInteractions.id, uniqueIds),
        ));
      if (rows.length === 0) return new Map<string, IssueThreadInteraction>();
      const issueIds = [...new Set(rows.map((row) => row.issueId))];
      const preloaded = options?.preloadedIssuesById ? await options.preloadedIssuesById : null;
      const issueById = new Map<string, { id: string; status: string; companyId: string; executionWorkspaceId: string | null }>();
      if (preloaded) {
        for (const issueId of issueIds) {
          const hit = preloaded.get(issueId);
          if (hit && hit.companyId === companyId) {
            issueById.set(issueId, {
              id: issueId,
              status: hit.status,
              companyId: hit.companyId,
              executionWorkspaceId: hit.executionWorkspaceId,
            });
          }
        }
      }
      const missingIssueIds = issueIds.filter((id) => !issueById.has(id));
      if (missingIssueIds.length > 0) {
        const issueRows = await db
          .select({
            id: issues.id,
            status: issues.status,
            companyId: issues.companyId,
            executionWorkspaceId: issues.executionWorkspaceId,
          })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), inUuidArray(issues.id, missingIssueIds)));
        for (const row of issueRows) {
          issueById.set(row.id, row);
        }
      }
      const hydratedItems: IssueThreadInteraction[] = [];
      for (const row of rows) {
        const issue = issueById.get(row.issueId);
        if (isHeldRoutineSuggestion(row, issue?.status)) continue;
        try {
          hydratedItems.push(hydrateInteractionForIssue(row, issue));
        } catch (error) {
          if (!(error instanceof z.ZodError)) throw error;
          // Skip unparseable legacy rows rather than failing the whole batch;
          // callers fall back to per-issue reads when an inline interaction is absent.
        }
      }
      const readyItems = await withAcceptanceReadiness(hydratedItems, issueById);
      return new Map(readyItems.map((item) => [item.id, item]));
    },

    recordSecretProposalExecutionResult: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      proposalId: string,
      execution: { status: "executed" | "failed"; errorCode?: string | null },
    ) => {
      const updated = await db.transaction(async (tx) => {
        // Verdict and terminal-transition paths lock issue -> proposal ->
        // interaction. Take the same order before recording the receipt so a
        // concurrent rejection or issue close cannot deadlock here.
        const lockedIssue = await tx
          .select({ id: issues.id })
          .from(issues)
          .where(
            and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)),
          )
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (!lockedIssue) throw notFound("Issue not found");

        const proposal = await tx
          .select()
          .from(companySecretProposals)
          .where(
            and(
              eq(companySecretProposals.id, proposalId),
              eq(companySecretProposals.companyId, issue.companyId),
            ),
          )
          .for("update")
          .then((rows) => rows[0] ?? null);
        const current = await tx
          .select()
          .from(issueThreadInteractions)
          .where(eq(issueThreadInteractions.id, interactionId))
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (
          !current ||
          current.companyId !== issue.companyId ||
          current.issueId !== issue.id
        ) {
          throw notFound("Interaction not found");
        }
        if (
          !proposal ||
          proposal.interactionId !== interactionId ||
          current.status !== "accepted" ||
          linkedSecretProposalId(current) !== proposalId
        ) {
          throw conflict(
            "Secret proposal interaction is not awaiting an execution result",
          );
        }
        const now = new Date();
        const payload =
          current.payload &&
          typeof current.payload === "object" &&
          !Array.isArray(current.payload)
            ? (current.payload as unknown as Record<string, unknown>)
            : {};
        const secretProposalPayload =
          payload.secretProposal &&
          typeof payload.secretProposal === "object" &&
          !Array.isArray(payload.secretProposal)
            ? (payload.secretProposal as Record<string, unknown>)
            : {};
        const proposalAlreadyExecuted =
          proposal.status === "approved" &&
          (proposal.kind === "secret"
            ? Boolean(proposal.createdSecretId) &&
              (!proposal.selfEnvVarName ||
                proposal.appliedBindingConfigPath === `env.${proposal.selfEnvVarName}`)
            : proposal.appliedBindingConfigPath ===
              secretProposalPayload.configPath);
        const executionStatus = proposalAlreadyExecuted
          ? "executed"
          : execution.status;
        if (executionStatus === "failed" && proposal.status === "pending") {
          const resolutionReason = `Interaction acceptance failed: ${execution.errorCode ?? "secret_proposal_execution_failed"}`;
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.secretProposalExpiry, proposal.companyId);
          await tx
            .update(companySecretProposals)
            .set({
              status: "rejected",
              resolvedByUserId: current.resolvedByUserId ?? null,
              resolvedAt: now,
              resolutionReason,
              valueCiphertext: null,
              ciphertextScrubbedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(companySecretProposals.id, proposal.id),
                eq(companySecretProposals.status, "pending"),
              ),
            );
          await logActivity(tx as unknown as Db, {
            companyId: issue.companyId,
            actorType: current.resolvedByUserId ? "user" : "system",
            actorId: current.resolvedByUserId ?? "system",
            action: "secret.proposal.rejected",
            entityType: "company_secret_proposal",
            entityId: proposal.id,
            agentId: proposal.proposedByAgentId,
            runId: proposal.originRunId,
            details: {
              ciphertextScrubbed: true,
              issueId: proposal.originIssueId,
              interactionId: current.id,
              reason: resolutionReason,
              executionFailed: true,
            },
          });
          await cascadeRejectDependentProposals(
            tx as unknown as Db,
            proposal,
            "rejected",
            {
              actorType: current.resolvedByUserId ? "user" : "system",
              actorId: current.resolvedByUserId ?? "system",
              resolvedByUserId: current.resolvedByUserId ?? null,
              now,
            },
          );
        }
        const result =
          current.result &&
          typeof current.result === "object" &&
          !Array.isArray(current.result)
            ? (current.result as unknown as Record<string, unknown>)
            : {};
        const [row] = await tx
          .update(issueThreadInteractions)
          .set({
            result: {
              ...result,
              version: 1,
              outcome: "accepted",
              secretProposal: {
                version: 1,
                status: executionStatus,
                errorCode:
                  executionStatus === "failed"
                    ? (execution.errorCode ?? null)
                    : null,
                updatedAt: now.toISOString(),
              },
            },
            updatedAt: now,
          })
          .where(eq(issueThreadInteractions.id, current.id))
          .returning();
        await touchIssue(tx, issue.id, issue.companyId);
        return row;
      });
      return hydrateInteraction(updated);
    },

    cancelPendingForDeletedAddressee: async (
      companyId: string,
      addresseeAgentId: string,
    ) => {
      const rows = await db
        .select()
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, companyId),
            eq(issueThreadInteractions.addresseeAgentId, addresseeAgentId),
            eq(issueThreadInteractions.status, "pending"),
          ),
        );
      if (rows.length === 0) return [];

      const now = new Date();
      const cancelled: IssueThreadInteraction[] = [];
      for (const row of rows) {
        const updated = await db.transaction(async (tx) => {
          await notifyChatConfirmationResolution(tx, row);
          if (["ask_user_questions", "request_confirmation"].includes(row.kind)) await notifyChatRunMilestones(tx, row);
          else await notifyIssueReviewState(tx, row);
          if (row.kind === "request_confirmation") await notifyToolProjectionForInteractions(tx, row.companyId, [row.id]);
          const [resolved] = await tx
            .update(issueThreadInteractions)
            .set({
              status: "cancelled",
              result: buildAdministrativeOutcomeResult(
                row,
                "addressee_deleted",
                "Cancelled because the addressed agent was deleted",
              ),
              resolvedByAgentId: null,
              resolvedByRunId: null,
              resolvedByUserId: null,
              resolvedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(issueThreadInteractions.id, row.id),
                eq(issueThreadInteractions.status, "pending"),
              ),
            )
            .returning();
          if (!resolved) return null;
          const cancelledInteraction = hydrateInteraction(resolved);
          await enqueueTerminalIssueInteractionChatPublications(
            tx as unknown as Db,
            cancelledInteraction,
          );
          return cancelledInteraction;
        });
        if (updated) cancelled.push(updated);
      }

      for (const [issueId, companyId] of new Map(cancelled.map(interaction => [interaction.issueId, interaction.companyId]))) {
        await touchIssue(db, issueId, companyId);
      }
      await emitResolvedInteractionsTelemetry(db, cancelled);
      return cancelled;
    },

    sweepSupersededPendingRequestConfirmations: async () => {
      const rows = await db
        .select()
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.kind, "request_confirmation"),
            eq(issueThreadInteractions.status, "pending"),
            isNotNull(issueThreadInteractions.createdByAgentId),
          ),
        )
        .orderBy(
          asc(issueThreadInteractions.companyId),
          asc(issueThreadInteractions.issueId),
          asc(issueThreadInteractions.kind),
          asc(issueThreadInteractions.createdByAgentId),
          desc(issueThreadInteractions.createdAt),
          desc(issueThreadInteractions.id),
        );

      const newestByGroup = new Map<string, IssueThreadInteractionRow>();
      const supersededRows: Array<{
        row: IssueThreadInteractionRow;
        replacementInteractionId: string;
      }> = [];
      for (const row of rows) {
        if (!row.createdByAgentId || isNativeCompletionReview(row)) continue;
        const groupKey = `${row.companyId}:${row.issueId}:${row.kind}:${row.createdByAgentId}`;
        const newest = newestByGroup.get(groupKey);
        if (!newest) {
          newestByGroup.set(groupKey, row);
          continue;
        }
        supersededRows.push({ row, replacementInteractionId: newest.id });
      }

      if (supersededRows.length === 0) return { expired: 0 };

      const now = new Date();
      const expired: IssueThreadInteraction[] = [];
      for (const { row, replacementInteractionId } of supersededRows) {
        const updated = await db.transaction(async (tx) => {
          await notifyChatConfirmationResolution(tx, row);
          if (["ask_user_questions", "request_confirmation"].includes(row.kind)) await notifyChatRunMilestones(tx, row);
          else await notifyIssueReviewState(tx, row);
          if (row.kind === "request_confirmation") await notifyToolProjectionForInteractions(tx, row.companyId, [row.id]);
          const [updatedRow] = await tx
            .update(issueThreadInteractions)
            .set({
              status: "expired",
              result: buildSupersededByNewerRequestResult(
                replacementInteractionId,
              ),
              resolvedByAgentId: null,
              resolvedByUserId: null,
              resolvedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(issueThreadInteractions.id, row.id),
                eq(issueThreadInteractions.status, "pending"),
              ),
            )
            .returning();
          if (!updatedRow) return null;
          await resolveLinkedToolActionRequests(tx, updatedRow, {
            status: "expired",
            fromStatuses: ["pending", "approved"],
            actor: {},
            now,
          });
          await enqueueTerminalIssueInteractionChatPublications(
            tx as unknown as Db,
            hydrateInteraction(updatedRow),
          );
          return updatedRow;
        });
        if (!updated) continue;
        expired.push(hydrateInteraction(updated));
      }

      if (expired.length > 0) {
        for (const [issueId, companyId] of new Map(expired.map(interaction => [interaction.issueId, interaction.companyId]))) {
          await touchIssue(db, issueId, companyId);
        }
        await emitResolvedInteractionsTelemetry(db, expired);
      }
      return { expired: expired.length };
    },

    create: async (
      issue: { id: string; companyId: string },
      input: CreateIssueThreadInteractionInput,
      actor: InteractionActor,
      options: CreateInteractionOptions = {},
    ) => {
      const data = normalizeCreateInteractionInput(
        createIssueThreadInteractionSchema.parse(input),
      );
      if (data.kind === "request_confirmation" && data.payload.projectGitAuthorization) {
        if (data.payload.toolAction || data.payload.secretProposal || data.payload.qualityReview || data.payload.target || data.addresseeAgentId)
          throw unprocessable("Project GitHub authorization requires its own human consent card");
        await projectGitAuthorizationService(db).assertRequestAllowed(issue.companyId, issue.id,
          data.payload.projectGitAuthorization.projectId, actor);
        data.resolverPolicy = "human_only";
        data.continuationPolicy = "wake_assignee_on_accept";
        data.payload.supersedeOnUserComment = false;
      }
      const qualityItems = data.kind === "request_confirmation" && data.payload.qualityReview
        ? [data.payload] : data.kind === "request_item_verdicts"
          ? data.payload.items.filter(item => item.qualityReview) : [];
      if (qualityItems.length) {
        if (data.addresseeAgentId) throw unprocessable("Required quality review must be addressed to a human");
        const [owner] = await db.select({ executionPolicy: issues.executionPolicy }).from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)));
        for (const item of qualityItems) item.qualityReview = bindQualityReview(requiredQualityReview(owner?.executionPolicy), item.qualityReview!, item.target, issue.id);
        data.resolverPolicy = "human_only";
        data.continuationPolicy = "wake_assignee";
        if (data.kind === "request_confirmation" || data.kind === "request_item_verdicts") data.payload.supersedeOnUserComment = false;
      }
      // Chat ownership is server-owned and immutable. Ordinary human questions
      // must not depend on a model copying an opaque user identity correctly.
      let defaultAddresseeUserId: string | null = null;
      if (data.kind === "ask_user_questions" && !data.addresseeAgentId) {
        const [conversation] = await db
          .select({ agentId: issues.conversationAgentId, userId: issues.conversationUserId })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)));
        if (conversation?.agentId && conversation.userId) {
          defaultAddresseeUserId = conversation.userId;
          if (data.addresseeUserId && data.addresseeUserId !== defaultAddresseeUserId) {
            throw unprocessable("Chat questions must address the conversation owner; omit addresseeUserId", {
              code: "interaction_chat_addressee_mismatch",
            });
          }
          data.addresseeUserId = defaultAddresseeUserId;
        }
      }
      const usedDeprecatedResolverPolicyAlias =
        data.resolverPolicy === "board_or_agents" ||
        data.resolverPolicy === "board_only";
      const governance = await db
        .select({
          interactionResolverGovernance:
            companies.interactionResolverGovernance,
        })
        .from(companies)
        .where(eq(companies.id, issue.companyId))
        .then((rows) => rows[0]?.interactionResolverGovernance ?? {});
      const policy = resolveInteractionPolicy({
        kind: data.kind,
        requested: data.resolverPolicy,
        governance,
        hasToolAction:
          data.kind === "request_confirmation" &&
          data.payload.toolAction !== undefined,
        hasSecretProposal:
          data.kind === "request_confirmation" &&
          data.payload.secretProposal !== undefined,
      });
      const normalizedData = {
        ...data,
        resolverPolicy: policy.requestedResolverPolicy,
      };

      if (normalizedData.addresseeAgentId && normalizedData.addresseeUserId) {
        throw unprocessable(
          "An issue-thread interaction cannot address both an agent and a user",
        );
      }

      if (normalizedData.addresseeAgentId) {
        if (normalizedData.addresseeAgentId === actor.agentId) {
          throw unprocessable(
            "Agents cannot address issue-thread interactions to themselves",
          );
        }
        if (
          normalizedData.kind === "request_confirmation" &&
          normalizedData.payload.toolAction !== undefined
        ) {
          throw unprocessable(
            "Tool-action confirmations cannot be addressed to agents",
          );
        }
        if (
          normalizedData.kind === "request_confirmation" &&
          normalizedData.payload.secretProposal !== undefined
        ) {
          throw unprocessable(
            "Secret-proposal confirmations cannot be addressed to agents",
          );
        }
        const addressee = await db
          .select({
            id: agents.id,
            companyId: agents.companyId,
            name: agents.name,
            reportsTo: agents.reportsTo,
            status: agents.status,
          })
          .from(agents)
          .where(eq(agents.id, normalizedData.addresseeAgentId))
          .then((rows) => rows[0] ?? null);
        if (!addressee || addressee.companyId !== issue.companyId) {
          throw unprocessable(
            "addresseeAgentId must belong to the same company",
          );
        }
        const invokability = await evaluateAgentInvokabilityFromDb(
          db,
          addressee,
        );
        if (!invokability.invokable) {
          throw unprocessable(
            "addresseeAgentId must reference an invokable agent",
            {
              reason: invokability.reason,
              ...invokability.details,
            },
          );
        }
      }

      if (normalizedData.idempotencyKey) {
        const existing = await getIdempotentInteraction({
          issueId: issue.id,
          companyId: issue.companyId,
          idempotencyKey: normalizedData.idempotencyKey,
        });
        if (existing) {
          if (!isEquivalentCreateRequest(existing, normalizedData, actor, defaultAddresseeUserId)) {
            if (!options.replayAcceptedInteractionIds?.includes(existing.id)) {
              throw conflict(
                "Interaction idempotency key already exists for a different request",
                { idempotencyKey: normalizedData.idempotencyKey },
              );
            }
          } else if (!options.requireAcceptedReplay) {
            const interaction = hydrateInteraction(existing);
            await enqueueIssueInteractionChatPublications(db, interaction);
            return interaction;
          }
        }
      }

      if (
        data.kind === "ask_user_questions" &&
        actor.agentId &&
        !options.allowAgentHumanOnlyQuestion &&
        (data.resolverPolicy === "human_only" || data.resolverPolicy === "board_only")
      ) {
        throw unprocessable(
          'Agents cannot set resolverPolicy to "human_only" on ask_user_questions; omit resolverPolicy.',
          { code: "interaction_agent_human_only_disallowed" },
        );
      }

      if (data.sourceCommentId) {
        const sourceComment = await db
          .select({
            companyId: issueComments.companyId,
            issueId: issueComments.issueId,
          })
          .from(issueComments)
          .where(eq(issueComments.id, data.sourceCommentId))
          .then((rows) => rows[0] ?? null);
        if (
          !sourceComment ||
          sourceComment.companyId !== issue.companyId ||
          sourceComment.issueId !== issue.id
        ) {
          throw unprocessable(
            "sourceCommentId must belong to the same issue and company",
          );
        }
      }

      let originCommentIds: string[] = data.sourceCommentId ? [data.sourceCommentId] : [];
      let sourceIdentityContextId: string | null = null;
      let sourceRunContext: Record<string, unknown> | null = null;
      let sourceRunCreatedAt: Date | null = null;
      // Evidence that the creating agent is actually working this issue; gates
      // auto-adoption of an ownerless issue below.
      let sourceRunBoundToIssue = false;
      if (data.sourceRunId) {
        const sourceRun = await db
          .select({
            contextSnapshot: heartbeatRuns.contextSnapshot,
            companyId: heartbeatRuns.companyId,
            agentId: heartbeatRuns.agentId,
            nativeIssueId: heartbeatRuns.nativeIssueId,
            createdAt: heartbeatRuns.createdAt,
            activeIdentityContextId: heartbeatRuns.activeIdentityContextId,
          })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, data.sourceRunId))
          .then((rows) => rows[0] ?? null);
        if (!sourceRun || sourceRun.companyId !== issue.companyId) {
          throw unprocessable("sourceRunId must belong to the same company");
        }
        const boundIssueIds = runBoundIssueIds(sourceRun);
        sourceRunBoundToIssue = isRunBoundToIssue(sourceRun, issue.id, actor.agentId);
        if (data.kind === "ask_user_questions") {
          if (actor.agentId && sourceRun.agentId !== actor.agentId) {
            throw unprocessable("sourceRunId must belong to the creating agent");
          }
          if (boundIssueIds.some((boundIssueId) => boundIssueId !== issue.id)) {
            throw unprocessable("sourceRunId must belong to the same issue");
          }
        }
        sourceRunContext = sourceRun.contextSnapshot;
        sourceRunCreatedAt = sourceRun.createdAt;
        originCommentIds = [...new Set([...originCommentIds, ...await currentContinuationOrigins(db, issue.companyId, issue.id, sourceRun.contextSnapshot)])];
        sourceIdentityContextId = actor.identityContextId ?? sourceRun.activeIdentityContextId;
        if (sourceIdentityContextId) {
          const [origin] = await db.select({id: runIdentityContexts.id}).from(runIdentityContexts).where(and(
            eq(runIdentityContexts.id, sourceIdentityContextId), eq(runIdentityContexts.companyId, issue.companyId),
            eq(runIdentityContexts.runId, data.sourceRunId), eq(runIdentityContexts.status, "accepted"),
          ));
          if (!origin) throw unprocessable("Interaction execution identity is unavailable");
        }
      }

      if (!data.sourceRunId && options.wakeTargetRunId) {
        const evidenceRun = await db
          .select({
            contextSnapshot: heartbeatRuns.contextSnapshot,
            companyId: heartbeatRuns.companyId,
            agentId: heartbeatRuns.agentId,
            nativeIssueId: heartbeatRuns.nativeIssueId,
          })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, options.wakeTargetRunId))
          .then((rows) => rows[0] ?? null);
        sourceRunBoundToIssue =
          !!evidenceRun && evidenceRun.companyId === issue.companyId &&
          isRunBoundToIssue(evidenceRun, issue.id, actor.agentId);
      }

      const requiresCurrentTarget =
        data.kind === "request_confirmation" ||
        data.kind === "request_checkbox_confirmation" ||
        data.kind === "request_item_verdicts" ||
        data.kind === "request_decision_view";

      let created: IssueThreadInteractionRow;
      let superseded: IssueThreadInteractionRow[] = [];
      const postCommitActivityPublications: ActivityPublication[] = [];
      const postCommitIssueActions: IssuePostCommitAction[] = [];
      try {
        // A terminal issue must not regain pending actionable cards. FOR UPDATE
        // on the issue row serializes this insert both against terminal status
        // transitions and against concurrent confirmations on the same issue.
        // Idempotent reuse above stays allowed so retries of a pre-close
        // create keep returning the (by now expired) original.
        const result = await db.transaction(async (tx) => {
          await assertInteractionRunWriteAllowed(tx as unknown as Db, issue, actor, [JSON.stringify(input)]);
          await assertAgentInteraction(tx, { companyId: issue.companyId, actorAgentId: actor.agentId,
            operation: "mention", issueId: issue.id, texts: [JSON.stringify(normalizedData)], lock: true });
          const configurationTarget = normalizedData.kind === "request_confirmation" || normalizedData.kind === "request_checkbox_confirmation"
            ? normalizedData.payload.target : null;
          const configurationAgentId = configurationTarget?.type === "custom"
            ? agentConfigurationChangeTargetId(configurationTarget.key) : null;
          if (configurationAgentId) await assertAgentInteraction(tx, {
            companyId: issue.companyId, actorAgentId: actor.agentId, operation: "configure",
            targetAgentId: configurationAgentId, lock: true,
          });
          if (normalizedData.addresseeAgentId || normalizedData.addresseeUserId) {
            await assertAgentInteraction(tx, { companyId: issue.companyId, actorAgentId: actor.agentId,
              operation: "assign", targetAgentId: normalizedData.addresseeAgentId,
              assigneeUserId: normalizedData.addresseeUserId, lock: true });
          }
          const [issueRow] = await tx
            .select({
              executionPolicy: issues.executionPolicy,
              projectId: issues.projectId,
              parentId: issues.parentId,
              status: issues.status,
              assigneeAgentId: issues.assigneeAgentId,
              assigneeUserId: issues.assigneeUserId,
              conversationAgentId: issues.conversationAgentId,
              conversationUserId: issues.conversationUserId,
              identifier: issues.identifier,
              reviewPolicy: issues.reviewPolicy,
            })
            .from(issues)
            .where(
              and(
                eq(issues.id, issue.id),
                eq(issues.companyId, issue.companyId),
              ),
            )
            .for("update");
          // Recheck after taking the shared issue lock: a concurrent request
          // may have registered this retry key while we waited. Key identity is
          // proven by this lookup; request equivalence also checks actor/payload.
          if (normalizedData.idempotencyKey) {
            const existing = await getIdempotentInteraction({ ...issue, issueId: issue.id, idempotencyKey: normalizedData.idempotencyKey }, tx as unknown as Db);
            if (existing) {
              const acceptedReplay = await isEquivalentAcceptedReplay(tx as unknown as Db, existing, normalizedData, actor,
                options.replayAcceptedInteractionIds, defaultAddresseeUserId);
              if ((options.requireAcceptedReplay || !isEquivalentCreateRequest(existing, normalizedData, actor, defaultAddresseeUserId)) && !acceptedReplay) {
                throw conflict("Interaction idempotency key already exists for a different request", { idempotencyKey: normalizedData.idempotencyKey });
              }
              if (acceptedReplay) return { row: existing, supersededRows: [], reused: true };
              await enqueueIssueInteractionChatPublications(tx as unknown as Db, hydrateInteraction(existing));
              return { row: existing, supersededRows: [], reused: true };
            }
          }
          if (options.requireAcceptedReplay) {
            throw conflict("Interaction idempotency key already exists for a different request", { idempotencyKey: normalizedData.idempotencyKey });
          }
          if (!issueRow || isTerminalIssueStatus(issueRow.status)) {
            throw conflict("Cannot create an interaction on a closed issue");
          }
          // A waking interaction on an ownerless issue would never get its
          // continuation wakeup (every wake site needs assigneeAgentId). Adopt
          // the creating agent as assignee under the issue row lock taken
          // above, so concurrent creators serialize. Only an agent whose own
          // run is bound to this issue qualifies: generic write access to a
          // visible ownerless issue must not let an agent claim it. Without
          // that evidence, reject rather than insert a pending card nobody
          // can ever wake.
          if (
            (data.continuationPolicy === "wake_assignee" || data.continuationPolicy === "wake_assignee_on_accept") &&
            actor.agentId &&
            !issueRow.assigneeAgentId &&
            !issueRow.assigneeUserId
          ) {
            if (!sourceRunBoundToIssue) {
              throw unprocessable(
                "A wake_assignee interaction on an ownerless issue requires sourceRunId bound to this issue, so the continuation wakeup has a live target",
                { code: "interaction_wake_target_unbound", issueId: issue.id },
              );
            }
            // Scope comes from the row locked above, never from a caller's earlier read:
            // a concurrent move to another project or parent must be what is authorized.
            const scope = {
              issueId: issue.id,
              projectId: issueRow.projectId ?? null,
              parentIssueId: issueRow.parentId ?? null,
              assigneeAgentId: actor.agentId,
              assigneeUserId: null,
            };
            if (options.authorizeWakeTargetAdoption) {
              await options.authorizeWakeTargetAdoption(scope);
            } else {
              // No caller-supplied decision: decide here, so no create() caller
              // can adopt an issue without the tasks:assign check.
              const decision = await authorizationService(tx).decide({
                actor: { type: "agent", agentId: actor.agentId, companyId: issue.companyId, runId: data.sourceRunId ?? options.wakeTargetRunId ?? null },
                action: "tasks:assign",
                resource: { type: "issue", companyId: issue.companyId, ...scope },
                scope,
              });
              if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
            }
            await tx.update(issues)
              .set({ assigneeAgentId: actor.agentId, updatedAt: new Date() })
              .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)));
            issueRow.assigneeAgentId = actor.agentId;
            await logActivity(tx as unknown as Db, {
              companyId: issue.companyId,
              actorType: "agent",
              actorId: actor.agentId,
              agentId: actor.agentId,
              runId: data.sourceRunId ?? options.wakeTargetRunId ?? null,
              action: "issue.updated",
              entityType: "issue",
              entityId: issue.id,
              details: {
                identifier: issueRow.identifier,
                assigneeAgentId: actor.agentId,
                source: "wake_assignee_interaction_adoption",
                _previous: { assigneeAgentId: null, assigneeUserId: null },
              },
            }, postCommitActivityPublications);
          }
          if (data.addresseeUserId) {
            await assertInteractionAddresseeUserAvailable(tx as unknown as Db, issue, issueRow, data.addresseeUserId);
          }
          if (
            data.kind === "ask_user_questions" &&
            sourceRunContext &&
            sourceRunCreatedAt
          ) {
            const delivered = deliveredContinuationCommentIds(sourceRunContext);
            if (delivered.known) {
              const newerHumanComments = await tx
                .select({ id: issueComments.id })
                .from(issueComments)
                .where(
                  and(
                    eq(issueComments.companyId, issue.companyId),
                    eq(issueComments.issueId, issue.id),
                    eq(issueComments.authorType, "user"),
                    isNotNull(issueComments.authorUserId),
                    ne(issueComments.authorUserId, "board-concierge"),
                    isNull(issueComments.createdByRunId),
              eq(issueComments.origin, "comment"),
                    isNull(issueComments.deletedAt),
                    gte(issueComments.createdAt, sourceRunCreatedAt),
                  ),
                );
              const undelivered = newerHumanComments.filter(
                (comment) => !delivered.ids.has(comment.id),
              );
              if (undelivered.length > 0) {
                throw conflict(
                  "New user comments arrived after this run's context; continue after queued comments are delivered",
                  {
                    reason: "newer_comment_not_delivered",
                    commentIds: undelivered.map((comment) => comment.id),
                  },
                );
              }
            }
          }
          // Validate the plan/document confirmation target inside the same
          // transaction (locking the document row) so the latest-revision check
          // is atomic with the insert below. A concurrent revision publish can no
          // longer slip between the check and the insert to leave a confirmation
          // pointing at a stale revision.
          if (requiresCurrentTarget) {
            await assertRequestConfirmationTargetIsCurrent(tx, {
              companyId: issue.companyId,
              issueId: issue.id,
              target: data.payload.target ?? null,
              lockForUpdate: true,
            });
          }
          for (const item of qualityItems) {
            const binding = bindQualityReview(requiredQualityReview(issueRow.executionPolicy), item.qualityReview!, item.target, issue.id);
            if (binding.requirementHash !== item.qualityReview!.requirementHash) throw conflict("Quality review requirements changed; read the task again");
            await assertRequestConfirmationTargetIsCurrent(tx, { companyId: issue.companyId, issueId: issue.id, target: item.target, lockForUpdate: true });
          }
          if (qualityItems.length) {
            const keys = qualityItems.map(item => item.qualityReview!.key);
            // The issue lock serializes creates across agents and reviewers.
            // Ten is also the schema limit on required deliverables: bounding
            // task-wide cards bounds every reviewer's queue, even after a human
            // changes the requirement while older cards are still pending.
            const pendingQuality = await tx.select().from(issueThreadInteractions).where(and(
              eq(issueThreadInteractions.companyId, issue.companyId),
              eq(issueThreadInteractions.issueId, issue.id),
              eq(issueThreadInteractions.status, "pending"),
              inArray(issueThreadInteractions.kind, ["request_confirmation", "request_item_verdicts"]),
              sql`(jsonb_path_exists(${issueThreadInteractions.payload}, '$.qualityReview ? (@ != null)') OR
                jsonb_path_exists(${issueThreadInteractions.payload}, '$.items[*].qualityReview ? (@ != null)'))`,
            )).limit(11);
            for (const pending of pendingQuality) {
              const interaction = hydrateInteraction(pending);
              const existingKeys = interaction.kind === "request_confirmation" ? [interaction.payload.qualityReview?.key]
                : interaction.kind === "request_item_verdicts" ? interaction.payload.items.filter(item => !interaction.result?.items.some(result => result.id === item.id)).map(item => item.qualityReview?.key) : [];
              if (!existingKeys.some(key => key && keys.includes(key))) continue;
              if (isEquivalentCreateRequest(pending, { ...normalizedData, idempotencyKey: pending.idempotencyKey ?? undefined }, actor, defaultAddresseeUserId)) {
                if (normalizedData.idempotencyKey) {
                  const aliases = await tx.select({ id: issueThreadInteractionIdempotencyKeys.id }).from(issueThreadInteractionIdempotencyKeys)
                    .where(eq(issueThreadInteractionIdempotencyKeys.interactionId, pending.id)).limit(100);
                  if (aliases.length >= 100) throw conflict("This review has reached its retry-key limit; use its existing idempotency key", { code: "quality_review_retry_key_limit", interactionId: pending.id });
                  await tx.insert(issueThreadInteractionIdempotencyKeys).values({ companyId: issue.companyId, issueId: issue.id,
                    interactionId: pending.id, idempotencyKey: normalizedData.idempotencyKey });
                }
                await enqueueIssueInteractionChatPublications(tx as unknown as Db, interaction);
                return { row: pending, supersededRows: [], reused: true };
              }
              throw conflict("A quality review for this output is already pending; resolve or cancel it before requesting another", {
                code: "quality_review_already_pending", interactionId: pending.id,
              });
            }
            if (pendingQuality.length >= 10) throw conflict("This task already has ten pending quality reviews; resolve or cancel an existing review first", {
              code: "quality_review_pending_limit",
            });
          }
          // An unverified phone caller has no authenticated human identity.
          // Their clarifications use the ordinary task-comment/follow-up queue;
          // a protected native question would otherwise wait indefinitely.
          if (data.kind === "ask_user_questions" && !actor.userId) {
            const [guest] = await tx.select({id: chatVoiceSessions.id}).from(chatVoiceSessions)
              .where(and(eq(chatVoiceSessions.companyId, issue.companyId), eq(chatVoiceSessions.issueId, issue.id),
                eq(chatVoiceSessions.callerAuthority, "guest_intake"))).limit(1);
            if (guest) throw unprocessable("Ask this unverified caller a clarification in a task comment; submit_request will deliver their spoken follow-up. Protected human-input questions require authenticated access.", {code: "voice_guest_use_task_comment"});
          }
          if (data.kind === "ask_user_questions" || data.kind === "request_confirmation") {
            await notifyChatRunMilestones(tx, { companyId: issue.companyId, issueId: issue.id });
          } else {
            await notifyNativeStatusReassessment(tx, { companyId: issue.companyId, issueId: issue.id });
          }
          if (data.kind === "request_confirmation") await notifyMergeConfirmationWork(tx, { companyId: issue.companyId, issueId: issue.id });
          const [row] = await tx
            .insert(issueThreadInteractions)
            .values({
              companyId: issue.companyId,
              issueId: issue.id,
              kind: data.kind,
              status: "pending",
              continuationPolicy: data.continuationPolicy,
              requestedResolverPolicy: policy.requestedResolverPolicy,
              effectiveResolverPolicy: policy.effectiveResolverPolicy,
              resolverPolicyProvenance: policy.resolverPolicyProvenance,
              effectiveResolverPolicySource:
                policy.effectiveResolverPolicySource,
              idempotencyKey: data.idempotencyKey ?? null,
              originCommentIds,
              sourceCommentId: data.sourceCommentId ?? null,
              sourceRunId: data.sourceRunId ?? null,
              sourceIdentityContextId,
              title: data.title ?? null,
              summary: data.summary ?? null,
              createdByAgentId: actor.agentId ?? null,
              addresseeAgentId: data.addresseeAgentId ?? null,
              addresseeUserId: data.addresseeUserId ?? null,
              createdByUserId: actor.userId ?? null,
              payload: data.payload,
            })
            .returning();

          await options.afterInsertInTransaction?.(tx as unknown as Db, row);
          if (row.addresseeAgentId || row.addresseeUserId) {
            const [privacyIssue] = await tx.select().from(issues).where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)));
            await ensureAssignmentIssueAccessGrant(tx, { ...privacyIssue!,
              assigneeAgentId: row.addresseeAgentId, assigneeUserId: row.addresseeUserId,
            }, null, { agentId: actor.agentId, userId: actor.userId });
          }

          // An agent replacing its own still-pending card supersedes the older
          // one so the thread never accumulates stale sibling cards. This covers
          // request_confirmation drafts and ordinary task questions. Agent Chat
          // questions remain answerable in history even when another is asked.
          // Scoped to the same agent + issue + kind; other actors are untouched.
          const canSupersedeSiblingCards =
            options.supersedePendingSiblingInteractions !== false &&
            ((data.kind === "request_confirmation" &&
              data.payload.toolAction === undefined &&
              data.payload.secretProposal === undefined &&
              data.payload.projectGitAuthorization === undefined &&
              data.payload.qualityReview === undefined) ||
              (data.kind === "ask_user_questions" && (!issueRow.conversationAgentId || !issueRow.conversationUserId)));
          if (!actor.agentId || !canSupersedeSiblingCards) {
            // The user's chat with this agent already mirrors the agent's
            // pending onboarding-task questions. A question the agent asks in
            // that chat means onboarding moved there, so the onboarding task's
            // pending questions are replaced instead of showing two answerable
            // interview cards. Other direct-task questions are untouched.
            // Not gated on supersedePendingSiblingInteractions: that flag keeps
            // same-issue provider requests side by side, while this is a
            // cross-issue move that native provider questions must also make.
            const movedOnboardingRows =
              data.kind === "ask_user_questions" &&
              actor.agentId &&
              issueRow.conversationAgentId === actor.agentId &&
              issueRow.conversationUserId
                ? await supersedeOnboardingTaskQuestionsMovedToChat(tx as unknown as Db, {
                    companyId: issue.companyId,
                    agentId: actor.agentId,
                    conversationUserId: issueRow.conversationUserId,
                    replacementInteractionId: row.id,
                    actor,
                    conversationIssue: { id: issue.id, identifier: issueRow.identifier },
                    postCommitActivityPublications,
                    postCommitIssueActions,
                  })
                : [];
            await enqueueIssueInteractionChatPublications(
              tx as unknown as Db,
              hydrateInteraction(row),
            );
            return { row, supersededRows: movedOnboardingRows };
          }

          const now = new Date();
          const supersededResult =
            data.kind === "ask_user_questions"
              ? buildSupersededByNewerInteractionResult(row.id)
              : buildSupersededByNewerRequestResult(row.id);
          const canCrossAgentSupersede =
            Boolean(actor.agentId) &&
            issueRow.assigneeAgentId === actor.agentId &&
            issueRow.reviewPolicy !== "not_creator" &&
            issueRow.reviewPolicy !== "human_only" &&
            data.addresseeAgentId == null &&
            !(data.kind === "request_confirmation" && data.payload.target?.type === "issue_document");
          const siblingCondition = and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.kind, data.kind),
            canCrossAgentSupersede
              ? or(
                  eq(issueThreadInteractions.createdByAgentId, actor.agentId),
                  and(
                    isNotNull(issueThreadInteractions.createdByAgentId),
                    eq(issueThreadInteractions.effectiveResolverPolicySource, "requested"),
                    isNull(issueThreadInteractions.addresseeAgentId),
                    sql`not (coalesce(${issueThreadInteractions.payload}, '{}'::jsonb) ?| array['toolAction', 'secretProposal', 'connectionAuthorization', 'qualityReview', 'projectGitAuthorization'])`,
                    sql`coalesce(${issueThreadInteractions.payload}->'target'->>'type', '') <> 'issue_document'`,
                  ),
                )
              : eq(issueThreadInteractions.createdByAgentId, actor.agentId),
            eq(issueThreadInteractions.status, "pending"),
            ne(issueThreadInteractions.id, row.id),
            sql`${issueThreadInteractions.payload}->'qualityReview' IS NULL`,
            sql`not coalesce(${issueThreadInteractions.payload}->'target'->>'type' = 'custom'
              and (${issueThreadInteractions.payload}->'target'->>'key' = 'native_completion_review'
                or ${issueThreadInteractions.payload}->'target'->>'key' like 'permanent-delete:%'), false)`,
          );
          if (data.kind === "request_confirmation") {
            // The issue lock above excludes concurrent interaction creation.
            const siblings = await tx.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(siblingCondition);
            await notifyToolProjectionForInteractions(tx, issue.companyId, siblings.map(sibling => sibling.id));
          }
          const supersededRows = await tx
            .update(issueThreadInteractions)
            .set({
              status: "expired",
              result: supersededResult,
              resolvedByAgentId: actor.agentId,
              resolvedByUserId: actor.userId ?? null,
              resolvedAt: now,
              updatedAt: now,
            })
            .where(siblingCondition)
            .returning();
          for (const supersededRow of supersededRows) {
            await resolveLinkedToolActionRequests(tx, supersededRow, {
              status: "expired",
              fromStatuses: ["pending", "approved"],
              actor,
              now,
            });
          }
          await cancelPendingIssueInteractionChatPublications(
            tx as unknown as Db,
            {
              companyId: issue.companyId,
              issueId: issue.id,
              interactionIds: supersededRows.map((candidate) => candidate.id),
            },
          );
          for (const supersededRow of supersededRows) {
            await enqueueTerminalIssueInteractionChatPublications(
              tx as unknown as Db,
              hydrateInteraction(supersededRow),
            );
          }
          await enqueueIssueInteractionChatPublications(
            tx as unknown as Db,
            hydrateInteraction(row),
          );
          return { row, supersededRows };
        });
        if ("reused" in result && result.reused) {
          // A reuse can follow the wake-target adoption in the same transaction, which already committed its event.
          for (const publication of postCommitActivityPublications) publishActivity(publication);
          return hydrateInteraction(result.row);
        }
        created = result.row;
        superseded = result.supersededRows;
      } catch (error) {
        if (
          !normalizedData.idempotencyKey ||
          !isUniqueViolation(error, ISSUE_THREAD_INTERACTION_IDEMPOTENCY_CONSTRAINT)
        ) {
          throw error;
        }
        const existing = await getIdempotentInteraction({
          issueId: issue.id,
          companyId: issue.companyId,
          idempotencyKey: normalizedData.idempotencyKey,
        });
        if (!existing) throw error;
        if (!isEquivalentCreateRequest(existing, normalizedData, actor, defaultAddresseeUserId)) {
          throw conflict(
            "Interaction idempotency key already exists for a different request",
            {
              idempotencyKey: normalizedData.idempotencyKey,
            },
          );
        }
        const interaction = hydrateInteraction(existing);
        await enqueueIssueInteractionChatPublications(db, interaction);
        return interaction;
      }

      for (const publication of postCommitActivityPublications) publishActivity(publication);
      await executeIssuePostCommitActions(db, postCommitIssueActions);
      await touchIssue(db, issue.id, issue.companyId);
      if (superseded.length > 0) {
        await emitResolvedInteractionsTelemetry(
          db,
          superseded.map(hydrateInteraction),
        );
      }
      const interaction = hydrateInteraction(created);
      await emitInteractionCreatedTelemetry(db, {
        issue,
        interactionKind: interaction.kind,
        usedDeprecatedResolverPolicyAlias,
      });
      return interaction;
    },

    acceptInteraction: async (
      issue: {
        id: string;
        companyId: string;
        projectId: string | null;
        goalId: string | null;
        status?: string;
      },
      interactionId: string,
      input: AcceptIssueThreadInteraction,
      actor: InteractionActor,
      mutationOptions: InteractionResolutionMutationOptions = {},
    ): Promise<ResolvedInteractionResult> => {
      const data = acceptIssueThreadInteractionSchema.parse(input);
      const current = await getPendingInteractionForResolution({
        issue,
        interactionId,
      });
      assertInteractionResolutionAllowed(current, actor);
      switch (current.kind) {
        case "suggest_tasks":
          // Accepting suggest_tasks only creates follow-up issues; it does not
          // approve code state or move the source workspace forward, so the
          // workspace_finalize gate (PAPA-440) does not apply here.
          return issueThreadInteractionService(db).acceptSuggestedTasks(
            issue,
            interactionId,
            data,
            actor,
            mutationOptions,
          );
        case "request_confirmation": {
          if (!("projectGitAuthorization" in current.payload && current.payload.projectGitAuthorization)) await assertIssueWorkspaceFinalizedForAccept({
            db,
            issue,
            sourceRunId: current.sourceRunId,
          });
          const accepted = await acceptRequestConfirmation({
            issue,
            current,
            input: data,
            actor,
            mutationOptions,
          });
          return {
            interaction: accepted.interaction,
            continuationIssue: accepted.continuationIssue,
            createdIssues: [],
          };
        }
        case "request_checkbox_confirmation": {
          await assertIssueWorkspaceFinalizedForAccept({
            db,
            issue,
            sourceRunId: current.sourceRunId,
          });
          const accepted = await acceptRequestConfirmation({
            issue,
            current,
            input: data,
            actor,
            mutationOptions,
          });
          return {
            interaction: accepted.interaction,
            continuationIssue: accepted.continuationIssue,
            createdIssues: [],
          };
        }
        default:
          throw unprocessable(
            `Interactions of kind ${current.kind} cannot be accepted`,
          );
      }
    },

    acceptSuggestedTasks: async (
      issue: {
        id: string;
        companyId: string;
        projectId: string | null;
        goalId: string | null;
        status?: string;
      },
      interactionId: string,
      input: AcceptIssueThreadInteraction,
      actor: InteractionActor,
      mutationOptions: InteractionResolutionMutationOptions = {},
    ) => {
      assertIssueOpenForInteractionResolution(issue);
      const current = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interactionId))
        .then((rows) => rows[0] ?? null);

      if (!current) throw interactionNotFoundError();
      if (
        current.companyId !== issue.companyId ||
        current.issueId !== issue.id
      ) {
        throw interactionNotFoundError();
      }
      assertInteractionResolutionAllowed(current, actor);
      if (current.kind !== "suggest_tasks") {
        throw unprocessable("Only suggest_tasks interactions can be accepted");
      }
      if (current.status !== "pending") {
        throw interactionTerminalError(current);
      }
      if (actor.agentId && actor.suggestedTaskEffectsAuthorized !== true) {
        throw issueThreadInteractionResolutionError(
          403,
          "interaction_governed_action_denied",
          "Suggested-task creation requires independent task-creation authorization",
        );
      }

      const interaction = hydrateInteraction(
        current,
      ) as SuggestTasksInteraction;
      const { selectedTasks, skippedClientKeys } =
        resolveSelectedSuggestedTasks({
          interaction,
          selectedClientKeys: input.selectedClientKeys,
        });
      const orderedTasks = buildTaskCreationOrder(selectedTasks);
      const explicitParentIds = [
        ...new Set([
          issue.id,
          ...(interaction.payload.defaultParentId
            ? [interaction.payload.defaultParentId]
            : []),
          ...selectedTasks
            .map((task) => task.parentId ?? null)
            .filter((value): value is string => Boolean(value)),
        ]),
      ];

      const parentRows =
        explicitParentIds.length === 0
          ? []
          : await db
              .select({
                id: issues.id,
                identifier: issues.identifier,
                companyId: issues.companyId,
                conversationAgentId: issues.conversationAgentId,
                conversationSessionGeneration: issues.conversationSessionGeneration,
                sourceTrust: issues.sourceTrust,
                executionPolicy: issues.executionPolicy,
              })
              .from(issues)
              .where(
                and(
                  eq(issues.companyId, issue.companyId),
                  inArray(issues.id, explicitParentIds),
                ),
              );
      if (parentRows.length !== explicitParentIds.length) {
        throw unprocessable(
          "Suggested tasks reference parent issues outside this company or issue tree",
        );
      }

      const parentById = new Map(
        parentRows.map((row) => [row.id, row] as const),
      );
      const sourceIssueRow = parentById.get(issue.id) ?? null;
      const sourceConversation = sourceIssueRow?.conversationAgentId
        ? sourceIssueRow
        : null;
      const proposerAgentId = interaction.createdByAgentId ?? null;
      let shouldQuarantineSuggestedTasks = false;
      if (!shouldQuarantineSuggestedTasks && proposerAgentId) {
        const [proposerAgent, proposerRun] = await Promise.all([
          db
            .select({
              companyId: agents.companyId,
              permissions: agents.permissions,
            })
            .from(agents)
            .where(and(eq(agents.id, proposerAgentId), eq(agents.companyId, issue.companyId)))
            .then((rows) => rows[0] ?? null),
          interaction.sourceRunId
            ? db
                .select({
                  companyId: heartbeatRuns.companyId,
                  agentId: heartbeatRuns.agentId,
                  contextSnapshot: heartbeatRuns.contextSnapshot,
                })
                .from(heartbeatRuns)
                .where(
                  and(
                    eq(heartbeatRuns.id, interaction.sourceRunId),
                    eq(heartbeatRuns.companyId, issue.companyId),
                  ),
                )
                .then((rows) => rows[0] ?? null)
            : Promise.resolve(null),
        ]);
        const proposerRunSnapshot =
          proposerRun && proposerRun.agentId === proposerAgentId
            ? (proposerRun.contextSnapshot as Record<string, unknown> | null)
            : null;
        const proposerTrust = resolveCoreTrustPreset({
          companyId: issue.companyId,
          agent: proposerAgent,
          issue: sourceIssueRow
            ? { companyId: sourceIssueRow.companyId, executionPolicy: sourceIssueRow.executionPolicy }
            : null,
          run: proposerRunSnapshot
            ? { companyId: issue.companyId, executionPolicy: proposerRunSnapshot.executionPolicy ?? null }
            : null,
        });
        shouldQuarantineSuggestedTasks =
          proposerTrust.kind === "low_trust_review" ||
          proposerTrust.sourcePresets.agent === LOW_TRUST_REVIEW_PRESET ||
          proposerTrust.sourcePresets.run === LOW_TRUST_REVIEW_PRESET ||
          proposerTrust.sourcePresets.issue === LOW_TRUST_REVIEW_PRESET;
      }
      const createdByClientKey = new Map<
        string,
        SuggestTasksResultCreatedTask
      >();
      const createdWakeTargets: IssueWakeTarget[] = [];

      await db.transaction(async (tx) => {
        await notifyChatConfirmationResolution(tx, current);
        await mutationOptions.beforeResolveInTransaction?.(tx);
        await assertInteractionRunWriteAllowed(tx as unknown as Db, issue, actor, [JSON.stringify(input)]);
        if (sourceConversation) {
          await lockAcceptedChatHandoffSource(tx, {
            companyId: issue.companyId, conversationId: sourceConversation.id,
            sessionGeneration: sourceConversation.conversationSessionGeneration,
            userId: actor.userId, agentId: actor.agentId,
          });
          if (interaction.sourceRunId) {
            const [sourceRun] = await tx.select({
              context: heartbeatRuns.contextSnapshot,
              issueId: heartbeatRuns.issueId,
              nativeIssueId: heartbeatRuns.nativeIssueId,
            }).from(heartbeatRuns)
              .where(and(eq(heartbeatRuns.id, interaction.sourceRunId), eq(heartbeatRuns.companyId, issue.companyId)));
            const sourceRunIssueId = sourceRun?.nativeIssueId ?? sourceRun?.issueId
              ?? (typeof sourceRun?.context?.issueId === "string" ? sourceRun.context.issueId : null)
              ?? (typeof sourceRun?.context?.taskId === "string" ? sourceRun.context.taskId : null);
            const runScopedToOtherTask = Boolean(
              sourceRun
              && sourceRunIssueId
              && sourceRunIssueId !== sourceConversation.id
              && typeof sourceRun.context?.conversationSessionGeneration !== "number",
            );
            if (
              !runScopedToOtherTask
              && sourceRun?.context?.conversationSessionGeneration !== sourceConversation.conversationSessionGeneration
            ) {
              throw conflict("The originating conversation was reset; request a new task suggestion");
            }
          }
        }
        await notifyIssueReviewState(tx, { companyId: issue.companyId, issueId: issue.id });
        const resolvedAt = new Date();
        const [claimed] = await tx
          .update(issueThreadInteractions)
          .set({
            status: "accepted",
            resolvedByAgentId: actor.agentId ?? null,
            resolvedByRunId: actor.runId ?? null,
            resolvedByUserId: actor.userId ?? null,
            resolvedAt,
            updatedAt: resolvedAt,
          })
          .where(
            and(
              eq(issueThreadInteractions.id, interactionId),
              eq(issueThreadInteractions.status, "pending"),
            ),
          )
          .returning();

        if (!claimed) {
          throw interactionAlreadyResolvedError();
        }

        const lowTrustAssigneeIds = new Set<string>();
        if (shouldQuarantineSuggestedTasks) {
          const distinctAssigneeIds = [
            ...new Set(
              orderedTasks
                .map((task) => resolveChatTaskAssignment(task, sourceConversation?.conversationAgentId).assigneeAgentId)
                .filter((id): id is string => Boolean(id)),
            ),
          ];
          const uniqueParentIds = [
            ...new Set(
              orderedTasks
                .filter((task) => !task.parentClientKey)
                .map((task) => {
                  const proposed =
                    task.parentId ??
                    interaction.payload.defaultParentId ??
                    (sourceConversation ? null : issue.id);
                  return proposed === sourceConversation?.id ? null : proposed;
                })
                .filter((id): id is string => Boolean(id)),
            ),
          ];
          const uniqueProjectIds = [
            ...new Set(
              orderedTasks
                .map((task) => task.projectId ?? issue.projectId)
                .filter((id): id is string => Boolean(id)),
            ),
          ];
          const [assigneeRows, parentRows, projectReaderLists] = await Promise.all([
            distinctAssigneeIds.length > 0
              ? tx
                  .select({
                    id: agents.id,
                    companyId: agents.companyId,
                    permissions: agents.permissions,
                  })
                  .from(agents)
                  .where(
                    and(
                      eq(agents.companyId, issue.companyId),
                      inArray(agents.id, distinctAssigneeIds),
                    ),
                  )
              : Promise.resolve([]),
            uniqueParentIds.length > 0
              ? tx
                  .select({
                    id: issues.id,
                    companyId: issues.companyId,
                    visibility: issues.visibility,
                    privacyRootIssueId: issues.privacyRootIssueId,
                    privacyParentIssueId: issues.privacyParentIssueId,
                    assigneeAgentId: issues.assigneeAgentId,
                    projectId: issues.projectId,
                    channelId: issues.channelId,
                  })
                  .from(issues)
                  .where(and(eq(issues.companyId, issue.companyId), inArray(issues.id, uniqueParentIds)))
              : Promise.resolve([]),
            Promise.all(
              uniqueProjectIds.map((projectId) =>
                findStandardTrustAgentMembersForPrivateProject(tx, issue.companyId, projectId),
              ),
            ),
          ]);
          for (const assigneeAgent of assigneeRows) {
            const assigneeTrust = resolveCoreTrustPreset({
              companyId: issue.companyId,
              agent: assigneeAgent,
            });
            if (assigneeTrust.kind === "low_trust_review") {
              lowTrustAssigneeIds.add(assigneeAgent.id);
            }
          }
          const proposerExcludeAgentId =
            proposerAgentId && !lowTrustAssigneeIds.has(proposerAgentId)
              ? await (async () => {
                  const [row] = await tx
                    .select({ companyId: agents.companyId, permissions: agents.permissions })
                    .from(agents)
                    .where(and(eq(agents.id, proposerAgentId), eq(agents.companyId, issue.companyId)))
                    .limit(1);
                  const trust = row ? resolveCoreTrustPreset({ companyId: issue.companyId, agent: row }) : null;
                  return trust?.kind === "low_trust_review" ? null : proposerAgentId;
                })()
              : null;
          if (
            projectReaderLists.some((readers) =>
              readers.some((agentId) => agentId !== proposerExcludeAgentId),
            )
          ) {
            throw forbidden(
              "Low-trust suggested tasks cannot be created in a private project readable by standard-trust agents",
              { code: "low_trust_mixed_trust_write_blocked" },
            );
          }
          const privateParents = parentRows.filter(
            (parentRow) => parentRow.visibility === "private" || parentRow.privacyRootIssueId !== null,
          );
          if (privateParents.length > 0) {
            const parentReaderLists = await Promise.all(
              privateParents.map((parentRow) =>
                findStandardTrustAgentReadersForIssue(tx, issue.companyId, parentRow, {
                  excludeAgentId: proposerExcludeAgentId,
                }),
              ),
            );
            if (parentReaderLists.some((readers) => readers.length > 0)) {
              throw forbidden(
                "Low-trust suggested tasks cannot be created under a private parent readable by standard-trust agents",
                { code: "low_trust_mixed_trust_write_blocked" },
              );
            }
          }
        }

        for (const task of orderedTasks) {
          const proposedParentId = task.parentClientKey
            ? (createdByClientKey.get(task.parentClientKey)?.issueId ?? null)
            : (task.parentId ??
              interaction.payload.defaultParentId ??
              (sourceConversation ? null : issue.id));
          const parentIssueId = proposedParentId === sourceConversation?.id ? null : proposedParentId;
          if (!parentIssueId && task.parentClientKey) {
            throw unprocessable(
              `Unable to resolve parent for suggested task ${task.clientKey}`,
            );
          }

          const rawAssignment = resolveChatTaskAssignment(task, sourceConversation?.conversationAgentId);
          const effectiveAssignment = shouldQuarantineSuggestedTasks
            ? {
                ...rawAssignment,
                assigneeAgentId:
                  rawAssignment.assigneeAgentId && lowTrustAssigneeIds.has(rawAssignment.assigneeAgentId)
                    ? rawAssignment.assigneeAgentId
                    : null,
              }
            : rawAssignment;
          const effectiveProjectId = task.projectId ?? issue.projectId;

          const createInput = {
            title: task.title,
            description: task.description ?? null,
            initialPlan: task.initialPlan ?? null,
            ...(task.requiredQualityReview ? { executionPolicy: { mode: "normal" as const, commentRequired: true, stages: [], requiredQualityReview: task.requiredQualityReview } } : {}),
            ...(shouldQuarantineSuggestedTasks ? { visibility: "private" as const } : {}),
            status: "todo",
            workMode: task.workMode ?? "standard",
            priority: task.priority ?? "medium",
            ...effectiveAssignment,
            projectId: effectiveProjectId,
            goalId: task.goalId ?? issue.goalId,
            billingCode: task.billingCode ?? null,
            createdByAgentId: actor.agentId ?? null,
            createdByUserId: actor.userId ?? null,
            originIdentityContextId: interaction.sourceIdentityContextId ?? null,
            originRunId: interaction.sourceRunId ?? null,
            actorAgentId: actor.agentId ?? null,
            actorUserId: actor.userId ?? null,
            ...(sourceConversation ? { conversationHandoff: {
              conversationId: sourceConversation.id,
              sessionGeneration: sourceConversation.conversationSessionGeneration,
            } } : {}),
            ...(sourceConversation && !parentIssueId ? { scope: "board" as const, isExplicitBoardHandoff: true } : {}),
          } satisfies Parameters<ReturnType<typeof issueService>["createChild"]>[1];
          const service = issueService(tx as unknown as Db);
          // A nested suggestion may be placed beside its suggested parent, under
          // that parent's own requested parent. The accept scope authorized that
          // parent, so confirm the placement only when it lands exactly there.
          const nestedUnder = task.parentClientKey ? createdByClientKey.get(task.parentClientKey) : undefined;
          const placement = parentIssueId && nestedUnder
            ? await resolveNewTaskParent(tx as unknown as Db, issue.companyId, parentIssueId, "flatten")
            : null;
          const confirmedParent = placement && placement.effectiveParentId === nestedUnder?.parentIssueId
            ? { expectedParentId: placement.effectiveParentId }
            : {};
          const createdIssue = parentIssueId
            ? (await service.createChild(parentIssueId, { ...createInput, ...confirmedParent })).issue
            : await service.create(issue.companyId, createInput);

          const parentIdentifier =
            createdByClientKey.get(task.parentClientKey ?? "")?.identifier ??
            (parentIssueId ? parentById.get(parentIssueId)?.identifier : null) ??
            null;
          createdByClientKey.set(task.clientKey, {
            clientKey: task.clientKey,
            issueId: createdIssue.id,
            identifier: createdIssue.identifier ?? null,
            title: createdIssue.title,
            parentIssueId,
            parentIdentifier,
          });
          createdWakeTargets.push({
            id: createdIssue.id,
            assigneeAgentId: createdIssue.assigneeAgentId ?? null,
            status: createdIssue.status,
          });
        }

        const [updated] = await tx
          .update(issueThreadInteractions)
          .set({
            result: {
              version: 1,
              createdTasks: [...createdByClientKey.values()],
              ...(skippedClientKeys.length > 0 ? { skippedClientKeys } : {}),
            },
            updatedAt: new Date(),
          })
          .where(eq(issueThreadInteractions.id, interactionId))
          .returning();

        await touchIssue(tx, issue.id, issue.companyId);
        await mutationOptions.afterResolveInTransaction?.(tx, hydrateInteraction(updated));
        await enqueueTerminalIssueInteractionChatPublications(tx as unknown as Db, hydrateInteraction(updated));
        current.status = updated.status;
        current.result = updated.result;
        current.resolvedByAgentId = updated.resolvedByAgentId;
        current.resolvedByUserId = updated.resolvedByUserId;
        current.resolvedAt = updated.resolvedAt;
        current.updatedAt = updated.updatedAt;
      });

      const accepted = hydrateInteraction(current);
      await emitInteractionResolvedTelemetry(db, accepted, {
        createdTaskCount: createdWakeTargets.length,
      });
      return {
        interaction: accepted,
        createdIssues: createdWakeTargets,
      };
    },

    rejectInteraction: async (
      issue: { id: string; companyId: string; status?: string },
      interactionId: string,
      input: RejectIssueThreadInteraction,
      actor: InteractionActor,
      mutationOptions: InteractionResolutionMutationOptions = {},
    ) => {
      const data = rejectIssueThreadInteractionSchema.parse(input);
      const current = await getPendingInteractionForResolution({
        issue,
        interactionId,
      });
      assertInteractionResolutionAllowed(current, actor);
      switch (current.kind) {
        case "suggest_tasks":
          return issueThreadInteractionService(db).rejectSuggestedTasks(
            issue,
            interactionId,
            data,
            actor,
            current,
            mutationOptions,
          );
        case "request_confirmation":
        case "request_checkbox_confirmation":
          return rejectRequestConfirmation({
            issue,
            current,
            input: data,
            actor,
            mutationOptions,
          });
        default:
          throw unprocessable(
            `Interactions of kind ${current.kind} cannot be rejected`,
          );
      }
    },

    submitItemVerdicts: async (
      issue: { id: string; companyId: string; status?: string },
      interactionId: string,
      input: SubmitIssueThreadInteractionVerdicts,
      actor: InteractionActor,
      mutationOptions: InteractionResolutionMutationOptions = {},
    ): Promise<{
      interaction: IssueThreadInteraction;
      newlyResolvedItemIds: string[];
    }> => {
      assertIssueOpenForInteractionResolution(issue);
      const data = submitIssueThreadInteractionVerdictsSchema.parse(input);
      const submission = await db.transaction(async (tx) => {
        await mutationOptions.beforeResolveInTransaction?.(tx);
        await assertInteractionRunWriteAllowed(tx as unknown as Db, issue, actor, [JSON.stringify(input)]);
        // Match completion/confirmation ordering: issue -> interaction -> output.
        // A pending multi-item review can contain already-approved output slots,
        // so a replay must not lock those outputs ahead of task completion.
        const lockedIssue = await tx.select({ id: issues.id, companyId: issues.companyId, status: issues.status })
          .from(issues).where(eq(issues.id, issue.id)).for("update").then(rows => rows[0] ?? null);
        if (!lockedIssue || lockedIssue.companyId !== issue.companyId) throw notFound("Issue not found");
        assertIssueOpenForInteractionResolution(lockedIssue);
        const current = await tx
          .select()
          .from(issueThreadInteractions)
          .where(eq(issueThreadInteractions.id, interactionId))
          .for("update")
          .then((rows) => rows[0] ?? null);

        if (!current) throw interactionNotFoundError();
        if (
          current.companyId !== issue.companyId ||
          current.issueId !== issue.id
        ) {
          throw interactionNotFoundError();
        }
        if (current.kind !== "request_item_verdicts") {
          throw unprocessable(
            "Only request_item_verdicts interactions can receive item verdicts",
          );
        }

        assertInteractionResolutionAllowed(current, actor);
        const interaction = hydrateInteraction(
          current,
        ) as RequestItemVerdictsInteraction;
        if (current.status !== "pending") {
          if (current.status === "answered") {
            const resolvedIds = new Set(
              interaction.result?.items.map((item) => item.id) ?? [],
            );
            const payloadIds = new Set(
              interaction.payload.items.map((item) => item.id),
            );
            for (const submitted of data.verdicts) {
              if (!payloadIds.has(submitted.id)) {
                throw unprocessable(`Unknown item verdict id: ${submitted.id}`);
              }
              if (!resolvedIds.has(submitted.id)) {
                throw interactionTerminalError(current);
              }
            }
            return { interaction, newlyResolvedItemIds: [], resolved: false };
          }
          throw interactionTerminalError(current);
        }
        const expired = await expireStaleRequestConfirmationTarget(tx, {
          row: current,
          actor,
        });
        if (expired) {
          return {
            interaction: expired,
            newlyResolvedItemIds: [],
            resolved: false,
            terminalError: interactionTerminalError({
              status: expired.status,
              result: expired.result,
            }),
          };
        }

        await assertRequestConfirmationTargetIsCurrent(tx, {
          companyId: issue.companyId, issueId: issue.id,
          target: interaction.payload.target, lockForUpdate: true,
        });
        for (const item of interaction.payload.items.filter(item => data.verdicts.some(verdict => verdict.id === item.id))) {
          await assertRequestConfirmationTargetIsCurrent(tx, { companyId: issue.companyId, issueId: issue.id, target: item.target, lockForUpdate: true });
        }
        const now = new Date();
        const { items, complete, newlyResolvedItemIds } =
          resolveRequestItemVerdictSubmissions({
            interaction,
            input: data,
            actor,
            now,
          });
        if (newlyResolvedItemIds.length === 0) {
          return { interaction, newlyResolvedItemIds: [], resolved: false };
        }

        const result = {
          version: 1,
          outcome: "resolved",
          complete,
          items,
        } satisfies RequestItemVerdictsResult;
        if (complete) await notifyIssueReviewState(tx, { companyId: issue.companyId, issueId: issue.id });
        else await notifyNativeStatusReassessment(tx, { companyId: issue.companyId, issueId: issue.id });
        const [updated] = await tx
          .update(issueThreadInteractions)
          .set({
            status: complete ? "answered" : "pending",
            result,
            resolvedByAgentId: complete ? (actor.agentId ?? null) : null,
            resolvedByRunId: complete ? (actor.runId ?? null) : null,
            resolvedByUserId: complete ? (actor.userId ?? null) : null,
            resolvedAt: complete ? now : null,
            updatedAt: now,
          })
          .where(
            and(
              eq(issueThreadInteractions.id, interactionId),
              eq(issueThreadInteractions.status, "pending"),
            ),
          )
          .returning();

        if (!updated) {
          throw interactionAlreadyResolvedError();
        }

        await touchIssue(tx, issue.id, issue.companyId);
        await mutationOptions.afterResolveInTransaction?.(tx, hydrateInteraction(updated));
        if (complete) await enqueueTerminalIssueInteractionChatPublications(tx as unknown as Db, hydrateInteraction(updated));
        return {
          interaction: hydrateInteraction(updated),
          newlyResolvedItemIds,
          resolved: complete,
        };
      });

      if ("terminalError" in submission) throw submission.terminalError;
      if (submission.resolved) {
        await emitInteractionResolvedTelemetry(db, submission.interaction);
      }
      return submission;
    },

    submitDecisionView: async (
      issue: { id: string; companyId: string; status?: string },
      interactionId: string,
      input: SubmitIssueThreadInteractionDecision,
      actor: InteractionActor,
      mutationOptions: InteractionResolutionMutationOptions = {},
    ) => {
      const data = submitIssueThreadInteractionDecisionSchema.parse(input);
      const postCommitActivityPublications: ActivityPublication[] = [];
      const postCommitBoardEvents: BoardEventView[] = [];
      let shouldTouchIssueAfterCommit = false;
      const submission = await db.transaction(async (tx) => {
        await assertInteractionRunWriteAllowed(tx as unknown as Db, issue, actor, [
          JSON.stringify(data),
        ]);
        const [lockedIssue] = await tx
          .select({
            id: issues.id,
            companyId: issues.companyId,
            status: issues.status,
            identifier: issues.identifier,
            channelId: issues.channelId,
          })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
          .for("update");
        if (!lockedIssue) throw interactionNotFoundError();
        assertIssueOpenForInteractionResolution(lockedIssue);

        const current = await tx
          .select()
          .from(issueThreadInteractions)
          .where(eq(issueThreadInteractions.id, interactionId))
          .for("update")
          .then((rows) => rows[0] ?? null);

        if (!current) throw interactionNotFoundError();
        if (current.companyId !== issue.companyId || current.issueId !== issue.id) {
          throw interactionNotFoundError();
        }
        if (current.kind !== "request_decision_view") {
          throw unprocessable(
            "Only request_decision_view interactions can receive a decision view submission",
          );
        }

        assertInteractionResolutionAllowed(current, actor);
        if (current.status !== "pending") {
          throw interactionTerminalError(current);
        }

        const expired = await expireStaleRequestConfirmationTarget(tx, {
          row: current,
          actor,
        });
        if (expired) {
          return {
            interaction: expired,
            terminalError: interactionTerminalError({
              status: expired.status,
              result: expired.result,
            }),
          };
        }

        const interaction = hydrateInteraction(current) as RequestDecisionViewInteraction;
        await assertRequestConfirmationTargetIsCurrent(tx, {
          companyId: issue.companyId,
          issueId: issue.id,
          target: interaction.payload.target,
          lockForUpdate: true,
        });

        await notifyChatRunMilestones(tx, current);
        await releaseDecisionHeldExecution(tx, current);
        await notifyIssueReviewState(tx, { companyId: issue.companyId, issueId: issue.id });
        await mutationOptions.beforeResolveInTransaction?.(tx);

        const resolvedAt = new Date();
        const result = {
          version: 1,
          outcome: "submitted",
          value: data.value,
          summary: data.summary,
        } satisfies RequestDecisionViewResult;

        const [updated] = await tx
          .update(issueThreadInteractions)
          .set({
            status: "answered",
            result,
            resolvedByAgentId: actor.agentId ?? null,
            resolvedByRunId: actor.runId ?? null,
            resolvedByUserId: actor.userId ?? null,
            resolvedAt,
            updatedAt: resolvedAt,
          })
          .where(
            and(
              eq(issueThreadInteractions.id, interactionId),
              eq(issueThreadInteractions.status, "pending"),
            ),
          )
          .returning();

        if (!updated) throw interactionAlreadyResolvedError();

        const answeredBoardEvent = await appendInteractionResolvedBoardEvent(
          tx as unknown as Db,
          {
            issue: {
              id: issue.id,
              companyId: issue.companyId,
              channelId: lockedIssue.channelId,
              identifier: lockedIssue.identifier,
            },
            interaction: updated,
            decision: "approve",
            actor,
            note: data.summary,
          },
        );
        if (answeredBoardEvent) {
          postCommitBoardEvents.push(answeredBoardEvent);
        }
        const eventsBeforeRequeue = postCommitBoardEvents.length;
        await requeuePoolTaskOnResolve(tx as unknown as Db, {
          issueId: issue.id,
          companyId: issue.companyId,
          interaction: current,
          actor,
          publications: postCommitActivityPublications,
          boardEventsOut: postCommitBoardEvents,
        });
        shouldTouchIssueAfterCommit = postCommitBoardEvents.length === eventsBeforeRequeue;

        const resolvedInteraction = hydrateInteraction(updated) as RequestDecisionViewInteraction;
        await mutationOptions.afterResolveInTransaction?.(tx, resolvedInteraction);
        await enqueueTerminalIssueInteractionChatPublications(
          tx as unknown as Db,
          resolvedInteraction,
        );
        return { interaction: resolvedInteraction };
      });

      if ("terminalError" in submission && submission.terminalError) {
        throw submission.terminalError;
      }
      for (const publication of postCommitActivityPublications) {
        publishActivity(publication);
      }
      for (const event of postCommitBoardEvents) {
        publishCommittedBoardEvent(event);
      }
      if (shouldTouchIssueAfterCommit) {
        await touchIssue(db, issue.id, issue.companyId);
      }
      await emitInteractionResolvedTelemetry(db, submission.interaction);
      return submission.interaction;
    },

    rejectSuggestedTasks: async (
      issue: { id: string; companyId: string; status?: string },
      interactionId: string,
      input: RejectIssueThreadInteraction,
      actor: InteractionActor,
      current: IssueThreadInteractionRow,
      mutationOptions: InteractionResolutionMutationOptions = {},
    ) => {
      assertIssueOpenForInteractionResolution(issue);
      if (
        current.companyId !== issue.companyId ||
        current.issueId !== issue.id
      ) {
        throw interactionNotFoundError();
      }
      if (current.kind !== "suggest_tasks") {
        throw unprocessable("Only suggest_tasks interactions can be rejected");
      }
      if (current.status !== "pending") {
        throw interactionTerminalError(current);
      }

      const [updated] = await db.transaction(async (tx) => {
        await notifyChatConfirmationResolution(tx, current);
        await mutationOptions.beforeResolveInTransaction?.(tx);
        await assertInteractionRunWriteAllowed(tx as unknown as Db, issue, actor, [JSON.stringify(input)]);
        await notifyIssueReviewState(tx, { companyId: issue.companyId, issueId: issue.id });
        const rows = await tx.update(issueThreadInteractions)
        .set({
          status: "rejected",
          result: {
            version: 1,
            rejectionReason: input.reason?.trim() || null,
          },
          resolvedByAgentId: actor.agentId ?? null,
          resolvedByRunId: actor.runId ?? null,
          resolvedByUserId: actor.userId ?? null,
          resolvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.status, "pending"),
          ),
        )
        .returning();
        if (rows[0]) await mutationOptions.afterResolveInTransaction?.(tx, hydrateInteraction(rows[0]));
        if (rows[0]) await enqueueTerminalIssueInteractionChatPublications(tx as unknown as Db, hydrateInteraction(rows[0]));
        return rows;
      });

      if (!updated) {
        throw interactionAlreadyResolvedError();
      }

      await touchIssue(db, issue.id, issue.companyId);
      const rejected = hydrateInteraction(updated);
      await emitInteractionResolvedTelemetry(db, rejected);
      return rejected;
    },

    expireRequestConfirmationsSupersededByComment: async (
      issue: { id: string; companyId: string; status?: string },
      comment: {
        id: string;
        createdAt: Date | string;
        authorUserId?: string | null;
        createdByRunId?: string | null;
        origin?: string | null;
      },
      actor: InteractionActor,
    ) => {
      if (!comment.authorUserId || comment.origin === "fast_response") return [];
      // Local-CLI adapters post under user auth, so authorUserId can't tell a human from a
      // machine; createdByRunId can. Only genuine human comments (no run context) supersede.
      if (comment.createdByRunId) return [];

      const [scope] = await db.select({ conversationAgentId: issues.conversationAgentId, conversationUserId: issues.conversationUserId })
        .from(issues).where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)));

      const rows = await db
        .select()
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            inArray(issueThreadInteractions.kind, [
              ...USER_COMMENT_SUPERSEDABLE_INTERACTION_KINDS,
            ]),
            eq(issueThreadInteractions.status, "pending"),
          ),
        );

      const superseded = rows.filter((row) => {
        if (row.kind === "ask_user_questions" && scope?.conversationAgentId && scope.conversationUserId) return false;
        if (!isUserCommentSupersedableKind(row.kind)) return false;
        const interaction = interactionForCommentSupersession(row);
        return (
          interaction !== null &&
          shouldSupersedeInteractionOnUserComment(interaction) &&
          isCommentAtOrAfterInteraction({
            commentCreatedAt: comment.createdAt,
            interactionCreatedAt: row.createdAt,
          })
        );
      });

      if (superseded.length === 0) return [];

      const now = new Date();
      const expired: IssueThreadInteraction[] = [];
      for (const row of superseded) {
        const updated = await db.transaction(async (tx) => {
          await notifyChatConfirmationResolution(tx, row);
          if (["ask_user_questions", "request_confirmation"].includes(row.kind)) await notifyChatRunMilestones(tx, row);
          else await notifyIssueReviewState(tx, row);
          if (row.kind === "connection_intent") {
            await tx
              .delete(toolOauthStates)
              .where(eq(toolOauthStates.interactionId, row.id));
          }
          if (row.kind === "request_confirmation") await notifyToolProjectionForInteractions(tx, row.companyId, [row.id]);
          const [resolved] = await tx
            .update(issueThreadInteractions)
            .set({
              status: "expired",
              result: buildSupersededByCommentResult(row, comment.id),
              resolvedByAgentId: actor.agentId ?? null,
              resolvedByUserId: actor.userId ?? null,
              resolvedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(issueThreadInteractions.id, row.id),
                eq(issueThreadInteractions.status, "pending"),
              ),
            )
            .returning();
          if (!resolved) return null;
          const interaction = hydrateInteraction(resolved);
          await enqueueTerminalIssueInteractionChatPublications(
            tx as unknown as Db,
            interaction,
          );
          return interaction;
        });
        if (updated) expired.push(updated);
      }

      if (expired.length > 0) {
        await touchIssue(db, issue.id, issue.companyId);
        await emitResolvedInteractionsTelemetry(db, expired);
      }
      return expired;
    },

    expireRequestConfirmationsSupersededByHistoricalComments: async (issue: {
      id: string;
      companyId: string;
    }) => {
      const [rows, comments] = await Promise.all([
        db
          .select()
          .from(issueThreadInteractions)
          .where(
            and(
              eq(issueThreadInteractions.companyId, issue.companyId),
              eq(issueThreadInteractions.issueId, issue.id),
              inArray(issueThreadInteractions.kind, [
                ...USER_COMMENT_SUPERSEDABLE_INTERACTION_KINDS,
              ]),
              eq(issueThreadInteractions.status, "pending"),
            ),
          ),
        db
          .select()
          .from(issueComments)
          .where(
            and(
              eq(issueComments.companyId, issue.companyId),
              eq(issueComments.issueId, issue.id),
              isNotNull(issueComments.authorUserId),
              // Only genuine human comments supersede; machine-originated ones carry createdByRunId.
              isNull(issueComments.createdByRunId),
              eq(issueComments.origin, "comment"),
            ),
          )
          .orderBy(asc(issueComments.createdAt)),
      ]);

      if (rows.length === 0 || comments.length === 0) return [];

      const now = new Date();
      const expired: IssueThreadInteraction[] = [];
      const supersededByComment = new Map<
        string,
        {
          comment: (typeof comments)[number];
          rowIds: string[];
        }
      >();
      for (const row of rows) {
        if (!isUserCommentSupersedableKind(row.kind)) continue;
        const interaction = interactionForCommentSupersession(row);
        if (!interaction) continue;
        if (!shouldSupersedeInteractionOnUserComment(interaction)) continue;

        const supersedingComment = comments.find((comment) =>
          isCommentAtOrAfterInteraction({
            commentCreatedAt: comment.createdAt,
            interactionCreatedAt: row.createdAt,
          }),
        );
        if (!supersedingComment) continue;

        const group = supersededByComment.get(supersedingComment.id);
        if (group) {
          group.rowIds.push(row.id);
        } else {
          supersededByComment.set(supersedingComment.id, {
            comment: supersedingComment,
            rowIds: [row.id],
          });
        }
      }

      const rowById = new Map(rows.map((row) => [row.id, row] as const));
      for (const { comment, rowIds } of supersededByComment.values()) {
        const commentRows = rowIds
          .map((rowId) => rowById.get(rowId))
          .filter((row): row is IssueThreadInteractionRow => Boolean(row));
        const questionRowIds = commentRows
          .filter((row) => row.kind === "ask_user_questions")
          .map((row) => row.id);
        const confirmationRowIds = commentRows
          .filter((row) => isRequestConfirmationLikeKind(row.kind))
          .map((row) => row.id);
        const itemVerdictRows = commentRows.filter(
          (row) => row.kind === "request_item_verdicts",
        );
        const connectionIntentRows = commentRows.filter(
          (row) => row.kind === "connection_intent",
        );

        if (questionRowIds.length > 0) {
          const sampleQuestionRow = commentRows.find(
            (row) => row.kind === "ask_user_questions",
          );
          if (!sampleQuestionRow) continue;
          const updatedInteractions = await db.transaction(async (tx) => {
            await notifyChatRunMilestones(tx, sampleQuestionRow);
            const updatedRows = await tx
              .update(issueThreadInteractions)
              .set({
                status: "expired",
                result: buildSupersededByCommentResult(
                  sampleQuestionRow,
                  comment.id,
                ),
                resolvedByAgentId: null,
                resolvedByUserId: comment.authorUserId,
                resolvedAt: now,
                updatedAt: now,
              })
              .where(
                and(
                  inArray(issueThreadInteractions.id, questionRowIds),
                  eq(issueThreadInteractions.status, "pending"),
                ),
              )
              .returning();
            const interactions = updatedRows.map(hydrateInteraction);
            for (const interaction of interactions) {
              await enqueueTerminalIssueInteractionChatPublications(
                tx as unknown as Db,
                interaction,
              );
            }
            return interactions;
          });
          expired.push(...updatedInteractions);
        }

        if (confirmationRowIds.length > 0) {
          const sampleConfirmationRow = commentRows.find((row) =>
            isRequestConfirmationLikeKind(row.kind),
          );
          if (!sampleConfirmationRow) continue;
          const updatedInteractions = await db.transaction(async (tx) => {
            await notifyChatConfirmationResolution(tx, sampleConfirmationRow);
            if (commentRows.some(row => row.kind === "request_confirmation")) await notifyChatRunMilestones(tx, sampleConfirmationRow);
            else await notifyIssueReviewState(tx, sampleConfirmationRow);
            await notifyToolProjectionForInteractions(tx, issue.companyId, confirmationRowIds);
            const updatedRows = await tx
              .update(issueThreadInteractions)
              .set({
                status: "expired",
                result: buildSupersededByCommentResult(
                  sampleConfirmationRow,
                  comment.id,
                ),
                resolvedByAgentId: null,
                resolvedByUserId: comment.authorUserId,
                resolvedAt: now,
                updatedAt: now,
              })
              .where(
                and(
                  inArray(issueThreadInteractions.id, confirmationRowIds),
                  eq(issueThreadInteractions.status, "pending"),
                ),
              )
              .returning();
            const interactions = updatedRows.map(hydrateInteraction);
            for (const interaction of interactions) {
              await enqueueTerminalIssueInteractionChatPublications(
                tx as unknown as Db,
                interaction,
              );
            }
            return interactions;
          });
          expired.push(...updatedInteractions);
        }

        for (const row of itemVerdictRows) {
          const updated = await db.transaction(async tx => {
            await notifyIssueReviewState(tx, row);
            const [retired] = await tx
            .update(issueThreadInteractions)
            .set({
              status: "expired",
              result: buildSupersededByCommentResult(row, comment.id),
              resolvedByAgentId: null,
              resolvedByUserId: comment.authorUserId,
              resolvedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(issueThreadInteractions.id, row.id),
                eq(issueThreadInteractions.status, "pending"),
              ),
            )
            .returning();
            if (retired) await enqueueTerminalIssueInteractionChatPublications(tx as unknown as Db, hydrateInteraction(retired));
            return retired;
          });
          if (updated) expired.push(hydrateInteraction(updated));
        }

        for (const row of connectionIntentRows) {
          const [updated] = await db.transaction(async (tx) => {
            await notifyIssueReviewState(tx, row);
            await notifyChatConfirmationResolution(tx, row);
            await tx
              .delete(toolOauthStates)
              .where(eq(toolOauthStates.interactionId, row.id));
            return tx
              .update(issueThreadInteractions)
              .set({
                status: "expired",
                result: buildSupersededByCommentResult(row, comment.id),
                resolvedByAgentId: null,
                resolvedByUserId: comment.authorUserId,
                resolvedAt: now,
                updatedAt: now,
              })
              .where(
                and(
                  eq(issueThreadInteractions.id, row.id),
                  eq(issueThreadInteractions.status, "pending"),
                ),
              )
              .returning();
          });
          if (updated) expired.push(hydrateInteraction(updated));
        }
      }

      if (expired.length > 0) {
        await touchIssue(db, issue.id, issue.companyId);
        await emitResolvedInteractionsTelemetry(db, expired);
      }
      return expired;
    },

    expireStaleRequestConfirmationsForIssueDocument: async (
      issue: { id: string; companyId: string },
      document: {
        id: string;
        key: string;
        latestRevisionId?: string | null;
        latestRevisionNumber?: number | null;
      } | null,
      actor: InteractionActor,
    ) => {
      const rows = await db
        .select()
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            inArray(issueThreadInteractions.kind, [
              ...TARGET_BOUND_INTERACTION_KINDS,
            ]),
            eq(issueThreadInteractions.status, "pending"),
          ),
        );

      const staleRows = rows.filter((row) => {
        const interaction = hydrateInteraction(row) as TargetBoundInteraction;
        const target = interaction.payload.target;
        if (!target || target.type !== "issue_document") return false;
        const targetIssueId = target.issueId ?? issue.id;
        if (targetIssueId !== issue.id) return false;
        if (document && target.documentId && target.documentId !== document.id)
          return false;
        if (document && target.key !== document.key) return false;
        if (!document) return true;
        return (
          target.revisionId !== document.latestRevisionId ||
          (target.revisionNumber != null &&
            target.revisionNumber !== document.latestRevisionNumber)
        );
      });

      if (staleRows.length === 0) return [];

      const now = new Date();
      const expired: IssueThreadInteraction[] = [];
      for (const row of staleRows) {
        const interaction = hydrateInteraction(row) as TargetBoundInteraction;
        const target = interaction.payload.target ?? null;
        const currentTarget = buildIssueDocumentTargetFromDocument({
          issueId: issue.id,
          document,
        });
        const updated = await db.transaction(async (tx) => {
          await notifyChatConfirmationResolution(tx, row);
          if (row.kind === "request_confirmation") await notifyChatRunMilestones(tx, row);
          else await notifyIssueReviewState(tx, row);
          const [resolved] = await tx
            .update(issueThreadInteractions)
            .set({
              status: "expired",
              payload: currentTarget
                ? {
                    ...interaction.payload,
                    target: currentTarget,
                  }
                : interaction.payload,
              result: buildStaleTargetResult(row, target),
              resolvedByAgentId: actor.agentId ?? null,
              resolvedByUserId: actor.userId ?? null,
              resolvedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(issueThreadInteractions.id, row.id),
                eq(issueThreadInteractions.status, "pending"),
              ),
            )
            .returning();
          if (!resolved) return null;
          const expiredInteraction = hydrateInteraction(resolved);
          await enqueueTerminalIssueInteractionChatPublications(
            tx as unknown as Db,
            expiredInteraction,
          );
          return expiredInteraction;
        });
        if (updated) expired.push(updated);
      }

      if (expired.length > 0) {
        await touchIssue(db, issue.id, issue.companyId);
        await emitResolvedInteractionsTelemetry(db, expired);
      }
      return expired;
    },

    expireConnectionIntentsForOwnershipChange: async (issue: { id: string; companyId: string }) => {
      // A pending connection_intent asks for either an AI account or a tool
      // account, and the two leave different things broken. One bulk write gave
      // every row the AI wording, so an expired Notion request told the reader
      // the AI account was missing. Read the pending rows first and name the
      // subject each row actually asked for.
      const pending = await db
        .select({ id: issueThreadInteractions.id, payload: issueThreadInteractions.payload })
        .from(issueThreadInteractions)
        .where(and(
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
          eq(issueThreadInteractions.kind, "connection_intent"),
          eq(issueThreadInteractions.status, "pending"),
        ));
      const expired: typeof issueThreadInteractions.$inferSelect[] = [];
      for (const row of pending) {
        const payload = row.payload as { purpose?: string; serviceName?: string } | null;
        const subject = payload?.purpose === "ai"
          ? "the AI account"
          : `the ${payload?.serviceName?.trim() || "requested"} connection`;
        const updated = await db.transaction(async tx => {
          await notifyIssueReviewState(tx, { companyId: issue.companyId, issueId: issue.id });
          await notifyChatConfirmationResolution(tx, { companyId: issue.companyId, issueId: issue.id, kind: "connection_intent" });
          const [resolved] = await tx
            .update(issueThreadInteractions)
            .set({
              status: "expired",
              result: {
                version: 1,
                outcome: "expired",
                reason: `The task was reassigned before the connection request was answered, so ${subject} is still not connected. Reconnect it or choose an available connection.`,
              },
              resolvedAt: now(),
              updatedAt: now(),
            })
            .where(and(
              eq(issueThreadInteractions.id, row.id),
              eq(issueThreadInteractions.status, "pending"),
            ))
            .returning();
          if (resolved) await enqueueTerminalIssueInteractionChatPublications(tx as unknown as Db, hydrateInteraction(resolved));
          return resolved;
        });
        if (updated) expired.push(updated);
      }
      if (expired.length) await db.delete(toolOauthStates).where(inArray(toolOauthStates.interactionId, expired.map((item) => item.id)));
      return expired;
    },
    expirePendingInteractionsForTerminalIssue: async (
      issue: { id: string; companyId: string; status: string },
      actor: InteractionActor = {},
    ) => {
      if (!isTerminalIssueStatus(issue.status)) return [];
      const rows = await db
        .select()
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.status, "pending"),
            // Completed work retains ordinary historical questions for later
            // human answers. Cancellation and governed requests still expire.
            issue.status === "done" ? sql`not ${historicalQuestionCondition()}` : undefined,
            // A routine offer is made after the task is done and stays open;
            // cancelling the task still withdraws it.
            issue.status === "done" ? ne(issueThreadInteractions.kind, "suggest_routine") : undefined,
            // A routine template recommendation stays open after the task is done.
            issue.status === "done" ? ne(issueThreadInteractions.kind, "recommend_routine_template") : undefined,
            // A bar proposal stays open after its conversation is done.
            issue.status === "done" ? ne(issueThreadInteractions.kind, "propose_responsibility_bar") : undefined,
            // So does an automation proposal.
            issue.status === "done" ? ne(issueThreadInteractions.kind, "propose_automation") : undefined,
            // And proposed dashboard changes.
            issue.status === "done" ? ne(issueThreadInteractions.kind, "propose_dashboard_changes") : undefined,
          ),
        );
      return expirePendingInteractionRows(issue, rows, actor, {
        outcome: "issue_closed",
        reason: null,
        secretProposalReason: "Issue closed before the secret proposal was resolved",
      });
    },

    expirePendingInteractionsForUndoneMessage: async (
      issue: { id: string; companyId: string },
      interactionIds: string[],
      actor: InteractionActor,
    ) => {
      if (interactionIds.length === 0) return [];
      const rows = await db
        .select()
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            eq(issueThreadInteractions.status, "pending"),
            inUuidArray(issueThreadInteractions.id, interactionIds),
          ),
        );
      return expirePendingInteractionRows(issue, rows, actor, {
        outcome: "withdrawn",
        reason: "The message was undone",
        secretProposalReason: "The message was undone before the secret proposal was resolved",
      });
    },

    withdrawInteraction: async (
      issue: { id: string; companyId: string; status?: string },
      interactionId: string,
      input: WithdrawIssueThreadInteraction,
      actor: InteractionActor,
      mutationOptions: InteractionResolutionMutationOptions & {
        /**
         * Let a person withdraw a card that outlived its closed task (PAP-749
         * plan §2, Rule 10). This is cleanup only: a closed task is never woken.
         */
        allowClosedIssueForHuman?: boolean;
      } = {},
    ) => {
      const humanActor = Boolean(actor.userId) && !actor.agentId && !actor.runId && !actor.systemId;
      if (!(mutationOptions.allowClosedIssueForHuman && humanActor)) {
        assertIssueOpenForInteractionResolution(issue);
      }
      const data = withdrawIssueThreadInteractionSchema.parse(input);
      const current = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interactionId))
        .then((rows) => rows[0] ?? null);
      if (
        !current ||
        current.companyId !== issue.companyId ||
        current.issueId !== issue.id
      ) {
        throw interactionNotFoundError();
      }
      if (current.status !== "pending") throw interactionTerminalError(current);

      const reason = data.reason?.trim() || null;
      const now = new Date();
      // One transaction, linked tool action first: revoking pending/approved
      // requests before resolving the card means a concurrent gateway claim
      // (approved -> executing) either loses to the revocation's row lock or
      // is detected below and aborts the withdrawal; a concurrent card
      // resolution rolls the revocation back via the status="pending" guard.
      // "approved" is revoked too — the request can be approved from the tool
      // review queue while the card is still pending, and an executable
      // request must not outlive a withdrawn card.
      const updated = await db.transaction(async (tx) => {
        await assertInteractionRunWriteAllowed(tx as unknown as Db, issue, actor, [JSON.stringify(input)]);
        const [lockedIssue] = await tx.select({
          id: issues.id, companyId: issues.companyId, status: issues.status,
          reviewPolicy: issues.reviewPolicy, createdByAgentId: issues.createdByAgentId, createdByUserId: issues.createdByUserId,
        }).from(issues).where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId))).for("update");
        if (!lockedIssue) throw notFound("Issue not found");
        if (!(mutationOptions.allowClosedIssueForHuman && humanActor)) assertIssueOpenForInteractionResolution(lockedIssue);
        if (lockedIssue.status === "in_review" && isRequestConfirmationLikeKind(current.kind)
          && await isIssueReviewVerdictInteraction(tx as unknown as Db, { issue: lockedIssue, interaction: current })) {
          const verdictActor = actor.agentId ? { type: "agent" as const, id: actor.agentId }
            : actor.userId ? { type: "user" as const, id: actor.userId } : null;
          if (!verdictActor) throw forbidden("A review withdrawal requires an authenticated agent or user");
          await assertIssueReviewVerdictActorAllowed(tx as unknown as Db, { issue: lockedIssue, actor: verdictActor });
        }
        await notifyChatConfirmationResolution(tx, current);
        if (["ask_user_questions", "request_confirmation"].includes(current.kind)) await notifyChatRunMilestones(tx, current);
        else await notifyIssueReviewState(tx, current);
        await resolveLinkedToolActionRequests(tx, current, {
          status: "cancelled",
          fromStatuses: ["pending", "approved"],
          actor,
          now,
        });
        await resolveLinkedSecretProposal(tx as unknown as Db, current, {
          status: "withdrawn",
          actor,
          reason,
          now,
        });
        if (current.kind === "request_confirmation") {
          const active = await tx
            .select({ id: toolActionRequests.id })
            .from(toolActionRequests)
            .where(
              and(
                eq(toolActionRequests.companyId, current.companyId),
                eq(toolActionRequests.interactionId, current.id),
                inArray(toolActionRequests.status, ["executing", "executed"]),
              ),
            )
            .then((rows) => rows[0] ?? null);
          if (active)
            throw conflict(
              "The linked tool action is already executing and can no longer be withdrawn",
            );
        }
        const [row] = await tx
          .update(issueThreadInteractions)
          .set({
            status: "cancelled",
            result: buildAdministrativeOutcomeResult(
              current,
              "withdrawn",
              reason,
            ),
            resolvedByAgentId: actor.agentId ?? null,
            resolvedByRunId: actor.runId ?? null,
            resolvedByUserId: actor.userId ?? null,
            resolvedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(issueThreadInteractions.id, interactionId),
              eq(issueThreadInteractions.status, "pending"),
            ),
          )
          .returning();
        if (!row) throw interactionAlreadyResolvedError();
        const withdrawn = hydrateInteraction(row);
        await mutationOptions.afterResolveInTransaction?.(tx, withdrawn);
        await enqueueTerminalIssueInteractionChatPublications(
          tx as unknown as Db,
          withdrawn,
        );
        return row;
      });

      await touchIssue(db, issue.id, issue.companyId);
      const withdrawn = hydrateInteraction(updated);
      await emitInteractionResolvedTelemetry(db, withdrawn);
      return withdrawn;
    },

    answerQuestions: async (
      issue: { id: string; companyId: string; status?: string },
      interactionId: string,
      input: RespondIssueThreadInteraction,
      actor: InteractionActor,
      mutationOptions: InteractionResolutionMutationOptions = {},
    ) => {
      const current = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interactionId))
        .then((rows) => rows[0] ?? null);

      if (!current) throw interactionNotFoundError();
      if (
        current.companyId !== issue.companyId ||
        current.issueId !== issue.id
      ) {
        throw interactionNotFoundError();
      }
      assertInteractionResolutionAllowed(current, actor);
      if (current.kind !== "ask_user_questions") {
        throw unprocessable(
          "Only ask_user_questions interactions can be answered",
        );
      }
      if (current.status !== "pending") {
        throw interactionTerminalError(current);
      }

      const interaction = hydrateInteraction(
        current,
      ) as AskUserQuestionsInteraction;
      const welcome = interaction.idempotencyKey === `${ONBOARDING_WELCOME_CHOICE_KEY_PREFIX}${issue.id}`
        && !current.createdByAgentId && !current.createdByUserId;
      const payload = pendingReviewQuestionPayload(
        welcome ? onboardingWelcomeQuestionPayload() : interaction.payload,
        interaction.idempotencyKey,
      );
      const normalizedAnswers = normalizeQuestionAnswers({
        questions: payload.questions,
        textQuestionIds: new Set((payload.questionSet?.questions ?? [])
          .filter((question) => question.answerMode === "text")
          .map((question) => question.id)),
        answers: input.answers,
      });
      if (welcome) {
        const wantsTask = normalizedAnswers.find(answer => answer.questionId === "what_next")?.optionIds.includes("do_task");
        const description = normalizedAnswers.find(answer => answer.questionId === "task_description")?.otherText?.trim();
        if (wantsTask && !description) throw unprocessable("Describe your task before continuing.");
        if (!wantsTask && description) throw unprocessable("Select the task option to submit a task description.");
      }
      if (payload.questionSet) {
        try {
          await parseQuestionInteractionAnswers(payload.questionSet, normalizedAnswers, payload.questions);
        } catch (error) {
          throw unprocessable(
            error instanceof Error ? error.message : "Invalid question response",
            { code: "invalid_question_response" },
          );
        }
      }

      const postCommitActivityPublications: ActivityPublication[] = [];
      const postCommitBoardEvents: BoardEventView[] = [];
      let shouldTouchIssueAfterCommit = false;
      const updated = await db.transaction(async (tx) => {
        // Serialize against task completion/cancellation and use the persisted
        // status, including when the caller read the task before it closed.
        const [issueRow] = await tx.select({
          status: issues.status,
          identifier: issues.identifier,
          channelId: issues.channelId,
        }).from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId))).for("update");
        if (!issueRow) throw interactionNotFoundError();
        let historicalAnswer = false;
        if (isTerminalIssueStatus(issueRow.status)) {
          if (issueRow.status === "done" && actor.userId && !actor.agentId && !actor.runId && !actor.systemId) {
            historicalAnswer = (await tx.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions)
              .where(and(eq(issueThreadInteractions.id, interactionId),
                eq(issueThreadInteractions.companyId, issue.companyId), eq(issueThreadInteractions.issueId, issue.id),
                historicalQuestionCondition())).limit(1)).length > 0;
          }
          if (!historicalAnswer) throw interactionIssueClosedError();
        }
        await assertInteractionRunWriteAllowed(tx as unknown as Db, issue, actor, [JSON.stringify(input)]);
        await notifyChatRunMilestones(tx, current);
        await releaseDecisionHeldExecution(tx, current);
        await mutationOptions.beforeResolveInTransaction?.(tx);
        const resolvedAt = new Date();
        const [row] = await tx
          .update(issueThreadInteractions)
          .set({
            payload,
            status: "answered",
            result: {
              version: 1,
              answers: normalizedAnswers,
              summaryMarkdown: input.summaryMarkdown ?? null,
            },
            resolvedByAgentId: actor.agentId ?? null,
            resolvedByRunId: actor.runId ?? null,
            resolvedByUserId: actor.userId ?? null,
            resolvedAt,
            updatedAt: resolvedAt,
          })
          .where(
            and(
              eq(issueThreadInteractions.id, interactionId),
              eq(issueThreadInteractions.status, "pending"),
            ),
          )
          .returning();

        if (!row) throw interactionAlreadyResolvedError();
        await emitChatStartedIfFirstOwnerTurn(tx as unknown as Db, { issueId: issue.id, actor, interactionId: row.id });
        const answered = hydrateInteraction(row) as AskUserQuestionsInteraction;
        // This answer updates conversation history only. It must not resume
        // the completed source run or enqueue new work for the closed task.
        if (!historicalAnswer) {
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.question);
          await tx
            .insert(issueQuestionResponseDeliveries)
            .values(questionResponseDeliveryValues(answered));
          const answeredBoardEvent = await appendInteractionResolvedBoardEvent(
            tx as unknown as Db,
            {
              issue: {
                id: issue.id,
                companyId: issue.companyId,
                channelId: issueRow.channelId,
                identifier: issueRow.identifier,
              },
              interaction: row,
              decision: "approve",
              actor,
              note: input.summaryMarkdown ?? null,
            },
          );
          if (answeredBoardEvent) {
            postCommitBoardEvents.push(answeredBoardEvent);
          }
          const eventsBeforeRequeue = postCommitBoardEvents.length;
          await requeuePoolTaskOnResolve(tx as unknown as Db, {
            issueId: issue.id,
            companyId: issue.companyId,
            interaction: current,
            actor,
            publications: postCommitActivityPublications,
            boardEventsOut: postCommitBoardEvents,
          });
          shouldTouchIssueAfterCommit =
            postCommitBoardEvents.length === eventsBeforeRequeue;
        } else {
          shouldTouchIssueAfterCommit = true;
        }
        // Provider callbacks use this hook to atomically claim and complete
        // the action that resolved the interaction. Settle all remaining
        // provider controls only after that winner is durable; otherwise the
        // generic sibling-expiry pass would invalidate a Slack/Teams modal
        // submit token before it can be claimed in this same transaction.
        await mutationOptions.afterResolveInTransaction?.(tx, answered);
        await enqueueTerminalIssueInteractionChatPublications(
          tx as unknown as Db,
          answered,
        );
        return row;
      });

      for (const publication of postCommitActivityPublications) {
        publishActivity(publication);
      }
      for (const event of postCommitBoardEvents) {
        publishCommittedBoardEvent(event);
      }
      if (shouldTouchIssueAfterCommit) {
        await touchIssue(db, issue.id, issue.companyId);
      }
      const answered = hydrateInteraction(updated);
      await emitInteractionResolvedTelemetry(db, answered);
      return answered;
    },

    dismissInteraction: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      actor: InteractionActor,
      afterDismissed?: (tx: Db) => Promise<void>,
    ) => {
      if (!actor.userId || actor.agentId || actor.runId || actor.systemId) {
        throw forbidden("Only a human can dismiss a request");
      }
      return db.transaction(async (tx) => {
        // Use the same lock order as resolution and completion. Dismissal only
        // changes attention state; it never resolves or executes the request.
        const [task] = await tx.select({
          id: issues.id,
          companyId: issues.companyId,
          status: issues.status,
          executionRunId: issues.executionRunId,
          workMode: issues.workMode,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          reviewPolicy: issues.reviewPolicy,
          createdByAgentId: issues.createdByAgentId,
          createdByUserId: issues.createdByUserId,
        }).from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId))).for("update");
        if (!task) throw interactionNotFoundError();
        const [current] = await tx.select().from(issueThreadInteractions).where(and(
          eq(issueThreadInteractions.id, interactionId), eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
        )).for("update");
        if (!current) throw interactionNotFoundError();
        assertInteractionResolutionAllowed(current, actor);
        if (current.status !== "pending" || current.dismissedAt) return hydrateInteraction(current);
        if (task.status === "in_review" && isRequestConfirmationLikeKind(current.kind)) {
          await assertRequestConfirmationResolutionAllowedUnderLock(tx as unknown as Db, task, current, actor);
        }
        const now = new Date();
        const [updated] = await tx.update(issueThreadInteractions)
          .set({ dismissedAt: now, dismissedByUserId: actor.userId, updatedAt: now })
          .where(eq(issueThreadInteractions.id, interactionId)).returning();
        await afterDismissed?.(tx as unknown as Db);
        return hydrateInteraction(updated!);
      });
    },

    skipInteraction: async (
      issue: { id: string; companyId: string; status?: string },
      interactionId: string,
      input: SkipIssueThreadInteraction,
      actor: InteractionActor,
    ) => {
      assertIssueOpenForInteractionResolution(issue);
      const data = skipIssueThreadInteractionSchema.parse(input);
      const current = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interactionId))
        .then((rows) => rows[0] ?? null);

      if (
        !current ||
        current.companyId !== issue.companyId ||
        current.issueId !== issue.id
      ) {
        throw interactionNotFoundError();
      }
      if (current.status !== "pending") throw interactionTerminalError(current);

      const reason = data.reason?.trim() || null;
      const now = new Date();
      const updated = await db.transaction(async (tx) => {
        await assertInteractionRunWriteAllowed(tx as unknown as Db, issue, actor, [JSON.stringify(input)]);
        await notifyChatConfirmationResolution(tx, current);
        if (["ask_user_questions", "request_confirmation"].includes(current.kind)) await notifyChatRunMilestones(tx, current);
        else await notifyIssueReviewState(tx, current);
        await resolveLinkedToolActionRequests(tx, current, {
          status: "cancelled",
          fromStatuses: ["pending", "approved"],
          actor,
          now,
        });
        await resolveLinkedSecretProposal(tx as unknown as Db, current, {
          status: "withdrawn",
          authorizationMode: "resolve",
          actor,
          reason: reason ?? "Skipped from the task composer",
          now,
        });

        if (current.kind === "request_confirmation") {
          const active = await tx
            .select({ id: toolActionRequests.id })
            .from(toolActionRequests)
            .where(
              and(
                eq(toolActionRequests.companyId, current.companyId),
                eq(toolActionRequests.interactionId, current.id),
                inArray(toolActionRequests.status, ["executing", "executed"]),
              ),
            )
            .then((rows) => rows[0] ?? null);
          if (active)
            throw conflict(
              "The linked tool action has begun executing and can no longer be skipped",
            );
        }

        const [row] = await tx
          .update(issueThreadInteractions)
          .set({
            status: "cancelled",
            result: buildSkippedOutcomeResult(current, reason),
            resolvedByAgentId: actor.agentId ?? null,
            resolvedByRunId: actor.runId ?? null,
            resolvedByUserId: actor.userId ?? null,
            resolvedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(issueThreadInteractions.id, interactionId),
              eq(issueThreadInteractions.status, "pending"),
            ),
          )
          .returning();
        if (!row) throw interactionAlreadyResolvedError();
        await enqueueTerminalIssueInteractionChatPublications(
          tx as unknown as Db,
          hydrateInteraction(row),
        );
        return row;
      });

      await touchIssue(db, issue.id, issue.companyId);
      const skipped = hydrateInteraction(updated);
      await emitInteractionResolvedTelemetry(db, skipped);
      return skipped;
    },

    cancelQuestions: async (
      issue: { id: string; companyId: string; status?: string },
      interactionId: string,
      input: CancelIssueThreadInteraction,
      actor: InteractionActor,
      mutationOptions: InteractionResolutionMutationOptions = {},
    ) => {
      assertIssueOpenForInteractionResolution(issue);
      const data = cancelIssueThreadInteractionSchema.parse(input);
      const current = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interactionId))
        .then((rows) => rows[0] ?? null);

      if (!current) throw interactionNotFoundError();
      if (
        current.companyId !== issue.companyId ||
        current.issueId !== issue.id
      ) {
        throw interactionNotFoundError();
      }
      if (current.kind !== "ask_user_questions" && current.kind !== "request_decision_view") {
        throw unprocessable(
          "Only ask_user_questions and request_decision_view interactions can be cancelled",
        );
      }
      if (current.status !== "pending") {
        throw interactionTerminalError(current);
      }

      const reason = data.reason?.trim() || null;
      const updated = await db.transaction(async (tx) => {
        await assertInteractionRunWriteAllowed(tx as unknown as Db, issue, actor, [JSON.stringify(input)]);
        await notifyChatRunMilestones(tx, current);
        const resolvedAt = new Date();
        const cancelResult = current.kind === "request_decision_view"
          ? {
              version: 1 as const,
              outcome: "cancelled" as const,
              reason,
            }
          : {
              version: 1 as const,
              answers: [],
              cancelled: true as const,
              cancellationReason: reason,
              summaryMarkdown: null,
            };
        const [row] = await tx
          .update(issueThreadInteractions)
          .set({
            status: "cancelled",
            result: cancelResult,
            resolvedByAgentId: actor.agentId ?? null,
            resolvedByRunId: actor.runId ?? null,
            resolvedByUserId: actor.userId ?? null,
            resolvedAt,
            updatedAt: resolvedAt,
          })
          .where(
            and(
              eq(issueThreadInteractions.id, interactionId),
              eq(issueThreadInteractions.status, "pending"),
            ),
          )
          .returning();

        if (!row) throw interactionAlreadyResolvedError();
        const cancelled = hydrateInteraction(row);
        await mutationOptions.afterResolveInTransaction?.(tx, cancelled);
        await enqueueTerminalIssueInteractionChatPublications(
          tx as unknown as Db,
          cancelled,
        );
        return row;
      });

      await touchIssue(db, issue.id, issue.companyId);
      const cancelled = hydrateInteraction(updated);
      await emitInteractionResolvedTelemetry(db, cancelled);
      return cancelled;
    },
  };
}
