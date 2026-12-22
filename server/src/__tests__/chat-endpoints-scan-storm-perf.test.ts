import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  chatExternalPrincipals,
  chatMessageLinks,
  chatPublications,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  toolApplications,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { enqueueChatRunLifecycleMilestones } from "../services/chat-run-publications.js";
import { chatRunMilestoneWork } from "../services/chat-run-milestone-work.js";
import { nativeChatProgressWork } from "../services/chat-native-progress-work.js";
import { nextChatActionAt } from "../services/chat-action-work.js";
import { createInboundWakeNotices } from "../services/chat-channels/inbound/wakeup-notices.js";
import { inboundWakePublicationKey } from "../services/chat-inbound-wakeup-publications.js";
import { chatChannelService } from "../services/chat-channels.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

type TableScanDelta = {
  seqScan: number;
  idxScan: number;
  totalScan: number;
  idxTupFetch: number;
};

async function measureTableScans(
  db: Db,
  tables: readonly string[],
  fn: () => Promise<void>,
): Promise<Record<string, TableScanDelta>> {
  const readStats = async () => {
    await db.execute(sql`select pg_stat_force_next_flush()`);
    await db.execute(sql`select pg_stat_clear_snapshot()`);
    const rows = await db.execute<{
      relname: string;
      seq_scan: string;
      idx_scan: string;
      idx_tup_fetch: string;
    }>(sql`
      select
        c.relname,
        coalesce(pg_stat_get_numscans(c.oid), 0)::text as seq_scan,
        coalesce((select sum(pg_stat_get_numscans(i.indexrelid)) from pg_index i where i.indrelid = c.oid), 0)::text as idx_scan,
        coalesce((select sum(pg_stat_get_tuples_fetched(i.indexrelid)) from pg_index i where i.indrelid = c.oid), 0)::text as idx_tup_fetch
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname = any(${sql.param([...tables])}::text[])
    `);
    const map: Record<string, { seqScan: number; idxScan: number; idxTupFetch: number }> = {};
    for (const row of rows) {
      map[row.relname] = {
        seqScan: Number(row.seq_scan ?? 0),
        idxScan: Number(row.idx_scan ?? 0),
        idxTupFetch: Number(row.idx_tup_fetch ?? 0),
      };
    }
    return map;
  };
  const before = await readStats();
  await fn();
  const after = await readStats();
  const delta: Record<string, TableScanDelta> = {};
  for (const table of tables) {
    const b = before[table] ?? { seqScan: 0, idxScan: 0, idxTupFetch: 0 };
    const a = after[table] ?? { seqScan: 0, idxScan: 0, idxTupFetch: 0 };
    const seqScan = a.seqScan - b.seqScan;
    const idxScan = a.idxScan - b.idxScan;
    delta[table] = {
      seqScan,
      idxScan,
      totalScan: seqScan + idxScan,
      idxTupFetch: a.idxTupFetch - b.idxTupFetch,
    };
  }
  return delta;
}

