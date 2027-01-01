import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issueComments,
  issueReadStates,
  issues,
} from "@paperclipai/db";
import {
  recoveryPostgresSupport as support,
  startRecoveryPostgres,
} from "./helpers/recovery-postgres.js";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { withConversationReadState } from "../services/agent-chat-read-state.js";

interface CapturedQuery {
  seq: number;
  sql: string;
  params: unknown[];
  startMs: number;
  endMs: number;
  durationMs: number;
}

function instrumentDbClient(rawSql: any) {
  let capturing = false;
  let seq = 0;
  let captured: CapturedQuery[] = [];
  const origUnsafe = rawSql.unsafe.bind(rawSql);

  rawSql.unsafe = (query: string, params?: unknown[], options?: unknown) => {
    const startMs = performance.now();
    const res = origUnsafe(query, params, options);
    if (!capturing) return res;
    const mySeq = ++seq;
    const origThen = res.then.bind(res);
    res.then = (onFulfilled: any, onRejected: any) =>
      origThen(
        (val: any) => {
          const endMs = performance.now();
          captured.push({
            seq: mySeq,
            sql: query,
            params: Array.isArray(params) ? params : [],
            startMs,
            endMs,
            durationMs: endMs - startMs,
          });
          return onFulfilled ? onFulfilled(val) : val;
        },
        (err: any) => {
          const endMs = performance.now();
          captured.push({
            seq: mySeq,
            sql: query,
            params: Array.isArray(params) ? params : [],
            startMs,
            endMs,
            durationMs: endMs - startMs,
          });
          if (onRejected) return onRejected(err);
          throw err;
        },
      );
    return res;
  };

  return {
    start() {
      captured = [];
      seq = 0;
      capturing = true;
    },
    stop() {
      capturing = false;
      return captured;
    },
  };
}

function countWaves(queries: CapturedQuery[]): number {
  if (queries.length === 0) return 0;
  const sorted = [...queries].sort((a, b) => a.startMs - b.startMs);
  let waves = 1;
  let waveEnd = sorted[0]!.endMs;
  for (let i = 1; i < sorted.length; i++) {
    const q = sorted[i]!;
    if (q.startMs >= waveEnd - 0.05) {
      waves++;
      waveEnd = q.endMs;
    } else if (q.endMs > waveEnd) {
      waveEnd = q.endMs;
    }
  }
  return waves;
}

