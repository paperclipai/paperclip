import { describe, expect, it } from "vitest";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { shouldFastPathWarmControllerRestore } from "./native-session-executor.js";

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
  } as unknown as Parameters<typeof shouldFastPathWarmControllerRestore>[0]["execution"];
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

function makeSshTarget(): AdapterExecutionTarget {
  return {
    kind: "remote",
    transport: "ssh",
    environmentId: "env-ssh-1",
    remoteCwd: "/workspace",
    streamRunLogs: false,
    spec: { host: "example.test", user: "runner" },
  } as unknown as AdapterExecutionTarget;
}

function makeIdentity(overrides?: Partial<{ normalizedSessionId: string; runId: string; runnerInstanceId: string; environmentLeaseId: string }>) {
  return {
    normalizedSessionId: overrides?.normalizedSessionId ?? "session-1",
    runId: overrides?.runId ?? "run-1",
    runnerInstanceId: overrides?.runnerInstanceId ?? "runner-1",
    environmentLeaseId: overrides?.environmentLeaseId ?? "lease-1",
  };
}

describe("shouldFastPathWarmControllerRestore", () => {
  it("returns true for an active retained warm owner reusing an explicitly resumed sandbox with matching on-disk identity", () => {
    expect(shouldFastPathWarmControllerRestore({
      execution: makeExecution({ runId: "run-2" }),
      runnerExecutionTarget: makeSandboxTarget("resumed"),
      retiredContinuityBreak: false,
      retainedRunId: "run-1",
      existingIdentity: makeIdentity({ runId: "run-1" }),
    })).toBe(true);
  });

  it("returns true for an active retained warm owner on a non-sandbox remote target with matching on-disk identity", () => {
    expect(shouldFastPathWarmControllerRestore({
      execution: makeExecution({ runId: "run-2" }),
      runnerExecutionTarget: makeSshTarget(),
      retiredContinuityBreak: false,
      retainedRunId: "run-1",
      existingIdentity: makeIdentity({ runId: "run-1" }),
    })).toBe(true);
  });

  it.each(["created", "replacement", undefined] as const)(
    "returns false for sandbox targets without explicit resumed provenance (outcome=%s)",
    (outcome) => {
      expect(shouldFastPathWarmControllerRestore({
        execution: makeExecution({ runId: "run-2" }),
        runnerExecutionTarget: makeSandboxTarget(outcome),
        retiredContinuityBreak: false,
        retainedRunId: "run-1",
        existingIdentity: makeIdentity({ runId: "run-1" }),
      })).toBe(false);
    },
  );

  it("returns false when no retained warm owner exists or retiredContinuityBreak is set", () => {
    expect(shouldFastPathWarmControllerRestore({
      execution: makeExecution({ runId: "run-2" }),
      runnerExecutionTarget: makeSandboxTarget("resumed"),
      retiredContinuityBreak: false,
      retainedRunId: undefined,
      existingIdentity: makeIdentity({ runId: "run-1" }),
    })).toBe(false);

    expect(shouldFastPathWarmControllerRestore({
      execution: makeExecution({ runId: "run-2" }),
      runnerExecutionTarget: makeSandboxTarget("resumed"),
      retiredContinuityBreak: true,
      retainedRunId: "run-1",
      existingIdentity: makeIdentity({ runId: "run-1" }),
    })).toBe(false);
  });

  it("returns false when on-disk identity is missing, stale, or belongs to a different session", () => {
    expect(shouldFastPathWarmControllerRestore({
      execution: makeExecution({ runId: "run-3" }),
      runnerExecutionTarget: makeSandboxTarget("resumed"),
      retiredContinuityBreak: false,
      retainedRunId: "run-2",
      existingIdentity: null,
    })).toBe(false);

    expect(shouldFastPathWarmControllerRestore({
      execution: makeExecution({ runId: "run-3" }),
      runnerExecutionTarget: makeSandboxTarget("resumed"),
      retiredContinuityBreak: false,
      retainedRunId: "run-2",
      existingIdentity: makeIdentity({ runId: "run-1" }),
    })).toBe(false);

    expect(shouldFastPathWarmControllerRestore({
      execution: makeExecution({ runId: "run-3", sessionId: "session-1" }),
      runnerExecutionTarget: makeSandboxTarget("resumed"),
      retiredContinuityBreak: false,
      retainedRunId: "run-2",
      existingIdentity: makeIdentity({ runId: "run-2", normalizedSessionId: "session-other" }),
    })).toBe(false);
  });
});
