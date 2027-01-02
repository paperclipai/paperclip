import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  applyPendingMigrations,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { activityRoutes } from "../routes/activity.js";
import { activityService } from "../services/activity.js";
import {
  queryWorkPreviewsForRuns,
  runWorkPreview,
  type WorkMark,
} from "../services/heartbeat/run-work-preview.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_ISSUE_RUNS_COST_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
type Plan = {
  "Node Type"?: string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Function Name"?: string;
  "One-Time Filter"?: string;
  Alias?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  Plans?: Plan[];
};

function collectPlanNodes(node: Plan, out: Plan[] = []): Plan[] {
  out.push(node);
  for (const child of node.Plans ?? []) collectPlanNodes(child, out);
  return out;
}

function makeIncompressibleBlob(kb: number): string {
  const parts: string[] = [];
  const totalBytes = kb * 1024;
  let len = 0;
  while (len < totalBytes) {
    const chunk = randomUUID().replace(/-/g, "");
    parts.push(chunk);
    len += chunk.length;
  }
  return parts.join("").slice(0, totalBytes);
}

// The task chat reads a task's two latest runs before its first frame (the
// chat bootstrap and `/issues/:id/runs?view=recent`). That read must cost the
// task's own runs, not every run the company ever had.
describe.skipIf(!support.supported)("issue runs read cost", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let capture = false;
  const queries: Array<{ query: string; parameters: unknown[] }> = [];
  beforeAll(async () => {
    if (external) await applyPendingMigrations(external);
    else temporary = await startEmbeddedPostgresTestDatabase("issue-runs-cost-");
    db = createDb(external ?? temporary!.connectionString, { maxConnections: 6, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    db.$client.options.onnotice = () => {};
    db.$client.options.debug = (_connection, query, parameters) => {
      if (capture && /^select /i.test(query)) queries.push({ query, parameters: [...parameters] });
    };
  }, 30_000);
  afterEach(async () => { capture = false; queries.length = 0; await db.execute(sql`truncate companies cascade`); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  it("reads a task's latest runs without walking the company's run history", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Busy", issuePrefix: `BR${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    const [task, other] = await db.insert(issues).values([
      { companyId, title: "Opened task", status: "in_progress" },
      { companyId, title: "Other task", status: "in_progress" },
    ]).returning();
    // 20,000 runs of other work, newer than the task's own runs.
    await db.execute(sql`insert into heartbeat_runs (company_id, agent_id, issue_id, status, created_at)
      select ${companyId}::uuid, ${agentId}::uuid, ${other!.id}::uuid, 'succeeded',
        '2026-06-01T00:00:00Z'::timestamptz + n * interval '1 second' from generate_series(1, 20000) n`);
    // The task's runs: two linked directly, one only through its activity.
    const [direct1, direct2, viaActivity] = await db.insert(heartbeatRuns).values([
      { companyId, agentId, issueId: task!.id, status: "succeeded", createdAt: new Date("2026-01-01T00:00:01Z") },
      { companyId, agentId, issueId: task!.id, runtimeMode: "native", status: "succeeded", createdAt: new Date("2026-01-01T00:00:02Z") },
      { companyId, agentId, status: "succeeded", createdAt: new Date("2026-01-01T00:00:03Z") },
    ]).returning();
    await db.insert(activityLog).values({ companyId, actorType: "agent", actorId: agentId, action: "issue.updated",
      entityType: "issue", entityId: task!.id, runId: viaActivity!.id });
    await db.execute(sql`analyze heartbeat_runs`);
    await db.execute(sql`analyze activity_log`);

    // A long text stream and a single search, on the very run both opens must return.
    await db.execute(sql`insert into heartbeat_run_events (company_id, run_id, agent_id, seq, event_type, payload)
      select ${companyId}::uuid, ${direct2!.id}::uuid, ${agentId}::uuid, n, 'item.delta',
        '{"prpEvent":{"schema":"paperclip.prp.event.v1","payload":{"channel":"final","text":"next word"}}}'::jsonb
      from generate_series(1, 20000) n`);
    await db.execute(sql`insert into heartbeat_run_events (company_id, run_id, agent_id, seq, event_type, payload)
      values (${companyId}, ${direct2!.id}, ${agentId}, 20001, 'research.completed',
        jsonb_build_object('prpEvent', jsonb_build_object('schema','paperclip.prp.event.v1','schemaVersion',1,
          'runId', ${direct2!.id}::text, 'eventType','research.completed','payload',
          '{"schema":"paperclip.research.v1","researchId":"search","status":"completed"}'::jsonb)))`);
    await db.execute(sql`analyze heartbeat_run_events`);

    capture = true;
    const recent = await activityService(db).runsForIssue(companyId, task!.id, null, 2, undefined, { skipLivenessBackfill: true });
    const all = await activityService(db).runsForIssue(companyId, task!.id, null, undefined, undefined, { skipLivenessBackfill: true });
    capture = false;

    expect(recent.map(run => run.runId)).toEqual([viaActivity!.id, direct2!.id]);
    expect(all.map(run => run.runId)).toEqual([viaActivity!.id, direct2!.id, direct1!.id]);

    const selectedWithViaActivity = await activityService(db).runsForIssue(
      companyId,
      task!.id,
      null,
      undefined,
      [viaActivity!.id, direct2!.id, direct1!.id],
      { skipLivenessBackfill: true },
    );
    expect(selectedWithViaActivity.map(run => run.runId)).toEqual(all.map(run => run.runId));

    const [convIssue, otherConvIssue] = await db.insert(issues).values([
      { companyId, title: "Conversation issue", status: "in_progress", assigneeAgentId: agentId, conversationAgentId: agentId, conversationUserId: "user-1", conversationState: "active" },
      { companyId, title: "Other conversation issue", status: "in_progress", assigneeAgentId: agentId, conversationAgentId: agentId, conversationUserId: "user-2", conversationState: "active" },
    ]).returning();
    const [convDirect, convForeignNative, convViaActivity, convForeignActivity] = await db.insert(heartbeatRuns).values([
      { companyId, agentId, issueId: convIssue!.id, nativeIssueId: convIssue!.id, status: "succeeded", createdAt: new Date("2026-01-02T00:00:01Z") },
      { companyId, agentId, issueId: convIssue!.id, nativeIssueId: otherConvIssue!.id, status: "succeeded", createdAt: new Date("2026-01-02T00:00:02Z") },
      { companyId, agentId, nativeIssueId: convIssue!.id, status: "succeeded", createdAt: new Date("2026-01-02T00:00:03Z") },
      { companyId, agentId, nativeIssueId: otherConvIssue!.id, status: "succeeded", createdAt: new Date("2026-01-02T00:00:04Z") },
    ]).returning();
    await db.insert(activityLog).values([
      { companyId, actorType: "agent", actorId: agentId, action: "issue.updated", entityType: "issue", entityId: convIssue!.id, runId: convViaActivity!.id },
      { companyId, actorType: "agent", actorId: agentId, action: "issue.updated", entityType: "issue", entityId: convIssue!.id, runId: convForeignActivity!.id },
    ]);
    const convAll = await activityService(db).runsForIssue(companyId, convIssue!.id, null, undefined, undefined, { skipLivenessBackfill: true });
    const convSelected = await activityService(db).runsForIssue(
      companyId,
      convIssue!.id,
      null,
      undefined,
      [convDirect!.id, convForeignNative!.id, convViaActivity!.id, convForeignActivity!.id],
      { skipLivenessBackfill: true },
    );
    expect(convAll.map(run => run.runId)).toEqual([convViaActivity!.id, convDirect!.id]);
    expect(convSelected.map(run => run.runId)).toEqual(convAll.map(run => run.runId));

    const runReads = queries.filter(({ query }) => /from "heartbeat_runs"|from heartbeat_run_events/.test(query));
    expect(runReads.length).toBeGreaterThan(0);
    expect(recent.find(run => run.runId === direct2!.id)?.workPreview).toEqual([
      expect.objectContaining({ kind: "progress", name: "research" }),
    ]);
    let runRowsExamined = 0;
    let eventRowsExamined = 0;
    for (const statement of runReads) {
      const result = await db.$client.unsafe("EXPLAIN (ANALYZE, FORMAT JSON) " + statement.query, statement.parameters as never[]);
      const visit = (node: Plan) => {
        const examined = node["Actual Loops"]
          * (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0) + (node["Rows Removed by Index Recheck"] ?? 0));
        if (node["Relation Name"] === "heartbeat_runs") runRowsExamined += examined;
        if (node["Relation Name"] === "heartbeat_run_events") eventRowsExamined += examined;
        node.Plans?.forEach(visit);
      };
      visit((result[0]!["QUERY PLAN"] as Array<{ Plan: Plan }>)[0]!.Plan);
    }
    process.stdout.write(JSON.stringify({ issueRunsReadCost: { companyRuns: 20003, runRowsExamined, eventRowsExamined, queryCount: runReads.length } }) + "\n");
    // Two reads of a three-run task. The other task's 20,000 runs must not be scanned.
    expect(runRowsExamined).toBeLessThanOrEqual(100);
    expect(eventRowsExamined).toBeGreaterThan(0);
    expect(eventRowsExamined).toBeLessThanOrEqual(10);
  }, 120_000);

  it("keeps ID filters the same size across small, selected and full task histories", async () => {
    const [company, otherCompany] = await db.insert(companies).values([
      { name: "History", issuePrefix: "HIST" }, { name: "Other", issuePrefix: "OTH" },
    ]).returning();
    const [agent, otherAgent] = await db.insert(agents).values([
      { name: "Worker", companyId: company!.id }, { name: "Worker", companyId: otherCompany!.id },
    ]).returning();
    const [task, otherTask, foreignTask] = await db.insert(issues).values([
      { companyId: company!.id, title: "Long task" }, { companyId: company!.id, title: "Other task" },
      { companyId: otherCompany!.id, title: "Foreign task" },
    ]).returning();
    const history = Array.from({ length: 125 }, (_, i) => ({
      id: randomUUID(), companyId: company!.id, agentId: agent!.id, issueId: i === 0 ? null : task!.id,
      status: i === 124 ? "failed" : "succeeded", livenessState: "completed", createdAt: new Date(Date.UTC(2020, 0, 1, 0, 0, i)),
    }));
    await db.insert(heartbeatRuns).values(history);
    const [unrelated, foreign] = await db.insert(heartbeatRuns).values([
      { companyId: company!.id, agentId: agent!.id, issueId: otherTask!.id, status: "succeeded" },
      { companyId: otherCompany!.id, agentId: otherAgent!.id, issueId: foreignTask!.id, status: "succeeded" },
    ]).returning();
    await db.insert(activityLog).values({ companyId: company!.id, actorType: "agent", actorId: agent!.id,
      action: "issue.updated", entityType: "issue", entityId: task!.id, runId: history[0]!.id });

    const app = express();
    app.use((req, _res, next) => {
      req.actor = { type: "board", source: "local_implicit", companyIds: [company!.id], userId: "viewer" };
      next();
    });
    app.use("/api", activityRoutes(db));
    app.use(errorHandler);
    const url = `/api/issues/${task!.id}/runs`;
    const ids = history.map(row => row.id).reverse();
    async function read(expected: string[], selected?: string[], page: { before?: string } = {}) {
      queries.length = 0;
      capture = true;
      const response = await request(app).get(url).query(selected ? { runIds: selected.join(",") } : { limit: 100, ...page }).expect(200);
      capture = false;
      expect(response.body.map((run: { runId: string }) => run.runId)).toEqual(expected);
      const filters = queries.filter(({ query }) => / = any\(\$\d+::uuid\[\]\)/.test(query));
      return filters.map(({ query, parameters }) => ({ query, binds: parameters.length }))
        .sort((a, b) => a.query.localeCompare(b.query));
    }
    const single = await read([ids[0]!], [ids[0]!]);
    const selected = ids.slice(0, 97);
    expect(await read(selected, [unrelated!.id, ...selected, selected[0]!, foreign!.id])).toEqual(single);
    const full = await read(ids.slice(0, 100));
    const older = await read(ids.slice(100), undefined, { before: ids[99]! });
    expect(older.length).toBeGreaterThan(0);
    for (const statement of older) expect(full).toContainEqual(statement);
    // `single` (with selectedRunIds) runs 3 extra `= any($::uuid[])` queries:
    // the selected-ID filter in `matched_runs` plus the eager parallel
    // `executionProjectionsForRuns` pre-read (`heartbeat_runs` +
    // `native_run_finalizations`). `full` reuses the single-pass `heartbeat_runs`
    // projection directly and skips `native_run_finalizations` for legacy runs.
    expect(single).toHaveLength(full.length + 3);
    expect(full.filter(({ query }) => query.includes('from "heartbeat_runs"'))).toHaveLength(0);
    for (const table of ["heartbeat_run_events", "environment_leases"]) {
      const fromTable = ({ query }: { query: string }) => query.includes(`from "${table}"`);
      const matches = full.filter(fromTable);
      expect(matches.length, table).toBeGreaterThan(0);
      for (const statement of matches) expect(single).toContainEqual(statement);
    }
    await request(app).get(url).query({ runIds: ids.slice(0, 101).join(",") }).expect(400);
  }, 30_000);

  it("bounds activity_log and heartbeat_runs reads across overlapping bursts, late settlement rows, and budget-exhaustion fallback", async () => {
    async function explainJson(query: string, parameters: unknown[], mode: "auto" | "force_generic_plan") {
      return await db.$client.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL plan_cache_mode = ${mode}`);
        if (mode === "force_generic_plan") {
          const stmtName = `plan_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
          try {
            await tx.unsafe(`PREPARE ${stmtName} AS ${query}`);
            const [meta] = await tx`
              select parameter_types::text[] as parameter_types
              from pg_prepared_statements
              where name = ${stmtName}
            `;
            const paramTypes = (meta?.parameter_types as string[] | undefined) ?? [];
            const argsSql = parameters
              .map((val, idx) => {
                const typ = paramTypes[idx] ?? "text";
                if (val === null || val === undefined) return `NULL::${typ}`;
                if (val instanceof Date) return `'${val.toISOString()}'::${typ}`;
                if (Array.isArray(val)) {
                  return `ARRAY[${val.map((v) => `'${String(v).replace(/'/g, "''")}'`).join(",")}]::${typ}`;
                }
                return `'${String(val).replace(/'/g, "''")}'::${typ}`;
              })
              .join(", ");
            const execSql = parameters.length > 0 ? `EXECUTE ${stmtName}(${argsSql})` : `EXECUTE ${stmtName}`;
            const rows = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${execSql}`);
            return (Object.values(rows[0] as Record<string, unknown>)[0] as Array<{ Plan: Plan }>)[0]!.Plan;
          } finally {
            await tx.unsafe(`DEALLOCATE ${stmtName}`).catch(() => {});
          }
        }
        const rows = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, parameters as never[]);
        return (Object.values(rows[0] as Record<string, unknown>)[0] as Array<{ Plan: Plan }>)[0]!.Plan;
      });
    }

    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "WalkPerfCo", issuePrefix: `WP${companyId.slice(0, 4)}` });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "WalkAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const [
      nativeTask,
      overlappingBurstTask,
      lateOutOfOrderTask,
      budgetExhaustedFallbackTask,
      foreignConvTask,
      noiseTask,
    ] = await db.insert(issues).values([
      {
        companyId,
        title: "Direct native task with mixed null run_id activity",
        status: "in_progress",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: "user-native",
        conversationState: "active",
      },
      {
        companyId,
        title: "Overlapping company-scoped runs (09:00 run logs at 11:00 behind 10:00 run noon burst)",
        status: "in_progress",
        assigneeAgentId: agentId,
      },
      {
        companyId,
        title: "Out-of-order late settlement activity task",
        status: "in_progress",
        assigneeAgentId: agentId,
      },
      {
        companyId,
        title: "Conversation task exceeding 868-row walk budget so correctness fallback runs",
        status: "in_progress",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: "user-budget-fallback",
        conversationState: "active",
      },
      {
        companyId,
        title: "Foreign conversation task",
        status: "in_progress",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: "user-foreign",
        conversationState: "active",
      },
      {
        companyId,
        title: "Noise task",
        status: "in_progress",
        assigneeAgentId: agentId,
      },
    ]).returning();

    const ctxBlob = makeIncompressibleBlob(16);
    const resBlob = makeIncompressibleBlob(10);

    await db.execute(sql`
      insert into heartbeat_runs (company_id, agent_id, scope_kind, issue_id, native_issue_id, runtime_mode, status, created_at)
      select ${companyId}::uuid, ${agentId}::uuid, 'company', null, ${noiseTask!.id}::uuid, 'native', 'succeeded',
        '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
      from generate_series(1, 2000) n
    `);

    // 1. nativeTask: 200 runs + 2,400 activity rows interleaved with 9,600 null-run_id rows.
    await db.execute(sql`
      insert into heartbeat_runs (
        company_id, agent_id, scope_kind, issue_id, native_issue_id, runtime_mode, status,
        created_at, started_at, finished_at, context_snapshot, result_json, usage_json
      )
      select
        ${companyId}::uuid,
        ${agentId}::uuid,
        'company',
        null,
        ${nativeTask!.id}::uuid,
        'native',
        'succeeded',
        '2026-02-01T00:00:00Z'::timestamptz + n * interval '1 minute',
        '2026-02-01T00:00:00Z'::timestamptz + n * interval '1 minute',
        '2026-02-01T00:00:30Z'::timestamptz + n * interval '1 minute',
        jsonb_build_object('issueId', ${nativeTask!.id}::text, 'prompt', ${ctxBlob} || n::text),
        jsonb_build_object('stopReason', 'completed', 'transcript', ${resBlob} || n::text),
        jsonb_build_object('inputTokens', 4000, 'outputTokens', 900)
      from generate_series(1, 200) n
    `);
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, details, created_at)
      select
        ${companyId}::uuid,
        'agent',
        ${agentId}::text,
        'issue.updated',
        'issue',
        case when m = 0 then ${nativeTask!.id}::text else ${noiseTask!.id}::text end,
        case when m = 0 then hr.id else null end,
        jsonb_build_object('ok', true, 'pad', repeat('x', 280)),
        hr.created_at + k * interval '2 seconds' + m * interval '100 milliseconds'
      from heartbeat_runs hr
      cross join generate_series(1, 12) k
      cross join generate_series(0, 4) m
      where hr.company_id = ${companyId}::uuid
        and hr.issue_id = ${nativeTask!.id}::uuid
    `);

    // 2. Company-scoped runs (issue_id = null, native_issue_id = null) for overlappingBurstTask & lateOutOfOrderTask.
    await db.execute(sql`
      insert into heartbeat_runs (
        company_id, agent_id, scope_kind, issue_id, native_issue_id, runtime_mode, status,
        created_at, started_at, finished_at, context_snapshot, result_json
      )
      select
        ${companyId}::uuid,
        ${agentId}::uuid,
        'company',
        null,
        null,
        'native',
        'succeeded',
        '2026-02-02T00:00:00Z'::timestamptz + n * interval '1 minute',
        '2026-02-02T00:00:00Z'::timestamptz + n * interval '1 minute',
        '2026-02-02T00:00:30Z'::timestamptz + n * interval '1 minute',
        jsonb_build_object('wakeReason', 'routine_scheduled', 'slot', n, 'prompt', ${ctxBlob} || n::text),
        jsonb_build_object('stopReason', 'completed', 'transcript', ${resBlob} || n::text)
      from generate_series(1, 180) n
    `);
    const [overlapOlder, overlapRunB0900, overlapRunA1000] = await db.insert(heartbeatRuns).values([
      {
        companyId,
        agentId,
        scopeKind: "company",
        runtimeMode: "native",
        status: "succeeded",
        createdAt: new Date("2026-02-03T08:00:00Z"),
        contextSnapshot: { wakeReason: "routine_scheduled" },
      },
      {
        companyId,
        agentId,
        scopeKind: "company",
        runtimeMode: "native",
        status: "succeeded",
        createdAt: new Date("2026-02-03T09:00:00Z"),
        contextSnapshot: { wakeReason: "routine_scheduled" },
      },
      {
        companyId,
        agentId,
        scopeKind: "company",
        runtimeMode: "native",
        status: "succeeded",
        createdAt: new Date("2026-02-03T10:00:00Z"),
        contextSnapshot: { wakeReason: "routine_scheduled" },
      },
    ]).returning();

    // Seed older background history on overlappingBurstTask before 08:30,
    // Run B (started 09:00) touching once at 11:00, and Run A (started 10:00) logging 320 rows at 12:00 noon.
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, details, created_at)
      select
        ${companyId}::uuid, 'agent', ${agentId}::text, 'issue.updated', 'issue',
        ${overlappingBurstTask!.id}::text, hr.id, '{"bg":true}'::jsonb,
        hr.created_at + k * interval '1 second'
      from heartbeat_runs hr
      cross join generate_series(1, 8) k
      where hr.company_id = ${companyId}::uuid
        and hr.scope_kind = 'company'
        and hr.issue_id is null
        and hr.native_issue_id is null
        and hr.created_at < '2026-02-03T00:00:00Z'::timestamptz
    `);
    await db.insert(activityLog).values([
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: overlappingBurstTask!.id,
        runId: overlapOlder!.id,
        createdAt: new Date("2026-02-03T08:15:00Z"),
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: overlappingBurstTask!.id,
        runId: overlapRunB0900!.id,
        createdAt: new Date("2026-02-03T11:00:00Z"),
      },
    ]);
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, details, created_at)
      select
        ${companyId}::uuid, 'agent', ${agentId}::text, 'issue.updated', 'issue',
        ${overlappingBurstTask!.id}::text, ${overlapRunA1000!.id}::uuid,
        jsonb_build_object('noonBurst', k, 'pad', repeat('a', 240)),
        '2026-02-03T12:00:00Z'::timestamptz + k * interval '20 milliseconds'
      from generate_series(1, 320) k
    `);

    // 3. lateOutOfOrderTask: oldest run logs 95 late settlement rows after 2nd-newest run, newest logs 30 rows.
    const routineLatestThree = await db.execute<{ id: string; created_at: string }>(sql`
      select id, created_at
      from heartbeat_runs
      where company_id = ${companyId}::uuid
        and scope_kind = 'company'
        and issue_id is null
        and native_issue_id is null
        and created_at < '2026-02-03T00:00:00Z'::timestamptz
      order by created_at desc, id desc
      limit 3
    `);
    const routineOldest = await db.execute<{ id: string }>(sql`
      select id
      from heartbeat_runs
      where company_id = ${companyId}::uuid
        and scope_kind = 'company'
        and issue_id is null
        and native_issue_id is null
        and created_at < '2026-02-03T00:00:00Z'::timestamptz
      order by created_at asc, id asc
      limit 1
    `);
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, details, created_at)
      select
        ${companyId}::uuid, 'agent', ${agentId}::text, 'issue.updated', 'issue',
        ${lateOutOfOrderTask!.id}::text, hr.id, '{"ok":true}'::jsonb,
        hr.created_at + k * interval '1 second'
      from heartbeat_runs hr
      cross join generate_series(1, 10) k
      where hr.company_id = ${companyId}::uuid
        and hr.scope_kind = 'company'
        and hr.issue_id is null
        and hr.native_issue_id is null
        and hr.created_at < '2026-02-03T00:00:00Z'::timestamptz
        and hr.id <> ${routineLatestThree[0]!.id}::uuid
    `);
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, details, created_at)
      select
        ${companyId}::uuid, 'agent', ${agentId}::text, 'issue.updated', 'issue',
        ${lateOutOfOrderTask!.id}::text, ${routineOldest[0]!.id}::uuid, '{"lateSettlement":true}'::jsonb,
        ${new Date(routineLatestThree[1]!.created_at).toISOString()}::timestamptz + interval '20 seconds' + k * interval '100 milliseconds'
      from generate_series(1, 95) k
    `);
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, details, created_at)
      select
        ${companyId}::uuid, 'agent', ${agentId}::text, 'issue.updated', 'issue',
        ${lateOutOfOrderTask!.id}::text, ${routineLatestThree[0]!.id}::uuid, '{"ok":true}'::jsonb,
        ${new Date(routineLatestThree[0]!.created_at).toISOString()}::timestamptz + k * interval '100 milliseconds'
      from generate_series(1, 30) k
    `);

    // 4. budgetExhaustedFallbackTask: two qualifying activity-linked conversation runs separated by >950 rows of
    // non-qualifying foreign-conversation activity so the 868-row walk ends with exhausted = false and falls back cleanly.
    const [qualOlderConvRun, qualNewerConvRun] = await db.insert(heartbeatRuns).values([
      {
        companyId,
        agentId,
        scopeKind: "company",
        runtimeMode: "native",
        status: "succeeded",
        createdAt: new Date("2026-02-04T01:00:00Z"),
        contextSnapshot: { issueId: budgetExhaustedFallbackTask!.id },
      },
      {
        companyId,
        agentId,
        scopeKind: "company",
        runtimeMode: "native",
        status: "succeeded",
        createdAt: new Date("2026-02-04T03:00:00Z"),
        contextSnapshot: { issueId: budgetExhaustedFallbackTask!.id },
      },
    ]).returning();
    // Bypass the scope trigger only to keep issue_id = null on these two conversation-context runs,
    // exercising the activity-linked conversation arm directly across the >868-row budget boundary.
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`
        update heartbeat_runs
        set scope_kind = 'company', issue_id = null
        where id in (${qualOlderConvRun!.id}::uuid, ${qualNewerConvRun!.id}::uuid)
      `);
    });
    const [foreignConvRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      issueId: foreignConvTask!.id,
      nativeIssueId: foreignConvTask!.id,
      runtimeMode: "native",
      status: "succeeded",
      createdAt: new Date("2026-02-04T02:00:00Z"),
    }).returning();
    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: agentId,
      action: "issue.updated",
      entityType: "issue",
      entityId: budgetExhaustedFallbackTask!.id,
      runId: qualOlderConvRun!.id,
      createdAt: new Date("2026-02-04T01:05:00Z"),
    });
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, details, created_at)
      select
        ${companyId}::uuid, 'agent', ${agentId}::text, 'issue.updated', 'issue',
        ${budgetExhaustedFallbackTask!.id}::text, ${foreignConvRun!.id}::uuid, '{"foreignNoise":true}'::jsonb,
        '2026-02-04T02:00:00Z'::timestamptz + k * interval '50 milliseconds'
      from generate_series(1, 950) k
    `);
    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: agentId,
      action: "issue.updated",
      entityType: "issue",
      entityId: budgetExhaustedFallbackTask!.id,
      runId: qualNewerConvRun!.id,
      createdAt: new Date("2026-02-04T03:05:00Z"),
    });

    await db.execute(sql`analyze`);

    const svc = activityService(db);
    const convIds = new Set([nativeTask!.id, budgetExhaustedFallbackTask!.id]);
    const oracleNative = (await svc.runsForIssue(companyId, nativeTask!.id, null, undefined, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: convIds,
    })).slice(0, 2);
    const oracleOverlap = (await svc.runsForIssue(companyId, overlappingBurstTask!.id, null, undefined, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: convIds,
    })).slice(0, 2);
    const oracleLate = (await svc.runsForIssue(companyId, lateOutOfOrderTask!.id, null, undefined, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: convIds,
    })).slice(0, 2);
    const oracleFallback = (await svc.runsForIssue(companyId, budgetExhaustedFallbackTask!.id, null, undefined, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: convIds,
    })).slice(0, 2);

    expect(oracleOverlap.map((r) => r.runId)).toEqual([overlapRunA1000!.id, overlapRunB0900!.id]);
    expect(oracleLate.map((r) => r.runId)).toEqual(routineLatestThree.slice(0, 2).map((r) => r.id));
    expect(oracleFallback.map((r) => r.runId)).toEqual([qualNewerConvRun!.id, qualOlderConvRun!.id]);

    queries.length = 0;
    capture = true;
    const boundedNative = await svc.runsForIssue(companyId, nativeTask!.id, null, 2, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: convIds,
    });
    const nativeQuery = queries.find(({ query }) => /from "heartbeat_runs"/i.test(query))!;
    queries.length = 0;
    const boundedOverlap = await svc.runsForIssue(companyId, overlappingBurstTask!.id, null, 2, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: convIds,
    });
    const overlapQuery = queries.find(({ query }) => /from "heartbeat_runs"/i.test(query))!;
    queries.length = 0;
    const boundedLate = await svc.runsForIssue(companyId, lateOutOfOrderTask!.id, null, 2, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: convIds,
    });
    const lateQuery = queries.find(({ query }) => /from "heartbeat_runs"/i.test(query))!;
    queries.length = 0;
    const boundedFallback = await svc.runsForIssue(companyId, budgetExhaustedFallbackTask!.id, null, 2, undefined, {
      skipLivenessBackfill: true,
      conversationIssueIds: convIds,
    });
    queries.length = 0;
    const batchedFast = await svc.runsForIssues(
      companyId,
      [nativeTask!.id, overlappingBurstTask!.id, lateOutOfOrderTask!.id],
      null,
      2,
      { skipLivenessBackfill: true, conversationIssueIds: convIds },
    );
    const batchedFastQuery = queries.find(({ query }) => /from "heartbeat_runs"/i.test(query))!;
    capture = false;

    const batchedWithFallback = await svc.runsForIssues(
      companyId,
      [overlappingBurstTask!.id, budgetExhaustedFallbackTask!.id],
      null,
      2,
      { skipLivenessBackfill: true, conversationIssueIds: convIds },
    );

    expect(boundedNative).toEqual(oracleNative);
    expect(boundedOverlap).toEqual(oracleOverlap);
    expect(boundedLate).toEqual(oracleLate);
    expect(boundedFallback).toEqual(oracleFallback);
    expect(batchedFast.get(nativeTask!.id)).toEqual(oracleNative);
    expect(batchedFast.get(overlappingBurstTask!.id)).toEqual(oracleOverlap);
    expect(batchedFast.get(lateOutOfOrderTask!.id)).toEqual(oracleLate);
    expect(batchedWithFallback.get(overlappingBurstTask!.id)).toEqual(oracleOverlap);
    expect(batchedWithFallback.get(budgetExhaustedFallbackTask!.id)).toEqual(oracleFallback);

    for (const [label, captured, maxBuffers] of [
      ["single nativeTask", nativeQuery, 140],
      ["single overlappingBurstTask", overlapQuery, 240],
      ["single lateOutOfOrderTask", lateQuery, 180],
      ["batched fast 3-task runsForIssues", batchedFastQuery, 520],
    ] as const) {
      for (const mode of ["auto", "force_generic_plan"] as const) {
        const plan = await explainJson(captured.query, captured.parameters, mode);
        const nodes = collectPlanNodes(plan);
        const totalBuffers = (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0);
        expect(nodes.some((n) => n["Index Name"] === "activity_log_run_id_idx"), `${label} (${mode}) run_id_idx`).toBe(false);
        expect(nodes.some((n) => n["Index Name"] === "heartbeat_runs_company_created_at_desc_idx"), `${label} (${mode}) company_created_idx`).toBe(false);
        expect(
          nodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "heartbeat_runs" && (n["Actual Loops"] ?? 0) > 0),
          `${label} (${mode}) heartbeat_runs Seq Scan`,
        ).toBe(false);
        expect(totalBuffers, `${label} (${mode}) buffers=${totalBuffers}`).toBeLessThan(maxBuffers);
      }
    }
  }, 60_000);

  async function explainWorkPreviewPlan(query: string, parameters: unknown[], mode: "auto" | "force_generic_plan"): Promise<Plan> {
    return await db.$client.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL plan_cache_mode = ${mode}`);
      if (mode === "force_generic_plan") {
        const stmtName = `plan_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        try {
          await tx.unsafe(`PREPARE ${stmtName} AS ${query}`);
          const [meta] = await tx`select parameter_types::text[] as parameter_types from pg_prepared_statements where name = ${stmtName}`;
          const paramTypes = (meta?.parameter_types as string[] | undefined) ?? [];
          const argsSql = parameters.map((val, idx) => {
            const typ = paramTypes[idx] ?? "text";
            if (val === null || val === undefined) return `NULL::${typ}`;
            if (val instanceof Date) return `'${val.toISOString()}'::${typ}`;
            if (Array.isArray(val)) return `ARRAY[${val.map((v) => `'${String(v).replace(/'/g, "''")}'`).join(",")}]::${typ}`;
            return `'${String(val).replace(/'/g, "''")}'::${typ}`;
          }).join(", ");
          const execSql = parameters.length > 0 ? `EXECUTE ${stmtName}(${argsSql})` : `EXECUTE ${stmtName}`;
          const rows = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${execSql}`);
          return (Object.values(rows[0] as Record<string, unknown>)[0] as Array<{ Plan: Plan }>)[0]!.Plan;
        } finally {
          await tx.unsafe(`DEALLOCATE ${stmtName}`).catch(() => {});
        }
      }
      const rows = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, parameters as never[]);
      return (Object.values(rows[0] as Record<string, unknown>)[0] as Array<{ Plan: Plan }>)[0]!.Plan;
    });
  }

  async function seedBulkWorkPreviewEvents(input: {
    companyId: string; agentId: string; bulkRunIds: readonly string[]; eventsPerRun: number; largeOutputBlob: string;
  }) {
    const { companyId, agentId, bulkRunIds, eventsPerRun, largeOutputBlob } = input;
    await db.execute(sql`
      insert into heartbeat_run_events (company_id, run_id, agent_id, seq, event_type, payload)
      select ${companyId}::uuid, r.run_id, ${agentId}::uuid, g,
        case when g % 3 = 1 then 'tool.execution.started' when g % 3 = 2 then 'tool.execution.completed' else 'item.completed' end,
        case
          when g % 3 = 1 then jsonb_build_object('prpEvent', jsonb_build_object(
            'schema', 'paperclip.prp.event.v1', 'schemaVersion', 1, 'runId', r.run_id::text,
            'emittedAt', '2026-06-01T00:00:01.000Z', 'eventType', 'tool.execution.started',
            'payload', jsonb_build_object('schema', 'paperclip.tool.execution.v1', 'executionId', 'exec-' || g::text, 'transport', 'process', 'operation', 'read', 'target', 'src/index.ts')
          ))
          when g % 3 = 2 then jsonb_build_object('prpEvent', jsonb_build_object(
            'schema', 'paperclip.prp.event.v1', 'schemaVersion', 1, 'runId', r.run_id::text,
            'emittedAt', '2026-06-01T00:00:02.000Z', 'eventType', 'tool.execution.completed',
            'payload', jsonb_build_object('schema', 'paperclip.tool.execution.v1', 'executionId', 'exec-' || (g - 1)::text, 'transport', 'process', 'operation', 'read', 'target', 'src/index.ts', 'output', ${largeOutputBlob}::text)
          ))
          else jsonb_build_object('prpEvent', jsonb_build_object(
            'schema', 'paperclip.prp.event.v1', 'schemaVersion', 1, 'runId', r.run_id::text,
            'emittedAt', '2026-06-01T00:00:03.000Z', 'eventType', 'item.completed',
            'payload', jsonb_build_object('item', jsonb_build_object('type', 'tool_result', 'tool_use_id', 'tu-' || g::text, 'name', 'Grep', 'text', ${largeOutputBlob}::text))
          ))
        end
      from unnest(${sql.param([...bulkRunIds])}::uuid[]) as r(run_id)
      cross join generate_series(1, ${eventsPerRun}) g
    `);
  }

  async function seedParityWorkPreviewEvents(
    companyId: string, agentId: string, parityRunId: string,
  ): Promise<{ expectedMarks: WorkMark[]; itemObjectEventCount: number }> {
    const mkEv = (seq: number, eventType: string, emittedAt: string, payload: Record<string, unknown>, itemId?: string) => ({
      companyId, runId: parityRunId, agentId, seq, eventType,
      payload: { prpEvent: { schema: "paperclip.prp.event.v1", schemaVersion: 1, runId: parityRunId, emittedAt, ...(itemId ? { itemId } : {}), eventType, payload } },
    });
    await db.insert(heartbeatRunEvents).values([
      mkEv(1, "research.started", "2026-06-01T01:00:01.000Z", { schema: "paperclip.research.v1", researchId: "r-1" }),
      mkEv(2, "research.completed", "2026-06-01T01:00:02.000Z", { schema: "paperclip.research.v1", researchId: "r-1" }),
      mkEv(3, "terminal.input.sent", "2026-06-01T01:00:03.000Z", { schema: "paperclip.terminal.input_sent.v1", executionId: "term-1" }),
      mkEv(4, "memory.citation.referenced", "2026-06-01T01:00:04.000Z", { schema: "paperclip.memory.citation.v1", citationId: "cit-1" }),
      mkEv(5, "plan.updated", "2026-06-01T01:00:05.000Z", { schema: "paperclip.plan.updated.v1", planId: "plan-1" }),
      mkEv(6, "plan.updated", "2026-06-01T01:00:06.000Z", { schema: "paperclip.plan.updated.v1", planId: "" }),
      mkEv(7, "verification.recorded", "2026-06-01T01:00:07.000Z", { name: "pnpm test" }, "ver-1"),
      mkEv(8, "item.completed", "2026-06-01T01:00:08.000Z", { kind: "verification", id: "ver-2", name: "typecheck" }),
      mkEv(9, "item.completed", "2026-06-01T01:00:09.000Z", { kind: "reasoning", id: "reas-empty", text: "   " }),
      mkEv(10, "item.completed", "2026-06-01T01:00:10.000Z", { kind: "reasoning", id: "reas-ok", text: "Thinking through plan" }),
      mkEv(11, "item.completed", "2026-06-01T01:00:11.000Z", { channel: "commentary", item: { id: "comm-ok", name: "Update", text: "Checking logs" } }),
      mkEv(12, "tool.execution.started", "2026-06-01T01:00:12.000Z", { schema: "paperclip.tool.execution.v1", executionId: "p-list", transport: "process", operation: "list", target: "src" }),
      mkEv(13, "tool.execution.started", "2026-06-01T01:00:13.000Z", { schema: "paperclip.tool.execution.v1", executionId: "p-bash", transport: "process", operation: "read", target: "" }),
      mkEv(14, "item.started", "2026-06-01T01:00:14.000Z", { item: { type: "tool_use", id: "fin-1", name: "paperclip_finish" } }),
    ]);

    return {
      itemObjectEventCount: 2,
      expectedMarks: [
        { at: "2026-06-01T01:00:01.000Z", kind: "progress", name: "research" },
        { at: "2026-06-01T01:00:03.000Z", kind: "tool", name: "terminal" },
        { at: "2026-06-01T01:00:04.000Z", kind: "tool", name: "memory" },
        { at: "2026-06-01T01:00:05.000Z", kind: "progress", name: "plan" },
        { at: "2026-06-01T01:00:07.000Z", kind: "check", name: "pnpm test" },
        { at: "2026-06-01T01:00:08.000Z", kind: "check", name: "typecheck" },
        { at: "2026-06-01T01:00:10.000Z", kind: "progress", name: null },
        { at: "2026-06-01T01:00:11.000Z", kind: "progress", name: "Update" },
        { at: "2026-06-01T01:00:12.000Z", kind: "tool", name: "Glob" },
        { at: "2026-06-01T01:00:13.000Z", kind: "tool", name: "Bash" },
      ],
    };
  }

  it("eliminates foldable-activity Values Scan loops and gates item/activity extraction in queryWorkPreviewsForRuns and runWorkPreview", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "WorkPreviewPerfCo", issuePrefix: "WPP" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "PreviewAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const [task] = await db.insert(issues).values({
      companyId,
      title: "Task with 60 runs and large tool_result / output payloads",
      status: "in_progress",
      assigneeAgentId: agentId,
    }).returning();

    const totalRuns = 60;
    const bulkRunCount = totalRuns - 1;
    const eventsPerBulkRun = 15;
    const itemObjectEventsPerBulkRun = eventsPerBulkRun / 3;

    const runRows = await db.insert(heartbeatRuns).values(
      Array.from({ length: totalRuns }, (_, idx) => ({
        companyId,
        agentId,
        issueId: task!.id,
        nativeIssueId: task!.id,
        runtimeMode: "native" as const,
        status: "succeeded",
        createdAt: new Date(Date.UTC(2026, 5, 1, 0, idx, 0)),
      })),
    ).returning({ id: heartbeatRuns.id });
    const runIds = runRows.map((r) => r.id);
    const bulkRunIds = runIds.slice(0, bulkRunCount);
    const parityRunId = runIds[bulkRunCount]!;

    await seedBulkWorkPreviewEvents({
      companyId,
      agentId,
      bulkRunIds,
      eventsPerRun: eventsPerBulkRun,
      largeOutputBlob: makeIncompressibleBlob(16),
    });
    const { expectedMarks, itemObjectEventCount } = await seedParityWorkPreviewEvents(
      companyId,
      agentId,
      parityRunId,
    );
    const expectedMaxItemRecordScans = bulkRunCount * itemObjectEventsPerBulkRun + itemObjectEventCount;
    const totalPreviewEvents = bulkRunCount * eventsPerBulkRun + 14;

    await db.execute(sql`analyze heartbeat_runs, heartbeat_run_events`);

    queries.length = 0;
    capture = true;
    const batchPreviews = await queryWorkPreviewsForRuns(db, companyId, runIds);
    capture = false;

    const previewQueries = queries.filter((q) => /from heartbeat_run_events/i.test(q.query));
    expect(previewQueries).toHaveLength(1);

    const [inlineRow] = await db
      .select({ preview: runWorkPreview })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, parityRunId));
    expect(batchPreviews.get(parityRunId)).toEqual(expectedMarks);
    expect(inlineRow?.preview).toEqual(expectedMarks);

    for (const mode of ["auto", "force_generic_plan"] as const) {
      const plan = await explainWorkPreviewPlan(
        previewQueries[0]!.query,
        previewQueries[0]!.parameters,
        mode,
      );
      const nodes = collectPlanNodes(plan);
      expect(
        nodes.some((node) => node["Node Type"] === "Values Scan"),
        `unexpected Values Scan in queryWorkPreviewsForRuns under ${mode}`,
      ).toBe(false);

      // The gated item `jsonb_to_record` Function Scan lives under a Result node with a One-Time Filter,
      // so its loop count is bounded by the fixture's `item`-object events (297), well below totalPreviewEvents (899).
      const gatedResultNodes = nodes.filter(
        (node) =>
          node["Node Type"] === "Result" &&
          typeof node["One-Time Filter"] === "string" &&
          node["One-Time Filter"].includes("item"),
      );
      expect(gatedResultNodes.length, `expected Result One-Time Filter on item lateral under ${mode}`).toBeGreaterThan(0);
      const gatedFnScans = gatedResultNodes.flatMap((resultNode) =>
        collectPlanNodes(resultNode).filter(
          (child) => child["Node Type"] === "Function Scan" && child["Function Name"] === "jsonb_to_record",
        ),
      );
      expect(gatedFnScans.length, `expected jsonb_to_record Function Scan under gated Result under ${mode}`).toBe(1);
      expect(gatedFnScans[0]!["Actual Loops"]).toBeLessThanOrEqual(expectedMaxItemRecordScans);
      expect(expectedMaxItemRecordScans).toBeLessThan(totalPreviewEvents / 2);
    }
  }, 60_000);
});
