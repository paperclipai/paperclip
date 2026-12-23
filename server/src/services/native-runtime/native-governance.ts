import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { approvals, heartbeatRuns, issueApprovals, issueComments, issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import { activeIssueInteractionCondition, governedActionPayloadSql, ordinaryQuestionCondition } from "../issue-question-context.js";
import { isConversation } from "../agent-conversations.js";
import { columnPlaceholder, preparedStatement } from "../prepared-statements.js";
import { readNativeBoardResponseWaitOrigin } from "./native-board-response-wait.js";
import type { NativeGovernanceGate } from "./status-arbiter.js";

/** Cards that hold a task for access but leave the turn's written reply as its answer. */
const CONNECTION_CARD_KINDS = ["connection_intent"] as const;

const pendingNativeInteractionCreatedByRunStatement = preparedStatement((db: Db) =>
  db
    .select({ id: issueThreadInteractions.id })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.companyId, columnPlaceholder("companyId", issueThreadInteractions.companyId)),
        eq(issueThreadInteractions.issueId, columnPlaceholder("issueId", issueThreadInteractions.issueId)),
        eq(issueThreadInteractions.status, "pending"),
        eq(issueThreadInteractions.sourceRunId, columnPlaceholder("runId", issueThreadInteractions.sourceRunId)),
        // A connection card asks for access alongside the reply; it never replaces it.
        notInArray(issueThreadInteractions.kind, [...CONNECTION_CARD_KINDS]),
        // sourceRunId = runId already satisfies the conversation prior-turn check,
        // and kind <> 'connection_intent' makes the responsibleUser check a no-op.
        activeIssueInteractionCondition({ runId: null, conversationMode: false }),
      ),
    )
    .limit(1)
    .prepare("pending_native_interaction_created_by_run"),
);

const pendingNativeInteractionAnyStatement = preparedStatement((db: Db) => {
  const runIdParam = columnPlaceholder("runId", issueThreadInteractions.sourceRunId);
  const responsibleUser = sql`(select ${heartbeatRuns.responsibleUserId} from ${heartbeatRuns}
    where ${heartbeatRuns.id} = ${columnPlaceholder("runId", heartbeatRuns.id)}
      and ${heartbeatRuns.companyId} = ${issueThreadInteractions.companyId})`;
  return db
    .select({ id: issueThreadInteractions.id })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.companyId, columnPlaceholder("companyId", issueThreadInteractions.companyId)),
        eq(issueThreadInteractions.issueId, columnPlaceholder("issueId", issueThreadInteractions.issueId)),
        eq(issueThreadInteractions.status, "pending"),
        activeIssueInteractionCondition({ responsibleUser, conversationMode: false }),
        // Preserve Agent Chat's prior-turn exception lazily so issues with zero
        // pending interactions never query the issues table.
        sql`(
          ${issueThreadInteractions.sourceRunId} is not distinct from ${runIdParam}
          or not (
            ${ordinaryQuestionCondition()}
            or (${issueThreadInteractions.kind} in ('request_confirmation', 'request_checkbox_confirmation')
              and ${issueThreadInteractions.effectiveResolverPolicy} = 'anyone'
              and not (${governedActionPayloadSql()}))
          )
          or not exists (
            select 1 from ${issues}
            where ${issues.id} = ${issueThreadInteractions.issueId}
              and ${issues.companyId} = ${issueThreadInteractions.companyId}
              and ${issues.conversationAgentId} is not null
              and nullif(${issues.conversationUserId}, '') is not null
          )
        )`,
      ),
    )
    .limit(1)
    .prepare("pending_native_interaction_any");
});

const pendingNativeGovernanceApprovalStatement = preparedStatement((db: Db) =>
  db
    .select({ id: approvals.id })
    .from(issueApprovals)
    .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
    .where(
      and(
        eq(issueApprovals.companyId, columnPlaceholder("companyId", issueApprovals.companyId)),
        eq(issueApprovals.issueId, columnPlaceholder("issueId", issueApprovals.issueId)),
        eq(approvals.companyId, columnPlaceholder("companyId", approvals.companyId)),
        inArray(approvals.status, ["pending", "revision_requested"]),
      ),
    )
    .limit(1)
    .prepare("pending_native_governance_approval"),
);

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}


export async function lockNativeGovernanceSources(input: { db: Db; companyId: string; issueId: string }): Promise<void> {
  const interactions = await input.db.select({ kind: issueThreadInteractions.kind }).from(issueThreadInteractions)
    .where(and(eq(issueThreadInteractions.companyId, input.companyId), eq(issueThreadInteractions.issueId, input.issueId)))
    .for("share", { noWait: true });
  if (interactions.some(interaction => interaction.kind === "ask_user_questions")) {
    await input.db.select({ id: issueComments.id }).from(issueComments)
      .where(and(eq(issueComments.companyId, input.companyId), eq(issueComments.issueId, input.issueId)))
      .for("share", { noWait: true });
  }
  await input.db.select({ id: approvals.id }).from(issueApprovals)
    .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
    .where(and(eq(issueApprovals.companyId, input.companyId), eq(issueApprovals.issueId, input.issueId),
      eq(approvals.companyId, input.companyId))).for("share", { noWait: true });
}

