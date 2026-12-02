import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { agents, companies, completionContracts, createDb, environmentLeases, environments, heartbeatRuns, issues, nativeRunFinalizations, nativeRunResults } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { describeEmbeddedPostgres } from "../../__tests__/helpers/native-restart.js";
import { currentNativeControllerIdentity } from "./native-restart-recovery.js";
import { inspectRemoteWarmSessionRecovery } from "./remote-warm-session-recovery.js";

// The saved execution input is the only replaced part: its schema is covered by its own tests.
const saved = vi.hoisted(() => ({ runId: "" }));
vi.mock("../../vendor/paperclip-runner/index.js", async original => ({ ...(await original<object>()),
  parseNativeExecutionInput: () => ({ binding: { runId: saved.runId },
    session: { driverKind: "acpx_runtime", lifecyclePolicy: { mode: "warm", idleTimeoutMs: 1 } } }) }));

describeEmbeddedPostgres("warm session recovery revalidation", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID(), environmentId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("remote-warm-session-recovery-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Warm recovery", issuePrefix: "WSR" });
    await db.insert(agents).values([agentId, otherAgentId].map(id => ({ id, companyId, name: id, adapterType: "paperclip_runner" })));
    await db.insert(environments).values({ id: environmentId, name: "Remote", driver: "sandbox" });
  }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  /** A finished run whose warm session outlived its controller, and the run that follows it, as dispatch leaves them. */
  async function fixture() {
    const issueId = randomUUID(), priorRunId = randomUUID(), runId = randomUUID(), leaseId = randomUUID(), providerLeaseId = randomUUID();
    const identity = { runId: priorRunId, normalizedSessionId: randomUUID(), runnerInstanceId: randomUUID(), environmentLeaseId: randomUUID(),
      turnId: "turn", itemId: "item" };
    const controller = await currentNativeControllerIdentity();
    await db.insert(issues).values({ id: issueId, companyId, title: "Follow up", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values([
      { id: priorRunId, companyId, agentId, status: "succeeded", runtimeMode: "native", nativeIssueId: issueId, finishedAt: new Date(0) },
      { id: runId, companyId, agentId, status: "running", runtimeMode: "native", nativeIssueId: issueId }]);
    const [contract] = await db.insert(completionContracts).values({ companyId, issueId, revision: 1, schemaVersion: "paperclip.completion-contract/v1",
      policyVersion: "v1", risk: "low", completionAuthority: "agent", incompleteCriteriaPolicy: "block", contractJson: {},
      canonicalSha256: "a".repeat(64), createdByActorType: "system", createdByActorId: "test" }).returning();
    await db.update(heartbeatRuns).set({ completionContractId: contract!.id }).where(eq(heartbeatRuns.id, priorRunId));
    const [result] = await db.insert(nativeRunResults).values({ companyId, issueId, runId: priorRunId, completionContractId: contract!.id,
      serverFingerprint: priorRunId, schemaStatus: "accepted", resultJson: { terminalState: "succeeded" }, canonicalSha256: "b".repeat(64) }).returning();
    await db.insert(nativeRunFinalizations).values([
      { runId: priorRunId, companyId, issueId, phase: "committed", resultId: result!.id, controllerBootId: randomUUID(), controllerPid: 2 ** 22 + 1,
        controllerHostHash: controller.hostHash, controllerProcessStartedAt: new Date(0) },
      { runId, companyId, issueId, phase: "observed", leaseOwner: "owner", leaseExpiresAt: new Date(Date.now() + 60_000),
        controllerBootId: controller.bootId, controllerPid: controller.pid }]);
    await db.insert(environmentLeases).values([
      { id: identity.environmentLeaseId, heartbeatRunId: priorRunId, status: "expired" },
      { id: leaseId, heartbeatRunId: runId, status: "active" }].map(lease => ({ ...lease, companyId, environmentId, issueId, provider: "remote",
      providerLeaseId, leasePolicy: "reuse_by_environment", metadata: { remoteCwd: "." } })));
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    saved.runId = priorRunId;
    const recovery = await inspectRemoteWarmSessionRecovery({ db, identity, matchesExecution: () => true, canReuseProcess: () => true,
      execution: { binding: { runId, companyId, agentId, issueId } } as never,
      target: { kind: "remote", transport: "sandbox", leaseId, environmentId, providerKey: "remote", remoteCwd: ".",
        sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId } } as never,
      readControlState: () => ({ identity, commands: [], committedEvents: [{ eventType: "run.terminal", envelope: identity }] }),
      loadCheckpoint: () => ({ identity: { runId: priorRunId, companyId, issueId, agentId, sessionId: identity.normalizedSessionId },
        driverKind: "acpx_runtime", providerSessionId: "provider", activeTurnId: null, pendingRuntimeRequests: [] }) as never });
    return { issueId, runId, revalidate: () => recovery!.revalidate("owner") };
  }

  // A comment starts a run on a task that stays in review until the agent checks
  // it out, and a verified answer runs on a task that stays blocked.
  it.each(["todo", "in_progress", "in_review", "blocked"])("resumes the saved session of a task that is %s", async status => {
    const f = await fixture();
    await db.update(issues).set({ status }).where(eq(issues.id, f.issueId));
    await expect(f.revalidate()).resolves.toBeUndefined();
  });

  it.each(["done", "cancelled", "backlog"])("refuses a task that became %s while the run started", async status => {
    const f = await fixture();
    await db.update(issues).set({ status }).where(eq(issues.id, f.issueId));
    await expect(f.revalidate()).rejects.toThrow("warm_recovery_refused=current_run_not_admitted");
  });

  it.each([
    ["the task is reassigned", (f: { issueId: string }) => db.update(issues).set({ assigneeAgentId: otherAgentId }).where(eq(issues.id, f.issueId))],
    ["the run no longer owns the task", (f: { issueId: string }) => db.update(issues).set({ executionRunId: null }).where(eq(issues.id, f.issueId))],
    ["the run ended", (f: { runId: string }) => db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, f.runId))],
    ["the run is being cancelled", (f: { runId: string }) => db.update(heartbeatRuns).set({ resultJson: { nativeCancellation: { requested: true } } })
      .where(eq(heartbeatRuns.id, f.runId))],
  ] as const)("refuses an in-review task when %s", async (_label, change) => {
    const f = await fixture();
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, f.issueId));
    await change(f);
    await expect(f.revalidate()).rejects.toThrow("warm_recovery_refused=current_run_not_admitted");
  });
});
