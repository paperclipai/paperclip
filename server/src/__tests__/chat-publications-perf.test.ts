import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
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
import { getExternalChannelBindingWithEndpointAuth } from "../services/chat-channel-binding.js";
import { createChatPublicationQueue } from "../services/chat-channels/publications/queue.js";
import { openGlobalDeliveryIds } from "../services/chat-channels/inbound/delivery-ledger.js";
import { chatConversationColumnsWithoutGuidance } from "../services/chat-channels/conversation-columns.js";
import { projectSafeChatPublication } from "../services/chat-publication-projection.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { resolveChatRunPresentationAuthorizationReason } from "../services/chat-run-publications.js";

type ExplainNode = Record<string, unknown>;

function collectPlanStats(root: ExplainNode) {
  const scans: string[] = [];
  let rowsExamined = 0;
  const walk = (node: ExplainNode) => {
    const nodeType = String(node["Node Type"] ?? "");
    const relation =
      typeof node["Relation Name"] === "string" ? node["Relation Name"] : "";
    const indexName =
      typeof node["Index Name"] === "string" ? node["Index Name"] : "";
    if (relation) {
      scans.push(
        indexName
          ? `${relation}:${nodeType}:${indexName}`
          : `${relation}:${nodeType}`,
      );
      const loops = Number(node["Actual Loops"] ?? 1);
      const actualRows = Number(node["Actual Rows"] ?? 0);
      const removedByFilter = Number(node["Rows Removed by Filter"] ?? 0);
      const removedByIndexRecheck = Number(
        node["Rows Removed by Index Recheck"] ?? 0,
      );
      rowsExamined +=
        (actualRows + removedByFilter + removedByIndexRecheck) * loops;
    }
    for (const child of (node.Plans as ExplainNode[] | undefined) ?? []) {
      walk(child);
    }
  };
  walk(root);
  const sharedHit = Number(root["Shared Hit Blocks"] ?? 0);
  const sharedRead = Number(root["Shared Read Blocks"] ?? 0);
  const execMs = Number(root["Actual Total Time"] ?? 0);
  return { scans, rowsExamined, sharedBuffers: sharedHit + sharedRead, execMs };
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
  "chat publications/message_links/conversations/deliveries query plans",
  () => {
    let temporary: Awaited<
      ReturnType<typeof startEmbeddedPostgresTestDatabase>
    > | null = null;
    let db!: Db;

    let companyId!: string;
    let agentId!: string;
    let endpointId!: string;
    let targetIssueId!: string;
    let targetConversationId!: string;
    let targetPublicationId!: string;
    let targetDeliveryId!: string;

    beforeAll(async () => {
      temporary = await startEmbeddedPostgresTestDatabase("chat-pubs-perf-");
      db = createDb(temporary.connectionString);

      companyId = randomUUID();
      agentId = randomUUID();
      const applicationId = randomUUID();
      const connectionId = randomUUID();
      endpointId = randomUUID();

      await db.insert(companies).values({
        id: companyId,
        name: "Chat Pubs Perf Co",
        issuePrefix: "CPP",
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Perf Agent",
        role: "engineer",
        status: "idle",
        adapterType: "process",
      });
      await db.insert(toolApplications).values({
        id: applicationId,
        companyId,
        name: "Slack Perf App",
        type: "chat",
      });
      await db.insert(toolConnections).values({
        id: connectionId,
        companyId,
        applicationId,
        name: "Slack Perf Conn",
        uid: `slack-${endpointId}`,
        transport: "chat_sdk",
        connectionPurpose: "channel",
        enabled: true,
        status: "active",
      });
      await db.insert(chatEndpoints).values({
        id: endpointId,
        companyId,
        connectionId,
        provider: "slack",
        publicId: `pub-${randomUUID()}`,
        assignedAgentId: agentId,
        status: "active",
        providerAccountId: "T-PERF",
        botExternalId: "B-PERF",
        botUsername: "perfbot",
      });

      // Seed 50 issues & 50 conversations with realistic ~1.4 KB communication_guidance
      const guidance = "G".repeat(1400);
      const issueIds: string[] = [];
      const convIds: string[] = [];
      for (let i = 0; i < 50; i++) {
        issueIds.push(randomUUID());
        convIds.push(randomUUID());
      }
      targetIssueId = issueIds[0]!;
      targetConversationId = convIds[0]!;

      await db.insert(issues).values(
        issueIds.map((id, idx) => ({
          id,
          companyId,
          title: `Perf Issue ${idx}`,
          status: "in_review",
          assigneeAgentId: agentId,
          originKind: "chat_channel",
          originId: endpointId,
        })),
      );
      await db.insert(chatConversations).values(
        convIds.map((id, idx) => ({
          id,
          companyId,
          endpointId,
          issueId: issueIds[idx]!,
          externalConversationId: `C-PERF-${idx}`,
          externalThreadId: `1700000000.${String(idx).padStart(6, "0")}`,
          externalLabel: `#perf-${idx}`,
          communicationGuidance: guidance,
          state: "waiting",
        })),
      );

      // Seed 10,000 chat_publications rows: 9,000 published across all 50 conversations
      // plus 1,000 failed rows in OTHER conversations (idx >= 2) to mirror staging where
      // chat_publications_work_idx(state, next_attempt_at) would otherwise scan all failed rows.
      const convArraySql = convIds.map((id) => `'${id}'::uuid`).join(", ");
      const issueArraySql = issueIds.map((id) => `'${id}'::uuid`).join(", ");
      await db.$client.unsafe(`
        WITH convs AS (
          SELECT idx, cid, iid
          FROM unnest(ARRAY[${convArraySql}], ARRAY[${issueArraySql}]) WITH ORDINALITY AS t(cid, iid, idx)
        )
        INSERT INTO chat_publications (
          id, company_id, endpoint_id, conversation_id, issue_id,
          idempotency_key, payload, state, provider_message_id, published_at, created_at, updated_at
        )
        SELECT
          gen_random_uuid(),
          '${companyId}'::uuid,
          '${endpointId}'::uuid,
          c.cid,
          c.iid,
          'run:perf:' || g::text,
          '{"classification":"external","source":"safe_milestone","text":"done"}'::jsonb,
          CASE WHEN g > 9000 AND c.idx > 1 THEN 'failed' ELSE 'published' END,
          '1700000000.' || lpad(g::text, 6, '0'),
          now() - ((10000 - g) * interval '1 second'),
          now() - ((10000 - g) * interval '1 second'),
          now() - ((10000 - g) * interval '1 second')
        FROM generate_series(1, 10000) AS g
        JOIN convs c ON c.idx = ((g - 1) % 50) + 1
      `);

      const [samplePub] = await db.$client.unsafe(
        `SELECT id FROM chat_publications WHERE company_id = $1 AND conversation_id = $2 LIMIT 1`,
        [companyId, targetConversationId],
      );
      targetPublicationId = String(samplePub!.id);

      // Seed 50 issue_comments so chat_message_links have realistic non-null comment_id values
      await db.$client.unsafe(`
        WITH convs AS (
          SELECT idx, iid
          FROM unnest(ARRAY[${issueArraySql}]) WITH ORDINALITY AS t(iid, idx)
        )
        INSERT INTO issue_comments (id, company_id, issue_id, body, created_at, updated_at)
        SELECT gen_random_uuid(), '${companyId}'::uuid, c.iid, 'perf comment ' || c.idx, now(), now()
        FROM convs c
      `);

      // Seed 2,000 chat_message_links rows spread across the 50 conversations
      await db.$client.unsafe(`
        WITH convs AS (
          SELECT idx, cid, iid
          FROM unnest(ARRAY[${convArraySql}], ARRAY[${issueArraySql}]) WITH ORDINALITY AS t(cid, iid, idx)
        ),
        comments AS (
          SELECT issue_id, min(id::text)::uuid AS comment_id
          FROM issue_comments
          WHERE company_id = '${companyId}'::uuid
          GROUP BY issue_id
        )
        INSERT INTO chat_message_links (
          id, company_id, endpoint_id, conversation_id, publication_id, comment_id,
          provider_message_id, direction, created_at
        )
        SELECT
          gen_random_uuid(),
          '${companyId}'::uuid,
          '${endpointId}'::uuid,
          c.cid,
          CASE WHEN g = 1 THEN '${targetPublicationId}'::uuid ELSE NULL END,
          cm.comment_id,
          'msg-' || g::text,
          CASE WHEN g % 2 = 0 THEN 'inbound' ELSE 'outbound' END,
          now() - ((2000 - g) * interval '1 second')
        FROM generate_series(1, 2000) AS g
        JOIN convs c ON c.idx = ((g - 1) % 50) + 1
        JOIN comments cm ON cm.issue_id = c.iid
      `);

      // Seed 2,000 processed chat_deliveries rows with realistic ~400 B normalized_event
      await db.$client.unsafe(`
        WITH convs AS (
          SELECT idx, cid
          FROM unnest(ARRAY[${convArraySql}]) WITH ORDINALITY AS t(cid, idx)
        )
        INSERT INTO chat_deliveries (
          id, company_id, endpoint_id, conversation_id,
          provider_event_id, deduplication_key, event_kind, normalized_event,
          state, received_at, processed_at, created_at, updated_at
        )
        SELECT
          gen_random_uuid(),
          '${companyId}'::uuid,
          '${endpointId}'::uuid,
          c.cid,
          'ev-' || g::text,
          'dedupe-' || g::text,
          'message',
          jsonb_build_object(
            'conversation', jsonb_build_object('externalThreadId', '1700000000.' || lpad((c.idx - 1)::text, 6, '0')),
            'message', jsonb_build_object('providerMessageId', g::text, 'body', repeat('x', 280))
          ),
          'processed',
          now() - ((2000 - g) * interval '1 second'),
          now() - ((2000 - g) * interval '1 second'),
          now() - ((2000 - g) * interval '1 second'),
          now() - ((2000 - g) * interval '1 second')
        FROM generate_series(1, 2000) AS g
        JOIN convs c ON c.idx = ((g - 1) % 50) + 1
      `);

      const [sampleDelivery] = await db.$client.unsafe(
        `SELECT id FROM chat_deliveries WHERE company_id = $1 AND conversation_id = $2 LIMIT 1`,
        [companyId, targetConversationId],
      );
      targetDeliveryId = String(sampleDelivery!.id);

      // Seed 2,000 processed inbound_wakeup chat_actions so openGlobalDeliveryIds()
      // is tested against realistic wakeup history.
      await db.$client.unsafe(`
        INSERT INTO chat_actions (
          id, company_id, endpoint_id, delivery_id, conversation_id,
          kind, provider_action_id, payload, status, created_at, updated_at
        )
        SELECT
          gen_random_uuid(),
          d.company_id,
          d.endpoint_id,
          d.id,
          d.conversation_id,
          'inbound_wakeup',
          'wake-history:' || d.id::text,
          '{}'::jsonb,
          'processed',
          d.created_at,
          d.updated_at
        FROM chat_deliveries d
        WHERE d.company_id = '${companyId}'::uuid
      `);

      await db.$client.unsafe(
        `ANALYZE chat_publications, chat_message_links, chat_conversations, chat_deliveries, chat_actions, chat_teams_file_transfers`,
      );
    }, 60_000);

    afterAll(async () => {
      if (temporary) {
        await db.$client.end();
        await temporary.cleanup();
      }
    });

    it("rules out external presentation in one query without caching the decision", async () => {
      const issueId = randomUUID();
      const runId = randomUUID();
      const commentId = randomUUID();
      const conversationId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, title: "Board chat", assigneeAgentId: agentId });
      await db.insert(issueComments).values({ id: commentId, companyId, issueId, body: "Hello" });
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        status: "succeeded",
        responsibleUserId: "board-user",
        contextSnapshot: { issueId, source: "chat:slack", endpointId, wakeCommentId: commentId },
      });

      const client = createDb(temporary!.connectionString);
      const meter = meterDatabaseStatements(client, temporary!.connectionString);
      const resolve = () => resolveChatRunPresentationAuthorizationReason(client, { companyId, issueId, runId });
      try {
        await expect(resolve()).resolves.toBe("internal_agent_write");
        expect(meter.read().statements).toBe(1);

        await db.insert(chatConversations).values({
          id: conversationId,
          companyId,
          endpointId,
          issueId,
          externalConversationId: randomUUID(),
          externalLabel: "Linked conversation",
        });
        await expect(resolve()).resolves.toBe("internal_agent_write");
        await db.insert(chatMessageLinks).values({
          companyId,
          endpointId,
          conversationId,
          commentId,
          direction: "inbound",
          providerMessageId: randomUUID(),
        });
        await expect(resolve()).resolves.toBe("allow_chat_run_presentation");
        await db.delete(chatConversations).where(eq(chatConversations.id, conversationId));
        const before = meter.read().statements;
        await expect(resolve()).resolves.toBe("internal_agent_write");
        expect(meter.read().statements - before).toBe(1);
      } finally {
        meter.uninstall();
        await client.$client.end();
      }
    });

    it("slack-conversation-state open publication check uses partial conversation open index even with 1,000 failed rows elsewhere", async () => {
      const plan = await explainSql(
        db,
        `SELECT NOT EXISTS (
          SELECT 1 FROM chat_publications p
          WHERE p.company_id = $1
            AND p.conversation_id = $2
            AND p.state IN ('pending', 'streaming', 'retry', 'delivery_unknown', 'failed', 'awaiting_consent')
        ) AS settled`,
        [companyId, targetConversationId],
      );
      expect(
        plan.scans.some((s) =>
          s.includes("chat_publications_company_conversation_open_idx"),
        ),
      ).toBe(true);
      expect(plan.rowsExamined).toBeLessThanOrEqual(5);
    });

    it("chat-channel-binding latest publication lookup uses (company_id, conversation_id, created_at) without scanning company rows", async () => {
      const plan = await explainSql(
        db,
        `SELECT p.state
         FROM chat_publications p
         WHERE p.company_id = $1 AND p.conversation_id = $2
         ORDER BY p.created_at DESC
         LIMIT 1`,
        [companyId, targetConversationId],
      );
      expect(
        plan.scans.some((s) =>
          s.includes("chat_publications_company_conversation_created_idx"),
        ),
      ).toBe(true);
      expect(plan.rowsExamined).toBeLessThanOrEqual(5);

      const resolved = await getExternalChannelBindingWithEndpointAuth(
        db,
        companyId,
        targetIssueId,
      );
      expect(resolved?.binding.conversationId).toBe(targetConversationId);
      expect(resolved?.binding.publicationState).toBe("published");
    });

    it("issue-scoped chat_publications lookup uses (company_id, issue_id, created_at)", async () => {
      const plan = await explainSql(
        db,
        `SELECT p.id, p.idempotency_key, p.payload
         FROM chat_publications p
         WHERE p.company_id = $1 AND p.issue_id = $2 AND p.state = 'published'`,
        [companyId, targetIssueId],
      );
      expect(
        plan.scans.some((s) =>
          s.includes("chat_publications_company_issue_created_idx"),
        ),
      ).toBe(true);
      expect(plan.rowsExamined).toBeLessThanOrEqual(250);
    });

    it("chat_message_links conversation+direction lookup uses (company_id, conversation_id, direction, comment_id) even with text cast", async () => {
      const plan = await explainSql(
        db,
        `SELECT EXISTS (
          SELECT 1 FROM chat_message_links
          WHERE company_id = $1
            AND conversation_id = $2
            AND direction = 'inbound'
            AND comment_id::text = $3
        )`,
        [companyId, targetConversationId, randomUUID()],
      );
      expect(
        plan.scans.some((s) =>
          s.includes("chat_message_links_company_conversation_direction_idx"),
        ),
      ).toBe(true);
      expect(plan.rowsExamined).toBeLessThanOrEqual(40);
    });

    it("chat_message_links publication lookup uses (company_id, publication_id)", async () => {
      const plan = await explainSql(
        db,
        `SELECT id FROM chat_message_links
         WHERE company_id = $1 AND publication_id = $2`,
        [companyId, targetPublicationId],
      );
      expect(
        plan.scans.some((s) =>
          s.includes("chat_message_links_company_publication_idx"),
        ),
      ).toBe(true);
      expect(plan.rowsExamined).toBeLessThanOrEqual(5);
    });

    it("publicationEligibility avoids scanning historical published rows when idle and still selects pending publications", async () => {
      const queue = createChatPublicationQueue(db, {
        PUBLICATION_ENDPOINT_CONCURRENCY: 4,
        enqueueInboundWakeupPublications: async () => 0,
        processPendingInteractionWakeups: async () => 0,
        reconcileTerminalConfirmationActions: async () => 0,
        processSelectedPublication: async () => {},
        publicationEndpointTasks: new Map(),
        teamsFileRetryAfter: new Map(),
        redactError: (err) => String(err),
        isShuttingDown: () => false,
        wakePublications: () => {},
      });

      const idleQuery = db
        .select({ id: chatPublications.id })
        .from(chatPublications)
        .where(queue.publicationEligibility({ now: new Date() }))
        .limit(25)
        .toSQL();
      const idlePlan = await explainSql(db, idleQuery.sql, idleQuery.params);
      expect(
        idlePlan.scans.some((s) => s.includes("chat_publications:Seq Scan")),
      ).toBe(false);
      expect(idlePlan.rowsExamined).toBeLessThanOrEqual(5);

      const pendingId = randomUUID();
      await db.insert(chatPublications).values({
        id: pendingId,
        companyId,
        endpointId,
        conversationId: targetConversationId,
        issueId: targetIssueId,
        idempotencyKey: `perf:pending:${pendingId}`,
        payload: projectSafeChatPublication({
          classification: "external",
          source: "safe_milestone",
          text: "working",
          progressState: "working",
        }),
        state: "pending",
      });
      try {
        const eligible = await db
          .select({ id: chatPublications.id })
          .from(chatPublications)
          .where(queue.publicationEligibility({ now: new Date() }))
          .limit(25);
        expect(eligible.map((r) => r.id)).toContain(pendingId);
      } finally {
        await db
          .delete(chatPublications)
          .where(eq(chatPublications.id, pendingId));
      }
    });

    it("openGlobalDeliveryIds avoids scanning processed chat_deliveries and chat_actions when idle, and returns pending wakeups", async () => {
      const deliveryQuery = db
        .select({ id: chatDeliveries.id })
        .from(chatDeliveries)
        .where(inArray(chatDeliveries.id, openGlobalDeliveryIds()))
        .limit(25)
        .toSQL();
      const plan = await explainSql(
        db,
        deliveryQuery.sql,
        deliveryQuery.params,
      );
      expect(
        plan.scans.some((s) => s.includes("chat_deliveries:Seq Scan")),
      ).toBe(false);
      expect(
        plan.scans.some((s) => s.includes("chat_actions:Seq Scan")),
      ).toBe(false);
      expect(
        plan.scans.some((s) =>
          s.includes("chat_actions_inbound_wakeup_work_idx"),
        ),
      ).toBe(true);
      expect(plan.rowsExamined).toBeLessThanOrEqual(5);

      const pendingActionId = randomUUID();
      await db.insert(chatActions).values({
        id: pendingActionId,
        companyId,
        endpointId,
        deliveryId: targetDeliveryId,
        conversationId: targetConversationId,
        kind: "inbound_wakeup",
        providerActionId: `wake-pending:${pendingActionId}`,
        payload: {},
        status: "issued",
      });
      try {
        const matched = await db
          .select({ id: chatDeliveries.id })
          .from(chatDeliveries)
          .where(inArray(chatDeliveries.id, openGlobalDeliveryIds()))
          .limit(25);
        expect(matched.map((r) => r.id)).toContain(targetDeliveryId);
      } finally {
        await db
          .delete(chatActions)
          .where(eq(chatActions.id, pendingActionId));
      }
    });

    it("chatConversationColumnsWithoutGuidance omits the wide communication_guidance column", async () => {
      expect("communicationGuidance" in chatConversationColumnsWithoutGuidance).toBe(false);
      const [row] = await db
        .select(chatConversationColumnsWithoutGuidance)
        .from(chatConversations)
        .where(
          and(
            eq(chatConversations.companyId, companyId),
            eq(chatConversations.id, targetConversationId),
          ),
        );
      expect(row?.id).toBe(targetConversationId);
      expect("communicationGuidance" in (row ?? {})).toBe(false);
    });
  },
);