describeEmbeddedPostgres("chat_endpoints / chat_conversations / chat_message_links scan storm optimizations", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("chat-endpoints-scan-storm-");
    db = createDb(database.connectionString);
  }, 90_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
  });

  async function seedBase() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const appId = randomUUID();
    const connId = randomUUID();
    const explicitConnId = randomUUID();
    const endpointId = randomUUID();
    const explicitEndpointId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Storm ${companyId.slice(0, 8)}`,
      issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
    });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Primary Agent" },
      { id: otherAgentId, companyId, name: "Other Agent" },
    ]);
    await db.insert(toolApplications).values({ id: appId, companyId, name: "Slack", type: "chat" });
    await db.insert(toolConnections).values([
      {
        id: connId,
        companyId,
        applicationId: appId,
        name: "Slack Auto",
        uid: connId,
        transport: "chat_sdk",
        connectionPurpose: "channel",
      },
      {
        id: explicitConnId,
        companyId,
        applicationId: appId,
        name: "Email Explicit",
        uid: explicitConnId,
        transport: "chat_sdk",
        connectionPurpose: "channel",
      },
    ]);
    await db.insert(chatEndpoints).values([
      {
        id: endpointId,
        companyId,
        connectionId: connId,
        provider: "slack",
        publicId: endpointId,
        publicationMode: "automatic",
        assignedAgentId: agentId,
        status: "active",
      },
      {
        id: explicitEndpointId,
        companyId,
        connectionId: explicitConnId,
        provider: "agentmail",
        publicId: explicitEndpointId,
        publicationMode: "explicit",
        externalExecutionPolicy: "agent",
        assignedAgentId: agentId,
        status: "active",
      },
    ]);
    return {
      companyId,
      agentId,
      otherAgentId,
      endpointId,
      explicitEndpointId,
    };
  }

  it("bounds chat_endpoints, chat_conversations, and chat_message_links scans in lifecycleMilestonePages", async () => {
    const { companyId, agentId, otherAgentId, endpointId, explicitEndpointId } = await seedBase();
    const issueId = randomUUID();
    const explicitIssueId = randomUUID();
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Active Slack task", assigneeAgentId: agentId, status: "in_progress" },
      { id: explicitIssueId, companyId, title: "Explicit email task", assigneeAgentId: agentId, status: "in_progress" },
    ]);
    const [conversation] = await db
      .insert(chatConversations)
      .values({
        companyId,
        endpointId,
        issueId,
        externalConversationId: "C-storm",
        externalLabel: "#storm",
        state: "active",
      })
      .returning();
    await db.insert(chatConversations).values({
      companyId,
      endpointId: explicitEndpointId,
      issueId: explicitIssueId,
      externalConversationId: "M-explicit",
      externalLabel: "Inbox",
      state: "active",
    });

    // Seed 80 inbound message links on the active conversation so an unindexed
    // comment_id::text scan would walk every inbound link per run.
    const commentIds = Array.from({ length: 80 }, () => randomUUID());
    await db.insert(issueComments).values(
      commentIds.map((id, idx) => ({
        id,
        companyId,
        issueId,
        body: `Inbound message ${idx}`,
      })),
    );
    await db.insert(chatMessageLinks).values(
      commentIds.map((commentId, idx) => ({
        companyId,
        endpointId,
        conversationId: conversation.id,
        commentId,
        providerMessageId: `ts-${idx}`,
        direction: "inbound",
      })),
    );

    // Seed 30 runs for the automatic conversation (20 already published, 10 unpublished
    // with non-matching commentIds so EXISTS(chat_message_links) must run), plus 15 runs
    // for otherAgentId and 15 runs on the explicit endpoint.
    const now = Date.now();
    const runsToInsert: Array<typeof heartbeatRuns.$inferInsert> = [];
    const pubsToInsert: Array<typeof chatPublications.$inferInsert> = [];
    for (let i = 0; i < 30; i += 1) {
      const runId = randomUUID();
      const published = i < 20;
      runsToInsert.push({
        id: runId,
        companyId,
        agentId,
        status: "succeeded",
        scopeKind: "issue",
        issueId,
        nativeIssueId: issueId,
        contextSnapshot: {
          issueId,
          source: "chat:slack",
          wakeCommentId: published ? commentIds[i] : randomUUID(),
        },
        resultJson: { presentationDecision: { schema: "paperclip.run_presentation_decision.v1" } },
        updatedAt: new Date(now - i * 1000),
      });
      if (published) {
        pubsToInsert.push({
          companyId,
          endpointId,
          conversationId: conversation.id,
          issueId,
          idempotencyKey: `run:${runId}:completed:${endpointId}`,
          state: "published",
          payload: { text: "Done", progressState: "completed" },
        });
      }
    }
    for (let i = 0; i < 15; i += 1) {
      runsToInsert.push({
        id: randomUUID(),
        companyId,
        agentId: otherAgentId,
        status: "succeeded",
        scopeKind: "issue",
        issueId,
        nativeIssueId: issueId,
        contextSnapshot: { issueId, source: "chat:slack", wakeCommentId: randomUUID() },
        resultJson: { presentationDecision: {} },
        updatedAt: new Date(now - i * 1000),
      });
      runsToInsert.push({
        id: randomUUID(),
        companyId,
        agentId,
        status: "succeeded",
        scopeKind: "issue",
        issueId: explicitIssueId,
        nativeIssueId: explicitIssueId,
        contextSnapshot: { issueId: explicitIssueId, source: "chat:agentmail", wakeCommentId: randomUUID() },
        resultJson: { presentationDecision: {} },
        updatedAt: new Date(now - i * 1000),
      });
    }
    await db.insert(heartbeatRuns).values(runsToInsert);
    await db.insert(chatPublications).values(pubsToInsert);
    await db.$client.unsafe("VACUUM ANALYZE");

    const scans = await measureTableScans(
      db,
      ["chat_endpoints", "chat_conversations", "chat_message_links"],
      async () => {
        const inserted = await enqueueChatRunLifecycleMilestones(db, {
          scope: { companyId },
        });
        expect(inserted).toBe(0);
      },
    );

    // Before optimization: chat_endpoints is scanned once per (run, conversation) (~45+ times),
    // chat_conversations is scanned twice + per run (~47+ times), and chat_message_links
    // fetches 80 rows per unpublished run (800+ tuples).
    // After optimization: active automatic conversations are joined ONCE in the CTE so
    // chat_endpoints and chat_conversations stay O(conversations) (constant vs 60 runs),
    // and chat_message_links seeks directly by comment_id UUID (0 fetched tuples for misses).
    expect(scans.chat_endpoints.totalScan).toBeLessThanOrEqual(6);
    expect(scans.chat_conversations.totalScan).toBeLessThanOrEqual(6);
    expect(scans.chat_message_links.idxTupFetch).toBeLessThanOrEqual(10);
  });

  it("short-circuits issue-scoped load() in chatRunMilestoneWork and nativeChatProgressWork without querying DB twice", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    let selectCalls = 0;
    const countingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          selectCalls += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const milestoneWorker = chatRunMilestoneWork(countingDb);
    const milestoneEntries = await milestoneWorker.load({ companyId, issueId });
    expect(milestoneEntries).toEqual([
      { companyId, issueId, id: `${companyId}:${issueId}`, dueAt: 0 },
    ]);

    const progressWorker = nativeChatProgressWork(countingDb);
    const progressEntries = await progressWorker.load({ companyId, issueId });
    expect(progressEntries).toEqual([
      { companyId, issueId, id: `${companyId}:${issueId}`, dueAt: 0 },
    ]);

    expect(selectCalls).toBe(0);
  });

  it("skips chat_endpoints join in nextChatActionAt for action kinds that do not reference chat_endpoints", async () => {
    const { companyId, endpointId } = await seedBase();
    await db.insert(chatActions).values([
      {
        companyId,
        endpointId,
        kind: "receipt_reaction",
        providerActionId: `rr-${randomUUID()}`,
        status: "received",
        payload: {},
      },
      {
        companyId,
        endpointId,
        kind: "provider_effect",
        providerActionId: `pe-${randomUUID()}`,
        status: "received",
        payload: {},
      },
    ]);
    await db.$client.unsafe("VACUUM ANALYZE");

    const scans = await measureTableScans(db, ["chat_endpoints"], async () => {
      expect(await nextChatActionAt(db, "receipt_reaction")).toBe(0);
      expect(await nextChatActionAt(db, "provider_effect")).toBe(0);
      expect(await nextChatActionAt(db, "failed_run_retry")).toBeNull();
      expect(await nextChatActionAt(db, "github_webhook_ingress")).toBeNull();
      expect(await nextChatActionAt(db, "slack_session_stop")).toBeNull();
    });

    expect(scans.chat_endpoints.totalScan).toBe(0);
  });

  it("evaluates hasVisibleQueue (chat_message_links) once instead of 3 times in noticeCandidateQuery", async () => {
    const { companyId, agentId, endpointId } = await seedBase();
    const issueId = randomUUID();
    const commentId = randomUUID();
    const deliveryId = randomUUID();
    const principalId = randomUUID();
    const wakeId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Wake notice task",
      assigneeAgentId: agentId,
      status: "in_progress",
    });
    const [conversation] = await db
      .insert(chatConversations)
      .values({
        companyId,
        endpointId,
        issueId,
        externalConversationId: "C-wake",
        externalLabel: "#wake",
        state: "active",
        sessionGeneration: 1,
      })
      .returning();
    await db.insert(chatExternalPrincipals).values({
      id: principalId,
      companyId,
      provider: "slack",
      providerAccountId: "T1",
      externalId: "U1",
    });
    await db.insert(chatDeliveries).values({
      id: deliveryId,
      companyId,
      endpointId,
      conversationId: conversation.id,
      principalId,
      providerEventId: `ev-${deliveryId}`,
      deduplicationKey: `dedupe-${deliveryId}`,
      eventKind: "message",
      normalizedEvent: {},
      state: "processed",
    });
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      body: "queued msg",
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "on_demand",
      status: "deferred_issue_execution",
      payload: { issueId, commentId },
    });
    await db.insert(chatActions).values({
      id: wakeId,
      companyId,
      endpointId,
      deliveryId,
      conversationId: conversation.id,
      principalId,
      kind: "inbound_wakeup",
      providerActionId: `wake-${wakeId}`,
      status: "processed",
      payload: {
        version: "1",
        issueId,
        agentId,
        commentId,
        sessionGeneration: "1",
      },
    });
    const [pub] = await db
      .insert(chatPublications)
      .values({
        companyId,
        endpointId,
        conversationId: conversation.id,
        issueId,
        commentId,
        idempotencyKey: inboundWakePublicationKey(wakeId, "queued", endpointId, conversation.id),
        providerMessageId: "M-queued",
        state: "published",
        payload: { text: "Queued" },
      })
      .returning();
    await db.insert(chatMessageLinks).values({
      companyId,
      endpointId,
      conversationId: conversation.id,
      publicationId: pub.id,
      providerMessageId: "M-queued",
      direction: "outbound",
    });

    let capturedQuery: { sql: string; params: unknown[] } | null = null;
    const captureDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: unknown[]) => {
            const builder = (target.select as unknown as (...a: unknown[]) => Record<string, unknown>)(...args);
            let isOuterActionQuery = false;
            const wrap = (obj: Record<string, unknown>): unknown =>
              new Proxy(obj, {
                get(t, p, r) {
                  if (p === "from") {
                    return (...f: unknown[]) => {
                      if (f[0] === chatActions) isOuterActionQuery = true;
                      const res = (t.from as (...a: unknown[]) => Record<string, unknown>)(...f);
                      return wrap(res);
                    };
                  }
                  if (p === "limit" && isOuterActionQuery) {
                    return (...l: unknown[]) => {
                      const finalBuilder = (t.limit as (...a: unknown[]) => { toSQL: () => { sql: string; params: unknown[] } })(...l);
                      capturedQuery = finalBuilder.toSQL();
                      return Promise.resolve([]);
                    };
                  }
                  const val = Reflect.get(t, p, r);
                  if (typeof val === "function") {
                    return (...a: unknown[]) => {
                      const res = val.apply(t, a);
                      return res && typeof res === "object" ? wrap(res as Record<string, unknown>) : res;
                    };
                  }
                  return val;
                },
              });
            return wrap(builder);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const notices = createInboundWakeNotices(captureDb, {
      authorizeInboundWakeup: async () => {
        throw new Error("not called");
      },
      enqueueFailedChatRetryPublications: async () => 0,
      authorizeRetainedChatSourcePublication: async () => false,
      isExternalActionAuthorizationChange: () => false,
      isShuttingDown: () => false,
    });
    await notices.reconcileInboundWakeNotices({ scope: { companyId, issueId } });

    expect(capturedQuery).not.toBeNull();
    const messageLinksJoins = (capturedQuery!.sql.match(/join\s+"?chat_message_links"?/gi) ?? []).length;
    expect(messageLinksJoins).toBe(1);

    // Execute EXPLAIN (ANALYZE, BUFFERS) on the real database to prove
    // PostgreSQL does not pull up the lateral subquery and repeat the
    // chat_message_links scan across outer WHERE predicates.
    const stmt = `notice_plan_${randomUUID().replaceAll("-", "")}`;
    const args = capturedQuery!.params
      .map((p) => (typeof p === "number" || typeof p === "boolean" ? String(p) : `'${String(p).replaceAll("'", "''")}'`))
      .join(", ");
    const planRows = await db.$client.begin(async (tx) => {
      await tx.unsafe(`PREPARE ${stmt} AS ${capturedQuery!.sql}`);
      const plan = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${stmt}(${args})`);
      await tx.unsafe(`DEALLOCATE ${stmt}`);
      return plan;
    });
    const planText = planRows.map((r: Record<string, unknown>) => String(r["QUERY PLAN"])).join("\n");
    const planMessageLinksScans = (planText.match(/on chat_message_links/g) ?? []).length;
    expect(planMessageLinksScans).toBe(1);
  });

  it("probes chat_endpoints once (not 3 times) per publication in publicationEligibility", async () => {
    const { companyId, agentId, endpointId } = await seedBase();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Pub eligibility task",
      assigneeAgentId: agentId,
      status: "in_progress",
    });
    const [conversation] = await db
      .insert(chatConversations)
      .values({
        companyId,
        endpointId,
        issueId,
        externalConversationId: "C-pub",
        externalLabel: "#pub",
        state: "active",
      })
      .returning();
    await db.insert(chatPublications).values({
      companyId,
      endpointId,
      conversationId: conversation.id,
      issueId,
      idempotencyKey: `pub-elig-${randomUUID()}`,
      state: "pending",
      payload: { text: "Hello" },
    });

    const capturedSqls: string[] = [];
    const captureDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: unknown[]) => {
            const builder = (target.select as unknown as (...a: unknown[]) => Record<string, unknown>)(...args);
            let isOuterPublicationQuery = false;
            const wrap = (obj: Record<string, unknown>): unknown =>
              new Proxy(obj, {
                get(t, p, r) {
                  if (p === "from") {
                    return (...f: unknown[]) => {
                      if (f[0] === chatPublications) isOuterPublicationQuery = true;
                      const res = (t.from as (...a: unknown[]) => Record<string, unknown>)(...f);
                      return wrap(res);
                    };
                  }
                  if (p === "where" && isOuterPublicationQuery) {
                    return (...w: unknown[]) => {
                      const next = (t.where as (...a: unknown[]) => { toSQL: () => { sql: string } })(...w);
                      capturedSqls.push(next.toSQL().sql);
                      return Promise.resolve([{ at: null }]);
                    };
                  }
                  const val = Reflect.get(t, p, r);
                  if (typeof val === "function") {
                    return (...a: unknown[]) => {
                      const res = val.apply(t, a);
                      return res && typeof res === "object" ? wrap(res as Record<string, unknown>) : res;
                    };
                  }
                  return val;
                },
              });
            return wrap(builder);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const service = chatChannelService(captureDb, {} as Parameters<typeof chatChannelService>[1]);
    await service.nextPublicationAt();

    const eligibilitySql = capturedSqls.find((s) => s.includes("earlier_chat_publications"));
    expect(eligibilitySql).toBeDefined();
    const endpointSubqueries = (eligibilitySql!.match(/from\s+"?chat_endpoints"?/gi) ?? []).length;
    expect(endpointSubqueries).toBe(1);
  });
});
