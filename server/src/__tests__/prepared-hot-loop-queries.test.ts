import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { and, desc, eq, fillPlaceholders, lte, ne, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  chatActions,
  chatEndpointLeases,
  chatEndpoints,
  createDb,
  heartbeatRuns,
  toolConnections,
} from "@paperclipai/db";
import { nextChatActionAt } from "../services/chat-action-work.js";
import { chatChannelService } from "../services/chat-channels.js";
import { withGitHubPublicationLease } from "../services/chat-github-publication-lease.js";
import { CHAT_ACTION_QUEUES, type ScheduledChatAction } from "../services/chat-work-notifications.js";
import { updateHeartbeatRunOutputProgress } from "../services/heartbeat/run-output.js";
import { columnPlaceholder, preparedStatement } from "../services/prepared-statements.js";
import { withSlackBoardLease } from "../services/slack-board-lease.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedGitHubReviewWait } from "./helpers/github-review-wait.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const supported = (await getEmbeddedPostgresTestSupport()).supported;

const ALL_SCHEDULED_KINDS = Object.keys(CHAT_ACTION_QUEUES) as ScheduledChatAction[];

describe.skipIf(!supported)("prepared hot-loop Drizzle queries", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let companyId: string;
  let agentId: string;
  let endpointId: string;
  let runId: string;
  let conversationId: string;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("prepared-hot-loops-");
    db = createDb(temporary.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    const f = await seedGitHubReviewWait(db);
    companyId = f.companyId;
    agentId = f.agentId;
    endpointId = f.endpointId;
    runId = f.runId;
    conversationId = f.conversationId;
    await db.update(chatEndpoints).set({ status: "active" }).where(eq(chatEndpoints.id, endpointId));
    await db.insert(chatActions).values({
      companyId,
      endpointId,
      conversationId,
      kind: "provider_effect",
      providerActionId: "prepared-pe-1",
      payload: {},
      status: "received",
      result: {},
    });
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  it("executes prepared lease, endpoint, run-output, and action/delivery queries with exact parity", async () => {
    const channelSvc = chatChannelService(db, { heartbeat: {} as never });
    const endpoint = await channelSvc.get(endpointId);
    expect(endpoint.id).toBe(endpointId);

    const listed = await channelSvc.list(companyId);
    expect(listed.map((row) => row.id)).toContain(endpointId);

    const ghLeaseResult = await withGitHubPublicationLease(
      db,
      { companyId, endpointId, repositoryId: "repo-1", number: 42 },
      fetch,
      async () => "gh-ok",
    );
    expect(ghLeaseResult).toBe("gh-ok");

    const slackLeaseResult = await withSlackBoardLease(
      db,
      { companyId, endpointId, actionId: randomUUID() },
      fetch,
      async () => "slack-ok",
    );
    expect(slackLeaseResult).toBe("slack-ok");

    const outputAt = new Date("2026-12-15T12:00:00.000Z");
    const updatedAt = new Date("2026-12-15T12:00:01.000Z");
    const txQueries: Array<{ query: string; params: unknown[]; options?: unknown }> = [];
    await db.transaction(async (tx) => {
      const txClient = (
        tx as unknown as {
          session?: { client?: { unsafe: (q: string, p?: unknown[], o?: unknown) => Promise<unknown> } };
        }
      ).session?.client;
      expect(txClient && typeof txClient.unsafe === "function").toBe(true);
      const origUnsafe = txClient!.unsafe.bind(txClient);
      txClient!.unsafe = (query: string, params?: unknown[], options?: unknown) => {
        txQueries.push({ query, params: params ?? [], options });
        return origUnsafe(query, params, options);
      };
      try {
        await updateHeartbeatRunOutputProgress(tx, {
          runId,
          lastOutputAt: outputAt,
          lastOutputSeq: 17,
          lastOutputStream: "stdout",
          lastOutputBytes: 4096,
          updatedAt,
        });
      } finally {
        txClient!.unsafe = origUnsafe;
      }
    });
    expect(txQueries).toHaveLength(1);
    expect(txQueries[0]!.query).toContain('"last_output_at"');
    expect(txQueries[0]!.options).toBeUndefined();

    const unpreparedDb = createDb(temporary!.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0, prepare: false });
    try {
      const unpreparedAt = new Date("2026-12-15T12:05:00.000Z");
      await unpreparedDb.transaction(async (tx) => {
        await updateHeartbeatRunOutputProgress(tx, {
          runId,
          lastOutputAt: unpreparedAt,
          lastOutputSeq: 21,
          lastOutputStream: "stderr",
          lastOutputBytes: 128,
          updatedAt: unpreparedAt,
        });
      });
      const [unpreparedRun] = await unpreparedDb
        .select({ lastOutputAt: heartbeatRuns.lastOutputAt, lastOutputSeq: heartbeatRuns.lastOutputSeq })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId));
      expect(unpreparedRun).toEqual({ lastOutputAt: unpreparedAt, lastOutputSeq: 21 });
      const [named] = await unpreparedDb.execute<{ count: number }>(sql`select count(*)::int as count from pg_prepared_statements where statement ilike '%last_output_at%'`);
      expect(named!.count).toBe(0);
    } finally {
      await unpreparedDb.$client.end({ timeout: 1 });
    }

    await db.transaction(async (tx) => {
      await updateHeartbeatRunOutputProgress(tx, {
        runId,
        lastOutputAt: outputAt,
        lastOutputSeq: 17,
        lastOutputStream: "stdout",
        lastOutputBytes: 4096,
        updatedAt,
      });
    });

    const [updatedRun] = await db
      .select({
        lastOutputAt: heartbeatRuns.lastOutputAt,
        lastOutputSeq: heartbeatRuns.lastOutputSeq,
        lastOutputStream: heartbeatRuns.lastOutputStream,
        lastOutputBytes: heartbeatRuns.lastOutputBytes,
        updatedAt: heartbeatRuns.updatedAt,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId));
    expect(updatedRun).toEqual({
      lastOutputAt: outputAt,
      lastOutputSeq: 17,
      lastOutputStream: "stdout",
      lastOutputBytes: 4096,
      updatedAt,
    });

    const mockWhere = vi.fn(async () => []);
    const mockSet = vi.fn(() => ({ where: mockWhere }));
    const mockUpdate = vi.fn(() => ({ set: mockSet }));
    await updateHeartbeatRunOutputProgress(
      { update: mockUpdate } as unknown as Parameters<typeof updateHeartbeatRunOutputProgress>[0],
      {
        runId,
        lastOutputAt: outputAt,
        lastOutputSeq: 18,
        lastOutputStream: "stderr",
        lastOutputBytes: 512,
        updatedAt,
      },
    );
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockSet).toHaveBeenCalledWith({
      lastOutputAt: outputAt,
      lastOutputSeq: 18,
      lastOutputStream: "stderr",
      lastOutputBytes: 512,
      updatedAt,
    });
    expect(mockWhere).toHaveBeenCalledTimes(1);

    for (const kind of ALL_SCHEDULED_KINDS) {
      const captured = await captureClientQueries(db, () => nextChatActionAt(db, kind));
      expect(captured.queries).toHaveLength(1);
      if (kind === "provider_effect") expect(captured.result).toBe(0);
      else expect(captured.result).toBeNull();
    }

    const nextInbound = await channelSvc.nextInboundDeliveryAt();
    expect(nextInbound).toBeNull();
  }, 60_000);

  it("cuts Drizzle query-building CPU vs uncached query builders", async () => {
    const iterations = 1000;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 15_000);
    const token = randomUUID();

    const leasePrepared = preparedStatement((client) =>
      client
        .insert(chatEndpointLeases)
        .values({
          companyId: sql.placeholder("companyId"),
          endpointId: sql.placeholder("endpointId"),
          leaseKey: sql.placeholder("leaseKey"),
          token: sql.placeholder("token"),
          expiresAt: sql`${columnPlaceholder("expiresAt", chatEndpointLeases.expiresAt)}`,
        })
        .onConflictDoNothing()
        .returning({ id: chatEndpointLeases.id })
        .prepare("bench_lease_insert"),
    );

    const endpointPrepared = preparedStatement((client) =>
      client
        .select({
          endpoint: chatEndpoints,
          assignedAgentName: agents.name,
          connectionName: toolConnections.name,
          connectionHealthStatus: toolConnections.healthStatus,
          applicationId: toolConnections.applicationId,
          credentialSecretRefs: toolConnections.credentialSecretRefs,
        })
        .from(chatEndpoints)
        .innerJoin(agents, and(eq(agents.id, chatEndpoints.assignedAgentId), eq(agents.companyId, chatEndpoints.companyId)))
        .innerJoin(toolConnections, and(eq(toolConnections.id, chatEndpoints.connectionId), eq(toolConnections.companyId, chatEndpoints.companyId)))
        .where(eq(chatEndpoints.id, sql.placeholder("endpointId")))
        .prepare("bench_endpoint_record"),
    );

    const listPrepared = preparedStatement((client) =>
      client
        .select({
          endpoint: chatEndpoints,
          assignedAgentName: agents.name,
          connectionName: toolConnections.name,
          applicationId: toolConnections.applicationId,
          credentialSecretRefs: toolConnections.credentialSecretRefs,
        })
        .from(chatEndpoints)
        .innerJoin(agents, and(eq(agents.id, chatEndpoints.assignedAgentId), eq(agents.companyId, chatEndpoints.companyId)))
        .innerJoin(toolConnections, and(eq(toolConnections.id, chatEndpoints.connectionId), eq(toolConnections.companyId, chatEndpoints.companyId)))
        .where(and(eq(chatEndpoints.companyId, sql.placeholder("companyId")), ne(chatEndpoints.status, "archived")))
        .orderBy(desc(chatEndpoints.updatedAt))
        .prepare("bench_endpoint_list"),
    );

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      db.insert(chatEndpointLeases)
        .values({ companyId, endpointId, leaseKey: "k", token, expiresAt })
        .onConflictDoNothing()
        .returning({ id: chatEndpointLeases.id })
        .toSQL();
      db.select({
        endpoint: chatEndpoints,
        assignedAgentName: agents.name,
        connectionName: toolConnections.name,
        connectionHealthStatus: toolConnections.healthStatus,
        applicationId: toolConnections.applicationId,
        credentialSecretRefs: toolConnections.credentialSecretRefs,
      })
        .from(chatEndpoints)
        .innerJoin(agents, and(eq(agents.id, chatEndpoints.assignedAgentId), eq(agents.companyId, chatEndpoints.companyId)))
        .innerJoin(toolConnections, and(eq(toolConnections.id, chatEndpoints.connectionId), eq(toolConnections.companyId, chatEndpoints.companyId)))
        .where(eq(chatEndpoints.id, endpointId))
        .toSQL();
      db.update(heartbeatRuns)
        .set({ lastOutputAt: now, lastOutputSeq: i, lastOutputStream: "stdout", lastOutputBytes: 1024, updatedAt: now })
        .where(eq(heartbeatRuns.id, runId))
        .toSQL();
    }
    const beforeMs = performance.now() - t0;

    const leaseStmt = leasePrepared(db) as unknown as { query: { params: unknown[] } };
    const endpointStmt = endpointPrepared(db) as unknown as { query: { params: unknown[] } };
    listPrepared(db);

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) {
      fillPlaceholders(leaseStmt.query.params, { companyId, endpointId, leaseKey: "k", token, expiresAt });
      fillPlaceholders(endpointStmt.query.params, { endpointId });
      [now.toISOString(), i, "stdout", 1024, now.toISOString(), runId];
    }
    const afterMs = performance.now() - t1;

    expect(afterMs).toBeLessThan(beforeMs);
    console.log(
      `[prepared-hot-loop-bench] ${iterations}x(lease+endpoint+runOutput): before=${beforeMs.toFixed(2)}ms after=${afterMs.toFixed(2)}ms speedup=${(beforeMs / Math.max(afterMs, 0.01)).toFixed(1)}x`,
    );
  });
});
