import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import express from "express";
import request from "supertest";
import { expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  costEvents,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";
import {
  describeEmbeddedPostgres,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
  type BoardActor,
} from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("chat prefix bootstrap performance & Server-Timing", () => {
  const ctx = useEmbeddedPostgres("paperclip-chat-prefix-bootstrap-perf-");

  function app(actor: BoardActor | Express.Request["actor"]) {
    const result = express();
    result.use(express.json());
    result.use((req, _res, next) => {
      req.actor = actor as Express.Request["actor"];
      next();
    });
    result.use("/api", issueRoutes(ctx.db, {} as never));
    result.use(errorHandler);
    return result;
  }

  it("emits compact Server-Timing, skips TOASTed agent configs, collapses serial waves, and preserves single-bootstrap parity on heavy conversations", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Profile Co");
    await ctx.db
      .insert(authUsers)
      .values({
        id: f.userId,
        name: "Owner User",
        email: `${f.userId}@example.test`,
        emailVerified: true,
        createdAt: new Date("2026-10-01T00:00:00.000Z"),
        updatedAt: new Date("2026-10-01T00:00:00.000Z"),
      })
      .onConflictDoNothing();

    const [companyRow] = (await ctx.db.execute<{ issue_prefix: string }>(
      `select issue_prefix from companies where id = '${f.companyId}'` as never,
    )) as unknown as Array<{ issue_prefix: string }>;

    const bigBlob = "x".repeat(40_000);
    const [agent] = await ctx.db
      .insert(agents)
      .values({
        companyId: f.companyId,
        name: "Codie",
        role: "engineer",
        adapterType: "process",
        adapterConfig: { huge: bigBlob, nested: { secret: "must-not-leak", a: bigBlob } },
        runtimeConfig: { huge: bigBlob, privateNote: "must-not-leak-runtime" },
      })
      .returning();

    const conversationId = randomUUID();
    await ctx.db.insert(issues).values({
      id: conversationId,
      companyId: f.companyId,
      identifier: `${companyRow!.issue_prefix}-1`,
      issueNumber: 1,
      title: "Chat with Codie",
      status: "in_review",
      assigneeAgentId: agent!.id,
      conversationAgentId: agent!.id,
      conversationUserId: f.userId,
      conversationState: "waiting",
    });

    const baseTime = new Date("2026-11-01T00:00:00.000Z").getTime();
    const commentRows: Array<typeof issueComments.$inferInsert> = [];
    for (let i = 0; i < 350; i++) {
      const isUser = i % 2 === 0;
      commentRows.push({
        id: randomUUID(),
        companyId: f.companyId,
        issueId: conversationId,
        authorUserId: isUser ? f.userId : null,
        authorAgentId: isUser ? null : agent!.id,
        authorType: isUser ? "user" : "agent",
        body: `Comment #${i} ` + (i > 320 ? "y".repeat(4000) : "short"),
        createdAt: new Date(baseTime + i * 60_000),
        updatedAt: new Date(baseTime + i * 60_000),
      });
    }
    await ctx.db.insert(issueComments).values(commentRows);

    const runIds: string[] = [];
    const runRows: Array<typeof heartbeatRuns.$inferInsert> = [];
    for (let i = 0; i < 20; i++) {
      const runId = randomUUID();
      runIds.push(runId);
      runRows.push({
        id: runId,
        companyId: f.companyId,
        agentId: agent!.id,
        issueId: conversationId,
        nativeIssueId: conversationId,
        invocationSource: "assignment",
        status: "succeeded",
        contextSnapshot: { issueId: conversationId, huge: bigBlob },
        resultJson: { summary: "done", huge: bigBlob },
        createdAt: new Date(baseTime + (300 + i) * 60_000),
        updatedAt: new Date(baseTime + (300 + i) * 60_000),
      });
    }
    await ctx.db.insert(heartbeatRuns).values(runRows);

    const activityRows: Array<typeof activityLog.$inferInsert> = [];
    for (let i = 0; i < 3200; i++) {
      const comment = commentRows[i % commentRows.length]!;
      activityRows.push({
        companyId: f.companyId,
        actorType: i % 2 === 0 ? "user" : "agent",
        actorId: i % 2 === 0 ? f.userId : agent!.id,
        action: i < 350 ? "issue.comment_added" : "issue.updated",
        entityType: "issue",
        entityId: conversationId,
        runId: runIds[i % runIds.length]!,
        details: i < 350 ? { commentId: comment.id, snippet: "z".repeat(200) } : { field: "status", step: i },
        createdAt: new Date(baseTime + i * 10_000),
      });
    }
    for (let i = 0; i < activityRows.length; i += 500) {
      await ctx.db.insert(activityLog).values(activityRows.slice(i, i + 500));
    }

    const costRows: Array<typeof costEvents.$inferInsert> = [];
    for (let i = 0; i < 200; i++) {
      costRows.push({
        companyId: f.companyId,
        agentId: agent!.id,
        issueId: conversationId,
        provider: "anthropic",
        model: "claude",
        inputTokens: 1000,
        outputTokens: 500,
        costCents: 10,
        occurredAt: new Date(),
      });
    }
    await ctx.db.insert(costEvents).values(costRows);
    await ctx.db.execute("ANALYZE" as never);

    const server = app(f.actor);
    // Warmup
    await request(server)
      .get(`/api/companies/by-prefix/${companyRow!.issue_prefix}/chats/codie/bootstrap`)
      .expect(200);

    const client = (ctx.db as unknown as {
      $client: { options: { debug?: (conn: number, query: string, params: unknown[]) => void } };
    }).$client;
    const prevDebug = client.options.debug;
    const queries: Array<{ idx: number; tMs: number; sql: string }> = [];
    const t0 = performance.now();
    client.options.debug = (_conn, query) => {
      queries.push({ idx: queries.length + 1, tMs: +(performance.now() - t0).toFixed(2), sql: query });
    };
    const res = await request(server)
      .get(`/api/companies/by-prefix/${companyRow!.issue_prefix}/chats/codie/bootstrap`)
      .expect(200);
    const totalMs = +(performance.now() - t0).toFixed(2);
    client.options.debug = prevDebug;

    // 1. Exact parity with GET /api/issues/:id/chat-bootstrap
    const singleBootstrap = await request(server)
      .get(`/api/issues/${conversationId}/chat-bootstrap`)
      .expect(200);
    expect(res.body.bootstrap).toEqual(singleBootstrap.body);

    // 2. Redaction and restricted agent shape
    expect(res.body.agent.adapterConfig).toEqual({});
    expect(res.body.agent.runtimeConfig).toEqual({});
    expect(JSON.stringify(res.body)).not.toContain("must-not-leak");
    expect(JSON.stringify(res.body)).not.toContain("must-not-leak-runtime");

    // 3. Compact Server-Timing header on both prefix bootstrap and single-issue bootstrap
    const prefixTiming = res.headers["server-timing"] ?? "";
    expect(prefixTiming).toMatch(/^paperclip_chat_boot;dur=\d+\.\d+, /);
    expect(prefixTiming).toContain("cb_company;dur=");
    expect(prefixTiming).toContain("cb_resolve;dur=");
    expect(prefixTiming).toContain("cb_agent;dur=");
    expect(prefixTiming).toContain("cb_comments;dur=");
    expect(prefixTiming).toContain("cb_activity;dur=");
    expect(prefixTiming).toContain("cb_runs;dur=");
    expect(prefixTiming.length).toBeLessThan(320);
    // No raw identifiers or prefixes leaked in Server-Timing
    expect(prefixTiming).not.toContain(companyRow!.issue_prefix);
    expect(prefixTiming).not.toContain("codie");
    expect(prefixTiming).not.toContain(conversationId);

    const singleTiming = singleBootstrap.headers["server-timing"] ?? "";
    expect(singleTiming).toMatch(/^paperclip_chat_boot;dur=\d+\.\d+, /);
    expect(singleTiming).toContain("cb_comments;dur=");
    expect(singleTiming.length).toBeLessThan(320);

    // 4. SQL hygiene & query-count regression guards:
    // - No redundant re-SELECT of `issues` by id (resolved once in conversation lookup)
    const redundantIssueSelects = queries.filter((q) => /\bfrom "issues"\s+where "issues"\."id"\s*=/i.test(q.sql));
    expect(redundantIssueSelects).toHaveLength(0);

    // - Restricted agent lookup never selects adapter_config or runtime_config columns
    const agentSelects = queries.filter((q) => /\bfrom "agents"\s+where "agents"\."id"\s*=/i.test(q.sql));
    expect(agentSelects).toHaveLength(1);
    expect(agentSelects[0]!.sql).not.toMatch(/"adapter_config"/i);
    expect(agentSelects[0]!.sql).not.toMatch(/"runtime_config"/i);

    // - Genuine human user comments skip separate auth_users lookup and derived-attribution run scan
    const standaloneUserLookups = queries.filter((q) => /^select "id" from "user" where/i.test(q.sql.trim()));
    expect(standaloneUserLookups).toHaveLength(0);
    const derivedAttrScans = queries.filter((q) => /matched_attr\.target_issue_id/i.test(q.sql));
    expect(derivedAttrScans).toHaveLength(0);

    // - Activity actor names are joined in one query (no follow-up agents/users actor-name queries)
    const actorNameAgentLookups = queries.filter((q) => /^select "id", "company_id", "name" from "agents"/i.test(q.sql.trim()));
    expect(actorNameAgentLookups).toHaveLength(0);
    const actorNameUserLookups = queries.filter((q) => /^select "id", "name" from "user"/i.test(q.sql.trim()));
    expect(actorNameUserLookups).toHaveLength(0);

    // - Input facts query uses min_created_at_iso floor
    const inputFactsQueries = queries.filter((q) => /min_created_at_iso/i.test(q.sql));
    expect(inputFactsQueries).toHaveLength(1);

    // - Total SQL count stays bounded (was 26+ before optimization, now <= 21)
    expect(queries.length).toBeLessThanOrEqual(21);

    process.stdout.write(
      `[chat-prefix-bootstrap-perf] totalMs=${totalMs} queries=${queries.length} serverTiming=${prefixTiming}\n`,
    );
  });
});
