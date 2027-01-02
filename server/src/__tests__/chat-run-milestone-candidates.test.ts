import { randomUUID } from "node:crypto";
import { and, asc, gte, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, chatConversations, chatEndpoints, chatPublications, companies, createDb, heartbeatRuns,
  issues, toolApplications, toolConnections,
} from "@paperclipai/db";
import { subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { notifyChatRunMilestones } from "../services/chat-run-milestone-notifications.js";
import { chatRunMilestoneWork } from "../services/chat-run-milestone-work.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { chatRunAutomaticMilestoneSource, chatRunMilestoneSource } from "../services/chat-run-milestone-candidates.js";
import { boundRunIssueIdSql } from "../services/run-task-binding.js";
import * as publications from "../services/chat-run-publications.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("chat milestone candidate prefilter", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("chat-milestone-candidates-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
  });

  it("keeps a run-only hint scoped to its bound task without scanning conversations", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const runId = randomUUID(), unboundId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Run hints", issuePrefix: "RHNT" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Chat agent" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Bound task" });
    await db.insert(heartbeatRuns).values([
      { id: runId, companyId, agentId, scopeKind: "issue", issueId, contextSnapshot: { issueId }, status: "succeeded" },
      { id: unboundId, companyId, agentId, scopeKind: "company", status: "succeeded" },
    ]);

    const hints: string[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.chatRunMilestones, (event, values) => {
      if (event === "settled" && values) hints.push(...values);
    });
    try {
      await db.transaction(tx => notifyChatRunMilestones(tx, { companyId, runId }));
      expect(hints.map(hint => JSON.parse(hint))).toEqual([{ companyId, runId }]);
    } finally {
      unsubscribe();
    }

    const reader = createDb(database.connectionString);
    const meter = meterDatabaseStatements(reader, database.connectionString);
    try {
      const work = chatRunMilestoneWork(reader);
      meter.startLog();
      const direct = await work.load({ companyId, issueId });
      expect(direct).toMatchObject([{ companyId, issueId }]);
      expect(await work.load({ companyId, runId })).toEqual(direct);
      expect(await work.load({ companyId, runId: unboundId })).toEqual([]);
      expect(await work.load({ companyId: randomUUID(), runId })).toEqual([]);
      const queries = meter.stopLog();
      expect(queries).toHaveLength(3);
      for (const query of queries) expect(query.sql).not.toContain("chat_conversations");
    } finally {
      meter.uninstall();
      await reader.$client.end({ timeout: 0 });
    }
  });

  it("keeps a pending task when another run has no task in the same company", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Pending retry", issuePrefix: "RTRY" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Chat agent" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, scopeKind: "company", status: "succeeded" });
    const scope = { companyId, issueId: randomUUID() };
    const work = chatRunMilestoneWork(db);
    const register = vi.fn<Parameters<typeof work.register>[0]["register"]>().mockReturnValue({
      ready: Promise.resolve(null), wake: vi.fn(), reschedule: vi.fn(), stop: vi.fn(),
    });
    work.register({ register, nextWakeAt: vi.fn(), stop: vi.fn() }, () => true);
    const task = register.mock.calls[0]![1];
    const signal = new AbortController().signal;
    try {
      vi.spyOn(publications, "loadChatRunLifecycleMilestoneScopes").mockResolvedValueOnce([scope]);
      const enqueue = vi.spyOn(publications, "enqueueChatRunLifecycleMilestones")
        .mockResolvedValueOnce(100).mockResolvedValueOnce(0);
      await task.run(signal); // A full batch keeps the task due for another pass.
      expect(enqueue).toHaveBeenCalledTimes(1);

      task.onSettled!(new Set([JSON.stringify({ companyId, runId })]));
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);
      await task.run(signal);
      expect(enqueue).toHaveBeenCalledTimes(2);
      expect(enqueue.mock.calls[1]![1]?.scope).toEqual(scope);
    } finally {
      task.onStop?.();
      vi.restoreAllMocks();
    }
  });

  it("does not fetch run result TOAST blocks for already published milestones", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const applicationId = randomUUID(), connectionId = randomUUID(), endpointId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Settled milestones", issuePrefix: "SETT" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Chat agent" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Chat task" });
    await db.insert(toolApplications).values({ id: applicationId, companyId, name: "Slack", type: "chat" });
    await db.insert(toolConnections).values({ id: connectionId, companyId, applicationId, name: "Slack", uid: connectionId, transport: "chat_sdk", connectionPurpose: "channel" });
    await db.insert(chatEndpoints).values({ id: endpointId, companyId, connectionId, provider: "slack", publicId: endpointId, assignedAgentId: agentId });
    const [conversation] = await db.insert(chatConversations).values({ companyId, endpointId, issueId, externalConversationId: "settled", externalLabel: "Settled", state: "active" }).returning();
    const runIds = Array.from({ length: 6 }, () => randomUUID());
    for (const runId of runIds) {
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        status: "succeeded",
        scopeKind: "issue",
        issueId,
        nativeIssueId: issueId,
        contextSnapshot: { issueId, source: "chat:slack", payload: Array.from({ length: 4000 }, () => randomUUID()).join("") },
        resultJson: { presentationDecision: {}, output: Array.from({ length: 4000 }, () => randomUUID()).join("") },
      });
      await db.insert(chatPublications).values({ companyId, endpointId, conversationId: conversation.id, issueId, idempotencyKey: `run:${runId}:completed:${endpointId}`, state: "published", payload: { text: "Completed", progressState: "completed" } });
    }
    try {
      await db.transaction(async (tx) => {
        const fetched = async () => {
          const rows = await tx.execute(sql`select pg_stat_get_xact_blocks_fetched(reltoastrelid)::int as blocks from pg_class where oid = 'heartbeat_runs'::regclass`);
          return Number(rows[0].blocks);
        };
        const before = await fetched();
        expect(await publications.enqueueChatRunMilestones(tx as unknown as typeof db)).toBe(0);
        const after = await fetched();
        await tx.execute(sql`select result_json -> 'presentationDecision' from heartbeat_runs where id = ${runIds[0]}`);
        expect(await fetched()).toBeGreaterThan(after);
        expect(after).toBe(before);
      });
    } finally {
      await db.update(chatConversations).set({ state: "completed" }).where(sql`${chatConversations.id} = ${conversation.id}`);
    }
  });

  it("preserves complete rows, binding precedence, company scope and the recovery window", async () => {
    const companyId = randomUUID(), foreignCompanyId = randomUUID(), agentId = randomUUID();
    const issueId = randomUUID(), foreignIssueId = randomUUID(), closedIssueId = randomUUID();
    const applicationId = randomUUID(), connectionId = randomUUID(), endpointId = randomUUID();
    const since = new Date("2026-10-20T00:00:00.000Z");
    await db.insert(companies).values([
      { id: companyId, name: "Chat candidates", issuePrefix: "CHAT" },
      { id: foreignCompanyId, name: "Foreign", issuePrefix: "FRGN" },
    ]);
    await db.insert(agents).values({ id: agentId, companyId, name: "Chat agent" });
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Active" },
      { id: closedIssueId, companyId, title: "Closed" },
      { id: foreignIssueId, companyId: foreignCompanyId, title: "Foreign" },
    ]);
    await db.insert(toolApplications).values({ id: applicationId, companyId, name: "Slack", type: "chat" });
    await db.insert(toolConnections).values({ id: connectionId, companyId, applicationId, name: "Slack", uid: connectionId, transport: "chat_sdk", connectionPurpose: "channel" });
    await db.insert(chatEndpoints).values({ id: endpointId, companyId, connectionId, provider: "slack", publicId: endpointId, assignedAgentId: agentId });
    await db.insert(chatConversations).values([
      { companyId, endpointId, issueId, externalConversationId: "active", externalLabel: "Active", state: "waiting" },
      { companyId, endpointId, issueId, externalConversationId: "active-dup", externalLabel: "Active dup", state: "active" },
      { companyId, endpointId, issueId: closedIssueId, externalConversationId: "closed", externalLabel: "Closed", state: "completed" },
    ]);
    const cases = [
      { context: { issueId }, matches: true },
      { context: { issueId: `  ${issueId}  ` }, matches: true },
      { context: { issueId: " ", taskId: issueId }, matches: true },
      { context: { issueId: " ", taskId: `  ${issueId}  ` }, matches: true },
      { context: { issueId: 12, taskId: issueId }, matches: true },
      { context: { issueId: { id: issueId }, taskId: issueId }, matches: true },
      { context: { issueId: [issueId], taskId: issueId }, matches: true },
      { context: { issueId: issueId.toUpperCase() }, matches: false },
      { context: { issueId: "malformed", taskId: issueId }, matches: false },
      { context: { issueId: "malformed" }, nativeIssueId: issueId, matches: true },
      { context: { issueId: "malformed" }, runIssueId: issueId, matches: true },
      { context: { issueId }, nativeIssueId: foreignIssueId, runIssueId: issueId, matches: false },
      { context: { issueId: foreignIssueId }, matches: false },
      { context: { issueId: closedIssueId }, matches: false },
      { context: null, matches: false },
      { context: "scalar", matches: false },
      { context: [{ issueId }], matches: false },
      { context: { issueId }, updatedAt: new Date(since.getTime() - 1), matches: false },
    ];
    const expectedIds: string[] = [];
    // Historical row shapes must survive the fixture's insert-time UUID
    // normalization so this tests legacy reads, including uppercase text.
    await db.$client.unsafe("alter table heartbeat_runs disable trigger heartbeat_runs_set_scope_kind");
    try {
      for (const item of cases) {
        const runId = randomUUID();
        await db.$client.unsafe(`insert into heartbeat_runs
          (id, company_id, agent_id, status, scope_kind, issue_id, native_issue_id, context_snapshot, updated_at)
          values ($1, $2, $3, 'running', $4, $5, $6, $7::jsonb, $8)`,
        [runId, companyId, agentId, "runIssueId" in item ? "issue" : "company",
          "runIssueId" in item ? item.runIssueId ?? null : null, "nativeIssueId" in item ? item.nativeIssueId ?? null : null,
          JSON.stringify(item.context), (item.updatedAt ?? since).toISOString()]);
        if (item.matches) expectedIds.push(runId);
      }
    } finally {
      await db.$client.unsafe("alter table heartbeat_runs enable trigger heartbeat_runs_set_scope_kind");
    }
    const fields = {
      id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, updatedAt: heartbeatRuns.updatedAt,
      nativeIssueId: heartbeatRuns.nativeIssueId, issueId: heartbeatRuns.issueId,
      contextSnapshot: heartbeatRuns.contextSnapshot, resultJson: heartbeatRuns.resultJson,
    };
    const original = await db.select(fields).from(heartbeatRuns).where(and(
      gte(heartbeatRuns.updatedAt, since),
      sql`exists (select 1 from ${chatConversations}
        where ${chatConversations.companyId} = ${heartbeatRuns.companyId}
          and ${chatConversations.issueId}::text = ${boundRunIssueIdSql()}
          and ${chatConversations.state} in ('active', 'waiting'))`,
    )).orderBy(asc(heartbeatRuns.id));
    const filtered = await db.select(fields).from(chatRunMilestoneSource(since)).orderBy(asc(heartbeatRuns.id));
    expect(filtered).toEqual(original);
    expect(filtered.map(row => row.id)).toEqual(expectedIds.sort());

    const scopedCompany = await db
      .select(fields)
      .from(chatRunMilestoneSource(since, { companyId }))
      .orderBy(asc(heartbeatRuns.id));
    expect(scopedCompany).toEqual(original);

    const scopedIssue = await db
      .select(fields)
      .from(chatRunMilestoneSource(since, { companyId, issueId }))
      .orderBy(asc(heartbeatRuns.id));
    expect(scopedIssue).toEqual(original);

    const scopedClosed = await db
      .select(fields)
      .from(chatRunMilestoneSource(since, { companyId, issueId: closedIssueId }))
      .orderBy(asc(heartbeatRuns.id));
    expect(scopedClosed).toEqual([]);

    const scopedForeign = await db
      .select(fields)
      .from(chatRunMilestoneSource(since, { companyId: foreignCompanyId }))
      .orderBy(asc(heartbeatRuns.id));
    expect(scopedForeign).toEqual([]);

    const autoFiltered = await db
      .selectDistinctOn([heartbeatRuns.id], fields)
      .from(chatRunAutomaticMilestoneSource(since))
      .orderBy(asc(heartbeatRuns.id));
    expect(autoFiltered).toEqual(original);

    const autoScopedIssue = await db
      .selectDistinctOn([heartbeatRuns.id], fields)
      .from(chatRunAutomaticMilestoneSource(since, { companyId, issueId }))
      .orderBy(asc(heartbeatRuns.id));
    expect(autoScopedIssue).toEqual(original);

    const autoScopedClosed = await db
      .select(fields)
      .from(chatRunAutomaticMilestoneSource(since, { companyId, issueId: closedIssueId }))
      .orderBy(asc(heartbeatRuns.id));
    expect(autoScopedClosed).toEqual([]);
  });

  it("avoids sequential scans on heartbeat_runs under force_generic_plan", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    const appId = randomUUID(), connId = randomUUID(), endpointId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Plan check", issuePrefix: "PLAN" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Plan agent" });
    await db.insert(toolApplications).values({ id: appId, companyId, name: "Slack", type: "chat" });
    await db.insert(toolConnections).values({
      id: connId, companyId, applicationId: appId, name: "Slack", uid: connId,
      transport: "chat_sdk", connectionPurpose: "channel",
    });
    await db.insert(chatEndpoints).values({
      id: endpointId, companyId, connectionId: connId, provider: "slack",
      publicId: endpointId, assignedAgentId: agentId,
    });

    const issueIds = Array.from({ length: 500 }, () => randomUUID());
    await db.insert(issues).values(issueIds.map((id, i) => ({ id, companyId, title: `Plan issue ${i}` })));
    await db.insert(chatConversations).values(issueIds.map((issueId, i) => ({
      companyId,
      endpointId,
      issueId,
      externalConversationId: `plan-${i}`,
      externalLabel: `Plan ${i}`,
      state: i < 2 ? "active" : "completed",
    })));

    const now = Date.now();
    const runRows = Array.from({ length: 2000 }, (_, i) => {
      const companyScoped = i % 3 === 0;
      const targetIssueId = companyScoped ? null : issueIds[i % issueIds.length];
      return {
        id: randomUUID(),
        companyId,
        agentId,
        status: "succeeded",
        scopeKind: companyScoped ? ("company" as const) : ("issue" as const),
        issueId: targetIssueId,
        nativeIssueId: !companyScoped && i % 2 === 0 ? targetIssueId : null,
        contextSnapshot: targetIssueId ? { issueId: targetIssueId, source: "chat:slack" } : { source: "timer" },
        updatedAt: new Date(now - (i % 200) * 60_000),
      };
    });
    await db.insert(heartbeatRuns).values(runRows);
    await db.$client.unsafe("VACUUM ANALYZE");

    const since = new Date(now - 60 * 60 * 1000);
    const explainGenericPlan = async (query: { sql: string; params: unknown[] }) => {
      const stmt = `plan_${randomUUID().replaceAll("-", "")}`;
      const args = query.params
        .map((p) => (typeof p === "number" || typeof p === "boolean" ? String(p) : `'${String(p).replaceAll("'", "''")}'`))
        .join(", ");
      const rows = await db.$client.begin(async (tx) => {
        await tx.unsafe("SET LOCAL plan_cache_mode = force_generic_plan");
        await tx.unsafe(`PREPARE ${stmt} AS ${query.sql}`);
        const plan = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${stmt}(${args})`);
        await tx.unsafe(`DEALLOCATE ${stmt}`);
        return plan;
      });
      return rows.map((r: Record<string, unknown>) => String(r["QUERY PLAN"])).join("\n");
    };

    const unscopedPlan = await explainGenericPlan(
      db.select({ id: heartbeatRuns.id }).from(chatRunMilestoneSource(since)).toSQL(),
    );
    expect(unscopedPlan).not.toMatch(/Seq Scan on heartbeat_runs/);
    expect(unscopedPlan).toContain("heartbeat_runs_company_bound_issue_updated_idx");

    const scopedPlan = await explainGenericPlan(
      db.select({ id: heartbeatRuns.id }).from(chatRunMilestoneSource(since, { companyId, issueId: issueIds[0] })).toSQL(),
    );
    expect(scopedPlan).not.toMatch(/Seq Scan on heartbeat_runs/);
    expect(scopedPlan).toContain("heartbeat_runs_company_bound_issue_updated_idx");

    let capturedLifecycleQuery: { sql: string; params: unknown[] } | null = null;
    const wrapBuilder = (obj: Record<string, unknown>): unknown =>
      new Proxy(obj, {
        get(t, p, r) {
          if (p === "limit") {
            return (...l: unknown[]) => {
              const finalBuilder = (t.limit as (...a: unknown[]) => { toSQL: () => { sql: string; params: unknown[] } })(...l);
              capturedLifecycleQuery = finalBuilder.toSQL();
              return Promise.resolve([]);
            };
          }
          const val = Reflect.get(t, p, r);
          if (typeof val === "function") {
            return (...a: unknown[]) => {
              const res = val.apply(t, a);
              return res && typeof res === "object" ? wrapBuilder(res as Record<string, unknown>) : res;
            };
          }
          return val;
        },
      });
    const captureDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: unknown[]) =>
            wrapBuilder((target.select as unknown as (...a: unknown[]) => Record<string, unknown>)(...args));
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    await publications.loadChatRunLifecycleMilestoneScopes(captureDb);
    expect(capturedLifecycleQuery).not.toBeNull();
    const lifecyclePlan = await explainGenericPlan(capturedLifecycleQuery!);
    expect(lifecyclePlan).not.toMatch(/Seq Scan on heartbeat_runs/);
    expect(lifecyclePlan).toContain("heartbeat_runs_company_bound_issue_updated_idx");
    expect(lifecyclePlan).toContain("chat_conversations_company_active_issue_idx");
  });
});
