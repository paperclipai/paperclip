import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { executionProjectionsForRuns } from "./execution-projection.js";
import { orderQueuedRunsForDispatch } from "./heartbeat/queued-run-dispatch-order.js";
import {
  agentQueueLinesForRuns,
  agentQueuedRunLine,
  clearAgentQueueLineCache,
  listPersonOriginSourceRunIds,
  listPersonTreeIssueIds,
  personOriginRunSql,
  queuedRunDispatchFacts,
} from "./heartbeat/queued-run-line.js";
import { issueService } from "./issues.js";

const support = await getEmbeddedPostgresTestSupport();
const now = new Date("2026-11-13T12:00:00Z");
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);

function sqlLiteral(p: unknown): string {
  if (Array.isArray(p)) {
    const isUuid = p.length > 0 && typeof p[0] === "string" && /^[0-9a-f-]{36}$/i.test(p[0]);
    if (isUuid) return `ARRAY[${p.map((v) => `'${String(v)}'::uuid`).join(",")}]::uuid[]`;
    return `ARRAY[${p.map((v) => `'${String(v).replaceAll("'", "''")}'::text`).join(",")}]::text[]`;
  }
  if (p instanceof Date) return `'${p.toISOString()}'::timestamptz`;
  if (typeof p === "string" && /^[0-9a-f-]{36}$/i.test(p)) return `'${p}'::uuid`;
  return `'${String(p).replaceAll("'", "''")}'::text`;
}

async function explainGeneric(
  db: ReturnType<typeof createDb>,
  queryText: string,
  params: unknown[],
) {
  const client = (
    db as unknown as {
      $client: {
        reserve: () => Promise<{
          unsafe: (q: string, p?: unknown[]) => Promise<Array<{ "QUERY PLAN": string }>>;
          release: () => void;
        }>;
      };
    }
  ).$client;
  const conn = await client.reserve();
  const prepName = `p_${Math.random().toString(36).slice(2, 10)}`;
  const paramTypes = params.map((p) => {
    if (Array.isArray(p)) {
      const isUuid = p.length > 0 && typeof p[0] === "string" && /^[0-9a-f-]{36}$/i.test(p[0]);
      return isUuid ? "uuid[]" : "text[]";
    }
    if (p instanceof Date) return "timestamptz";
    if (typeof p === "string" && /^[0-9a-f-]{36}$/i.test(p)) return "uuid";
    return "text";
  });
  let inTx = false;
  try {
    await conn.unsafe("BEGIN");
    inTx = true;
    await conn.unsafe("SET LOCAL plan_cache_mode = 'force_generic_plan'");
    await conn.unsafe(`PREPARE ${prepName} (${paramTypes.join(", ")}) AS ${queryText}`);
    const execArgs = params.map(sqlLiteral).join(", ");
    const rows = await conn.unsafe(`EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${prepName}(${execArgs})`);
    await conn.unsafe(`DEALLOCATE ${prepName}`);
    await conn.unsafe("ROLLBACK");
    inTx = false;
    return rows.map((r) => r["QUERY PLAN"]).join("\n");
  } finally {
    if (inTx) await conn.unsafe("ROLLBACK").catch(() => {});
    conn.release();
  }
}

function countQueriesDuring<T>(db: ReturnType<typeof createDb>, work: () => Promise<T>): Promise<{ result: T; count: number }> {
  const session = (db as unknown as { session: { prepareQuery: (...args: unknown[]) => unknown } }).session;
  const originalPrepare = session.prepareQuery.bind(session);
  let count = 0;
  session.prepareQuery = (...args: unknown[]) => {
    const prepared = originalPrepare(...args) as { execute?: (...a: unknown[]) => unknown };
    if (prepared && typeof prepared.execute === "function") {
      const originalExecute = prepared.execute.bind(prepared);
      prepared.execute = (...execArgs: unknown[]) => {
        count += 1;
        return originalExecute(...execArgs);
      };
    }
    return prepared;
  };
  return work().then(
    (result) => {
      session.prepareQuery = originalPrepare;
      return { result, count };
    },
    (error) => {
      session.prepareQuery = originalPrepare;
      throw error;
    },
  );
}

