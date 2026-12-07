import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, completionContracts, createDb, heartbeatRuns, issues,
  nativeRunFinalizations, nativeRunResults } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { listUndispatchedQueuedRuns } from "../queued-run-dispatch-liveness.js";
import { agentQueueLinesForRuns } from "./queued-run-line.js";
import { AgentRunSlotsFull, assertAgentRunSlotFree } from "./run-slot-admission.js";

type Coordinator = "accepted_finalizing" | "finalizing_without_result" | "none";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("agent run slot accounting", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("agent-run-slot-");
    db = createDb(temporary.connectionString);
  });
  afterAll(async () => { await temporary?.cleanup(); });

  async function fixture(coordinator: Coordinator) {
    const companyId = randomUUID(), agentId = randomUUID(), heldIssueId = randomUUID(), otherIssueId = randomUUID();
    const runId = randomUUID(), contractId = randomUUID(), resultId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Slots", issuePrefix: `S${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", adapterType: "process", status: "active",
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } });
    await db.insert(issues).values([
      { id: heldIssueId, companyId, title: "Finalizing task", status: "in_progress", assigneeAgentId: agentId },
      { id: otherIssueId, companyId, title: "Waiting task", status: "todo", assigneeAgentId: agentId },
    ]);
    await db.insert(completionContracts).values({ id: contractId, companyId, issueId: heldIssueId, revision: 1,
      schemaVersion: "paperclip.completion-contract.v1", policyVersion: "test", risk: "standard",
      completionAuthority: "server_arbiter", incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "test", criteria: [] }, canonicalSha256: randomUUID(),
      createdByActorType: "system", createdByActorId: "test" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: heldIssueId,
      runtimeMode: "native", status: "running", contextSnapshot: { issueId: heldIssueId }, completionContractId: contractId,
      startedAt: new Date() });
    if (coordinator === "accepted_finalizing") {
      await db.insert(nativeRunResults).values({ id: resultId, companyId, issueId: heldIssueId, runId,
        completionContractId: contractId, serverFingerprint: randomUUID(), canonicalSha256: randomUUID(),
        schemaStatus: "accepted", resultJson: {} });
    }
    if (coordinator !== "none") {
      await db.insert(nativeRunFinalizations).values({ companyId, issueId: heldIssueId, runId, phase: "workspace_finalizing",
        resultId: coordinator === "accepted_finalizing" ? resultId : null });
    }
    const created = new Date(Date.now() - 60_000);
    const queuedOtherRunId = randomUUID(), queuedHeldRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: queuedOtherRunId, companyId, agentId, status: "queued", contextSnapshot: { issueId: otherIssueId }, createdAt: created },
      { id: queuedHeldRunId, companyId, agentId, status: "queued", contextSnapshot: { issueId: heldIssueId }, createdAt: created },
    ]);
    const claim = (client: typeof db) => assertAgentRunSlotFree(client, { id: queuedOtherRunId, companyId, agentId,
      retryOfRunId: null, contextSnapshot: { issueId: otherIssueId } });
    const undispatched = async (client: typeof db) =>
      (await listUndispatchedQueuedRuns(client, { companyId })).map(run => run.runId);
    const queueLine = async () => agentQueueLinesForRuns(db, companyId, [{ id: queuedOtherRunId, agentId }]);
    return { queuedOtherRunId, queuedHeldRunId, claim, undispatched, queueLine };
  }

  it("frees the agent's slot while an accepted run finalizes its workspace and keeps its task held", async () => {
    const f = await fixture("accepted_finalizing");
    await expect(f.claim(db)).resolves.toBeUndefined();
    const undispatched = await f.undispatched(db);
    expect(undispatched).toContain(f.queuedOtherRunId);
    expect(undispatched).not.toContain(f.queuedHeldRunId);
    expect((await f.queueLine()).has(f.queuedOtherRunId)).toBe(false);
  });

  it.each(["finalizing_without_result", "none"] as const)("still counts a running run toward the slot (%s)", async coordinator => {
    const f = await fixture(coordinator);
    await expect(f.claim(db)).rejects.toBeInstanceOf(AgentRunSlotsFull);
    expect(await f.undispatched(db)).not.toContain(f.queuedOtherRunId);
    expect((await f.queueLine()).get(f.queuedOtherRunId)).toMatchObject({ runningCount: 1, maxConcurrentRuns: 1 });
  });

  it("keeps the slot free and the task held after a new server reads the accepted run", async () => {
    const f = await fixture("accepted_finalizing");
    const restarted = createDb(temporary.connectionString);
    try {
      await expect(f.claim(restarted)).resolves.toBeUndefined();
      const undispatched = await f.undispatched(restarted);
      expect(undispatched).toContain(f.queuedOtherRunId);
      expect(undispatched).not.toContain(f.queuedHeldRunId);
    } finally { await restarted.$client.end(); }
  });
});
