/**
 * Every waiting run must name what will wake it. A queued run that the
 * dispatcher keeps offering a slot but cannot start is either waiting on
 * something with an end (a live external run, a lease that expires) or it is
 * stuck. This module tells the two apart from observed facts only.
 */

export const TERMINAL_RUN_STATUSES = ["succeeded", "failed", "cancelled", "timed_out"] as const;

export type ExternalAssignmentFact = {
  provider: "openai_dot" | "muse";
  id: string;
  status: string;
  runId: string;
  runStatus: string | null;
  expiresAt: Date;
};

export type ExternalHoldFact = {
  id: string;
  provider: string;
  runId: string;
  workerUnknown: boolean;
  nativeEffectsUnknown: boolean;
  createdAt: Date;
};

export type RunningExternalRunFact = { id: string; startedAt: Date | null; lastActivityAt: Date | null };

export type QueuedRunFacts = {
  runId: string;
  queuedSince: Date;
  agentStatus: string;
  holds: ExternalHoldFact[];
  assignments: ExternalAssignmentFact[];
  runningExternalRuns: RunningExternalRunFact[];
};

export type WakeCondition =
  | { kind: "run_ends"; runId: string }
  | { kind: "lease_expires"; assignmentId: string; at: Date }
  | { kind: "agent_resumed" };

export type Blocker =
  | { kind: "agent_paused" }
  | { kind: "ended_assignment"; provider: ExternalAssignmentFact["provider"]; assignmentId: string; runId: string }
  | { kind: "live_assignment"; provider: ExternalAssignmentFact["provider"]; assignmentId: string; runId: string }
  | { kind: "unresolved_hold"; holdId: string; runId: string }
  | { kind: "silent_external_run"; runId: string }
  | { kind: "live_external_run"; runId: string }
  | { kind: "unknown" };

export type Diagnosis = {
  blocker: Blocker;
  /** What will end the wait without anyone acting. Null means nothing will. */
  wakeCondition: WakeCondition | null;
  /** A fix the server may apply on its own: it changes no outcome, only clears dead bookkeeping. */
  safeRepair: "fence_ended_assignment" | null;
};

export type DiagnosisPolicy = {
  /** An external run with no activity for this long is treated as silent. */
  silentRunMs: number;
};

export const DEFAULT_DIAGNOSIS_POLICY: DiagnosisPolicy = { silentRunMs: 30 * 60_000 };

function isTerminal(status: string | null): boolean {
  return status !== null && (TERMINAL_RUN_STATUSES as readonly string[]).includes(status);
}

const OPEN_ASSIGNMENT = new Set(["offered", "claimed", "accepted"]);

export function diagnoseQueuedRun(facts: QueuedRunFacts, now: Date, policy = DEFAULT_DIAGNOSIS_POLICY): Diagnosis {
  if (facts.agentStatus === "paused") {
    return { blocker: { kind: "agent_paused" }, wakeCondition: { kind: "agent_resumed" }, safeRepair: null };
  }
  // A hold says a worker's fate or its side effects are unknown. Only a
  // person (or the worker reporting back) can settle that, so nothing wakes it.
  const hold = facts.holds.find((h) => h.workerUnknown || h.nativeEffectsUnknown);
  if (hold) return { blocker: { kind: "unresolved_hold", holdId: hold.id, runId: hold.runId }, wakeCondition: null, safeRepair: null };

  for (const a of facts.assignments) {
    if (!OPEN_ASSIGNMENT.has(a.status)) continue;
    const ended = isTerminal(a.runStatus) || a.expiresAt.getTime() <= now.getTime();
    if (ended) {
      // Dot assignments can be fenced by the server; Muse has its own maintenance loop.
      return {
        blocker: { kind: "ended_assignment", provider: a.provider, assignmentId: a.id, runId: a.runId },
        wakeCondition: null,
        safeRepair: a.provider === "openai_dot" ? "fence_ended_assignment" : null,
      };
    }
    return {
      blocker: { kind: "live_assignment", provider: a.provider, assignmentId: a.id, runId: a.runId },
      wakeCondition: { kind: "lease_expires", assignmentId: a.id, at: a.expiresAt },
      safeRepair: null,
    };
  }

  const running = facts.runningExternalRuns[0];
  if (running) {
    const last = running.lastActivityAt ?? running.startedAt;
    if (last && now.getTime() - last.getTime() > policy.silentRunMs) {
      return { blocker: { kind: "silent_external_run", runId: running.id }, wakeCondition: null, safeRepair: null };
    }
    return { blocker: { kind: "live_external_run", runId: running.id }, wakeCondition: { kind: "run_ends", runId: running.id }, safeRepair: null };
  }
  return { blocker: { kind: "unknown" }, wakeCondition: null, safeRepair: null };
}

export type RecoveryStep = "repair" | "wait" | "escalate" | "already_escalated";

/**
 * Bounded recovery: try the safe repair at most `maxRepairs` times, wait while
 * a wake condition is still ahead, and escalate exactly once otherwise.
 */
export function decideRecoveryStep(input: {
  diagnosis: Diagnosis;
  now: Date;
  repairsTried: number;
  escalated: boolean;
  maxRepairs: number;
  /** Extra time allowed past a dated wake condition before it counts as missed. */
  wakeGraceMs: number;
}): RecoveryStep {
  if (input.escalated) return "already_escalated";
  const { diagnosis } = input;
  if (diagnosis.safeRepair && input.repairsTried < input.maxRepairs) return "repair";
  const wake = diagnosis.wakeCondition;
  if (wake) {
    if (wake.kind !== "lease_expires") return "wait";
    if (wake.at.getTime() + input.wakeGraceMs > input.now.getTime()) return "wait";
  }
  return "escalate";
}

export function describeBlocker(blocker: Blocker): string {
  switch (blocker.kind) {
    case "agent_paused":
      return "The agent is paused.";
    case "ended_assignment":
      return `An external ${blocker.provider === "openai_dot" ? "Dot" : "Muse"} assignment is still open although its run ended.`;
    case "live_assignment":
      return "Another external run for this agent is still in progress.";
    case "unresolved_hold":
      return "A previous external run's outcome is unknown and needs someone to confirm it before new work starts.";
    case "silent_external_run":
      return "Another external run for this agent has gone silent.";
    case "live_external_run":
      return "Another external run for this agent is still in progress.";
    case "unknown":
      return "Nothing visible explains why this run cannot start.";
  }
}
