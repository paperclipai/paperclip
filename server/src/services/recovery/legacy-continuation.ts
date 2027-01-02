import { createHash } from "node:crypto";
import { DISPOSITION_REPAIR_MAX_ATTEMPTS } from "./disposition-repair.js";

/** This contract deliberately has no narrative, liveness label or progress count. */
export interface LegacyContinuationInput {
  run: { id: string; companyId: string; agentId: string; status: string; runtimeMode?: string | null };
  issue: { id: string; companyId: string; status: string; assigneeAgentId: string | null; assigneeUserId?: string | null } | null;
  agent: { id: string; companyId: string; status: string } | null;
  episode: LegacyDispositionEpisode;
  gates: {
    stopped: boolean;
    paused: boolean;
    budgetBlocked: boolean;
    pendingWait: boolean;
    activeExecution: boolean;
    ownedLifecycle: boolean;
    conversation: boolean;
    agentInvokable: boolean;
  };
}
export interface LegacyDispositionEpisode {
  id: string;
  attempt: number;
  maxAttempts: number;
}
export const LEGACY_DISPOSITION_REPAIR_MAX_ATTEMPTS = 2;
export const LEGACY_DISPOSITION_REPAIR_INSTRUCTION =
  "The previous task run ended without a recorded disposition or an owned next execution path. " +
  "Re-read the current task state. Use Paperclip tools/API to record completion, a real blocker, " +
  "a question or approval request, or a supported next execution path. " +
  "If the task is unfinished and nothing blocks it, continue the work in this run, then record the disposition. " +
  "A final message alone does not record disposition. Respect Stop, pause, budget and approval gates.";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function count(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}
/** Context key: the repair episode an automatic continuation took over from the run it replaces. */
export const INTERRUPTED_DISPOSITION_EPISODE_KEY = "interruptedDispositionEpisode";
/**
 * Context for a run that automatically replaces an unfinished one. When the
 * unfinished run was part of a repair episode, its replacement keeps that
 * episode's spent attempts. Without this, a repair that fails starts a new
 * episode with a full budget, so a task that alternates between failing and
 * succeeding is repaired without end. The separate key carries only the budget:
 * the replacement is not itself a repair dispatch.
 */
