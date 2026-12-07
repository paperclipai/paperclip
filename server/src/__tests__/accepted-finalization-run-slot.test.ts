import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  completionContracts,
  createDb,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { AgentRunSlotsFull, assertAgentRunSlotFree } from "../services/heartbeat/run-slot-admission.js";
import { agentQueueLinesForRuns } from "../services/heartbeat/queued-run-line.js";
import { listUndispatchedQueuedRuns } from "../services/queued-run-dispatch-liveness.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("agent run slots while a native run finalizes an accepted result", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-accepted-finalization-slot-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed(coordinator: "accepted" | "no_result" | "none") {
    const companyId = randomUUID(), agentId = randomUUID(), runningIssueId = randomUUID();
    const queuedIssueId = randomUUID(), runningRunId = randomUUID(), queuedRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Coder", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } }, permissions: {} });
    await db.insert(issues).values([
      { id: runningIssueId, companyId, title: "Closing", status: "in_progress", priority: "medium", assigneeAgentId: agentId },
      { id: queuedIssueId, companyId, title: "Waiting", status: "todo", priority: "medium", assigneeAgentId: agentId },
    ]);
    const [contract] = await db.insert(completionContracts).values({
      companyId, issueId: runningIssueId, revision: 1, schemaVersion: "paperclip.completion-contract/v1",
      policyVersion: "v1", risk: "low", completionAuthority: "agent", incompleteCriteriaPolicy: "block",
      contractJson: {}, canonicalSha256: "a".repeat(64), createdByActorType: "system", createdByActorId: "test",
    }).returning();
    const startedAt = new Date(Date.now() - 60_000);
    await db.insert(heartbeatRuns).values({ id: runningRunId, companyId, agentId, invocationSource: "assignment",
      status: "running", runtimeMode: "native", runtimeModeResolvedAt: startedAt, issueId: runningIssueId,
      nativeIssueId: runningIssueId, startedAt, contextSnapshot: { issueId: runningIssueId },
      completionContractId: contract!.id });
    await db.insert(heartbeatRuns).values({ id: queuedRunId, companyId, agentId, invocationSource: "assignment",
      status: "queued", issueId: queuedIssueId, contextSnapshot: { issueId: queuedIssueId },
      createdAt: new Date(Date.now() - 120_000) });
    if (coordinator !== "none") {
      const [result] = coordinator === "accepted"
        ? await db.insert(nativeRunResults).values({ companyId, issueId: runningIssueId, runId: runningRunId,
          completionContractId: contract!.id, serverFingerprint: `fp-${runningRunId}`, schemaStatus: "accepted",
          resultJson: { terminalState: "succeeded" }, canonicalSha256: "b".repeat(64) }).returning()
        : [null];
      await db.insert(nativeRunFinalizations).values({ runId: runningRunId, companyId, issueId: runningIssueId,
        phase: "workspace_finalizing", resultId: result?.id ?? null });
    }
    return { companyId, agentId, queuedRunId, queuedIssueId, runningRunId };
  }

  async function slotFree(f: Awaited<ReturnType<typeof seed>>) {
    const [queued] = await db.select().from(heartbeatRuns).where(eqId(f.queuedRunId));
    return assertAgentRunSlotFree(db, queued!).then(() => true, (error) => {
      if (error instanceof AgentRunSlotsFull) return false;
      throw error;
    });
  }

  function eqId(id: string) {
    return eq(heartbeatRuns.id, id);
  }

  it("frees the agent's slot for the other queued task and keeps the finalizing run running", async () => {
    const f = await seed("accepted");
    expect(await slotFree(f)).toBe(true);
    const [running] = await db.select().from(heartbeatRuns).where(eqId(f.runningRunId));
    expect(running!.status).toBe("running");
    const lines = await agentQueueLinesForRuns(db, f.companyId, [{ id: f.queuedRunId, agentId: f.agentId }]);
    expect(lines.size).toBe(0);
    const undispatched = await listUndispatchedQueuedRuns(db, { companyId: f.companyId });
    expect(undispatched.map((run) => run.runId)).toEqual([f.queuedRunId]);
  }, 60_000);

  it("still counts a finalizing run without an accepted result", async () => {
    const f = await seed("no_result");
    expect(await slotFree(f)).toBe(false);
    expect(await listUndispatchedQueuedRuns(db, { companyId: f.companyId })).toEqual([]);
  }, 60_000);

  it("still counts a running run without a coordinator row", async () => {
    const f = await seed("none");
    expect(await slotFree(f)).toBe(false);
    expect(await listUndispatchedQueuedRuns(db, { companyId: f.companyId })).toEqual([]);
  }, 60_000);
});
