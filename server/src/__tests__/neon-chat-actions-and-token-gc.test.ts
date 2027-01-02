import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  chatActions,
  chatConversations,
  chatEndpoints,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import { dueChatAction, nextChatActionAt } from "../services/chat-action-work.js";
import { githubLatestTaskResponseUrl, githubRunReplyState } from "../services/chat-run-publications.js";
import { CHAT_ACTION_QUEUES, type ScheduledChatAction } from "../services/chat-work-notifications.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedGitHubReviewWait } from "./helpers/github-review-wait.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree } from "./helpers/query-plan.js";

const supported = (await getEmbeddedPostgresTestSupport()).supported;

const ALL_SCHEDULED_KINDS = Object.keys(CHAT_ACTION_QUEUES) as ScheduledChatAction[];

function totalSharedBlocks(planTree: Record<string, unknown>): number {
  return Number(planTree["Shared Hit Blocks"] ?? 0) + Number(planTree["Shared Read Blocks"] ?? 0);
}

describe.skipIf(!supported)("chat_actions generic-plan partial index alignment", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let companyId: string;
  let agentId: string;
  let endpointId: string;
  let issueId: string;
  let conversationId: string;
  let runId: string;
  let baseThreadId: string;
  const liveIdsByKind = new Map<ScheduledChatAction, string>();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("neon-chat-perf-");
    db = createDb(temporary.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    const f = await seedGitHubReviewWait(db);
    companyId = f.companyId;
    agentId = f.agentId;
    endpointId = f.endpointId;
    issueId = f.issueId;
    conversationId = f.conversationId;
    runId = randomUUID();

    await db.update(chatEndpoints).set({ status: "active" }).where(eq(chatEndpoints.id, endpointId));

    const [conv] = await db
      .select({ externalThreadId: chatConversations.externalThreadId })
      .from(chatConversations)
      .where(eq(chatConversations.id, conversationId));
    baseThreadId = conv!.externalThreadId;

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      nativeIssueId: issueId,
      invocationSource: "assignment",
      status: "succeeded",
    });

    await db.execute(sql`
      insert into chat_actions (id, company_id, endpoint_id, conversation_id, kind, provider_action_id, payload, status, result, created_at, updated_at)
      select
        gen_random_uuid(),
        ${companyId}::uuid,
        ${endpointId}::uuid,
        ${conversationId}::uuid,
        case
          when g % 5 = 0 then 'github_response_comment'
          when g % 5 = 1 then 'provider_effect'
          when g % 5 = 2 then 'slack_session_sync'
          when g % 5 = 3 then 'failed_run_retry'
          else 'inbound_wakeup'
        end,
        'hist-' || g::text,
        '{}'::jsonb,
        'processed',
        case when g % 5 = 0 then '{"final":"true"}'::jsonb else '{}'::jsonb end,
        now() - (g || ' seconds')::interval,
        now() - (g || ' seconds')::interval
      from generate_series(1, 20000) g
    `);

    const liveRows: Array<typeof chatActions.$inferInsert> = [
      {
        id: randomUUID(),
        companyId,
        endpointId,
        conversationId,
        kind: "failed_run_retry",
        providerActionId: "live-failed-run-retry",
        payload: {},
        status: "issued",
        result: {},
      },
      {
        id: randomUUID(),
        companyId,
        endpointId,
        conversationId,
        kind: "telegram_maintenance",
        providerActionId: "live-telegram-maintenance",
        payload: { operation: "register_subscription" },
        status: "received",
        result: {},
      },
      {
        id: randomUUID(),
        companyId,
        endpointId,
        conversationId,
        kind: "provider_effect",
        providerActionId: "live-provider-effect",
        payload: {},
        status: "received",
        result: {},
      },
      {
        id: randomUUID(),
        companyId,
        endpointId,
        conversationId,
        kind: "github_webhook_ingress",
        providerActionId: "live-github-webhook-ingress",
        payload: {},
        status: "received",
        result: {},
      },
      {
        id: randomUUID(),
        companyId,
        endpointId,
        conversationId,
        kind: "slack_session_sync",
        providerActionId: "live-slack-session-sync",
        payload: {},
        status: "received",
        result: {},
      },
      {
        id: randomUUID(),
        companyId,
        endpointId,
        conversationId,
        kind: "slack_board_message",
        providerActionId: "live-slack-board-message",
        payload: {},
        status: "received",
        result: {},
      },
      {
        id: randomUUID(),
        companyId,
        endpointId,
        conversationId,
        kind: "teams_board_message",
        providerActionId: "live-teams-board-message",
        payload: {},
        status: "received",
        result: {},
      },
      {
        id: randomUUID(),
        companyId,
        endpointId,
        conversationId,
        kind: "telegram_board_message",
        providerActionId: "live-telegram-board-message",
        payload: {},
        status: "received",
        result: {},
      },
      {
        id: randomUUID(),
        companyId,
        endpointId,
        conversationId,
        kind: "discord_board_message",
        providerActionId: "live-discord-board-message",
        payload: {},
        status: "received",
        result: {},
      },
      {
        id: randomUUID(),
        companyId,
        endpointId,
        conversationId,
        kind: "slash_task_start",
        providerActionId: "live-slash-task-start",
        payload: {},
        status: "queued",
        result: {},
      },
      {
        id: randomUUID(),
        companyId,
        endpointId,
        conversationId,
        kind: "receipt_reaction",
        providerActionId: "live-receipt-reaction",
        payload: {},
        status: "received",
        result: {},
      },
      {
        id: randomUUID(),
        companyId,
        endpointId,
        conversationId,
        kind: "slack_session_stop",
        providerActionId: "live-slack-session-stop",
        payload: {},
        status: "received",
        result: {},
      },
      {
        id: randomUUID(),
        companyId,
        endpointId,
        conversationId,
        kind: "github_review_publication",
        providerActionId: "live-gh-pub",
        payload: {
          operation: "comment",
          session: { companyId, issueId, agentId, runId },
        },
        status: "processed",
        result: { id: "1", url: "https://github.com/org/repo/issues/1#issuecomment-1" },
      },
    ];

    for (const row of liveRows) {
      if (ALL_SCHEDULED_KINDS.includes(row.kind as ScheduledChatAction)) {
        liveIdsByKind.set(row.kind as ScheduledChatAction, row.id!);
      }
    }
    await db.insert(chatActions).values(liveRows);
    await db.execute(sql`analyze chat_actions, chat_endpoints, chat_conversations`);
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  it("uses chat_actions_pending_work_idx under force_generic_plan for dueChatAction and nextChatActionAt across all scheduled kinds", async () => {
    const now = Date.now() + 10_000;
    for (const kind of ALL_SCHEDULED_KINDS) {
      const dueCaptured = await captureClientQueries(db, () =>
        db
          .select()
          .from(chatActions)
          .leftJoin(
            chatEndpoints,
            and(eq(chatEndpoints.id, chatActions.endpointId), eq(chatEndpoints.companyId, chatActions.companyId)),
          )
          .where(dueChatAction(kind, now))
          .orderBy(asc(chatActions.createdAt))
          .limit(25),
      );
      expect(dueCaptured.result.map((r) => r.chat_actions.id)).toEqual([liveIdsByKind.get(kind)]);
      expect(dueCaptured.queries).toHaveLength(1);
      const dueTree = await explainGenericPlanTree(db, dueCaptured.queries[0]!);
      const dueNodes = await explainGenericPlan(db, dueCaptured.queries[0]!);
      expect(dueNodes.some((n) => n.index === "chat_actions_pending_work_idx")).toBe(true);
      expect(dueNodes.some((n) => n.type === "Seq Scan" && n.relation === "chat_actions")).toBe(false);
      expect(totalSharedBlocks(dueTree)).toBeLessThan(50);

      const nextCaptured = await captureClientQueries(db, () => nextChatActionAt(db, kind));
      expect(nextCaptured.result).not.toBeNull();
      expect(nextCaptured.queries).toHaveLength(1);
      const nextTree = await explainGenericPlanTree(db, nextCaptured.queries[0]!);
      const nextNodes = await explainGenericPlan(db, nextCaptured.queries[0]!);
      expect(nextNodes.some((n) => n.index === "chat_actions_pending_work_idx")).toBe(true);
      expect(nextNodes.some((n) => n.type === "Seq Scan" && n.relation === "chat_actions")).toBe(false);
      expect(totalSharedBlocks(nextTree)).toBeLessThan(50);
    }

    const parameterizedProviderEffect = db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.kind, "provider_effect"),
          or(
            inArray(chatActions.status, ["received", "processing"]),
            and(eq(chatActions.status, "failed"), sql`${chatActions.result}->>'retryable' = 'true'`),
          ),
        ),
      )
      .orderBy(asc(chatActions.createdAt))
      .limit(25);
    const literalProviderEffect = db
      .select()
      .from(chatActions)
      .where(dueChatAction("provider_effect", now))
      .orderBy(asc(chatActions.createdAt))
      .limit(25);
    expect((await literalProviderEffect).map((r) => r.id)).toEqual(
      (await parameterizedProviderEffect).map((r) => r.id),
    );
  }, 60_000);

  it("uses github publication partial indexes under force_generic_plan on real service SQL with exact parity", async () => {
    const since = new Date(Date.now() - 60_000);
    const latestCaptured = await captureClientQueries(db, () =>
      githubLatestTaskResponseUrl(db, {
        companyId,
        endpointId,
        issueId,
        since,
        baseThreadId,
      }),
    );
    expect(latestCaptured.result).toBe("https://github.com/org/repo/issues/1#issuecomment-1");
    expect(latestCaptured.queries).toHaveLength(1);
    const taskTree = await explainGenericPlanTree(db, latestCaptured.queries[0]!);
    const taskNodes = await explainGenericPlan(db, latestCaptured.queries[0]!);
    expect(taskNodes.some((n) => n.index === "chat_actions_github_task_publications_idx")).toBe(true);
    expect(taskNodes.some((n) => n.type === "Seq Scan" && n.relation === "chat_actions")).toBe(false);
    expect(totalSharedBlocks(taskTree)).toBeLessThan(50);

    const runReplyCaptured = await captureClientQueries(db, () =>
      githubRunReplyState(db, {
        companyId,
        endpointId,
        issueId,
        runId,
      }),
    );
    expect(runReplyCaptured.result).toBe("confirmed");
    expect(runReplyCaptured.queries).toHaveLength(1);
    const runTree = await explainGenericPlanTree(db, runReplyCaptured.queries[0]!);
    const runNodes = await explainGenericPlan(db, runReplyCaptured.queries[0]!);
    expect(runNodes.some((n) => n.index === "chat_actions_github_run_publications_idx")).toBe(true);
    expect(runNodes.some((n) => n.type === "Seq Scan" && n.relation === "chat_actions")).toBe(false);
    expect(totalSharedBlocks(runTree)).toBeLessThan(50);
  }, 60_000);
});
