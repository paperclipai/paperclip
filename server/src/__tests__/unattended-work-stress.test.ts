import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { installSimulatedClock } from "./helpers/simulated-clock.js";
import { heartbeatService } from "../services/heartbeat.js";
import { issueService } from "../services/issues.js";
import { deliverReconciledExecutions, settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";

type Call = { issueId: string; agentId: string; companyId: string; runId: string; attempt: number };
type Task = Pick<Call, "issueId" | "agentId" | "companyId">;
type Outcome = { fail?: string; tokens?: number };
type Behavior = (call: Call) => Promise<Outcome> | Outcome;
const behaviors = vi.hoisted(() => new Map<string, { behavior: unknown; calls: number; tokens: number; at: number[] }>());

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({
    supportsLocalAgentJwt: false,
    execute: async (ctx: { runId: string; agent: { id: string; companyId: string }; context: Record<string, unknown> }) => {
      const entry = behaviors.get(ctx.agent.id)!;
      entry.calls += 1;
      entry.at.push(Date.now());
      const outcome = await (entry.behavior as Behavior)({ issueId: String(ctx.context.issueId), agentId: ctx.agent.id,
        companyId: ctx.agent.companyId, runId: ctx.runId, attempt: entry.calls });
      const tokens = outcome.tokens ?? 0;
      entry.tokens += tokens;
      return { exitCode: outcome.fail ? 1 : 0, signal: null, timedOut: false, errorMessage: outcome.fail ?? null,
        summary: outcome.fail ? null : "I looked at the task and will continue next time.", provider: "test", model: "test-model",
        usage: { inputTokens: tokens, outputTokens: 0, cachedInputTokens: 0 }, usageBasis: "per_run" as const };
    },
  })) };
});

/**
 * An unattended night, simulated: the real heartbeat service, recovery sweeps
 * and database, with a scripted agent and a clock that moves five minutes per
 * step, then half an hour. Each scenario is a way a task can keep running with nobody there. The
 * bounds are what a night may cost; they are not the exact caps.
 */
