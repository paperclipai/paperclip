import { and, eq, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, chatPublications } from "@paperclipai/db";
import type { Request } from "express";
import type { WithdrawIssueThreadInteraction } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import {
  heartbeatService,
  issueService,
  issueThreadInteractionService,
  logActivity,
} from "../services/index.js";
import type { AttentionHandledFor } from "../services/attention-receipts.js";
import { attentionHandledDetails, attentionHandledFor } from "../services/attention-receipts.js";
import { createCompanySearchRateLimiter } from "../services/company-search-rate-limit.js";
import {
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
} from "../services/issue-execution-policy.js";
import { requestNativeQuestionRunCancellation } from "../services/native-runtime/native-question-bridge.js";
import { REVIEW_PATH_RECOVERY_INSTRUCTION } from "../services/recovery/review-path-recovery.js";
import { getActorInfo } from "./authz.js";
import { readNonEmptyString, readObject } from "./issue-route-values.js";

export type ParsedExecutionState = NonNullable<
  ReturnType<typeof parseIssueExecutionState>
>;
export type NormalizedExecutionPolicy = NonNullable<
  ReturnType<typeof normalizeIssueExecutionPolicy>
>;

export type ActivityIssueRelationSummary = {
  id: string;
  identifier: string | null;
  title: string;
};
export type ActivityExecutionParticipant = Pick<
  NormalizedExecutionPolicy["stages"][number]["participants"][number],
  "type" | "agentId" | "userId"
>;
export type ExecutionStageWakeContext = {
  wakeRole: "reviewer" | "approver" | "executor";
  stageId: string | null;
  stageType: ParsedExecutionState["currentStageType"];
  currentParticipant: ParsedExecutionState["currentParticipant"];
  returnAssignee: ParsedExecutionState["returnAssignee"];
  reviewRequest: ParsedExecutionState["reviewRequest"];
  lastDecisionOutcome: ParsedExecutionState["lastDecisionOutcome"];
  allowedActions: string[];
};

export function readPlanConfirmationTargetForIssue(payload: unknown, issueId: string) {
  const target = readObject(readObject(payload).target);
  if (target.type !== "issue_document" || target.key !== "plan") return null;
  // The interaction contract makes issueId optional; null/omitted means the
  // issue containing this interaction, just as target snapshot validation does.
  const targetIssueId = target.issueId == null ? issueId : readNonEmptyString(target.issueId);
  if (targetIssueId !== issueId) return null;
  return {
    issueId,
    documentId: readNonEmptyString(target.documentId),
    key: "plan",
    revisionId: readNonEmptyString(target.revisionId),
    revisionNumber:
      typeof target.revisionNumber === "number" ? target.revisionNumber : null,
  };
}

export function readConfirmationResultForWake(result: unknown) {
  const parsed = readObject(result);
  if (Object.keys(parsed).length === 0) return null;
  return {
    outcome: readNonEmptyString(parsed.outcome),
    reason:
      readNonEmptyString(parsed.reason) ??
      readNonEmptyString(parsed.rejectionReason),
    commentId: readNonEmptyString(parsed.commentId),
  };
}

export function readNativeCompletionReviewForWake(input: {
  payload: unknown;
  result: unknown;
  status: string;
}) {
  const target = readObject(readObject(input.payload).target);
  if (target.type !== "custom" || target.key !== "native_completion_review")
    return null;
  const result = readConfirmationResultForWake(input.result);
  return {
    decisionId: readNonEmptyString(target.revisionId),
    outcome: result?.outcome ?? input.status,
    reviewerReason: result?.reason ?? null,
    instruction:
      input.status === "rejected"
        ? "Address only the reviewer rejection for the accepted source run. Use the existing result and evidence; do not redo completed implementation or unrelated work."
        : "The completion review was resolved; preserve the accepted source-run result and disposition lineage.",
  };
}

function executionPrincipalsEqual(
  left: ParsedExecutionState["currentParticipant"] | null,
  right: ParsedExecutionState["currentParticipant"] | null,
) {
  if (!left || !right || left.type !== right.type) return false;
  return left.type === "agent"
    ? left.agentId === right.agentId
    : left.userId === right.userId;
}

export function actorMatchesExecutionParticipant(
  actor: { actorType: "user" | "agent"; actorId: string },
  participant: ParsedExecutionState["currentParticipant"] | null,
) {
  if (!participant) return false;
  // Require the actor kind to match the participant kind before comparing ids. Without this
  // an agent and a user that happen to share an id value would falsely satisfy participant
  // gating on the auto-approval path.
  if (participant.type !== actor.actorType) return false;
  return participant.type === "agent"
    ? participant.agentId === actor.actorId
    : participant.userId === actor.actorId;
}

