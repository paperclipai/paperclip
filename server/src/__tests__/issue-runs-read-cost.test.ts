import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, applyPendingMigrations, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { activityRoutes } from "../routes/activity.js";
import { activityService } from "../services/activity.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_ISSUE_RUNS_COST_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
type Plan = { "Relation Name"?: string; "Actual Rows": number; "Actual Loops": number;
  "Rows Removed by Filter"?: number; "Rows Removed by Index Recheck"?: number; Plans?: Plan[] };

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
});