/** The pending thread interaction (question or confirmation card) that gates this run, if any. */
async function pendingNativeInteraction(input: {
  db: Db;
  companyId: string;
  issueId: string;
  runId: string;
  ignoredInteractionIds?: string[];
  /**
   * Only a question or confirmation card this run created; any other card,
   * including this run's own connection card, can hold the task but not present the turn.
   */
  createdByRun?: boolean;
}): Promise<{ id: string } | null> {
  if (!input.ignoredInteractionIds?.length) {
    const stmt = input.createdByRun
      ? pendingNativeInteractionCreatedByRunStatement(input.db)
      : pendingNativeInteractionAnyStatement(input.db);
    return stmt
      .execute({ companyId: input.companyId, issueId: input.issueId, runId: input.runId })
      .then((rows) => rows[0] ?? null);
  }
  const conversationMode = input.createdByRun
    ? false
    : isConversation(
        await input.db
          .select({ conversationAgentId: issues.conversationAgentId, conversationUserId: issues.conversationUserId })
          .from(issues)
          .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)))
          .then((rows) => rows[0]),
      );
  return input.db
    .select({ id: issueThreadInteractions.id })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.companyId, input.companyId),
        eq(issueThreadInteractions.issueId, input.issueId),
        eq(issueThreadInteractions.status, "pending"),
        notInArray(issueThreadInteractions.id, input.ignoredInteractionIds),
        ...(input.createdByRun ? [
          eq(issueThreadInteractions.sourceRunId, input.runId),
          // A connection card asks for access alongside the reply; it never replaces it.
          notInArray(issueThreadInteractions.kind, [...CONNECTION_CARD_KINDS]),
        ] : []),
        activeIssueInteractionCondition({
          runId: input.createdByRun ? null : input.runId,
          conversationMode,
        }),
      ),
    )
    .limit(1)
    .then((rows) => rows[0] ?? null);
}

export async function pendingNativeGovernance(input: {
  db: Db;
  companyId: string;
  issueId: string;
  runId: string;
  executionState: Record<string, unknown> | null;
  ignoredInteractionIds?: string[];
}): Promise<NativeGovernanceGate | null> {
  // Execution policy is issue-owned state and takes priority over the two
  // durable review surfaces. Completion must mediate all three authorities.
  if (record(input.executionState).status === "pending") {
    return { kind: "execution_stage", id: input.runId };
  }
  const [pendingInteraction, pendingApproval] = await Promise.all([
    pendingNativeInteraction(input),
    pendingNativeGovernanceApprovalStatement(input.db)
      .execute({ companyId: input.companyId, issueId: input.issueId })
      .then((rows) => rows[0] ?? null),
  ]);
  if (pendingInteraction)
    return { kind: "interaction", id: pendingInteraction.id };
  if (pendingApproval) return { kind: "approval", id: pendingApproval.id };
  return null;
}


/**
 * A committed conversation turn has answered the person, whatever status its
 * task keeps. An approval, an execution stage or a card the run did not create
 * (an earlier turn's, or one the board addressed to someone else) can hold the
 * task, but none presents that answer in the conversation. Only a pending
 * question or confirmation card this run created is the turn's visible response.
 */
export async function conversationTurnAnswered(input: {
  db: Db;
  companyId: string;
  issueId: string;
  runId: string;
}): Promise<boolean> {
  // Check cards on their own: an execution stage outranks a card as the
  // status gate, but it does not present the turn.
  return !(await pendingNativeInteraction({ ...input, createdByRun: true }));
}

/**
 * The one rule for whether a successful conversation turn's prose is its
 * answer. Live run completion and background presentation recovery both use
 * it, so a restart between the status commit and the live presentation
 * presents the same reply the live path would have.
 */
export async function conversationTurnPresentsAnswer(input: {
  db: Db;
  companyId: string;
  issueId: string;
  runId: string;
  finalizationPhase: unknown;
  finalizationReasonCode: unknown;
}): Promise<boolean> {
  if (input.finalizationReasonCode === "conversation_turn_finished") return true;
  // A turn left waiting on an approval, an execution stage or a blocker still
  // answered the person. Only its own question card presents it instead.
  return input.finalizationPhase === "committed" && await conversationTurnAnswered(input);
}

/**
 * The one rule for whether a committed Board comment response-wait turn on an
 * ordinary task presents its written answer. A run woken by a user comment
 * that yields `response_wake` still answered the person unless this run itself
 * created a pending question or confirmation card to present the turn.
 */
export async function boardResponseWaitPresentsAnswer(input: {
  db: Db;
  companyId: string;
  issueId: string;
  runId: string;
  agentId: string;
  finalizationPhase: unknown;
  finalizationReasonCode: unknown;
}): Promise<boolean> {
  if (input.finalizationPhase !== "committed") return false;
  if (
    input.finalizationReasonCode !== "board_response_waiting" &&
    input.finalizationReasonCode !== "board_response_wait_superseded" &&
    input.finalizationReasonCode !== "governed_response_waiting" &&
    input.finalizationReasonCode !== "durable_dependency_blocker_bound"
  ) {
    return false;
  }
  if (!(await conversationTurnAnswered(input))) return false;
  if (
    input.finalizationReasonCode === "governed_response_waiting" ||
    input.finalizationReasonCode === "durable_dependency_blocker_bound"
  ) {
    return Boolean(
      await readNativeBoardResponseWaitOrigin(input.db, {
        companyId: input.companyId,
        issueId: input.issueId,
        runId: input.runId,
        agentId: input.agentId,
      }),
    );
  }
  return true;
}
