import type { Db } from "@paperclipai/db";
import { heartbeatRuns } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../../errors.js";
import { cancelNativeSession, NativeCancellationPendingRecoveryError, resolveNativeCancellationStatus } from "../native-runtime/index.js";
import {
  NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE,
  NativeRunnerOwnershipUnverifiedError,
  nativeStoppedOwnerHoldRelease,
} from "../native-runtime/native-runner-ownership.js";
import { createHeartbeatRunControl } from "./run-control.js";
import { callbacks, runControlPostgresSupport, setupRunControlDatabase } from "./__tests__/run-control-fixtures.js";

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../local-service-supervisor.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../local-service-supervisor.js")>(),
  terminateLocalService: vi.fn(async () => undefined),
}));
vi.mock("../native-runtime/index.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../native-runtime/index.js")>(),
  cancelNativeSession: vi.fn(),
}));

describe.skipIf(!runControlPostgresSupport.supported)("native Stop outcomes", () => {
  let db: Db;
  const { fixture } = setupRunControlDatabase("paperclip-heartbeat-native-stop-pending", value => { db = value; });

  async function startingNativeRun() {
    const { company, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status: "running", runtimeMode: "native", runtimeModeResolvedAt: new Date(),
    }).returning();
    return run;
  }

  // Staging: an operator Stop arrived while a remote native session took longer
  // than the 30s startup wait to open. The Stop was durably recorded and later
  // honored by the startup owner, but the request answered HTTP 500.
  it.each([
    ["startup wait timed out", () => new NativeCancellationPendingRecoveryError()],
    ["remote owner acknowledgement timed out", () => new Error("native_cancellation_pending_recovery")],
  ])("answers a recorded but unacknowledged Stop (%s) with a pending conflict", async (_label, failure) => {
    const run = await startingNativeRun();
    const deps = callbacks(db);
    vi.mocked(cancelNativeSession).mockRejectedValueOnce(failure());
    const error = await createHeartbeatRunControl(db, deps)
      .cancelRunInternal(run.id, "Cancelled by a user", { resultJson: { cancelledByActorType: "user", cancelledByUserId: "user-1" } })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 409, details: { code: "native_stop_pending", runId: run.id } });
    // Pending is not a cancellation receipt: no terminal transition or release.
    expect(deps.setRunStatusFromLive).not.toHaveBeenCalled();
    expect(deps.finalizeAgentStatus).not.toHaveBeenCalled();
    expect(deps.startNextQueuedRunForAgent).not.toHaveBeenCalled();
    const current = await deps.getRun(run.id);
    expect(current?.status).toBe("running");
    // The Stop intent itself stays recorded for the startup owner to honor.
    expect(current?.resultJson).toMatchObject({ cancellation: expect.any(Object), startupCancellation: expect.any(Object) });
  });

  // Production (PAPERCLIP-BACKEND-BJ): the run finished on its remote owner
  // before that owner received the Stop. The request answered HTTP 500.
  it("answers a Stop that lost the race with run completion like a Stop on a finished run", async () => {
    const run = await startingNativeRun();
    const deps = callbacks(db);
    vi.mocked(cancelNativeSession).mockImplementationOnce(async () => {
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date(), resultJson: { summary: "done" } })
        .where(eq(heartbeatRuns.id, run.id));
      throw new Error("native_cancellation_run_settled");
    });
    const settled = await createHeartbeatRunControl(db, deps).cancelRunInternal(run.id, "Cancelled by a user");
    expect(settled).toMatchObject({ id: run.id, status: "succeeded" });
    // The completed outcome stands: no cancellation transition or release.
    expect(deps.setRunStatusFromLive).not.toHaveBeenCalled();
    expect(deps.finalizeAgentStatus).not.toHaveBeenCalled();
    expect(deps.startNextQueuedRunForAgent).not.toHaveBeenCalled();
  });

  it("keeps other native Stop failures unchanged", async () => {
    const run = await startingNativeRun();
    const deps = callbacks(db);
    const failure = new Error("native_cancellation_intent_conflict");
    vi.mocked(cancelNativeSession).mockRejectedValueOnce(failure);
    await expect(createHeartbeatRunControl(db, deps).cancelRunInternal(run.id)).rejects.toBe(failure);
    expect(deps.setRunStatusFromLive).not.toHaveBeenCalled();
  });

  async function heldNativeRun() {
    const { company, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status: "running", runtimeMode: "native", runtimeModeResolvedAt: new Date(),
      errorCode: NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE, nativePhase: "terminal_failure",
    }).returning();
    return run;
  }

  it("persists a cancelled run and settles its agent once Stop releases a proven-dead owner hold", async () => {
    const run = await heldNativeRun();
    const deps = callbacks(db);
    vi.mocked(cancelNativeSession).mockImplementationOnce(async () => {
      await db.update(heartbeatRuns).set({
        ...nativeStoppedOwnerHoldRelease(),
        resultJson: { nativeCancellation: { schema: "paperclip.native-cancellation.v1", dispatchState: "acknowledged", dispatched: false } },
      }).where(eq(heartbeatRuns.id, run.id));
      return { dispatched: false, decision: resolveNativeCancellationStatus({ scope: "run", priorIssueStatus: "in_progress", agentId: run.agentId }),
        decisionId: null, auditId: "native-cancellation-audit" };
    });
    const cancelled = await createHeartbeatRunControl(db, deps).cancelRunInternal(run.id, "Cancelled by a user");
    expect(cancelled).toMatchObject({ id: run.id, status: "cancelled" });
    const persisted = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)).then(rows => rows[0]);
    expect(persisted).toMatchObject({ status: "cancelled", finishedAt: expect.any(Date) });
    expect(persisted?.resultJson).toMatchObject({ nativeCancellation: { dispatchState: "acknowledged" } });
    expect(deps.finalizeAgentStatus).toHaveBeenCalledWith(run.agentId, "cancelled", undefined, expect.any(Object));
  });

  it("leaves an unproven owner hold running and its agent unsettled", async () => {
    const run = await heldNativeRun();
    const deps = callbacks(db);
    vi.mocked(cancelNativeSession).mockRejectedValueOnce(new NativeRunnerOwnershipUnverifiedError());
    await expect(createHeartbeatRunControl(db, deps).cancelRunInternal(run.id, "Cancelled by a user")).rejects.toBeDefined();
    const persisted = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)).then(rows => rows[0]);
    expect(persisted).toMatchObject({ status: "running", errorCode: NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE });
    expect(deps.finalizeAgentStatus).not.toHaveBeenCalled();
  });
});
