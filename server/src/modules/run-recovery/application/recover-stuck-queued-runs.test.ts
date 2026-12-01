import { describe, expect, it } from "vitest";
import type { QueuedRunFacts } from "../domain/diagnosis.js";
import type { QueuedRunContext, RecoveryActions } from "./ports.js";
import { createRecoverStuckQueuedRuns } from "./recover-stuck-queued-runs.js";

const NOW = new Date("2026-12-01T17:00:00Z");
const run = { companyId: "c1", runId: "queued-1", issueId: null };

function harness(initial: QueuedRunFacts | null) {
  let facts = initial;
  const records: Array<{ step: string; blocker: string }> = [];
  const escalated = new Set<string>();
  const calls = { fence: 0, poke: 0 };
  const actions: RecoveryActions = {
    async fenceEndedAssignments() {
      calls.fence += 1;
      // The fence clears the dead assignment, as the real one does.
      if (facts) facts = { ...facts, assignments: [] };
      return 1;
    },
    async pokeDispatch() {
      calls.poke += 1;
    },
    async record({ step, diagnosis, run: target }) {
      records.push({ step, blocker: diagnosis.blocker.kind });
      if (step === "escalate") escalated.add(target.runId);
    },
    async wasEscalated(_c, runId) {
      return escalated.has(runId);
    },
  };
  const recover = createRecoverStuckQueuedRuns({
    reader: { read: async (): Promise<QueuedRunContext | null> => (facts ? { agentId: "agent-1", issueId: "issue-1", facts } : null) },
    actions,
    clock: { now: () => NOW },
  });
  return { recover, records, calls, setFacts: (f: QueuedRunFacts | null) => (facts = f) };
}

const base: QueuedRunFacts = { runId: "queued-1", queuedSince: new Date(NOW.getTime() - 3_600_000), agentStatus: "idle", holds: [], assignments: [], runningExternalRuns: [] };

describe("recoverStuckQueuedRuns", () => {
  it("fences the dead Dot assignment and asks dispatch to try again", async () => {
    const h = harness({
      ...base,
      assignments: [{ provider: "openai_dot", id: "a1", status: "accepted", runId: "r1", runStatus: "failed", expiresAt: new Date(NOW.getTime() + 3_600_000) }],
    });
    const result = await h.recover([run]);
    expect(result.outcomes).toEqual([{ runId: "queued-1", step: "repair", fenced: 1 }]);
    expect(h.calls).toEqual({ fence: 1, poke: 1 });
    expect(result.nextDueAt).not.toBeNull();
    expect(h.records).toEqual([{ step: "repair", blocker: "ended_assignment" }]);
  });

  it("escalates once, durably, when nothing will wake the run, and never again", async () => {
    const h = harness({ ...base, holds: [{ id: "h1", provider: "muse", runId: "r0", workerUnknown: true, nativeEffectsUnknown: false, createdAt: NOW }] });
    const first = await h.recover([run, run]);
    const second = await h.recover([run]);
    expect(first.outcomes.map((o) => o.step)).toEqual(["escalate"]);
    expect(second.outcomes.map((o) => o.step)).toEqual(["already_escalated"]);
    expect(h.records).toEqual([{ step: "escalate", blocker: "unresolved_hold" }]);
    expect(first.nextDueAt).toBeNull();
  });

  it("gives a real wait a re-check at its wake-up time and records it once", async () => {
    const leaseEnd = new Date(NOW.getTime() + 5 * 60_000);
    const h = harness({
      ...base,
      assignments: [{ provider: "openai_dot", id: "a1", status: "accepted", runId: "r1", runStatus: "running", expiresAt: leaseEnd }],
    });
    const first = await h.recover([run]);
    await h.recover([run]);
    expect(first.outcomes[0]!.step).toBe("wait");
    expect(first.nextDueAt!.getTime()).toBe(NOW.getTime() + 10 * 60_000);
    expect(h.records).toHaveLength(1);
  });

  it("stops repairing after the budget and escalates", async () => {
    const dead = {
      ...base,
      assignments: [{ provider: "openai_dot" as const, id: "a1", status: "accepted", runId: "r1", runStatus: "failed", expiresAt: NOW }],
    };
    const h = harness(dead);
    const steps: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      h.setFacts(dead); // the assignment keeps coming back, so the repair is not working
      steps.push((await h.recover([run])).outcomes[0]!.step);
    }
    expect(steps).toEqual(["repair", "repair", "escalate"]);
  });

  it("forgets a run once it has started", async () => {
    const h = harness(null);
    expect((await h.recover([run])).outcomes).toEqual([{ runId: "queued-1", step: "gone" }]);
  });

  it("keeps going when one run fails to read", async () => {
    const recover = createRecoverStuckQueuedRuns({
      reader: { read: async (_c, runId) => { if (runId === "bad") throw new Error("db down"); return null; } },
      actions: { fenceEndedAssignments: async () => 0, pokeDispatch: async () => {}, record: async () => {}, wasEscalated: async () => false },
      clock: { now: () => NOW },
    });
    const result = await recover([{ ...run, runId: "bad" }, run]);
    expect(result.retryNeeded).toBe(true);
    expect(result.outcomes).toEqual([{ runId: "queued-1", step: "gone" }]);
  });
});
