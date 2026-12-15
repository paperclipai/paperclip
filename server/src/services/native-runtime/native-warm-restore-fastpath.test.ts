import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { restoreWarmRunnerdController } from "./native-session-executor.js";

function makeExecution(overrides?: Partial<{ runId: string; sessionId: string; mode: "warm" | "per_turn" }>) {
  return {
    binding: {
      companyId: "company-1",
      agentId: "agent-1",
      issueId: "issue-1",
      runId: overrides?.runId ?? "run-2",
    },
    session: {
      normalizedSessionId: overrides?.sessionId ?? "session-1",
      driverKind: "codex_app_server",
      lifecyclePolicy: { mode: overrides?.mode ?? "warm", idleTtlMs: 60_000 },
    },
    workspace: { cwd: "/workspace" },
    provider: { kind: "codex", model: "gpt-5.4" },
  } as unknown as Parameters<typeof restoreWarmRunnerdController>[0]["execution"];
}

function makeSandboxTarget(outcome: "resumed" | "created" | "replacement" | undefined): AdapterExecutionTarget {
  return {
    kind: "remote",
    transport: "sandbox",
    providerKey: "daytona",
    environmentId: "env-1",
    remoteCwd: "/workspace",
    streamRunLogs: false,
    sandboxLeaseAcquisition: outcome ? { outcome, providerLeaseId: "lease-1" } : undefined,
  } as unknown as AdapterExecutionTarget;
}

function makeMatchingIdentity(runId: string, sessionId = "session-1") {
  return {
    normalizedSessionId: sessionId,
    runId,
    runnerInstanceId: "runner-1",
    environmentLeaseId: "lease-1",
  };
}

describe("restoreWarmRunnerdController fast path", () => {
  const fakeDb = {} as Db;

  it("skips restoreDurableHarnessForExecution on active in-memory warm hit reusing a live sandbox", async () => {
    const restoreDurableHarness = vi.fn(async () => undefined);
    const restoreControllerProjections = vi.fn(async () => false);
    const restoreRunnerCheckpoint = vi.fn(async () => null);
    const restoreRemoteSuspendedCheckpoint = vi.fn(async () => undefined);
    const readDurableIdentity = vi.fn(() => makeMatchingIdentity("run-1"));

    await restoreWarmRunnerdController(
      {
        db: fakeDb,
        execution: makeExecution({ runId: "run-2" }),
        runnerExecutionTarget: makeSandboxTarget("resumed"),
      },
      {
        restoreDurableHarness,
        idleWarmOwnerRunId: () => "run-1",
        readDurableIdentity,
        restoreControllerProjections,
        restoreRunnerCheckpoint,
        restoreRemoteSuspendedCheckpoint,
      },
    );

    expect(restoreDurableHarness).not.toHaveBeenCalled();
    expect(restoreControllerProjections).not.toHaveBeenCalled();
    expect(restoreRunnerCheckpoint).not.toHaveBeenCalled();
    expect(restoreRemoteSuspendedCheckpoint).not.toHaveBeenCalled();
    expect(readDurableIdentity).toHaveBeenCalledTimes(1);
  });

  it("runs full durable harness and controller projection restore when no in-memory warm owner exists", async () => {
    const restoreDurableHarness = vi.fn(async () => undefined);
    const restoreControllerProjections = vi.fn(async () => true);
    const restoreRemoteSuspendedCheckpoint = vi.fn(async () => undefined);

    await restoreWarmRunnerdController(
      {
        db: fakeDb,
        execution: makeExecution({ runId: "run-2" }),
        runnerExecutionTarget: makeSandboxTarget("resumed"),
      },
      {
        restoreDurableHarness,
        idleWarmOwnerRunId: () => undefined,
        readDurableIdentity: () => null,
        restoreControllerProjections,
        restoreRemoteSuspendedCheckpoint,
      },
    );

    expect(restoreDurableHarness).toHaveBeenCalledTimes(1);
    expect(restoreControllerProjections).toHaveBeenCalledTimes(1);
    expect(restoreRemoteSuspendedCheckpoint).toHaveBeenCalledTimes(1);
  });

  it.each(["created", "replacement"] as const)(
    "still restores durable harness backups when sandbox lease acquisition outcome is %s",
    async (outcome) => {
      const restoreDurableHarness = vi.fn(async () => undefined);
      const restoreRunnerCheckpoint = vi.fn(async () => null);

      await restoreWarmRunnerdController(
        {
          db: fakeDb,
          execution: makeExecution({ runId: "run-2" }),
          runnerExecutionTarget: makeSandboxTarget(outcome),
        },
        {
          restoreDurableHarness,
          idleWarmOwnerRunId: () => "run-1",
          readDurableIdentity: () => makeMatchingIdentity("run-1"),
          restoreRunnerCheckpoint,
        },
      );

      expect(restoreDurableHarness).toHaveBeenCalledTimes(1);
      expect(restoreRunnerCheckpoint).not.toHaveBeenCalled();
    },
  );

  it("falls back to durable harness and runner checkpoint restore when on-disk identity is stale or missing", async () => {
    const restoreDurableHarness = vi.fn(async () => undefined);
    const restoreRunnerCheckpoint = vi.fn(async () => null);
    const readDurableIdentity = vi.fn()
      .mockReturnValueOnce(makeMatchingIdentity("run-stale"))
      .mockReturnValueOnce(makeMatchingIdentity("run-stale"));

    await restoreWarmRunnerdController(
      {
        db: fakeDb,
        execution: makeExecution({ runId: "run-3" }),
        runnerExecutionTarget: makeSandboxTarget("resumed"),
      },
      {
        restoreDurableHarness,
        idleWarmOwnerRunId: () => "run-2",
        readDurableIdentity,
        restoreRunnerCheckpoint,
      },
    );

    expect(restoreDurableHarness).toHaveBeenCalledTimes(1);
    expect(restoreRunnerCheckpoint).toHaveBeenCalledTimes(1);
    expect(restoreRunnerCheckpoint).toHaveBeenCalledWith(
      fakeDb,
      { companyId: "company-1", issueId: "issue-1", runId: "run-2" },
      expect.any(String),
      "session-1",
    );
  });

  it("re-checks warm owner after restoreDurableHarness when the owner is evicted mid-restore", async () => {
    let ownerRunId: string | undefined = "run-1";
    const restoreDurableHarness = vi.fn(async () => {
      // Simulate the idle warm session owner being evicted while durable harness restore is awaiting I/O.
      ownerRunId = undefined;
    });
    const restoreControllerProjections = vi.fn(async () => true);
    const restoreRemoteSuspendedCheckpoint = vi.fn(async () => undefined);

    await restoreWarmRunnerdController(
      {
        db: fakeDb,
        execution: makeExecution({ runId: "run-2" }),
        runnerExecutionTarget: makeSandboxTarget("resumed"),
      },
      {
        restoreDurableHarness,
        idleWarmOwnerRunId: () => ownerRunId,
        readDurableIdentity: () => null,
        restoreControllerProjections,
        restoreRemoteSuspendedCheckpoint,
      },
    );

    expect(restoreDurableHarness).toHaveBeenCalledTimes(1);
    expect(restoreControllerProjections).toHaveBeenCalledTimes(1);
    expect(restoreRemoteSuspendedCheckpoint).toHaveBeenCalledTimes(1);
  });
});