// Negation/rejection markers that invalidate an otherwise approval-looking heading.
// Match common phrasings ("NOT APPROVED", "Do not approve", "Not approving", "Changes requested",
// "Rejected", "Denied", "Blocked") so a reviewer comment intending to reject cannot auto-complete
// the issue. We rely on the heading being a single line, so testing the heading text alone is safe.
const APPROVAL_NEGATION_REGEX =
  /\b(?:NOT|REJECT(?:ED|ING|S)?|DENY|DENIED|DENYING|BLOCK(?:ED|ING|S)?|CHANGES?\s+REQUESTED)\b/i;

export function isApprovalReviewComment(body: string) {
  const normalized = body.replace(/\r\n?/g, "\n");
  const headingMatch = normalized.match(/(?:^|\n)##\s*Review:\s*([^\n]*)/i);
  if (headingMatch) {
    const headingText = headingMatch[1];
    if (
      /\bAPPROVED\b/i.test(headingText) &&
      !APPROVAL_NEGATION_REGEX.test(headingText)
    ) {
      return true;
    }
  }
  // Require the `kind: review` and `decision: approved` lines to appear on truly consecutive
  // lines (no blank-line separation) so prose like "the previous sprint decision: approved"
  // can't combine with an unrelated `kind: review` line elsewhere in the body to trigger
  // auto-approval. Use `[ \t]*` between the lines so `\s*` does not silently swallow a newline.
  return (
    /^[ \t]*kind[ \t]*:[ \t]*review[ \t]*\n[ \t]*decision[ \t]*:[ \t]*approved[ \t]*$/im.test(
      normalized,
    ) ||
    /^[ \t]*decision[ \t]*:[ \t]*approved[ \t]*\n[ \t]*kind[ \t]*:[ \t]*review[ \t]*$/im.test(
      normalized,
    )
  );
}

function buildExecutionStageWakeContext(input: {
  state: ParsedExecutionState;
  wakeRole: ExecutionStageWakeContext["wakeRole"];
  allowedActions: string[];
}): ExecutionStageWakeContext {
  return {
    wakeRole: input.wakeRole,
    stageId: input.state.currentStageId,
    stageType: input.state.currentStageType,
    currentParticipant: input.state.currentParticipant,
    returnAssignee: input.state.returnAssignee,
    reviewRequest: input.state.reviewRequest ?? null,
    lastDecisionOutcome: input.state.lastDecisionOutcome,
    allowedActions: input.allowedActions,
  };
}

export function summarizeIssueRelationForActivity(relation: {
  id: string;
  identifier: string | null;
  title: string;
}): ActivityIssueRelationSummary {
  return {
    id: relation.id,
    identifier: relation.identifier,
    title: relation.title,
  };
}

export const defaultCompanySearchRateLimiter = createCompanySearchRateLimiter();

export function companySearchRateLimitActor(req: Request, companyId: string) {
  if (req.actor.type === "agent") {
    return {
      companyId,
      actorType: "agent" as const,
      actorId: req.actor.agentId ?? req.actor.keyId ?? "unknown-agent",
    };
  }
  return {
    companyId,
    actorType: "board" as const,
    actorId: req.actor.userId ?? req.actor.source ?? "board",
  };
}

export function summarizeIssueReferenceActivityDetails(
  input:
    | {
        addedReferencedIssues: ActivityIssueRelationSummary[];
        removedReferencedIssues: ActivityIssueRelationSummary[];
        currentReferencedIssues: ActivityIssueRelationSummary[];
      }
    | null
    | undefined,
) {
  if (!input) return {};
  return {
    ...(input.addedReferencedIssues.length > 0
      ? { addedReferencedIssues: input.addedReferencedIssues }
      : {}),
    ...(input.removedReferencedIssues.length > 0
      ? { removedReferencedIssues: input.removedReferencedIssues }
      : {}),
    ...(input.currentReferencedIssues.length > 0
      ? { currentReferencedIssues: input.currentReferencedIssues }
      : {}),
  };
}

function activityExecutionParticipantKey(
  participant: ActivityExecutionParticipant,
): string {
  return participant.type === "agent"
    ? `agent:${participant.agentId}`
    : `user:${participant.userId}`;
}

function summarizeExecutionParticipants(
  policy: NormalizedExecutionPolicy | null,
  stageType: NormalizedExecutionPolicy["stages"][number]["type"],
): ActivityExecutionParticipant[] {
  const stage = policy?.stages.find(
    (candidate) => candidate.type === stageType,
  );
  return (
    stage?.participants.map((participant) => ({
      type: participant.type,
      agentId: participant.agentId ?? null,
      userId: participant.userId ?? null,
    })) ?? []
  );
}

export function isClosedIssueStatus(
  status: string | null | undefined,
): status is "done" | "cancelled" {
  return status === "done" || status === "cancelled";
}

export function shouldImplicitlyMoveCommentedIssueToTodo(input: {
  issueStatus: string | null | undefined;
  assigneeAgentId: string | null | undefined;
  actorType: "agent" | "user";
  actorId: string;
  actorRunId: string | null | undefined;
  checkoutRunId: string | null | undefined;
  executionRunId: string | null | undefined;
  requestAddsExplicitBlockers?: boolean;
}) {
  // A request that wires a non-empty blockedByIssueIds list is declaring that
  // the issue is waiting on other work. The implicit reopen exists for plain
  // conversational comments ("please continue"), not structured dependency
  // edits — flipping to todo here would contradict the caller's stated intent
  // in the same request.
  if (input.requestAddsExplicitBlockers) return false;
  // Local-CLI agents post comments under user auth, so the actor.type is "user"
  // even though the comment originates from the same heartbeat run that owns
  // the issue lock. Without this guard, an agent that closes its own issue and
  // then posts a follow-up comment in the same run silently reopens it.
  // Suppress the implicit move whenever the comment's source run matches the
  // issue's checkout/execution run.
  if (
    typeof input.actorRunId === "string" &&
    input.actorRunId.length > 0 &&
    (input.actorRunId === input.checkoutRunId ||
      input.actorRunId === input.executionRunId)
  ) {
    return false;
  }
  // Only human comments should implicitly reopen finished work.
  // Agent-authored comments remain communicative unless reopen was explicit.
  if (input.actorType !== "user") return false;
  if (
    !isClosedIssueStatus(input.issueStatus) &&
    input.issueStatus !== "blocked"
  )
    return false;
  if (
    typeof input.assigneeAgentId !== "string" ||
    input.assigneeAgentId.length === 0
  )
    return false;
  return true;
}

export function shouldHumanCommentResumeInProgressScheduledRetry(input: {
  hasComment: boolean;
  issueStatus: string | null | undefined;
  assigneeAgentId: string | null | undefined;
  actorType: "agent" | "user";
}) {
  if (!input.hasComment) return false;
  if (input.actorType !== "user") return false;
  if (input.issueStatus !== "in_progress") return false;
  return (
    typeof input.assigneeAgentId === "string" &&
    input.assigneeAgentId.length > 0
  );
}

export function isExplicitResumeCapableStatus(status: string | null | undefined) {
  return (
    status === "done" ||
    status === "cancelled" ||
    status === "blocked" ||
    status === "todo" ||
    status === "in_progress"
  );
}

// Log-class comment from the assignee agent on a terminal (done/cancelled)
// issue is not a reopen signal. When the caller did not pass `resume: true`,
// this forces the reopen path off even if `reopen: true` was sent.
export function isAssigneeSelfCommentOnTerminalIssue(input: {
  hasCommentBody: boolean;
  resumeRequested: boolean;
  issueStatus: string | null | undefined;
  assigneeAgentId: string | null | undefined;
  actorType: "agent" | "user";
  actorId: string;
}) {
  if (!input.hasCommentBody) return false;
  if (input.resumeRequested) return false;
  if (!isClosedIssueStatus(input.issueStatus)) return false;
  if (
    typeof input.assigneeAgentId !== "string" ||
    input.assigneeAgentId.length === 0
  )
    return false;
  if (input.actorType !== "agent") return false;
  return input.actorId === input.assigneeAgentId;
}

export function readToolActionExecutionStatus(value: unknown) {
  return value === "approved" ||
    value === "executing" ||
    value === "executed" ||
    value === "failed" ||
    value === "expired"
    ? value
    : null;
}

export function secretProposalExecutionErrorCode(error: unknown) {
  if (error instanceof HttpError) {
    const details = readObject(error.details);
    return readNonEmptyString(details.code) ?? `http_${error.status}`;
  }
  return "secret_proposal_execution_failed";
}

function readToolActionContinuationContext(interaction: {
  status: string;
  payload?: unknown;
  result?: unknown;
}) {
  const payload = readObject(interaction.payload);
  const toolActionPayload = readObject(payload.toolAction);
  const toolName = readNonEmptyString(toolActionPayload.toolName);
  const actionRequestId = readNonEmptyString(toolActionPayload.actionRequestId);
  if (!toolName || !actionRequestId) return null;

  const result = readObject(interaction.result);
  const toolActionResult = readObject(result.toolAction);
  const declineReason =
    interaction.status === "rejected"
      ? readNonEmptyString(result.reason)
      : null;
  const error = readNonEmptyString(toolActionResult.errorMessage);
  const resultSummary = readNonEmptyString(toolActionResult.resultSummary);

  if (interaction.status === "rejected") {
    return {
      toolName,
      actionRequestId,
      decision: "rejected",
      executionStatus: "rejected",
      ...(declineReason ? { declineReason } : {}),
      instructions: `the action was declined${declineReason ? `: ${declineReason}` : ""}; do not retry the same call — adjust your approach or mark the task blocked/in_review with the decline reason.`,
    };
  }

  if (interaction.status !== "accepted") return null;
  const executionStatus = readToolActionExecutionStatus(
    toolActionResult.status,
  );
  if (!executionStatus) return null;

  if (executionStatus === "executed") {
    return {
      toolName,
      actionRequestId,
      decision: "accepted",
      executionStatus,
      ...(resultSummary ? { resultSummary } : {}),
      instructions: `the approved ${toolName} action already ran — do not call the tool again; continue with this result.`,
    };
  }

  if (executionStatus === "failed") {
    const failureMessage = error ?? "an unknown error";
    return {
      toolName,
      actionRequestId,
      decision: "accepted",
      executionStatus,
      ...(error ? { error } : {}),
      instructions: `the approved action ran and failed with ${failureMessage}; adjust your approach — a fresh call will open a new approval.`,
    };
  }

  if (executionStatus === "expired") {
    const expirationMessage = error ? `: ${error}` : "";
    return {
      toolName,
      actionRequestId,
      decision: "accepted",
      executionStatus,
      ...(error ? { error } : {}),
      instructions: `the approved ${toolName} action expired before execution${expirationMessage}; if the task still requires it, call the tool again to request a fresh approval.`,
    };
  }

  return {
    toolName,
    actionRequestId,
    decision: "accepted",
    executionStatus,
    instructions: `the approved ${toolName} action is ${executionStatus}; do not call the tool again while this approval is being processed.`,
  };
}

function readSecretProposalContinuationContext(interaction: {
  status: string;
  payload?: unknown;
  result?: unknown;
}) {
  const payload = readObject(interaction.payload);
  const proposal = readObject(payload.secretProposal);
  const proposalId = readNonEmptyString(proposal.proposalId);
  const configPath = readNonEmptyString(proposal.configPath);
  if (!proposalId || !configPath) return null;
  const result = readObject(interaction.result);
  const execution = readObject(result.secretProposal);
  const executionStatus = readNonEmptyString(execution.status);
  const errorCode = readNonEmptyString(execution.errorCode);
  const sourceSecretLabel = readNonEmptyString(proposal.sourceSecretLabel);

  if (interaction.status === "rejected") {
    return {
      proposalId,
      configPath,
      decision: "rejected",
      executionStatus: "rejected",
      instructions:
        "the secret binding proposal was rejected; do not assume the alias exists.",
    };
  }
  if (
    interaction.status !== "accepted" ||
    (executionStatus !== "executed" && executionStatus !== "failed")
  ) {
    return null;
  }
  if (executionStatus === "executed") {
    return {
      proposalId,
      configPath,
      decision: "accepted",
      executionStatus,
      ...(sourceSecretLabel ? { sourceSecretLabel } : {}),
      instructions: `the binding was created at ${configPath}; verify it with GET /api/agents/me/secrets before using it.`,
    };
  }
  return {
    proposalId,
    configPath,
    decision: "accepted",
    executionStatus,
    ...(errorCode ? { errorCode } : {}),
    instructions:
      "the binding was not created; inspect the failure comment and submit a fresh proposal after fixing the cause.",
  };
}

/**
 * Withdraw a pending interaction and tell the agent: cancel a native question
 * run that waits on it, log `issue.thread_interaction_withdrawn`, and queue the
 * assignee's continuation wake. The issue route and the attention close
 * endpoint (PAP-749 plan §2, Rule 6) share this one path. Callers authorize
 * the actor first.
 */
export async function withdrawIssueThreadInteractionAndNotify(input: {
  db: Db;
  heartbeat: ReturnType<typeof heartbeatService>;
  issue: {
    id: string;
    companyId: string;
    assigneeAgentId: string | null;
    status: string;
  };
  interactionId: string;
  body: WithdrawIssueThreadInteraction;
  actor: ReturnType<typeof getActorInfo>;
  /** A person may withdraw a card that outlived its closed task. */
  allowClosedIssueForHuman?: boolean;
  /**
   * Who the card was for, read before the withdraw (PAP-749 plan §6). Omitted:
   * read here. `null`: the caller found no other person.
   */
  handledFor?: AttentionHandledFor | null;
}) {
  const { db, heartbeat, issue, actor } = input;
  const handledFor = input.handledFor !== undefined
    ? input.handledFor
    : await attentionHandledFor(
      db,
      issue.companyId,
      { sourceKind: "issue_thread_interaction", sourceId: input.interactionId },
      actor.actorType === "user" ? actor.actorId : null,
    );
  let nativeRunId: string | null = null;
  const interaction = await issueThreadInteractionService(db).withdrawInteraction(
    issue,
    input.interactionId,
    input.body,
    {
      agentId: actor.agentId,
      runId: actor.runId,
      source: actor.actorSource,
      userId: actor.actorType === "user" ? actor.actorId : null,
    },
    {
      allowClosedIssueForHuman: input.allowClosedIssueForHuman,
      afterResolveInTransaction: async (tx, resolved) => {
        if (resolved.kind !== "ask_user_questions") return;
        nativeRunId = await requestNativeQuestionRunCancellation(
          tx,
          resolved,
          {
            kind: "interaction_withdrawn",
            interactionId: resolved.id,
          },
        );
      },
    },
  );
  if (nativeRunId) {
    try {
      await heartbeat.cancelRun(
        nativeRunId,
        "Question withdrawn while waiting for operator input",
        {
          resultJson: {
            withdrawnInteractionId: interaction.id,
            withdrawnByActorType: actor.actorType,
            withdrawnByActorId: actor.actorId,
          },
        },
      );
    } catch (err) {
      logger.warn(
        { err, runId: nativeRunId, interactionId: interaction.id },
        "native question withdrawal cancellation deferred to recovery sweep",
      );
    }
  }
  await logActivity(db, {
    companyId: issue.companyId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    agentId: actor.agentId,
    runId: actor.runId,
    agentApiKeyId: actor.agentApiKeyId,
    action: "issue.thread_interaction_withdrawn",
    entityType: "issue",
    entityId: issue.id,
    details: {
      interactionId: interaction.id,
      interactionKind: interaction.kind,
      interactionStatus: interaction.status,
      reason:
        interaction.result && "reason" in interaction.result
          ? (interaction.result.reason ?? null)
          : null,
      ...attentionHandledDetails(handledFor, "withdrawn", {
        reason: interaction.result && "reason" in interaction.result ? interaction.result.reason : null,
      }),
    },
  });

  if (actor.agentId !== issue.assigneeAgentId) {
    await queueResolvedInteractionContinuationWakeup({
      db,
      heartbeat,
      issue,
      interaction,
      actor,
      source: "issue.interaction.withdraw",
    });
  }
  return interaction;
}

const REQUEST_ITEM_VERDICTS_WAKE_COALESCE_WINDOW_MS = 2_000;

export function buildRequestItemVerdictsWakeIdempotencyKey(args: {
  issueId: string;
  interactionId: string;
  at?: Date;
}) {
  const now = args.at ?? new Date();
  const bucket = Math.floor(
    now.getTime() / REQUEST_ITEM_VERDICTS_WAKE_COALESCE_WINDOW_MS,
  );
  return `request_item_verdicts:${args.issueId}:${args.interactionId}:${bucket}`;
}

export async function queueResolvedInteractionContinuationWakeup(input: {
  db: Db;
  heartbeat: ReturnType<typeof heartbeatService>;
  issue: {
    id: string;
    companyId: string;
    assigneeAgentId: string | null;
    status: string;
  };
  interaction: {
    id: string;
    kind: string;
    status: string;
    continuationPolicy: string;
    sourceCommentId?: string | null;
    sourceRunId?: string | null;
    payload?: unknown;
    result?: unknown;
  };
  actor: { actorType: "user" | "agent"; actorId: string };
  source: string;
  forceFreshSession?: boolean;
  workspaceRefreshReason?: string | null;
  newlyResolvedItemIds?: string[];
  idempotencyKey?: string | null;
}) {
  if (!input.issue.assigneeAgentId || isClosedIssueStatus(input.issue.status))
    return;

  const reviewPathLost =
    input.issue.status === "in_review" &&
    (await issueService(input.db)
      .listReviewAttention(input.issue.companyId, [input.issue])
      .then((attention) => attention.get(input.issue.id)?.state === "stalled")
      .catch((err) => {
        logger.warn(
          { err, issueId: input.issue.id, interactionId: input.interaction.id },
          "failed to classify review path after issue interaction resolution",
        );
        return false;
      }));
  const continuationPolicyAllowsWake =
    input.interaction.continuationPolicy === "wake_assignee" ||
    (input.interaction.continuationPolicy === "wake_assignee_on_accept" &&
      // Question interactions resolve as `answered`, not `accepted`. An
      // authoritative answer is the positive resolution that this policy is
      // waiting for, just as acceptance is for confirmation interactions.
      (input.interaction.status === "accepted" ||
        input.interaction.status === "answered"));
  const rejectedPlanNeedsRevision =
    input.interaction.status === "rejected" &&
    input.interaction.kind === "request_confirmation" &&
    readPlanConfirmationTargetForIssue(
      input.interaction.payload,
      input.issue.id,
    ) !== null;
  // A plan confirmation presents rejection as "Request changes". That action
  // is incomplete unless the plan author receives the requested revisions,
  // even when an adapter/model selected the accept-only continuation policy.
  // Keep this as a resolution-time invariant so existing pending interactions
  // and future providers receive the same behavior.
  if (
    !continuationPolicyAllowsWake &&
    !rejectedPlanNeedsRevision &&
    !reviewPathLost
  )
    return;
  if (input.interaction.status === "expired" && !reviewPathLost) return;
  // A normal interaction continuation is itself the durable recovery path.
  // Do not contaminate that wake with the fallback "review path lost"
  // instruction merely because the just-consumed interaction now appears
  // stalled before its continuation has had a chance to run.
  const reviewPathContext =
    reviewPathLost &&
    !continuationPolicyAllowsWake &&
    !rejectedPlanNeedsRevision
      ? {
          reviewPathLost: true,
          reviewPathConsumedRef: input.interaction.id,
          reviewPathInstruction: REVIEW_PATH_RECOVERY_INSTRUCTION,
        }
      : null;

  const forceFreshSession = input.forceFreshSession === true;
  const workspaceRefreshReason = readNonEmptyString(
    input.workspaceRefreshReason,
  );
  const planTarget = readPlanConfirmationTargetForIssue(
    input.interaction.payload,
    input.issue.id,
  );
  const interactionResult = readConfirmationResultForWake(
    input.interaction.result,
  );
  const nativeCompletionReview = readNativeCompletionReviewForWake({
    payload: input.interaction.payload,
    result: input.interaction.result,
    status: input.interaction.status,
  });
  const checkboxSelection = readCheckboxSelectionForWake(input.interaction);
  const toolAction = readToolActionContinuationContext(input.interaction);
  const secretProposal = readSecretProposalContinuationContext(
    input.interaction,
  );
  const newlyResolvedItemIds =
    input.newlyResolvedItemIds?.filter((value) => value.length > 0) ?? [];
  const itemVerdicts =
    newlyResolvedItemIds.length > 0
      ? {
          newlyResolvedItemIds,
          coalesceWindowMs: REQUEST_ITEM_VERDICTS_WAKE_COALESCE_WINDOW_MS,
        }
      : null;
  const planReviewInteraction =
    planTarget && input.interaction.kind === "request_confirmation"
      ? {
          id: input.interaction.id,
          kind: input.interaction.kind,
          status: input.interaction.status,
          target: planTarget,
          acceptedTargetRevision:
            input.interaction.status === "accepted" ? planTarget : null,
          result: interactionResult,
        }
      : null;
  const genericRejectionReason =
    !planReviewInteraction &&
    !nativeCompletionReview &&
    input.interaction.status === "rejected" &&
    (input.interaction.kind === "request_confirmation" ||
      input.interaction.kind === "request_checkbox_confirmation")
      ? readNonEmptyString(readObject(input.interaction.result).reason)
      : null;
  const rejectionAgentMessage = genericRejectionReason
    ? {
        text: genericRejectionReason,
        source: "interaction_rejection",
        sessionId: input.interaction.id,
      }
    : null;
  const externalPromptPublications = await input.db
    .select({
      endpointId: chatPublications.endpointId,
      idempotencyKey: chatPublications.idempotencyKey,
      payload: chatPublications.payload,
    })
    .from(chatPublications)
    .where(
      and(
        eq(chatPublications.companyId, input.issue.companyId),
        eq(chatPublications.issueId, input.issue.id),
        eq(
          sql<string>`${chatPublications.payload}->>'interactionId'`,
          input.interaction.id,
        ),
      ),
    );
  const hasExternalPromptBinding = externalPromptPublications.some(
    (publication) =>
      publication.idempotencyKey ===
      `interaction:${input.interaction.id}:${publication.endpointId}`,
  );
  await input.heartbeat
    .wakeup(input.issue.assigneeAgentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: {
        issueId: input.issue.id,
        interactionId: input.interaction.id,
        interactionKind: input.interaction.kind,
        interactionStatus: input.interaction.status,
        sourceCommentId: input.interaction.sourceCommentId ?? null,
        sourceRunId: input.interaction.sourceRunId ?? null,
        ...(planReviewInteraction ? { planReviewInteraction } : {}),
        ...(nativeCompletionReview ? { nativeCompletionReview } : {}),
        ...(checkboxSelection ? { checkboxSelection } : {}),
        ...(toolAction ? { toolAction } : {}),
        ...(secretProposal ? { secretProposal } : {}),
        ...(itemVerdicts ? { itemVerdicts, newlyResolvedItemIds } : {}),
        ...(rejectionAgentMessage
          ? { paperclipAgentMessage: rejectionAgentMessage }
          : {}),
        ...(reviewPathContext ?? {}),
        mutation: "interaction",
      },
      idempotencyKey:
        input.idempotencyKey ??
        `interaction:${input.interaction.id}:${input.interaction.status}`,
      allowRunCoalescing: !hasExternalPromptBinding,
      requestedByActorType: input.actor.actorType,
      requestedByActorId: input.actor.actorId,
      contextSnapshot: {
        issueId: input.issue.id,
        taskId: input.issue.id,
        interactionId: input.interaction.id,
        interactionKind: input.interaction.kind,
        interactionStatus: input.interaction.status,
        sourceCommentId: input.interaction.sourceCommentId ?? null,
        sourceRunId: input.interaction.sourceRunId ?? null,
        ...(planReviewInteraction ? { planReviewInteraction } : {}),
        ...(nativeCompletionReview ? { nativeCompletionReview } : {}),
        ...(checkboxSelection ? { checkboxSelection } : {}),
        ...(toolAction ? { toolAction } : {}),
        ...(secretProposal ? { secretProposal } : {}),
        ...(itemVerdicts ? { itemVerdicts, newlyResolvedItemIds } : {}),
        ...(rejectionAgentMessage
          ? { paperclipAgentMessage: rejectionAgentMessage }
          : {}),
        ...(reviewPathContext ?? {}),
        wakeReason: "issue_commented",
        source: input.source,
        ...(forceFreshSession ? { forceFreshSession: true } : {}),
        ...(workspaceRefreshReason ? { workspaceRefreshReason } : {}),
      },
    })
    .catch((err) =>
      logger.warn(
        {
          err,
          issueId: input.issue.id,
          interactionId: input.interaction.id,
          agentId: input.issue.assigneeAgentId,
        },
        "failed to wake assignee on issue interaction resolution",
      ),
    );
}

