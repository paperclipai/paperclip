import { NativeDeliverableEvidenceError, validateNativeDeliverableEvidence } from "./native-deliverable-feedback.js";
import { readRequiredQualityReview } from "../required-quality-review.js";
import { completionReviewStageEntry } from "../issue-execution-policy.js";
import { hasNativeWorkspaceFinalizationOwner } from "./native-workspace-finalization-recovery-state.js";
import { and, desc, eq, gt, or, sql } from "drizzle-orm";
import { agentWakeupRequests, completionContracts, heartbeatRuns, issueComments, issueWorkProducts, issues, nativeRunFinalizations, nativeRunResults,
  statusDecisions, workAssessments, workspaceOperations, type Db } from "@paperclipai/db";
import { issueService } from "../issues.js";
import { decisionHasRetiredAutomaticReview } from "./automatic-completion-reviews.js";
import { classifyNativeEvidence } from "./evidence-classifier.js";
import { hasPendingNativeChildCompletion } from "./native-child-completion-delivery.js";
import { resolveNativeReconciliationStatus, type NativeReconciliationFacts } from "./native-reconciliation-status.js";
import { pendingNativeGovernance, resolveNativeFinalizerStatus } from "./native-run-finalizer.js";
import { gateDoneOnConfiguredReview, NATIVE_STATUS_ARBITER_POLICY_VERSION, supersedeStaleOwnerCompletion, type NativeAuthoritativeIssueStatus, type NativeStatusDecision } from "./status-arbiter.js";
import { commitNativeStatusDecision, NativeStatusRaceError } from "./status-decision-committer.js";
import { recordNativeWorkAssessment } from "./work-assessments.js";
import { readPreservedNativeResultFinalization } from "./preserved-native-result-finalization.js";
import { isNativeWorkspaceFinalizationDeferral } from "./native-workspace-finalization-state.js";

// Later chat admissions and replies advance the shared issue's status/version.
export function answeredConversationStatusCondition() {
  const replyId = sql`${heartbeatRuns.resultJson} #>> '{presentationDecision,commentId}'`;
  return sql<boolean>`coalesce(
    ${nativeRunFinalizations.phase} = 'committed' and ${heartbeatRuns.status} = 'succeeded'
    and ${issues.conversationAgentId} = ${heartbeatRuns.agentId} and ${issues.conversationUserId} = ${heartbeatRuns.responsibleUserId}
    and ((${issues.status} = 'in_progress' and ${issues.conversationState} = 'active')
      or (${issues.status} = 'in_review' and ${issues.conversationState} = 'waiting'))
    and ${workAssessments.priorIssueStatus} in ('in_progress', 'in_review')
    and ${workAssessments.priorDecisionId} is not distinct from ${issues.lastStatusDecisionId}
    and ${statusDecisions.applicationState} = 'applied' and ${statusDecisions.decisionJson}->>'statusAction' = 'preserve'
    and (${statusDecisions.reasonCode} = 'conversation_turn_finished' or
      (${statusDecisions.reasonCode} = 'prior_status_terminal_preserved' and exists (
        select 1 from ${statusDecisions} finished
        where finished.company_id = ${heartbeatRuns.companyId} and finished.issue_id = ${issues.id}
          and finished.run_id = ${heartbeatRuns.id} and finished.reason_code = 'conversation_turn_finished'
          and finished.application_state = 'applied' and finished.decision_json->>'statusAction' = 'preserve')))
    and exists (select 1 from ${issueComments} reply
      where reply.id = case when ${replyId} ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then (${replyId})::uuid end
        and reply.company_id = ${heartbeatRuns.companyId} and reply.issue_id = ${issues.id} and reply.created_by_run_id = ${heartbeatRuns.id}
        and reply.author_agent_id = ${issues.conversationAgentId} and reply.origin = 'comment' and reply.deleted_at is null),
    false)`;
}

export type NativeStatusReassessmentSource = {
  runId: string; companyId: string; agentId: string; issueId: string;
  issueStatus: string; issueStatusVersion: number; issueDecisionId: string | null;
  coordinatorPhase: string; assessmentId: string; decisionId: string | null;
  nativeStatusWakeIntentId: unknown;
  answeredConversationStatus?: boolean;
};

