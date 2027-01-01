import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { environmentLeases, heartbeatRunWatchdogDecisions, heartbeatRuns, issues, nativeRunFinalizations, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { agentRoutes } from "../routes/agents.js";
import { errorHandler } from "../middleware/index.js";
import { authorizationService, type AuthorizationActor } from "../services/authorization.js";
import { listCompanyLiveRuns } from "../services/company-live-runs.js";
import { hasPendingRunCleanup, pendingRunCleanupRunIds } from "../services/execution-blocker.js";
import { executionProjectionsForRuns } from "../services/execution-projection.js";
import {
  canActorReadHeartbeatRun, getHeartbeatRunReadDecisions, redactHeartbeatRunListRow,
} from "../services/heartbeat-run-privacy.js";
import { heartbeatService } from "../services/heartbeat.js";
import { createLiveRunsReadTiming } from "../services/live-runs-timing.js";
import { NATIVE_RESPONSE_WAKE_WAITING_REASON } from "../services/native-runtime/status-arbiter.js";
import {
  ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS, ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS, recoveryService,
} from "../services/recovery/service.js";
import { remoteTerminationReceipt } from "../services/remote-execution-termination.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { createSystemRecovery, failSystemRecovery, SystemRecoveryFailure } from "../services/system-recovery-state.js";
import { captureClientQueries, explainGenericPlan, type CapturedQuery, type GenericPlanNode } from "./helpers/query-plan.js";
import { describeEmbeddedPostgres, useEmbeddedPostgres } from "./helpers/route-test-harness.js";
import {
  ISSUE_READ_VISIBILITY_ACTORS, seedIssueReadVisibilityFixture, type IssueReadVisibilityActorName,
  type IssueReadVisibilityFixture,
} from "./helpers/issue-read-visibility-fixture.js";

const NOW = new Date("2026-11-13T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

type RunBinding = { id: string; companyId: string; scopeKind: "company" | "issue"; issueId: string | null };

describeEmbeddedPostgres("live runs read in a bounded number of statements", () => {
  const ctx = useEmbeddedPostgres("paperclip-live-runs-batch-");
  const oldPrivacy = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
  let f: IssueReadVisibilityFixture;
  let runs: RunBinding[];
  let foreignRuns: RunBinding[];
  let silenceRunIds: Record<"noOutput" | "snoozed" | "expiredSnooze" | "dismissed" | "recent" | "evaluated" | "doneEvaluation" | "queued", string>;

  let order = 0;
  async function insertRun(input: {
    companyId: string; agentId: string; issueId?: string | null; scopeKind?: "company" | "issue";
    status?: string; lastOutputAt?: Date | null; lastOutputSeq?: number; lastOutputStream?: string | null;
  }) {
    const id = randomUUID();
    order += 1;
    const scopeKind = input.scopeKind ?? (input.issueId ? "issue" : "company");
    await ctx.db.insert(heartbeatRuns).values({
      id, companyId: input.companyId, agentId: input.agentId, scopeKind, issueId: input.issueId ?? null,
      status: input.status ?? "running", startedAt: new Date(NOW.getTime() - 3 * HOUR),
      createdAt: new Date(NOW.getTime() - 3 * HOUR - order * 1000), lastOutputAt: input.lastOutputAt ?? null,
      lastOutputSeq: input.lastOutputSeq ?? 0, lastOutputStream: input.lastOutputStream ?? null,
      usageJson: { inputTokens: 11, cachedInputTokens: 2, outputTokens: 7 }, resultJson: { costUsd: 0.42, summary: "secret summary" },
      contextSnapshot: input.issueId ? { issueId: input.issueId } : {},
    });
    return { id, companyId: input.companyId, scopeKind, issueId: input.issueId ?? null } satisfies RunBinding;
  }

  async function seedRuns(fixture: IssueReadVisibilityFixture, openTaskRuns: number) {
    const agentIds = [fixture.readerAgentId, fixture.assigneeAgentId, fixture.lowTrustAgentId];
    const taskIds = [
      ...Array.from({ length: openTaskRuns }, (_, index) => fixture.publicIds[index % fixture.publicIds.length]!),
      ...fixture.ownedPrivateIds, ...fixture.grantedPrivateIds, ...fixture.assignedPrivateIds, ...fixture.unreadablePrivateIds,
      ...fixture.privateProjectIssueIds, fixture.hiddenId,
    ];
    const seeded: RunBinding[] = [];
    for (const [index, issueId] of taskIds.entries()) {
      seeded.push(await insertRun({ companyId: fixture.companyId, agentId: agentIds[index % agentIds.length]!, issueId }));
    }
    seeded.push(await insertRun({ companyId: fixture.companyId, agentId: fixture.readerAgentId }));
    const doomedTaskId = randomUUID();
    await ctx.db.insert(issues).values({ id: doomedTaskId, companyId: fixture.companyId, title: "Deleted", status: "todo" });
    const orphan = await insertRun({ companyId: fixture.companyId, agentId: fixture.assigneeAgentId, issueId: doomedTaskId });
    await ctx.db.delete(issues).where(eq(issues.id, doomedTaskId));
    seeded.push({ ...orphan, issueId: null });
    return seeded;
  }

  beforeAll(async () => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    f = await seedIssueReadVisibilityFixture(ctx.db, { publicCount: 12 });
    runs = await seedRuns(f, 3);
    foreignRuns = [
      await insertRun({ companyId: f.foreignCompanyId, agentId: f.foreignAgentId, issueId: f.foreignIds[0]! }),
      await insertRun({ companyId: f.foreignCompanyId, agentId: f.foreignAgentId, issueId: f.foreignIds[1]! }),
      await insertRun({ companyId: f.foreignCompanyId, agentId: f.foreignAgentId }),
    ];
    const silenceRun = (extra: Partial<Parameters<typeof insertRun>[0]>) =>
      insertRun({ companyId: f.companyId, agentId: f.readerAgentId, ...extra });
    silenceRunIds = {
      noOutput: (await silenceRun({})).id,
      snoozed: (await silenceRun({ lastOutputAt: new Date(NOW.getTime() - 2 * HOUR), lastOutputSeq: 4, lastOutputStream: "stdout" })).id,
      expiredSnooze: (await silenceRun({ lastOutputAt: new Date(NOW.getTime() - 2 * HOUR), lastOutputSeq: 2, lastOutputStream: "stderr" })).id,
      dismissed: (await silenceRun({ lastOutputAt: new Date(NOW.getTime() - 5 * HOUR), lastOutputSeq: 9, lastOutputStream: "other" })).id,
      recent: (await silenceRun({ lastOutputAt: new Date(NOW.getTime() - 10 * 60 * 1000), lastOutputSeq: 1, lastOutputStream: "stdout" })).id,
      evaluated: (await silenceRun({})).id,
      doneEvaluation: (await silenceRun({})).id,
      queued: (await silenceRun({ status: "queued" })).id,
    };
    await ctx.db.insert(heartbeatRunWatchdogDecisions).values([
      { companyId: f.companyId, runId: silenceRunIds.snoozed, decision: "snooze", snoozedUntil: new Date(NOW.getTime() + HOUR), createdAt: new Date(NOW.getTime() - 2 * HOUR) },
      { companyId: f.companyId, runId: silenceRunIds.snoozed, decision: "continue", snoozedUntil: new Date(NOW.getTime() + 2 * HOUR), createdAt: new Date(NOW.getTime() - HOUR) },
      { companyId: f.companyId, runId: silenceRunIds.expiredSnooze, decision: "snooze", snoozedUntil: new Date(NOW.getTime() - HOUR) },
      { companyId: f.companyId, runId: silenceRunIds.dismissed, decision: "dismissed_false_positive" },
      { companyId: f.companyId, runId: silenceRunIds.dismissed, decision: "snooze", snoozedUntil: new Date(NOW.getTime() + HOUR) },
    ]);
    const evaluationId = randomUUID();
    await ctx.db.insert(issues).values([
      { id: evaluationId, companyId: f.companyId, title: "Evaluate", status: "todo", identifier: "EVAL-1",
        assigneeAgentId: f.assigneeAgentId, originKind: "stale_active_run_evaluation", originId: silenceRunIds.evaluated },
      { companyId: f.companyId, title: "Evaluated before", status: "done", originKind: "stale_active_run_evaluation", originId: silenceRunIds.doneEvaluation },
      { companyId: f.foreignCompanyId, title: "Foreign evaluation", status: "todo", originKind: "stale_active_run_evaluation", originId: silenceRunIds.noOutput },
    ]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(() => {
    if (oldPrivacy === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = oldPrivacy;
  });
  afterEach(() => { vi.useRealTimers(); });

  function app(actor: AuthorizationActor, db = ctx.db) {
    const result = express();
    result.use(express.json());
    result.use((req, _res, next) => { req.actor = { ...actor } as Express.Request["actor"]; next(); });
    result.use("/api", agentRoutes(db, {} as never));
    result.use(errorHandler);
    return result;
  }
  function recording() {
    const statements: string[] = [];
    const db = drizzle(ctx.db.$client, {
      schema: ctx.db._.fullSchema, logger: { logQuery: (query) => statements.push(query) },
    }) as unknown as typeof ctx.db;
    return { db, statements };
  }
  async function liveRuns(actor: AuthorizationActor, companyId = f.companyId, db = ctx.db) {
    return request(app(actor, db)).get(`/api/companies/${companyId}/live-runs`);
  }
  const readEach = (actor: AuthorizationActor, bindings: RunBinding[]) =>
    Promise.all(bindings.map((run) => canActorReadHeartbeatRun(ctx.db, authorizationService(ctx.db), { ...actor }, run)));

  it.each(ISSUE_READ_VISIBILITY_ACTORS)("decides every run read for %s exactly as one check per run does", async (name) => {
    const actor = f.actors[name];
    const bindings = [...runs, ...foreignRuns, ...foreignRuns.map((run) => ({ ...run, companyId: f.companyId }))];
    const batched = await getHeartbeatRunReadDecisions(ctx.db, authorizationService(ctx.db), { ...actor }, bindings);
    expect(batched).toEqual(await readEach(actor, bindings));
  });

  it("covers readable and unreadable runs in the fixture", async () => {
    const decisions = async (name: IssueReadVisibilityActorName) => readEach(f.actors[name], runs);
    expect((await decisions("instance admin")).filter(Boolean).length).toBeGreaterThan((await decisions("board member")).filter(Boolean).length);
    expect(await decisions("board member")).toContain(false);
    expect(await decisions("board member")).toContain(true);
    expect(await decisions("agent key")).toContain(false);
    expect(runs.at(-1)).toMatchObject({ scopeKind: "issue", issueId: null });
    expect(await readEach(f.actors["instance admin"], [runs.at(-1)!])).toEqual([false]);
  });

  it.each(ISSUE_READ_VISIBILITY_ACTORS)("returns %s the live runs one check per run would, redacting the rest field by field", async (name) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const actor = f.actors[name];
    const res = await liveRuns(actor);
    if (res.status !== 200) {
      expect([401, 403]).toContain(res.status);
      for (const run of runs) expect(JSON.stringify(res.body)).not.toContain(run.id);
      return;
    }
    const full = await liveRuns(f.actors["local implicit board"]);
    expect(full.status).toBe(200);
    const fullById = new Map((full.body as Array<Record<string, unknown> & { id: string }>).map((row) => [row.id, row]));
    const body = res.body as Array<Record<string, unknown> & { id: string; scopeKind?: string }>;
    expect(body.map((row) => row.id)).toEqual([...fullById.keys()]);
    const bindings = body.map((row) => {
      const source = fullById.get(row.id)!;
      return { id: row.id, companyId: f.companyId, scopeKind: source.scopeKind as "company" | "issue", issueId: (source.issueId as string | null) ?? null };
    });
    const expected = await readEach(actor, bindings);
    for (const [index, row] of body.entries()) {
      const source = fullById.get(row.id)!;
      if (expected[index]) {
        expect(row.redacted).toBeUndefined();
        expect(row.outputSilence).toEqual(source.outputSilence);
        expect(row.issueId).toEqual(source.issueId);
      } else {
        expect(row).toEqual(JSON.parse(JSON.stringify(redactHeartbeatRunListRow(source))));
      }
    }
    expect(expected).toContain(true);
  });

  it("builds each run's output silence as the single-run reader does, including runs with no output yet", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const res = await liveRuns(f.actors["local implicit board"]);
    expect(res.status).toBe(200);
    const byId = new Map((res.body as Array<{ id: string; outputSilence: unknown }>).map((row) => [row.id, row.outputSilence]));
    const recovery = recoveryService(ctx.db, { enqueueWakeup: vi.fn() } as never);
    const rows = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
    const single = new Map(await Promise.all(rows.map(async (run) => [run.id, JSON.parse(JSON.stringify(await recovery.buildRunOutputSilence(run, NOW)))] as const)));
    for (const [id, silence] of byId) {
      if (silence !== undefined) expect(silence).toEqual(single.get(id));
    }
    const thresholds = { suspicionThresholdMs: ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS, criticalThresholdMs: ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS };
    const silenceOf = (id: string) => single.get(id) as Record<string, unknown>;
    expect(silenceOf(silenceRunIds.noOutput)).toEqual({
      lastOutputAt: null, lastOutputSeq: 0, lastOutputStream: null,
      silenceStartedAt: new Date(NOW.getTime() - 3 * HOUR).toISOString(), silenceAgeMs: 3 * HOUR, level: "critical", ...thresholds,
      snoozedUntil: null, evaluationIssueId: null, evaluationIssueIdentifier: null, evaluationIssueAssigneeAgentId: null,
    });
    expect(silenceOf(silenceRunIds.snoozed)).toMatchObject({
      lastOutputSeq: 4, lastOutputStream: "stdout", level: "snoozed", snoozedUntil: new Date(NOW.getTime() + 2 * HOUR).toISOString(),
    });
    expect(silenceOf(silenceRunIds.expiredSnooze)).toMatchObject({ lastOutputStream: "stderr", level: "critical", snoozedUntil: null });
    expect(silenceOf(silenceRunIds.dismissed)).toMatchObject({ lastOutputStream: null, level: "not_applicable", snoozedUntil: null });
    expect(silenceOf(silenceRunIds.recent)).toMatchObject({ level: "suspicious", silenceAgeMs: 10 * 60 * 1000 });
    expect(silenceOf(silenceRunIds.evaluated)).toMatchObject({ evaluationIssueIdentifier: "EVAL-1", evaluationIssueAssigneeAgentId: f.assigneeAgentId });
    expect(silenceOf(silenceRunIds.doneEvaluation)).toMatchObject({ evaluationIssueId: null });
    expect(silenceOf(silenceRunIds.queued)).toMatchObject({ level: "not_applicable", silenceAgeMs: null });

    const batched = await recovery.buildRunOutputSilences([...rows, ...rows.slice(0, 2)], NOW);
    expect(batched.map((silence) => JSON.parse(JSON.stringify(silence))))
      .toEqual([...rows, ...rows.slice(0, 2)].map((run) => single.get(run.id)));
    expect(await recovery.buildRunOutputSilences([], NOW)).toEqual([]);
    const missing = rows.find((run) => run.id === silenceRunIds.noOutput)!;
    expect(JSON.parse(JSON.stringify(await recovery.buildRunOutputSilence({ ...missing, id: randomUUID() }, NOW))))
      .toEqual(silenceOf(silenceRunIds.noOutput));
  });

  it.each([
    "board owner", "board member", "instance admin", "local implicit board", "agent key", "agent run for operator",
  ] as const)("sends the same number of statements for %s whether 19 or 49 runs are live", async (name) => {
    const small = await seedIssueReadVisibilityFixture(ctx.db, { publicCount: 12 });
    const large = await seedIssueReadVisibilityFixture(ctx.db, { publicCount: 12 });
    const smallRuns = await seedRuns(small, 0);
    const largeRuns = await seedRuns(large, 30);
    const actorFor = (fixture: IssueReadVisibilityFixture) => fixture.actors[name];
    const first = recording();
    const smallRes = await liveRuns(actorFor(small), small.companyId, first.db);
    const second = recording();
    const largeRes = await liveRuns(actorFor(large), large.companyId, second.db);
    expect(smallRes.status).toBe(200);
    expect(largeRes.status).toBe(200);
    expect(smallRes.headers["server-timing"]).toMatch(/paperclip_live_runs;dur=\d+\.\d+/);
    expect(largeRes.headers["server-timing"]).toMatch(/paperclip_live_runs;dur=\d+\.\d+/);
    expect(smallRes.body).toHaveLength(smallRuns.length + 1);
    expect(largeRes.body).toHaveLength(largeRuns.length + 1);
    expect(second.statements.length).toBe(first.statements.length);
    expect(second.statements.length).toBeLessThanOrEqual(20);
  });

  it("folds board read decisions and watchdog output-silence lookups into the live-runs query without leaking internal columns", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const rec = recording();
    const res = await liveRuns(f.actors["board member"], f.companyId, rec.db);
    expect(res.status).toBe(200);
    const body = res.body as Array<Record<string, unknown>>;
    expect(body.length).toBeGreaterThan(0);
    for (const row of body) {
      expect("_wdSilence" in row).toBe(false);
      expect("_canRead" in row).toBe(false);
    }
    expect(rec.statements.filter((stmt) => /^select distinct on \("heartbeat_run_watchdog_decisions"/i.test(stmt))).toHaveLength(0);
    expect(rec.statements.filter((stmt) => /^select distinct on \("issues"\."origin_id"\)/i.test(stmt))).toHaveLength(0);
    expect(rec.statements.filter((stmt) => /^select "id" from "issues" where/i.test(stmt))).toHaveLength(0);
    expect(rec.statements.length).toBeLessThanOrEqual(14);
  });

  it("names the answered question as the input of an answer run", async () => {
    const { id } = await insertRun({ companyId: f.companyId, agentId: f.readerAgentId, issueId: f.publicIds[0]! });
    try {
      await ctx.db.update(heartbeatRuns).set({
        contextSnapshot: { issueId: f.publicIds[0]!, wakeReason: "issue_commented", interactionId: "question", wakeCommentId: "request" },
      }).where(eq(heartbeatRuns.id, id));
      const res = await request(app(f.actors["board owner"])).get(`/api/companies/${f.companyId}/live-runs?limit=100`);
      expect(res.status).toBe(200);
      expect((res.body as Array<{ id: string }>).find((run) => run.id === id))
        .toMatchObject({ contextWakeCommentId: "request", triggeringChatInputId: "question" });
    } finally {
      await ctx.db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, id));
    }
  });

  it("batches predecessor cleanup checks identically to single-run checks and emits Server-Timing on issue live runs", async () => {
    const taskId = f.publicIds[0]!;
    const predActiveLeaseId = randomUUID();
    const predFinalizationOwnerId = randomUUID();
    const predOpenCoordinatorId = randomUUID();
    const predManualHoldId = randomUUID();
    const predCleanId = randomUUID();
    const queuedWithPendingPredId = randomUUID();
    const tBase = NOW.getTime() - 10 * 60 * 1000;
    await ctx.db.insert(heartbeatRuns).values([
      {
        id: predActiveLeaseId,
        companyId: f.companyId,
        agentId: f.readerAgentId,
        scopeKind: "issue",
        issueId: taskId,
        nativeIssueId: taskId,
        status: "failed",
        runtimeMode: "native",
        createdAt: new Date(tBase),
        startedAt: new Date(tBase + 1000),
        finishedAt: new Date(tBase + 5000),
        contextSnapshot: { issueId: taskId },
      },
      {
        id: predFinalizationOwnerId,
        companyId: f.companyId,
        agentId: f.assigneeAgentId,
        scopeKind: "issue",
        issueId: f.publicIds[2]!,
        nativeIssueId: f.publicIds[2]!,
        status: "failed",
        runtimeMode: "native",
        createdAt: new Date(tBase),
        startedAt: new Date(tBase + 1000),
        finishedAt: new Date(tBase + 5000),
        contextSnapshot: { issueId: f.publicIds[2]! },
        runnerProfileJson: { nativeWorkspaceFinalizationOwner: "owner-1" },
      },
      {
        id: predOpenCoordinatorId,
        companyId: f.companyId,
        agentId: f.assigneeAgentId,
        scopeKind: "issue",
        issueId: f.publicIds[3]!,
        nativeIssueId: f.publicIds[3]!,
        status: "failed",
        runtimeMode: "native",
        createdAt: new Date(tBase),
        startedAt: new Date(tBase + 1000),
        finishedAt: new Date(tBase + 5000),
        contextSnapshot: { issueId: f.publicIds[3]! },
      },
      {
        id: predManualHoldId,
        companyId: f.companyId,
        agentId: f.assigneeAgentId,
        scopeKind: "issue",
        issueId: f.publicIds[4]!,
        nativeIssueId: f.publicIds[4]!,
        status: "failed",
        runtimeMode: "native",
        createdAt: new Date(tBase),
        startedAt: new Date(tBase + 1000),
        finishedAt: new Date(tBase + 5000),
        contextSnapshot: { issueId: f.publicIds[4]! },
      },
      {
        id: predCleanId,
        companyId: f.companyId,
        agentId: f.assigneeAgentId,
        scopeKind: "issue",
        issueId: f.publicIds[1]!,
        nativeIssueId: f.publicIds[1]!,
        status: "succeeded",
        runtimeMode: "native",
        createdAt: new Date(tBase),
        startedAt: new Date(tBase + 1000),
        finishedAt: new Date(tBase + 5000),
        contextSnapshot: { issueId: f.publicIds[1]! },
      },
      {
        id: queuedWithPendingPredId,
        companyId: f.companyId,
        agentId: f.readerAgentId,
        scopeKind: "issue",
        issueId: taskId,
        nativeIssueId: taskId,
        status: "queued",
        runtimeMode: "native",
        createdAt: new Date(tBase + 10_000),
        contextSnapshot: { issueId: taskId },
      },
    ]);
    await ctx.db.insert(environmentLeases).values({
      companyId: f.companyId,
      issueId: taskId,
      heartbeatRunId: predActiveLeaseId,
      provider: "local",
      status: "active",
      expiresAt: new Date(Date.now() + 120_000),
    });
    await ctx.db.insert(nativeRunFinalizations).values([
      {
        companyId: f.companyId,
        runId: predOpenCoordinatorId,
        issueId: f.publicIds[3]!,
        phase: "observed",
        leaseExpiresAt: new Date(Date.now() + 120_000),
      },
      {
        companyId: f.companyId,
        runId: predManualHoldId,
        issueId: f.publicIds[4]!,
        phase: "terminal_failure",
        failureCode: "native_restart_recovery_blocked",
        failureDetail: {
          systemRecovery: failSystemRecovery(
            createSystemRecovery(predManualHoldId),
            new SystemRecoveryFailure("source_unavailable", "user_action_required"),
            { now: NOW.getTime() },
          ),
        },
      },
    ]);

    const mixedIds = [
      predActiveLeaseId,
      predFinalizationOwnerId,
      predOpenCoordinatorId,
      predManualHoldId,
      predCleanId,
    ];
    const [singleResults, batchedPending] = await Promise.all([
      Promise.all(mixedIds.map((id) => hasPendingRunCleanup(ctx.db, f.companyId, id))),
      pendingRunCleanupRunIds(ctx.db, f.companyId, mixedIds),
    ]);
    expect(singleResults).toEqual([true, true, true, true, false]);
    expect(mixedIds.map((id) => batchedPending.has(id))).toEqual(singleResults);

    const issueRes = await request(app(f.actors["board owner"])).get(`/api/issues/${taskId}/live-runs`);
    expect(issueRes.status).toBe(200);
    expect(issueRes.headers["server-timing"]).toMatch(/paperclip_issue_live_runs;dur=\d+\.\d+/);
    const queuedRow = (issueRes.body as Array<{ id: string; execution?: { cause?: string; phase?: string } }>)
      .find((row) => row.id === queuedWithPendingPredId);
    expect(queuedRow?.execution?.phase).toBe("queued");
    expect(queuedRow?.execution?.cause).toBe("previous_run_settling");
  });

  it("skips privacy SQL subqueries and projects reads for local-board decideReadsForActors while preserving privacy for instance admins and other board actors", async () => {
    const dashboardIssueId = randomUUID();
    await ctx.db.insert(issues).values({
      id: dashboardIssueId,
      companyId: f.companyId,
      title: "Personal dashboard conversation",
      status: "todo",
      originKind: "responsibility_dashboard",
      originId: f.users.owner,
      responsibleUserId: f.users.owner,
    });
    const resources = [
      { type: "issue" as const, companyId: f.companyId, issueId: f.publicIds[0]!, projectId: f.openProjectId },
      { type: "issue" as const, companyId: f.companyId, issueId: f.unreadablePrivateIds[0]!, projectId: null },
      { type: "issue" as const, companyId: f.companyId, issueId: f.privateProjectIssueIds[0]!, projectId: f.privateProjectId },
      { type: "issue" as const, companyId: f.companyId, issueId: dashboardIssueId, projectId: null },
      { type: "project" as const, companyId: f.companyId, projectId: f.privateProjectId },
    ];

    for (const actorName of ["local implicit board"] as const) {
      const actor = f.actors[actorName];
      const { db, statements } = recording();
      const [batched] = await authorizationService(db).decideReadsForActors([actor], resources);
      const singles = await Promise.all(resources.map((resource) =>
        authorizationService(ctx.db).decide({
          actor,
          action: resource.type === "project" ? "project:read" : "issue:read",
          resource,
        }),
      ));
      expect(batched!.map((d) => ({ allowed: d.allowed, reason: d.reason }))).toEqual(
        singles.map((d) => ({ allowed: d.allowed, reason: d.reason })),
      );
      // Personal dashboard conversation owned by f.users.owner is still denied to other board actors.
      expect(batched![3]!.allowed).toBe(false);
      expect(batched![3]!.reason).toBe("deny_dashboard_conversation_private");
      expect(statements.some((s) => /from "projects"/i.test(s))).toBe(false);
      expect(statements.some((s) => /privacy_ancestors/i.test(s))).toBe(false);
    }

    // Instance admins and non-admin board actors keep exact parity across private issues and projects.
    for (const actorName of ["instance admin", "board owner", "cloud tenant owner", "board admin"] as const) {
      const actor = f.actors[actorName];
      const [batched] = await authorizationService(ctx.db).decideReadsForActors([actor], resources);
      const singles = await Promise.all(resources.map((resource) =>
        authorizationService(ctx.db).decide({
          actor,
          action: resource.type === "project" ? "project:read" : "issue:read",
          resource,
        }),
      ));
      expect(batched!.map((d) => ({ allowed: d.allowed, reason: d.reason }))).toEqual(
        singles.map((d) => ({ allowed: d.allowed, reason: d.reason })),
      );
    }
  });

  it("uses narrow ID-first active selection, fixed-arity uuid arrays, and literal partial-index predicates under force_generic_plan", async () => {
    const perfFixture = await seedIssueReadVisibilityFixture(ctx.db, { publicCount: 6 });
    await ctx.db.delete(heartbeatRuns).where(eq(heartbeatRuns.companyId, perfFixture.companyId));
    const tBase = NOW.getTime() - 6 * HOUR;
    await ctx.db.insert(heartbeatRuns).values(
      Array.from({ length: 180 }, (_, idx) => ({
        id: randomUUID(),
        companyId: perfFixture.companyId,
        agentId: perfFixture.readerAgentId,
        scopeKind: "issue" as const,
        issueId: perfFixture.publicIds[idx % perfFixture.publicIds.length]!,
        nativeIssueId: perfFixture.publicIds[idx % perfFixture.publicIds.length]!,
        status: "succeeded",
        runtimeMode: "native" as const,
        createdAt: new Date(tBase + idx * 1000),
        startedAt: new Date(tBase + idx * 1000 + 100),
        finishedAt: new Date(tBase + idx * 1000 + 500),
        contextSnapshot: { issueId: perfFixture.publicIds[idx % perfFixture.publicIds.length]!, bigPayload: "x".repeat(512) },
        resultJson: { costUsd: 0.01, bigResult: "y".repeat(512) },
      })),
    );
    const runningRunId = randomUUID();
    const queuedRunId = randomUUID();
    await ctx.db.insert(heartbeatRuns).values([
      {
        id: runningRunId,
        companyId: perfFixture.companyId,
        agentId: perfFixture.readerAgentId,
        scopeKind: "issue",
        issueId: perfFixture.publicIds[0]!,
        status: "running",
        runtimeMode: "legacy",
        createdAt: new Date(NOW.getTime() - 2 * 60_000),
        startedAt: new Date(NOW.getTime() - 60_000),
        contextSnapshot: { issueId: perfFixture.publicIds[0]! },
      },
      {
        id: queuedRunId,
        companyId: perfFixture.companyId,
        agentId: perfFixture.assigneeAgentId,
        scopeKind: "issue",
        issueId: perfFixture.publicIds[1]!,
        status: "queued",
        runtimeMode: "legacy",
        createdAt: new Date(NOW.getTime() - 30_000),
        contextSnapshot: { issueId: perfFixture.publicIds[1]! },
      },
    ]);
    await ctx.db.insert(issues).values([
      {
        companyId: perfFixture.companyId,
        title: "Active watchdog eval",
        status: "todo",
        identifier: "EVAL-GENERIC-1",
        originKind: "stale_active_run_evaluation",
        originId: runningRunId,
      },
      ...Array.from({ length: 160 }, (_, idx) => ({
        companyId: perfFixture.companyId,
        title: `Background task ${idx}`,
        status: "todo",
      })),
    ]);
    await ctx.db.execute(sql`analyze heartbeat_runs; analyze issues;`);

    const liveCapture = await captureClientQueries(ctx.db, () =>
      request(app(perfFixture.actors["board member"], ctx.db))
        .get(`/api/companies/${perfFixture.companyId}/live-runs?limit=10`),
    );
    expect(liveCapture.result.status).toBe(200);
    expect((liveCapture.result.body as Array<{ id: string }>).map((r) => r.id)).toEqual([runningRunId, queuedRunId]);

    const mainLiveQuery = liveCapture.queries.find((q) => q.query.includes("\"_wdSilence\""))!;
    expect(mainLiveQuery).toBeDefined();
    expect(mainLiveQuery.query).toContain("'queued', 'running'");
    expect(mainLiveQuery.query).toContain("'stale_active_run_evaluation'");
    expect(mainLiveQuery.query).toMatch(/limit 10\b/i);
    // Legacy-only runs skip native_run_finalizations completely.
    expect(liveCapture.queries.some((q) => q.query.includes("from \"native_run_finalizations\""))).toBe(false);

    async function explainOnSingleSession(captured: CapturedQuery): Promise<GenericPlanNode[]> {
      const reserved = await (ctx.db.$client as unknown as { reserve: () => Promise<{ release: () => void; unsafe: (...args: unknown[]) => Promise<unknown[]> }> }).reserve();
      try {
        const pinnedDb = { $client: Object.assign((strings: TemplateStringsArray, ...vals: unknown[]) => {
          let text = strings[0] ?? "";
          vals.forEach((_v, idx) => { text += `$${idx + 1}${strings[idx + 1] ?? ""}`; });
          return reserved.unsafe(text, vals);
        }, { unsafe: reserved.unsafe.bind(reserved) }) } as unknown as typeof ctx.db;
        return await explainGenericPlan(pinnedDb, captured);
      } finally {
        reserved.release();
      }
    }

    const livePlan = await explainOnSingleSession(mainLiveQuery);
    expect(livePlan.some((node) => node.index === "issues_active_stale_run_evaluation_uq")).toBe(true);

    const distinctCapture = await captureClientQueries(ctx.db, () =>
      request(app(perfFixture.actors["board member"], ctx.db))
        .get(`/api/companies/${perfFixture.companyId}/live-runs?distinctTasks=true&limit=4`),
    );
    expect(distinctCapture.result.status).toBe(200);
    expect(distinctCapture.result.body).toHaveLength(4);
    const distinctFetchQuery = distinctCapture.queries.find((q) => q.query.includes("\"_wdSilence\""))!;
    expect(distinctFetchQuery.query.toLowerCase()).toContain("= any(");
    expect(distinctFetchQuery.query.toLowerCase()).toContain("::uuid[])");

    // Concurrent identical requests coalesce onto the same in-flight DB read wave.
    const coalescedCapture = await captureClientQueries(ctx.db, () =>
      Promise.all([
        request(app(perfFixture.actors["board member"], ctx.db))
          .get(`/api/companies/${perfFixture.companyId}/live-runs?limit=10`),
        request(app(perfFixture.actors["board member"], ctx.db))
          .get(`/api/companies/${perfFixture.companyId}/live-runs?limit=10`),
      ]),
    );
    expect(coalescedCapture.result[0].status).toBe(200);
    expect(coalescedCapture.result[1].status).toBe(200);
    expect(coalescedCapture.result[0].body).toEqual(coalescedCapture.result[1].body);
    expect(coalescedCapture.queries.filter((q) => q.query.includes("\"_wdSilence\""))).toHaveLength(1);

    // Seed an owner-only private active run and a skill_test active run to prove
    // concurrent reads with different actors or supportSession flags never share
    // a coalesced DB read or leak unredacted private/support-restricted fields.
    const skillTestIssueId = randomUUID();
    await ctx.db.insert(issues).values({
      id: skillTestIssueId,
      companyId: perfFixture.companyId,
      title: "Skill test task",
      status: "todo",
      originKind: "skill_test",
    });
    const privateRunId = randomUUID();
    const skillTestRunId = randomUUID();
    await ctx.db.insert(heartbeatRuns).values([
      {
        id: privateRunId,
        companyId: perfFixture.companyId,
        agentId: perfFixture.readerAgentId,
        scopeKind: "issue",
        issueId: perfFixture.ownedPrivateIds[0]!,
        status: "running",
        runtimeMode: "legacy",
        nextAction: "owner-only private next action",
        createdAt: new Date(NOW.getTime() - 15_000),
        startedAt: new Date(NOW.getTime() - 10_000),
        contextSnapshot: { issueId: perfFixture.ownedPrivateIds[0]! },
        resultJson: { costUsd: 0.09 },
      },
      {
        id: skillTestRunId,
        companyId: perfFixture.companyId,
        agentId: perfFixture.assigneeAgentId,
        scopeKind: "issue",
        issueId: skillTestIssueId,
        status: "running",
        runtimeMode: "legacy",
        nextAction: "skill-test private next action",
        createdAt: new Date(NOW.getTime() - 12_000),
        startedAt: new Date(NOW.getTime() - 8_000),
        contextSnapshot: { issueId: skillTestIssueId },
        resultJson: { costUsd: 0.05 },
      },
    ]);

    const crossActorCapture = await captureClientQueries(ctx.db, () =>
      Promise.all([
        request(app(perfFixture.actors["board owner"], ctx.db))
          .get(`/api/companies/${perfFixture.companyId}/live-runs?limit=10`),
        request(app(perfFixture.actors["board member"], ctx.db))
          .get(`/api/companies/${perfFixture.companyId}/live-runs?limit=10`),
      ]),
    );
    expect(crossActorCapture.result[0].status).toBe(200);
    expect(crossActorCapture.result[1].status).toBe(200);
    expect(crossActorCapture.queries.filter((q) => q.query.includes("\"_wdSilence\""))).toHaveLength(2);
    const ownerPrivateRow = (crossActorCapture.result[0].body as Array<Record<string, unknown>>).find((r) => r.id === privateRunId)!;
    const memberPrivateRow = (crossActorCapture.result[1].body as Array<Record<string, unknown>>).find((r) => r.id === privateRunId)!;
    expect(ownerPrivateRow.redacted).toBeUndefined();
    expect(ownerPrivateRow.issueId).toBe(perfFixture.ownedPrivateIds[0]);
    expect(ownerPrivateRow.nextAction).toBe("owner-only private next action");
    expect(ownerPrivateRow.outputSilence).toBeDefined();
    expect(memberPrivateRow.redacted).toBe(true);
    expect(memberPrivateRow.issueId).toBeUndefined();
    expect(memberPrivateRow.nextAction).toBeUndefined();
    expect(memberPrivateRow.outputSilence).toBeUndefined();

    const supportSessionActor: AuthorizationActor = {
      ...perfFixture.actors["cloud tenant owner"],
      supportSession: true,
    };
    const supportFlagCapture = await captureClientQueries(ctx.db, () =>
      Promise.all([
        request(app(perfFixture.actors["cloud tenant owner"], ctx.db))
          .get(`/api/companies/${perfFixture.companyId}/live-runs?limit=10`),
        request(app(supportSessionActor, ctx.db))
          .get(`/api/companies/${perfFixture.companyId}/live-runs?limit=10`),
      ]),
    );
    expect(supportFlagCapture.result[0].status).toBe(200);
    expect(supportFlagCapture.result[1].status).toBe(200);
    expect(supportFlagCapture.queries.filter((q) => q.query.includes("\"_wdSilence\""))).toHaveLength(2);
    const tenantOwnerSkillRow = (supportFlagCapture.result[0].body as Array<Record<string, unknown>>).find((r) => r.id === skillTestRunId)!;
    const supportSkillRow = (supportFlagCapture.result[1].body as Array<Record<string, unknown>>).find((r) => r.id === skillTestRunId)!;
    expect(tenantOwnerSkillRow.redacted).toBeUndefined();
    expect(tenantOwnerSkillRow.issueId).toBe(skillTestIssueId);
    expect(tenantOwnerSkillRow.nextAction).toBe("skill-test private next action");
    expect(supportSkillRow.redacted).toBe(true);
    expect(supportSkillRow.issueId).toBeUndefined();
    expect(supportSkillRow.nextAction).toBeUndefined();

    // Direct in-process coalesced callers receive deep-cloned row trees so nested
    // mutations on one caller's response cannot corrupt a sibling caller's payload.
    const liveDeps = {
      db: ctx.db,
      access: authorizationService(ctx.db),
      heartbeat: heartbeatService(ctx.db),
      runRedactions: createRunSecretRedactionRegistry(ctx.db),
      executionProjectionsForRuns,
    };
    const makeDirectInput = () => ({
      companyId: perfFixture.companyId,
      actor: perfFixture.actors["board owner"],
      viewerUserId: perfFixture.actors["board owner"].userId ?? null,
      limit: 10,
      targetRunCount: 0,
      distinctTasks: false,
      timing: createLiveRunsReadTiming({ "live_runs.mode": "live", "live_runs.limit": 10, "live_runs.min_count": 0 }),
    });
    const directCoalesced = await captureClientQueries(ctx.db, () =>
      Promise.all([
        listCompanyLiveRuns(liveDeps, makeDirectInput()),
        listCompanyLiveRuns(liveDeps, makeDirectInput()),
      ]),
    );
    expect(directCoalesced.queries.filter((q) => q.query.includes("\"_wdSilence\""))).toHaveLength(1);
    const [firstRows, secondRows] = directCoalesced.result as [Array<Record<string, any>>, Array<Record<string, any>>];
    expect(firstRows[0]).not.toBe(secondRows[0]);
    const origSilenceLevel = secondRows[0]!.outputSilence?.level;
    const origAppearanceIcon = secondRows[0]!.agentAppearance?.icon;
    if (firstRows[0]!.outputSilence) firstRows[0]!.outputSilence.level = "mutated";
    if (firstRows[0]!.agentAppearance) firstRows[0]!.agentAppearance.icon = "mutated-icon";
    expect(secondRows[0]!.outputSilence?.level).toBe(origSilenceLevel);
    expect(secondRows[0]!.agentAppearance?.icon).toBe(origAppearanceIcon);
  });

  it("executes pendingRunCleanupRunIds in 1 narrow query and latestSettled via O(K) lateral LIMIT 1 probes under force_generic_plan", async () => {
    const perfFixture = await seedIssueReadVisibilityFixture(ctx.db, { publicCount: 6 });
    const historyIssueId = perfFixture.publicIds[0]!;
    const ctxOnlyIssueId = perfFixture.publicIds[1]!;
    const responseWaitIssueId = perfFixture.publicIds[2]!;
    const tBase = NOW.getTime() - 4 * HOUR;

    let expectedNewestNativeSettledId = "";
    let expectedNewestCtxSettledId = "";
    const historyRows = Array.from({ length: 120 }, (_, idx) => {
      const id = randomUUID();
      if (idx === 119) expectedNewestNativeSettledId = id;
      return {
        id,
        companyId: perfFixture.companyId,
        agentId: perfFixture.readerAgentId,
        scopeKind: "issue" as const,
        issueId: historyIssueId,
        nativeIssueId: historyIssueId,
        status: "succeeded",
        runtimeMode: "native" as const,
        createdAt: new Date(tBase + idx * 1000),
        startedAt: new Date(tBase + idx * 1000 + 100),
        finishedAt: new Date(tBase + idx * 1000 + 500),
        contextSnapshot: { issueId: historyIssueId },
      };
    });
    const ctxHistoryRows = Array.from({ length: 60 }, (_, idx) => {
      const id = randomUUID();
      if (idx === 59) expectedNewestCtxSettledId = id;
      return {
        id,
        companyId: perfFixture.companyId,
        agentId: perfFixture.assigneeAgentId,
        scopeKind: "issue" as const,
        issueId: ctxOnlyIssueId,
        nativeIssueId: null,
        status: "failed",
        runtimeMode: "legacy" as const,
        createdAt: new Date(tBase + idx * 1000),
        startedAt: new Date(tBase + idx * 1000 + 100),
        finishedAt: new Date(tBase + idx * 1000 + 500),
        contextSnapshot: { issueId: ctxOnlyIssueId },
      };
    });
    await ctx.db.insert(heartbeatRuns).values([...historyRows, ...ctxHistoryRows]);

    const recoveredCleanupRunId = randomUUID();
    const stoppedEphemeralRunId = randomUUID();
    const responseWaitRunId = randomUUID();
    const queuedOnHistoryRunId = randomUUID();
    const queuedOnCtxRunId = randomUUID();
    const decisionId = randomUUID();
    await ctx.db.update(issues)
      .set({ status: "in_progress", lastStatusDecisionId: decisionId })
      .where(eq(issues.id, responseWaitIssueId));

    await ctx.db.insert(heartbeatRuns).values([
      {
        id: recoveredCleanupRunId,
        companyId: perfFixture.companyId,
        agentId: perfFixture.readerAgentId,
        scopeKind: "issue",
        issueId: perfFixture.publicIds[3]!,
        nativeIssueId: perfFixture.publicIds[3]!,
        status: "failed",
        runtimeMode: "native",
        createdAt: new Date(NOW.getTime() - 5 * 60_000),
        finishedAt: new Date(NOW.getTime() - 4 * 60_000),
      },
      {
        id: stoppedEphemeralRunId,
        companyId: perfFixture.companyId,
        agentId: perfFixture.readerAgentId,
        scopeKind: "issue",
        issueId: perfFixture.publicIds[4]!,
        nativeIssueId: perfFixture.publicIds[4]!,
        status: "failed",
        runtimeMode: "native",
        createdAt: new Date(NOW.getTime() - 5 * 60_000),
        finishedAt: new Date(NOW.getTime() - 4 * 60_000),
      },
      {
        id: responseWaitRunId,
        companyId: perfFixture.companyId,
        agentId: perfFixture.readerAgentId,
        scopeKind: "issue",
        issueId: responseWaitIssueId,
        nativeIssueId: responseWaitIssueId,
        status: "succeeded",
        runtimeMode: "native",
        createdAt: new Date(NOW.getTime() - 2 * 60_000),
        finishedAt: new Date(NOW.getTime() - 60_000),
        resultJson: {
          finalizationPhase: "committed",
          finalizationReasonCode: NATIVE_RESPONSE_WAKE_WAITING_REASON,
        },
      },
      {
        id: queuedOnHistoryRunId,
        companyId: perfFixture.companyId,
        agentId: perfFixture.readerAgentId,
        scopeKind: "issue",
        issueId: historyIssueId,
        nativeIssueId: historyIssueId,
        status: "queued",
        runtimeMode: "native",
        createdAt: new Date(NOW.getTime() - 10_000),
        contextSnapshot: { issueId: historyIssueId },
      },
      {
        id: queuedOnCtxRunId,
        companyId: perfFixture.companyId,
        agentId: perfFixture.assigneeAgentId,
        scopeKind: "issue",
        issueId: ctxOnlyIssueId,
        nativeIssueId: null,
        status: "queued",
        runtimeMode: "legacy",
        createdAt: new Date(NOW.getTime() - 9_000),
        contextSnapshot: { issueId: ctxOnlyIssueId },
      },
    ]);
    await ctx.db.insert(nativeRunFinalizations).values({
      companyId: perfFixture.companyId,
      runId: responseWaitRunId,
      issueId: responseWaitIssueId,
      phase: "committed",
    });

    const recoveredLeaseId = randomUUID();
    const stoppedEphemeralLeaseId = randomUUID();
    await ctx.db.insert(environmentLeases).values([
      {
        id: recoveredLeaseId,
        companyId: perfFixture.companyId,
        issueId: perfFixture.publicIds[3]!,
        heartbeatRunId: recoveredCleanupRunId,
        leasePolicy: "retain_on_failure",
        provider: "daytona",
        providerLeaseId: "sbx-recovered-1",
        status: "pending_cleanup",
        releasedAt: new Date(NOW.getTime() - 3 * 60_000),
        metadata: {
          hugeUntouchedPayload: "z".repeat(4096),
          workspaceRecoveryCleanup: {
            runId: recoveredCleanupRunId,
            stopReceipt: remoteTerminationReceipt(
              {
                id: recoveredLeaseId,
                companyId: perfFixture.companyId,
                heartbeatRunId: recoveredCleanupRunId,
                provider: "daytona",
                providerLeaseId: "sbx-recovered-1",
              },
              { providerLeaseId: "sbx-recovered-1", state: "stopped" },
            ),
          },
        },
      },
      {
        id: stoppedEphemeralLeaseId,
        companyId: perfFixture.companyId,
        issueId: perfFixture.publicIds[4]!,
        heartbeatRunId: stoppedEphemeralRunId,
        leasePolicy: "ephemeral",
        provider: "daytona",
        providerLeaseId: "sbx-ephemeral-1",
        status: "pending_cleanup",
        releasedAt: new Date(NOW.getTime() - 3 * 60_000),
        metadata: {
          hugeUntouchedPayload: "w".repeat(4096),
          runnerTaskLease: true,
          runnerTaskExecutionStopped: true,
          remoteExecutionTermination: remoteTerminationReceipt(
            {
              id: stoppedEphemeralLeaseId,
              companyId: perfFixture.companyId,
              heartbeatRunId: stoppedEphemeralRunId,
              provider: "daytona",
              providerLeaseId: "sbx-ephemeral-1",
            },
            { providerLeaseId: "sbx-ephemeral-1", state: "stopped" },
          ),
        },
      },
      {
        companyId: perfFixture.companyId,
        issueId: ctxOnlyIssueId,
        heartbeatRunId: expectedNewestCtxSettledId,
        provider: "local",
        status: "active",
      },
    ]);
    await ctx.db.execute(sql`analyze heartbeat_runs; analyze environment_leases; analyze issues;`);

    const cleanupIds = [
      expectedNewestNativeSettledId,
      expectedNewestCtxSettledId,
      recoveredCleanupRunId,
      stoppedEphemeralRunId,
    ];
    const singles = await Promise.all(cleanupIds.map((id) => hasPendingRunCleanup(ctx.db, perfFixture.companyId, id)));
    expect(singles).toEqual([false, true, false, false]);

    const cleanupCapture = await captureClientQueries(ctx.db, () =>
      pendingRunCleanupRunIds(ctx.db, perfFixture.companyId, cleanupIds),
    );
    expect(cleanupIds.map((id) => cleanupCapture.result.has(id))).toEqual(singles);
    expect(cleanupCapture.queries).toHaveLength(1);
    expect(cleanupCapture.queries[0]!.query.toLowerCase()).not.toContain("from \"environment_leases\" where \"environment_leases\".\"company_id\" = $1 and \"environment_leases\".\"heartbeat_run_id\" in");

    const projCapture = await captureClientQueries(ctx.db, () =>
      executionProjectionsForRuns(
        ctx.db,
        perfFixture.companyId,
        [responseWaitRunId, queuedOnHistoryRunId, queuedOnCtxRunId],
        NOW,
      ),
    );
    expect(projCapture.result.get(responseWaitRunId)?.label).toBe("Completed");
    expect(projCapture.result.get(queuedOnHistoryRunId)?.cause).toBeNull();
    expect(projCapture.result.get(queuedOnCtxRunId)?.cause).toBe("previous_run_settling");

    // Merged `owners` + `responseWaitIssues` reads `from "issues"` once (excluding routineHolders alias `waiting`).
    const directIssueSelects = projCapture.queries.filter((q) =>
      /^select .* from "issues" where/i.test(q.query.trim()),
    );
    expect(directIssueSelects).toHaveLength(1);

    const latestSettledQuery = projCapture.queries.find((q) => q.query.toLowerCase().includes("unnest(") && q.query.toLowerCase().includes("lateral"))!;
    expect(latestSettledQuery).toBeDefined();
    const reserved = await (ctx.db.$client as unknown as { reserve: () => Promise<{ release: () => void; unsafe: (...args: unknown[]) => Promise<unknown[]> }> }).reserve();
    let settledPlan: GenericPlanNode[];
    try {
      const pinnedDb = { $client: Object.assign((strings: TemplateStringsArray, ...vals: unknown[]) => {
        let text = strings[0] ?? "";
        vals.forEach((_v, idx) => { text += `$${idx + 1}${strings[idx + 1] ?? ""}`; });
        return reserved.unsafe(text, vals);
      }, { unsafe: reserved.unsafe.bind(reserved) }) } as unknown as typeof ctx.db;
      settledPlan = await explainGenericPlan(pinnedDb, latestSettledQuery);
    } finally {
      reserved.release();
    }
    expect(settledPlan.some((node) => node.type === "Limit")).toBe(true);
    expect(
      settledPlan.some((node) =>
        node.index === "heartbeat_runs_company_native_issue_created_idx"
        || node.index === "heartbeat_runs_company_ctx_issue_created_idx",
      ),
    ).toBe(true);
    expect(settledPlan.some((node) => node.index === "heartbeat_runs_company_agent_created_id_idx")).toBe(false);
  });
});
