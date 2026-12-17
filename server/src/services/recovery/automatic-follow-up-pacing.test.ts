import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issues, nativeRunFinalizations } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { deliverReconciledExecutions } from "../execution-recovery-resolution.js";
import type { heartbeatService } from "../heartbeat.js";
import { sameRunResumeClaimEntry } from "../native-runtime/scheduled-resume-continuation.js";
import { AUTOMATIC_FOLLOW_UPS_PER_MINUTE, createAutomaticFollowUpPacing } from "./automatic-follow-up-pacing.js";
import { automaticRunBrake } from "./automatic-run-brake.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;
const TICK_MS = 5_000;
const AGENTS = 10;

describe("the follow-up limit", () => {
  it("gives a start back only once, also when other starts have the same time", () => {
    const pacing = createAutomaticFollowUpPacing();
    const at = new Date(1_000_000);
    const reservations = Array.from({ length: AUTOMATIC_FOLLOW_UPS_PER_MINUTE }, () => pacing.reserve(at));
    const first = reservations[0]!;
    if (first.heldUntil) throw new Error("The first start was held.");

    first.release();
    first.release();

    expect(pacing.reserve(at).heldUntil).toBeNull();
    expect(pacing.reserve(at).heldUntil).not.toBeNull();
  });
});

suite("pacing of the first follow-up after a failed same-run retry", () => {
  type Database = ReturnType<typeof createDb>;
  type Wakeup = ReturnType<typeof heartbeatService>["wakeup"];
  let db!: Database;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const agentIds = Array.from({ length: AGENTS }, () => randomUUID());
  const servers: Database[] = [];

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-follow-up-pacing-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "FUP", requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values(agentIds.map((id, index) => ({ id, companyId, name: `Coder ${index}`, role: "engineer" as const,
      status: "idle" as const, adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {}, permissions: {} })));
  }, 60_000);

  afterEach(async () => {
    vi.useRealTimers();
    automaticRunBrake.reset();
    await Promise.all(servers.splice(0).map(server => server.$client.end()));
    await db.execute(sql`truncate table issue_recovery_actions, native_run_finalizations, activity_log, agent_wakeup_requests, heartbeat_runs, issues cascade`);
  });

  afterAll(async () => { await db?.$client.end(); await temporary?.cleanup(); });

  function startServer() {
    const server = createDb(temporary!.connectionString);
    servers.push(server);
    return server;
  }

  async function seed(count: number, afterRetry = true) {
    const finishedAt = new Date(Date.now() - 1_000);
    const tasks = Array.from({ length: count }, (_, index) => ({ issueId: randomUUID(), runId: randomUUID(), agentId: agentIds[index % AGENTS]! }));
    await db.insert(issues).values(tasks.map(task => ({ id: task.issueId, companyId, title: "Continue the work", status: "todo" as const, assigneeAgentId: task.agentId })));
    await db.insert(heartbeatRuns).values(tasks.map(task => ({ id: task.runId, companyId, agentId: task.agentId, issueId: task.issueId,
      nativeIssueId: task.issueId, runtimeMode: "native" as const, nativePhase: "terminal_failure" as const, status: "failed", errorCode: "setup_failed",
      startedAt: finishedAt, finishedAt, createdAt: finishedAt, contextSnapshot: { issueId: task.issueId } })));
    await db.insert(nativeRunFinalizations).values(tasks.map(task => ({ runId: task.runId, companyId, issueId: task.issueId,
      phase: "terminal_failure" as const, attempt: 1, recoveryHistory: afterRetry
        ? [sameRunResumeClaimEntry({ at: finishedAt, controllerBootId: randomUUID(), providerAttempt: 1, failureDetail: null })] : [] })));
    await db.insert(issueRecoveryActions).values(tasks.map(task => ({ companyId, sourceIssueId: task.issueId, kind: "active_run_watchdog" as const,
      status: "resolved" as const, outcome: "restored" as const, resolvedAt: finishedAt, ownerType: "system" as const, returnOwnerAgentId: task.agentId,
      cause: "native_continuation_requires_reconciliation", fingerprint: `native-continuation:${task.runId}`, nextAction: "Continue the task.",
      evidence: { runId: task.runId, continuationDelivery: "pending", executionReconciliation: { runId: task.runId, providerStopped: true,
        actionOutcome: "mixed" }, freshContinuation: { sourceRunId: task.runId, recordedAt: finishedAt.toISOString() } } })));
    return tasks;
  }

  const starts: Array<{ server: Database; at: number; issueId: string }> = [];
  function wakeOn(server: Database): Wakeup {
    return (async (agentId: string, options: { idempotencyKey: string; contextSnapshot: { issueId: string } & Record<string, unknown> }) =>
      server.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${options.idempotencyKey}))`);
        const [existing] = await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId),
          sql`${heartbeatRuns.contextSnapshot}->>'recoveryActionId' = ${String(options.contextSnapshot.recoveryActionId)}`));
        if (existing) return existing;
        const [run] = await tx.insert(heartbeatRuns).values({ companyId, agentId, issueId: options.contextSnapshot.issueId, status: "running",
          startedAt: new Date(), createdAt: new Date(), contextSnapshot: options.contextSnapshot }).returning();
        starts.push({ server, at: Date.now(), issueId: options.contextSnapshot.issueId });
        return run!;
      })) as unknown as Wakeup;
  }

  const pending = async () => db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
    .where(sql`${issueRecoveryActions.evidence}->>'continuationDelivery' = 'pending'`);

  async function deliverUntilDone(active: Database[], maxMinutes: number, onTick?: (tick: number) => Database[] | null) {
    const startedAt = Date.now();
    for (let tick = 0; tick * TICK_MS < maxMinutes * 60_000; tick += 1) {
      active = onTick?.(tick) ?? active;
      await Promise.all(active.map(server => deliverReconciledExecutions(server, wakeOn(server))));
      if (!(await pending()).length) break;
      vi.setSystemTime(Date.now() + TICK_MS);
    }
    return Date.now() - startedAt;
  }

  function busiestMinute(list: Array<{ at: number }>) {
    return Math.max(0, ...list.map(first => list.filter(other => other.at >= first.at && other.at < first.at + 60_000).length));
  }

  it.each([[10, 1], [10, 2], [50, 1], [50, 2], [200, 1], [200, 2]])("starts %i follow-ups on %i server(s) within the limit, each once", async (count, serverCount) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
    starts.length = 0;
    const tasks = await seed(count);
    const active = Array.from({ length: serverCount }, startServer);
    const elapsedMs = await deliverUntilDone(active, Math.ceil(count / AUTOMATIC_FOLLOW_UPS_PER_MINUTE) * 1.2 + 1);

    expect(await pending()).toHaveLength(0);
    expect(starts).toHaveLength(count);
    expect(new Set(starts.map(start => start.issueId))).toEqual(new Set(tasks.map(task => task.issueId)));
    for (const server of active) expect(busiestMinute(starts.filter(start => start.server === server))).toBeLessThanOrEqual(AUTOMATIC_FOLLOW_UPS_PER_MINUTE);
    if (count <= AUTOMATIC_FOLLOW_UPS_PER_MINUTE) expect(elapsedMs).toBeLessThan(60_000);
  }, 180_000);

  it("keeps waiting follow-ups when the server is replaced", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
    starts.length = 0;
    await seed(50);
    const first = startServer();
    const second = startServer();
    await deliverUntilDone([first], 8, tick => tick === 18 ? [second] : null);

    expect(await pending()).toHaveLength(0);
    expect(starts).toHaveLength(50);
    expect(new Set(starts.map(start => start.issueId)).size).toBe(50);
    expect(starts.filter(start => start.server === second).length).toBeGreaterThan(0);
  }, 120_000);

  it("does not slow a follow-up whose run had no failed same-run retry", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
    starts.length = 0;
    await seed(30, false);
    await deliverUntilDone([startServer()], 1);
    expect(starts).toHaveLength(30);
    expect(busiestMinute(starts)).toBe(30);
  }, 60_000);
});