function readCheckboxSelectionForWake(input: {
  kind: string;
  payload?: unknown;
  result?: unknown;
}) {
  if (input.kind !== "request_checkbox_confirmation") return null;
  const result = readObject(input.result);
  if (result.outcome !== "accepted") return null;
  const selectedOptionIds = Array.isArray(result.selectedOptionIds)
    ? result.selectedOptionIds.filter(
        (value): value is string =>
          typeof value === "string" && value.length > 0,
      )
    : [];
  const payload = readObject(input.payload);
  const options = Array.isArray(payload.options)
    ? payload.options
        .map((value) => {
          const option = readObject(value);
          const id = readNonEmptyString(option.id);
          if (!id) return null;
          return {
            id,
            label: readNonEmptyString(option.label) ?? id,
            description: readNonEmptyString(option.description),
          };
        })
        .filter(
          (
            value,
          ): value is {
            id: string;
            label: string;
            description: string | null;
          } => Boolean(value),
        )
    : [];
  const optionById = new Map(options.map((option) => [option.id, option]));

  return {
    prompt: readNonEmptyString(payload.prompt),
    selectedOptionIds,
    selectedOptions: selectedOptionIds.map(
      (id) => optionById.get(id) ?? { id, label: id, description: null },
    ),
  };
}

export function diffExecutionParticipants(
  previousPolicy: NormalizedExecutionPolicy | null,
  nextPolicy: NormalizedExecutionPolicy | null,
  stageType: NormalizedExecutionPolicy["stages"][number]["type"],
) {
  const previousParticipants = summarizeExecutionParticipants(
    previousPolicy,
    stageType,
  );
  const nextParticipants = summarizeExecutionParticipants(
    nextPolicy,
    stageType,
  );
  const previousByKey = new Map(
    previousParticipants.map((participant) => [
      activityExecutionParticipantKey(participant),
      participant,
    ]),
  );
  const nextByKey = new Map(
    nextParticipants.map((participant) => [
      activityExecutionParticipantKey(participant),
      participant,
    ]),
  );

  return {
    participants: nextParticipants,
    addedParticipants: nextParticipants.filter(
      (participant) =>
        !previousByKey.has(activityExecutionParticipantKey(participant)),
    ),
    removedParticipants: previousParticipants.filter(
      (participant) =>
        !nextByKey.has(activityExecutionParticipantKey(participant)),
    ),
  };
}

