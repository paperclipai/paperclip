import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import type { Db } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (_context: { runId: string }) => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Errored-agent execution-start test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const errorAtExecutionStart = vi.hoisted(() => ({
  armed: null as null | { db: Db; agentId: string },
}));

vi.mock("../services/heartbeat/preparation-timing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat/preparation-timing.js")>();
  return {
    ...actual,
    createHeartbeatPreparationTiming: (runId: string) => {
      const time = actual.createHeartbeatPreparationTiming(runId);
      return async <T>(phase: string, work: () => T | Promise<T>): Promise<T> => {
        const target = errorAtExecutionStart.armed;
        if (phase === "execution_start" && target) {
          errorAtExecutionStart.armed = null;
          const { agents: agentsTable } = await import("@paperclipai/db");
          const { eq: equals } = await import("drizzle-orm");
          await target.db
            .update(agentsTable)
            .set({ status: "error", updatedAt: new Date() })
            .where(equals(agentsTable.id, target.agentId));
        }
        return time(phase as never, work);
      };
    },
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres errored-agent execution-start tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat execution-start gate on an errored agent", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let heartbeat!: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-errored-agent-execution-start-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 20_000);

  beforeEach(() => {
    mockAdapterExecute.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "Errored-agent execution-start test run.",
      provider: "test",
      model: "test-model",
    }));
  });

  afterEach(async () => {
    await heartbeat.drainActiveRunExecutions();
    mockAdapterExecute.mockReset();
    errorAtExecutionStart.armed = null;
    runningProcesses.clear();
    await db.execute(sql`truncate table ${companies} cascade`);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function insertAgent(status = "idle") {
    const companyId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Execution Start Co",
      status: "active",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Execution Start Agent",
      role: "engineer",
      status,
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          intervalSec: 60,
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });

    return { companyId, agentId };
  }

  async function insertQueuedRun(
    companyId: string,
    agentId: string,
    wake: Partial<typeof agentWakeupRequests.$inferInsert>,
    createdAt: Date,
  ) {
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();

    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      runId,
      ...wake,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      wakeupRequestId,
      responsibleUserId: "board-user",
      createdAt,
    });

    return { runId, wakeupRequestId };
  }

  function insertAutomaticRun(companyId: string, agentId: string, createdAt = new Date()) {
    return insertQueuedRun(companyId, agentId, {
      source: "automation",
      triggerDetail: "system",
      requestedByActorType: "system",
      requestedByActorId: "heartbeat_test",
    }, createdAt);
  }

  function insertPersonRecoveryRun(companyId: string, agentId: string, createdAt = new Date()) {
    return insertQueuedRun(companyId, agentId, {
      reason: "task_retry",
      requestedByActorType: "user",
      requestedByActorId: "board-user",
    }, createdAt);
  }

  async function runStatus(runId: string) {
    return db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, error: heartbeatRuns.error })
      .from(heartbeatRuns)
      .where(sql`${heartbeatRuns.id} = ${runId}`)
      .then((rows) => rows[0] ?? null);
  }

  async function agentStatus(agentId: string) {
    return db
      .select({ status: agents.status })
      .from(agents)
      .where(eq(agents.id, agentId))
      .then((rows) => rows[0]?.status ?? null);
  }

  it("cancels an automatic run at execution-start when its agent errored after the claim", async () => {
    const { companyId, agentId } = await insertAgent("idle");
    const { runId } = await insertAutomaticRun(companyId, agentId);
    errorAtExecutionStart.armed = { db, agentId };

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();

    expect(await runStatus(runId)).toMatchObject({
      status: "cancelled",
      error: "Cancelled: agent not invokable at execution-start",
    });
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await agentStatus(agentId)).toBe("error");
  });

  it("does not waive the error gate for an automatic retry queued while the agent is errored", async () => {
    const { companyId, agentId } = await insertAgent("error");
    const failedRunId = await insertFinishedFailedRun(companyId, agentId,
      new Date(Date.now() - 120_000));
    const { runId } = await insertQueuedRun(companyId, agentId, {
      source: "automation",
      triggerDetail: "system",
      requestedByActorType: "system",
      requestedByActorId: "heartbeat_test",
      reason: "transient_failure_retry",
      payload: { retryOfRunId: failedRunId, retryReason: "transient_failure" },
    }, new Date());
    await db.update(heartbeatRuns)
      .set({ retryOfRunId: failedRunId, scheduledRetryReason: "transient_failure" })
      .where(eq(heartbeatRuns.id, runId));

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();

    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await runStatus(runId)).toMatchObject({ status: "queued" });
    expect(await agentStatus(agentId)).toBe("error");
  });

  it("does not promote an automatic retry whose agent errored after the claim", async () => {
    const { companyId, agentId } = await insertAgent("idle");
    const failedRunId = await insertFinishedFailedRun(companyId, agentId,
      new Date(Date.now() - 120_000));
    const { runId } = await insertQueuedRun(companyId, agentId, {
      source: "automation",
      triggerDetail: "system",
      requestedByActorType: "system",
      requestedByActorId: "heartbeat_test",
      reason: "transient_failure_retry",
      payload: { retryOfRunId: failedRunId, retryReason: "transient_failure" },
    }, new Date());
    await db.update(heartbeatRuns)
      .set({ retryOfRunId: failedRunId, scheduledRetryReason: "transient_failure" })
      .where(eq(heartbeatRuns.id, runId));
    errorAtExecutionStart.armed = { db, agentId };

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();

    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await runStatus(runId)).toMatchObject({ status: "cancelled" });
    expect(await agentStatus(agentId)).toBe("error");
  });

  it("claims only the person-requested recovery run on an errored agent and promotes the agent at execution-start", async () => {
    const { companyId, agentId } = await insertAgent("error");
    const { runId: automaticRunId } = await insertAutomaticRun(companyId, agentId, new Date(Date.now() - 60_000));
    const { runId: recoveryRunId } = await insertPersonRecoveryRun(companyId, agentId, new Date());
    const executedRunIds: string[] = [];
    const statusAtExecution: string[] = [];
    mockAdapterExecute.mockImplementation(async (context: { runId: string }) => {
      executedRunIds.push(context.runId);
      statusAtExecution.push(String(await agentStatus(agentId)));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "Errored-agent execution-start test run.", provider: "test", model: "test-model" };
    });

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();

    expect(executedRunIds[0]).toBe(recoveryRunId);
    expect(statusAtExecution[0]).toBe("running");
    expect(await runStatus(recoveryRunId)).toMatchObject({ status: "succeeded" });
    expect(await runStatus(automaticRunId)).toMatchObject({ status: "succeeded" });
  });

  async function insertFinishedFailedRun(
    companyId: string,
    agentId: string,
    finishedAt: Date,
    errorCode = "adapter_runtime_error",
  ) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "failed",
      errorCode,
      responsibleUserId: "board-user",
      createdAt: finishedAt,
      finishedAt,
    });
    return runId;
  }

  function insertConnectionRepairRun(
    companyId: string,
    agentId: string,
    repairSourceRunId: string,
    createdAt = new Date(),
  ) {
    return insertQueuedRun(companyId, agentId, {
      reason: "issue_commented",
      requestedByActorType: "user",
      requestedByActorId: "board-user",
      payload: {
        issueId: "issue-1",
        interactionId: "interaction-1",
        interactionKind: "connection_intent",
        interactionStatus: "accepted",
        repairsProviderAuthentication: true,
        repairSourceRunId,
      },
    }, createdAt);
  }

  it("does not revive an errored agent on a connection-repair stamp whose evidence no longer matches the current error", async () => {
    const { companyId, agentId } = await insertAgent("error");
    const repairSourceRunId = await insertFinishedFailedRun(companyId, agentId,
      new Date(Date.now() - 120_000), "claude_auth_required");
    await insertFinishedFailedRun(companyId, agentId, new Date(Date.now() - 60_000));
    const { runId } = await insertConnectionRepairRun(companyId, agentId, repairSourceRunId);

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();

    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await runStatus(runId)).toMatchObject({ status: "queued" });
    expect(await agentStatus(agentId)).toBe("error");
  });

  it("revives an errored agent on a connection-repair wake when its stamped run is still the current AI-auth failure", async () => {
    const { companyId, agentId } = await insertAgent("error");
    const repairSourceRunId = await insertFinishedFailedRun(companyId, agentId,
      new Date(Date.now() - 60_000), "claude_auth_required");
    const { runId } = await insertConnectionRepairRun(companyId, agentId, repairSourceRunId);
    const statusAtExecution: string[] = [];
    mockAdapterExecute.mockImplementation(async (context: { runId: string }) => {
      statusAtExecution.push(String(await agentStatus(agentId)));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "Errored-agent execution-start test run.", provider: "test", model: "test-model" };
    });

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();

    expect(statusAtExecution[0]).toBe("running");
    expect(await runStatus(runId)).toMatchObject({ status: "succeeded" });
  });

  it("parks the whole queue when the errored agent's reporting chain no longer supports recovery", async () => {
    const { companyId, agentId } = await insertAgent("error");
    const managerId = randomUUID();
    await db.insert(agents).values({ id: managerId, companyId, name: "Gone manager", status: "terminated", adapterType: "codex_local" });
    await db.update(agents).set({ reportsTo: managerId }).where(eq(agents.id, agentId));
    const { runId: recoveryRunId } = await insertPersonRecoveryRun(companyId, agentId, new Date(Date.now() - 60_000));
    const { runId: automaticRunId } = await insertAutomaticRun(companyId, agentId, new Date());

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();

    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await runStatus(recoveryRunId)).toMatchObject({ status: "queued" });
    expect(await runStatus(automaticRunId)).toMatchObject({ status: "queued" });
    expect(await agentStatus(agentId)).toBe("error");
  });
});
