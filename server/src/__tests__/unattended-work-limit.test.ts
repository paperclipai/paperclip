import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, authUsers, companies, companyMemberships, costEvents, createDb, heartbeatRuns, issueComments, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.js";
import { issueService } from "../services/issues.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { taskInterruptionPresentation } from "../services/task-interruption-presentation.js";
import { deliverReconciledExecutions, settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import { UNATTENDED_WORK_LIMITS, decideUnattendedWorkLimit, holdTaskAtUnattendedWorkLimit, readUnattendedWork } from "../services/recovery/unattended-work-limit.js";
import { NATIVE_PRE_DISPATCH_FAILURE_KEY, NATIVE_PRE_DISPATCH_FAILURE_RECORD } from "../services/heartbeat/run-failure-cause.js";
import { continuedDispositionEpisode, legacyDispositionEpisode } from "../services/recovery/legacy-continuation.js";

const execute = vi.hoisted(() => vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Done for now.",
  provider: "test", model: "test-model" })));
vi.mock("../adapters/index.ts", async () => ({
  ...await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts"),
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute })),
}));

const support = await getEmbeddedPostgresTestSupport();
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const { restarts, runs, restartTokens } = UNATTENDED_WORK_LIMITS;

describe("repair budget across a failed repair", () => {
  it("keeps the spent attempts when an automatic continuation replaces a failed repair", () => {
    const repair = { legacyDispositionEpisode: { id: "episode", attempt: 3, maxAttempts: 5 } };
    const continued = continuedDispositionEpisode(repair);
    expect(legacyDispositionEpisode({ id: "replacement", contextSnapshot: continued })).toEqual({ id: "episode", attempt: 3, maxAttempts: 5 });
    // A second failure in a row still carries it, and it never marks the replacement as a repair dispatch.
    expect(continuedDispositionEpisode(continued)).toEqual(continued);
    expect(continued).not.toHaveProperty("legacyDispositionEpisode");
    expect(continuedDispositionEpisode({ issueId: "task" })).toEqual({});
  });
});

