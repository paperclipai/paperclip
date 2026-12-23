import type { Db } from "@paperclipai/db";
import { heartbeatRuns } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { cancelNativeSession, resolveNativeCancellationStatus } from "../native-runtime/index.js";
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

// ATL-2558 / Greptile P1 on paperclip#26959: a Stop that proves the held
// owner's process lineage is dead was acknowledged without releasing the
// ownership hold. The terminal write requires no held owner, matched no row,
// and Stop answered with a still-running run and skipped agent settlement.
describe.skipIf(!runControlPostgresSupport.supported)("native Stop of a run held by a proven-dead owner", () => {
  let db: Db;
  const { fixture } = setupRunControlDatabase("paperclip-heartbeat-native-stop-dead-owner", value => { db = value; });

  async function heldNativeRun() {
    const { company, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status: "running", runtimeMode: "native", runtimeModeResolvedAt: new Date(),
      errorCode: NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE, nativePhase: "terminal_failure",
    }).returning();
    return run;
  }

  it("persists the cancelled run and settles its agent once the acknowledgement releases the hold", async () => {
    const run = await heldNativeRun();
    const deps = callbacks(db);
    // The executor's acknowledgement transaction applies exactly this release
    // after revalidating the stopped-owner proof (see native-session-executor).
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
    expect(deps.setRunStatusFromLive).toHaveBeenCalledTimes(1);
    expect(deps.finalizeAgentStatus).toHaveBeenCalledWith(run.agentId, "cancelled", undefined, expect.any(Object));
  });

  it("leaves an unproven hold running and its agent unsettled", async () => {
    const run = await heldNativeRun();
    const deps = callbacks(db);
    vi.mocked(cancelNativeSession).mockRejectedValueOnce(new NativeRunnerOwnershipUnverifiedError());

    await expect(createHeartbeatRunControl(db, deps).cancelRunInternal(run.id, "Cancelled by a user")).rejects.toBeDefined();

    const persisted = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)).then(rows => rows[0]);
    expect(persisted).toMatchObject({ status: "running", errorCode: NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE });
    expect(deps.finalizeAgentStatus).not.toHaveBeenCalled();
  });
});
