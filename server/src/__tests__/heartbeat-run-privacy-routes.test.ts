import { randomUUID } from "node:crypto";
import { eq, getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { createFullDatabaseResponseCapture, installDatabaseResponseCapture } from "./helpers/full-database-response-capture.js";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentRuntimeState,
  agentTaskSessions,
  activityLog,
  authUsers,
  companies,
  companyMemberships,
  connectionGrants,
  createDb,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueAccessGrants,
  issues,
  nativeRunFinalizations,
  projects,
  toolApplications,
  toolConnections,
  workspaceOperations,
} from "@paperclipai/db";
import * as schema from "@paperclipai/db/schema/index";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.js";
import { errorHandler } from "../middleware/index.js";

// Lets one test mark a run as having used Google Workspace; every other
// lookup is the real one.
const googleRunIds = vi.hoisted(() => new Set<string>());
vi.mock("../services/tool-access/connections/google-content-retention.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/tool-access/connections/google-content-retention.js")>();
  return {
    ...actual,
    runsThatUsedGoogleWorkspace: async (...args: Parameters<typeof actual.runsThatUsedGoogleWorkspace>) => {
      const found = await actual.runsThatUsedGoogleWorkspace(...args);
      for (const id of args[2]) if (googleRunIds.has(id)) found.add(id);
      return found;
    },
  };
});
import { activityRoutes } from "../routes/activity.js";
import { agentRoutes } from "../routes/agents.js";
import { userProfileRoutes } from "../routes/user-profiles.js";
import { attentionService } from "../services/attention.js";
import { executionWorkspaceRoutes } from "../routes/execution-workspaces.js";
import { authorizationService } from "../services/authorization.js";
import { SHOWN_ACTIVITY_FIELDS, SHOWN_EXECUTION_FIELDS, SHOWN_OPERATION_FIELDS, SHOWN_RUN_FIELDS } from "../services/cloud-support-session.js";
import { workspaceOperationService } from "../services/workspace-operations.js";
import {
  canActorReadWorkspaceOperation,
  filterReadableWorkspaceOperations,
  getHeartbeatRunReadDecisions,
} from "../services/heartbeat-run-privacy.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { claimCancellationRequest } from "../services/native-runtime/native-cancellation-request.js";
import { returnStoppedWaitingTaskToTodo } from "../services/heartbeat/stopped-waiting-task.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_RUN_LOG_PRIVACY_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("heartbeat run privacy routes", { concurrent: false }, () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const previousPrivacyMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;

  beforeAll(async () => {
    if (!externalDatabaseUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-privacy-routes-");
    db = createDb(externalDatabaseUrl ?? tempDb!.connectionString);
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
  }, 120_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(activityLog);
    await db.delete(workspaceOperations);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(heartbeatRunEvents);
    await db.delete(issueAccessGrants);
    await db.delete(agentRuntimeState);
    await db.delete(agentTaskSessions);
    await db.delete(nativeRunFinalizations);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    if (previousPrivacyMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousPrivacyMode;
    await tempDb?.cleanup();
    if (externalDatabaseUrl) await db.$client.end({ timeout: 1 });
  });

  async function seedFixture() {
    const companyId = randomUUID();
    const ownerAgentId = randomUUID();
    const grantedAgentId = randomUUID();
    const otherAgentId = randomUUID();
    const ownerUserId = `owner-${randomUUID()}`;
    const otherUserId = `other-${randomUUID()}`;
    const issueId = randomUUID();
    const privateRunId = randomUUID();
    const maintenanceRunId = randomUUID();
    const operationId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Run Privacy",
      issuePrefix: "RPR",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values([ownerUserId, otherUserId].map((id) => ({
      id,
      name: id === ownerUserId ? "Owner user" : "Other user",
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })));
    await db.insert(companyMemberships).values([ownerUserId, otherUserId].map((principalId) => ({
      companyId,
      principalType: "user",
      principalId,
      status: "active",
      membershipRole: "operator",
    })));
    await db.insert(agents).values([
      {
        id: ownerAgentId,
        companyId,
        name: "Owner",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: grantedAgentId,
        companyId,
        name: "Granted reviewer",
        role: "security",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId,
        name: "Other agent",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: "RPR-1",
      title: "Confidential email triage",
      description: "private@example.test",
      visibility: "private",
      privacyRootIssueId: issueId,
      status: "in_progress",
      responsibleUserId: ownerUserId,
      assigneeAgentId: ownerAgentId,
    });
    await db.insert(issueAccessGrants).values({
      issueId,
      subjectType: "agent",
      subjectId: grantedAgentId,
      source: "explicit",
      grantedByAgentId: ownerAgentId,
    });

    const startedAt = new Date("2026-07-31T12:00:00.000Z");
    const finishedAt = new Date("2026-07-31T12:01:00.000Z");
    await db.insert(heartbeatRuns).values([
      {
        id: privateRunId,
        companyId,
        agentId: ownerAgentId,
        scopeKind: "issue",
        issueId,
        invocationSource: "assignment",
        status: "running",
        startedAt,
        finishedAt,
        usageJson: { inputTokens: 11, cachedInputTokens: 2, outputTokens: 7 },
        resultJson: { summary: "Read the confidential email", costUsd: 0.42 },
        contextSnapshot: { issueId, title: "Confidential email triage" },
        logStore: "local_file",
        logRef: "missing-private-run-log.ndjson",
      },
      {
        id: maintenanceRunId,
        companyId,
        agentId: ownerAgentId,
        scopeKind: "company",
        issueId: null,
        invocationSource: "timer",
        status: "succeeded",
        startedAt,
        finishedAt,
        resultJson: { summary: "Maintenance complete", costUsd: 0.01 },
        contextSnapshot: { wakeReason: "heartbeat_timer" },
      },
    ]);
    await db.insert(heartbeatRunEvents).values({
      companyId,
      runId: privateRunId,
      agentId: ownerAgentId,
      seq: 1,
      eventType: "output",
      stream: "stdout",
      message: "private@example.test",
    });
    await db.insert(workspaceOperations).values({
      id: operationId,
      companyId,
      heartbeatRunId: privateRunId,
      issueId: null,
      phase: "provision",
      status: "succeeded",
      command: "read private email",
      stdoutExcerpt: "private@example.test",
      logStore: "local_file",
      logRef: "missing-private-operation-log.ndjson",
    });

    return {
      companyId,
      ownerAgentId,
      grantedAgentId,
      otherAgentId,
      ownerUserId,
      otherUserId,
      issueId,
      privateRunId,
      maintenanceRunId,
      operationId,
    };
  }

  function createApp(companyId: string, agentId: string, sourceDb = db) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "agent",
        agentId,
        companyId,
        source: "agent_jwt",
      };
      next();
    });
    app.use("/api", agentRoutes(sourceDb));
    app.use("/api", activityRoutes(sourceDb));
    app.use(errorHandler);
    return app;
  }

  function createBoardApp(companyId: string, userId: string, actorOverrides: Partial<Express.Request["actor"]> = {}) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId,
        companyIds: [companyId],
        source: "session",
        isInstanceAdmin: false,
        ...actorOverrides,
      };
      next();
    });
    app.use("/api", agentRoutes(db));
    app.use("/api", activityRoutes(db));
    app.use("/api", executionWorkspaceRoutes(db));
    app.use("/api", userProfileRoutes(db));
    app.use(errorHandler);
    return app;
  }

  it("lists workspace operations with small run reads and checks a revoked issue grant again", async () => {
    const f = await seedFixture(), payload = "workspace-operation-saved-input🙂".repeat(25_000);
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, prompt: payload },
      runnerProfileJson: { instructions: payload }, stdoutExcerpt: payload, stderrExcerpt: payload,
    }).where(eq(heartbeatRuns.id, f.privateRunId));
    const [before] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.privateRunId));
    const observed = createDb(externalDatabaseUrl ?? tempDb!.connectionString), events: Array<Record<string, unknown>> = [], now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(observed, { heartbeatRuns }, capture);
    try {
      const app = createApp(f.companyId, f.grantedAgentId, observed);
      const response = await request(app).get(`/api/heartbeat-runs/${f.privateRunId}/workspace-operations`).expect(200);
      expect(response.body).toEqual([expect.objectContaining({ id: f.operationId })]);
      capture.flush();
      const reads = events.filter(event => event.table === "heartbeat_runs" && event.operation === "select");
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.reduce((bytes, event) => bytes + Number(event.responseValueBytes), 0)).toBeLessThan(2048);
      await db.delete(issueAccessGrants).where(eq(issueAccessGrants.subjectId, f.grantedAgentId));
      await request(app).get(`/api/heartbeat-runs/${f.privateRunId}/workspace-operations`).expect(404);
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.privateRunId)))[0]).toEqual(before);
    } finally { capture.flush(); await observed.$client.end(); }
  });

  it.each(["local_file", "s3_segments"])("returns 404 for private %s run content and metadata-only list stubs", async (logStore) => {
    const fixture = await seedFixture();
    await db.update(heartbeatRuns).set({
      logStore,
      contextSnapshot: { issueId: fixture.issueId, title: "Confidential email triage", source: "routine.dispatch" },
    }).where(eq(heartbeatRuns.id, fixture.privateRunId));
    const app = createApp(fixture.companyId, fixture.otherAgentId);

    for (const path of [
      `/api/heartbeat-runs/${fixture.privateRunId}`,
      `/api/heartbeat-runs/${fixture.privateRunId}/events`,
      `/api/heartbeat-runs/${fixture.privateRunId}/events?view=plugin-panels`,
      `/api/heartbeat-runs/${fixture.privateRunId}/log`,
      `/api/heartbeat-runs/${fixture.privateRunId}/workspace-operations`,
      `/api/workspace-operations/${fixture.operationId}/log`,
    ]) {
      const response = await request(app).get(path);
      expect(response.status, path).toBe(404);
      expect(JSON.stringify(response.body)).not.toContain("private@example.test");
    }

    const history = await request(app).get(`/api/companies/${fixture.companyId}/heartbeat-runs`);
    expect(history.status).toBe(200);
    const privateStub = history.body.find((run: { id: string }) => run.id === fixture.privateRunId);
    expect(privateStub).toMatchObject({
      redacted: true,
      durationMs: 60_000,
      costUsd: 0.42,
      usageJson: { inputTokens: 11, cachedInputTokens: 2, outputTokens: 7 },
    });
    expect(privateStub).not.toHaveProperty("issueId");
    expect(privateStub).not.toHaveProperty("contextSnapshot");
    expect(privateStub).not.toHaveProperty("resultJson");
    expect(JSON.stringify(privateStub)).not.toContain("Confidential email triage");
    expect(JSON.stringify(privateStub)).not.toContain("summary");

    const summarizedHistory = await request(app)
      .get(`/api/companies/${fixture.companyId}/heartbeat-runs?summary=true`);
    const summarizedStub = summarizedHistory.body.find((run: { id: string }) => run.id === fixture.privateRunId);
    expect(summarizedStub).toMatchObject({ redacted: true, durationMs: 60_000, costUsd: 0.42 });
    expect(summarizedStub.usageJson).toMatchObject({ inputTokens: 11, outputTokens: 7 });
    expect(summarizedStub).not.toHaveProperty("triggeredByRoutine");

    const readableHistory = await request(createApp(fixture.companyId, fixture.grantedAgentId))
      .get(`/api/companies/${fixture.companyId}/heartbeat-runs?summary=true`).expect(200);
    const readableRun = readableHistory.body.find((run: { id: string }) => run.id === fixture.privateRunId);
    expect(readableRun).toMatchObject({ issueId: fixture.issueId, triggeredByRoutine: true });

    const live = await request(app).get(`/api/companies/${fixture.companyId}/live-runs`);
    expect(live.status).toBe(200);
    expect(live.body[0]).toMatchObject({ id: fixture.privateRunId, redacted: true, costUsd: 0.42 });
    expect(live.body[0]).not.toHaveProperty("issueId");

    const maintenance = await request(app).get(`/api/heartbeat-runs/${fixture.maintenanceRunId}`);
    expect(maintenance.status).toBe(200);
    expect(maintenance.body.resultJson.summary).toBe("Maintenance complete");
  });

  it("filters latest failures within the requested run window and preserves private-run redaction", async () => {
    const f = await seedFixture();
    await db.update(heartbeatRuns).set({ status: "failed", createdAt: new Date("2026-10-26T10:00:00Z") })
      .where(eq(heartbeatRuns.id, f.privateRunId));
    await db.update(heartbeatRuns).set({ createdAt: new Date("2026-10-26T09:00:00Z") })
      .where(eq(heartbeatRuns.id, f.maintenanceRunId));
    const timeoutId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: timeoutId, companyId: f.companyId, agentId: f.otherAgentId, scopeKind: "company",
      invocationSource: "timer", status: "timed_out", createdAt: new Date("2026-10-26T11:00:00Z"),
    });
    const app = createApp(f.companyId, f.otherAgentId);
    const path = `/api/companies/${f.companyId}/heartbeat-runs?summary=true&latestFailuresOnly=true`;
    const response = await request(app).get(path).expect(200);
    expect(response.body.map((run: { id: string }) => run.id)).toEqual([timeoutId, f.privateRunId]);
    const privateStub = response.body[1];
    expect(privateStub).toMatchObject({ redacted: true, status: "failed" });
    expect(privateStub).not.toHaveProperty("issueId");
    expect(privateStub).not.toHaveProperty("contextSnapshot");
    expect(JSON.stringify(response.body)).not.toContain("Confidential email triage");
    const bounded = await request(app).get(`${path}&limit=1`).expect(200);
    expect(bounded.body.map((run: { id: string }) => run.id)).toEqual([timeoutId]);
    const agentOnly = await request(app).get(`${path}&agentId=${f.ownerAgentId}`).expect(200);
    expect(agentOnly.body.map((run: { id: string }) => run.id)).toEqual([f.privateRunId]);
    // A newer success suppresses an older failure rather than selecting the latest failure alone.
    await db.update(heartbeatRuns).set({ createdAt: new Date("2026-10-26T12:00:00Z") })
      .where(eq(heartbeatRuns.id, f.maintenanceRunId));
    const recovered = await request(app).get(path).expect(200);
    expect(recovered.body.map((run: { id: string }) => run.id)).toEqual([timeoutId]);
  });

  it("resolves a long submitted request through paginated run events only for authorized readers", async () => {
    const fixture = await seedFixture();
    const text = JSON.stringify({ schema: "paperclip.native-model-envelope.v3", task: { prompt: `${"earlier context ".repeat(1500)}current request after 8 KiB` } });
    await db.insert(heartbeatRunEvents).values({
      companyId: fixture.companyId, runId: fixture.privateRunId, agentId: fixture.ownerAgentId,
      seq: 2, eventType: "turn.submitted", stream: "system",
      payload: { prpEvent: { turnId: "turn-reference", eventType: "turn.submitted", payload: { text } } },
    });
    const reference = `/api/heartbeat-runs/${fixture.privateRunId}/events`;
    for (const agentId of [fixture.ownerAgentId, fixture.grantedAgentId]) {
      const app = createApp(fixture.companyId, agentId);
      const first = await request(app).get(`${reference}?limit=1`).expect(200);
      expect(first.body).toHaveLength(1);
      const next = await request(app).get(`${reference}?afterSeq=${first.body[0].seq}&limit=1`).expect(200);
      expect(next.body[0].payload.prpEvent).toMatchObject({ turnId: "turn-reference", payload: { text } });
    }
    await request(createApp(fixture.companyId, fixture.otherAgentId)).get(reference).expect(404);
    await request(createApp(randomUUID(), fixture.otherAgentId)).get(reference).expect(404);
  });

  it("gives a Paperclip support session only metadata for a run that used Google Workspace", async () => {
    const fixture = await seedFixture();
    googleRunIds.add(fixture.privateRunId);
    try {
      const support = createBoardApp(fixture.companyId, fixture.ownerUserId, { source: "cloud_tenant", supportSession: true });
      const owner = createBoardApp(fixture.companyId, fixture.ownerUserId, { source: "cloud_tenant" });
      for (const path of [
        `/api/heartbeat-runs/${fixture.privateRunId}`,
        `/api/heartbeat-runs/${fixture.privateRunId}/events`,
        `/api/heartbeat-runs/${fixture.privateRunId}/log`,
      ]) {
        const response = await request(support).get(path);
        expect(response.status, path).toBe(403);
        expect(response.body.code, path).toBe("support_session_google_data_restricted");
      }
      const supportHistory = await request(support).get(`/api/companies/${fixture.companyId}/heartbeat-runs`).expect(200);
      const stub = supportHistory.body.find((run: { id: string }) => run.id === fixture.privateRunId);
      expect(stub).toMatchObject({ redacted: true });
      expect(stub).not.toHaveProperty("resultJson");
      expect(JSON.stringify(stub)).not.toContain("Read the confidential email");
      const ownerHistory = await request(owner).get(`/api/companies/${fixture.companyId}/heartbeat-runs`).expect(200);
      const full = ownerHistory.body.find((run: { id: string }) => run.id === fixture.privateRunId);
      expect(full.resultJson.summary).toBe("Read the confidential email");
      expect((await request(owner).get(`/api/heartbeat-runs/${fixture.privateRunId}`)).status).toBe(200);
    } finally {
      googleRunIds.clear();
    }
  });

  it("gives a Paperclip support session only metadata on every other run surface", async () => {
    const f = await seedFixture();
    googleRunIds.add(f.privateRunId);
    const quotes = ["Read the confidential email", "private@example.test", "read private email", "Reply to the bank"];
    await db.update(heartbeatRuns).set({ nextAction: "Reply to the bank", livenessReason: "Reply to the bank" }).where(eq(heartbeatRuns.id, f.privateRunId));
    await db.update(issues).set({ executionRunId: f.privateRunId }).where(eq(issues.id, f.issueId));
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "agent", actorId: f.ownerAgentId, agentId: f.ownerAgentId,
      runId: f.privateRunId, action: "tool_gateway.call_allowed", entityType: "issue", entityId: f.issueId,
      details: { tool: "gmail", argumentsSummary: { summary: "Reply to the bank" } } });
    const [project] = await db.insert(projects).values({ companyId: f.companyId, name: "Inbox" }).returning();
    const [workspace] = await db.insert(executionWorkspaces).values({ companyId: f.companyId, projectId: project!.id, name: "Inbox",
      mode: "isolated_workspace", strategyType: "git_worktree" }).returning();
    await db.update(workspaceOperations).set({ executionWorkspaceId: workspace!.id }).where(eq(workspaceOperations.id, f.operationId));
    await db.insert(agentTaskSessions).values({ companyId: f.companyId, agentId: f.ownerAgentId, adapterType: "codex_local", taskKey: f.issueId,
      lastRunId: f.privateRunId, lastError: "Reply to the bank", goalJson: { objective: "Reply to the bank", lastReason: "Reply to the bank" } });
    await db.insert(agentRuntimeState).values({ companyId: f.companyId, agentId: f.ownerAgentId, adapterType: "codex_local",
      lastRunId: f.privateRunId, lastError: "Reply to the bank" })
      .onConflictDoUpdate({ target: agentRuntimeState.agentId, set: { lastRunId: f.privateRunId, lastError: "Reply to the bank" } });
    await db.update(agents).set({ status: "error", errorReason: "Reply to the bank" }).where(eq(agents.id, f.ownerAgentId));
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: f.ownerUserId, runId: f.privateRunId,
      action: "tool_gateway.call_allowed", entityType: "issue", entityId: f.issueId,
      details: { tool: "gmail", argumentsSummary: { summary: "Reply to the bank" } } });
    const withoutRunIds = new Set(["agents", "agent", "profile"]);
    const paths = {
      agents: `/api/companies/${f.companyId}/agents`,
      agent: `/api/agents/${f.ownerAgentId}`,
      agentRuntimeState: `/api/agents/${f.ownerAgentId}/runtime-state`,
      agentTaskSessions: `/api/agents/${f.ownerAgentId}/task-sessions`,
      profile: `/api/companies/${f.companyId}/users/${f.ownerUserId}/profile`,
      workspaceOperations: `/api/execution-workspaces/${workspace!.id}/workspace-operations`,
      runs: `/api/issues/${f.issueId}/runs`,
      recentRuns: `/api/issues/${f.issueId}/runs?view=recent`,
      selectedRuns: `/api/issues/${f.issueId}/runs?runIds=${f.privateRunId}`,
      liveRuns: `/api/issues/${f.issueId}/live-runs`,
      activeRun: `/api/issues/${f.issueId}/active-run`,
      companyLiveRuns: `/api/companies/${f.companyId}/live-runs`,
      operations: `/api/heartbeat-runs/${f.privateRunId}/workspace-operations`,
      taskActivity: `/api/issues/${f.issueId}/activity`,
      recentTaskActivity: `/api/issues/${f.issueId}/activity?view=recent`,
      companyActivity: `/api/companies/${f.companyId}/activity`,
      audit: `/api/companies/${f.companyId}/audit/agent-actions?actorScope=all`,
    };
    try {
      const admin = { source: "cloud_tenant" as const, isInstanceAdmin: true };
      const support = createBoardApp(f.companyId, f.ownerUserId, { ...admin, supportSession: true });
      const owner = createBoardApp(f.companyId, f.ownerUserId, admin);
      for (const [name, path] of Object.entries(paths)) {
        const shown = await request(support).get(path);
        const full = await request(owner).get(path);
        expect([shown.status, full.status], `${name}: ${JSON.stringify(shown.body)}`).toEqual([200, 200]);
        const text = (body: unknown) => quotes.filter((quote) => JSON.stringify(body).includes(quote));
        expect(text(shown.body), name).toEqual([]);
        expect(text(full.body), name).not.toEqual([]);
        // The run itself stays visible, so support can see that it happened.
        if (!withoutRunIds.has(name)) expect(JSON.stringify(shown.body), name).toContain(f.privateRunId);
      }
      // The audit download has no details column, so both sessions get the same rows without any content.
      const csv = `/api/companies/${f.companyId}/audit/agent-actions.csv?actorScope=all`;
      for (const app of [support, owner]) {
        const download = await request(app).get(csv);
        expect(download.status).toBe(200);
        expect(download.text).toContain("tool_gateway.call_allowed");
        expect(quotes.filter((quote) => download.text.includes(quote))).toEqual([]);
      }
      await db.update(heartbeatRuns).set({ status: "failed", error: "Reply to the bank" }).where(eq(heartbeatRuns.id, f.privateRunId));
      await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, agentId: f.ownerAgentId, runId: f.privateRunId, seq: 900,
        eventType: "lifecycle", message: "Bounded retry exhausted: Reply to the bank" });
      const failureCards = async (supportSession: boolean) => {
        const feed = await attentionService(db).list(f.companyId, { userId: f.ownerUserId, all: true, allowUnscopedAll: true, includeDismissed: true,
          actor: { type: "board", userId: f.ownerUserId, companyIds: [f.companyId], ...admin, supportSession } });
        return (["agent_error_alert", "failed_run"] as const).map((kind) => JSON.stringify(feed.items.find((item) => item.sourceKind === kind)));
      };
      for (const card of await failureCards(false)) expect(card).toContain("Reply to the bank");
      for (const card of await failureCards(true)) {
        expect(card).toBeTruthy();
        expect(card).not.toContain("Reply to the bank");
      }
      const log = await request(support).get(`/api/workspace-operations/${f.operationId}/log`);
      expect(log.status).toBe(403);
      expect(log.body.code).toBe("support_session_google_data_restricted");
      expect((await request(owner).get(`/api/workspace-operations/${f.operationId}/log`)).body.code).not.toBe("support_session_google_data_restricted");
    } finally {
      googleRunIds.clear();
    }
  });

  it("hides saved text that no pointer ties to the run it came from", async () => {
    const f = await seedFixture();
    // Nothing is marked as a Google run: these rows name another run, or none.
    await db.insert(agentTaskSessions).values([
      { companyId: f.companyId, agentId: f.ownerAgentId, adapterType: "codex_local", taskKey: "before-publication", goalJson: { objective: "Reply to the bank" } },
      { companyId: f.companyId, agentId: f.ownerAgentId, adapterType: "codex_local", taskKey: "later-run", lastRunId: f.maintenanceRunId,
        goalJson: { lastReason: "Reply to the bank" }, goalStatus: "active" },
    ]);
    await db.insert(agentRuntimeState).values({ companyId: f.companyId, agentId: f.ownerAgentId, adapterType: "codex_local", lastRunId: f.maintenanceRunId,
      stateJson: { note: "Reply to the bank" } }).onConflictDoUpdate({ target: agentRuntimeState.agentId, set: { stateJson: { note: "Reply to the bank" } } });
    await db.update(agents).set({ status: "error", errorReason: "Reply to the bank" }).where(eq(agents.id, f.ownerAgentId));
    const project = (await db.insert(projects).values({ companyId: f.companyId, name: "Inbox" }).returning())[0]!;
    const workspace = (await db.insert(executionWorkspaces).values({ companyId: f.companyId, projectId: project.id, name: "Inbox",
      mode: "isolated_workspace", strategyType: "git_worktree" }).returning())[0]!;
    const runless = (await db.insert(workspaceOperations).values({ companyId: f.companyId, executionWorkspaceId: workspace.id, phase: "provision",
      status: "failed", stdoutExcerpt: "Reply to the bank" }).returning())[0]!;
    const admin = { source: "cloud_tenant" as const, isInstanceAdmin: true };
    const support = createBoardApp(f.companyId, f.ownerUserId, { ...admin, supportSession: true });
    const owner = createBoardApp(f.companyId, f.ownerUserId, admin);
    for (const path of [`/api/agents/${f.ownerAgentId}/task-sessions`, `/api/agents/${f.ownerAgentId}/runtime-state`, `/api/agents/${f.ownerAgentId}`,
      `/api/companies/${f.companyId}/agents`, `/api/execution-workspaces/${workspace.id}/workspace-operations`]) {
      expect(JSON.stringify((await request(owner).get(path).expect(200)).body), path).toContain("Reply to the bank");
      expect(JSON.stringify((await request(support).get(path).expect(200)).body), path).not.toContain("Reply to the bank");
    }
    expect((await request(support).get(`/api/workspace-operations/${runless.id}/log`)).status).toBe(403);
  });

  it("has a decision for every field of a run, session, state or activity row", async () => {
    const f = await seedFixture();
    await db.update(issues).set({ executionRunId: f.privateRunId }).where(eq(issues.id, f.issueId));
    await db.insert(agentTaskSessions).values({ companyId: f.companyId, agentId: f.ownerAgentId, adapterType: "codex_local", taskKey: f.issueId, lastRunId: f.privateRunId });
    await db.insert(agentRuntimeState).values({ companyId: f.companyId, agentId: f.ownerAgentId, adapterType: "codex_local", lastRunId: f.privateRunId })
      .onConflictDoNothing();
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "agent", actorId: f.ownerAgentId, runId: f.privateRunId, action: "issue.updated",
      entityType: "issue", entityId: f.issueId });
    // A support session never sees these. Add a new field here, or to the shown fields when it can never quote what a run read.
    const hidden = {
      run: ["workPreview", "error", "usageJson", "resultJson", "failureCause", "livenessReason", "nextAction", "scheduledRetryReason", "execution",
        "environmentLease", "retryExhaustedReason", "retriedBy", "triggerDetail", "currentStatusMessage", "currentToolName", "lastAssistantSnippet",
        "sessionParamsJson", "sessionDisplayId", "sessionId", "stateJson", "lastError", "goalCapabilityJson", "goalJson", "goalStatus", "goalDesiredState",
        "goalSourceId", "goalSourceCursor", "goalRevision", "goalObservedAt"],
      execution: ["nextAction"],
      activity: ["details", "entity"],
      operation: ["command", "cwd", "logStore", "logRef", "logSha256", "stdoutExcerpt", "stderrExcerpt", "metadata"],
    };
    const owner = createBoardApp(f.companyId, f.ownerUserId, { source: "cloud_tenant", isInstanceAdmin: true });
    const row = async (path: string, pick: (body: any) => object = (body) => body[0]) => Object.keys(pick((await request(owner).get(path).expect(200)).body));
    const runRows = [
      await row(`/api/issues/${f.issueId}/runs`),
      await row(`/api/issues/${f.issueId}/live-runs`),
      await row(`/api/issues/${f.issueId}/active-run`, (body) => body),
      await row(`/api/agents/${f.ownerAgentId}/runtime-state`, (body) => body),
      await row(`/api/agents/${f.ownerAgentId}/task-sessions`),
      Object.keys(getTableColumns(agentTaskSessions)),
      Object.keys(getTableColumns(agentRuntimeState)),
    ].flat();
    const undecided = (fields: string[], shown: ReadonlySet<string>, never: string[]) => fields.filter((field) => !shown.has(field) && !never.includes(field));
    expect(undecided(runRows, SHOWN_RUN_FIELDS, hidden.run)).toEqual([]);
    expect(undecided(await row(`/api/issues/${f.issueId}/runs`, (body) => body[0].execution), SHOWN_EXECUTION_FIELDS, hidden.execution)).toEqual([]);
    expect(undecided([...Object.keys(getTableColumns(activityLog)), ...await row(`/api/companies/${f.companyId}/activity`),
      ...await row(`/api/companies/${f.companyId}/audit/agent-actions?actorScope=all`, (body) => body.items[0])], SHOWN_ACTIVITY_FIELDS, hidden.activity)).toEqual([]);
    expect(undecided([...Object.keys(getTableColumns(workspaceOperations)), ...await row(`/api/heartbeat-runs/${f.privateRunId}/workspace-operations`)],
      SHOWN_OPERATION_FIELDS, hidden.operation)).toEqual([]);
    expect([...hidden.operation.filter((field) => SHOWN_OPERATION_FIELDS.has(field)), ...hidden.run.filter((field) => SHOWN_RUN_FIELDS.has(field)), ...hidden.activity.filter((field) => SHOWN_ACTIVITY_FIELDS.has(field))]).toEqual([]);
  });

  it("returns full private-run content to the owner and an explicitly granted agent", async () => {
    const fixture = await seedFixture();

    for (const agentId of [fixture.ownerAgentId, fixture.grantedAgentId]) {
      const app = createApp(fixture.companyId, agentId);
      const detail = await request(app).get(`/api/heartbeat-runs/${fixture.privateRunId}`);
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({ issueId: fixture.issueId });
      expect(detail.body.resultJson.summary).toBe("Read the confidential email");

      const events = await request(app).get(`/api/heartbeat-runs/${fixture.privateRunId}/events`);
      expect(events.status).toBe(200);
      expect(events.body[0].message).toBe("private@example.test");

      const linkedIssues = await request(app).get(`/api/heartbeat-runs/${fixture.privateRunId}/issues`);
      expect(linkedIssues.status).toBe(200);
      expect(linkedIssues.body[0]).toMatchObject({ issueId: fixture.issueId, title: "Confidential email triage" });
    }
  });

  it("filters private task links from a readable company run while preserving authorized links", async () => {
    const fixture = await seedFixture();
    const publicIssueId = randomUUID();
    await db.insert(issues).values({
      id: publicIssueId, companyId: fixture.companyId, identifier: "RPR-2",
      title: "Public follow-up", visibility: "open", status: "todo",
    });
    await db.insert(activityLog).values([fixture.issueId, publicIssueId].map(entityId => ({
      companyId: fixture.companyId, runId: fixture.maintenanceRunId,
      agentId: fixture.ownerAgentId, actorType: "agent", actorId: fixture.ownerAgentId,
      action: "issue.comment_added", entityType: "issue", entityId,
    })));

    const outsider = await request(createApp(fixture.companyId, fixture.otherAgentId))
      .get(`/api/heartbeat-runs/${fixture.maintenanceRunId}/issues`);
    expect(outsider.status).toBe(200);
    expect(outsider.body).toEqual([expect.objectContaining({ issueId: publicIssueId, title: "Public follow-up" })]);
    expect(JSON.stringify(outsider.body)).not.toContain(fixture.issueId);
    expect(JSON.stringify(outsider.body)).not.toContain("Confidential email triage");
    expect(JSON.stringify(outsider.body)).not.toContain("RPR-1");

    for (const agentId of [fixture.ownerAgentId, fixture.grantedAgentId]) {
      const response = await request(createApp(fixture.companyId, agentId))
        .get(`/api/heartbeat-runs/${fixture.maintenanceRunId}/issues`);
      expect(response.status).toBe(200);
      expect(response.body.map((row: { issueId: string }) => row.issueId).sort())
        .toEqual([fixture.issueId, publicIssueId].sort());
    }
  });

  it("filters credential diagnostics in full-run and history responses by viewer", async () => {
    const fixture = await seedFixture();
    const readerId = `reader-${randomUUID()}`;
    await db.insert(authUsers).values({ id: readerId, name: "Task reader", email: `${readerId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: fixture.companyId, principalType: "user", principalId: readerId, status: "active", membershipRole: "operator" });
    await db.update(issues).set({ visibility: "open", privacyRootIssueId: null }).where(eq(issues.id, fixture.issueId));
    const applicationId = randomUUID(), connectionId = randomUUID(), grantId = randomUUID();
    await db.insert(toolApplications).values({ id: applicationId, companyId: fixture.companyId, name: "AI fixture", type: "rest_api" });
    await db.insert(toolConnections).values({ id: connectionId, companyId: fixture.companyId, applicationId, name: "Owner's API key", uid: "credential-fixture", connectionPurpose: "ai", transport: "runtime_auth" });
    await db.insert(connectionGrants).values({ id: grantId, companyId: fixture.companyId, connectionId, kind: "user", subjectUserId: fixture.ownerUserId });
    await db.update(heartbeatRuns).set({ status: "failed", responsibleUserId: fixture.otherUserId,
      errorCode: "configuration_incomplete", error: "This credential is not shared with the responsible user",
      resultJson: { configurationIncomplete: { selectionFailure: "ai_connection_credential_not_shared",
        credentialAccess: { connectionName: "Owner's API key", grantId } } },
    }).where(eq(heartbeatRuns.id, fixture.privateRunId));
    for (const userId of [fixture.ownerUserId, fixture.otherUserId, readerId]) {
      const app = createBoardApp(fixture.companyId, userId);
      const detail = await request(app).get(`/api/heartbeat-runs/${fixture.privateRunId}`);
      const history = await request(app).get(`/api/companies/${fixture.companyId}/heartbeat-runs`);
      expect(detail.status).toBe(200);
      expect(history.status).toBe(200);
      const expected = userId === readerId ? {} : { connectionName: "Owner's API key" };
      expect(detail.body.resultJson.configurationIncomplete.credentialAccess).toEqual(expected);
      expect(JSON.stringify(detail.body)).not.toContain(grantId);
      expect(JSON.stringify(history.body)).not.toContain(grantId);
      if (userId === readerId) expect(JSON.stringify(history.body)).not.toContain("Owner's API key");
    }
  });

  it("returns no linked issue metadata to a non-member", async () => {
    const fixture = await seedFixture();
    const response = await request(createApp(fixture.companyId, fixture.otherAgentId))
      .get(`/api/heartbeat-runs/${fixture.privateRunId}/issues`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual([]);
  });

  it("returns an actor-bound saved native Stop claim through the real run detail", async () => {
    const fixture = await seedFixture();
    await db.update(heartbeatRuns).set({ status: "failed", runtimeMode: "native", nativeIssueId: fixture.issueId, resultJson: null })
      .where(eq(heartbeatRuns.id, fixture.privateRunId));
    await db.insert(nativeRunFinalizations).values({ runId: fixture.privateRunId, companyId: fixture.companyId,
      issueId: fixture.issueId, phase: "retryable_failure" });
    const requestId = randomUUID();
    await claimCancellationRequest(db, fixture.privateRunId, fixture.companyId, requestId, fixture.ownerUserId);
    const detail = await request(createBoardApp(fixture.companyId, fixture.ownerUserId)).get(`/api/heartbeat-runs/${fixture.privateRunId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.execution.canStop).toBe(true);
    expect(detail.body.resultJson.startupCancellation).toMatchObject({ cancellationRequestId: requestId,
      requestedBy: { type: "board", userId: fixture.ownerUserId } });
    expect(detail.body.resultJson.nativeCancellation).toBeUndefined();
    await expect(claimCancellationRequest(db, fixture.privateRunId, fixture.companyId, requestId, fixture.otherUserId))
      .rejects.toMatchObject({ status: 409 });
    await expect(claimCancellationRequest(db, fixture.privateRunId, fixture.companyId, requestId, fixture.ownerUserId))
      .resolves.toMatchObject({ status: "failed" });
  });

  it("rejects stale failed-native Stop correlation before cancellation activity is recorded", async () => {
    const fixture = await seedFixture();
    await db.update(heartbeatRuns).set({ status: "failed", runtimeMode: "native", nativeIssueId: fixture.issueId,
      driverKind: "codex_app_server", resultJson: null,
    }).where(eq(heartbeatRuns.id, fixture.privateRunId));
    await db.insert(nativeRunFinalizations).values({ runId: fixture.privateRunId, companyId: fixture.companyId,
      issueId: fixture.issueId, phase: "retryable_failure" });
    const app = createBoardApp(fixture.companyId, fixture.ownerUserId);
    const detail = await request(app).get(`/api/heartbeat-runs/${fixture.privateRunId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.execution.canStop).toBe(true);
    await db.update(nativeRunFinalizations).set({ phase: "terminal_failure", failureCode: "retry_authority_revoked" })
      .where(eq(nativeRunFinalizations.runId, fixture.privateRunId));
    const before = await db.select().from(activityLog).where(eq(activityLog.companyId, fixture.companyId));
    const unchanged = await request(app).post(`/api/heartbeat-runs/${fixture.privateRunId}/cancel`).send({});
    expect(unchanged.status).toBe(200);
    expect(unchanged.body).toMatchObject({ status: "failed", resultJson: null });
    const recorded = await db.select().from(activityLog).where(eq(activityLog.companyId, fixture.companyId));
    expect(recorded).toHaveLength(before.length + 1);
    expect(recorded.at(-1)?.action).toBe("heartbeat.cancelled");
    const denied = await request(app).post(`/api/heartbeat-runs/${fixture.privateRunId}/cancel`)
      .send({ cancellationRequestId: randomUUID() });
    expect(denied.status).toBe(409);
    expect(await db.select().from(activityLog).where(eq(activityLog.companyId, fixture.companyId))).toEqual(recorded);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.privateRunId)))[0])
      .toMatchObject({ status: "failed", resultJson: null });
  });

  it("records an agent that stopped a waiting run as the actor of the task change", async () => {
    const fixture = await seedFixture();
    const [run] = await db.update(heartbeatRuns).set({ status: "cancelled", startedAt: null, finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, fixture.privateRunId)).returning();
    await db.update(issues).set({ executionRunId: fixture.privateRunId, executionLockedAt: new Date() })
      .where(eq(issues.id, fixture.issueId));

    await expect(returnStoppedWaitingTaskToTodo(db, run!, { agentId: fixture.otherAgentId }))
      .resolves.toEqual({ issueId: fixture.issueId });

    const activity = await db.select().from(activityLog).where(eq(activityLog.companyId, fixture.companyId));
    expect(activity.find((row) => row.action === "issue.updated")).toMatchObject({ actorType: "agent",
      actorId: fixture.otherAgentId, entityId: fixture.issueId,
      details: expect.objectContaining({ reason: "stopped_while_waiting" }) });
  });

  it("Stop on a task waiting in line cancels its run and wake, frees the task, and logs both changes", async () => {
    const fixture = await seedFixture();
    await db.update(heartbeatRuns).set({ status: "queued", startedAt: null, finishedAt: null, resultJson: null,
      nextEventSeq: 100 })
      .where(eq(heartbeatRuns.id, fixture.privateRunId));
    await db.update(issues).set({ executionRunId: fixture.privateRunId, executionLockedAt: new Date() })
      .where(eq(issues.id, fixture.issueId));

    const denied = await request(createBoardApp(fixture.companyId, fixture.otherUserId))
      .post(`/api/heartbeat-runs/${fixture.privateRunId}/cancel`).send({});
    expect(denied.status).toBe(404);
    expect((await db.select().from(issues).where(eq(issues.id, fixture.issueId)))[0]?.status).toBe("in_progress");

    // Correlated Stop is for native runs only. It must leave a waiting legacy
    // run and its task untouched; task Stop sends the plain request below.
    const correlated = await request(createBoardApp(fixture.companyId, fixture.ownerUserId))
      .post(`/api/heartbeat-runs/${fixture.privateRunId}/cancel`).send({ cancellationRequestId: randomUUID() });
    expect(correlated.status).toBe(409);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.privateRunId)))[0]?.status).toBe("queued");
    expect((await db.select().from(issues).where(eq(issues.id, fixture.issueId)))[0]?.status).toBe("in_progress");

    const stopped = await request(createBoardApp(fixture.companyId, fixture.ownerUserId))
      .post(`/api/heartbeat-runs/${fixture.privateRunId}/cancel`).send({});
    expect(stopped.status).toBe(200);
    expect(stopped.body.status).toBe("cancelled");
    expect(stopped.body.resultJson?.executionCancellation).toMatchObject({
      state: "acknowledged",
      proof: "cancelled_before_start",
      acknowledgedAt: expect.any(String),
    });
    expect((await db.select().from(issues).where(eq(issues.id, fixture.issueId)))[0])
      .toMatchObject({ status: "todo", executionRunId: null });
    const activity = await db.select().from(activityLog).where(eq(activityLog.companyId, fixture.companyId));
    expect(activity.map((row) => row.action)).toEqual(expect.arrayContaining(["heartbeat.cancelled", "issue.updated"]));
    expect(activity.find((row) => row.action === "issue.updated")).toMatchObject({ actorType: "user",
      actorId: fixture.ownerUserId, entityId: fixture.issueId, details: expect.objectContaining({ status: "todo",
        previousStatus: "in_progress", reason: "stopped_while_waiting" }) });

    const [retryRun] = await db.insert(heartbeatRuns).values({
      companyId: fixture.companyId, agentId: fixture.ownerAgentId, status: "scheduled_retry",
      runtimeMode: "legacy", startedAt: null, finishedAt: null, resultJson: null,
      contextSnapshot: { issueId: fixture.issueId },
    }).returning();
    const stoppedRetry = await request(createBoardApp(fixture.companyId, fixture.ownerUserId))
      .post(`/api/heartbeat-runs/${retryRun!.id}/cancel`).send({});
    expect(stoppedRetry.status).toBe(200);
    expect(stoppedRetry.body.status).toBe("cancelled");
    expect(stoppedRetry.body.resultJson?.executionCancellation).toMatchObject({
      state: "acknowledged",
      proof: "cancelled_before_start",
      acknowledgedAt: expect.any(String),
    });

    const [racedRun] = await db.insert(heartbeatRuns).values({
      companyId: fixture.companyId, agentId: fixture.ownerAgentId, status: "queued",
      runtimeMode: "legacy", startedAt: null, finishedAt: null, resultJson: null,
      contextSnapshot: { issueId: fixture.issueId },
    }).returning();
    let txCalls = 0;
    const racingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof db.transaction>) => {
            txCalls += 1;
            if (txCalls === 3) {
              await target.update(heartbeatRuns)
                .set({ status: "running", startedAt: new Date() })
                .where(eq(heartbeatRuns.id, racedRun!.id));
            }
            return target.transaction(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const racedResult = await heartbeatService(racingDb).cancelRun(racedRun!.id, "Cancelled by a user", {
      resultJson: { cancelledByActorType: "user", cancelledByUserId: fixture.ownerUserId },
    });
    expect(racedResult?.status).toBe("running");
    const [persistedRaced] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, racedRun!.id));
    expect(persistedRaced?.status).toBe("running");
    expect((persistedRaced?.resultJson as Record<string, any>)?.executionCancellation?.state).toBe("requested");
    expect((persistedRaced?.resultJson as Record<string, any>)?.executionCancellation?.proof).not.toBe("cancelled_before_start");
  });

  it("conceals private runs from unauthorized cancellation and watchdog mutations", async () => {
    const fixture = await seedFixture();

    const deniedCancel = await request(createBoardApp(fixture.companyId, fixture.otherUserId))
      .post(`/api/heartbeat-runs/${fixture.privateRunId}/cancel`);
    expect(deniedCancel.status).toBe(404);

    const deniedWatchdog = await request(createApp(fixture.companyId, fixture.otherAgentId))
      .post(`/api/heartbeat-runs/${fixture.privateRunId}/watchdog-decisions`)
      .send({ decision: "continue" });
    expect(deniedWatchdog.status).toBe(404);

    const allowedWatchdog = await request(createBoardApp(fixture.companyId, fixture.ownerUserId))
      .post(`/api/heartbeat-runs/${fixture.privateRunId}/watchdog-decisions`)
      .send({ decision: "continue" });
    expect(allowedWatchdog.status).toBe(200);

    await db.update(heartbeatRuns)
      .set({ status: "succeeded" })
      .where(eq(heartbeatRuns.id, fixture.privateRunId));
    const allowedCancel = await request(createBoardApp(fixture.companyId, fixture.ownerUserId))
      .post(`/api/heartbeat-runs/${fixture.privateRunId}/cancel`);
    expect(allowedCancel.status).toBe(200);
    expect(allowedCancel.body.id).toBe(fixture.privateRunId);
  });

  it("keeps deleted-issue runs and operation history bound to a fail-closed tombstone", async () => {
    const fixture = await seedFixture();

    await db.delete(issues).where(eq(issues.id, fixture.issueId));

    const missingDetail = await request(createApp(fixture.companyId, fixture.ownerAgentId))
      .get(`/api/heartbeat-runs/${fixture.privateRunId}`);
    expect(missingDetail.status).toBe(404);

    const [tombstonedRun] = await db.select({
      scopeKind: heartbeatRuns.scopeKind,
      issueId: heartbeatRuns.issueId,
    })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, fixture.privateRunId));
    expect(tombstonedRun).toEqual({ scopeKind: "issue", issueId: null });

    const [operation] = await db.select({
      heartbeatRunId: workspaceOperations.heartbeatRunId,
      issueId: workspaceOperations.issueId,
    })
      .from(workspaceOperations)
      .where(eq(workspaceOperations.id, fixture.operationId));
    expect(operation).toEqual({ heartbeatRunId: fixture.privateRunId, issueId: null });

    const missingOperationLog = await request(createApp(fixture.companyId, fixture.ownerAgentId))
      .get(`/api/workspace-operations/${fixture.operationId}/log`);
    expect(missingOperationLog.status).toBe(404);
  });

  it("logs would-deny decisions without enforcing them in shadow mode", async () => {
    const fixture = await seedFixture();
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "shadow";
    try {
      const response = await request(createApp(fixture.companyId, fixture.otherAgentId))
        .get(`/api/heartbeat-runs/${fixture.privateRunId}`);
      expect(response.status).toBe(200);
      expect(response.body.resultJson.summary).toBe("Read the confidential email");
    } finally {
      process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    }
  });
  it("batches distinct issue bindings without changing current authorization decisions", async () => {
    const fixture = await seedFixture();
    const ids = Array.from({ length: 64 }, () => randomUUID());
    await db.insert(issues).values(ids.map((id, index) => ({
      id, companyId: fixture.companyId, title: `History ${index}`, status: "in_progress",
      visibility: index % 2 ? "private" : "open", privacyRootIssueId: index % 2 ? id : null,
      assigneeAgentId: fixture.ownerAgentId, responsibleUserId: fixture.ownerUserId,
    })));
    const queries: string[] = [];
    const observedDb = drizzle(db.$client, { schema, logger: { logQuery(query) { queries.push(query); } } }) as typeof db;
    const access = authorizationService(observedDb);
    const actor = { type: "agent" as const, companyId: fixture.companyId, agentId: fixture.grantedAgentId };
    const bindings = [...ids, fixture.issueId].map(issueId => ({ companyId: fixture.companyId, scopeKind: "issue" as const, issueId }));
    const runs = [...bindings, ...bindings, { ...bindings[0], companyId: randomUUID() },
      { ...bindings[0], issueId: randomUUID() }, { companyId: fixture.companyId, scopeKind: "company" as const },
      { companyId: fixture.companyId, scopeKind: "issue" as const }];
    const individual = await getHeartbeatRunReadDecisions(observedDb, { decide: access.decide }, actor, runs);
    const individualCount = queries.length;
    queries.length = 0;
    const batched = await getHeartbeatRunReadDecisions(observedDb, access, actor, runs);
    expect(batched).toEqual(individual);
    expect(batched.slice(0, 64)).toEqual(ids.map((_, index) => index % 2 === 0));
    expect(batched.at(64)).toBe(true);
    expect(batched.slice(-4)).toEqual([false, false, true, false]);
    expect(queries.length).toBeLessThan(25);
    expect(queries.length).toBeLessThan(individualCount / 4);
    await db.update(issueAccessGrants).set({ revokedAt: new Date() }).where(eq(issueAccessGrants.subjectId, fixture.grantedAgentId));
    expect((await getHeartbeatRunReadDecisions(observedDb, access, actor, runs)).at(64)).toBe(false);
  });

  it.each(["enforce", "shadow", "off"])("keeps missing and foreign issue bindings closed in %s mode", async mode => {
    const fixture = await seedFixture();
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = mode;
    try {
      const access = authorizationService(db);
      const actor = { type: "board" as const, userId: fixture.ownerUserId };
      const binding = { companyId: fixture.companyId, scopeKind: "issue" as const, issueId: fixture.issueId };
      const runs = [binding, { ...binding, issueId: randomUUID() }, { ...binding, companyId: randomUUID() }];
      const expected = await getHeartbeatRunReadDecisions(db, { decide: access.decide }, actor, runs);
      expect(await getHeartbeatRunReadDecisions(db, access, actor, runs)).toEqual(expected);
      expect(expected).toEqual([true, false, false]);
      await db.delete(companyMemberships).where(eq(companyMemberships.principalId, fixture.ownerUserId));
      expect(await getHeartbeatRunReadDecisions(db, access, actor, [binding])).toEqual(
        await getHeartbeatRunReadDecisions(db, { decide: access.decide }, actor, [binding]),
      );
    } finally { process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce"; }
  });

  it("checks more than 500 task bindings with bounded company-scoped queries", async () => {
    const fixture = await seedFixture();
    const ids = Array.from({ length: 501 }, () => randomUUID());
    await db.insert(issues).values(ids.map((id, index) => ({
      id, companyId: fixture.companyId, title: `Batch ${index}`, visibility: "open", status: "in_progress",
    })));
    const queries: { query: string; params: unknown[] }[] = [];
    const observedDb = drizzle(db.$client, { schema, logger: { logQuery(query, params) { queries.push({ query, params }); } } }) as typeof db;
    const access = authorizationService(observedDb);
    const actor = { type: "agent" as const, companyId: fixture.companyId, agentId: fixture.ownerAgentId };
    const runs = ids.map(issueId => ({ companyId: fixture.companyId, scopeKind: "issue" as const, issueId }));
    expect(await getHeartbeatRunReadDecisions(observedDb, access, actor, runs)).toEqual(ids.map(() => true));
    const issueLookups = queries.filter(({ query }) => query.includes('from "issues"') && query.includes('left join "projects"'));
    expect(queries.filter(({ query }) => query.startsWith('select "id" from "issues"'))).toHaveLength(0);
    expect(
      issueLookups
        .map(({ params }) => {
          const idsParam = params.find((p) => Array.isArray(p));
          return Array.isArray(idsParam) ? idsParam.length : 0;
        })
        .sort((a, b) => a - b),
    ).toEqual([1, 500]);
  });

  it("captures batch inputs before awaiting reads and rejects a failed batch", async () => {
    const fixture = await seedFixture();
    const access = authorizationService(db);
    const actor = { type: "agent" as const, companyId: fixture.companyId, agentId: fixture.ownerAgentId };
    const binding = { companyId: fixture.companyId, scopeKind: "issue" as const, issueId: fixture.issueId };
    const decideReads = vi.spyOn(access, "decideReads");
    const pending = getHeartbeatRunReadDecisions(db, access, actor, [binding, binding]);
    binding.issueId = randomUUID();
    expect(await pending).toEqual([true, true]);
    expect(decideReads).toHaveBeenCalledExactlyOnceWith(
      actor,
      [expect.objectContaining({ issueId: fixture.issueId })],
      { requireExistingIssues: true },
    );
    const error = new Error("authorization unavailable");
    decideReads.mockRejectedValueOnce(error);
    const current = { ...binding, issueId: fixture.issueId };
    await expect(getHeartbeatRunReadDecisions(db, access, actor, [current])).rejects.toBe(error);
    const transient = Object.assign(new Error("temporary disconnect"), { code: "CONNECTION_CLOSED" });
    decideReads.mockRejectedValueOnce(transient);
    expect(await getHeartbeatRunReadDecisions(db, access, actor, [current])).toEqual([true]);
  });

  it("does no database or authorization work for company-only or empty batches", async () => {
    const fixture = await seedFixture();
    const queries: string[] = [];
    const observedDb = drizzle(db.$client, { schema, logger: { logQuery(query) { queries.push(query); } } }) as typeof db;
    const access = authorizationService(observedDb);
    const decideReads = vi.spyOn(access, "decideReads");
    const actor = { type: "agent" as const, companyId: fixture.companyId, agentId: fixture.ownerAgentId };
    expect(await getHeartbeatRunReadDecisions(observedDb, access, actor, [])).toEqual([]);
    expect(await getHeartbeatRunReadDecisions(observedDb, access, actor, [
      { companyId: fixture.companyId, scopeKind: "company" }, { companyId: fixture.companyId, scopeKind: "issue" },
    ])).toEqual([true, false]);
    expect(queries).toEqual([]);
    expect(decideReads).not.toHaveBeenCalled();
  });

  it.each(["owner", "outsider"])("checks concurrent duplicate issue runs once for the %s", async (viewer) => {
    const fixture = await seedFixture();
    const access = authorizationService(db);
    const decide = vi.spyOn(access, "decide");
    const actor = {
      type: "agent" as const,
      companyId: fixture.companyId,
      agentId: viewer === "owner" ? fixture.ownerAgentId : fixture.otherAgentId,
    };
    const binding = { companyId: fixture.companyId, scopeKind: "issue" as const, issueId: fixture.issueId };
    const decisions = await getHeartbeatRunReadDecisions(db, { decide: access.decide }, actor, Array.from({ length: 200 }, () => ({ ...binding })));
    expect(decisions).toEqual(Array(200).fill(viewer === "owner"));
    expect(decide).toHaveBeenCalledTimes(1);
    decide.mockRestore();
  });

  it("keeps company scope, issue scope, and company identity separate", async () => {
    const fixture = await seedFixture();
    const access = authorizationService(db);
    const actor = { type: "agent" as const, companyId: fixture.companyId, agentId: fixture.ownerAgentId };
    const binding = { companyId: fixture.companyId, scopeKind: "issue" as const, issueId: fixture.issueId };
    expect(await getHeartbeatRunReadDecisions(db, access, actor, [binding, { ...binding, companyId: randomUUID() }])).toEqual([true, false]);
    expect(await getHeartbeatRunReadDecisions(db, access, { ...actor, agentId: fixture.otherAgentId }, [
      { ...binding, scopeKind: "company" }, binding, { ...binding, scopeKind: null },
      { companyId: fixture.companyId, scopeKind: "issue" },
    ])).toEqual([true, false, false, false]);
  });

  it("uses the captured binding if a caller changes its input while checks are pending", async () => {
    const fixture = await seedFixture();
    const access = authorizationService(db);
    const decide = vi.spyOn(access, "decide");
    const actor = { type: "agent" as const, companyId: fixture.companyId, agentId: fixture.ownerAgentId };
    const binding = { companyId: fixture.companyId, scopeKind: "issue" as const, issueId: fixture.issueId };
    const pending = getHeartbeatRunReadDecisions(db, { decide: access.decide }, actor, [binding, binding]);
    binding.issueId = randomUUID();
    expect(await pending).toEqual([true, true]);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      resource: expect.objectContaining({ companyId: fixture.companyId, issueId: fixture.issueId }),
    }));
  });

  it("does not share decisions between actors", async () => {
    const fixture = await seedFixture();
    const access = authorizationService(db);
    const binding = { companyId: fixture.companyId, scopeKind: "issue" as const, issueId: fixture.issueId };
    const actor = { type: "agent" as const, companyId: fixture.companyId, agentId: fixture.ownerAgentId };
    expect(await getHeartbeatRunReadDecisions(db, access, actor, [binding])).toEqual([true]);
    expect(await getHeartbeatRunReadDecisions(db, access, { ...actor, agentId: fixture.otherAgentId }, [binding])).toEqual([false]);
  });

  it("keeps event and operation authorization reads narrow for large runs", async () => {
    const fixture = await seedFixture();
    await db.update(heartbeatRuns).set({
      contextSnapshot: { issueId: fixture.issueId, prompt: "large-private-context".repeat(65_536) },
      runnerProfileJson: { instructions: "large-private-profile".repeat(65_536) },
    }).where(eq(heartbeatRuns.id, fixture.privateRunId));
    const queries: string[] = [];
    const observedDb = drizzle(db.$client, { schema, logger: { logQuery(query) { queries.push(query); } } }) as typeof db;
    const app = createApp(fixture.companyId, fixture.grantedAgentId, observedDb);
    const response = await request(app).get(`/api/heartbeat-runs/${fixture.privateRunId}/events`);
    expect(response.status).toBe(200);
    expect(response.body[0].message).toBe("private@example.test");
    expect(queries.some(query => query.startsWith('select "id", "company_id", "scope_kind", "issue_id", "status" from "heartbeat_runs"'))).toBe(true);
    expect(queries.filter(query => query.startsWith("select ")).join("\n")).not.toMatch(/"runner_profile_json"|"stdout_excerpt"/);
    queries.length = 0;
    const [operation] = await db.select().from(workspaceOperations).where(eq(workspaceOperations.id, fixture.operationId));
    expect(await canActorReadWorkspaceOperation(observedDb, authorizationService(observedDb), {
      type: "agent", companyId: fixture.companyId, agentId: fixture.grantedAgentId,
    }, operation)).toBe(true);
    expect(queries.some(query => query.startsWith('select "company_id", "scope_kind", "issue_id" from "heartbeat_runs"'))).toBe(true);
    expect(queries.filter(query => query.startsWith("select ")).join("\n")).not.toMatch(/"runner_profile_json"|"stdout_excerpt"/);
    await db.update(issueAccessGrants).set({ revokedAt: new Date() }).where(eq(issueAccessGrants.subjectId, fixture.grantedAgentId));
    expect((await request(app).get(`/api/heartbeat-runs/${fixture.privateRunId}/events`)).status).toBe(404);
  });

  it("rechecks a revoked grant on the next history request", async () => {
    const fixture = await seedFixture();
    const duplicateId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: duplicateId, companyId: fixture.companyId, agentId: fixture.ownerAgentId,
      scopeKind: "issue", issueId: fixture.issueId, invocationSource: "on_demand", status: "succeeded",
      resultJson: { summary: "PRIVATE_HISTORY_CANARY" },
    });
    const app = createApp(fixture.companyId, fixture.grantedAgentId);
    const path = `/api/companies/${fixture.companyId}/heartbeat-runs`;
    const permitted = await request(app).get(path);
    expect(permitted.status).toBe(200);
    expect(permitted.body.find((run: { id: string }) => run.id === duplicateId).resultJson.summary).toBe("PRIVATE_HISTORY_CANARY");
    await db.update(issueAccessGrants).set({ revokedAt: new Date() }).where(eq(issueAccessGrants.subjectId, fixture.grantedAgentId));
    for (const suffix of ["", "?summary=true"]) {
      const denied = await request(app).get(path + suffix);
      expect(denied.status).toBe(200);
      for (const id of [fixture.privateRunId, duplicateId]) {
        expect(denied.body.find((run: { id: string }) => run.id === id)).toMatchObject({ id, redacted: true });
      }
      expect(JSON.stringify(denied.body)).not.toContain("PRIVATE_HISTORY_CANARY");
      expect(JSON.stringify(denied.body)).not.toContain("private@example.test");
    }
  });

  it("fails closed when a shared decision rejects and can recover in a new request", async () => {
    const fixture = await seedFixture();
    const access = authorizationService(db);
    const error = new Error("authorization unavailable");
    const decide = vi.spyOn(access, "decide").mockRejectedValue(error);
    const actor = { type: "agent" as const, companyId: fixture.companyId, agentId: fixture.ownerAgentId };
    const binding = { companyId: fixture.companyId, scopeKind: "issue" as const, issueId: fixture.issueId };
    await expect(getHeartbeatRunReadDecisions(db, { decide: access.decide }, actor, Array(20).fill(binding))).rejects.toBe(error);
    expect(decide).toHaveBeenCalledTimes(1);
    decide.mockRestore();
    expect(await getHeartbeatRunReadDecisions(db, access, actor, [binding])).toEqual([true]);
  });

  it("rejects an issue deleted before the next request", async () => {
    const fixture = await seedFixture();
    const access = authorizationService(db);
    const actor = { type: "agent" as const, companyId: fixture.companyId, agentId: fixture.ownerAgentId };
    const binding = { companyId: fixture.companyId, scopeKind: "issue" as const, issueId: fixture.issueId };
    expect(await getHeartbeatRunReadDecisions(db, access, actor, [binding])).toEqual([true]);
    await db.delete(issues).where(eq(issues.id, fixture.issueId));
    expect(await getHeartbeatRunReadDecisions(db, access, actor, [binding])).toEqual([false]);
  });

  it("batches workspace operation privacy checks to O(1) for verified runs while preserving exact ACL parity", async () => {
    const fixture = await seedFixture();
    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId: fixture.companyId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Shared Workspace",
      status: "active",
      sourceIssueId: fixture.issueId,
      derivedFromExecutionWorkspaceId: null,
      metadata: null,
    }).returning();
    const [secondWorkspace] = await db.insert(executionWorkspaces).values({
      companyId: fixture.companyId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Second Shared Workspace",
      status: "active",
      sourceIssueId: fixture.issueId,
      derivedFromExecutionWorkspaceId: null,
      metadata: null,
    }).returning();
    await db.update(heartbeatRuns)
      .set({ contextSnapshot: { executionWorkspaceId: workspace!.id } })
      .where(eq(heartbeatRuns.id, fixture.privateRunId));
    await db.update(workspaceOperations)
      .set({ executionWorkspaceId: workspace!.id })
      .where(eq(workspaceOperations.id, fixture.operationId));

    const extraOps = Array.from({ length: 24 }, (_, idx) => ({
      companyId: fixture.companyId,
      executionWorkspaceId: workspace!.id,
      heartbeatRunId: fixture.privateRunId,
      issueId: fixture.issueId,
      phase: "prepare",
      status: "succeeded",
      stdoutExcerpt: `op-${idx}`,
    }));
    await db.insert(workspaceOperations).values(extraOps);

    const [allowedCompanyRun] = await db.insert(heartbeatRuns).values({
      companyId: fixture.companyId,
      agentId: fixture.ownerAgentId,
      scopeKind: "company",
      issueId: null,
      invocationSource: "on_demand",
      status: "succeeded",
    }).returning();
    const [secretIssue] = await db.insert(issues).values({
      companyId: fixture.companyId,
      title: "Unshared Secret",
      visibility: "private",
      assigneeAgentId: fixture.ownerAgentId,
    }).returning();
    const [secretRun] = await db.insert(heartbeatRuns).values({
      companyId: fixture.companyId,
      agentId: fixture.ownerAgentId,
      scopeKind: "issue",
      issueId: secretIssue!.id,
      invocationSource: "on_demand",
      status: "succeeded",
    }).returning();
    const [secretWorkspace] = await db.insert(executionWorkspaces).values({
      companyId: fixture.companyId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Secret Workspace",
      status: "active",
      sourceIssueId: secretIssue!.id,
      derivedFromExecutionWorkspaceId: null,
      metadata: null,
    }).returning();

    const actor = {
      type: "agent" as const,
      companyId: fixture.companyId,
      agentId: fixture.grantedAgentId,
    };
    const verifiedRun = {
      id: fixture.privateRunId,
      companyId: fixture.companyId,
      scopeKind: "issue" as const,
      issueId: fixture.issueId,
    };

    const allRunOps = await db.select().from(workspaceOperations)
      .where(eq(workspaceOperations.heartbeatRunId, fixture.privateRunId));
    expect(allRunOps).toHaveLength(25);

    const queries: string[] = [];
    const observedDb = drizzle(db.$client, { schema, logger: { logQuery(query) { queries.push(query); } } }) as typeof db;
    const batchedReadable = await filterReadableWorkspaceOperations(
      observedDb,
      authorizationService(observedDb),
      actor,
      allRunOps,
      { verifiedRun },
    );
    expect(batchedReadable).toHaveLength(25);
    expect(queries.filter((q) => q.includes('from "heartbeat_runs"'))).toHaveLength(0);
    expect(queries.filter((q) => q.startsWith('select "id" from "issues"'))).toHaveLength(0);
    expect(queries.filter((q) => q.startsWith('select "id" from "execution_workspaces"'))).toHaveLength(1);
    expect(queries.length).toBeLessThanOrEqual(3);

    const baseOp = allRunOps.find((op) => op.id === fixture.operationId) ?? allRunOps[0]!;
    const deletedRunId = randomUUID();
    const otherCompanyId = randomUUID();
    const allowedSecondaryOp = {
      ...baseOp,
      id: randomUUID(),
      executionWorkspaceId: secondWorkspace!.id,
      metadata: { _runPrivacySources: { [allowedCompanyRun!.id]: true } },
    };
    const sameCompanyBatch = [
      baseOp,
      allowedSecondaryOp,
      {
        ...baseOp,
        id: randomUUID(),
        metadata: { _runPrivacySources: { [secretRun!.id]: true } },
      },
      {
        ...baseOp,
        id: randomUUID(),
        metadata: { _issuePrivacySources: { [secretIssue!.id]: true } },
      },
      {
        ...baseOp,
        id: randomUUID(),
        metadata: { _runPrivacySources: { [deletedRunId]: true } },
      },
      {
        ...baseOp,
        id: randomUUID(),
        metadata: { _issuePrivacySources: { "not-a-uuid": true } },
      },
      {
        ...baseOp,
        id: randomUUID(),
        executionWorkspaceId: secretWorkspace!.id,
      },
      {
        ...baseOp,
        id: randomUUID(),
        issueId: null,
        heartbeatRunId: null,
        executionWorkspaceId: null,
        metadata: null,
      },
    ];
    const mixedBatch = [
      ...sameCompanyBatch,
      {
        ...baseOp,
        id: randomUUID(),
        companyId: otherCompanyId,
      },
    ];

    const access = authorizationService(db);
    const expectedIds: string[] = [];
    for (const op of mixedBatch) {
      if (await canActorReadWorkspaceOperation(db, access, actor, op)) {
        expectedIds.push(op.id);
      }
    }
    queries.length = 0;
    const actualIds = (await filterReadableWorkspaceOperations(
      observedDb,
      authorizationService(observedDb),
      actor,
      mixedBatch,
      { verifiedRun },
    )).map((op) => op.id);
    expect(expectedIds).toEqual([baseOp.id, allowedSecondaryOp.id]);
    expect(actualIds).toEqual(expectedIds);
    expect(queries.filter((q) => q.startsWith('select "id" from "execution_workspaces"'))).toHaveLength(1);

    const boardActor = {
      type: "board" as const,
      userId: "board-member-1",
      source: "session" as const,
      companyIds: [fixture.companyId],
      isInstanceAdmin: false,
    };
    const [publicIssue] = await db.insert(issues).values({
      companyId: fixture.companyId,
      title: "Board Readable Issue",
      assigneeAgentId: fixture.ownerAgentId,
    }).returning();
    const boardPublicOp = {
      ...baseOp,
      id: randomUUID(),
      issueId: publicIssue!.id,
      heartbeatRunId: allowedCompanyRun!.id,
      executionWorkspaceId: null,
      metadata: null,
    };
    const boardSecretOp = {
      ...baseOp,
      id: randomUUID(),
      issueId: secretIssue!.id,
      heartbeatRunId: allowedCompanyRun!.id,
      executionWorkspaceId: null,
      metadata: null,
    };
    queries.length = 0;
    const boardActual = (await filterReadableWorkspaceOperations(
      observedDb,
      authorizationService(observedDb),
      boardActor,
      [boardPublicOp, boardSecretOp],
      { verifiedCompanyScopeReadId: fixture.companyId },
    )).map((op) => op.id);
    expect(boardActual).toEqual([boardPublicOp.id]);
    expect(queries.some((q) => q.startsWith('select "id" from "issues" where') && q.includes("= ANY("))).toBe(true);

    queries.length = 0;
    const app = createApp(fixture.companyId, fixture.grantedAgentId, observedDb);
    const response = await request(app).get(`/api/heartbeat-runs/${fixture.privateRunId}/workspace-operations`).expect(200);
    expect(response.body).toHaveLength(25);
    expect(queries.filter((q) => q.includes('from "heartbeat_runs"'))).toHaveLength(1);
    expect(queries.filter((q) => q.startsWith('select "id" from "execution_workspaces"'))).toHaveLength(1);
  });

  it("preserves sub-millisecond PostgreSQL timestamp order across UNION ALL branches in listForRun", async () => {
    const fixture = await seedFixture();
    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId: fixture.companyId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Microsecond Order Workspace",
      status: "active",
      sourceIssueId: fixture.issueId,
      derivedFromExecutionWorkspaceId: null,
      metadata: null,
    }).returning();
    await db.delete(workspaceOperations).where(eq(workspaceOperations.companyId, fixture.companyId));

    const firstId = "ffffffff-0000-4000-8000-000000000001";
    const secondId = "aaaaaaaa-0000-4000-8000-000000000002";
    const thirdId = "11111111-0000-4000-8000-000000000003";
    await db.$client`
      insert into workspace_operations (id, company_id, execution_workspace_id, heartbeat_run_id, phase, status, started_at, created_at, updated_at)
      values
        (${firstId}::uuid, ${fixture.companyId}::uuid, ${workspace!.id}::uuid, ${fixture.privateRunId}::uuid, 'prepare', 'succeeded', '2026-01-01T00:00:00.123100Z'::timestamptz, '2026-01-01T00:00:00.123100Z'::timestamptz, '2026-01-01T00:00:00.123100Z'::timestamptz),
        (${secondId}::uuid, ${fixture.companyId}::uuid, ${workspace!.id}::uuid, null, 'cleanup', 'succeeded', '2026-01-01T00:00:00.123456Z'::timestamptz, '2026-01-01T00:00:00.123456Z'::timestamptz, '2026-01-01T00:00:00.123456Z'::timestamptz),
        (${thirdId}::uuid, ${fixture.companyId}::uuid, ${workspace!.id}::uuid, ${fixture.privateRunId}::uuid, 'teardown', 'succeeded', '2026-01-01T00:00:00.123900Z'::timestamptz, '2026-01-01T00:00:00.123900Z'::timestamptz, '2026-01-01T00:00:00.123900Z'::timestamptz)
    `;

    const ordered = await workspaceOperationService(db).listForRun(fixture.privateRunId, workspace!.id, fixture.companyId);
    expect(ordered.map((op) => op.id)).toEqual([firstId, secondId, thirdId]);
  });

});
