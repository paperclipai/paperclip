import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.ts";
import { heartbeatService } from "../services/heartbeat.ts";
import { recoveryService } from "../services/recovery/service.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const ADAPTER = "repair_suppression_test";

async function waitForTerminal(heartbeat: ReturnType<typeof heartbeatService>, runId: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await heartbeat.getRun(runId);
    if (run && !["queued", "running", "scheduled_retry"].includes(run.status)) return run;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return heartbeat.getRun(runId);
}

describeEmbeddedPostgres("heartbeat suppresses a disposition repair before dispatch (#16816)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  const execute = vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false }));

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-repair-suppression-");
    db = createDb(tempDb.connectionString);
    registerServerAdapter({
      type: ADAPTER,
      execute,
      testEnvironment: async () => ({ adapterType: ADAPTER, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 20_000);

  afterAll(async () => {
    unregisterServerAdapter(ADAPTER);
    await db?.$client.end({ timeout: 0 });
    await tempDb?.cleanup();
  });

  it("cancels the repair with a never-started receipt, without calling the adapter or holding the task", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), sourceRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Repair suppression", issuePrefix: `R${companyId.slice(0, 6)}`,
      defaultResponsibleUserId: "fixture-owner" });
    await db.insert(authUsers).values({ id: "fixture-owner", name: "Fixture owner", email: "fixture-owner@example.test",
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalId: "fixture-owner", principalType: "user",
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: ADAPTER,
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Ship the change", status: "in_progress",
      assigneeAgentId: agentId, responsibleUserId: "fixture-owner" });
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId, invocationSource: "on_demand", status: "succeeded",
      runtimeMode: "legacy", finishedAt: new Date(), contextSnapshot: { issueId }, livenessState: "blocked",
      resultJson: { summary: "Waiting for approval." } });
    const heartbeat = heartbeatService(db, { runtimeEnv: {} });

    // Queue the repair without dispatching it, as the stranded-work sweep does
    // in the window after a confirmation is accepted. The next run then files a
    // new confirmation before the queued repair reaches dispatch.
    const recovery = recoveryService(db, {
      enqueueWakeup: async (targetAgentId, opts) => db.transaction(async tx => {
        const [wake] = await tx.insert(agentWakeupRequests).values({ companyId, agentId: targetAgentId, source: "automation",
          reason: opts?.reason, payload: opts?.payload, idempotencyKey: opts?.idempotencyKey, status: "queued" }).returning();
        const [run] = await tx.insert(heartbeatRuns).values({ companyId, agentId: targetAgentId, invocationSource: "automation",
          status: "queued", runtimeMode: "legacy", wakeupRequestId: wake.id, contextSnapshot: opts?.contextSnapshot }).returning();
        await tx.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));
        return run;
      }),
    });
    expect(await recovery.reconcileLegacyContinuation(sourceRunId)).toBe("queued");
    const [repair] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.status, "queued"));
    expect(repair).toBeDefined();
    await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "request_confirmation", status: "pending",
      payload: { version: 1, prompt: "Approve the push?" } });

    await heartbeat.resumeQueuedRuns();
    const settled = await waitForTerminal(heartbeat, repair.id);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);

    expect(settled).toMatchObject({ status: "cancelled", errorCode: "legacy_disposition_repair_suppressed",
      error: "Disposition repair suppressed: durable_wait" });
    expect(settled?.resultJson).toMatchObject({
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      cancellation: { source: "control_plane", expected: true, initiator: { type: "system" } },
    });
    expect(execute).not.toHaveBeenCalled();
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, repair.id));
    expect(events.some(event => event.eventType === "adapter.invoke")).toBe(false);

    await heartbeat.reconcileStrandedAssignedIssues();
    const holds = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, companyId));
    expect(holds.filter(action => action.cause === "legacy_execution_requires_reconciliation")).toHaveLength(0);
    expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();
  }, 30_000);
});