async function explainGeneric(rawSql: any, query: CapturedQuery): Promise<string[]> {
  return rawSql.begin(async (tx: any) => {
    await tx.unsafe("SET LOCAL plan_cache_mode = force_generic_plan");
    const rows = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS) ${query.sql}`, query.params);
    return rows.map((row: any) => String(row["QUERY PLAN"]));
  });
}

(support.supported ? describe : describe.skip)("agent chats fast path", () => {
  let database: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let rawSql: any;
  let instrumented: ReturnType<typeof instrumentDbClient>;
  let db: ReturnType<typeof createDb>;
  let activeActor: Record<string, unknown>;
  let app: express.Express;
  const companyId = randomUUID();
  const userId = "user-member-1";
  const otherUserId = "user-member-2";
  const nonMemberUserId = "user-non-member";
  const codieId = randomUUID();
  const codieChatId = randomUUID();
  const unreadAgentId = randomUUID();
  const unreadChatId = randomUUID();
  const terminatedAgentId = randomUUID();
  const freshAgentId = randomUUID();
  const unicodeIrisAgentId = randomUUID();
  const unicodeKelvinAgentId = randomUUID();
  const privateAgentId = randomUUID();
  const privateChatId = randomUUID();
  const otherAgentIds: string[] = [];

  beforeAll(async () => {
    database = await startRecoveryPostgres("paperclip-agent-chats-fast-path-");
    db = createDb(database.connectionString);
    rawSql = db.$client;
    instrumented = instrumentDbClient(rawSql);

    await db.insert(authUsers).values([
      { id: userId, name: "Member One", email: "member1@paperclip.test", createdAt: new Date(), updatedAt: new Date() },
      { id: otherUserId, name: "Member Two", email: "member2@paperclip.test", createdAt: new Date(), updatedAt: new Date() },
      { id: nonMemberUserId, name: "Outsider", email: "outsider@paperclip.test", createdAt: new Date(), updatedAt: new Date() },
    ]);

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip Staging Sim",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "member", status: "active" },
      { companyId, principalType: "user", principalId: otherUserId, membershipRole: "member", status: "active" },
    ]);
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: userId, membershipRole: "member", grantedByUserId: null });
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: otherUserId, membershipRole: "member", grantedByUserId: null });

    const bigConfig = {
      promptTemplate: "x".repeat(4000),
      instructions: "y".repeat(4000),
      env: { FOO: "bar", BAZ: "qux" },
    };
    const agentRows: Array<typeof agents.$inferInsert> = [
      {
        id: codieId,
        companyId,
        name: "Codie",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: bigConfig,
        runtimeConfig: { heartbeat: { enabled: true } },
      },
      {
        id: unreadAgentId,
        companyId,
        name: "Unread Bot",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: bigConfig,
        runtimeConfig: { heartbeat: { enabled: true } },
      },
      {
        id: terminatedAgentId,
        companyId,
        name: "Retired Bot",
        role: "engineer",
        status: "terminated",
        adapterType: "process",
        adapterConfig: bigConfig,
        runtimeConfig: { heartbeat: { enabled: true } },
      },
      {
        id: freshAgentId,
        companyId,
        name: "Fresh Bot",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: bigConfig,
        runtimeConfig: { heartbeat: { enabled: true } },
      },
      {
        id: unicodeIrisAgentId,
        companyId,
        name: "\u0130ris",
        role: "engineer",
        status: "idle",
        adapterType: "process",
      },
      {
        id: unicodeKelvinAgentId,
        companyId,
        name: "\u212aelvin",
        role: "engineer",
        status: "idle",
        adapterType: "process",
      },
      {
        id: privateAgentId,
        companyId,
        name: "Private Bot",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: bigConfig,
        runtimeConfig: { heartbeat: { enabled: true } },
      },
      {
        id: randomUUID(),
        companyId,
        name: "Twin Bot",
        role: "engineer",
        status: "idle",
        adapterType: "process",
      },
      {
        id: randomUUID(),
        companyId,
        name: "Twin-Bot",
        role: "engineer",
        status: "idle",
        adapterType: "process",
      },
    ];
    for (let i = 0; i < 55; i++) {
      const id = randomUUID();
      otherAgentIds.push(id);
      agentRows.push({
        id,
        companyId,
        name: `Agent ${i + 1}`,
        role: "engineer",
        status: i < 48 ? "idle" : "terminated",
        adapterType: "process",
        adapterConfig: bigConfig,
        runtimeConfig: { heartbeat: { enabled: true } },
      });
    }
    await db.insert(agents).values(agentRows);

    const now = Date.now();
    const chatIssueIds: string[] = [codieChatId, unreadChatId];
    const chatRows: Array<typeof issues.$inferInsert> = [
      {
        id: codieChatId,
        companyId,
        title: "Chat with Codie",
        status: "in_review",
        scope: "chat",
        visibility: "open",
        assigneeAgentId: codieId,
        conversationAgentId: codieId,
        conversationUserId: userId,
        conversationState: "waiting",
        createdByUserId: userId,
        issueNumber: 1,
        identifier: "PAP-1",
        updatedAt: new Date(now - 1000),
      },
      {
        id: unreadChatId,
        companyId,
        title: "Chat with Unread Bot",
        status: "in_review",
        scope: "chat",
        visibility: "open",
        assigneeAgentId: unreadAgentId,
        conversationAgentId: unreadAgentId,
        conversationUserId: userId,
        conversationState: "waiting",
        createdByUserId: userId,
        issueNumber: 2,
        identifier: "PAP-2",
        updatedAt: new Date(now - 2000),
      },
      {
        id: privateChatId,
        companyId,
        title: "Chat with Private Bot",
        status: "in_review",
        scope: "chat",
        visibility: "private",
        assigneeAgentId: privateAgentId,
        conversationAgentId: privateAgentId,
        conversationUserId: userId,
        conversationState: "waiting",
        createdByUserId: otherUserId,
        issueNumber: 3,
        identifier: "PAP-3",
        updatedAt: new Date(now - 3000),
      },
    ];
    for (let i = 0; i < 18; i++) {
      const id = randomUUID();
      chatIssueIds.push(id);
      chatRows.push({
        id,
        companyId,
        title: `Chat with Agent ${i + 1}`,
        status: "in_review",
        scope: "chat",
        visibility: "open",
        assigneeAgentId: otherAgentIds[i]!,
        conversationAgentId: otherAgentIds[i]!,
        conversationUserId: userId,
        conversationState: "waiting",
        createdByUserId: userId,
        issueNumber: i + 4,
        identifier: `PAP-${i + 4}`,
        updatedAt: new Date(now - (i + 4) * 60_000),
      });
    }
    for (let i = 0; i < 10; i++) {
      chatRows.push({
        id: randomUUID(),
        companyId,
        title: `Other user chat ${i + 1}`,
        status: "in_review",
        scope: "chat",
        visibility: "open",
        assigneeAgentId: otherAgentIds[i]!,
        conversationAgentId: otherAgentIds[i]!,
        conversationUserId: otherUserId,
        conversationState: "waiting",
        createdByUserId: otherUserId,
        issueNumber: 40 + i,
        identifier: `PAP-${40 + i}`,
        updatedAt: new Date(now - (i + 2) * 60_000),
      });
    }
    await db.insert(issues).values(chatRows);

    await rawSql`
      INSERT INTO issues (
        id, company_id, title, status, scope, visibility, priority,
        assignee_agent_id, created_by_user_id, issue_number, identifier, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'Task ' || g,
        CASE WHEN g % 5 = 0 THEN 'in_progress' WHEN g % 3 = 0 THEN 'todo' ELSE 'done' END,
        'board',
        'open',
        'medium',
        ${codieId}::uuid,
        ${userId},
        100 + g,
        'PAP-' || (100 + g),
        now() - (g || ' minutes')::interval,
        now() - (g || ' minutes')::interval
      FROM generate_series(1, 15000) AS g
    `;

    await rawSql`
      INSERT INTO issue_comments (
        id, company_id, issue_id, author_agent_id, author_user_id, author_type, origin, body, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${codieChatId}::uuid,
        CASE WHEN g % 2 = 0 THEN ${codieId}::uuid ELSE NULL END,
        CASE WHEN g % 2 = 1 THEN ${userId} ELSE NULL END,
        CASE WHEN g % 2 = 0 THEN 'agent' ELSE 'user' END,
        'comment',
        repeat('hello world ', 30) || g,
        now() - ((600 - g) || ' seconds')::interval,
        now() - ((600 - g) || ' seconds')::interval
      FROM generate_series(1, 500) AS g
    `;

    await rawSql`
      INSERT INTO issue_comments (
        id, company_id, issue_id, author_agent_id, author_user_id, author_type, origin, body, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${unreadChatId}::uuid,
        CASE WHEN g % 2 = 0 THEN ${unreadAgentId}::uuid ELSE NULL END,
        CASE WHEN g % 2 = 1 THEN ${userId} ELSE NULL END,
        CASE WHEN g % 2 = 0 THEN 'agent' ELSE 'user' END,
        'comment',
        repeat('unread history ', 20) || g,
        now() - ((600 - g) || ' seconds')::interval,
        now() - ((600 - g) || ' seconds')::interval
      FROM generate_series(1, 300) AS g
    `;

    const unreadBoundary = new Date(now - 30_000);
    await db.insert(issueComments).values([
      {
        companyId,
        issueId: unreadChatId,
        authorAgentId: unreadAgentId,
        authorType: "agent",
        origin: "comment",
        body: "unread 1",
        createdAt: new Date(now - 20_000),
        updatedAt: new Date(now - 20_000),
      },
      {
        companyId,
        issueId: unreadChatId,
        authorAgentId: unreadAgentId,
        authorType: "agent",
        origin: "comment",
        body: "unread 2",
        createdAt: new Date(now - 15_000),
        updatedAt: new Date(now - 15_000),
      },
      {
        companyId,
        issueId: unreadChatId,
        authorAgentId: unreadAgentId,
        authorType: "agent",
        origin: "comment",
        body: "unread 3",
        createdAt: new Date(now - 10_000),
        updatedAt: new Date(now - 10_000),
      },
      {
        companyId,
        issueId: unreadChatId,
        authorAgentId: unreadAgentId,
        authorType: "system",
        origin: "comment",
        body: "ignored system",
        createdAt: new Date(now - 5_000),
        updatedAt: new Date(now - 5_000),
      },
      {
        companyId,
        issueId: unreadChatId,
        authorAgentId: unreadAgentId,
        authorType: "agent",
        origin: "comment",
        presentation: { kind: "system_notice", tone: "neutral", detailsDefaultOpen: false },
        body: "ignored notice",
        createdAt: new Date(now - 4_000),
        updatedAt: new Date(now - 4_000),
      },
      {
        companyId,
        issueId: unreadChatId,
        authorAgentId: unreadAgentId,
        authorType: "agent",
        origin: "comment",
        deletedAt: new Date(now - 3_000),
        body: "ignored deleted",
        createdAt: new Date(now - 3_000),
        updatedAt: new Date(now - 3_000),
      },
    ]);

    for (let i = 2; i < chatIssueIds.length; i++) {
      const cid = chatIssueIds[i]!;
      const aid = otherAgentIds[i - 2]!;
      await rawSql`
        INSERT INTO issue_comments (
          id, company_id, issue_id, author_agent_id, author_user_id, author_type, origin, body, created_at, updated_at
        )
        SELECT
          gen_random_uuid(),
          ${companyId}::uuid,
          ${cid}::uuid,
          CASE WHEN g % 2 = 0 THEN ${aid}::uuid ELSE NULL END,
          CASE WHEN g % 2 = 1 THEN ${userId} ELSE NULL END,
          CASE WHEN g % 2 = 0 THEN 'agent' ELSE 'user' END,
          'comment',
          repeat('chat msg ', 15) || g,
          now() - ((100 - g) || ' seconds')::interval,
          now() - ((100 - g) || ' seconds')::interval
        FROM generate_series(1, 40) AS g
      `;
    }

    await db.insert(issueReadStates).values(
      chatIssueIds.map((issueId) => ({
        companyId,
        issueId,
        userId,
        lastReadAt: unreadBoundary,
      })),
    );

    await rawSql`ANALYZE`;

    activeActor = {
      type: "board",
      source: "session",
      userId,
      companyIds: [companyId],
      isInstanceAdmin: false,
    };

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = activeActor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
  }, 120_000);

  afterAll(async () => {
    await rawSql?.end({ timeout: 0 });
    await database?.cleanup();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    trace.disable();
    context.disable();
  });

  it("executes GET /chats/codie, GET /chats/:uuid, and GET /chats in 1 SQL query and 1 RTT wave with index-backed generic plans", async () => {
    activeActor = {
      type: "board",
      source: "session",
      userId,
      companyIds: [companyId],
      isInstanceAdmin: false,
    };

    await request(app).get(`/api/companies/${companyId}/chats/codie`).expect(200);
    await request(app).get(`/api/companies/${companyId}/chats`).expect(200);

    instrumented.start();
    const slugRes = await request(app).get(`/api/companies/${companyId}/chats/codie`).expect(200);
    const slugQueries = instrumented.stop();
    expect(slugQueries).toHaveLength(1);
    expect(countWaves(slugQueries)).toBe(1);
    expect(slugRes.body).toMatchObject({
      id: codieChatId,
      conversationAgentId: codieId,
      conversationUserId: userId,
      isUnreadForMe: false,
      unreadMessageCount: 0,
    });
    expect(typeof slugRes.body.lastExternalCommentAt).toBe("string");
    expect(typeof slugRes.body.myLastTouchAt).toBe("string");

    const slugPlan = (await explainGeneric(rawSql, slugQueries[0]!)).join("\n");
    expect(slugPlan).toContain("issues_direct_conversation_identity_idx");
    expect(slugPlan).toContain("Index Scan Backward using issue_comments_company_issue_created_at_idx");
    expect(slugPlan).not.toContain("Seq Scan on issues");
    expect(slugPlan).not.toContain("Seq Scan on issue_comments");
    expect(slugPlan).not.toContain("Bitmap Heap Scan on issue_comments");

    instrumented.start();
    const uuidRes = await request(app).get(`/api/companies/${companyId}/chats/${codieId}`).expect(200);
    const uuidQueries = instrumented.stop();
    expect(uuidQueries).toHaveLength(1);
    expect(countWaves(uuidQueries)).toBe(1);
    expect(uuidRes.body).toEqual(slugRes.body);

    const uuidPlan = (await explainGeneric(rawSql, uuidQueries[0]!)).join("\n");
    expect(uuidPlan).toContain("issues_direct_conversation_identity_idx");
    expect(uuidPlan).toContain("Index Scan Backward using issue_comments_company_issue_created_at_idx");
    expect(uuidPlan).not.toContain("cost_events");
    expect(uuidPlan).not.toContain("Seq Scan on issues");
    expect(uuidPlan).not.toContain("Seq Scan on issue_comments");

    instrumented.start();
    const unreadRes = await request(app).get(`/api/companies/${companyId}/chats/unread-bot`).expect(200);
    const unreadQueries = instrumented.stop();
    expect(unreadQueries).toHaveLength(1);
    expect(countWaves(unreadQueries)).toBe(1);
    expect(unreadRes.body).toMatchObject({
      id: unreadChatId,
      isUnreadForMe: true,
      unreadMessageCount: 3,
    });

    const unreadPlan = (await explainGeneric(rawSql, unreadQueries[0]!)).join("\n");
    expect(unreadPlan).toContain("Index Scan using issue_comments_company_issue_created_at_idx");
    expect(unreadPlan).not.toContain("Seq Scan on issue_comments");
    expect(unreadPlan).not.toContain("Bitmap Heap Scan on issue_comments");

    instrumented.start();
    const listRes = await request(app).get(`/api/companies/${companyId}/chats`).expect(200);
    const listQueries = instrumented.stop();
    expect(listQueries).toHaveLength(1);
    expect(countWaves(listQueries)).toBe(1);
    expect(listRes.body).toHaveLength(20);
    expect(listRes.body[0]).toEqual({ ...slugRes.body, conversationAgentStatus: "idle" });
    expect(listRes.body[1]).toEqual({ ...unreadRes.body, conversationAgentStatus: "idle" });
    expect(listRes.body.some((row: any) => row.id === privateChatId)).toBe(false);

    const listPlan = (await explainGeneric(rawSql, listQueries[0]!)).join("\n");
    expect(listPlan).toContain("issues_direct_conversation_identity_idx");
    expect(listPlan).toContain("Index Scan Backward using issue_comments_company_issue_created_at_idx");
    expect(listPlan).not.toContain("Seq Scan on issues");
    expect(listPlan).not.toContain("Seq Scan on issue_comments");
    expect(listPlan).not.toContain("Bitmap Heap Scan on issue_comments");

    const chatAgentId = listRes.body[0].conversationAgentId;
    await db.update(agents).set({ visibility: "private" }).where(eq(agents.id, chatAgentId));
    const privateList = await request(app).get(`/api/companies/${companyId}/chats`).expect(200);
    await db.update(agents).set({ visibility: "open" }).where(eq(agents.id, chatAgentId));
    expect(privateList.body[0]).toEqual({ ...slugRes.body, conversationAgentStatus: null });
    expect(privateList.body[1].conversationAgentStatus).toBe("idle");
  }, 60_000);

  it("preserves exact parity with withConversationReadState, slug edge cases, creation idempotency, and access control", async () => {
    activeActor = {
      type: "board",
      source: "session",
      userId,
      companyIds: [companyId],
      isInstanceAdmin: false,
    };

    const [directReadState] = await withConversationReadState(db, companyId, userId, [
      { id: unreadChatId },
    ]);
    expect(directReadState).toMatchObject({
      id: unreadChatId,
      isUnreadForMe: true,
      unreadMessageCount: 3,
    });
    expect(directReadState?.lastExternalCommentAt).toBeInstanceOf(Date);
    expect(directReadState?.myLastTouchAt).toBeInstanceOf(Date);

    await request(app).get(`/api/companies/${companyId}/chats/does-not-exist`).expect(404);
    await request(app).get(`/api/companies/${companyId}/chats/${randomUUID()}`).expect(404);
    await request(app).get(`/api/companies/${companyId}/chats/retired-bot`).expect(404);
    const retiredByUuid = await request(app)
      .get(`/api/companies/${companyId}/chats/${terminatedAgentId}`)
      .expect(200);
    expect(retiredByUuid.body).toBeNull();

    await request(app).get(`/api/companies/${companyId}/chats/twin-bot`).expect(409);

    const privateRes = await request(app)
      .get(`/api/companies/${companyId}/chats/private-bot`)
      .expect(404);
    expect(privateRes.body).toEqual({ error: "Issue not found" });

    const beforeCreate = await request(app)
      .get(`/api/companies/${companyId}/chats/fresh-bot`)
      .expect(200);
    expect(beforeCreate.body).toBeNull();

    const created = await request(app)
      .post(`/api/companies/${companyId}/chats/fresh-bot`)
      .send({})
      .expect(200);
    expect(created.body).toMatchObject({
      conversationAgentId: freshAgentId,
      conversationUserId: userId,
      isUnreadForMe: false,
      unreadMessageCount: 0,
      lastExternalCommentAt: null,
      myLastTouchAt: null,
    });

    const idempotent = await request(app)
      .post(`/api/companies/${companyId}/chats/fresh-bot`)
      .send({})
      .expect(200);
    expect(idempotent.body.id).toBe(created.body.id);

    const irisBefore = await request(app)
      .get(`/api/companies/${companyId}/chats/i-ris`)
      .expect(200);
    expect(irisBefore.body).toBeNull();
    const irisCreated = await request(app)
      .post(`/api/companies/${companyId}/chats/i-ris`)
      .send({})
      .expect(200);
    expect(irisCreated.body.conversationAgentId).toBe(unicodeIrisAgentId);
    const irisAfter = await request(app)
      .get(`/api/companies/${companyId}/chats/i-ris`)
      .expect(200);
    expect(irisAfter.body.id).toBe(irisCreated.body.id);

    const kelvinBefore = await request(app)
      .get(`/api/companies/${companyId}/chats/kelvin`)
      .expect(200);
    expect(kelvinBefore.body).toBeNull();

    activeActor = {
      type: "board",
      source: "mcp_oauth",
      userId,
      companyIds: [companyId],
      isInstanceAdmin: true,
    };
    const mcpPrivateRes = await request(app)
      .get(`/api/companies/${companyId}/chats/private-bot`)
      .expect(404);
    expect(mcpPrivateRes.body).toEqual({ error: "Issue not found" });

    activeActor = {
      type: "board",
      source: "session",
      userId,
      companyIds: [companyId],
      isInstanceAdmin: false,
    };

    const [createdRow] = await db
      .select({ id: issues.id })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.conversationAgentId, freshAgentId),
          eq(issues.conversationUserId, userId),
        ),
      );
    expect(createdRow?.id).toBe(created.body.id);

    activeActor = {
      type: "board",
      source: "session",
      userId: nonMemberUserId,
      companyIds: [companyId],
      isInstanceAdmin: false,
    };
    const outsiderList = await request(app).get(`/api/companies/${companyId}/chats`).expect(200);
    expect(outsiderList.body).toEqual([]);
    const outsiderGetMissing = await request(app)
      .get(`/api/companies/${companyId}/chats/codie`)
      .expect(200);
    expect(outsiderGetMissing.body).toBeNull();

    activeActor = {
      type: "agent",
      agentId: codieId,
      companyId,
    };
    await request(app).get(`/api/companies/${companyId}/chats`).expect(403);
    await request(app).get(`/api/companies/${companyId}/chats/codie`).expect(403);
  }, 60_000);

  it("emits compact Server-Timing and endpoint-gated foldable OTel spans on GET /chats, GET /chats?view=picker, and GET|POST /chats/:agentRef", async () => {
    activeActor = {
      type: "board",
      source: "session",
      userId,
      companyIds: [companyId],
      isInstanceAdmin: false,
    };

    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    const manager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(manager);
    trace.setGlobalTracerProvider(provider);

    try {
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
      const listRes = await request(app).get(`/api/companies/${companyId}/chats`).expect(200);
      const listHeader = String(listRes.headers["server-timing"] ?? "");
      expect(listHeader).toMatch(/^paperclip_agent_chat;dur=\d+\.\d+, /);
      expect(listHeader).toContain("agent_chat_scope;dur=");
      expect(listHeader).toContain("agent_chat_list;dur=");
      expect(listHeader).not.toContain(companyId);
      expect(exporter.getFinishedSpans()).toHaveLength(0);

      const pickerRes = await request(app)
        .get(`/api/companies/${companyId}/chats?view=picker&limit=5`)
        .expect(200);
      const pickerHeader = String(pickerRes.headers["server-timing"] ?? "");
      expect(pickerHeader).toMatch(/^paperclip_agent_chat;dur=\d+\.\d+, /);
      expect(pickerHeader).toContain("agent_chat_scope;dur=");
      expect(pickerHeader).toContain("agent_chat_list;dur=");

      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "otel-collector.internal:4318");
      const rootTracer = trace.getTracer("http.server.test");

      await rootTracer.startActiveSpan("GET /api/companies/:companyId/chats/:agentRef", async (httpSpan) => {
        const getRes = await request(app).get(`/api/companies/${companyId}/chats/codie`).expect(200);
        const getHeader = String(getRes.headers["server-timing"] ?? "");
        expect(getHeader).toMatch(/^paperclip_agent_chat;dur=\d+\.\d+, /);
        expect(getHeader).toContain("agent_chat_scope;dur=");
        expect(getHeader).toContain("agent_chat_resolve;dur=");
        httpSpan.end();
      });

      const getSpans = exporter.getFinishedSpans();
      const getByName = new Map(getSpans.map((span) => [span.name, span]));
      const getHttpSpan = getByName.get("GET /api/companies/:companyId/chats/:agentRef")!;
      const getRootSpan = getByName.get("agent_chat.read")!;
      const getScopeSpan = getByName.get("agent_chat.read.scope")!;
      const getResolveSpan = getByName.get("agent_chat.read.resolve")!;
      expect(getRootSpan.instrumentationScope.name).toBe("paperclip.agent-chat-read");
      expect(getRootSpan.parentSpanContext?.spanId).toBe(getHttpSpan.spanContext().spanId);
      expect(getScopeSpan.parentSpanContext?.spanId).toBe(getRootSpan.spanContext().spanId);
      expect(getResolveSpan.parentSpanContext?.spanId).toBe(getRootSpan.spanContext().spanId);
      expect(getRootSpan.attributes).toEqual({
        "agent_chat.kind": "get_by_ref",
        "agent_chat.created": false,
        "agent_chat.item_count": 1,
      });

      exporter.reset();
      const [newChatAgent] = await db
        .insert(agents)
        .values({
          companyId,
          name: "Telemetry Bot",
          role: "engineer",
          adapterType: "process",
          status: "idle",
        })
        .returning({ id: agents.id });

      await rootTracer.startActiveSpan("POST /api/companies/:companyId/chats/:agentRef", async (httpSpan) => {
        const postRes = await request(app)
          .post(`/api/companies/${companyId}/chats/${newChatAgent!.id}`)
          .expect(200);
        const postHeader = String(postRes.headers["server-timing"] ?? "");
        expect(postHeader).toMatch(/^paperclip_agent_chat;dur=\d+\.\d+, /);
        expect(postHeader).toContain("agent_chat_scope;dur=");
        expect(postHeader).toContain("agent_chat_resolve;dur=");
        expect(postHeader).toContain("agent_chat_create;dur=");
        expect(postHeader).toContain("agent_chat_read_state;dur=");
        httpSpan.end();
      });

      const postSpans = exporter.getFinishedSpans();
      const postByName = new Map(postSpans.map((span) => [span.name, span]));
      const postRootSpan = postByName.get("agent_chat.read")!;
      expect(postRootSpan.attributes).toEqual({
        "agent_chat.kind": "ensure_by_ref",
        "agent_chat.created": true,
        "agent_chat.item_count": 1,
      });
      expect(postByName.get("agent_chat.read.create")?.parentSpanContext?.spanId).toBe(
        postRootSpan.spanContext().spanId,
      );
      expect(postByName.get("agent_chat.read.read_state")?.parentSpanContext?.spanId).toBe(
        postRootSpan.spanContext().spanId,
      );
    } finally {
      manager.disable();
      await provider.shutdown();
    }
  }, 60_000);
});
