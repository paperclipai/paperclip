import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  chatMessageLinks,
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
import { resolveChatOriginPublicationBindings } from "../services/issues.js";

type ExplainNode = Record<string, unknown>;

function collectPlanStats(root: ExplainNode) {
  const scans: string[] = [];
  const walk = (node: ExplainNode) => {
    const nodeType = String(node["Node Type"] ?? "");
    const relation =
      typeof node["Relation Name"] === "string" ? node["Relation Name"] : "";
    const indexName =
      typeof node["Index Name"] === "string" ? node["Index Name"] : "";
    if (relation || indexName) {
      scans.push(
        indexName
          ? `${relation || "*"}:${nodeType}:${indexName}`
          : `${relation}:${nodeType}`,
      );
    }
    for (const child of (node.Plans as ExplainNode[] | undefined) ?? []) {
      walk(child);
    }
  };
  walk(root);
  const sharedHit = Number(root["Shared Hit Blocks"] ?? 0);
  const sharedRead = Number(root["Shared Read Blocks"] ?? 0);
  const execMs = Number(root["Actual Total Time"] ?? 0);
  return { scans, sharedBuffers: sharedHit + sharedRead, execMs };
}

async function explainSql(db: Db, query: string, params: unknown[] = []) {
  const [row] = await db.$client.unsafe(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
    params as never[],
  );
  const plan = (row!["QUERY PLAN"] as Array<{ Plan: ExplainNode }>)[0]!.Plan;
  return collectPlanStats(plan);
}

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres(
  "chat_deliveries scan elimination and origin publication binding prepared queries",
  () => {
    let temporary: Awaited<
      ReturnType<typeof startEmbeddedPostgresTestDatabase>
    > | null = null;
    let db!: Db;

    let companyId!: string;
    let agentId!: string;
    let endpointId!: string;
    let otherEndpointId!: string;
    let issueId!: string;
    let targetConversationId!: string;
    let openDeliveryId!: string;

    beforeAll(async () => {
      temporary = await startEmbeddedPostgresTestDatabase(
        "chat-deliveries-scan-perf-",
      );
      db = createDb(temporary.connectionString);

      companyId = randomUUID();
      agentId = randomUUID();
      const appId = randomUUID();
      const connId = randomUUID();
      const otherConnId = randomUUID();
      endpointId = randomUUID();
      otherEndpointId = randomUUID();
      issueId = randomUUID();

      await db.insert(companies).values({
        id: companyId,
        name: "Deliveries Perf Co",
        issuePrefix: "DLP",
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Deliveries Agent",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, intervalSec: 0 } },
        permissions: {},
      });
      await db.insert(toolApplications).values({
        id: appId,
        companyId,
        name: "Slack",
        type: "chat",
      });
      await db.insert(toolConnections).values([
        {
          id: connId,
          companyId,
          applicationId: appId,
          name: "Slack Active",
          uid: `slack-${endpointId}`,
          transport: "chat_sdk",
          connectionPurpose: "channel",
          enabled: true,
          status: "active",
        },
        {
          id: otherConnId,
          companyId,
          applicationId: appId,
          name: "Slack Paused",
          uid: `slack-${otherEndpointId}`,
          transport: "chat_sdk",
          connectionPurpose: "channel",
          enabled: true,
          status: "active",
        },
      ]);
      await db.insert(chatEndpoints).values([
        {
          id: endpointId,
          companyId,
          connectionId: connId,
          provider: "slack",
          publicId: `pub-${endpointId}`,
          assignedAgentId: agentId,
          status: "active",
          providerAccountId: "TPERF1",
          botExternalId: "BPERF1",
          botUsername: "perfbot1",
          setup: { step: "complete", runtimeGeneration: 1 } as never,
        },
        {
          id: otherEndpointId,
          companyId,
          connectionId: otherConnId,
          provider: "slack",
          publicId: `pub-${otherEndpointId}`,
          assignedAgentId: agentId,
          status: "paused",
          providerAccountId: "TPERF2",
          botExternalId: "BPERF2",
          botUsername: "perfbot2",
          setup: { step: "complete", runtimeGeneration: 1 } as never,
        },
      ]);
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Perf Issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
      });

      const conversationIds: string[] = [];
      for (let i = 0; i < 20; i += 1) {
        const id = randomUUID();
        conversationIds.push(id);
        await db.insert(chatConversations).values({
          id,
          companyId,
          endpointId,
          issueId,
          externalConversationId: `C${i}`,
          externalThreadId: `slack:C${i}:1`,
          externalLabel: `#chan-${i}`,
        });
      }
      targetConversationId = conversationIds[0]!;

      // Seed 2,000 historical processed/filtered deliveries on active endpoint
      // + 1,600 retry deliveries on a paused sibling endpoint
      // + 1 open received delivery on the active endpoint.
      const rows: Array<typeof chatDeliveries.$inferInsert> = [];
      for (let i = 0; i < 2000; i += 1) {
        const convIdx = i % conversationIds.length;
        rows.push({
          companyId,
          endpointId,
          conversationId: conversationIds[convIdx],
          providerEventId: `ev-hist-${i}`,
          deduplicationKey: `dk-hist-${i}`,
          eventKind: "message",
          normalizedEvent: {
            conversation: { externalThreadId: `slack:C${convIdx}:1` },
            message: {
              providerSentAt: "2026-01-01T00:00:00Z",
              providerMessageId: String(i),
            },
          },
          state: i % 5 === 0 ? "filtered" : "processed",
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
        });
      }
      for (let i = 0; i < 1600; i += 1) {
        rows.push({
          companyId,
          endpointId: otherEndpointId,
          providerEventId: `ev-paused-${i}`,
          deduplicationKey: `dk-paused-${i}`,
          eventKind: "message",
          normalizedEvent: {
            conversation: { externalThreadId: `slack:P${i % 10}:1` },
            message: {
              providerSentAt: "2026-01-01T00:00:00Z",
              providerMessageId: String(i),
            },
          },
          state: "retry",
        });
      }
      openDeliveryId = randomUUID();
      rows.push({
        id: openDeliveryId,
        companyId,
        endpointId,
        conversationId: targetConversationId,
        providerEventId: "ev-open-head",
        deduplicationKey: "dk-open-head",
        eventKind: "message",
        normalizedEvent: {
          conversation: { externalThreadId: "slack:C0:1" },
          message: {
            providerSentAt: "2026-01-02T00:00:00Z",
            providerMessageId: "99999",
          },
        },
        state: "received",
      });
      for (let i = 0; i < rows.length; i += 200) {
        await db.insert(chatDeliveries).values(rows.slice(i, i + 200));
      }

      await db.$client.unsafe("ANALYZE chat_deliveries; ANALYZE chat_actions;");
    }, 90_000);

    afterAll(async () => {
      try {
        await db?.$client.end({ timeout: 0 });
      } finally {
        await temporary?.cleanup();
      }
    });

    it("earliestOpenConversationDelivery UNION ALL uses chat_deliveries_open_endpoint_idx with single-digit buffers", async () => {
      const plan = await explainSql(
        db,
        `
        SELECT * FROM (
          SELECT * FROM chat_deliveries
          WHERE endpoint_id = $1
            AND state IN ('received', 'retry', 'processing')
            AND event_kind NOT IN ('reaction_added', 'reaction_removed')
            AND normalized_event->'conversation'->>'externalThreadId' = $2
          UNION ALL
          SELECT d.* FROM chat_actions a
          INNER JOIN chat_deliveries d
            ON d.id = a.delivery_id
           AND d.company_id = a.company_id
           AND d.endpoint_id = a.endpoint_id
          WHERE a.endpoint_id = $1
            AND a.kind = 'inbound_wakeup'
            AND a.status IN ('issued', 'processing')
            AND d.state = 'processed'
            AND d.event_kind NOT IN ('reaction_added', 'reaction_removed')
            AND d.normalized_event->'conversation'->>'externalThreadId' = $2
        ) AS chat_deliveries
        ORDER BY received_at ASC, id ASC
        LIMIT 1
        `,
        [endpointId, "slack:C0:1"],
      );

      expect(
        plan.scans.some((scan) =>
          scan.includes("chat_deliveries_open_endpoint_idx"),
        ),
      ).toBe(true);
      expect(
        plan.scans.some((scan) => scan.startsWith("chat_deliveries:Seq Scan")),
      ).toBe(false);
      expect(plan.sharedBuffers).toBeLessThanOrEqual(10);
    });

    it("email-channels open deliveries lookup uses chat_deliveries_open_endpoint_idx without scanning sibling retries", async () => {
      const plan = await explainSql(
        db,
        `
        SELECT * FROM chat_deliveries
        WHERE endpoint_id = $1
          AND state IN ('received', 'processing', 'retry')
          AND (next_attempt_at IS NULL OR next_attempt_at <= now())
        ORDER BY received_at ASC
        LIMIT 50
        `,
        [endpointId],
      );

      expect(
        plan.scans.some((scan) =>
          scan.includes("chat_deliveries_open_endpoint_idx"),
        ),
      ).toBe(true);
      expect(plan.sharedBuffers).toBeLessThanOrEqual(10);
    });

    it("freshChatSourceAfterPublishedControl lifecycle check uses chat_deliveries_lifecycle_target_idx instead of Seq Scan", async () => {
      const plan = await explainSql(
        db,
        `
        SELECT id FROM chat_deliveries
        WHERE company_id = $1
          AND endpoint_id = $2
          AND state <> 'filtered'
          AND event_kind IN ('message_updated', 'message_deleted', 'message_restored')
          AND normalized_event->'message'->>'targetProviderEventId' = $3
        LIMIT 1
        `,
        [companyId, endpointId, "ev-hist-10"],
      );

      expect(
        plan.scans.some((scan) =>
          scan.includes("chat_deliveries_lifecycle_target_idx"),
        ),
      ).toBe(true);
      expect(
        plan.scans.some((scan) => scan.startsWith("chat_deliveries:Seq Scan")),
      ).toBe(false);
      expect(plan.sharedBuffers).toBeLessThanOrEqual(5);
    });

    it("conversation-scoped delivery chronology lookup uses chat_deliveries_company_conversation_created_idx", async () => {
      const plan = await explainSql(
        db,
        `
        SELECT id FROM chat_deliveries
        WHERE company_id = $1
          AND conversation_id = $2
          AND created_at > $3::timestamptz
        ORDER BY created_at DESC, id DESC
        LIMIT 1
        `,
        [companyId, targetConversationId, "2026-01-01T00:15:00Z"],
      );

      expect(
        plan.scans.some((scan) =>
          scan.includes("chat_deliveries_company_conversation_created_idx"),
        ),
      ).toBe(true);
      expect(
        plan.scans.some((scan) => scan.startsWith("chat_deliveries:Seq Scan")),
      ).toBe(false);
      expect(plan.sharedBuffers).toBeLessThanOrEqual(10);
    });

    it("resolveChatOriginPublicationBindings prepared queries match across Db and DbTransaction for single and multi-comment wakes", async () => {
      const [comment1] = await db
        .insert(issueComments)
        .values({
          companyId,
          issueId,
          authorType: "user",
          authorUserId: "u-perf",
          body: "first",
        })
        .returning();
      const [comment2] = await db
        .insert(issueComments)
        .values({
          companyId,
          issueId,
          authorType: "user",
          authorUserId: "u-perf",
          body: "second",
        })
        .returning();
      await db.insert(chatMessageLinks).values([
        {
          companyId,
          endpointId,
          conversationId: targetConversationId,
          commentId: comment1!.id,
          providerMessageId: `m-${comment1!.id}`,
          direction: "inbound",
        },
        {
          companyId,
          endpointId,
          conversationId: targetConversationId,
          commentId: comment2!.id,
          providerMessageId: `m-${comment2!.id}`,
          direction: "inbound",
        },
      ]);
      const [singleWithEndpoint] = await db
        .insert(heartbeatRuns)
        .values({
          companyId,
          agentId,
          status: "succeeded",
          contextSnapshot: {
            source: "chat:slack",
            issueId,
            endpointId,
            wakeCommentIds: [comment1!.id],
          } as never,
        })
        .returning();
      const [singleWithoutEndpoint] = await db
        .insert(heartbeatRuns)
        .values({
          companyId,
          agentId,
          status: "succeeded",
          contextSnapshot: {
            source: "chat:slack",
            issueId,
            wakeCommentIds: [comment1!.id],
          } as never,
        })
        .returning();
      const [multiComment] = await db
        .insert(heartbeatRuns)
        .values({
          companyId,
          agentId,
          status: "succeeded",
          contextSnapshot: {
            source: "chat:slack",
            issueId,
            endpointId,
            wakeCommentIds: [comment1!.id, comment2!.id],
          } as never,
        })
        .returning();

      const expected = [
        { companyId, endpointId, conversationId: targetConversationId },
      ];

      expect(
        await resolveChatOriginPublicationBindings(
          db,
          companyId,
          issueId,
          singleWithEndpoint!.id,
        ),
      ).toEqual(expected);
      expect(
        await resolveChatOriginPublicationBindings(
          db,
          companyId,
          issueId,
          singleWithoutEndpoint!.id,
        ),
      ).toEqual(expected);
      expect(
        await resolveChatOriginPublicationBindings(
          db,
          companyId,
          issueId,
          multiComment!.id,
        ),
      ).toEqual(expected);

      // Verify identical behavior inside a transaction (separate WeakMap entry).
      await db.transaction(async (tx) => {
        expect(
          await resolveChatOriginPublicationBindings(
            tx,
            companyId,
            issueId,
            singleWithEndpoint!.id,
          ),
        ).toEqual(expected);
        expect(
          await resolveChatOriginPublicationBindings(
            tx,
            companyId,
            issueId,
            singleWithoutEndpoint!.id,
          ),
        ).toEqual(expected);
      });
    });
  },
);
