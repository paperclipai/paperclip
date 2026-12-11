import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, issues, issueThreadInteractions } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { buildInitialIssueMonitorFields, buildIssueMonitorTriggeredPatch, normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { createHeartbeatScheduling } from "../services/heartbeat/scheduling.js";
import { createHeartbeatRunState } from "../services/heartbeat/run-state.js";
import { createHeartbeatRunPreparation } from "../services/heartbeat/run-preparation.js";
import { issueService } from "../services/issues.js";
import { classifyIssueGraphLiveness, hasUnconsumedIssueMonitorPath } from "../services/recovery/issue-graph-liveness.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("explicit monitor clear route", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-monitor-clear-");
    db = createDb(temporary.connectionString, { maxConnections: 4 });
  }, 90_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  it.each(["residual", "armed"] as const)("clears %s state through PATCH, persists it for GET, and emits no wake", async (kind) => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Monitor clear", issuePrefix: companyId.slice(0, 8) });
    const [agent] = await db.insert(agents).values({ companyId, name: "Monitor owner", role: "engineer", adapterType: "process", status: "active" }).returning();
    const policy = normalizeIssueExecutionPolicy({ stages: [], monitor: {
      nextCheckAt: "2099-01-01T00:00:00.000Z", maxAttempts: 5, notes: "Check external result",
    } })!;
    const initial = { status: "in_review", assigneeAgentId: agent!.id, executionPolicy: { ...policy },
      ...buildInitialIssueMonitorFields({ policy, status: "in_review", assigneeAgentId: agent!.id }), monitorAttemptCount: 4 };
    const monitorFields = kind === "residual"
      ? buildIssueMonitorTriggeredPatch({ issue: initial, policy, triggeredAt: new Date("2026-01-01T00:00:00Z") })
      : initial;
    const [issue] = await db.insert(issues).values({ ...initial, ...monitorFields, companyId, title: "Clear monitor" }).returning();
    const [interaction] = await db.insert(issueThreadInteractions).values({ companyId, issueId: issue!.id,
      kind: "request_confirmation", effectiveResolverPolicy: "human_only", requestedResolverPolicy: "human_only",
      payload: { version: 1, prompt: "Continue?" },
    }).returning();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: "board-user", companyIds: [companyId], isInstanceAdmin: true, source: "local_implicit" };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);

    const clear = () => request(app).patch(`/api/issues/${issue!.id}`).send({ executionPolicy: { stages: [], monitor: null } });
    const response = await clear();
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.executionState.monitor).toMatchObject({ status: "cleared", clearReason: "manual", nextCheckAt: null });
    const get = await request(app).get(`/api/issues/${issue!.id}`);
    expect(get.status, JSON.stringify(get.body)).toBe(200);
    expect(get.body.executionState).toEqual(response.body.executionState);
    const repeated = await clear();
    expect(repeated.status, JSON.stringify(repeated.body)).toBe(200);
    expect(repeated.body.executionState).toEqual(response.body.executionState);
    const saved = await issueService(db).getById(issue!.id);
    expect(saved).toMatchObject({ monitorNextCheckAt: null, monitorWakeRequestedAt: null, monitorAttemptCount: kind === "residual" ? 5 : 4 });
    expect(saved!.executionPolicy?.monitor ?? null).toBeNull();
    expect(hasUnconsumedIssueMonitorPath(saved!, new Date())).toBe(false);
    expect(classifyIssueGraphLiveness({
      issues: [saved!], relations: [], agents: [agent!], pendingInteractions: [interaction!],
    })).toEqual([]);
    expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interaction!.id)))[0]).toEqual(interaction);
    const events = await db.select().from(activityLog).where(eq(activityLog.entityId, issue!.id));
    expect(events.filter(event => event.action === "issue.monitor_cleared")).toHaveLength(1);

    const state = createHeartbeatRunState(db), preparation = createHeartbeatRunPreparation(db);
    const enqueueWakeup = vi.fn();
    const scheduler = createHeartbeatScheduling(db, {
      getAgent: state.getAgent, getRun: state.getRun,
      toAgentOrgRow: preparation.toAgentOrgRow, groupAgentOrgRowsByCompany: preparation.groupAgentOrgRowsByCompany,
      issuesSvc: issueService(db), enqueueWakeup,
      getSchedulingSuppression: async () => ({ suppressed: false }), getWorktreeExecutionCutoff: async () => null,
      scheduleBoundedRetryForRun: vi.fn(), claimDueTimerHeartbeat: vi.fn(), parseHeartbeatPolicy: vi.fn(), nextTimerHeartbeatAt: vi.fn(),
    });
    await scheduler.tickIssueMonitors();
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });
});
