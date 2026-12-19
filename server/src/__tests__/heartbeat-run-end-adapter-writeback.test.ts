import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentRuntimeState,
  agentTaskSessions,
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const adapterState = vi.hoisted(() => ({
  executions: [] as Array<{ runId: string; adapterType: string }>,
  hold: null as Promise<void> | null,
  failRunIds: new Set<string>(),
  jitterMs: 0,
  onExecute: null as ((runId: string) => Promise<void>) | null,
}));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn((adapterType: string) => ({
      supportsLocalAgentJwt: false,
      execute: async (ctx: { runId: string }) => {
        adapterState.executions.push({ runId: ctx.runId, adapterType });
        if (adapterState.hold) await adapterState.hold;
        if (adapterState.jitterMs) await new Promise((resolve) => setTimeout(resolve, Math.random() * adapterState.jitterMs));
        if (adapterState.failRunIds.has(ctx.runId)) throw new Error("stub adapter failure");
        await adapterState.onExecute?.(ctx.runId);
        return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "stub run",
          provider: "stub", model: "stub-model", sessionId: `${adapterType}-session-${ctx.runId.slice(0, 8)}` };
      },
    })),
  };
});

const { heartbeatService } = await import("../services/heartbeat.ts");
const { agentService } = await import("../services/agents.ts");
const { createHeartbeatRunState } = await import("../services/heartbeat/run-state.ts");
const { runningProcesses } = await import("../adapters/index.ts");

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping run-end adapter write-back tests: ${support.reason ?? "unsupported environment"}`);
}

const CODEX = { adapterType: "codex_local", adapterConfig: { model: "codex-test-model", modelReasoningEffort: "high" } };
const CLAUDE = { adapterType: "claude_local", adapterConfig: { model: "claude-test-model", effort: "high" } };

describeDb("run-end write-back after an adapter change", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let heartbeat!: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("run-end-adapter-writeback-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    adapterState.onExecute = async (runId) => {
      const [run] = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      const issueId = (run?.contextSnapshot as Record<string, unknown> | null)?.issueId;
      if (typeof issueId === "string") await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, issueId));
    };
  }, 60_000);

  afterEach(async () => {
    adapterState.hold = null;
    adapterState.failRunIds.clear();
    adapterState.jitterMs = 0;
    await heartbeat.drainActiveRunExecutions();
    adapterState.executions.length = 0;
    runningProcesses.clear();
    await db.execute(sql`truncate table ${companies} cascade`);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function setup(input: { maxConcurrentRuns?: number; name?: string } = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const userId = `owner-${randomUUID()}`;
    await db.insert(companies).values({ id: companyId, name: "Write-back Co", status: "active",
      issuePrefix: `W${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@writeback.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: input.name ?? "Switching agent", role: "general",
      status: "idle", adapterType: CODEX.adapterType, adapterConfig: CODEX.adapterConfig,
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 3600, wakeOnDemand: true, maxConcurrentRuns: input.maxConcurrentRuns ?? 1 } },
      permissions: {} });
    return { companyId, agentId, userId };
  }

  async function insertIssue(companyId: string, agentId: string, title = "Synthetic task") {
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title, status: "in_progress", assigneeAgentId: agentId });
    return issueId;
  }

  async function insertQueuedRun(companyId: string, agentId: string, issueId: string, requester: string) {
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(agentWakeupRequests).values({ id: wakeupRequestId, companyId, agentId, source: "on_demand", triggerDetail: "manual",
      status: "queued", runId, requestedByActorType: "user", requestedByActorId: requester, payload: { manualUserWake: true, issueId } });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", triggerDetail: "manual",
      status: "queued", wakeupRequestId, contextSnapshot: { issueId } });
    return runId;
  }

  function switchAdapter(f: { agentId: string; userId: string }, to: typeof CODEX | typeof CLAUDE) {
    return agentService(db).update(f.agentId, { adapterType: to.adapterType, adapterConfig: to.adapterConfig },
      { recordRevision: { createdByUserId: f.userId, source: "patch" } });
  }

  function holdExecutions() {
    let release!: () => void;
    adapterState.hold = new Promise<void>((resolve) => { release = resolve; });
    return () => { adapterState.hold = null; release(); };
  }

  async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (done(value)) return value;
      if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  const runRow = (runId: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0]!);
  const runtimeRow = (agentId: string) =>
    db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId)).then((rows) => rows[0] ?? null);
  const sessionRows = (agentId: string) => db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId));
  const skipEvents = (runId: string) => db.select({ level: heartbeatRunEvents.level, payload: heartbeatRunEvents.payload })
    .from(heartbeatRunEvents)
    .where(and(eq(heartbeatRunEvents.runId, runId), sql`${heartbeatRunEvents.payload}->>'reason' = 'agent_adapter_changed'`));

  async function switchDuringRun(options: { fail?: boolean } = {}) {
    const f = await setup();
    const issueId = await insertIssue(f.companyId, f.agentId);
    await db.insert(agentTaskSessions).values({ companyId: f.companyId, agentId: f.agentId, adapterType: CODEX.adapterType,
      taskKey: issueId, sessionParamsJson: { sessionId: "codex-earlier" }, sessionDisplayId: "codex-earlier" });
    await db.insert(agentRuntimeState).values({ agentId: f.agentId, companyId: f.companyId, adapterType: CODEX.adapterType,
      sessionId: "codex-earlier", stateJson: {} });
    const release = holdExecutions();
    const runId = await insertQueuedRun(f.companyId, f.agentId, issueId, f.userId);
    if (options.fail) adapterState.failRunIds.add(runId);
    await heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId);
    await waitFor(() => runRow(runId), (r) => r.status === "running");
    await waitFor(async () => adapterState.executions.length, (n) => n === 1);

    await switchAdapter(f, CLAUDE);
    const afterSwitch = await runtimeRow(f.agentId);
    expect(afterSwitch).toMatchObject({ adapterType: CLAUDE.adapterType, sessionId: null });
    expect(await sessionRows(f.agentId)).toHaveLength(0);

    release();
    await waitFor(() => runRow(runId), (r) => ["succeeded", "failed"].includes(r.status));
    await heartbeat.drainActiveRunExecutions();
    return { ...f, issueId, runId };
  }

  it("success path: a manual switch during the run keeps the new adapter; the old session is not written back", async () => {
    const f = await switchDuringRun();
    expect((await runRow(f.runId)).status).toBe("succeeded");
    expect(adapterState.executions.map((e) => e.adapterType)).toEqual([CODEX.adapterType]);
    const runtime = await runtimeRow(f.agentId);
    expect(runtime?.adapterType).toBe(CLAUDE.adapterType);
    expect(runtime?.sessionId ?? null).toBeNull();
    expect(runtime?.lastRunId ?? null).not.toBe(f.runId);
    expect((await sessionRows(f.agentId)).filter((s) => s.adapterType === CODEX.adapterType)).toHaveLength(0);
    const events = await skipEvents(f.runId);
    expect(events.map((e) => [e.level, (e.payload as Record<string, unknown>).target]).sort())
      .toEqual([["warn", "runtime_state"], ["warn", "task_session"]]);
    expect(events[0]!.payload).toMatchObject({ runAdapterType: CODEX.adapterType, currentAdapterType: CLAUDE.adapterType });
  });

  it("failure path: a run that fails after a manual switch does not re-save its old session", async () => {
    const f = await switchDuringRun({ fail: true });
    expect((await runRow(f.runId)).status).toBe("failed");
    const runtime = await runtimeRow(f.agentId);
    expect(runtime?.adapterType).toBe(CLAUDE.adapterType);
    expect(runtime?.sessionId ?? null).toBeNull();
    expect((await sessionRows(f.agentId)).filter((s) => s.adapterType === CODEX.adapterType)).toHaveLength(0);
    expect((await skipEvents(f.runId)).map((e) => (e.payload as Record<string, unknown>).target).sort())
      .toEqual(["runtime_state", "task_session"]);
  });

  it("same-adapter runs are unaffected: runtime state and task session are written, no warning", async () => {
    const f = await setup();
    const issueId = await insertIssue(f.companyId, f.agentId);
    const runId = await insertQueuedRun(f.companyId, f.agentId, issueId, f.userId);
    await heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId);
    await waitFor(() => runRow(runId), (r) => r.status === "succeeded");
    await heartbeat.drainActiveRunExecutions();
    const runtime = await runtimeRow(f.agentId);
    expect(runtime).toMatchObject({ adapterType: CODEX.adapterType, sessionId: `codex_local-session-${runId.slice(0, 8)}` });
    const sessions = (await sessionRows(f.agentId)).filter((s) => s.lastRunId === runId);
    expect(sessions.map((s) => [s.adapterType, s.taskKey, s.sessionDisplayId]))
      .toEqual([[CODEX.adapterType, issueId, `codex_local-session-${runId.slice(0, 8)}`]]);
    expect(await skipEvents(runId)).toHaveLength(0);
  });

  it("the guard waits for an uncommitted adapter change and then skips the stale write", async () => {
    const f = await setup();
    const issueId = await insertIssue(f.companyId, f.agentId);
    const runState = createHeartbeatRunState(db);
    let releaseHolder!: () => void;
    const holderReleased = new Promise<void>((resolve) => { releaseHolder = resolve; });
    let holderLocked!: () => void;
    const holderReady = new Promise<void>((resolve) => { holderLocked = resolve; });
    const holder = db.transaction(async (tx) => {
      await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, f.agentId)).for("no key update");
      await tx.update(agents).set({ adapterType: CLAUDE.adapterType, adapterConfig: CLAUDE.adapterConfig }).where(eq(agents.id, f.agentId));
      holderLocked();
      await holderReleased;
    });
    await holderReady;
    let settled = false;
    let skippedTo: string | null = null;
    const write = runState.upsertTaskSession({ companyId: f.companyId, agentId: f.agentId, adapterType: CODEX.adapterType,
      taskKey: issueId, sessionParamsJson: { sessionId: "codex-late" }, sessionDisplayId: "codex-late", lastRunId: null,
      lastError: null, onSkippedForAdapterChange: async (current) => { skippedTo = current; } })
      .finally(() => { settled = true; });
    try {
      const waiting = await waitFor(() => db.execute(sql`select count(*)::int as n from pg_stat_activity
        where wait_event_type = 'Lock' and query ilike '%from "agents"%for share%'`)
        .then((r) => Number((r as unknown as Array<{ n: number }>)[0]?.n ?? 0)), (n) => n > 0 || settled, 5_000);
      expect(settled).toBe(false);
      expect(waiting).toBeGreaterThan(0);
    } finally {
      releaseHolder();
      await holder;
    }
    expect(await write).toBeNull();
    expect(skippedTo).toBe(CLAUDE.adapterType);
    expect(await sessionRows(f.agentId)).toHaveLength(0);
  });

  it("concurrent dispatch with repeated manual switches: no deadlock, every run settles, state follows the agent", async () => {
    adapterState.jitterMs = 150;
    const fixtures = await Promise.all([0, 1, 2].map((i) => setup({ maxConcurrentRuns: 2, name: `Member ${i} (synthetic)` })));
    const runIds: string[] = [];
    const runsOf = new Map<string, Set<string>>();
    for (const f of fixtures) {
      runsOf.set(f.agentId, new Set());
      for (let i = 0; i < 6; i++) {
        const runId = await insertQueuedRun(f.companyId, f.agentId, await insertIssue(f.companyId, f.agentId, `Task ${i}`), f.userId);
        runIds.push(runId);
        runsOf.get(f.agentId)!.add(runId);
      }
    }
    const errors: unknown[] = [];
    let switching = true;
    const dispatchers = fixtures.flatMap((f) => [0, 1].map(async () => {
      while (switching) {
        await heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId).catch((error) => errors.push(error));
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }));
    const switchers = fixtures.map(async (f) => {
      const executed = () => adapterState.executions.filter((e) => runsOf.get(f.agentId)!.has(e.runId)).length;
      for (let i = 0; i < 4; i++) {
        const seen = executed();
        await waitFor(async () => executed(), (n) => n > seen, 30_000).catch(() => undefined);
        await switchAdapter(f, i % 2 === 0 ? CLAUDE : CODEX).catch((error) => errors.push(error));
      }
    });
    await Promise.all(switchers);
    switching = false;
    await Promise.all(dispatchers);
    for (const f of fixtures) {
      await waitFor(async () => {
        await heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId);
        return db.select({ n: sql<number>`count(*)::int` }).from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.agentId, f.agentId), sql`${heartbeatRuns.status} in ('queued', 'running')`))
          .then((rows) => Number(rows[0]?.n ?? 0));
      }, (n) => n === 0, 60_000);
    }
    await heartbeat.drainActiveRunExecutions();
    const deadlocks = errors.filter((e) => /deadlock|40P01/i.test(String((e as { code?: string })?.code ?? e)));
    expect(deadlocks).toEqual([]);
    const runs = await db.select({ status: heartbeatRuns.status, error: heartbeatRuns.error }).from(heartbeatRuns)
      .where(sql`${heartbeatRuns.id} in (${sql.join(runIds.map((id) => sql`${id}::uuid`), sql`, `)})`);
    expect(runs.filter((r) => /deadlock/i.test(r.error ?? ""))).toEqual([]);
    expect(runs.every((r) => !["queued", "running"].includes(r.status))).toBe(true);
    for (const f of fixtures) {
      const [agent] = await db.select({ adapterType: agents.adapterType }).from(agents).where(eq(agents.id, f.agentId));
      const runtime = await runtimeRow(f.agentId);
      expect(runtime?.adapterType ?? agent!.adapterType).toBe(agent!.adapterType);
      expect((await sessionRows(f.agentId)).filter((s) => s.adapterType !== agent!.adapterType)).toEqual([]);
    }
    const skipped = await db.select({ n: sql<number>`count(*)::int` }).from(heartbeatRunEvents)
      .where(sql`${heartbeatRunEvents.payload}->>'reason' = 'agent_adapter_changed'`).then((rows) => Number(rows[0]?.n ?? 0));
    console.log(`concurrent dispatch: runs=${runs.length} statuses=${JSON.stringify(runs.reduce<Record<string, number>>((acc, r) => {
      acc[r.status] = (acc[r.status] ?? 0) + 1; return acc; }, {}))} executions=${adapterState.executions.length} skippedWrites=${skipped} errors=${errors.length}`);
    expect(skipped).toBeGreaterThan(0);
  }, 120_000);
});
