import { randomUUID } from "node:crypto";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySkills,
  costEvents,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  runIdentityContexts,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { createHeartbeatRunOutput } from "../services/heartbeat/run-output.js";
import { heartbeatService, stopTaskDrain } from "../services/heartbeat.js";

describe("createHeartbeatRunOutput.begin concurrency and settlement", () => {
  function makeMockRun(runId: string, companyId: string, agentId: string) {
    return {
      id: runId,
      companyId,
      agentId,
      logStore: null,
      logRef: null,
      logBytes: null,
      lastOutputSeq: 0,
      lastOutputAt: null,
    } as unknown as typeof heartbeatRuns.$inferSelect;
  }

  it("overlaps getCurrentUserRedactionOptions with runLogStore.begin + run row update", async () => {
    const runId = randomUUID();
    const companyId = randomUUID();
    const agentId = randomUUID();
    const events: string[] = [];

    let releaseLogBegin!: () => void;
    let releaseRedaction!: () => void;
    const logBeginGate = new Promise<void>((resolve) => { releaseLogBegin = resolve; });
    const redactionGate = new Promise<void>((resolve) => { releaseRedaction = resolve; });

    const where = vi.fn().mockResolvedValue(undefined);
    const set = vi.fn(() => ({ where }));
    const db = { update: vi.fn(() => ({ set })) } as unknown as Db;

    const runOutput = createHeartbeatRunOutput(db, {
      run: makeMockRun(runId, companyId, agentId),
      runId,
      issueId: null,
      runLogStore: {
        begin: vi.fn(async () => {
          events.push("log_begin:start");
          await logBeginGate;
          events.push("log_begin:end");
          return { store: "local_file" as const, logRef: `runs/${runId}.ndjson` };
        }),
        append: vi.fn(async () => 0),
        enqueue: vi.fn(async () => ({ committed: Promise.resolve(0) })),
        flush: vi.fn(async () => {}),
      },
      identityRedactor: { chunk: (_stream: string, s: string) => s, redact: <T,>(value: T) => value },
      secretKeys: new Set<string>(),
      appendRunEvent: vi.fn(async () => {}),
      getCurrentUserRedactionOptions: vi.fn(async () => {
        events.push("redaction:start");
        await redactionGate;
        events.push("redaction:end");
        return { enabled: false, replacements: [] };
      }),
    });

    const pending = runOutput.begin(makeMockRun(runId, companyId, agentId));
    await vi.waitFor(() => {
      expect(events).toContain("log_begin:start");
      expect(events).toContain("redaction:start");
    });
    expect(events).toEqual(["log_begin:start", "redaction:start"]);

    releaseLogBegin();
    releaseRedaction();
    const result = await pending;
    expect(result.currentUserRedactionOptions).toEqual({ enabled: false, replacements: [] });
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ logStore: "local_file", logRef: `runs/${runId}.ndjson` }),
    );
  });

  it("waits for in-flight heartbeat_runs logRef update to settle before propagating redaction failure", async () => {
    const runId = randomUUID();
    const companyId = randomUUID();
    const agentId = randomUUID();

    let dbUpdateFinished = false;
    let releaseDbUpdate!: () => void;
    const dbUpdateGate = new Promise<void>((resolve) => { releaseDbUpdate = resolve; });

    const where = vi.fn(async () => {
      await dbUpdateGate;
      dbUpdateFinished = true;
    });
    const db = { update: vi.fn(() => ({ set: vi.fn(() => ({ where })) })) } as unknown as Db;

    const runOutput = createHeartbeatRunOutput(db, {
      run: makeMockRun(runId, companyId, agentId),
      runId,
      issueId: null,
      runLogStore: {
        begin: vi.fn(async () => ({ store: "local_file" as const, logRef: `runs/${runId}.ndjson` })),
        append: vi.fn(async () => 0),
        enqueue: vi.fn(async () => ({ committed: Promise.resolve(0) })),
        flush: vi.fn(async () => {}),
      },
      identityRedactor: { chunk: (_stream: string, s: string) => s, redact: <T,>(value: T) => value },
      secretKeys: new Set<string>(),
      appendRunEvent: vi.fn(async () => {}),
      getCurrentUserRedactionOptions: vi.fn(async () => {
        throw new Error("redaction_boom");
      }),
    });

    let settled = false;
    const pending = runOutput
      .begin(makeMockRun(runId, companyId, agentId))
      .catch((err: unknown) => {
        settled = true;
        return err;
      });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(settled).toBe(false);
    expect(dbUpdateFinished).toBe(false);

    releaseDbUpdate();
    const err = await pending;
    expect(dbUpdateFinished).toBe(true);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("redaction_boom");
  });

  it("retains runOutput.handle when heartbeat_runs update fails after runLogStore.begin succeeds", async () => {
    const runId = randomUUID();
    const companyId = randomUUID();
    const agentId = randomUUID();
    const db = {
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn().mockRejectedValue(new Error("db_update_failed")),
        })),
      })),
    } as unknown as Db;

    const runOutput = createHeartbeatRunOutput(db, {
      run: makeMockRun(runId, companyId, agentId),
      runId,
      issueId: null,
      runLogStore: {
        begin: vi.fn(async () => ({ store: "s3_segments" as const, logRef: `runs/${runId}` })),
        append: vi.fn(async () => 0),
        enqueue: vi.fn(async () => ({ committed: Promise.resolve(0) })),
        flush: vi.fn(async () => {}),
      },
      identityRedactor: { chunk: (_stream: string, s: string) => s, redact: <T,>(value: T) => value },
      secretKeys: new Set<string>(),
      appendRunEvent: vi.fn(async () => {}),
      getCurrentUserRedactionOptions: vi.fn(async () => ({ enabled: false, replacements: [] })),
    });

    await expect(runOutput.begin(makeMockRun(runId, companyId, agentId))).rejects.toThrow("db_update_failed");
    expect(runOutput.handle).toEqual({ store: "s3_segments", logRef: `runs/${runId}` });
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("heartbeat execution_start + run_output overlap and pause durability", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const userId = `user-${randomUUID()}`;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("execution-start-run-output-");
    db = createDb(tempDb.connectionString, { maxConnections: 6 });
    await db.insert(authUsers).values({
      id: userId,
      name: "Execution Start Sponsor",
      email: "execution-start-sponsor@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    stopTaskDrain();
    await heartbeatService(db).drainActiveRunExecutions();
    await db.delete(heartbeatRunEvents);
    await db.delete(runIdentityContexts);
    await db.delete(activityLog);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seedCompanyAndAgent(status: "idle" | "paused" = "idle") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Execution Start Co",
      issuePrefix: `ES${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      membershipRole: "operator",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Execution Start Agent",
      role: "engineer",
      status,
      adapterType: "process",
      adapterConfig: {
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      },
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true } },
    });
    return { companyId, agentId };
  }

  it("preserves pause durability (agent_not_invokable) without emitting run started or starting run_output", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent("idle");
    const issueId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Paused agent task",
      status: "in_progress",
      assigneeAgentId: agentId,
      createdByUserId: userId,
      responsibleUserId: userId,
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "assignment",
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      wakeupRequestId,
      status: "queued",
      invocationSource: "assignment",
      triggerDetail: "system",
      issueId,
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
    });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));

    const heartbeat = heartbeatService(db);
    await heartbeat.resumeFreshQueuedRunsAtStartup();
    // Pause the agent while the run is in early preparation, before execution_start.
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
    await heartbeat.drainActiveRunExecutions();

    const [cancelledRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const [cancelledWakeup] = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    const [releasedIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const runEvents = await db
      .select()
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, runId));

    expect(cancelledRun?.status).toBe("cancelled");
    expect(cancelledRun?.errorCode).toBe("agent_not_invokable");
    expect(cancelledRun?.logRef).toBeNull();
    expect(cancelledWakeup?.status).toBe("cancelled");
    expect(releasedIssue?.executionRunId).toBeNull();
    expect(runEvents.some((e) => e.message === "run started")).toBe(false);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("persists logRef, records run started, and emits execution_start + run_output spans on invokable runs", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent("idle");
    const issueId = randomUUID();
    const runId = randomUUID();

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Invokable agent task",
      status: "todo",
      assigneeAgentId: agentId,
      createdByUserId: userId,
      responsibleUserId: userId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "queued",
      invocationSource: "assignment",
      triggerDetail: "system",
      issueId,
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
    });

    const previousEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    const manager = new AsyncLocalStorageContextManager().enable();
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    context.setGlobalContextManager(manager);
    trace.setGlobalTracerProvider(provider);
    try {
      const heartbeat = heartbeatService(db);
      await heartbeat.resumeFreshQueuedRunsAtStartup();
      await heartbeat.drainActiveRunExecutions();

      const [finishedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      const runEvents = await db
        .select()
        .from(heartbeatRunEvents)
        .where(eq(heartbeatRunEvents.runId, runId));

      expect(finishedRun?.status).toBe("succeeded");
      expect(finishedRun?.logRef).not.toBeNull();
      expect(runEvents.some((e) => e.message === "run started")).toBe(true);

      await provider.forceFlush();
      const spanNames = new Set(exporter.getFinishedSpans().map((s) => s.name));
      expect(spanNames).toContain("heartbeat.prepare.execution_start");
      expect(spanNames).toContain("heartbeat.prepare.run_output");
    } finally {
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", previousEndpoint);
      trace.disable();
      context.disable();
      await provider.shutdown();
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});