describe.skipIf(!support.supported)("unattended work limit", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("unattended-work-limit-");
    db = createDb(temporary.connectionString);
    await db.insert(authUsers).values({ id: "owner", name: "Owner", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() });
    heartbeat = heartbeatService(db);
  }, 60_000);
  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function fixture() {
    execute.mockClear();
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Co", issuePrefix: `L${companyId.slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "owner" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "owner", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "active", adapterType: "process",
      adapterConfig: { command: "true" }, runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Task", status: "in_progress", assigneeAgentId: agentId, responsibleUserId: "owner" });
    /** Past runs, `everyMs` apart, the newest one minute ago. They succeeded: success never resets this limit. */
    async function past(count: number, options: { wakeReason?: string; everyMs?: number; tokens?: number; cached?: number; neverStarted?: true;
      beforeProvider?: Record<string, unknown> } = {}) {
      const rows = Array.from({ length: count }, (_, index) => {
        const at = new Date(Date.now() - MINUTE - index * (options.everyMs ?? 10 * MINUTE));
        return { id: randomUUID(), companyId, agentId, issueId, scopeKind: "issue" as const, invocationSource: "automation",
          status: options.neverStarted ? "cancelled" : options.beforeProvider ? "failed" : "succeeded", resultJson: options.beforeProvider ?? null, startedAt: options.neverStarted ? null : at, finishedAt: at, createdAt: at,
          ...(options.neverStarted ? { errorCode: "execution_reconciliation_required" } : {}),
          contextSnapshot: { issueId, wakeReason: options.wakeReason ?? "issue_disposition_repair" } };
      });
      await db.insert(heartbeatRuns).values(rows);
      if (options.tokens || options.cached) await db.insert(costEvents).values(rows.map(row => ({ companyId, agentId, issueId, heartbeatRunId: row.id,
        provider: "test", model: "test-model", inputTokens: options.tokens ?? 0, cachedInputTokens: options.cached ?? 0, costCents: 0, occurredAt: row.createdAt })));
    }
    /** By default a recovery path that no cap of its own stops. */
    async function wake(reason = "future_recovery_path", user = false) {
      await heartbeat.wakeup(agentId, { source: "automation", triggerDetail: "system", reason, payload: { issueId },
        requestedByActorType: user ? "user" : "system", requestedByActorId: user ? "owner" : null, contextSnapshot: { issueId, taskId: issueId, wakeReason: reason, ...(user ? {} : { retryReason: reason }) } });
      await heartbeat.drainActiveRunExecutions();
    }
    const holds = (status: string) => db.select().from(issueRecoveryActions).where(and(eq(issueRecoveryActions.sourceIssueId, issueId),
      eq(issueRecoveryActions.cause, "unattended_work_limit_reached"), eq(issueRecoveryActions.status, status)));
    const notices = async () => (await db.select({ body: issueComments.body }).from(issueComments).where(and(eq(issueComments.issueId, issueId),
      eq(issueComments.authorType, "system")))).filter(row => row.body.includes("does not keep spending tokens"));
    const status = async () => (await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId)))[0]!.status;
    /** The decision for a run queued now, without starting it. */
    async function decide(wakeReason = "issue_continuation_needed") {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, scopeKind: "issue", invocationSource: "automation",
        status: "cancelled", contextSnapshot: { issueId, wakeReason } });
      return decideUnattendedWorkLimit(await readUnattendedWork(db, { companyId, issueId, runId }));
    }
    return { companyId, agentId, issueId, past, wake, holds, notices, status, decide };
  }

  it("stops a task before the run that would exceed its restarts, says why once, and continues when a person writes", async () => {
    const f = await fixture();
    await f.past(restarts.short);
    await f.wake();
    expect(execute).not.toHaveBeenCalled();
    expect(await f.status()).toBe("blocked");
    expect(await f.holds("escalated")).toHaveLength(1);
    expect(await f.notices()).toHaveLength(1);
    // Another automatic wake neither runs nor repeats the notice.
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
    await f.wake();
    expect(execute).not.toHaveBeenCalled();
    expect(await f.notices()).toHaveLength(1);

    await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorType: "user", authorUserId: "owner", body: "Please try again." });
    await f.wake("issue_commented", true);
    expect(execute).toHaveBeenCalled();
    expect(await f.holds("escalated")).toHaveLength(0);
    expect(await f.holds("resolved")).toHaveLength(1);
    expect(await f.decide()).toBeNull();
  }, 30_000);

  it("offers Retry on a stopped task, and pressing it starts the work and the count again", async () => {
    const f = await fixture();
    await f.past(restarts.short);
    await f.wake();
    const issue = (await issueService(db).getById(f.issueId))!;
    const presentation = await taskInterruptionPresentation(db, issue);
    expect(presentation).toMatchObject({ canRetry: true });
    const receipt = await requestTaskRetry({ db, companyId: f.companyId, issueId: f.issueId, actorId: "owner", actorSource: "session",
      observedRunId: presentation!.observedRunId!, idempotencyKey: randomUUID() });
    expect(receipt).toMatchObject({ accepted: true });
    await heartbeat.resumeTaskRetry(f.companyId, (receipt as { requestId: string }).requestId);
    await heartbeat.drainActiveRunExecutions();
    expect(execute).toHaveBeenCalled();
    expect(await f.holds("escalated")).toHaveLength(0);
    expect(await f.decide()).toBeNull();
  }, 30_000);

  it("does not take a Retry that Paperclip makes in a person's name for a person", async () => {
    const f = await fixture();
    await f.past(restarts.short);
    await f.wake();
    const { observedRunId } = (await taskInterruptionPresentation(db, (await issueService(db).getById(f.issueId))!))!;
    const receipt = await requestTaskRetry({ db, companyId: f.companyId, issueId: f.issueId, actorId: "owner", actorSource: "session",
      observedRunId: observedRunId!, idempotencyKey: randomUUID(), initiatedBy: "restart_recovery" });
    await heartbeat.resumeTaskRetry(f.companyId, (receipt as { requestId: string }).requestId);
    await heartbeat.drainActiveRunExecutions();
    expect(execute).not.toHaveBeenCalled();
    expect(await f.decide()).toMatchObject({ limit: "restarts" });
  }, 30_000);

  it("stays stopped after the window has passed, until a person changes the task", async () => {
    const f = await fixture();
    await f.past(restarts.short);
    await f.wake();
    const earlier = (hours: number) => new Date(Date.now() - hours * HOUR);
    await db.update(heartbeatRuns).set({ createdAt: earlier(49) }).where(eq(heartbeatRuns.issueId, f.issueId));
    await db.update(activityLog).set({ createdAt: earlier(48) }).where(and(eq(activityLog.entityId, f.issueId),
      eq(activityLog.action, "issue.unattended_work_limit_reached")));
    // Something else closed the hold and reopened the task.
    await db.update(issueRecoveryActions).set({ status: "resolved", outcome: "restored", resolvedAt: new Date() }).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
    await f.wake();
    expect(execute).not.toHaveBeenCalled();
    expect(await f.status()).toBe("blocked");
    expect(await f.holds("escalated")).toHaveLength(1);
    expect(await f.notices()).toHaveLength(1);

    const act = (action: string, actorType: "user" | "agent") => db.insert(activityLog).values({ companyId: f.companyId, actorType, actorId: "owner",
      action, entityType: "issue", entityId: f.issueId, createdAt: earlier(30) });
    await act("issue.read_marked", "user");
    await act("issue.updated", "agent");
    expect(await f.decide()).toMatchObject({ limit: "restarts" });
    await act("issue.updated", "user");
    expect(await f.decide()).toBeNull();
  }, 30_000);

  it("replaces a failed repair with a run that keeps its spent repair budget", async () => {
    const f = await fixture();
    const episode = { id: randomUUID(), attempt: 3, maxAttempts: 5 };
    execute.mockResolvedValueOnce({ exitCode: 1, signal: null, timedOut: false, errorMessage: "Flaky backend", provider: "test", model: "test-model" } as never);
    await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_disposition_repair", payload: { issueId: f.issueId },
      requestedByActorType: "system", requestedByActorId: null,
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_disposition_repair", legacyDispositionEpisode: episode } });
    await heartbeat.drainActiveRunExecutions();
    await settleUnrecoverableExecutions(db);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await heartbeat.drainActiveRunExecutions();
    const [replacement] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.issueId, f.issueId),
      sql`${heartbeatRuns.contextSnapshot}->>'wakeReason' = 'issue_recovery_action_restored'`));
    expect(legacyDispositionEpisode(replacement!)).toMatchObject(episode);
  }, 30_000);

  it("does not stop a task that a person changed after the limit was read", async () => {
    const f = await fixture();
    await f.past(restarts.short);
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId: f.agentId, issueId: f.issueId, scopeKind: "issue",
      invocationSource: "automation", status: "cancelled", contextSnapshot: { issueId: f.issueId, wakeReason: "issue_disposition_repair" } });
    const scope = { companyId: f.companyId, issueId: f.issueId, runId };
    expect(decideUnattendedWorkLimit(await readUnattendedWork(db, scope))).toMatchObject({ limit: "restarts" });
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: "owner", action: "issue.updated",
      entityType: "issue", entityId: f.issueId });
    expect(await holdTaskAtUnattendedWorkLimit(db, { ...scope, agentId: f.agentId })).toBe(false);
    expect(await f.status()).toBe("in_progress");
    expect(await f.holds("escalated")).toHaveLength(0);
    expect(await f.notices()).toHaveLength(0);
    expect(await f.decide()).toBeNull();
  }, 30_000);

  it("keeps another open recovery action and still stops the runs", async () => {
    const f = await fixture();
    await f.past(restarts.short);
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId, kind: "missing_disposition", ownerType: "board",
      cause: "missing_disposition", fingerprint: "other", nextAction: "Other" });
    await f.wake();
    expect(execute).not.toHaveBeenCalled();
    expect(await f.status()).toBe("blocked");
    expect(await f.notices()).toHaveLength(1);
    expect(await f.holds("escalated")).toHaveLength(0);
  }, 30_000);

  it("allows retries below the limits", async () => {
    const f = await fixture();
    await f.past(restarts.short - 1);
    expect(await f.decide()).toBeNull();
    await f.past(1, { everyMs: 0 });
    expect(await f.decide()).toMatchObject({ limit: "restarts", windowHours: 6, runs: restarts.short });
  });

  it("stops a slow loop by its runs per day", async () => {
    const f = await fixture();
    await f.past(restarts.long - 1, { everyMs: 55 * MINUTE });
    expect(await f.decide()).toBeNull();
    await f.past(1);
    expect(await f.decide()).toMatchObject({ limit: "restarts", windowHours: 24 });
  });

  it("stops expensive restarts sooner, and weighs cached input at a tenth", async () => {
    const expensive = await fixture();
    await expensive.past(restartTokens.minRestarts, { tokens: restartTokens.short / restartTokens.minRestarts });
    expect(await expensive.decide()).toMatchObject({ limit: "restart_tokens", runs: restartTokens.minRestarts });
    const few = await fixture();
    await few.past(restartTokens.minRestarts - 1, { tokens: restartTokens.short });
    expect(await few.decide()).toBeNull();
    const cached = await fixture();
    await cached.past(restartTokens.minRestarts, { cached: restartTokens.short * 10 / restartTokens.minRestarts });
    expect(await cached.decide()).toMatchObject({ limit: "restart_tokens", tokens: restartTokens.short });
    const cheap = await fixture();
    await cheap.past(restartTokens.minRestarts, { cached: restartTokens.short / restartTokens.minRestarts });
    expect(await cheap.decide()).toBeNull();
  });

  it("gives work that agents chose for themselves the higher limit", async () => {
    const f = await fixture();
    await f.past(runs.short - 1, { wakeReason: "issue_monitor_due", everyMs: 5 * MINUTE });
    expect(await f.decide("issue_monitor_due")).toBeNull();
    await f.past(1, { wakeReason: "issue_commented" });
    expect(await f.decide("issue_monitor_due")).toMatchObject({ limit: "runs", windowHours: 6 });
  });

  it("does not count runs that never started, runs that failed before the provider, or runs outside the window", async () => {
    const f = await fixture();
    await f.past(restarts.long * 2, { neverStarted: true, everyMs: MINUTE });
    await f.past(restarts.long, { everyMs: MINUTE, beforeProvider: { [NATIVE_PRE_DISPATCH_FAILURE_KEY]: NATIVE_PRE_DISPATCH_FAILURE_RECORD } });
    await f.past(restarts.long, { everyMs: MINUTE, beforeProvider: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    await f.past(restarts.short - 1);
    expect(await f.decide()).toBeNull();
    const old = await fixture();
    await old.past(1);
    await db.update(heartbeatRuns).set({ createdAt: new Date(Date.now() - 25 * HOUR) }).where(eq(heartbeatRuns.issueId, old.issueId));
    expect(await readUnattendedWork(db, { companyId: old.companyId, issueId: old.issueId, runId: randomUUID() })).toMatchObject({ runsLong: 0 });
  });
});