export function continuedDispositionEpisode(contextSnapshot: unknown): Record<string, unknown> {
  const context = record(contextSnapshot);
  for (const episode of [record(context.legacyDispositionEpisode), record(context[INTERRUPTED_DISPOSITION_EPISODE_KEY])])
    if (typeof episode.id === "string" && episode.id) return { [INTERRUPTED_DISPOSITION_EPISODE_KEY]: episode };
  return {};
}
export function legacyDispositionEpisode(run: {
  id: string;
  contextSnapshot?: unknown;
  continuationAttempt?: number | null;
}): LegacyDispositionEpisode {
  const context = record(run.contextSnapshot);
  const own = record(context.legacyDispositionEpisode);
  const episode = typeof own.id === "string" && own.id ? own : record(context[INTERRUPTED_DISPOSITION_EPISODE_KEY]);
  if (typeof episode.id === "string" && episode.id) {
    // The persisted record is authoritative for its own budget. Records
    // written under the legacy scheme carry its cap and keep it, so a
    // pre-upgrade episode is never granted a fresh budget. Records
    // written under the documented scheme carry that budget and keep it
    // too; clamping them here would silently re-cap new episodes at the
    // legacy allowance from their second attempt on.
    return { id: episode.id, attempt: count(episode.attempt), maxAttempts: Math.max(1, count(episode.maxAttempts) || LEGACY_DISPOSITION_REPAIR_MAX_ATTEMPTS) };
  }
  // Pre-upgrade repairs have already consumed their old (possibly tighter)
  // allowance. A classifier/key migration must not grant them a fresh budget.
  const handoff = context.wakeReason === "finish_successful_run_handoff" || context.handoffRequired === true;
  const oldRecovery = context.source === "issue.productive_terminal_continuation_recovery";
  const attempt = Math.max(count(run.continuationAttempt), count(context.livenessContinuationAttempt), count(context.dispositionRepairAttempt), handoff ? count(context.handoffAttempt) || 1 : 0, oldRecovery ? 1 : 0);
  // A run with no legacy markers and no consumed attempts has spent
  // nothing under any older scheme, so it is a new episode and gets the
  // documented disposition-repair budget, not the legacy cap. The episode
  // object still exists: repair dispatch relies on it for the persisted
  // binding, the issue state guard, and source-identity checks, and those
  // semantics must not depend on which budget a run falls under.
  const hasLegacyMarker = handoff || oldRecovery
    || typeof context.dispositionRepairFingerprint === "string"
    || typeof context.livenessContinuationSourceRunId === "string";
  if (!hasLegacyMarker && attempt === 0) {
    return { id: run.id, attempt: 0, maxAttempts: DISPOSITION_REPAIR_MAX_ATTEMPTS };
  }
  return {
    id: typeof context.dispositionRepairFingerprint === "string" ? context.dispositionRepairFingerprint : typeof context.livenessContinuationSourceRunId === "string" ? context.livenessContinuationSourceRunId : run.id,
    attempt,
    maxAttempts: handoff || oldRecovery ? 1 : LEGACY_DISPOSITION_REPAIR_MAX_ATTEMPTS,
  };
}
export function legacyDispositionFingerprint(companyId: string, issueId: string, agentId: string, episodeId: string) {
  return `legacy_disposition:v1:${createHash("sha256").update(JSON.stringify([companyId, issueId, agentId, episodeId])).digest("hex")}`;
}
export function decideLegacyContinuation(input: LegacyContinuationInput):
  | { kind: "skip"; reason: string }
  | { kind: "exhausted"; attempt: number; maxAttempts: number }
  | { kind: "enqueue"; nextAttempt: number; idempotencyKey: string; instruction: string } {
  const { run, issue, agent, gates, episode } = input;
  if (run.runtimeMode === "native") return { kind: "skip", reason: "native_finalization" };
  if (run.status !== "succeeded") return { kind: "skip", reason: "run_not_successful" };
  if (!issue || !agent || issue.companyId !== run.companyId || agent.companyId !== run.companyId || agent.id !== run.agentId) return { kind: "skip", reason: "invalid_binding" };
  if (issue.assigneeAgentId !== run.agentId || issue.assigneeUserId) return { kind: "skip", reason: "owner_changed" };
  if (!["todo", "in_progress"].includes(issue.status)) return { kind: "skip", reason: "recorded_disposition" };
  for (const [blocked, reason] of [
    [gates.stopped, "stopped"], [gates.paused, "paused"],
    [gates.budgetBlocked, "budget_blocked"], [gates.pendingWait, "durable_wait"],
    [gates.activeExecution, "existing_execution"], [gates.ownedLifecycle, "owned_lifecycle"],
    [gates.conversation, "conversation"],
    [!gates.agentInvokable || ["paused", "terminated", "pending_approval"].includes(agent.status), "agent_not_invokable"],
  ] as const) if (blocked) return { kind: "skip", reason };
  if (episode.attempt >= episode.maxAttempts) return { kind: "exhausted", attempt: episode.attempt, maxAttempts: episode.maxAttempts };
  const nextAttempt = episode.attempt + 1;
  return {
    kind: "enqueue", nextAttempt,
    idempotencyKey: `issue_disposition_repair:${issue.id}:${legacyDispositionFingerprint(run.companyId, issue.id, run.agentId, episode.id)}:${nextAttempt}`,
    instruction: LEGACY_DISPOSITION_REPAIR_INSTRUCTION,
  };
}

/** The dispatch gate suppresses a repair before adapter bootstrap or any
 * provider call. Record that, so recovery does not hold the task to reconcile
 * actions that never happened (#16816). */
export function legacyRepairSuppressionResult(reason: string, now: Date) {
  return {
    executionRecovery: { kind: "bootstrap" as const, providerWorkStarted: false },
    cancellation: {
      source: "control_plane" as const,
      expected: true,
      initiator: { type: "system" as const },
      reason: `Disposition repair suppressed: ${reason}`.slice(0, 512),
      recordedAt: now.toISOString(),
    },
  };
}
