import {
  carriesRunLivenessContinuation,
  deferredWakePreservesIndependentContinuation,
  hasInteractionContinuationWakeContext,
  isCommentOnlyWakeReason,
  RUN_LIVENESS_CONTINUATION_WAKE_REASON,
} from "./context.js";
import { parseObject, readNonEmptyString } from "./values.js";

export const EXECUTION_STAGE_WAKE_REASONS = [
  "execution_review_requested",
  "execution_approval_requested",
  "execution_changes_requested",
] as const;

export const STALE_EXECUTION_WAKE_REASON =
  "The stage or assignment this deferred wake was for has moved on";

const STAGE_WAKE_REASON_BY_ROLE: Record<string, string> = {
  reviewer: "execution_review_requested",
  approver: "execution_approval_requested",
  executor: "execution_changes_requested",
};

const STAGE_WAKE_SOURCE = "issue.execution_stage";
const COMMENT_WAKE_SOURCE = "issue.comment";

export type ExecutionWakeFreshnessFacts = {
  wake: {
    agentId: string;
    payload: Record<string, unknown> | null;
    authorizedFailedChatRetry?: boolean;
  };
  issue: { status: string; assigneeAgentId: string | null; executionState: unknown };
};

export type ExecutionWakeFreshness = "not_applicable" | "current" | "stale" | "stale_part";

function isStageReason(reason: string | null) {
  return reason !== null && (EXECUTION_STAGE_WAKE_REASONS as readonly string[]).includes(reason);
}

function savedStage(payload: Record<string, unknown>, seed: Record<string, unknown>) {
  const stage = parseObject(payload.executionStage ?? seed.executionStage);
  return readNonEmptyString(stage.stageId) ? stage : null;
}

function stageIsCurrent(stage: Record<string, unknown>, reason: string | null, wake: ExecutionWakeFreshnessFacts["wake"],
  issue: ExecutionWakeFreshnessFacts["issue"]) {
  if (issue.assigneeAgentId !== wake.agentId || issue.status === "done" || issue.status === "cancelled") return false;
  const state = parseObject(issue.executionState);
  if (state.currentStageId !== stage.stageId) return false;
  const role = readNonEmptyString(stage.wakeRole);
  const matches = (status: string, principal: unknown) => {
    const target = parseObject(principal);
    return state.status === status && target.type === "agent" && target.agentId === wake.agentId;
  };
  const asExecutor = matches("changes_requested", state.returnAssignee);
  const asParticipant = matches("pending", state.currentParticipant);
  if (role === "executor" || reason === "execution_changes_requested") return asExecutor;
  if (role === "reviewer" || role === "approver" || isStageReason(reason)) return asParticipant;
  return asExecutor || asParticipant;
}

function judgeStage(facts: ExecutionWakeFreshnessFacts) {
  const payload = parseObject(facts.wake.payload);
  const seed = parseObject(payload._paperclipWakeContext);
  const stage = savedStage(payload, seed);
  return {
    payload,
    seed,
    stage,
    current: stage ? stageIsCurrent(stage, readNonEmptyString(seed.wakeReason), facts.wake, facts.issue) : null,
  };
}

function carriesOtherWork(payload: Record<string, unknown>, seed: Record<string, unknown>, authorizedFailedChatRetry?: boolean) {
  const queuedCommentIds = Array.isArray(seed.wakeCommentIds) ? seed.wakeCommentIds : [];
  const reason = readNonEmptyString(seed.wakeReason);
  return queuedCommentIds.length > 0 || payload.mutation === "interaction" || seed.resumeIntent === true ||
    hasInteractionContinuationWakeContext(seed) || authorizedFailedChatRetry === true ||
    carriesRunLivenessContinuation(seed) || (!isCommentOnlyWakeReason(reason) && !isStageReason(reason));
}

export function decideExecutionWakeFreshness(facts: ExecutionWakeFreshnessFacts): ExecutionWakeFreshness {
  const { payload, seed, current } = judgeStage(facts);
  if (current === null) return "not_applicable";
  if (current) return "current";
  return carriesOtherWork(payload, seed, facts.wake.authorizedFailedChatRetry) ? "stale_part" : "stale";
}

export function carriesCurrentExecutionStage(facts: ExecutionWakeFreshnessFacts) {
  return judgeStage(facts).current === true;
}

export function withExecutionWakeReasonRestored<T extends {
  agentId: string;
  payload: Record<string, unknown>;
  deferredContextSeed: Record<string, unknown>;
  wakeReason: string | null;
}>(wake: T, issue: ExecutionWakeFreshnessFacts["issue"]): T {
  const queuedCommentIds = Array.isArray(wake.deferredContextSeed.wakeCommentIds) ? wake.deferredContextSeed.wakeCommentIds : [];
  if (queuedCommentIds.length > 0 || !isCommentOnlyWakeReason(readNonEmptyString(wake.deferredContextSeed.wakeReason))) {
    return wake;
  }
  const judged = judgeStage({ wake: { agentId: wake.agentId, payload: wake.payload }, issue });
  const stage = judged.current === true ? judged.stage : null;
  const reason = stage
    ? STAGE_WAKE_REASON_BY_ROLE[readNonEmptyString(stage.wakeRole) ?? ""] ?? null
    : carriesRunLivenessContinuation(wake.deferredContextSeed) ? RUN_LIVENESS_CONTINUATION_WAKE_REASON : null;
  if (!reason) return wake;
  const seed: Record<string, unknown> = { ...wake.deferredContextSeed, wakeReason: reason };
  if (seed.source === COMMENT_WAKE_SOURCE) {
    if (stage) seed.source = STAGE_WAKE_SOURCE;
    else delete seed.source;
  }
  const nextPayload: Record<string, unknown> = { ...wake.payload };
  if (nextPayload._paperclipWakeContext !== undefined) nextPayload._paperclipWakeContext = seed;
  return { ...wake, payload: nextPayload, deferredContextSeed: seed, wakeReason: reason };
}

