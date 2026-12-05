import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { assignedWorkSweep } from "../services/recovery/assigned-work-sweep.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping assigned-work round-trip tests: ${recoveryPostgresSupport.reason}`);

const HOUR = 60 * 60_000;

describePostgres("assigned-work sweep database round trips", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("assigned-work-round-trips-");
    db = createDb(temporary.connectionString);
  }, 240_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  it("sets retryOfRunId for same-agent continuations and queues issue_assigned when newest run belongs to another agent", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Sweep retry parent", issuePrefix: `S${companyId.slice(0, 7)}` });
    const agentA = randomUUID();
    const agentB = randomUUID();
    await db.insert(agents).values([
      { id: agentA, companyId, name: "Agent A", adapterType: "codex_local", status: "idle", adapterConfig: {} },
      { id: agentB, companyId, name: "Agent B", adapterType: "codex_local", status: "idle", adapterConfig: {} },
    ]);
    const oldTime = new Date(Date.now() - 2 * HOUR);
    const sameAgentIssue = randomUUID();
    const reassignedIssue = randomUUID();
    await db.insert(issues).values([
      { id: sameAgentIssue, companyId, title: "Same agent continuation", status: "in_progress", assigneeAgentId: agentA, issueNumber: 1, identifier: `S${companyId.slice(0, 5)}-1`, createdAt: oldTime, updatedAt: oldTime },
      { id: reassignedIssue, companyId, title: "Reassigned continuation", status: "in_progress", assigneeAgentId: agentA, issueNumber: 2, identifier: `S${companyId.slice(0, 5)}-2`, createdAt: oldTime, updatedAt: oldTime },
    ]);
    const runA = randomUUID();
    const runB = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: runA, companyId, agentId: agentA, status: "succeeded", invocationSource: "assignment", triggerDetail: "system", contextSnapshot: { issueId: sameAgentIssue }, createdAt: oldTime, finishedAt: oldTime },
      { id: runB, companyId, agentId: agentB, status: "succeeded", invocationSource: "assignment", triggerDetail: "system", contextSnapshot: { issueId: reassignedIssue }, createdAt: oldTime, finishedAt: oldTime },
    ]);

    const calls: Array<{ agentId: string; opts: Parameters<Parameters<typeof assignedWorkSweep>[1]["enqueueWakeup"]>[1] }> = [];
    const sweep = assignedWorkSweep(db, {
      enqueueWakeup: async (agentId, opts) => {
        calls.push({ agentId, opts });
        return { id: randomUUID() };
      },
    });

    await sweep.checkIssue({ companyId, issueId: sameAgentIssue });
    await sweep.checkIssue({ companyId, issueId: reassignedIssue });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      agentId: agentA,
      opts: {
        source: "automation",
        reason: "issue_continuation_needed",
        contextSnapshot: {
          issueId: sameAgentIssue,
          wakeReason: "issue_continuation_needed",
          previousRunId: runA,
          retryOfRunId: runA,
        },
      },
    });
    expect(calls[1]).toMatchObject({
      agentId: agentA,
      opts: {
        source: "assignment",
        reason: "issue_assigned",
        contextSnapshot: {
          issueId: reassignedIssue,
          wakeReason: "issue_assigned",
        },
      },
    });
    expect(calls[1]?.opts.contextSnapshot.retryOfRunId).toBeUndefined();
    expect(calls[1]?.opts.contextSnapshot.previousRunId).toBeUndefined();
  }, 60_000);
});
