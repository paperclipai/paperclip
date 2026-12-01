import { describe, expect, it } from "vitest";
import { decideRecoveryStep, diagnoseQueuedRun, type QueuedRunFacts } from "./diagnosis.js";

const NOW = new Date("2026-12-01T17:00:00Z");
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const base: QueuedRunFacts = {
  runId: "queued",
  queuedSince: minutes(-600),
  agentStatus: "idle",
  holds: [],
  assignments: [],
  runningExternalRuns: [],
};

describe("diagnoseQueuedRun", () => {
  it("finds the failed Dot run's open assignment that blocked Chief of Staff, and offers to fence it", () => {
    const d = diagnoseQueuedRun(
      { ...base, assignments: [{ provider: "openai_dot", id: "a1", status: "accepted", runId: "r1", runStatus: "failed", expiresAt: minutes(60) }] },
      NOW,
    );
    expect(d).toEqual({
      blocker: { kind: "ended_assignment", provider: "openai_dot", assignmentId: "a1", runId: "r1" },
      wakeCondition: null,
      safeRepair: "fence_ended_assignment",
    });
  });

  it("treats an expired lease as ended even while the run still says running", () => {
    const d = diagnoseQueuedRun(
      { ...base, assignments: [{ provider: "openai_dot", id: "a1", status: "accepted", runId: "r1", runStatus: "running", expiresAt: minutes(-1) }] },
      NOW,
    );
    expect(d.blocker.kind).toBe("ended_assignment");
  });

  it("never repairs a Muse assignment itself", () => {
    const d = diagnoseQueuedRun(
      { ...base, assignments: [{ provider: "muse", id: "m1", status: "claimed", runId: "r1", runStatus: "failed", expiresAt: minutes(60) }] },
      NOW,
    );
    expect(d).toMatchObject({ blocker: { kind: "ended_assignment", provider: "muse" }, safeRepair: null, wakeCondition: null });
  });

  it("names the lease expiry as the wake-up for a live assignment", () => {
    const d = diagnoseQueuedRun(
      { ...base, assignments: [{ provider: "openai_dot", id: "a1", status: "accepted", runId: "r1", runStatus: "running", expiresAt: minutes(45) }] },
      NOW,
    );
    expect(d.wakeCondition).toEqual({ kind: "lease_expires", assignmentId: "a1", at: minutes(45) });
  });

  it("puts an unresolved hold first, because only a person can settle it", () => {
    const d = diagnoseQueuedRun(
      {
        ...base,
        holds: [{ id: "h1", provider: "openai_dot", runId: "r0", workerUnknown: true, nativeEffectsUnknown: false, createdAt: minutes(-30) }],
        assignments: [{ provider: "openai_dot", id: "a1", status: "accepted", runId: "r1", runStatus: "failed", expiresAt: minutes(60) }],
      },
      NOW,
    );
    expect(d).toMatchObject({ blocker: { kind: "unresolved_hold", holdId: "h1" }, wakeCondition: null, safeRepair: null });
  });

  it("tells a silent external run from a live one", () => {
    const silent = diagnoseQueuedRun({ ...base, runningExternalRuns: [{ id: "r1", startedAt: minutes(-120), lastActivityAt: minutes(-45) }] }, NOW);
    const live = diagnoseQueuedRun({ ...base, runningExternalRuns: [{ id: "r1", startedAt: minutes(-120), lastActivityAt: minutes(-2) }] }, NOW);
    expect(silent.blocker.kind).toBe("silent_external_run");
    expect(silent.wakeCondition).toBeNull();
    expect(live.wakeCondition).toEqual({ kind: "run_ends", runId: "r1" });
  });

  it("calls a paused agent a wait with a wake-up, and an unexplained block unknown", () => {
    expect(diagnoseQueuedRun({ ...base, agentStatus: "paused" }, NOW).wakeCondition).toEqual({ kind: "agent_resumed" });
    expect(diagnoseQueuedRun(base, NOW)).toEqual({ blocker: { kind: "unknown" }, wakeCondition: null, safeRepair: null });
  });
});

describe("decideRecoveryStep", () => {
  const policy = { maxRepairs: 2, wakeGraceMs: 15 * 60_000 };
  const ended = diagnoseQueuedRun(
    { ...base, assignments: [{ provider: "openai_dot", id: "a1", status: "accepted", runId: "r1", runStatus: "failed", expiresAt: minutes(60) }] },
    NOW,
  );

  it("repairs a bounded number of times, then escalates once", () => {
    expect(decideRecoveryStep({ diagnosis: ended, now: NOW, repairsTried: 0, escalated: false, ...policy })).toBe("repair");
    expect(decideRecoveryStep({ diagnosis: ended, now: NOW, repairsTried: 2, escalated: false, ...policy })).toBe("escalate");
    expect(decideRecoveryStep({ diagnosis: ended, now: NOW, repairsTried: 2, escalated: true, ...policy })).toBe("already_escalated");
  });

  it("waits for a lease that has not run out, and escalates once it is missed by more than the grace", () => {
    const live = (at: Date) => ({
      blocker: { kind: "live_assignment" as const, provider: "openai_dot" as const, assignmentId: "a1", runId: "r1" },
      wakeCondition: { kind: "lease_expires" as const, assignmentId: "a1", at },
      safeRepair: null,
    });
    expect(decideRecoveryStep({ diagnosis: live(minutes(10)), now: NOW, repairsTried: 0, escalated: false, ...policy })).toBe("wait");
    expect(decideRecoveryStep({ diagnosis: live(minutes(-10)), now: NOW, repairsTried: 0, escalated: false, ...policy })).toBe("wait");
    expect(decideRecoveryStep({ diagnosis: live(minutes(-20)), now: NOW, repairsTried: 0, escalated: false, ...policy })).toBe("escalate");
  });

  it("escalates a wait with no wake-up straight away", () => {
    const hold = diagnoseQueuedRun(
      { ...base, holds: [{ id: "h1", provider: "muse", runId: "r0", workerUnknown: false, nativeEffectsUnknown: true, createdAt: NOW }] },
      NOW,
    );
    expect(decideRecoveryStep({ diagnosis: hold, now: NOW, repairsTried: 0, escalated: false, ...policy })).toBe("escalate");
  });
});
