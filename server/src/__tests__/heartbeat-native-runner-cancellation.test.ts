import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

import { cancelHeartbeatNativeRun } from "../services/heartbeat.js";
import { resolveNativeCancellationStatus } from "../services/native-runtime/native-session-executor.js";

describe("native heartbeat cancellation authority", () => {
  it("does not enter native cancellation for a direct-adapter run", async () => {
    const cancel = vi.fn();

    await expect(cancelHeartbeatNativeRun({
      db: {} as Db,
      runId: "legacy-run",
      reason: "Cancelled by control plane",
      runtimeMode: "legacy",
      cancel,
    })).resolves.toEqual({ decision: null, auditId: null });

    expect(cancel).not.toHaveBeenCalled();
  });

  it("dispatches pause and bulk cancellation through the audited run scope", async () => {
    const db = {} as Db;
    const cancel = vi.fn(async () => ({
      decision: { reasonCode: "cancellation_run_only" },
      auditId: "audit-1",
    }));

    await expect(cancelHeartbeatNativeRun({
      db,
      runId: "run-1",
      reason: "Cancelled due to agent pause",
      runtimeMode: "native",
      cancel,
    })).resolves.toMatchObject({ auditId: "audit-1" });

    expect(cancel).toHaveBeenCalledWith(
      "run-1",
      "Cancelled due to agent pause",
      { db, scope: "run" },
    );
  });

  it("passes the caller identity into the audited native boundary", async () => {
    const cancel = vi.fn(async () => ({ decision: {}, auditId: "audit" }));
    const db = {} as Db, cancellationRequestId = "11111111-1111-4111-8111-111111111111";
    await cancelHeartbeatNativeRun({ db, runId: "run", reason: "Stop", runtimeMode: "native", cancellationRequestId, cancel });
    expect(cancel).toHaveBeenCalledWith("run", "Stop", { db, scope: "run", cancellationRequestId });
  });

  it("tells the native boundary only when this process's stopped startup exited before any provider turn", async () => {
    const cancel = vi.fn(async () => ({ decision: {}, auditId: "audit" }));
    const db = {} as Db;
    await cancelHeartbeatNativeRun({ db, runId: "run", reason: "Recovered durable native run cancellation",
      runtimeMode: "native", localExecutorExitedBeforeProviderTurn: true, cancel });
    expect(cancel).toHaveBeenLastCalledWith("run", "Recovered durable native run cancellation",
      { db, scope: "run", localExecutorExitedBeforeProviderTurn: true });
    await cancelHeartbeatNativeRun({ db, runId: "run", reason: "Stop", runtimeMode: "native", cancel });
    expect(cancel).toHaveBeenLastCalledWith("run", "Stop", { db, scope: "run" });
  });

  it("fails closed when a native cancellation lacks its decision audit", async () => {
    const cancel = vi.fn(async () => ({
      decision: null,
      auditId: null,
    }));

    await expect(cancelHeartbeatNativeRun({
      db: {} as Db,
      runId: "run-2",
      reason: "Cancelled because the agent was terminated",
      runtimeMode: "native",
      cancel,
    })).rejects.toThrow("native_cancellation_outcome_not_audited");
  });

  it("keeps generalized executor cancellation scoped to the requested authority", () => {
    expect(resolveNativeCancellationStatus({
      scope: "run",
      priorIssueStatus: "in_progress",
      agentId: "remote-runner",
    })).toMatchObject({
      statusAction: "preserve",
      toStatus: "in_progress",
      reasonCode: "cancellation_run_only",
      effects: [{ kind: "release_run_resources" }],
    });

    expect(resolveNativeCancellationStatus({
      scope: "issue",
      priorIssueStatus: "in_progress",
      agentId: "remote-runner",
    })).toMatchObject({
      statusAction: "cancelled",
      toStatus: "cancelled",
      reasonCode: "cancellation_issue_authorized",
      effects: [
        { kind: "release_checkout" },
        { kind: "cancel_continuations" },
      ],
    });
  });
});
