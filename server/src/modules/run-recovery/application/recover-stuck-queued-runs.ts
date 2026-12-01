import { decideRecoveryStep, describeBlocker, diagnoseQueuedRun, type RecoveryStep } from "../domain/diagnosis.js";
import type { Clock, QueuedRunFactsReader, RecoveryActions, StuckQueuedRun } from "./ports.js";

export type RecoveryPolicy = {
  maxRepairs: number;
  wakeGraceMs: number;
  /** How soon to look again at a run that is still waiting. */
  recheckMs: number;
};

export const DEFAULT_RECOVERY_POLICY: RecoveryPolicy = { maxRepairs: 2, wakeGraceMs: 15 * 60_000, recheckMs: 10 * 60_000 };

export type RecoveryOutcome = { runId: string; step: RecoveryStep | "gone"; fenced?: number };

export type RecoveryPassResult = {
  outcomes: RecoveryOutcome[];
  /** The next time a waiting run should be looked at again. Every wait gets one. */
  nextDueAt: Date | null;
  retryNeeded: boolean;
};

/**
 * Looks at queued runs the dispatcher could not start, says why, applies the
 * one safe repair a bounded number of times, and escalates once when nothing
 * will wake the run. Repair attempts are counted per process; escalation is
 * durable.
 */
export function createRecoverStuckQueuedRuns(deps: {
  reader: QueuedRunFactsReader;
  actions: RecoveryActions;
  clock: Clock;
  policy?: RecoveryPolicy;
  onError?: (error: unknown, run: StuckQueuedRun) => void;
}) {
  const policy = deps.policy ?? DEFAULT_RECOVERY_POLICY;
  const repairs = new Map<string, number>();
  const recorded = new Map<string, string>();

  return async function recover(runs: StuckQueuedRun[]): Promise<RecoveryPassResult> {
    const outcomes: RecoveryOutcome[] = [];
    let nextDueAt: Date | null = null;
    let retryNeeded = false;
    const due = (at: Date) => {
      if (!nextDueAt || at < nextDueAt) nextDueAt = at;
    };
    const seen = new Set<string>();
    for (const run of runs) {
      if (seen.has(run.runId)) continue;
      seen.add(run.runId);
      try {
        const context = await deps.reader.read(run.companyId, run.runId);
        if (!context) {
          repairs.delete(run.runId);
          recorded.delete(run.runId);
          outcomes.push({ runId: run.runId, step: "gone" });
          continue;
        }
        const now = deps.clock.now();
        const diagnosis = diagnoseQueuedRun(context.facts, now);
        const step = decideRecoveryStep({
          diagnosis,
          now,
          repairsTried: repairs.get(run.runId) ?? 0,
          escalated: await deps.actions.wasEscalated(run.companyId, run.runId),
          maxRepairs: policy.maxRepairs,
          wakeGraceMs: policy.wakeGraceMs,
        });
        const target = { ...run, issueId: run.issueId ?? context.issueId };
        const message = describeBlocker(diagnosis.blocker);
        // One record per change of blocker or step, so a long wait is not a flood.
        const fingerprint = `${step}:${JSON.stringify(diagnosis.blocker)}`;
        const record = async () => {
          if (recorded.get(run.runId) === fingerprint) return;
          await deps.actions.record({ run: target, agentId: context.agentId, diagnosis, step, message });
          recorded.set(run.runId, fingerprint);
        };

        if (step === "repair") {
          repairs.set(run.runId, (repairs.get(run.runId) ?? 0) + 1);
          const fenced = await deps.actions.fenceEndedAssignments(run.companyId, context.agentId);
          await record();
          await deps.actions.pokeDispatch(run.companyId);
          outcomes.push({ runId: run.runId, step, fenced });
          due(new Date(now.getTime() + Math.min(policy.recheckMs, 60_000)));
          continue;
        }
        if (step === "wait") {
          await record();
          const wake = diagnosis.wakeCondition;
          const wakeAt = wake?.kind === "lease_expires" ? new Date(wake.at.getTime() + policy.wakeGraceMs + 1) : null;
          const recheck = new Date(now.getTime() + policy.recheckMs);
          due(wakeAt && wakeAt < recheck ? wakeAt : recheck);
          outcomes.push({ runId: run.runId, step });
          continue;
        }
        if (step === "escalate") await record();
        outcomes.push({ runId: run.runId, step });
      } catch (error) {
        retryNeeded = true;
        deps.onError?.(error, run);
      }
    }
    return { outcomes, nextDueAt, retryNeeded };
  };
}