export function buildExecutionStageWakeup(input: {
  issueId: string;
  previousState: ParsedExecutionState | null;
  nextState: ParsedExecutionState | null;
  interruptedRunId: string | null;
  requestedByActorType: "user" | "agent";
  requestedByActorId: string;
}) {
  const { issueId, previousState, nextState, interruptedRunId } = input;
  if (!nextState) return null;

  if (nextState.status === "pending") {
    const agentId =
      nextState.currentParticipant?.type === "agent"
        ? (nextState.currentParticipant.agentId ?? null)
        : null;
    const stageChanged =
      previousState?.status !== "pending" ||
      previousState?.currentStageId !== nextState.currentStageId ||
      !executionPrincipalsEqual(
        previousState?.currentParticipant ?? null,
        nextState.currentParticipant ?? null,
      );
    if (!agentId || !stageChanged) return null;

    const reason =
      nextState.currentStageType === "approval"
        ? "execution_approval_requested"
        : "execution_review_requested";
    const executionStage = buildExecutionStageWakeContext({
      state: nextState,
      wakeRole:
        nextState.currentStageType === "approval" ? "approver" : "reviewer",
      allowedActions: ["approve", "request_changes"],
    });

    return {
      agentId,
      wakeup: {
        source: "assignment" as const,
        triggerDetail: "system" as const,
        reason,
        payload: {
          issueId,
          mutation: "update",
          executionStage,
          ...(interruptedRunId ? { interruptedRunId } : {}),
        },
        requestedByActorType: input.requestedByActorType,
        requestedByActorId: input.requestedByActorId,
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: reason,
          source: "issue.execution_stage",
          executionStage,
          ...(interruptedRunId ? { interruptedRunId } : {}),
        },
      },
    };
  }

  if (nextState.status === "changes_requested") {
    const agentId =
      nextState.returnAssignee?.type === "agent"
        ? (nextState.returnAssignee.agentId ?? null)
        : null;
    const becameChangesRequested =
      previousState?.status !== "changes_requested" ||
      previousState?.lastDecisionId !== nextState.lastDecisionId ||
      !executionPrincipalsEqual(
        previousState?.returnAssignee ?? null,
        nextState.returnAssignee ?? null,
      );
    if (!agentId || !becameChangesRequested) return null;

    const executionStage = buildExecutionStageWakeContext({
      state: nextState,
      wakeRole: "executor",
      allowedActions: ["address_changes", "resubmit"],
    });

    return {
      agentId,
      wakeup: {
        source: "assignment" as const,
        triggerDetail: "system" as const,
        reason: "execution_changes_requested",
        payload: {
          issueId,
          mutation: "update",
          executionStage,
          ...(interruptedRunId ? { interruptedRunId } : {}),
        },
        requestedByActorType: input.requestedByActorType,
        requestedByActorId: input.requestedByActorId,
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "execution_changes_requested",
          source: "issue.execution_stage",
          executionStage,
          ...(interruptedRunId ? { interruptedRunId } : {}),
        },
      },
    };
  }

  return null;
}

export class AutoApprovalIssueMissingError extends Error {
  constructor() {
    super("Issue not found during auto-approval transaction");
    this.name = "AutoApprovalIssueMissingError";
  }
}
