import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { environmentLeases } from "@paperclipai/db";
import type { AdapterSandboxExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { prepareSandboxStopAndRetain } from "./sandbox-stop-and-retain.js";
import { readSystemRecovery } from "./system-recovery-state.js";
import { recoverRetainedWorkspace } from "./workspace-recovery.js";
import { action, db, seed, useWorkspaceRecoveryFixture } from "./__tests__/workspace-recovery-fixture.js";

const targets = vi.hoisted(() => new Map<string, AdapterSandboxExecutionTarget>());
vi.mock("./environment-execution-target.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./environment-execution-target.js")>();
  return {
    ...actual,
    resolveEnvironmentExecutionTarget: async (
      input: Parameters<typeof actual.resolveEnvironmentExecutionTarget>[0],
    ) => (input.leaseId ? targets.get(input.leaseId) : undefined) ?? actual.resolveEnvironmentExecutionTarget(input),
  };
});

describe("workspace recovery pending cleanup lease expiry", () => {
  useWorkspaceRecoveryFixture(targets);

  const leaseRow = async (id: string) =>
    (await db.select().from(environmentLeases).where(eq(environmentLeases.id, id)))[0]!;

  it("reclaims an expired pendingCleanupInFlight stop-and-retain fence instead of staying in agent_stop_unconfirmed", async () => {
    const f = await seed();
    await db.update(environmentLeases).set({
      status: "active",
      releasedAt: null,
      cleanupStatus: null,
      metadata: sql`${environmentLeases.metadata} - 'remoteExecutionTermination' - 'sandboxStopAndRetainReceipt' - 'sandboxStopAndRetain'`,
    }).where(eq(environmentLeases.id, f.lease.id));
    const prepared = await prepareSandboxStopAndRetain(db, await leaseRow(f.lease.id));
    expect(prepared).toBeTruthy();
    const deadAttemptId = randomUUID();
    await db.update(environmentLeases).set({
      metadata: sql`${environmentLeases.metadata} || ${JSON.stringify({
        pendingCleanupAttemptId: deadAttemptId,
        pendingCleanupInFlight: true,
        pendingCleanupLeaseExpiresAtMs: Date.now() - 1_000,
        pendingCleanupController: { pid: 999, bootId: "dead-boot", hostHash: "dead-host", attemptId: deadAttemptId },
      })}::jsonb`,
    }).where(eq(environmentLeases.id, f.lease.id));
    f.runtime.retryPendingSandboxTeardown.mockResolvedValue({
      providerLeaseId: f.providerLeaseId,
      state: "stopped",
    });
    await recoverRetainedWorkspace(f.input);
    expect(f.runtime.retryPendingSandboxTeardown).toHaveBeenCalled();
    expect(readSystemRecovery((await action(f.actionId)).evidence)?.state).toBe("complete");
    const updatedLease = await leaseRow(f.lease.id);
    expect(updatedLease.metadata?.pendingCleanupController).toBeUndefined();
    expect(await readFile(path.join(f.host, "saved.txt"), "utf8")).toBe("finished work\n");
  });

  it.each(["live_expiry", "missing_expiry"] as const)(
    "keeps a %s pendingCleanupInFlight fence deferred as agent_stop_unconfirmed",
    async (mode) => {
      const f = await seed();
      await db.update(environmentLeases).set({
        status: "active",
        releasedAt: null,
        cleanupStatus: null,
        metadata: sql`${environmentLeases.metadata} - 'remoteExecutionTermination' - 'sandboxStopAndRetainReceipt' - 'sandboxStopAndRetain'`,
      }).where(eq(environmentLeases.id, f.lease.id));
      const prepared = await prepareSandboxStopAndRetain(db, await leaseRow(f.lease.id));
      expect(prepared).toBeTruthy();
      const base = await leaseRow(f.lease.id);
      const nextMeta: Record<string, unknown> = { ...(base.metadata ?? {}), pendingCleanupInFlight: true };
      if (mode === "live_expiry") nextMeta.pendingCleanupLeaseExpiresAtMs = Date.now() + 60_000;
      else delete nextMeta.pendingCleanupLeaseExpiresAtMs;
      await db.update(environmentLeases).set({ metadata: nextMeta }).where(eq(environmentLeases.id, f.lease.id));
      await recoverRetainedWorkspace(f.input);
      expect(f.runtime.retryPendingSandboxTeardown).not.toHaveBeenCalled();
      expect(readSystemRecovery((await action(f.actionId)).evidence)).toMatchObject({
        state: "awaiting_evidence",
        failure: { code: "agent_stop_unconfirmed", retryClass: "recheck_evidence" },
      });
    },
  );
});