export function withoutStaleExecutionContext<T extends {
  agentId: string;
  payload: Record<string, unknown>;
  deferredContextSeed: Record<string, unknown>;
  wakeReason: string | null;
}>(wake: T, issue: ExecutionWakeFreshnessFacts["issue"]): T {
  if (judgeStage({ wake: { agentId: wake.agentId, payload: wake.payload }, issue }).current !== false) return wake;
  const seed: Record<string, unknown> = { ...wake.deferredContextSeed };
  const payload: Record<string, unknown> = { ...wake.payload };
  delete seed.executionStage;
  delete payload.executionStage;
  if (isStageReason(readNonEmptyString(seed.wakeReason))) delete seed.wakeReason;
  if (seed.source === STAGE_WAKE_SOURCE) delete seed.source;
  if (!readNonEmptyString(seed.wakeReason)) {
    if (Array.isArray(seed.wakeCommentIds) && seed.wakeCommentIds.length > 0) seed.wakeReason = "issue_commented";
    else if (carriesRunLivenessContinuation(seed)) seed.wakeReason = RUN_LIVENESS_CONTINUATION_WAKE_REASON;
  }
  if (payload._paperclipWakeContext !== undefined) payload._paperclipWakeContext = seed;
  return { ...wake, payload, deferredContextSeed: seed, wakeReason: readNonEmptyString(seed.wakeReason) };
}

type StoredWake = { agentId: string; payload: unknown };

function asDrainWake(wake: StoredWake) {
  const payload = parseObject(wake.payload);
  const deferredContextSeed = parseObject(payload._paperclipWakeContext);
  return { agentId: wake.agentId, payload, deferredContextSeed, wakeReason: readNonEmptyString(deferredContextSeed.wakeReason) };
}

function storedPayloadWithoutStaleStage(wake: StoredWake, issue: ExecutionWakeFreshnessFacts["issue"]) {
  return withExecutionWakeReasonRestored(withoutStaleExecutionContext(asDrainWake(wake), issue), issue).payload;
}

export function decideParkedStageScan(
  facts: { wake: StoredWake; issue: ExecutionWakeFreshnessFacts["issue"] },
  scanPromotesOtherWork: boolean,
): { kind: "cancel" } | { kind: "store"; payload: Record<string, unknown> } | { kind: "none" } {
  const freshness = decideExecutionWakeFreshness({ wake: { agentId: facts.wake.agentId, payload: parseObject(facts.wake.payload) }, issue: facts.issue });
  if (freshness === "stale") return { kind: "cancel" };
  if (freshness === "stale_part" && !scanPromotesOtherWork) {
    return { kind: "store", payload: storedPayloadWithoutStaleStage(facts.wake, facts.issue) };
  }
  return { kind: "none" };
}

export function settleWakeAfterDeliveredComments(
  wake: StoredWake & { rowReason: string | null },
  issue: ExecutionWakeFreshnessFacts["issue"],
): { judgedStage: boolean } & ({ kind: "cancel_delivered" } | { kind: "cancel_stale" } | { kind: "store"; payload: Record<string, unknown> }) {
  const drainWake = asDrainWake(wake);
  const freshness = decideExecutionWakeFreshness({ wake: { agentId: wake.agentId, payload: drainWake.payload }, issue });
  const judgedStage = freshness !== "not_applicable";
  const queued = Array.isArray(drainWake.deferredContextSeed.wakeCommentIds) ? drainWake.deferredContextSeed.wakeCommentIds.length : 0;
  const independent = deferredWakePreservesIndependentContinuation({ rowReason: wake.rowReason, deferredContextSeed: drainWake.deferredContextSeed }) ||
    freshness === "current" || carriesRunLivenessContinuation(drainWake.deferredContextSeed);
  if (queued === 0 && !independent) return { judgedStage, kind: "cancel_delivered" };
  if (freshness === "stale") return { judgedStage, kind: "cancel_stale" };
  return { judgedStage, kind: "store", payload: storedPayloadWithoutStaleStage(wake, issue) };
}

export function carriesWorkBeyondQueuedComments(payload: unknown) {
  const stored = parseObject(payload);
  const seed = parseObject(stored._paperclipWakeContext);
  return savedStage(stored, seed) !== null || carriesRunLivenessContinuation(seed);
}

export function withoutStaleStageOnResumedReceipt(
  receipt: { agentId: string; payload: Record<string, unknown>; contextSnapshot: Record<string, unknown> },
  issue: ExecutionWakeFreshnessFacts["issue"],
): { payload: Record<string, unknown>; contextSnapshot: Record<string, unknown>; strippedStage: boolean } {
  const unchanged = { payload: receipt.payload, contextSnapshot: receipt.contextSnapshot, strippedStage: false };
  if (judgeStage({ wake: { agentId: receipt.agentId, payload: receipt.payload }, issue }).current !== false) return unchanged;
  const strip = (seed: Record<string, unknown>) => withoutStaleExecutionContext({ agentId: receipt.agentId,
    payload: receipt.payload, deferredContextSeed: seed, wakeReason: readNonEmptyString(seed.wakeReason) }, issue);
  const payload = strip(parseObject(receipt.payload._paperclipWakeContext)).payload;
  const contextSnapshot = strip(receipt.contextSnapshot).deferredContextSeed;
  return { payload, contextSnapshot, strippedStage: true };
}
