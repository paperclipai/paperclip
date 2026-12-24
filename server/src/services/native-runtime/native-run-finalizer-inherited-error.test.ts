import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, completionContracts, createDb, heartbeatRunEvents,
  heartbeatRuns, issues, nativeRunFinalizations, nativeRunResults } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { buildNativeCompletionContract } from "./completion-contracts.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import { nativeSha256 } from "./canonical.js";
import { NATIVE_PROVIDER_OVERLOADED_MESSAGE } from "./native-provider-failure.js";
import { readPersistedNativeFailureEvidence } from "./native-provider-failure-evidence.js";
import { finalizeNativeRun } from "./native-run-finalizer.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("native finalizer error fields vs an inherited retry error", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-finalizer-inherited-");
    db = createDb(temporary.connectionString);
  });
  afterAll(async () => { await temporary?.cleanup(); });

  // A fresh-session retry row is inserted with the previous run's stop reason
  // already on it (native-provider-capacity-retry), and neither the promotion
  // to queued nor the claim to running clears those fields. When the retry run
  // itself fails with a classified provider failure, the finalizer must record
  // the current failure, not the inherited one.
  async function seedRetryRun() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    const contractId = randomUUID(), resultId = randomUUID();
    const sessionId = randomUUID();
    const runnerInstanceId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Inherited error", issuePrefix: `IE${companyId.slice(0, 5).toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Retry worker", adapterType: "paperclip_runner", status: "active" });
    const issue = { id: issueId, identifier: "IE-1", title: "Inherited retry fixture", description: null, workMode: "standard" };
    await db.insert(issues).values({ id: issueId, companyId, title: issue.title, status: "in_progress", assigneeAgentId: agentId });
    const contractJson = buildNativeCompletionContract(issue as never, { revision: 1 });
    const contractSha = nativeSha256({
      schemaVersion: "paperclip.completion-contract.v1", policyVersion: "paperclip.completion-policy.v1",
      risk: "low", completionAuthority: "agent_claim_policy", contract: contractJson,
    });
    await db.insert(completionContracts).values({ id: contractId, companyId, issueId, revision: 1,
      schemaVersion: "paperclip.completion-contract.v1", policyVersion: "paperclip.completion-policy.v1",
      risk: "low", completionAuthority: "agent_claim_policy", incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson, canonicalSha256: contractSha,
      createdByActorType: "system", createdByActorId: "test" });
    const execution = buildNativeExecutionInput({
      companyId, agentId, runId, provider: "codex",
      issue, taskPrompt: "Write the brief once.",
      workspace: { id: runId, cwd: process.cwd(), repoUrl: null, repoRef: null, branchName: null },
      normalizedSessionId: sessionId, runtimeContext: nativeRuntimeContextFixture(),
      lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
      completionContract: { id: contractId, sha256: contractSha,
        schemaVersion: "paperclip.completion-contract.v1", contract: contractJson },
    });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId,
      nativeSessionId: sessionId, runnerInstanceId, runtimeMode: "native", status: "failed", finishedAt: new Date(),
      completionContractId: contractId, completionContractSha256: contractSha,
      runnerProfileJson: { mode: "native", nativeExecutionInput: execution },
      // What materializeNativeFreshSessionRetry inserts and later steps leave in place.
      error: "previous run stopped: native_environment_blocker", errorCode: "native_environment_blocker",
      contextSnapshot: { issueId } });
    const resultJson = { result: { schema: "paperclip.run_result.v1", reportedWorkDisposition: "blocked",
        summary: "The provider rejected the turn.", completionClaim: { contractRevision: contractJson.revision,
          objectiveSatisfied: false, criteria: [], remainingWork: [] },
        continuation: null, evidence: [], verification: [], attentionRequests: [], artifacts: [] },
      terminal: { schema: "paperclip.prp.terminal.v1", runTerminalState: "failed", turnTerminalState: "failed",
        reportedWorkDisposition: "blocked" } };
    await db.insert(nativeRunResults).values({ id: resultId, companyId, issueId, runId,
      completionContractId: contractId, turnId: "turn", serverFingerprint: randomUUID(),
      canonicalSha256: randomUUID(), schemaStatus: "accepted", resultJson });
    await db.insert(nativeRunFinalizations).values({ companyId, issueId, runId, phase: "retryable_failure", resultId });

    const event = {
      schema: "paperclip.prp.event.v1", runId, normalizedSessionId: sessionId, turnId: "turn",
      sourceInstanceId: runnerInstanceId, sourceEventId: `${runnerInstanceId}:1`, sourceSeq: 1,
      sourceKind: "runner", eventType: "turn.failed", schemaVersion: 1, priority: 0,
      emittedAt: "2026-01-01T00:00:00.000Z",
      payload: { status: "failed", error: { codexErrorInfo: "serverOverloaded", message: "private provider text" } },
    };
    await db.insert(heartbeatRunEvents).values({ companyId, agentId, runId, seq: 1, eventType: "turn.failed",
      payload: { prpEvent: event }, sourceInstanceId: runnerInstanceId, sourceEventId: event.sourceEventId,
      sourceSeq: 1, sourcePayloadSha256: nativeSha256(event), protocolSchemaVersion: 1 });

    const read = async () => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]!;
    return { runId, read };
  }

  it("records the current provider failure over the inherited retry error", async () => {
    const f = await seedRetryRun();
    await finalizeNativeRun({ db, runId: f.runId, workspaceFinalizeStatus: "failed", projectRunStatus: true });
    const run = await f.read();
    expect(run.errorCode).toBe("native_provider_overloaded");
    expect(run.error).toBe(NATIVE_PROVIDER_OVERLOADED_MESSAGE);
  });

  it("keeps a cancellation's own fields when the retry run was cancelled before finalization", async () => {
    const f = await seedRetryRun();
    const cancelledError = "stopped by user";
    await db.update(heartbeatRuns).set({ status: "cancelled", error: cancelledError, errorCode: "user_cancelled" })
      .where(eq(heartbeatRuns.id, f.runId));
    await finalizeNativeRun({ db, runId: f.runId, workspaceFinalizeStatus: "failed", projectRunStatus: true });
    const run = await f.read();
    expect(run.status).toBe("cancelled");
    expect(run.error).toBe(cancelledError);
    expect(run.errorCode).toBe("user_cancelled");
  });
});
