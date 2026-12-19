import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";
import { assertRunClaimGateOpen, RunClaimGateClosed } from "../services/heartbeat/claim-gate.ts";
import { claimQueuedNativeReviewRun } from "../services/native-runtime/native-review-dispatch.ts";

const adapterState = vi.hoisted(() => ({
  executions: [] as Array<{ runId: string; adapterType: string }>,
}));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn((adapterType: string) => ({
      supportsLocalAgentJwt: false,
      execute: async (ctx: { runId: string }) => {
        adapterState.executions.push({ runId: ctx.runId, adapterType });
        return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "stub run",
          provider: "stub", model: "stub-model" };
      },
    })),
  };
});

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

const CODEX = { adapterType: "codex_local", adapterConfig: { command: "codex", model: "stub-codex" } };
const CLAUDE = { adapterType: "claude_local", adapterConfig: { command: "claude", model: "stub-claude" } };

describeDb("run claim gate", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let heartbeat!: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("run-claim-gate-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 60_000);

  afterEach(async () => {
    await heartbeat.drainActiveRunExecutions();
    adapterState.executions.length = 0;
    runningProcesses.clear();
    await db.execute(sql`truncate table ${companies} cascade`);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function setup() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Claim gate Co", status: "active",
      issuePrefix: `G${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Claim gate agent", role: "general", status: "idle",
      adapterType: CODEX.adapterType, adapterConfig: CODEX.adapterConfig,
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 3600, wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
    return { companyId, agentId };
  }

  async function insertQueuedRun(companyId: string, agentId: string, context: Record<string, unknown> | null = null) {
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(agentWakeupRequests).values({ id: wakeupRequestId, companyId, agentId, source: "on_demand", triggerDetail: "manual",
      status: "queued", runId, requestedByActorType: "user", requestedByActorId: "board-user", payload: { manualUserWake: true } });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", triggerDetail: "manual",
      status: "queued", wakeupRequestId, contextSnapshot: context });
    return { runId, wakeupRequestId };
  }

  const runRow = (runId: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0]!);
  const wakeRow = (wakeId: string) => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId)).then((rows) => rows[0]!);
  const stamped = (run: { runnerProfileJson: unknown }) =>
    ((run.runnerProfileJson as { adapterDispatch?: { adapterType?: string } } | null)?.adapterDispatch?.adapterType ?? null);

  async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (done(value)) return value;
      if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  const admissionKey = (companyId: string, agentId: string) => `paperclip:external-admission:${companyId}:${agentId}`;

  async function holdAdmissionLock(companyId: string, agentId: string) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let taken!: () => void;
    const lockTaken = new Promise<void>((resolve) => { taken = resolve; });
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${admissionKey(companyId, agentId)},0))`);
      taken();
      await released;
    });
    await lockTaken;
    return { release: async () => { release(); await holder; } };
  }

  async function advisoryWaiters(count: number) {
    await waitFor(() => db.execute(sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())`)
      .then((rows) => Number((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0)), (n) => n >= count);
  }

  it("claims on the first pass and runs on the agent adapter when the adapter still matches", async () => {
    const f = await setup();
    const { runId } = await insertQueuedRun(f.companyId, f.agentId);
    const claimed = await heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId);
    expect(claimed.map((r) => r.id)).toEqual([runId]);
    const run = await waitFor(() => runRow(runId), (r) => r.status === "succeeded");
    expect(stamped(run)).toBe("codex_local");
    expect(adapterState.executions).toEqual([{ runId, adapterType: "codex_local" }]);
  });

  it("keeps the run queued when the adapter changes after the claim read the agent, then runs it on the new adapter", async () => {
    const f = await setup();
    const { runId, wakeupRequestId } = await insertQueuedRun(f.companyId, f.agentId);
    const first = await holdAdmissionLock(f.companyId, f.agentId);
    const pass = heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId);
    await advisoryWaiters(1);
    await db.update(agents).set({ adapterType: CLAUDE.adapterType, adapterConfig: CLAUDE.adapterConfig }).where(eq(agents.id, f.agentId));
    const secondHolder = (async () => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      const holder = db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${admissionKey(f.companyId, f.agentId)},0))`);
        await released;
      });
      return { release: async () => { release(); await holder; } };
    })();
    await advisoryWaiters(2);
    await first.release();
    expect(await pass).toEqual([]);
    const held = await runRow(runId);
    expect(held.status).toBe("queued");
    expect(held.error).toBeNull();
    expect(stamped(held)).toBeNull();
    expect((await wakeRow(wakeupRequestId)).status).toBe("queued");
    expect(adapterState.executions).toEqual([]);
    await (await secondHolder).release();
    const run = await waitFor(() => runRow(runId), (r) => ["succeeded", "failed"].includes(r.status));
    expect(run.status).toBe("succeeded");
    expect(stamped(run)).toBe("claude_local");
    expect(adapterState.executions).toEqual([{ runId, adapterType: "claude_local" }]);
  });

  it("opens on a matching adapter or a missing agent and closes on a mismatch", async () => {
    const f = await setup();
    const run = { companyId: f.companyId, agentId: f.agentId };
    await expect(assertRunClaimGateOpen(db, run, "codex_local")).resolves.toBeUndefined();
    await expect(assertRunClaimGateOpen(db, { companyId: f.companyId, agentId: randomUUID() }, "codex_local")).resolves.toBeUndefined();
    const closed = await assertRunClaimGateOpen(db, run, "claude_local").catch((error: unknown) => error);
    expect(closed).toBeInstanceOf(RunClaimGateClosed);
    expect(closed).toMatchObject({ expectedAdapterType: "claude_local", currentAdapterType: "codex_local" });
  });

  it("refuses a native review claim stamped for a replaced adapter without claiming anything", async () => {
    const f = await setup();
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "Review target", status: "in_review",
      assigneeAgentId: f.agentId, issueNumber: 1, identifier: "G-1" });
    const context = { issueId, nativeReviewInteractionId: randomUUID(), nativeReviewDecisionId: randomUUID() };
    const { runId, wakeupRequestId } = await insertQueuedRun(f.companyId, f.agentId, context);
    const run = await runRow(runId);
    const input = { run, agentNameKey: "claim gate agent", claimedAt: new Date(), claimValues: { status: "running" as const } };
    const refused = await claimQueuedNativeReviewRun(db as unknown as Db, { ...input, expectedAdapterType: "claude_local" })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RunClaimGateClosed);
    expect(refused).toMatchObject({ expectedAdapterType: "claude_local", currentAdapterType: "codex_local" });
    expect((await runRow(runId)).status).toBe("queued");
    expect((await wakeRow(wakeupRequestId)).status).toBe("queued");
    const [issue] = await db.select({ executionRunId: issues.executionRunId }).from(issues).where(eq(issues.id, issueId));
    expect(issue?.executionRunId).toBeNull();
    await expect(claimQueuedNativeReviewRun(db as unknown as Db, { ...input, expectedAdapterType: "codex_local" })).resolves.toBeNull();
  });
});
