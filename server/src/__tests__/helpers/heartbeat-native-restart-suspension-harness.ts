import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { expect, vi } from "vitest";
import {
  agents,
  authUsers,
  companyMemberships,
  completionContracts,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  nativeRunFinalizations,
  workspaceOperations,
} from "@paperclipai/db";
import * as controllerProcess from "../../services/controller-process-identity.js";
import { heartbeatService } from "../../services/heartbeat.js";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { reconcileNativeFinalizations } from "../../services/native-runtime/native-finalization-reconciler.js";
import { currentNativeControllerIdentity } from "../../services/native-runtime/native-restart-recovery.js";
import { PaperclipControlPlanePort } from "../../services/native-runtime/paperclip-control-plane-port.js";
import { OWNABLE_KINDS } from "../../services/recovery/ownership-registry.js";
import {
  CONTROL_PLANE_CONFORMANCE_OPEN,
  CONTROL_PLANE_CONFORMANCE_RESULT,
  CONTROL_PLANE_CONFORMANCE_TERMINAL,
} from "../../vendor/paperclip-runner/testing.js";
import { type nativeRestartFixture } from "./native-restart.js";

export type NativeRestartFixture = ReturnType<typeof nativeRestartFixture>;

export function createNativeRestartSuspensionHarness(fixture: NativeRestartFixture) {
  async function freshExecutionAgent() {
    const db = createDb(fixture.current.temporary.connectionString, { maxConnections: 4 });
    const [template] = await db.select().from(agents).where(eq(agents.id, fixture.current.agentId));
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId: template.companyId,
      name: "Isolated useful recovery execution",
      role: template.role,
      status: "active",
      adapterType: template.adapterType,
      adapterConfig: template.adapterConfig,
      runtimeConfig: template.runtimeConfig,
      permissions: template.permissions,
    });
    return { db, agentId };
  }

  async function seedRecoverableRun(label: string, isolatedAgent = false) {
    const isolated = isolatedAgent ? await freshExecutionAgent() : undefined;
    const f = await fixture.seedRun(label, isolated?.db, { agentId: isolated?.agentId });
    await instanceSettingsService(f.db).updateExperimental({ enableNativeRunner: true });
    const userId = randomUUID();
    await f.db.insert(authUsers).values({
      id: userId,
      name: "Operator",
      email: `${userId}@example.invalid`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await f.db.insert(companyMemberships).values({
      companyId: fixture.current.companyId,
      principalType: "user",
      principalId: userId,
      membershipRole: "owner",
    });
    await f.db
      .update(heartbeatRuns)
      .set({ responsibleUserId: userId, completionContractId: null, completionContractSha256: null })
      .where(eq(heartbeatRuns.id, f.runId));
    return f;
  }

  async function shutdownDispositions(
    db: Awaited<ReturnType<typeof seedRecoverableRun>>["db"],
    runId: string,
  ) {
    const events = await db
      .select()
      .from(heartbeatRunEvents)
      .where(
        and(
          eq(heartbeatRunEvents.runId, runId),
          eq(heartbeatRunEvents.eventType, "native.recovery.transition"),
        ),
      );
    return events.map((event) => (event.payload as Record<string, unknown> | null)?.runnerDisposition);
  }

  /** A run whose provider turn ended and whose result this boot's controller accepted. */
  async function seedAcceptedResult(
    label: string,
    leaseOwner: (runnerInstanceId: string) => string,
  ) {
    const f = await seedRecoverableRun(label);
    const [contract] = await f.db
      .select()
      .from(completionContracts)
      .where(eq(completionContracts.issueId, f.issueId));
    await f.db
      .update(heartbeatRuns)
      .set({
        completionContractId: contract.id,
        completionContractSha256: contract.canonicalSha256,
      })
      .where(eq(heartbeatRuns.id, f.runId));
    const controller = await currentNativeControllerIdentity();
    const leaseExpiresAt = new Date(Date.now() + 20 * 60_000);
    await f.db
      .update(nativeRunFinalizations)
      .set({
        leaseOwner: leaseOwner(f.native.runnerInstanceId),
        leaseExpiresAt,
        controllerBootId: controller.bootId,
        // Local-positive accepted-result fixtures model the actual executor claim.
        controllerHostHash: (await controllerProcess.currentControllerProcess()).hostHash,
        controllerPid: controller.pid,
        controllerProcessStartedAt: controller.processStartedAt,
        controllerGeneration: 1,
      })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    const [prepared] = await f.db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, f.runId));
    const identity = {
      companyId: fixture.current.companyId,
      issueId: f.issueId,
      runId: f.runId,
      agentId: fixture.current.agentId,
      sessionId: prepared.nativeSessionId!,
    };
    const port = new PaperclipControlPlanePort(f.db, {
      ...identity,
      completionContractId: prepared.completionContractId!,
      completionContractSha256: prepared.completionContractSha256!,
      sourceInstanceId: prepared.runnerInstanceId!,
      controlPlaneSourceInstanceId: `${label}-control`,
    });
    await port.openRun({
      ...CONTROL_PLANE_CONFORMANCE_OPEN,
      identity,
      sourceInstanceId: prepared.runnerInstanceId!,
    });
    const { revision, criterionIds } = f.native.completionContract;
    await port.completeRun({
      result: {
        ...CONTROL_PLANE_CONFORMANCE_RESULT,
        completionClaim: {
          ...CONTROL_PLANE_CONFORMANCE_RESULT.completionClaim,
          contractRevision: revision,
          criteria: criterionIds.map((criterionId) => ({
            criterionId,
            status: "satisfied" as const,
            evidenceRefs: ["event:2"],
          })),
        },
      },
      terminal: CONTROL_PLANE_CONFORMANCE_TERMINAL,
      callerResultId: `${label}-result`,
    });
    // The detached controller had begun local workspace finalization.
    await f.db.insert(workspaceOperations).values({
      companyId: fixture.current.companyId,
      issueId: f.issueId,
      heartbeatRunId: f.runId,
      phase: "workspace_finalize",
      status: "running",
      cwd: fixture.current.runtimeRoot,
    });
    const [accepted] = await f.db
      .select()
      .from(nativeRunFinalizations)
      .where(eq(nativeRunFinalizations.runId, f.runId));
    expect(accepted).toMatchObject({ phase: "workspace_finalizing", resultId: expect.any(String) });
    return { ...f, leaseExpiresAt };
  }

  /** RC-41: a hard kill leaves the accepted result leased to a controller that no longer exists. */
  async function killedController(
    f: Awaited<ReturnType<typeof seedAcceptedResult>>,
    controller: {
      bootId: string;
      pid: number;
      processStartedAt: Date | null;
      hostHash?: string | null;
    },
  ) {
    await f.db
      .update(nativeRunFinalizations)
      .set({
        controllerBootId: controller.bootId,
        controllerPid: controller.pid,
        controllerProcessStartedAt: controller.processStartedAt,
        ...(Object.hasOwn(controller, "hostHash")
          ? { controllerHostHash: controller.hostHash ?? null }
          : {}),
      })
      .where(eq(nativeRunFinalizations.runId, f.runId));
  }

  function acceptedRunKinds(f: Awaited<ReturnType<typeof seedAcceptedResult>>) {
    const kind = OWNABLE_KINDS.find((candidate) => candidate.id === "native_accepted_result_lease");
    if (!kind?.listForRuns) throw new Error("Native accepted-result run listing required");
    const listForRuns = kind.listForRuns;
    return [
      {
        ...kind,
        listInProgress: async (db: typeof f.db) => ({
          records: await listForRuns(db, [f.runId]),
          truncated: false,
        }),
      },
    ];
  }

  async function restart(f: Awaited<ReturnType<typeof seedAcceptedResult>>) {
    const providerDispatch = vi.fn(() => {
      throw new Error("an accepted result must not open another provider turn");
    });
    const next = heartbeatService(f.db, { nativeSessionBackendFactory: providerDispatch });
    try {
      await next.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      await reconcileNativeFinalizations(f.db, [f.runId]);
    } finally {
      await next.drainActiveRunExecutions();
    }
    expect(providerDispatch).not.toHaveBeenCalled();
    const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const [owner] = await f.db
      .select()
      .from(nativeRunFinalizations)
      .where(eq(nativeRunFinalizations.runId, f.runId));
    return { run, owner };
  }

  return {
    freshExecutionAgent,
    seedRecoverableRun,
    shutdownDispositions,
    seedAcceptedResult,
    killedController,
    acceptedRunKinds,
    restart,
  };
}

export const deadController = (hostHash: string | null) => ({
  bootId: randomUUID(),
  pid: 2_000_000_001,
  processStartedAt: new Date(Date.now() - 60_000),
  hostHash,
});
