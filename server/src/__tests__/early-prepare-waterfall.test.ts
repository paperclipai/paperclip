import { randomUUID } from "node:crypto";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  authUsers,
  chatActions,
  chatEndpoints,
  companies,
  companyMemberships,
  companySkills,
  costEvents,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
  runIdentityContexts,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import { heartbeatService, stopTaskDrain } from "../services/heartbeat.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("early-prepare waterfall and run-identity batching", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const userId = `user-${randomUUID()}`;

  function recordDb() {
    const queries: string[] = [];
    const recorded = drizzle(db.$client, {
      schema: db._.fullSchema,
      logger: { logQuery: (query) => queries.push(query) },
    }) as unknown as typeof db;
    return { queries, recorded };
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("early-prepare-waterfall-");
    db = createDb(tempDb.connectionString, { maxConnections: 6 });
    await db.insert(authUsers).values({
      id: userId,
      name: "Early Prepare Sponsor",
      email: "early-prepare-sponsor@example.test",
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
    await db.delete(chatActions);
    await db.delete(chatEndpoints);
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(issueComments);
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

  async function seedCompanyAndAgent() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Early Prepare Co",
      issuePrefix: `EP${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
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
      name: "Fast Agent",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      },
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true } },
    });
    return { companyId, agentId };
  }

  it("activates once and batches run_identity_contexts reads in initializeRunIdentity across dispatch + multiple messages", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    const runId = randomUUID();
    const comment1Id = randomUUID();
    const comment2Id = randomUUID();

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Multi-message identity task",
      status: "in_progress",
      assigneeAgentId: agentId,
      createdByUserId: userId,
      responsibleUserId: userId,
    });
    await db.insert(issueComments).values([
      { id: comment1Id, companyId, issueId, authorUserId: userId, body: "First message" },
      { id: comment2Id, companyId, issueId, authorUserId: userId, body: "Second message" },
    ]);
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      issueId,
      contextSnapshot: { issueId, wakeReason: "issue_commented" },
    });

    const { queries, recorded } = recordDb();
    const active = await initializeRunIdentity(recorded, {
      companyId,
      runId,
      responsibleUserId: userId,
      issueId,
      messageIds: [comment1Id, comment2Id],
      cause: "issue_commented",
    });

    // Verify exact 3-row lineage chain persisted in order.
    const rows = await db
      .select()
      .from(runIdentityContexts)
      .where(eq(runIdentityContexts.runId, runId))
      .orderBy(asc(runIdentityContexts.revision));
    expect(rows.map((r) => [r.revision, r.correlationId, r.status])).toEqual([
      [1, "dispatch", "accepted"],
      [2, `message:${comment1Id}`, "accepted"],
      [3, `message:${comment2Id}`, "accepted"],
    ]);
    expect(rows[1]!.parentContextId).toBe(rows[0]!.id);
    expect(rows[2]!.parentContextId).toBe(rows[1]!.id);
    expect(active.id).toBe(rows[2]!.id);

    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(updatedRun?.activeIdentityContextId).toBe(rows[2]!.id);
    expect(updatedIssue?.continuationIdentityContextId).toBe(rows[2]!.id);

    // Single activation at end of transaction (down from 3 activations):
    const runUpdates = queries.filter((q) => q.toLowerCase().startsWith('update "heartbeat_runs"'));
    const issueUpdates = queries.filter((q) => q.toLowerCase().startsWith('update "issues"'));
    const identitySelects = queries.filter((q) =>
      q.toLowerCase().includes('from "run_identity_contexts"'),
    );
    expect(runUpdates).toHaveLength(1);
    expect(issueUpdates).toHaveLength(1);
    expect(identitySelects).toHaveLength(1);

    // Idempotent second call returns the active context without inserting new rows.
    const second = await initializeRunIdentity(db, {
      companyId,
      runId,
      responsibleUserId: userId,
      issueId,
      messageIds: [comment1Id, comment2Id],
      cause: "issue_commented",
    });
    expect(second.id).toBe(active.id);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("skips redundant post-checkout issue_context re-read and chat_retry_admission tx on normal runs", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    const runId = randomUUID();

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Auto-checkout early prepare task",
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
      const [checkedOutIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(finishedRun?.status).toBe("succeeded");
      expect(checkedOutIssue?.status).toBe("in_progress");
      expect(checkedOutIssue?.startedAt).not.toBeNull();

      await provider.forceFlush();
      const spans = exporter.getFinishedSpans();
      const attempts = spans.filter((s) => s.name === "task.execution_attempt");
      expect(attempts.length).toBeGreaterThanOrEqual(1);
      const attemptTraceId = attempts[0]!.spanContext().traceId;
      const attemptSpans = spans.filter((s) => s.spanContext().traceId === attemptTraceId);
      const checkoutSpans = attemptSpans.filter((s) => s.name === "heartbeat.prepare.issue_checkout");
      const issueContextSpans = attemptSpans.filter((s) => s.name === "heartbeat.prepare.issue_context");
      // Checkout ran AND the redundant post-checkout issue_context re-read was eliminated.
      expect(checkoutSpans).toHaveLength(1);
      expect(issueContextSpans).toHaveLength(1);

      // chat_retry_admission emitted a fast-path span with ZERO child spans (no tx / no controllerLease.assertOwned).
      const retryAdmissionSpans = attemptSpans.filter(
        (s) => s.name === "heartbeat.prepare.chat_retry_admission",
      );
      expect(retryAdmissionSpans).toHaveLength(1);
      const retryAdmissionChildren = attemptSpans.filter(
        (s) => s.parentSpanContext?.spanId === retryAdmissionSpans[0]!.spanContext().spanId,
      );
      expect(retryAdmissionChildren).toHaveLength(0);
    } finally {
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", previousEndpoint);
      trace.disable();
      context.disable();
      await provider.shutdown();
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("still rejects tampered failed_run_retry chat_actions when chatFailedRunRetry is stripped from contextSnapshot", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    const runId = randomUUID();
    const endpointId = randomUUID();
    const actionId = randomUUID();

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Tampered retry task",
      status: "in_progress",
      assigneeAgentId: agentId,
      createdByUserId: userId,
      responsibleUserId: userId,
    });
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: `slack-test-${applicationId.slice(0, 8)}`,
      name: "Slack Test App",
      type: "chat",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Slack Test Conn",
      uid: `slack-conn-${connectionId.slice(0, 8)}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
    });
    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId,
      publicId: randomUUID(),
      provider: "slack",
      status: "active",
      assignedAgentId: agentId,
    });
    await db.insert(chatActions).values({
      id: actionId,
      companyId,
      endpointId,
      kind: "failed_run_retry",
      providerActionId: `action-${actionId}`,
      status: "pending",
      payload: { issueId },
    });
    await db.insert(agentWakeupRequests).values({
      id: actionId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "system",
      reason: "chat_failed_run_retry",
      status: "queued",
      payload: { issueId },
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      wakeupRequestId: actionId,
      status: "queued",
      invocationSource: "on_demand",
      triggerDetail: "system",
      issueId,
      // Deliberately omit chatFailedRunRetry to simulate stripped/tampered context.
      contextSnapshot: { issueId, wakeReason: "issue_commented" },
    });

    const heartbeat = heartbeatService(db);
    await heartbeat.resumeFreshQueuedRunsAtStartup();
    await heartbeat.drainActiveRunExecutions();

    const [failedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(failedRun?.status).toBe("failed");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});