type Outcome = { kind: "unchanged" | "superseded" } | { kind: "deferred"; retry?: boolean } | {
  kind: "committed";
  result: { runId: string; phase: "committed"; reconciliationAction: string | null;
    decisionId: string; reconciliationDecision: NativeStatusDecision };
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function isSupersededSource(
  row: NativeStatusReassessmentSource,
  decision: Record<string, unknown>,
  priorDecisionId: string | null | undefined,
): boolean {
  return row.coordinatorPhase === "committed"
    && row.decisionId !== null
    && row.issueDecisionId !== null
    && row.issueDecisionId !== row.decisionId
    && !(
      decision.statusAction === "preserve"
      && priorDecisionId === row.issueDecisionId
    );
}



export async function nativeStatusReassessmentSourceIsSuperseded(
  db: Db,
  row: NativeStatusReassessmentSource,
): Promise<boolean> {
  if (row.coordinatorPhase !== "committed" || row.decisionId === null
    || row.issueDecisionId === null || row.issueDecisionId === row.decisionId) return false;
  const [decision] = await db.select({ decisionJson: statusDecisions.decisionJson })
    .from(statusDecisions).where(and(eq(statusDecisions.id, row.decisionId),
      eq(statusDecisions.companyId, row.companyId), eq(statusDecisions.issueId, row.issueId))).limit(1);
  if (!decision) throw new Error("native_committed_decision_missing");
  const [assessment] = await db.select({ priorDecisionId: workAssessments.priorDecisionId })
    .from(workAssessments).where(and(eq(workAssessments.id, row.assessmentId),
      eq(workAssessments.companyId, row.companyId), eq(workAssessments.issueId, row.issueId))).limit(1);
  return isSupersededSource(row, record(decision.decisionJson), assessment?.priorDecisionId);
}

export async function reassessNativeStatusFromSource(
  db: Db,
  row: NativeStatusReassessmentSource,
  options: { onlyWhenDue?: boolean } = {},
): Promise<Outcome> {
  const assessment = await db.select({
    id: workAssessments.id,
    contractId: workAssessments.contractId,
    resultId: workAssessments.resultId,
    policyVersion: workAssessments.policyVersion,
    priorIssueStatus: workAssessments.priorIssueStatus,
    priorStatusVersion: workAssessments.priorStatusVersion,
    priorDecisionId: workAssessments.priorDecisionId,
    assessmentJson: workAssessments.assessmentJson,
    createdAt: workAssessments.createdAt,
  }).from(workAssessments).where(and(
    eq(workAssessments.id, row.assessmentId),
    eq(workAssessments.companyId, row.companyId),
    eq(workAssessments.issueId, row.issueId),
  )).limit(1).then((entries) => entries[0] ?? null);
  const changedEvidence = assessment
    ? await db.select({ id: issueWorkProducts.id }).from(issueWorkProducts).where(and(
        eq(issueWorkProducts.companyId, row.companyId),
        eq(issueWorkProducts.issueId, row.issueId),
        or(
          gt(issueWorkProducts.createdAt, assessment.createdAt),
          gt(issueWorkProducts.updatedAt, assessment.createdAt),
        ),
      )).limit(1).then((entries) => entries[0] ?? null)
    : null;
  const currentDecision = row.decisionId
    ? await db.select().from(statusDecisions).where(and(
        eq(statusDecisions.id, row.decisionId),
        eq(statusDecisions.companyId, row.companyId),
        eq(statusDecisions.issueId, row.issueId),
      )).limit(1).then((entries) => entries[0] ?? null)
    : null;
  const currentDecisionJson = record(currentDecision?.decisionJson);
  if (row.coordinatorPhase === "committed" && row.decisionId && !currentDecision) {
    throw new Error("native_committed_decision_missing");
  }
  if (row.coordinatorPhase !== "committed") {
    if (isNativeWorkspaceFinalizationDeferral({
      coordinatorPhase: row.coordinatorPhase,
      decisionReasonCode: currentDecision?.reasonCode,
    })) {
      return { kind: "unchanged" };
    }
    const [coordinator] = await db.select({
      phase: nativeRunFinalizations.phase,
      failureCode: nativeRunFinalizations.failureCode,
    })
      .from(nativeRunFinalizations)
      .where(and(
        eq(nativeRunFinalizations.runId, row.runId),
        eq(nativeRunFinalizations.companyId, row.companyId),
        eq(nativeRunFinalizations.issueId, row.issueId),
      ))
      .limit(1);
    if (coordinator && isNativeWorkspaceFinalizationDeferral({
      coordinatorPhase: coordinator.phase,
      failureCode: coordinator.failureCode,
      decisionReasonCode: currentDecision?.reasonCode,
    })) {
      return { kind: "unchanged" };
    }
  }
  if (isSupersededSource(row, currentDecisionJson, assessment?.priorDecisionId)) return { kind: "superseded" };
  const persistedProjectedVersion = Number(currentDecisionJson.projectedStatusVersion);
  const expectedProjectedVersion = currentDecision
    ? Number.isFinite(persistedProjectedVersion)
      ? persistedProjectedVersion
      : Number(currentDecision.decisionVersion) - (currentDecisionJson.statusAction === "preserve" ? 1 : 0)
    : null;
  const issueMatchesCurrentDecision = !!assessment
    && !!currentDecision
    && row.issueDecisionId === row.decisionId
    && currentDecision.assessmentId === assessment.id
    && currentDecision.toStatus === row.issueStatus
    && expectedProjectedVersion === Number(row.issueStatusVersion);
  const authoritativeStatusChanged = !!assessment && !issueMatchesCurrentDecision && (
    assessment.priorIssueStatus !== row.issueStatus
    || Number(assessment.priorStatusVersion) !== Number(row.issueStatusVersion)
  );
  if (authoritativeStatusChanged && row.answeredConversationStatus && !changedEvidence) return { kind: "unchanged" };
  if (authoritativeStatusChanged && row.coordinatorPhase !== "committed") {
    const preserved = await readPreservedNativeResultFinalization(db, row);
    if (preserved?.statusRestoration === "owned" && preserved.resultId === assessment.resultId
      && preserved.contractId === assessment.contractId) return { kind: "unchanged" };
  }
  const retiredAutomaticReview = issueMatchesCurrentDecision && currentDecision
    ? await decisionHasRetiredAutomaticReview(db, currentDecision) : false;
  let reassessment = null;
  let resultRow = null;
  let contractRow = null;
  if (assessment && (authoritativeStatusChanged || changedEvidence || retiredAutomaticReview)) {
    [resultRow, contractRow] = await Promise.all([
      db.select().from(nativeRunResults).where(and(
        eq(nativeRunResults.id, assessment.resultId),
        eq(nativeRunResults.companyId, row.companyId),
        eq(nativeRunResults.issueId, row.issueId),
        eq(nativeRunResults.runId, row.runId),
      )).limit(1).then((entries) => entries[0] ?? null),
      db.select().from(completionContracts).where(and(
        eq(completionContracts.id, assessment.contractId),
        eq(completionContracts.companyId, row.companyId),
        eq(completionContracts.issueId, row.issueId),
      )).limit(1).then((entries) => entries[0] ?? null),
    ]);
    if (!resultRow || !contractRow) throw new Error("native_reconciliation_evidence_binding_missing");
    reassessment = await classifyNativeEvidence({
      db,
      companyId: row.companyId,
      issueId: row.issueId,
      runId: row.runId,
      contract: record(contractRow.contractJson),
      result: record(record(resultRow.resultJson).result),
    });
  }
  const previousAssessment = record(assessment?.assessmentJson);
  const newEvidenceSatisfiesContract = !!changedEvidence
    && previousAssessment.allCriteriaSatisfied !== true
    && reassessment?.allCriteriaSatisfied === true
    && reassessment.verificationPassed === true;
  const facts: NativeReconciliationFacts = authoritativeStatusChanged
    ? { authoritativeStatusChanged: true }
    : newEvidenceSatisfiesContract
      ? { newEvidenceSatisfiesContract: true }
      : {};
  if (Object.keys(facts).length > 0 || retiredAutomaticReview) {
    if (!assessment || !reassessment || !resultRow || !contractRow) {
      throw new Error("native_reconciliation_reassessment_missing");
    }
    const currentIssue = await db.select().from(issues)
      .where(and(eq(issues.id, row.issueId), eq(issues.companyId, row.companyId))).then((entries) => entries[0]);
    const readiness = retiredAutomaticReview ? await issueService(db).getDependencyReadiness(row.issueId, db) : null;
    const currentRun = retiredAutomaticReview ? await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, row.runId)).then((entries) => entries[0]) : null;
    const latestContract = retiredAutomaticReview ? await db.select({ id: completionContracts.id }).from(completionContracts)
      .where(and(eq(completionContracts.companyId, row.companyId), eq(completionContracts.issueId, row.issueId)))
      .orderBy(desc(completionContracts.revision)).limit(1).then((entries) => entries[0]) : null;
    if (retiredAutomaticReview && (!currentIssue || currentRun?.status !== "succeeded"
      || (options.onlyWhenDue && hasNativeWorkspaceFinalizationOwner(currentRun.runnerProfileJson))
      || latestContract?.id !== contractRow.id
      || (currentIssue.executionRunId && currentIssue.executionRunId !== row.runId))) return { kind: "deferred" };
    const reviewBarrier = retiredAutomaticReview ? await db.select({ status: workspaceOperations.status })
      .from(workspaceOperations).where(and(eq(workspaceOperations.companyId, row.companyId),
        eq(workspaceOperations.heartbeatRunId, row.runId), eq(workspaceOperations.phase, "workspace_finalize")))
      .orderBy(desc(workspaceOperations.createdAt)).limit(1).then((entries) => entries[0]) : null;
    if (reviewBarrier && reviewBarrier.status !== "succeeded") return { kind: "deferred" };
    const childCompletionRecipient = {
      companyId: row.companyId, issueId: row.issueId, agentId: row.agentId, runId: row.runId,
      sourceIntentId: typeof row.nativeStatusWakeIntentId === "string" ? row.nativeStatusWakeIntentId : null,
    };
    const hasPendingChildCompletion = await hasPendingNativeChildCompletion(db, childCompletionRecipient);
    const reassessmentRow = await recordNativeWorkAssessment({
      db,
      companyId: row.companyId,
      issueId: row.issueId,
      runId: row.runId,
      turnId: resultRow.turnId,
      contractId: contractRow.id,
      contractCanonicalSha256: contractRow.canonicalSha256,
      resultId: resultRow.id,
      resultCanonicalSha256: resultRow.canonicalSha256,
      priorIssueStatus: row.issueStatus,
      priorStatusVersion: Number(row.issueStatusVersion),
      priorDecisionId: row.issueDecisionId,
      policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
      assessment: reassessment,
      supersedesAssessmentId: assessment.id,
    });
    const hasUnresolvedIssueBlockers = (readiness?.unresolvedBlockerCount ?? 0) > 0;
    const governanceGate = retiredAutomaticReview && currentIssue
      ? await pendingNativeGovernance({ db, companyId: row.companyId, issueId: row.issueId,
          runId: row.runId, executionState: record(currentIssue.executionState) }) : null;
    const qualityReview = currentIssue ? await readRequiredQualityReview(db, currentIssue) : null;
    // The configured review policy gates Done here exactly as in the finalizer.
    const reviewStage = currentIssue && !currentIssue.conversationAgentId
      ? completionReviewStageEntry(currentIssue, row.agentId) : { kind: "none" as const };
    let decision = retiredAutomaticReview && currentIssue
      ? resolveNativeFinalizerStatus({
          hasPendingChildCompletion,
          executionReviewStageStarts: reviewStage.kind === "starts",
          requiredQualityReviewSatisfied: qualityReview?.satisfied,
          assessment: reassessment, terminalState: "succeeded", workspaceFinalizeStatus: "succeeded",
          governanceGate,
          completionClaimPolicyAccepted: contractRow.risk === "low" && contractRow.completionAuthority === "agent_claim_policy",
          hasUnresolvedIssueBlockers,
          reviewOwnerUserId: currentIssue.responsibleUserId ?? currentIssue.createdByUserId,
          priorIssueStatus: row.issueStatus as NativeAuthoritativeIssueStatus, agentId: row.agentId,
        })
      : resolveNativeReconciliationStatus({
          facts: { ...facts, hasPendingChildCompletion },
          priorIssueStatus: row.issueStatus as NativeAuthoritativeIssueStatus, agentId: row.agentId,
        });
    if (decision.statusAction === "done" && qualityReview?.satisfied === false) {
      decision = resolveNativeFinalizerStatus({ assessment: reassessment, terminalState: "succeeded", workspaceFinalizeStatus: "succeeded",
        requiredQualityReviewSatisfied: false, priorIssueStatus: row.issueStatus as NativeAuthoritativeIssueStatus, agentId: row.agentId });
    }
    // New evidence from a reassigned-away run cannot close the new owner's task.
    // Ownership is checked first, as in the finalizer, so a stale run cannot
    // turn its result into a review or a recovery for itself.
    if (currentIssue && !currentIssue.conversationAgentId) {
      decision = supersedeStaleOwnerCompletion(decision, { ...currentIssue, status: row.issueStatus }, row.agentId, row.runId);
    }
    decision = gateDoneOnConfiguredReview(decision, reviewStage, row.agentId);
    if (decision.statusAction === "done" && currentIssue) {
      const run = currentRun ?? await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, row.runId),
        eq(heartbeatRuns.companyId, row.companyId), eq(heartbeatRuns.nativeIssueId, row.issueId)))
        .limit(1).then(rows => rows[0]);
      if (!run) return { kind: "deferred", retry: true };
      const continuation = record(run.contextSnapshot?.executionContinuation);
      const objective = typeof continuation.objective === "string" ? continuation.objective
        : [currentIssue.title, currentIssue.description].filter(Boolean).join("\n");
      try {
        await validateNativeDeliverableEvidence(db, { companyId: row.companyId, issueId: row.issueId,
          runId: row.runId, objective, semanticToolReceipts: run.resultJson?.semanticToolReceipts, authoritativeDone: true },
        record(resultRow.resultJson).result);
      } catch (error) {
        if (!(error instanceof NativeDeliverableEvidenceError)) throw error;
        const [wake] = run.wakeupRequestId ? await db.select({ payload: agentWakeupRequests.payload }).from(agentWakeupRequests)
          .where(and(eq(agentWakeupRequests.id, run.wakeupRequestId), eq(agentWakeupRequests.companyId, row.companyId))) : [];
        const dependency = readiness ?? await issueService(db).getDependencyReadiness(row.issueId, db);
        const gate = governanceGate ?? await pendingNativeGovernance({ db, companyId: row.companyId, issueId: row.issueId,
          runId: row.runId, executionState: record(currentIssue.executionState) });
        const incomplete = resolveNativeFinalizerStatus({
          assessment: { ...reassessment, hasBlockingRemainingWork: true, continuation: null },
          terminalState: "succeeded", workspaceFinalizeStatus: "succeeded", governanceGate: gate,
          hasPendingChildCompletion, hasUnresolvedIssueBlockers: dependency.unresolvedBlockerCount > 0,
          allowIncompleteContinuation: record(wake?.payload).continuationIdempotencyKey !== "native-completion-incomplete",
          priorIssueStatus: row.issueStatus as NativeAuthoritativeIssueStatus, agentId: row.agentId,
          reviewOwnerUserId: currentIssue.responsibleUserId ?? currentIssue.createdByUserId,
        });
        decision = { ...incomplete, effects: incomplete.effects.map(effect => effect.kind === "enqueue_continuation"
          ? { ...effect, summary: error.message } : effect.kind === "record_finalization_error"
            ? { ...effect, nextAction: error.message } : effect) };
      }
    }
    let committed: Awaited<ReturnType<typeof commitNativeStatusDecision>>;
    try {
      committed = await commitNativeStatusDecision({
        db,
        companyId: row.companyId,
        issueId: row.issueId,
        runId: row.runId,
        assessmentId: reassessmentRow.id,
        priorStatus: row.issueStatus,
        priorStatusVersion: Number(row.issueStatusVersion),
        priorDecisionId: row.issueDecisionId,
        decision,
        requireReassessmentSource: options.onlyWhenDue ? {
          phase: row.coordinatorPhase, resultId: resultRow.id, assessmentId: assessment.id,
          decisionId: row.decisionId, agentId: row.agentId, retiredAutomaticReview: retiredAutomaticReview ? { contractId: contractRow.id, governanceGate, hasUnresolvedIssueBlockers } : null,
        } : undefined,
        requireNoPendingChildCompletion: decision.statusAction === "done" ? childCompletionRecipient : undefined,
        supersedesCommittedDecisionId: row.coordinatorPhase === "committed"
          ? row.decisionId ?? undefined
          : undefined,
      });
    } catch (error) {
      if (error instanceof NativeStatusRaceError) return options.onlyWhenDue
        ? { kind: "deferred", retry: true } : { kind: "deferred" };
      throw error;
    }
    return { kind: "committed", result: {
      runId: row.runId,
      phase: "committed",
      reconciliationAction: decision.reasonCode,
      decisionId: committed.decision.id,
      reconciliationDecision: decision,
    } };
  }
  return { kind: "unchanged" };
}
