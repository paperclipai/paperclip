import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRunSlotsFull, assertAgentRunSlotFree, instanceMaxConcurrentRuns } from "../services/heartbeat/run-slot-admission.js";

function fakeTx(answers: Array<Record<string, number>>) {
  const queue = [...answers];
  const query = { from: () => query, where: async () => [queue.shift()] };
  return { select: () => query } as unknown as Parameters<typeof assertAgentRunSlotFree>[0];
}

const run = () => ({ id: randomUUID(), companyId: randomUUID(), agentId: randomUUID(), retryOfRunId: null, contextSnapshot: {} });

describe("run slot admission", () => {
  const previous = process.env.PAPERCLIP_MAX_CONCURRENT_RUNS;
  afterEach(() => {
    if (previous === undefined) delete process.env.PAPERCLIP_MAX_CONCURRENT_RUNS;
    else process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = previous;
  });

  it("reads the instance limit only from a positive integer", () => {
    expect(instanceMaxConcurrentRuns({})).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "0" })).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "abc" })).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "2" })).toBe(2);
  });

  it("keeps the per-agent slot rule without an instance limit", async () => {
    delete process.env.PAPERCLIP_MAX_CONCURRENT_RUNS;
    await expect(assertAgentRunSlotFree(fakeTx([{ count: 0 }, { limit: 1 }]), run())).resolves.toBeUndefined();
    await expect(assertAgentRunSlotFree(fakeTx([{ count: 1 }, { limit: 1 }]), run())).rejects.toBeInstanceOf(AgentRunSlotsFull);
  });

  it("leaves a run queued while the instance already runs its limit", async () => {
    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "2";
    await expect(assertAgentRunSlotFree(fakeTx([{ count: 0 }, { limit: 1 }, { count: 1 }]), run())).resolves.toBeUndefined();
    await expect(assertAgentRunSlotFree(fakeTx([{ count: 0 }, { limit: 1 }, { count: 2 }]), run()))
      .rejects.toMatchObject({ name: "AgentRunSlotsFull", running: 2, limit: 2 });
  });
});
