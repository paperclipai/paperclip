import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, applyPendingMigrations, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { authorizationService } from "./authorization.js";
import { requestTaskRetry } from "./task-retry.js";

describe("human-directed low-trust work from a board Retry", () => {
  let postgres: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    const externalUrl = process.env.PAPERCLIP_HUMAN_DIRECTED_WORK_TEST_DATABASE_URL;
    if (externalUrl) {
      await applyPendingMigrations(externalUrl);
      db = createDb(externalUrl);
    } else {
      postgres = await startEmbeddedPostgresTestDatabase("human-directed-work-");
      db = createDb(postgres.connectionString);
    }
  }, 30_000);
  afterAll(async () => { await db?.$client.end(); await postgres?.cleanup(); });

  // A projectless task assigned to a reviewer whose boundary names one other
  // project, stopped by a deterministic low-trust setup denial.
  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), failedRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Directed", issuePrefix: `H${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Reviewer", adapterType: "paperclip_runner", status: "idle",
      permissions: { trustPreset: LOW_TRUST_REVIEW_PRESET, authorizationPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET,
        trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, companyId, projectIds: [randomUUID()] } } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Projectless review", status: "blocked", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: failedRunId, companyId, agentId, issueId, status: "failed",
      errorCode: "low_trust_boundary_mismatch", error: "Issue is outside this low-trust boundary.",
      contextSnapshot: { issueId, wakeReason: "issue_monitor_due" }, finishedAt: new Date() });
    return { companyId, agentId, issueId, failedRunId };
  }

  /** Admit a saved Retry receipt into a running successor, as dispatch does. */
  async function admit(f: Awaited<ReturnType<typeof seed>>, requestId: string) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId: f.agentId, issueId: f.issueId,
      status: "running", wakeupRequestId: requestId,
      contextSnapshot: { issueId: f.issueId, wakeReason: "task_retry", wakeSource: "on_demand", wakeTriggerDetail: "manual" } });
    await db.update(agentWakeupRequests).set({ status: "claimed", runId }).where(eq(agentWakeupRequests.id, requestId));
    await db.update(issues).set({ status: "in_progress", executionRunId: runId, checkoutRunId: runId })
      .where(eq(issues.id, f.issueId));
    return runId;
  }

  const readTask = (f: Awaited<ReturnType<typeof seed>>, runId: string) => authorizationService(db).decide({
    actor: { type: "agent", agentId: f.agentId, companyId: f.companyId, runId, source: "agent_jwt" },
    action: "issue:read",
    resource: { type: "issue", companyId: f.companyId, issueId: f.issueId, assigneeAgentId: f.agentId },
  });

  it("lets the board user's own Retry authorize the retried run's exact task", async () => {
    const f = await seed();
    const receipt = await requestTaskRetry({ db, companyId: f.companyId, issueId: f.issueId, actorId: "board-user",
      actorSource: "session", observedRunId: f.failedRunId, idempotencyKey: randomUUID() });
    expect(receipt.accepted).toBe(true);
    const runId = await admit(f, receipt.requestId!);
    await expect(readTask(f, runId)).resolves.toMatchObject({ allowed: true });
  });

  it.each([
    ["restart recovery", { initiatedBy: "restart_recovery" as const, actorSource: "session" as const }],
    ["a provider limit reset", { initiatedBy: "provider_limit_reset" as const, actorSource: "session" as const }],
    ["an agent's Retry grant", { actorSource: "board_key" as const }],
  ])("keeps a Retry requested by %s outside the boundary", async (_label, origin) => {
    const f = await seed();
    const receipt = await requestTaskRetry({ db, companyId: f.companyId, issueId: f.issueId, actorId: "board-user",
      observedRunId: f.failedRunId, idempotencyKey: randomUUID(), ...origin });
    expect(receipt.requestId).toBeTruthy();
    const runId = await admit(f, receipt.requestId!);
    await expect(readTask(f, runId)).resolves.toMatchObject({ allowed: false, reason: "deny_low_trust_boundary" });
  });

  it("does not let a Retry receipt for another task authorize this run", async () => {
    const f = await seed();
    const receipt = await requestTaskRetry({ db, companyId: f.companyId, issueId: f.issueId, actorId: "board-user",
      actorSource: "session", observedRunId: f.failedRunId, idempotencyKey: randomUUID() });
    const runId = await admit(f, receipt.requestId!);
    await db.update(agentWakeupRequests).set({ payload: { issueId: randomUUID(), taskRetry: {} } })
      .where(eq(agentWakeupRequests.id, receipt.requestId!));
    await expect(readTask(f, runId)).resolves.toMatchObject({ allowed: false });
  });
});
