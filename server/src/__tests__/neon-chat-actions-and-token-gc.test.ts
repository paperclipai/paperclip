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
import type { ScheduledChatAction } from "../services/chat-work-notifications.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedGitHubReviewWait } from "./helpers/github-review-wait.js";

const supported = (await getEmbeddedPostgresTestSupport()).supported;

const ALL_SCHEDULED_KINDS: ScheduledChatAction[] = [
  "failed_run_retry",
  "telegram_maintenance",
  "provider_effect",
  "github_webhook_ingress",
  "slack_session_sync",
  "slack_board_message",
  "slash_task_start",
  "receipt_reaction",
  "slack_session_stop",
];

function extractSharedHits(lines: string[]): number {
  const topBufferLine = lines.find((line) => line.includes("Buffers: shared"));
  if (!topBufferLine) return 0;
  const hitMatch = topBufferLine.match(/hit=(\d+)/);
  const readMatch = topBufferLine.match(/read=(\d+)/);
  return (hitMatch ? Number(hitMatch[1]) : 0) + (readMatch ? Number(readMatch[1]) : 0);
}

async function explainPreparedGeneric(
  db: ReturnType<typeof createDb>,
  built: { sql: string; params: unknown[] },
) {
  const name = `stmt_${randomUUID().replace(/-/g, "")}`;
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local plan_cache_mode = 'force_generic_plan'`);
    await tx.execute(sql.raw(`prepare ${name} as ${built.sql}`));
    const args = built.params.map((p) => (p instanceof Date ? p.toISOString() : p));
    const argList = args.length
      ? `(${args.map((a) => (typeof a === "number" ? String(a) : `'${String(a).replace(/'/g, "''")}'`)).join(", ")})`
      : "";
    const rows = await tx.execute<{ "QUERY PLAN": string }>(
      sql.raw(`explain (analyze, buffers) execute ${name}${argList}`),
    );
    await tx.execute(sql.raw(`deallocate ${name}`));
    return rows.map((r) => r["QUERY PLAN"]);
  });
}

function captureSelectSql(db: ReturnType<typeof createDb>) {
  const captured: Array<{ sql: string; params: unknown[] }> = [];
  const wrapChain = (obj: unknown): unknown => {
    if (!obj || (typeof obj !== "object" && typeof obj !== "function")) return obj;
    return new Proxy(obj as object, {
      get(target, prop) {
        if (
          prop === "then" &&
          "toSQL" in target &&
          typeof (target as { toSQL: () => { sql: string; params: unknown[] } }).toSQL === "function"
        ) {
          captured.push((target as { toSQL: () => { sql: string; params: unknown[] } }).toSQL());
        }
        const value = Reflect.get(target, prop, target);
        if (typeof value === "function") {
          return (...args: unknown[]) => {
            const result = value.apply(target, args);
            if (prop === "then" || prop === "catch" || prop === "finally") return result;
            return wrapChain(result);
          };
        }
        return value;
      },
    });
  };
  const wrappedDb = new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === "select" && typeof value === "function") {
        return (...args: unknown[]) => wrapChain(value.apply(target, args));
      }
      return value;
    },
  });
  return { db: wrappedDb, captured };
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

  it("uses chat_actions_pending_work_idx under force_generic_plan for all scheduled kinds with exact parity", async () => {
    const now = Date.now() + 10_000;
    for (const kind of ALL_SCHEDULED_KINDS) {
      const q = db
        .select()
        .from(chatActions)
        .leftJoin(
          chatEndpoints,
          and(eq(chatEndpoints.id, chatActions.endpointId), eq(chatEndpoints.companyId, chatActions.companyId)),
        )
        .where(dueChatAction(kind, now))
        .orderBy(asc(chatActions.createdAt))
        .limit(25);

      const plan = await explainPreparedGeneric(db, q.toSQL());
      const planText = plan.join("\n");
      const buffers = extractSharedHits(plan);
      expect(planText, `expected partial index for ${kind}:\n${planText}`).toContain("chat_actions_pending_work_idx");
      expect(planText, `unexpected Seq Scan on chat_actions for ${kind}:\n${planText}`).not.toContain("Seq Scan on chat_actions");
      expect(buffers).toBeLessThan(50);

      const rows = await q;
      expect(rows.map((r) => r.chat_actions.id)).toEqual([liveIdsByKind.get(kind)]);

      const nextAt = await nextChatActionAt(db, kind);
      expect(nextAt).not.toBeNull();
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

  it("uses github publication partial indexes under force_generic_plan with exact parity", async () => {
    const since = new Date(Date.now() - 60_000);
    const latestCapture = captureSelectSql(db);
    const latestUrl = await githubLatestTaskResponseUrl(latestCapture.db, {
      companyId,
      endpointId,
      issueId,
      since,
      baseThreadId,
    });
    expect(latestUrl).toBe("https://github.com/org/repo/issues/1#issuecomment-1");
    expect(latestCapture.captured).toHaveLength(1);
    const taskPubPlan = await explainPreparedGeneric(db, latestCapture.captured[0]!);
    const taskPubPlanText = taskPubPlan.join("\n");
    expect(taskPubPlanText).toContain("chat_actions_github_task_publications_idx");
    expect(taskPubPlanText).not.toContain("Seq Scan on chat_actions");
    expect(extractSharedHits(taskPubPlan)).toBeLessThan(50);

    const runReplyCapture = captureSelectSql(db);
    const replyState = await githubRunReplyState(runReplyCapture.db, {
      companyId,
      endpointId,
      issueId,
      runId,
    });
    expect(replyState).toBe("confirmed");
    expect(runReplyCapture.captured).toHaveLength(1);
    const runPubPlan = await explainPreparedGeneric(db, runReplyCapture.captured[0]!);
    const runPubPlanText = runPubPlan.join("\n");
    expect(runPubPlanText).toContain("chat_actions_github_run_publications_idx");
    expect(runPubPlanText).not.toContain("Seq Scan on chat_actions");
    expect(extractSharedHits(runPubPlan)).toBeLessThan(50);
  }, 60_000);
});
