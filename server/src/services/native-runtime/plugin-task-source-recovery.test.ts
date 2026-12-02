import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { agents, companies, completionContracts, createDb, environmentLeases, environments, heartbeatRuns, issues, nativeRunFinalizations, nativeRunResults } from "@paperclipai/db";
import { ISSUE_STATUSES } from "@paperclipai/shared";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { describeEmbeddedPostgres } from "../../__tests__/helpers/native-restart.js";
import { NativeExecutionContext } from "./native-execution-context.js";
import { currentNativeControllerIdentity } from "./native-restart-recovery.js";
import { claimPluginTaskSourceRecovery } from "./plugin-task-source-recovery.js";

// Replaced: the parsers of saved state and the resume lookup, which their own tests cover.
const saved = vi.hoisted(() => ({ identity: {} as Record<string, string>, sourceTask: "" }));
vi.mock("../../vendor/paperclip-runner/index.js", async original => ({ ...(await original<object>()),
  parseNativeExecutionInput: (value: unknown) => value, inspectDurablePrpCheckpointHeader: () => saved.identity }));
vi.mock("./native-runner-checkpoint.js", async original => ({ ...(await original<object>()), loadNativeRunnerCheckpointHeader: async () => "header" }));
vi.mock("../plugin-task-resume.js", async original => ({ ...(await original<object>()), resolvePluginTaskResume: async () => saved.sourceTask }));

describeEmbeddedPostgres("plugin task source recovery", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID(), environmentId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("plugin-task-source-recovery-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Source recovery", issuePrefix: "PSR" });
    await db.insert(agents).values([agentId, otherAgentId].map(id => ({ id, companyId, name: id, adapterType: "paperclip_runner" })));
    await db.insert(environments).values({ id: environmentId, name: "Tasks", driver: "plugin" });
  }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  /** A finished run that left its session on one plugin task, and the run that follows it on another. */
  async function fixture() {
    const issueId = randomUUID(), sourceRunId = randomUUID(), runId = randomUUID(), sourceLeaseId = randomUUID(), leaseId = randomUUID();
    const identity = { runnerInstanceId: randomUUID(), environmentLeaseId: sourceLeaseId, runId: sourceRunId, normalizedSessionId: randomUUID(),
      turnId: "turn", itemId: "item" };
    const sourceTask = randomUUID();
    saved.identity = identity;
    saved.sourceTask = sourceTask;
    const execution = (id: string) => ({ binding: { companyId, agentId, issueId, runId: id }, provider: { kind: "codex" },
      session: { normalizedSessionId: identity.normalizedSessionId } });
    const controller = await currentNativeControllerIdentity();
    await db.insert(issues).values({ id: issueId, companyId, title: "Follow up", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values([
      { id: sourceRunId, companyId, agentId, status: "succeeded", runtimeMode: "native", nativeIssueId: issueId, finishedAt: new Date(0),
        runnerInstanceId: identity.runnerInstanceId, nativeSessionId: identity.normalizedSessionId, runnerProfileJson: { nativeExecutionInput: execution(sourceRunId) } },
      { id: runId, companyId, agentId, status: "running", runtimeMode: "native", nativeIssueId: issueId, runnerProfileJson: { nativeExecutionInput: execution(runId) } }]);
    const [contract] = await db.insert(completionContracts).values({ companyId, issueId, revision: 1, schemaVersion: "paperclip.completion-contract/v1",
      policyVersion: "v1", risk: "low", completionAuthority: "agent", incompleteCriteriaPolicy: "block", contractJson: {},
      canonicalSha256: "a".repeat(64), createdByActorType: "system", createdByActorId: "test" }).returning();
    await db.update(heartbeatRuns).set({ completionContractId: contract!.id }).where(eq(heartbeatRuns.id, sourceRunId));
    const [result] = await db.insert(nativeRunResults).values({ companyId, issueId, runId: sourceRunId, completionContractId: contract!.id,
      serverFingerprint: sourceRunId, schemaStatus: "accepted", resultJson: { terminalState: "succeeded" }, canonicalSha256: "b".repeat(64) }).returning();
    await db.insert(nativeRunFinalizations).values([
      { runId: sourceRunId, companyId, issueId, phase: "committed", resultId: result!.id },
      { runId, companyId, issueId, phase: "observed", leaseOwner: "owner", leaseExpiresAt: new Date(Date.now() + 60_000),
        controllerBootId: controller.bootId, controllerPid: controller.pid }]);
    await db.insert(environmentLeases).values([
      { id: sourceLeaseId, heartbeatRunId: sourceRunId, status: "released", providerLeaseId: sourceTask, metadata: { runnerTaskIdentity: {
        runnerId: identity.runnerInstanceId, leaseId: identity.environmentLeaseId, runId: sourceRunId, sessionId: identity.normalizedSessionId,
        turnId: "turn", itemId: "item" } } },
      { id: leaseId, heartbeatRunId: runId, status: "active", providerLeaseId: randomUUID(), metadata: {} }]
      .map(lease => ({ ...lease, companyId, environmentId, issueId, provider: "plugin:computers:tasks", leasePolicy: "reuse_by_environment" })));
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    const context = new NativeExecutionContext(execution(runId) as never, 60_000);
    const [owner] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, runId));
    context.bindNativeLease({ bootId: owner!.controllerBootId!, leaseOwner: "owner", generation: owner!.controllerGeneration });
    return { issueId, runId, leaseId, sourceTask, claim: () => claimPluginTaskSourceRecovery(db, { companyId, leaseId, context, identity,
      resumeFrom: sourceTask, accountIdentity: "account", codexSourceRecoveryVersion: 1, matchesExecution: () => true }) };
  }

  it.each(ISSUE_STATUSES)("claims the saved session of a task that is %s", async status => {
    const f = await fixture();
    await db.update(issues).set({ status }).where(eq(issues.id, f.issueId));
    await expect(f.claim()).resolves.toMatchObject({ resumeFrom: f.sourceTask, consumerRunId: f.runId, consumerLeaseId: f.leaseId });
  });

  it.each([
    ["the task is reassigned", (f: { issueId: string }) => db.update(issues).set({ assigneeAgentId: otherAgentId }).where(eq(issues.id, f.issueId))],
    ["the run no longer owns the task", (f: { issueId: string }) => db.update(issues).set({ executionRunId: null }).where(eq(issues.id, f.issueId))],
    ["the run ended", (f: { runId: string }) => db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, f.runId))],
    ["the run is being cancelled", (f: { runId: string }) => db.update(heartbeatRuns).set({ resultJson: { nativeCancellation: { requested: true } } })
      .where(eq(heartbeatRuns.id, f.runId))],
  ] as const)("refuses when %s", async (_label, change) => {
    const f = await fixture();
    await change(f);
    await expect(f.claim()).rejects.toThrow("native_source_recovery_ownership_unverified");
  });
});
