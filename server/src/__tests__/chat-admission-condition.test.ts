import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { agentWakeupRequests, agents, chatActions, chatConversations, chatDeliveries, createDb, issues, type Db } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedGitHubReviewWait } from "./helpers/github-review-wait.js";
import { dueChatAction, nextChatActionAt } from "../services/chat-action-work.js";
import { githubResponseCommentService } from "../services/chat-github-response-comments.js";
import { githubChatReviewService } from "../services/chat-github-reviews.js";
import { newerAdmittedInboundWakeupQuery } from "../services/chat-channels/failed-run-retry.js";
import { registerGitHubAcknowledgementWork } from "../services/chat-channels/github/acknowledgement-work.js";
import { registerGitHubReviewCheckWork } from "../services/chat-channels/github/review-check-work.js";
import { registerGitHubTerminalResponseWork } from "../services/chat-channels/github/terminal-response-work.js";
import { githubRunReplyState } from "../services/chat-run-publications.js";
import { CHAT_ACTION_QUEUES, type ScheduledChatAction } from "../services/chat-work-notifications.js";
import { unadmittedChatWakeupCondition } from "../services/durable-chat-wakeup.js";

// Pins which saved chat input holds an issue as "not admitted". Recovery skips
// held issues and manual task start refuses them.
describe("unadmitted chat wakeup condition", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    if (process.env.PAPERCLIP_TEST_DATABASE_URL) {
      db = createDb(process.env.PAPERCLIP_TEST_DATABASE_URL);
    } else {
      temporary = await startEmbeddedPostgresTestDatabase("chat-admission-condition-");
      db = createDb(temporary.connectionString);
    }
  }, 120_000);
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await temporary?.cleanup(); });

  async function seed() {
    const f = await seedGitHubReviewWait(db);
    const otherConversationId = randomUUID();
    await db.insert(chatConversations).values({ id: otherConversationId, companyId: f.companyId,
      endpointId: f.endpointId, resourceId: f.resourceId, issueId: f.issueId, externalConversationId: "other",
      externalThreadId: `other:${otherConversationId}`, externalLabel: "Other" });
    let tick = 0;
    const action = async (input: { status: string; kind?: string; issueId?: unknown; agentId?: string;
      conversationId?: string; companyId?: string; endpointId?: string; payload?: Record<string, unknown> }) => {
      const id = randomUUID();
      await db.insert(chatActions).values({ id, companyId: input.companyId ?? f.companyId,
        endpointId: input.endpointId ?? f.endpointId, conversationId: input.conversationId ?? f.conversationId,
        kind: input.kind ?? "inbound_wakeup", providerActionId: id, status: input.status,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
        payload: { issueId: "issueId" in input ? input.issueId : f.issueId, agentId: input.agentId ?? f.agentId,
          sessionGeneration: 1, ...input.payload } });
      return id;
    };
    const admit = (id: string, status = "queued", agentId = f.agentId, companyId = f.companyId) =>
      db.insert(agentWakeupRequests).values({ id, companyId, agentId, source: "automation", status });
    const held = async () => (await db.select({ id: issues.id }).from(issues).where(and(
      eq(issues.id, f.issueId), eq(issues.companyId, f.companyId),
      unadmittedChatWakeupCondition(issues.id, issues.companyId))).limit(1)).length === 1;
    const reset = async () => {
      await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
      await db.delete(chatActions).where(eq(chatActions.companyId, f.companyId));
    };
    return { ...f, otherConversationId, action, admit, held, reset };
  }

  it("holds only pending or failed inbound input without an admission receipt", async () => {
    const s = await seed();
    expect(await s.held()).toBe(false);
    for (const status of ["preparing", "issued", "processing", "failed"]) {
      await s.reset();
      await s.action({ status });
      expect(await s.held(), status).toBe(true);
    }
    for (const status of ["received", "processed", "cancelled"]) {
      await s.reset();
      await s.action({ status });
      expect(await s.held(), status).toBe(false);
    }
    // Another kind with the same issue id never holds.
    await s.reset();
    await s.action({ status: "preparing", kind: "failed_run_retry" });
    await s.action({ status: "processing", kind: "interaction_wakeup" });
    expect(await s.held()).toBe(false);
  });

  it("accepts only a receipt for the same company and agent that was not skipped", async () => {
    const s = await seed();
    const otherAgentId = randomUUID();
    await db.insert(agents).values({ id: otherAgentId, companyId: s.companyId, name: "Other", adapterType: "process" });
    const pending = await s.action({ status: "processing" });
    await s.admit(pending, "skipped");
    expect(await s.held()).toBe(true);
    await db.update(agentWakeupRequests).set({ status: "failed" }).where(eq(agentWakeupRequests.id, pending));
    // A failed or cancelled run is still historical admission.
    expect(await s.held()).toBe(false);
    await db.update(agentWakeupRequests).set({ agentId: otherAgentId }).where(eq(agentWakeupRequests.id, pending));
    expect(await s.held()).toBe(true);

    const other = await seedGitHubReviewWait(db);
    await s.reset();
    const crossCompany = await s.action({ status: "processing" });
    await s.admit(crossCompany, "queued", other.agentId, other.companyId);
    expect(await s.held()).toBe(true);
  });

  it("compares the issue id as company-scoped canonical text", async () => {
    const s = await seed();
    const other = await seedGitHubReviewWait(db);
    await s.action({ status: "preparing", companyId: other.companyId, endpointId: other.endpointId,
      conversationId: other.conversationId });
    await s.action({ status: "preparing", issueId: s.issueId.toUpperCase() });
    await s.action({ status: "preparing", issueId: [s.issueId] });
    await s.action({ status: "preparing", issueId: null });
    await s.action({ status: "preparing", issueId: randomUUID() });
    expect(await s.held()).toBe(false);
    await s.action({ status: "preparing" });
    expect(await s.held()).toBe(true);
  });

  it("releases skipped input only through an admitted retry of the same conversation and issue", async () => {
    const s = await seed();
    const skipped = await s.action({ status: "issued" });
    const retry = (input: Partial<Parameters<typeof s.action>[0]> = {}) => s.action({ status: "processed",
      kind: "failed_run_retry", ...input, payload: { taskRetryInput: { skippedActionIds: [skipped] }, ...input.payload } });
    // Not admitted, skipped, other conversation, other issue, or not listing the action.
    await retry();
    await s.admit(await retry(), "skipped");
    await s.admit(await retry({ conversationId: s.otherConversationId }));
    await s.admit(await retry({ issueId: randomUUID() }));
    await s.admit(await retry({ payload: { taskRetryInput: { skippedActionIds: [randomUUID()] } } }));
    expect(await s.held()).toBe(true);
    await s.admit(await retry());
    expect(await s.held()).toBe(false);
  });

  it("releases a failed input only through later admitted input of the same session generation", async () => {
    const s = await seed();
    const failed = await s.action({ status: "failed" });
    const pending = await s.action({ status: "preparing" });
    void pending;
    // Later input from another generation or conversation does not settle it.
    await s.admit(await s.action({ status: "processed", payload: { sessionGeneration: 2 } }));
    await s.admit(await s.action({ status: "processed", conversationId: s.otherConversationId }));
    await s.admit(await s.action({ status: "processed" }), "skipped");
    await db.delete(chatActions).where(eq(chatActions.id, pending));
    expect(await s.held()).toBe(true);
    await s.admit(await s.action({ status: "processed" }));
    expect(await s.held()).toBe(false);

    // Earlier admitted input does not settle a later failure; nor does any later
    // input settle input that is still pending.
    await s.reset();
    await s.admit(await s.action({ status: "processed" }));
    await s.action({ status: "failed" });
    expect(await s.held()).toBe(true);
    await s.reset();
    await s.action({ status: "processing" });
    await s.admit(await s.action({ status: "processed" }));
    expect(await s.held()).toBe(true);
    void failed;
  });

  it("finds the issue's chat input through the company and issue index", async () => {
    const s = await seed();
    await db.$client.unsafe(`insert into chat_actions (company_id, endpoint_id, kind, provider_action_id, status, payload)
      select $1::uuid, $2::uuid, case when g % 3 = 0 then 'github_review_check' else 'inbound_wakeup' end,
        'noise-' || g, 'processed', jsonb_build_object('issueId', gen_random_uuid()::text, 'body', repeat('x', 200))
      from generate_series(1, 3000) g`, [s.companyId, s.endpointId]);
    await db.$client.unsafe("analyze chat_actions");
    await s.action({ status: "failed" });
    const query = db.select({ id: issues.id }).from(issues).where(and(eq(issues.id, s.issueId),
      eq(issues.companyId, s.companyId), unadmittedChatWakeupCondition(issues.id, issues.companyId))).limit(1).toSQL();
    const [row] = await db.$client.unsafe(`EXPLAIN (FORMAT JSON) ${query.sql}`, query.params as never[]);
    const scans: string[] = [];
    const walk = (node: Record<string, unknown>) => {
      if (node["Relation Name"] === "chat_actions") scans.push(`${node["Node Type"]}:${node["Index Name"] ?? ""}`);
      for (const child of (node.Plans as Array<Record<string, unknown>> | undefined) ?? []) walk(child);
    };
    walk((row!["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan);
    expect(scans.length).toBeGreaterThan(0);
    for (const scan of scans) expect(scan).toMatch(/Index.*Scan:chat_actions_company_issue_kind_idx/);
  });

  it("uses chat_actions partial indexes for GitHub run reply state and scheduled work polling", async () => {
    const s = await seed();
    const runId = randomUUID();
    const explainChatActions = async (querySql: string, params: unknown[]) => {
      const [row] = await db.$client.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${querySql}`, params as never[]);
      const seqScans: string[] = [];
      const indexScans: string[] = [];
      const walk = (node: Record<string, unknown>) => {
        const nodeType = String(node["Node Type"] ?? "");
        const relation = node["Relation Name"];
        const indexName = node["Index Name"];
        if (relation === "chat_actions" && nodeType.includes("Seq Scan")) seqScans.push(nodeType);
        if (typeof indexName === "string" && indexName.startsWith("chat_actions_")) {
          indexScans.push(`${nodeType}:${indexName}`);
        }
        for (const child of (node.Plans as Array<Record<string, unknown>> | undefined) ?? []) walk(child);
      };
      walk((row!["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan);
      return { seqScans, indexScans };
    };
    const captureSelects = async (fn: () => Promise<void>) => {
      const captured: Array<{ sql: string; params: unknown[] }> = [];
      const previousDebug = db.$client.options.debug;
      db.$client.options.debug = (_conn: number, text: string, params: unknown[]) => {
        if (/^select\b/i.test(text.trim()) && text.includes('"chat_actions"')) {
          captured.push({ sql: text, params: [...params] });
        }
      };
      try {
        await fn();
      } finally {
        db.$client.options.debug = previousDebug;
      }
      return captured;
    };

    try {
      await db.$client.unsafe(
        `insert into chat_actions (company_id, endpoint_id, kind, provider_action_id, status, payload, result)
         select $1::uuid, $2::uuid, 'github_webhook_ingress', 'hist-ingress-' || g, 'processed',
           jsonb_build_object('deliveryId', 'd-' || g, 'body', repeat('x', 500)),
           jsonb_build_object('httpStatus', 200, 'retryable', false)
         from generate_series(1, 4000) g`,
        [s.companyId, s.endpointId],
      );
      await db.$client.unsafe(
        `insert into chat_actions (company_id, endpoint_id, conversation_id, kind, provider_action_id, status, payload, result)
         select $1::uuid, $2::uuid, $3::uuid, 'github_review_publication', 'hist-pub-' || g, 'processed',
           jsonb_build_object('operation', 'comment', 'session', jsonb_build_object('companyId', $1::text, 'issueId', gen_random_uuid()::text, 'runId', gen_random_uuid()::text, 'agentId', $4::text)),
           jsonb_build_object('id', 'c-' || g, 'url', 'https://github.com/o/r/pull/1#issuecomment-' || g)
         from generate_series(1, 500) g`,
        [s.companyId, s.endpointId, s.conversationId, s.agentId],
      );
      await db.$client.unsafe(
        `insert into chat_actions (company_id, endpoint_id, kind, provider_action_id, status, payload)
         select $1::uuid, $2::uuid, 'task_control_authorization', 'hist-auth-' || g, 'issued',
           jsonb_build_object('publicationId', gen_random_uuid()::text)
         from generate_series(1, 500) g`,
        [s.companyId, s.endpointId],
      );

      const pubId = randomUUID();
      const ingressId = randomUUID();
      const retryId = randomUUID();
      await db.insert(chatActions).values([
        {
          id: pubId,
          companyId: s.companyId,
          endpointId: s.endpointId,
          conversationId: s.conversationId,
          kind: "github_review_publication",
          providerActionId: `pub-target-${pubId}`,
          status: "processing",
          payload: {
            operation: "comment",
            session: { companyId: s.companyId, issueId: s.issueId, runId, agentId: s.agentId },
          },
          result: { replyWriteStarted: true },
        },
        {
          id: ingressId,
          companyId: s.companyId,
          endpointId: s.endpointId,
          kind: "github_webhook_ingress",
          providerActionId: `ingress-target-${ingressId}`,
          status: "received",
          payload: { deliveryId: "target" },
        },
        {
          id: retryId,
          companyId: s.companyId,
          endpointId: s.endpointId,
          kind: "failed_run_retry",
          providerActionId: `retry-target-${retryId}`,
          status: "issued",
          payload: { issueId: s.issueId },
        },
      ]);
      await db.$client.unsafe("analyze chat_actions");

      let replyState: Awaited<ReturnType<typeof githubRunReplyState>> | undefined;
      const replyQueries = await captureSelects(async () => {
        replyState = await githubRunReplyState(db, {
          companyId: s.companyId,
          endpointId: s.endpointId,
          issueId: s.issueId,
          runId,
        });
      });
      expect(replyState).toBe("unsettled");
      expect(replyQueries).toHaveLength(1);
      const replyPlan = await explainChatActions(replyQueries[0]!.sql, replyQueries[0]!.params);
      expect(replyPlan.seqScans).toEqual([]);
      expect(replyPlan.indexScans.some((scan) => scan.endsWith(":chat_actions_github_run_publications_idx"))).toBe(true);

      await db.update(chatActions)
        .set({ status: "processed", result: { id: "c-target", url: "https://github.com/o/r/pull/1#issuecomment-target" } })
        .where(eq(chatActions.id, pubId));
      await expect(githubRunReplyState(db, {
        companyId: s.companyId,
        endpointId: s.endpointId,
        issueId: s.issueId,
        runId,
      })).resolves.toBe("confirmed");

      let ingressNext: number | null = null;
      const scheduledKinds = Object.keys(CHAT_ACTION_QUEUES) as ScheduledChatAction[];
      const workQueries = await captureSelects(async () => {
        for (const kind of scheduledKinds) {
          const at = await nextChatActionAt(db, kind);
          if (kind === "github_webhook_ingress") ingressNext = at;
        }
      });
      expect(ingressNext).toBe(0);
      expect(workQueries).toHaveLength(scheduledKinds.length);
      for (const query of workQueries) {
        const plan = await explainChatActions(query.sql, query.params);
        expect(plan.seqScans).toEqual([]);
        expect(plan.indexScans.some((scan) => scan.endsWith(":chat_actions_pending_work_idx"))).toBe(true);
      }

      const noProviderFetch: typeof fetch = async () => {
        throw new Error("unexpected provider call");
      };
      const githubReviewQueries = await captureSelects(async () => {
        const reviews = githubChatReviewService(db, noProviderFetch);
        await reviews.nextPendingAt();
        await reviews.processPending();
      });
      expect(githubReviewQueries).toHaveLength(2);
      for (const query of githubReviewQueries) {
        const plan = await explainChatActions(query.sql, query.params);
        expect(plan.seqScans).toEqual([]);
        expect(plan.indexScans.some((scan) => scan.endsWith(":chat_actions_pending_work_idx"))).toBe(true);
      }

      const githubResponseQueries = await captureSelects(async () => {
        await githubResponseCommentService(db, noProviderFetch).processPending();
      });
      expect(githubResponseQueries.length).toBeGreaterThanOrEqual(1);
      const pendingResponsePlan = await explainChatActions(githubResponseQueries[0]!.sql, githubResponseQueries[0]!.params);
      expect(pendingResponsePlan.seqScans).toEqual([]);
      expect(pendingResponsePlan.indexScans.some((scan) => scan.endsWith(":chat_actions_pending_work_idx"))).toBe(true);

      const voiceDispatchSql = db
        .select({ id: chatActions.id })
        .from(chatActions)
        .where(and(eq(chatActions.kind, "speko_voice_reply_push"), eq(chatActions.status, "dispatching")))
        .orderBy(asc(chatActions.id))
        .limit(100)
        .toSQL();
      const voiceDispatchPlan = await explainChatActions(voiceDispatchSql.sql, voiceDispatchSql.params);
      expect(voiceDispatchPlan.seqScans).toEqual([]);
      expect(voiceDispatchPlan.indexScans.some((scan) => scan.endsWith(":chat_actions_pending_work_idx"))).toBe(true);

      const dueIngressQuery = db
        .select({ id: chatActions.id })
        .from(chatActions)
        .where(dueChatAction("github_webhook_ingress", Date.now()))
        .orderBy(asc(chatActions.createdAt))
        .limit(25);
      const dueIngressRows = await dueIngressQuery;
      expect(dueIngressRows.map((row) => row.id)).toContain(ingressId);
      const dueIngressSql = dueIngressQuery.toSQL();
      const dueIngressPlan = await explainChatActions(dueIngressSql.sql, dueIngressSql.params);
      expect(dueIngressPlan.seqScans).toEqual([]);
      expect(dueIngressPlan.indexScans.some((scan) => scan.endsWith(":chat_actions_pending_work_idx"))).toBe(true);

      const dueRetryQuery = db
        .select({ id: chatActions.id })
        .from(chatActions)
        .where(dueChatAction("failed_run_retry", Date.now()))
        .orderBy(asc(chatActions.createdAt), asc(chatActions.id))
        .limit(20);
      const dueRetryRows = await dueRetryQuery;
      expect(dueRetryRows.map((row) => row.id)).toContain(retryId);
      const dueRetrySql = dueRetryQuery.toSQL();
      const dueRetryPlan = await explainChatActions(dueRetrySql.sql, dueRetrySql.params);
      expect(dueRetryPlan.seqScans).toEqual([]);
      expect(dueRetryPlan.indexScans.some((scan) => scan.endsWith(":chat_actions_pending_work_idx"))).toBe(true);
    } finally {
      await db.delete(chatActions).where(eq(chatActions.companyId, s.companyId));
    }
  });

  it("uses chat_actions partial indexes under force_generic_plan for GitHub work sweeps and failed-run retry", async () => {
    const s = await seed();
    const deliveryId = randomUUID();
    const terminalId = randomUUID();
    const ackId = randomUUID();
    const reviewCheckId = randomUUID();
    const sourceWakeId = randomUUID();
    const newerWakeId = randomUUID();
    const earlier = new Date(Date.now() - 10_000);

    const sqlLiteral = (value: unknown, type: string) => {
      if (value === null || value === undefined) return `NULL::${type}`;
      if (typeof value === "number") return `${value}::${type}`;
      const str = value instanceof Date ? value.toISOString() : String(value);
      return `'${str.replace(/'/g, "''")}'::${type}`;
    };

    const explainGenericChatActions = async (querySql: string, params: unknown[], paramTypes: string[]) => {
      const stmtName = `stmt_${randomUUID().replace(/-/g, "_")}`;
      const typesClause = paramTypes.length > 0 ? `(${paramTypes.join(", ")})` : "";
      const argsClause = params.length > 0
        ? `(${params.map((p, i) => sqlLiteral(p, paramTypes[i]!)).join(", ")})`
        : "";
      const [row] = await db.$client.begin(async (tx) => {
        await tx.unsafe("SET LOCAL plan_cache_mode = force_generic_plan");
        await tx.unsafe(`PREPARE ${stmtName} ${typesClause} AS ${querySql}`);
        const plan = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE ${stmtName}${argsClause}`);
        await tx.unsafe(`DEALLOCATE ${stmtName}`);
        return plan;
      });
      const scans: string[] = [];
      const walk = (node: Record<string, unknown>) => {
        if (node["Relation Name"] === "chat_actions") {
          scans.push(`${String(node["Node Type"] ?? "")}:${String(node["Index Name"] ?? "")}`);
        }
        for (const child of (node.Plans as Array<Record<string, unknown>> | undefined) ?? []) walk(child);
      };
      walk((row!["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan);
      return scans;
    };

    const captureSelects = async (fn: () => Promise<void>) => {
      const captured: Array<{ sql: string; params: unknown[] }> = [];
      const previousDebug = db.$client.options.debug;
      db.$client.options.debug = (_conn: number, text: string, params: unknown[]) => {
        if (/^select\b/i.test(text.trim()) && text.includes('"chat_actions"')) {
          captured.push({ sql: text, params: [...params] });
        }
      };
      try {
        await fn();
      } finally {
        db.$client.options.debug = previousDebug;
      }
      return captured;
    };

    try {
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, s.issueId));
      await db.insert(chatDeliveries).values({
        id: deliveryId,
        companyId: s.companyId,
        endpointId: s.endpointId,
        conversationId: s.conversationId,
        providerEventId: `evt-${deliveryId}`,
        deduplicationKey: `dedupe-${deliveryId}`,
        eventKind: "message",
        normalizedEvent: {},
        state: "processed",
      });
      await db.$client.unsafe(
        `insert into chat_actions (company_id, endpoint_id, kind, provider_action_id, status, payload, result)
         select $1::uuid, $2::uuid,
           case when g % 3 = 0 then 'github_response_comment' when g % 3 = 1 then 'inbound_wakeup' else 'github_review_check' end,
           'generic-noise-' || g, 'processed',
           jsonb_build_object('issueId', gen_random_uuid()::text, 'body', repeat('x', 200)),
           jsonb_build_object('final', true)
         from generate_series(1, 5000) g`,
        [s.companyId, s.endpointId],
      );
      await db.insert(chatActions).values([
        {
          id: terminalId,
          companyId: s.companyId,
          endpointId: s.endpointId,
          deliveryId,
          conversationId: s.conversationId,
          kind: "github_response_comment",
          providerActionId: `terminal-${terminalId}`,
          status: "processed",
          payload: {},
          result: { final: false },
        },
        {
          id: ackId,
          companyId: s.companyId,
          endpointId: s.endpointId,
          deliveryId,
          conversationId: s.conversationId,
          kind: "github_response_comment",
          providerActionId: `ack-${ackId}`,
          status: "received",
          payload: {},
          result: { final: false },
        },
        {
          id: reviewCheckId,
          companyId: s.companyId,
          endpointId: s.endpointId,
          kind: "github_review_check",
          providerActionId: `check-${reviewCheckId}`,
          status: "failed",
          payload: { event: { repositoryId: "repo-1", pullNumber: 1 } },
          result: { retryable: true, retryAt: new Date(Date.now() + 60_000).toISOString() },
        },
        {
          id: sourceWakeId,
          companyId: s.companyId,
          endpointId: s.endpointId,
          conversationId: s.conversationId,
          kind: "inbound_wakeup",
          providerActionId: `inbound-${sourceWakeId}`,
          status: "processed",
          payload: { issueId: s.issueId, agentId: s.agentId },
          createdAt: earlier,
        },
        {
          id: newerWakeId,
          companyId: s.companyId,
          endpointId: s.endpointId,
          conversationId: s.conversationId,
          kind: "inbound_wakeup",
          providerActionId: `inbound-${newerWakeId}`,
          status: "processed",
          payload: { issueId: s.issueId, agentId: s.agentId },
          createdAt: new Date(),
        },
      ]);
      await s.admit(sourceWakeId, "completed");
      await s.admit(newerWakeId, "queued");
      await db.$client.unsafe("analyze chat_actions, chat_conversations, chat_deliveries, agent_wakeup_requests, issues");

      const runRegisteredSweep = async (
        register: (coordinator: never) => void,
      ) => {
        let task: { run: (signal: AbortSignal) => Promise<unknown> } | undefined;
        register({
          register: (_queue: unknown, registered: { run: (signal: AbortSignal) => Promise<unknown> }) => {
            task = registered;
          },
        } as never);
        expect(task).toBeDefined();
        return captureSelects(async () => {
          await task!.run(new AbortController().signal);
        });
      };

      const terminalQueries = await runRegisteredSweep((coordinator) =>
        registerGitHubTerminalResponseWork(db, coordinator, async () => {}, () => true),
      );
      expect(terminalQueries.length).toBeGreaterThanOrEqual(1);
      const terminalQuery = terminalQueries[0]!;
      const terminalScans = await explainGenericChatActions(
        terminalQuery.sql,
        terminalQuery.params,
        terminalQuery.params.map((p) => (typeof p === "number" ? "int" : "text")),
      );
      expect(
        terminalScans.some(
          (scan) =>
            scan === "Index Scan:chat_actions_github_terminal_work_idx" ||
            scan === "Index Scan:chat_actions_github_terminal_company_work_idx",
        ),
      ).toBe(true);
      expect(terminalScans.some((scan) => scan.startsWith("Seq Scan") || scan.endsWith(":chat_actions_provider_action_uq"))).toBe(false);

      const ackQueries = await runRegisteredSweep((coordinator) =>
        registerGitHubAcknowledgementWork(db, coordinator, async () => {}, () => true),
      );
      expect(ackQueries.length).toBeGreaterThanOrEqual(1);
      const ackQuery = ackQueries[0]!;
      const ackScans = await explainGenericChatActions(
        ackQuery.sql,
        ackQuery.params,
        ackQuery.params.map((p) => (typeof p === "number" ? "int" : "text")),
      );
      expect(
        ackScans.some(
          (scan) =>
            scan === "Index Scan:chat_actions_github_ack_work_idx" ||
            scan === "Index Scan:chat_actions_github_ack_company_work_idx",
        ),
      ).toBe(true);
      expect(ackScans.some((scan) => scan.startsWith("Seq Scan"))).toBe(false);

      const reviewCheckQueries = await runRegisteredSweep((coordinator) =>
        registerGitHubReviewCheckWork(db, coordinator, async () => {}, () => true),
      );
      expect(reviewCheckQueries.length).toBeGreaterThanOrEqual(1);
      const reviewCheckQuery = reviewCheckQueries[0]!;
      const reviewCheckScans = await explainGenericChatActions(
        reviewCheckQuery.sql,
        reviewCheckQuery.params,
        reviewCheckQuery.params.map((p) => (typeof p === "number" ? "int" : "text")),
      );
      expect(
        reviewCheckScans.some(
          (scan) =>
            scan === "Index Scan:chat_actions_github_check_work_idx" ||
            scan === "Index Scan:chat_actions_github_check_company_work_idx",
        ),
      ).toBe(true);
      expect(reviewCheckScans.some((scan) => scan.startsWith("Seq Scan"))).toBe(false);

      const newerQuery = newerAdmittedInboundWakeupQuery(db, {
        companyId: s.companyId,
        issueId: s.issueId,
        conversationId: s.conversationId,
        sourceActionIds: [sourceWakeId],
        newestSource: earlier,
      });
      const newerRows = await newerQuery;
      expect(newerRows.map((row) => row.id)).toEqual([newerWakeId]);
      const newerSql = newerQuery.toSQL();
      const newerScans = await explainGenericChatActions(
        newerSql.sql,
        newerSql.params,
        ["uuid", "text", "uuid", "uuid", "timestamptz", "text", "int"],
      );
      expect(newerScans.some((scan) => scan.endsWith(":chat_actions_company_issue_kind_idx"))).toBe(true);
      expect(newerScans.some((scan) => scan.startsWith("Seq Scan"))).toBe(false);
    } finally {
      await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, s.companyId));
      await db.delete(chatActions).where(eq(chatActions.companyId, s.companyId));
      await db.delete(chatDeliveries).where(eq(chatDeliveries.companyId, s.companyId));
    }
  });
});
