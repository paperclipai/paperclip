import { describe, expect, it, vi } from "vitest";
import { AgentDirectoryOperationBusyError } from "../agent-directory-working-copies.js";
import {
  AgentDirectoryPreparationDeferral,
  prepareWithAgentDirectoryDeferral,
  deferRunForBusyAgentDirectory,
  REATTACH_AGENT_DIRECTORY_WAIT_MS,
} from "./agent-directory-busy.js";
import { collectStoppedInstructionCopyWithRetries } from "../agent-instruction-working-copies.js";

vi.mock("../native-runtime/native-controller-recovery.js", () => ({
  deferNativeRunForBusyAgentDirectory: vi.fn(async () => "deferred"),
}));

describe("agent directory preparation while another run of the agent holds it", () => {
  it("defers an ordinary start at once, with no wait added to the run-start path", async () => {
    const sleep = vi.fn(async () => undefined);
    const prepare = vi.fn(async () => { throw new AgentDirectoryOperationBusyError(); });
    await expect(prepareWithAgentDirectoryDeferral(prepare, { sleep })).rejects.toBeInstanceOf(AgentDirectoryPreparationDeferral);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("lets a reattach wait its turn in process instead of a deferred full re-preparation", async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    let attempts = 0;
    const prepare = vi.fn(async () => {
      attempts += 1;
      if (attempts < 4) throw new AgentDirectoryOperationBusyError();
      return "prepared";
    });
    await expect(prepareWithAgentDirectoryDeferral(prepare, { waitMs: REATTACH_AGENT_DIRECTORY_WAIT_MS, sleep })).resolves.toBe("prepared");
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([100, 200, 400]);
  });

  it("still defers a reattach once its bounded wait runs out", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const sleep = vi.fn(async (ms: number) => { vi.setSystemTime(Date.now() + ms); });
      const prepare = vi.fn(async () => { throw new AgentDirectoryOperationBusyError(); });
      await expect(prepareWithAgentDirectoryDeferral(prepare, { waitMs: 5_000, sleep })).rejects.toBeInstanceOf(AgentDirectoryPreparationDeferral);
      expect(Date.now()).toBeLessThanOrEqual(5_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry other failures", async () => {
    const prepare = vi.fn(async () => { throw new Error("other"); });
    await expect(prepareWithAgentDirectoryDeferral(prepare, { waitMs: 30_000, sleep: async () => undefined })).rejects.toThrow("other");
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("defers a run when error is AgentDirectoryOperationBusyError directly or in cause", async () => {
    const schedule = vi.fn();
    const record = vi.fn(async () => undefined);
    const fakeDb = {} as any;
    const run = { id: "run-1", companyId: "company-1" };

    const outcomeDirect = await deferRunForBusyAgentDirectory(fakeDb, {
      run,
      error: new AgentDirectoryOperationBusyError(),
      schedule,
      record,
    });
    expect(outcomeDirect).toBe("deferred");

    const outcomeCause = await deferRunForBusyAgentDirectory(fakeDb, {
      run,
      error: new Error("wrapper", { cause: new AgentDirectoryOperationBusyError() }),
      schedule,
      record,
    });
    expect(outcomeCause).toBe("deferred");
  });
});

describe("collectStoppedInstructionCopyWithRetries", () => {
  it("retries transient AgentDirectoryOperationBusyError and returns saved copy on success", async () => {
    let attempts = 0;
    const sleep = vi.fn(async () => undefined);
    const collect = vi.fn(async () => {
      attempts += 1;
      if (attempts < 3) throw new AgentDirectoryOperationBusyError();
      return { state: "saved" as const, attempts: 1, nextAttemptAt: null };
    });

    const result = await collectStoppedInstructionCopyWithRetries(collect, { sleep });
    expect(result).toMatchObject({ state: "saved" });
    expect(collect).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("returns null and defers to recovery sweep when AgentDirectoryOperationBusyError persists for non-warm copy", async () => {
    const sleep = vi.fn(async () => undefined);
    const collect = vi.fn(async () => {
      throw new AgentDirectoryOperationBusyError();
    });

    const result = await collectStoppedInstructionCopyWithRetries(collect, { maxBusyAttempts: 3, sleep });
    expect(result).toBeNull();
    expect(collect).toHaveBeenCalledTimes(3);
  });

  it("throws AgentDirectoryOperationBusyError when throwOnExhaustedBusy is true to allow warm session release retry", async () => {
    const sleep = vi.fn(async () => undefined);
    const collect = vi.fn(async () => {
      throw new AgentDirectoryOperationBusyError();
    });

    await expect(
      collectStoppedInstructionCopyWithRetries(collect, { maxBusyAttempts: 3, throwOnExhaustedBusy: true, sleep }),
    ).rejects.toBeInstanceOf(AgentDirectoryOperationBusyError);
    expect(collect).toHaveBeenCalledTimes(3);
  });
});
