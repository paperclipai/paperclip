import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatEndpoints,
  chatMessageLinks,
  chatExternalPrincipals,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueComments,
  issues,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { preparedRunInteractionDeliveryDenied } from "../services/agent-interaction-delivery.js";
import { readChatControlRecoveryStop } from "../services/chat-control-recovery-stop.js";
import { createInboundWakeAuthority } from "../services/chat-channels/inbound/wakeup-authorization.js";
import {
  runtimeCallbackConnectionStatement,
  runtimeCallbackEndpointLockStatements,
} from "../services/chat-channels.js";
import { credentialFingerprint } from "../services/chat-channels/credential-fingerprint.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const support = await getEmbeddedPostgresTestSupport();

function countSqlToQuery(client: object) {
  const dialect = (client as { dialect: { sqlToQuery: (...args: unknown[]) => unknown } }).dialect;
  return vi.spyOn(dialect, "sqlToQuery");
}

async function getTransactionDialect(db: ReturnType<typeof createDb>): Promise<object> {
  let txDialect: object | undefined;
  await db.transaction(async (tx) => {
    txDialect = (tx as unknown as { dialect: object }).dialect;
  });
  return txDialect!;
}

describe.skipIf(!support.supported)("Loop 4 hot Drizzle prepared statements", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let unpreparedDb: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("loop4-hot-prep-");
    db = createDb(database.connectionString, { maxConnections: 2, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    unpreparedDb = createDb(database.connectionString, {
      maxConnections: 2,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
      prepare: false,
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await unpreparedDb?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  it("assignmentDenial skips unused issues creator probe when reason !== issue_created and reuses prepared AST", async () => {
    const [company] = await db.insert(companies).values({
      name: "AssignPrep",
      issuePrefix: `AP${randomUUID().slice(0, 4)}`,
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company!.id,
      name: "Target",
      adapterType: "process",
    }).returning();
    const [issue] = await db.insert(issues).values({
      companyId: company!.id,
      title: "Work",
      status: "todo",
      assigneeAgentId: agent!.id,
      createdByUserId: "human-1",
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company!.id,
      agentId: agent!.id,
      status: "queued",
      invocationSource: "assignment",
      contextSnapshot: { issueId: issue!.id, wakeReason: "issue_assigned" },
      nativeIssueId: issue!.id,
    }).returning();
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId: company!.id,
      agentId: agent!.id,
      source: "assignment",
      reason: "issue_assigned",
      runId: run!.id,
      requestedByActorType: "system",
      requestedByActorId: null,
      payload: { issueId: issue!.id },
    }).returning();
    await db.update(heartbeatRuns).set({ wakeupRequestId: wake!.id }).where(eq(heartbeatRuns.id, run!.id));
    await db.insert(activityLog).values({
      companyId: company!.id,
      actorType: "system",
      actorId: "system",
      action: "issue.updated",
      entityType: "issue",
      entityId: issue!.id,
      details: { assigneeAgentId: agent!.id },
    });
    const [loadedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));

    // Warmup call + verify redundant `issues` creator lookup is skipped for reason=issue_assigned
    const captured = await captureClientQueries(db, () =>
      preparedRunInteractionDeliveryDenied(db, loadedRun!),
    );
    expect(captured.result).toBe(false);
    expect(captured.queries.some((q) => q.query.includes('from "issues"'))).toBe(false);

    // Repeat call: assignmentDenial queries must build 0 Drizzle ASTs
    const spy = countSqlToQuery(db);
    try {
      const second = await preparedRunInteractionDeliveryDenied(db, loadedRun!);
      expect(second).toBe(false);
      // Note: preparedRunInteractionDeliveryDenied itself fetches wakeupRequests via an outer select;
      // verify none of the assignmentDenial queries (activity_log / agents / issues / status_decisions) rebuilt AST.
      const builtSql = spy.mock.results.map((r) => String((r.value as { sql?: string } | undefined)?.sql ?? ""));
      expect(builtSql.some((s) => s.includes('"activity_log"'))).toBe(false);
      expect(builtSql.some((s) => s.includes('"agents"'))).toBe(false);
      expect(builtSql.some((s) => s.includes('"issues"'))).toBe(false);
    } finally {
      spy.mockRestore();
    }

    // Parity with prepare: false
    expect(await preparedRunInteractionDeliveryDenied(unpreparedDb, loadedRun!)).toBe(false);
  });

  it("readChatControlRecoveryStop builds 0 repeat Drizzle ASTs after warmup on both db and transactions", async () => {
    const [company] = await db.insert(companies).values({
      name: "RecoveryPrep",
      issuePrefix: `RP${randomUUID().slice(0, 4)}`,
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company!.id,
      name: "ChatAgent",
      adapterType: "process",
    }).returning();
    const [issue] = await db.insert(issues).values({
      companyId: company!.id,
      title: "Chat task",
      status: "todo",
      assigneeAgentId: agent!.id,
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company!.id,
      agentId: agent!.id,
      status: "succeeded",
      invocationSource: "assignment",
      contextSnapshot: { issueId: issue!.id },
      nativeIssueId: issue!.id,
    }).returning();
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId: company!.id,
      agentId: agent!.id,
      source: "on_demand",
      reason: "issue_commented",
      runId: run!.id,
      requestedByActorType: "user",
      requestedByActorId: "user-1",
      payload: { issueId: issue!.id },
    }).returning();
    await db.update(heartbeatRuns).set({ wakeupRequestId: wake!.id }).where(eq(heartbeatRuns.id, run!.id));

    const scope = { companyId: company!.id, issueId: issue!.id, agentId: agent!.id, sourceRunId: run!.id };

    // Warmup on both root db and a real transaction (tx uses its own dialect in createDb)
    expect(await readChatControlRecoveryStop(db, scope, false)).toEqual({ kind: "clear" });
    const txDialect = await getTransactionDialect(db);
    await db.transaction(async (tx) => {
      expect(await readChatControlRecoveryStop(tx as unknown as typeof db, scope, false)).toEqual({ kind: "clear" });
    });

    // Subsequent calls on root db and fresh transactions must build 0 Drizzle ASTs on either dialect
    const rootSpy = countSqlToQuery(db);
    const txSpy = countSqlToQuery({ dialect: txDialect });
    try {
      expect(await readChatControlRecoveryStop(db, scope, false)).toEqual({ kind: "clear" });
      await db.transaction(async (tx) => {
        expect(await readChatControlRecoveryStop(tx as unknown as typeof db, scope, false)).toEqual({ kind: "clear" });
      });
      await db.transaction(async (tx) => {
        expect(await readChatControlRecoveryStop(tx as unknown as typeof db, scope, false)).toEqual({ kind: "clear" });
      });
      expect(rootSpy).toHaveBeenCalledTimes(0);
      expect(txSpy).toHaveBeenCalledTimes(0);
    } finally {
      rootSpy.mockRestore();
      txSpy.mockRestore();
    }

    // Parity with prepare: false
    expect(await readChatControlRecoveryStop(unpreparedDb, scope, false)).toEqual({ kind: "clear" });
  });

  it("authorizeInboundWakeup and runtimeCallbackEndpoint build 0 repeat Drizzle ASTs across transactions", async () => {
    const [company] = await db.insert(companies).values({
      name: "InboundPrep",
      issuePrefix: `IP${randomUUID().slice(0, 4)}`,
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company!.id,
      name: "InboundAgent",
      adapterType: "process",
    }).returning();
    const [issue] = await db.insert(issues).values({
      companyId: company!.id,
      title: "Inbound task",
      status: "todo",
      assigneeAgentId: agent!.id,
    }).returning();
    const [app] = await db.insert(toolApplications).values({
      companyId: company!.id,
      name: `Slack ${randomUUID().slice(0, 5)}`,
      type: "chat",
    }).returning();
    const [conn] = await db.insert(toolConnections).values({
      companyId: company!.id,
      applicationId: app!.id,
      name: "Slack",
      uid: randomUUID(),
      transport: "chat_sdk",
      connectionPurpose: "channel",
      enabled: true,
      status: "active",
      credentialSecretRefs: [],
    }).returning();
    const [endpoint] = await db.insert(chatEndpoints).values({
      companyId: company!.id,
      connectionId: conn!.id,
      provider: "slack",
      publicId: randomUUID(),
      assignedAgentId: agent!.id,
      status: "active",
      allowDirectMessages: true,
    }).returning();
    const [resource] = await db.insert(chatEndpointResources).values({
      companyId: company!.id,
      endpointId: endpoint!.id,
      type: "channel",
      providerResourceId: "C123",
      label: "#general",
      metadata: {},
    }).returning();
    const [principal] = await db.insert(chatExternalPrincipals).values({
      companyId: company!.id,
      provider: "slack",
      providerAccountId: "T123",
      externalId: "U123",
      displayName: "Alice",
    }).returning();
    const [conversation] = await db.insert(chatConversations).values({
      companyId: company!.id,
      endpointId: endpoint!.id,
      resourceId: resource!.id,
      issueId: issue!.id,
      externalConversationId: "D123",
      externalThreadId: "D123:1",
      externalLabel: "DM",
      isDirectMessage: true,
      state: "active",
      sessionGeneration: 1,
    }).returning();
    const [comment] = await db.insert(issueComments).values({
      companyId: company!.id,
      issueId: issue!.id,
      authorUserId: "user-1",
      body: "hello",
    }).returning();
    const fp = credentialFingerprint([]);
    const providerEventId = `ev-${randomUUID()}`;
    const [delivery] = await db.insert(chatDeliveries).values({
      companyId: company!.id,
      endpointId: endpoint!.id,
      conversationId: conversation!.id,
      principalId: principal!.id,
      providerEventId,
      deduplicationKey: `dedup:${providerEventId}`,
      eventKind: "direct_message",
      state: "processed",
      normalizedEvent: {
        runtimeContext: { generation: 0, credentialFingerprint: fp },
        message: { providerMessageId: "m-1", text: "hello" },
      },
    }).returning();
    await db.insert(chatMessageLinks).values({
      companyId: company!.id,
      endpointId: endpoint!.id,
      conversationId: conversation!.id,
      deliveryId: delivery!.id,
      commentId: comment!.id,
      providerMessageId: "m-1",
      direction: "inbound",
    });
    const [action] = await db.insert(chatActions).values({
      companyId: company!.id,
      endpointId: endpoint!.id,
      conversationId: conversation!.id,
      deliveryId: delivery!.id,
      principalId: principal!.id,
      kind: "inbound_wakeup",
      providerActionId: `inbound_wakeup:${delivery!.id}`,
      status: "issued",
      payload: {
        version: 1,
        issueId: issue!.id,
        agentId: agent!.id,
        commentId: comment!.id,
        sessionGeneration: 1,
        requestedByActorType: "user",
        requestedByActorId: "user-1",
      },
    }).returning();

    const authority = createInboundWakeAuthority(db, {
      runtimeCallbackEndpoint: async (tx, endpointId, context, allowedStatuses, lockOptions) => {
        const lockMode = lockOptions?.lockMode ?? "no key update";
        const [locked] = await runtimeCallbackEndpointLockStatements(tx, lockMode).execute({ endpointId });
        if (!locked || !allowedStatuses.includes(locked.status)) return null;
        const [connection] = await runtimeCallbackConnectionStatement(tx).execute({
          companyId: locked.companyId,
          connectionId: locked.connectionId,
        });
        if (!connection || credentialFingerprint(connection.refs ?? []) !== context.credentialFingerprint) return null;
        return locked;
      },
      lockCurrentPrincipalAuthorization: async () => ({ allowed: true, linkedDenied: false, userId: "user-1" }),
    });

    // Warmup in fresh transactions (blocking, nonblocking, and both callback lock modes + connection lookup)
    const txDialect = await getTransactionDialect(db);
    await db.transaction(async (tx) => {
      const res = await authority.authorizeInboundWakeup(tx, action!);
      expect(res.issue.id).toBe(issue!.id);
      expect(res.endpoint.id).toBe(endpoint!.id);
      expect(res.conversation.id).toBe(conversation!.id);
      expect(res.resource?.id).toBe(resource!.id);
    });
    await db.transaction(async (tx) => {
      const res = await authority.authorizeInboundWakeup(tx, action!, { nonblocking: true, terminal: false });
      expect(res.issue.id).toBe(issue!.id);
      const [noKeyRow] = await runtimeCallbackEndpointLockStatements(tx, "no key update").execute({
        endpointId: endpoint!.id,
      });
      expect(noKeyRow?.id).toBe(endpoint!.id);
    });

    // Subsequent fresh transactions must build 0 Drizzle ASTs on the transaction dialect
    const txSpy = countSqlToQuery({ dialect: txDialect });
    try {
      await db.transaction(async (tx) => {
        const res = await authority.authorizeInboundWakeup(tx, action!);
        expect(res.issue.id).toBe(issue!.id);
      });
      await db.transaction(async (tx) => {
        const res = await authority.authorizeInboundWakeup(tx, action!, { nonblocking: true, terminal: false });
        expect(res.issue.id).toBe(issue!.id);
        const [noKeyRow] = await runtimeCallbackEndpointLockStatements(tx, "no key update").execute({
          endpointId: endpoint!.id,
        });
        expect(noKeyRow?.id).toBe(endpoint!.id);
        const [shareRow] = await runtimeCallbackEndpointLockStatements(tx, "share").execute({
          endpointId: endpoint!.id,
        });
        expect(shareRow?.id).toBe(endpoint!.id);
        const [connRow] = await runtimeCallbackConnectionStatement(tx).execute({
          companyId: company!.id,
          connectionId: conn!.id,
        });
        expect(connRow?.refs).toEqual([]);
      });
      const builtSql = txSpy.mock.results.map((r) => String((r.value as { sql?: string } | undefined)?.sql ?? ""));
      expect(builtSql.some((s) => s.includes('"issues"'))).toBe(false);
      expect(builtSql.some((s) => s.includes('"chat_endpoints"'))).toBe(false);
      expect(builtSql.some((s) => s.includes('"tool_connections"'))).toBe(false);
      expect(builtSql.some((s) => s.includes('"chat_deliveries"'))).toBe(false);
      expect(builtSql.some((s) => s.includes('"chat_conversations"'))).toBe(false);
      expect(builtSql.some((s) => s.includes('"chat_endpoint_resources"'))).toBe(false);
      expect(builtSql.some((s) => s.includes('"chat_message_links"'))).toBe(false);
    } finally {
      txSpy.mockRestore();
    }

    // Parity with prepare: false
    const unpreparedAuthority = createInboundWakeAuthority(unpreparedDb, {
      runtimeCallbackEndpoint: async (tx, endpointId, _ctx, _statuses, opts) => {
        const [locked] = await runtimeCallbackEndpointLockStatements(tx, opts?.lockMode ?? "share").execute({ endpointId });
        return locked ?? null;
      },
      lockCurrentPrincipalAuthorization: async () => ({ allowed: true, linkedDenied: false, userId: "user-1" }),
    });
    await unpreparedDb.transaction(async (tx) => {
      const res = await unpreparedAuthority.authorizeInboundWakeup(tx, action!);
      expect(res.issue.id).toBe(issue!.id);
    });
  });

  it("resumeDeferredExecutionReceipts and dispatchNativeStatusWakeBatch build 0 repeat Drizzle ASTs after warmup", async () => {
    const [company] = await db.insert(companies).values({
      name: "QueuePrep",
      issuePrefix: `QP${randomUUID().slice(0, 4)}`,
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company!.id,
      name: "QueueAgent",
      adapterType: "process",
    }).returning();
    const [issue] = await db.insert(issues).values({
      companyId: company!.id,
      title: "Done issue",
      status: "done",
      assigneeAgentId: agent!.id,
    }).returning();

    const deps = createHeartbeatQueueTestDependencies(db);
    const queue = createHeartbeatQueue(db, {
      ...deps,
      resumeExecutionWaitComments: async () => undefined,
    });

    // Warmup unscoped + company-scoped deferred receipts sweep
    await queue.resumeDeferredExecutionReceipts();
    await queue.resumeDeferredExecutionReceipts({ companyId: company!.id });

    // Warmup native status wake dispatch sweep (empty + skipping a done issue)
    await queue.dispatchPendingNativeStatusWakeups({ companyId: company!.id });
    const [intent1] = await db.insert(agentWakeupRequests).values({
      companyId: company!.id,
      agentId: agent!.id,
      source: "automation",
      reason: "issue_status_changed",
      status: "queued",
      requestedByActorType: "system",
      requestedByActorId: "native-status-committer",
      payload: { issueId: issue!.id },
    }).returning();
    const firstDispatch = await queue.dispatchPendingNativeStatusWakeups({
      companyId: company!.id,
      requestId: intent1!.id,
    });
    expect(firstDispatch.recovered).toBe(1);

    // Insert second identical native status wake intent to verify 0 repeat AST builds during actual candidate processing
    const [intent2] = await db.insert(agentWakeupRequests).values({
      companyId: company!.id,
      agentId: agent!.id,
      source: "automation",
      reason: "issue_status_changed",
      status: "queued",
      requestedByActorType: "system",
      requestedByActorId: "native-status-committer",
      payload: { issueId: issue!.id },
    }).returning();

    const spy = countSqlToQuery(db);
    try {
      await queue.resumeDeferredExecutionReceipts();
      await queue.resumeDeferredExecutionReceipts({ companyId: company!.id });
      const secondDispatch = await queue.dispatchPendingNativeStatusWakeups({
        companyId: company!.id,
        requestId: intent2!.id,
      });
      expect(secondDispatch.recovered).toBe(1);

      const builtSql = spy.mock.results.map((r) => String((r.value as { sql?: string } | undefined)?.sql ?? ""));
      expect(builtSql.some((s) => s.includes('"agent_wakeup_requests"'))).toBe(false);
      expect(builtSql.some((s) => s.includes('"issues"'))).toBe(false);
    } finally {
      spy.mockRestore();
    }

    // Verify intent2 was skipped identically
    const [updatedIntent2] = await db
      .select({ status: agentWakeupRequests.status, error: agentWakeupRequests.error })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, intent2!.id));
    expect(updatedIntent2?.status).toBe("skipped");
    expect(updatedIntent2?.error).toContain("already done");

    // Parity with prepare: false
    const unpreparedQueue = createHeartbeatQueue(unpreparedDb, {
      ...createHeartbeatQueueTestDependencies(unpreparedDb),
      resumeExecutionWaitComments: async () => undefined,
    });
    await unpreparedQueue.resumeDeferredExecutionReceipts({ companyId: company!.id });
    const emptyRes = await unpreparedQueue.dispatchPendingNativeStatusWakeups({ companyId: company!.id });
    expect(emptyRes).toEqual({ scanned: 0, dispatched: 0, recovered: 0, deferred: 0 });
  });
});