const HOUR = 60 * 60_000, STEP = 5 * 60_000;
const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("unattended work overnight", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let clock: Awaited<ReturnType<typeof installSimulatedClock>>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("unattended-work-stress-");
    const setup = createDb(temporary.connectionString);
    clock = await installSimulatedClock(setup);
    await setup.$client.end({ timeout: 0 });
    db = createDb(temporary.connectionString);
    await db.insert(authUsers).values({ id: "owner", name: "Owner", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() });
    heartbeat = heartbeatService(db);
  }, 60_000);
  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    clock?.restore();
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function task(behavior: Behavior): Promise<Task> {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Co", issuePrefix: `S${companyId.slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "owner" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "owner", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "active", adapterType: "process",
      adapterConfig: { command: "true" }, runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Overnight task", status: "todo", priority: "medium",
      assigneeAgentId: agentId, responsibleUserId: "owner" });
    behaviors.set(agentId, { behavior, calls: 0, tokens: 0, at: [] });
    await heartbeat.wakeup(agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned", payload: { issueId },
      requestedByActorType: "user", requestedByActorId: "owner", contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" } });
    return { companyId, agentId, issueId };
  }

  async function sweep(tasks: Task[]) {
    const now = new Date();
    await heartbeat.tickIssueMonitors(now);
    await heartbeat.promoteDueScheduledRetries(now);
    await settleUnrecoverableExecutions(db);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await heartbeat.reconcileStrandedAssignedIssues();
    await heartbeat.reconcileResolvedDependencyWakes();
    await Promise.all(tasks.map(t => heartbeat.checkAssignedWorkInvariant({ companyId: t.companyId, issueId: t.issueId })));
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
  }

  /** Stands for a recovery path, present or future, that keeps restarting a task and has no cap of its own. */
  const restart = (t: Task) => heartbeat.wakeup(t.agentId, { source: "automation", triggerDetail: "system",
    reason: "future_recovery_path", payload: { issueId: t.issueId }, requestedByActorType: "system", requestedByActorId: null,
    contextSnapshot: { issueId: t.issueId, taskId: t.issueId, wakeReason: "future_recovery_path", retryReason: "future_recovery_path" } });

  const say = (c: Call, body: string) => issueService(db).addComment(c.issueId, body, { agentId: c.agentId, runId: c.runId });
  const set = (c: Call, status: string) => issueService(db).update(c.issueId, { status, companyGuard: c.companyId } as never);
  const checkAgainIn = (c: Call, minutes: number) => db.update(issues).set({ status: "in_progress", monitorNotes: "check again",
    monitorNextCheckAt: new Date(Date.now() + minutes * 60_000), monitorScheduledBy: "assignee" }).where(eq(issues.id, c.issueId));
  const M = 1_000_000;

  type Scenario = { behavior: Behavior; maxRuns: number; uncapped?: true; ends?: "done" | "in_progress" };
  const night: Record<string, Scenario> = {
    "fails the same way": { maxRuns: 4, behavior: () => ({ fail: "Tool crashed: exit 1", tokens: M }) },
    "fails a new way each time": { maxRuns: 10, behavior: c => ({ fail: `Failure ${"abcdefghijklmnopqrstuvwxyz"[c.attempt % 26]}`, tokens: M }) },
    "succeeds but never finishes": { maxRuns: 8, behavior: () => ({ tokens: M }) },
    "succeeds and comments": { maxRuns: 8, behavior: async c => { await say(c, `Progress note ${c.attempt}`); return { tokens: M }; } },
    "sets its status and comments": { maxRuns: 8, behavior: async c => { await set(c, "in_progress"); await say(c, `Working ${c.attempt}`); return { tokens: M }; } },
    "alternates failure and success": { maxRuns: 13, behavior: c => ({ ...(c.attempt % 2 ? { fail: "Flaky backend" } : {}), tokens: M / 10 }) },
    "alternates, expensively": { maxRuns: 13, behavior: c => ({ ...(c.attempt % 2 ? { fail: "Flaky backend" } : {}), tokens: M }) },
    "bounces between blocked and todo": { maxRuns: 8, behavior: async c => { await set(c, "blocked"); await set(c, "todo"); return { tokens: M }; } },
    "checks a monitor every five minutes": { maxRuns: 41, behavior: async c => { await checkAgainIn(c, 4); return { tokens: M / 10 }; } },
    "has an uncapped recovery path": { maxRuns: 13, uncapped: true, behavior: async c => { await set(c, "in_review"); return { tokens: M / 10 }; } },
    "has an uncapped, expensive recovery path": { maxRuns: 5, uncapped: true, behavior: async c => { await set(c, "in_review"); return { tokens: 3 * M }; } },
    // Robustness: these must not be stopped.
    "recovers after two failures": { maxRuns: 3, ends: "done", behavior: async c => { if (c.attempt < 3) return { fail: "Temporary outage", tokens: M };
      await set(c, "done"); return { tokens: M }; } },
    "checks a monitor every half hour": { maxRuns: 100, ends: "in_progress", behavior: async c => { await checkAgainIn(c, 29); return { tokens: M / 10 }; } },
  };

  it("bounds every way a task can keep running, and leaves healthy tasks alone", async () => {
    const tasks: Array<Task & { name: string; scenario: Scenario }> = [];
    for (const [name, scenario] of Object.entries(night)) tasks.push({ ...await task(scenario.behavior), name, scenario });
    // The loops play out in the first hours; the rest shows that nothing starts again once the limit's window has passed.
    for (let elapsed = 0, step = STEP; elapsed < 12 * HOUR; elapsed += step) {
      if (elapsed >= 4 * HOUR) step = HOUR / 2;
      for (const t of tasks) if (elapsed > 0 && t.scenario.uncapped) await restart(t);
      await sweep(tasks);
      await clock.advance(db, step);
    }
    const results = await Promise.all(tasks.map(async t => {
      const [issue] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, t.issueId));
      const holds = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.sourceIssueId, t.issueId), sql`${issueRecoveryActions.status} in ('active', 'escalated')`));
      const { calls, at } = behaviors.get(t.agentId)!;
      const stopped = Date.now() - at.at(-1)! > HOUR;
      return { name: t.name, withinBound: calls <= t.scenario.maxRuns, ran: calls > 0, stopped,
        status: ["blocked", "in_review"].includes(issue!.status) ? "waiting" : issue!.status, waitsForPerson: holds.length > 0,
        ...(calls <= t.scenario.maxRuns ? {} : { calls }) };
    }));
    expect(results).toEqual(tasks.map(({ name, scenario: { ends } }) => ({ name, withinBound: true, ran: true, stopped: ends !== "in_progress",
      status: ends ?? "waiting", waitsForPerson: !ends })));
  }, 600_000);
});