(support.supported ? describe : describe.skip)("execution projection queue_lines fast path", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentIds: string[];
  let histIssueIds: string[];
  let histRunIds: string[];
  let activeRunIds: string[];
  let queuedRunIdsByAgent: Map<string, string[]>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("queue-lines-fast-path-");
    db = createDb(database.connectionString);

    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Queue Perf", issuePrefix: "QP" });

    agentIds = [];
    for (let a = 0; a < 8; a++) {
      const id = randomUUID();
      agentIds.push(id);
      await db.insert(agents).values({
        id,
        companyId,
        name: `Agent ${a}`,
        adapterType: "claude_local",
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } },
      });
    }

    histIssueIds = [];
    const issueBatch = [];
    for (let i = 0; i < 600; i++) {
      const id = randomUUID();
      histIssueIds.push(id);
      issueBatch.push({
        id,
        companyId,
        title: `Hist ${i}`,
        assigneeAgentId: agentIds[i % agentIds.length]!,
        status: i % 3 === 0 ? "done" : "in_progress",
        priority: (["critical", "high", "medium", "low"] as const)[i % 4],
        createdByUserId: i % 5 === 0 ? "user-1" : null,
        parentId: i > 0 && i % 11 === 0 ? histIssueIds[i - 1]! : null,
      });
    }
    await db.insert(issues).values(issueBatch);

    histRunIds = [];
    for (let chunk = 0; chunk < 8; chunk++) {
      const wakeBatch = [];
      const runBatch = [];
      for (let i = 0; i < 500; i++) {
        const idx = chunk * 500 + i;
        const wakeId = randomUUID();
        const runId = randomUUID();
        histRunIds.push(runId);
        const agentId = agentIds[idx % agentIds.length]!;
        const issueId = histIssueIds[idx % histIssueIds.length]!;
        wakeBatch.push({
          id: wakeId,
          companyId,
          agentId,
          source: "assignment",
          reason: "issue_assigned",
          status: "completed",
          requestedByActorType: idx % 7 === 0 ? "user" : "agent",
          requestedByActorId: idx % 7 === 0 ? "user-1" : agentId,
          runId,
        });
        runBatch.push({
          id: runId,
          companyId,
          agentId,
          status: "succeeded",
          issueId,
          wakeupRequestId: wakeId,
          createdAt: minutesAgo(200 + (idx % 1000)),
          startedAt: minutesAgo(195 + (idx % 1000)),
          finishedAt: minutesAgo(190 + (idx % 1000)),
          contextSnapshot: {
            issueId,
            wakeReason: "issue_assigned",
            padding: "x".repeat(400),
          },
        });
      }
      await db.insert(agentWakeupRequests).values(wakeBatch);
      await db.insert(heartbeatRuns).values(runBatch);
    }

    activeRunIds = [];
    queuedRunIdsByAgent = new Map();
    for (let a = 0; a < 8; a++) {
      const agentId = agentIds[a]!;
      for (let r = 0; r < 2; r++) {
        const id = randomUUID();
        activeRunIds.push(id);
        await db.insert(heartbeatRuns).values({
          id,
          companyId,
          agentId,
          status: "running",
          startedAt: minutesAgo(15),
          createdAt: minutesAgo(20),
          contextSnapshot: { issueId: histIssueIds[a * 2 + r] },
        });
      }
      const qCount = a === 7 ? 1 : 12;
      const qIds: string[] = [];
      for (let q = 0; q < qCount; q++) {
        const id = randomUUID();
        qIds.push(id);
        if (q === 0) activeRunIds.push(id);
        const issueId = histIssueIds[(a * 20 + q) % histIssueIds.length]!;
        const prevRunId = histRunIds[(a * 100 + q) % histRunIds.length]!;
        const wakeId = randomUUID();
        await db.insert(agentWakeupRequests).values({
          id: wakeId,
          companyId,
          agentId,
          source: "assignment",
          reason: q % 3 === 0 ? "issue_continuation_needed" : "issue_assigned",
          status: "claimed",
          requestedByActorType: q % 4 === 0 ? "user" : "agent",
          requestedByActorId: q % 4 === 0 ? "user-1" : agentId,
          runId: id,
        });
        await db.insert(heartbeatRuns).values({
          id,
          companyId,
          agentId,
          status: "queued",
          issueId,
          wakeupRequestId: wakeId,
          retryOfRunId: q % 2 === 0 ? prevRunId : null,
          createdAt: minutesAgo(90 - q * 5),
          contextSnapshot: {
            issueId,
            wakeReason: q % 3 === 0 ? "issue_continuation_needed" : "issue_assigned",
            ...(q % 2 === 0 ? { previousRunId: prevRunId } : {}),
            ...(q === 1 ? { livenessContinuationReason: "agent_tool_call_loop", livenessContinuationSourceRunId: prevRunId } : {}),
          },
        });
      }
      queuedRunIdsByAgent.set(agentId, qIds);
    }

    await db.execute(sql`ANALYZE`);
  }, 60_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  beforeEach(() => {
    clearAgentQueueLineCache();
  });

  it("matches queuedRunDispatchFacts and dispatcher ordering for every queued run while bounding total SQL queries across 8 full agents", async () => {
    const issuesSvc = issueService(db);
    const agentRows = await db.select().from(agents).where(eq(agents.companyId, companyId));
    const expectedLineByAgent = new Map<string, string[]>();
    const allQueuedRunIds: string[] = [];

    for (const agent of agentRows) {
      const queuedRuns = await db.select({
        id: heartbeatRuns.id,
        createdAt: heartbeatRuns.createdAt,
        wakeupRequestId: heartbeatRuns.wakeupRequestId,
        retryOfRunId: heartbeatRuns.retryOfRunId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      }).from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, agent.id),
          eq(heartbeatRuns.status, "queued"),
        ))
        .orderBy(asc(heartbeatRuns.createdAt));
      for (const run of queuedRuns) allQueuedRunIds.push(run.id);
      const issueIds = [...new Set(queuedRuns.flatMap((run) => {
        const id = typeof run.contextSnapshot?.issueId === "string" ? run.contextSnapshot.issueId : null;
        return id ? [id] : [];
      }))];
      const dependencyReadiness = issueIds.length
        ? await issuesSvc.listDependencyReadiness(companyId, issueIds)
        : new Map<string, { isDependencyReady: boolean }>();
      const issueRows = issueIds.length
        ? await db.select({
          id: issues.id,
          status: issues.status,
          priority: issues.priority,
          createdByUserId: issues.createdByUserId,
        }).from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, issueIds)))
        : [];
      const { facts, dispatchInput } = await queuedRunDispatchFacts(db, {
        agent,
        queuedRuns,
        dependencyReadiness,
        issueById: new Map(issueRows.map((row) => [row.id, row])),
        now,
      });
      expectedLineByAgent.set(agent.id, orderQueuedRunsForDispatch(facts, dispatchInput).map((entry) => entry.id));
    }

    clearAgentQueueLineCache();
    let queueLinesMs = 0;
    let queueLinesQueryCount = 0;
    const projections = await executionProjectionsForRuns(db, companyId, [...activeRunIds, ...allQueuedRunIds], now, {
      timePhase: async (phase, work) => {
        if (phase !== "queue_lines") return work();
        const t0 = performance.now();
        const measured = await countQueriesDuring(db, work);
        queueLinesMs = performance.now() - t0;
        queueLinesQueryCount = measured.count;
        return measured.result;
      },
    });

    for (const agentId of agentIds) {
      const expectedLine = expectedLineByAgent.get(agentId)!;
      expect(expectedLine.length).toBe(queuedRunIdsByAgent.get(agentId)!.length);
      for (let index = 0; index < expectedLine.length; index += 1) {
        const runId = expectedLine[index]!;
        const projection = projections.get(runId);
        expect(projection?.agentQueue).toMatchObject({
          agentId,
          maxConcurrentRuns: 2,
          runningCount: 2,
          position: index + 1,
          queuedCount: expectedLine.length,
        });
      }
    }

    expect(queueLinesQueryCount).toBeLessThanOrEqual(14);
    expect(queueLinesMs).toBeLessThan(1_000);
  });

  it("preserves person origin for runs without wakeReason or taskRetryRequestId", async () => {
    const agentId = agentIds[0]!;
    const userWakeId = randomUUID();
    const rootRunId = randomUUID();
    const childRunId = randomUUID();
    const agentWakeId = randomUUID();
    const agentRunId = randomUUID();

    await db.insert(agentWakeupRequests).values([
      {
        id: userWakeId,
        companyId,
        agentId,
        source: "on_demand",
        reason: null,
        status: "completed",
        requestedByActorType: "user",
        requestedByActorId: "user-1",
      },
      {
        id: agentWakeId,
        companyId,
        agentId,
        source: "automation",
        reason: null,
        status: "completed",
        requestedByActorType: "agent",
        requestedByActorId: agentId,
      },
    ]);
    await db.insert(heartbeatRuns).values([
      {
        id: rootRunId,
        companyId,
        agentId,
        status: "failed",
        wakeupRequestId: userWakeId,
        createdAt: minutesAgo(30),
        contextSnapshot: {},
      },
      {
        id: childRunId,
        companyId,
        agentId,
        status: "failed",
        retryOfRunId: rootRunId,
        createdAt: minutesAgo(10),
        contextSnapshot: {},
      },
      {
        id: agentRunId,
        companyId,
        agentId,
        status: "failed",
        wakeupRequestId: agentWakeId,
        createdAt: minutesAgo(25),
        contextSnapshot: {},
      },
    ]);

    const personRoots = await listPersonOriginSourceRunIds(db, companyId, [rootRunId, childRunId, agentRunId]);
    expect(new Set(personRoots)).toEqual(new Set([rootRunId, childRunId]));

    const sqlCheckRows = await db.execute<{ id: string; is_person: boolean }>(sql`
      select hr.id, ${personOriginRunSql(sql`hr.company_id`, sql`hr.id`)} as is_person
      from ${heartbeatRuns} hr
      where hr.company_id = ${companyId} and hr.id in (${rootRunId}::uuid, ${childRunId}::uuid, ${agentRunId}::uuid)
    `);
    const byId = new Map([...sqlCheckRows].map((row) => [String(row.id), Boolean(row.is_person)]));
    expect(byId.get(rootRunId)).toBe(true);
    expect(byId.get(childRunId)).toBe(true);
    expect(byId.get(agentRunId)).toBe(false);
  });

  it("short-circuits single-queued-run agents to 1 query", async () => {
    const issuesSvc = issueService(db);
    const singleRunAgentId = agentIds[7]!;
    const [agent] = await db.select().from(agents).where(eq(agents.id, singleRunAgentId));
    const { result, count } = await countQueriesDuring(db, () => agentQueuedRunLine(db, issuesSvc, agent!, now));
    expect(result).toEqual(queuedRunIdsByAgent.get(singleRunAgentId));
    expect(count).toBe(1);
  });

  it("reuses cached per-agent lines on partial cache hits", async () => {
    const warmQueuedRuns = agentIds.slice(0, 2).map((agentId) => ({
      id: queuedRunIdsByAgent.get(agentId)![0]!,
      agentId,
    }));
    const warmResult = await agentQueueLinesForRuns(db, companyId, warmQueuedRuns, now);
    expect(warmResult.size).toBe(2);

    const allQueuedRuns = agentIds.map((agentId) => ({
      id: queuedRunIdsByAgent.get(agentId)![0]!,
      agentId,
    }));
    const fullResult = await agentQueueLinesForRuns(db, companyId, allQueuedRuns, now);
    expect(fullResult.size).toBe(8);
    for (const { id } of warmQueuedRuns) {
      expect(fullResult.get(id)).toEqual(warmResult.get(id));
    }
  });

  it("uses indexed generic plans without scanning historical runs or BitmapOr on agent_wakeup_requests", async () => {
    const queuedPlan = await explainGeneric(
      db,
      `select id, agent_id, created_at, wakeup_request_id, retry_of_run_id
       from heartbeat_runs
       where company_id = $1 and agent_id = any($2::uuid[]) and status = 'queued'
       order by created_at asc`,
      [companyId, agentIds],
    );
    expect(queuedPlan).not.toContain("Seq Scan");
    expect(queuedPlan).not.toContain("heartbeat_runs_company_agent_started_idx");

    const sampleHist = histRunIds.slice(0, 6);
    const originPlan = await explainGeneric(
      db,
      `with recursive chain(root_id, run_id, next_run_id, wakeup_request_id, direct_hit, depth) as (
        select
          source.id,
          source.id,
          coalesce(
            case when source.context_snapshot->>'previousRunId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              then (source.context_snapshot->>'previousRunId')::uuid end,
            source.retry_of_run_id),
          source.wakeup_request_id,
          coalesce(
            source.context_snapshot->>'wakeReason' in ('task_retry', 'external_chat_message')
              or source.context_snapshot->>'taskRetryRequestId' is not null,
            false),
          0
        from heartbeat_runs source
        where source.company_id = $1 and source.id = any($2::uuid[])
        union all
        select
          chain.root_id,
          parent.id,
          coalesce(
            case when parent.context_snapshot->>'previousRunId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              then (parent.context_snapshot->>'previousRunId')::uuid end,
            parent.retry_of_run_id),
          parent.wakeup_request_id,
          coalesce(
            parent.context_snapshot->>'wakeReason' in ('task_retry', 'external_chat_message')
              or parent.context_snapshot->>'taskRetryRequestId' is not null,
            false),
          chain.depth + 1
        from chain
        join heartbeat_runs parent on parent.company_id = $1 and parent.id = chain.next_run_id
        where chain.depth < 8 and chain.next_run_id is not null and not chain.direct_hit
      )
      select chain.root_id from chain where chain.direct_hit
      union
      select chain.root_id from chain
      join lateral (
        select 1 from agent_wakeup_requests wake
        where wake.company_id = $1
          and wake.id = chain.wakeup_request_id
          and wake.requested_by_actor_type = 'user'
        limit 1
      ) w1 on true
      where not chain.direct_hit and chain.wakeup_request_id is not null
      union
      select chain.root_id from chain
      join lateral (
        select 1 from agent_wakeup_requests wake
        where wake.company_id = $1
          and wake.run_id is not null
          and wake.run_id = chain.run_id
          and wake.requested_by_actor_type = 'user'
        limit 1
      ) w2 on true
      where not chain.direct_hit`,
      [companyId, sampleHist],
    );
    expect(originPlan).not.toContain("Seq Scan");
    expect(originPlan).not.toContain("BitmapOr");

    const lateralStartsPlan = await explainGeneric(
      db,
      `select req.agent_id as "agentId", hr.id, hr.started_at as "startedAt"
       from unnest($1::uuid[], $2::text[]) as req(agent_id, since_iso)
       cross join lateral (
         select id, started_at
         from heartbeat_runs
         where company_id = $3 and agent_id = req.agent_id and started_at is not null and started_at >= req.since_iso::timestamptz
         order by started_at desc
         limit 4
       ) hr`,
      [agentIds.slice(0, 7), agentIds.slice(0, 7).map(() => minutesAgo(90).toISOString()), companyId],
    );
    expect(lateralStartsPlan).toContain("heartbeat_runs_company_agent_started_idx");
    expect(lateralStartsPlan).not.toContain("Seq Scan");

    const origins = await listPersonOriginSourceRunIds(db, companyId, sampleHist);
    const treeIssues = await listPersonTreeIssueIds(db, companyId, histIssueIds.slice(0, 12));
    expect(Array.isArray(origins)).toBe(true);
    expect(treeIssues.size).toBeGreaterThan(0);
  });
});
