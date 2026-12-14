import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  pluginManagedResources,
  plugins,
  projects,
  responsibilities,
  responsibilityLinks,
  routineRuns,
  routines,
  routineTriggers,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { routineService } from "../services/routines.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("routineService.list fast path", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-routines-list-fast-path-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(responsibilityLinks);
    await db.delete(responsibilities);
    await db.delete(pluginManagedResources);
    await db.delete(plugins);
    await db.delete(routineRuns);
    await db.delete(routineTriggers);
    await db.delete(routines);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("executes in a single SQL query and preserves full enrichment, precedence, filtering, and isolation", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const pluginId = randomUUID();
    const fallbackPluginId = randomUUID();
    const responsibilityId = randomUUID();
    const ownerUserId = "owner-user-1";

    await db.insert(companies).values([
      { id: companyId, name: "Primary Co", issuePrefix: "PRI" },
      { id: otherCompanyId, name: "Other Co", issuePrefix: "OTH" },
    ]);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker Agent",
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Core Project" });
    await db.insert(plugins).values([
      {
        id: pluginId,
        pluginKey: "plugin.alpha",
        packageName: "@test/plugin-alpha",
        version: "1.0.0",
        status: "ready",
        categories: [],
        manifestJson: {
          id: "plugin.alpha",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Alpha Plugin",
          description: "x".repeat(4096),
          author: "test",
          categories: [],
          capabilities: [],
          entrypoints: { worker: "./worker.js" },
        },
      },
      {
        id: fallbackPluginId,
        pluginKey: "plugin.nodisplay",
        packageName: "@test/plugin-nodisplay",
        version: "1.0.0",
        status: "ready",
        categories: [],
        manifestJson: {
          id: "plugin.nodisplay",
          apiVersion: 1,
          version: "1.0.0",
          author: "test",
          categories: [],
          capabilities: [],
          entrypoints: { worker: "./worker.js" },
        } as any,
      },
    ]);

    const t0 = new Date("2026-01-01T00:00:00.000Z");
    const t1 = new Date("2026-01-02T00:00:00.000Z");
    const t2 = new Date("2026-01-03T00:00:00.000Z");
    const t3 = new Date("2026-01-04T00:00:00.000Z");

    const rExecId = randomUUID();
    const rLegacyId = randomUUID();
    const rEmptyId = randomUUID();
    const rOtherId = randomUUID();

    await db.insert(routines).values([
      {
        id: rExecId,
        companyId,
        projectId,
        assigneeAgentId: agentId,
        title: "Alpha 100%_check",
        description: "Runs execution bound check",
        status: "active",
        responsibleUserId: ownerUserId,
        updatedAt: t3,
        createdAt: t0,
      },
      {
        id: rLegacyId,
        companyId,
        projectId: null,
        assigneeAgentId: agentId,
        title: "Beta Legacy",
        description: "Uses legacy context snapshot",
        status: "paused",
        responsibleUserId: "other-user",
        updatedAt: t2,
        createdAt: t0,
      },
      {
        id: rEmptyId,
        companyId,
        projectId: null,
        assigneeAgentId: null,
        title: "Gamma Empty",
        description: null,
        status: "paused",
        updatedAt: t1,
        createdAt: t0,
      },
      {
        id: rOtherId,
        companyId: otherCompanyId,
        title: "Other Company Routine",
        status: "active",
        updatedAt: t3,
        createdAt: t0,
      },
    ]);

    const trig1Id = randomUUID();
    const trig2Id = randomUUID();
    const trigArchivedId = randomUUID();
    await db.insert(routineTriggers).values([
      {
        id: trig2Id,
        companyId,
        routineId: rExecId,
        kind: "webhook",
        label: "Second Trigger",
        enabled: true,
        archived: false,
        createdAt: t2,
      },
      {
        id: trig1Id,
        companyId,
        routineId: rExecId,
        kind: "schedule",
        label: "First Trigger",
        enabled: true,
        archived: false,
        cronExpression: "0 * * * *",
        timezone: "UTC",
        nextRunAt: t3,
        lastFiredAt: t2,
        lastResult: "ok",
        createdAt: t1,
      },
      {
        id: trigArchivedId,
        companyId,
        routineId: rExecId,
        kind: "schedule",
        label: "Archived Trigger",
        enabled: false,
        archived: true,
        createdAt: t0,
      },
    ]);

    const execRunId = randomUUID();
    const legacyRunId = randomUUID();
    const invalidCtxRunId = randomUUID();
    const doneRunId = randomUUID();

    const execIssueId = randomUUID();
    const execLegacyShadowIssueId = randomUUID();
    const legacyIssueId = randomUUID();
    const hiddenIssueId = randomUUID();
    const linkedIssueId = randomUUID();

    await db.insert(heartbeatRuns).values([
      { id: execRunId, companyId, agentId, status: "running", contextSnapshot: { issueId: execIssueId }, createdAt: t2 },
      { id: legacyRunId, companyId, agentId, status: "queued", contextSnapshot: { issueId: legacyIssueId }, createdAt: t2 },
      { id: invalidCtxRunId, companyId, agentId, status: "running", contextSnapshot: { issueId: "not-a-valid-uuid" }, createdAt: t2 },
      { id: doneRunId, companyId, agentId, status: "succeeded", contextSnapshot: { issueId: hiddenIssueId }, createdAt: t3 },
    ]);

    await db.insert(issues).values([
      {
        id: execIssueId,
        companyId,
        projectId,
        title: "Bound Live Issue",
        identifier: "PRI-1",
        issueNumber: 1,
        status: "in_progress",
        priority: "high",
        originKind: "routine_execution",
        originId: rExecId,
        originFingerprint: "fp-bound",
        executionRunId: execRunId,
        updatedAt: t2,
        createdAt: t1,
      },
      {
        id: execLegacyShadowIssueId,
        companyId,
        projectId,
        title: "Newer Legacy Shadow",
        identifier: "PRI-2",
        issueNumber: 2,
        status: "in_progress",
        priority: "medium",
        originKind: "routine_execution",
        originId: rExecId,
        originFingerprint: "fp-shadow",
        executionRunId: null,
        updatedAt: t3,
        createdAt: t3,
      },
      {
        id: legacyIssueId,
        companyId,
        title: "Legacy Live Issue",
        identifier: "PRI-3",
        issueNumber: 3,
        status: "todo",
        priority: "low",
        originKind: "routine_execution",
        originId: rLegacyId,
        originFingerprint: "fp-legacy",
        executionRunId: null,
        updatedAt: t2,
        createdAt: t1,
      },
      {
        id: hiddenIssueId,
        companyId,
        title: "Hidden Issue",
        identifier: "PRI-4",
        issueNumber: 4,
        status: "in_progress",
        priority: "medium",
        originKind: "routine_execution",
        originId: rEmptyId,
        originFingerprint: "fp-hidden",
        hiddenAt: t2,
        updatedAt: t3,
        createdAt: t1,
      },
      {
        id: linkedIssueId,
        companyId,
        projectId,
        title: "Latest Run Issue",
        identifier: "PRI-5",
        issueNumber: 5,
        status: "done",
        priority: "medium",
        originKind: "routine_execution",
        originId: rExecId,
        originFingerprint: "fp-done",
        updatedAt: t3,
        createdAt: t2,
      },
    ]);

    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      status: "scheduled_retry",
      contextSnapshot: { issueId: execLegacyShadowIssueId },
      createdAt: t3,
    });

    const olderRunId = randomUUID();
    const latestRunId = randomUUID();
    await db.insert(routineRuns).values([
      {
        id: olderRunId,
        companyId,
        routineId: rExecId,
        triggerId: trig1Id,
        source: "schedule",
        status: "completed",
        triggeredAt: t1,
        createdAt: t1,
        updatedAt: t1,
      },
      {
        id: latestRunId,
        companyId,
        routineId: rExecId,
        triggerId: trig1Id,
        source: "schedule",
        status: "completed",
        triggeredAt: t3,
        linkedIssueId,
        triggerPayload: { key: "val" },
        createdAt: t3,
        updatedAt: t3,
      },
    ]);

    await db.insert(pluginManagedResources).values([
      {
        id: randomUUID(),
        companyId,
        pluginId,
        pluginKey: "plugin.alpha",
        resourceKind: "routine",
        resourceKey: "alpha-res",
        resourceId: rExecId,
        defaultsJson: { foo: 1 },
      },
      {
        id: randomUUID(),
        companyId,
        pluginId: fallbackPluginId,
        pluginKey: "plugin.nodisplay",
        resourceKind: "routine",
        resourceKey: "fallback-res",
        resourceId: rLegacyId,
        defaultsJson: {},
      },
    ]);

    await db.insert(responsibilities).values({
      id: responsibilityId,
      companyId,
      ownerUserId,
      title: "Ops",
      status: "active",
    });
    await db.insert(responsibilityLinks).values({
      id: randomUUID(),
      companyId,
      responsibilityId,
      routineId: rExecId,
    });

    let queryCount = 0;
    const countedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "execute" || prop === "select") {
          return (...args: unknown[]) => {
            queryCount += 1;
            return (target[prop] as (...inner: unknown[]) => unknown)(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const svc = routineService(countedDb);
    const items = await svc.list(companyId);

    expect(queryCount).toBe(1);
    expect(items.map((r) => r.id)).toEqual([rExecId, rLegacyId, rEmptyId]);

    const execItem = items[0]!;
    expect(execItem.triggers.map((t) => t.id)).toEqual([trig1Id, trig2Id]);
    expect(execItem.triggers[0]!.nextRunAt).toBeInstanceOf(Date);
    expect(execItem.triggers[0]!.lastFiredAt).toBeInstanceOf(Date);
    expect(execItem.lastRun?.id).toBe(latestRunId);
    expect(execItem.lastRun?.createdAt).toBeInstanceOf(Date);
    expect(execItem.lastRun?.trigger).toEqual({ id: trig1Id, kind: "schedule", label: "First Trigger" });
    expect(execItem.lastRun?.linkedIssue?.id).toBe(linkedIssueId);
    expect(execItem.activeIssue?.id).toBe(execIssueId);
    expect(execItem.managedByPlugin?.pluginDisplayName).toBe("Alpha Plugin");

    const legacyItem = items[1]!;
    expect(legacyItem.activeIssue?.id).toBe(legacyIssueId);
    expect(legacyItem.lastRun).toBeNull();
    expect(legacyItem.triggers).toEqual([]);
    expect(legacyItem.managedByPlugin?.pluginDisplayName).toBe("plugin.nodisplay");

    const emptyItem = items[2]!;
    expect(emptyItem.activeIssue).toBeNull();
    expect(emptyItem.lastRun).toBeNull();
    expect(emptyItem.triggers).toEqual([]);
    expect(emptyItem.managedByPlugin).toBeNull();

    const filteredByQuery = await svc.list(companyId, { query: "100%_check" });
    expect(filteredByQuery.map((r) => r.id)).toEqual([rExecId]);

    const filteredByResp = await svc.list(companyId, { responsibilityId, ownerUserId });
    expect(filteredByResp.map((r) => r.id)).toEqual([rExecId]);

    const filteredUnfiled = await svc.list(companyId, { unfiled: true, ownerUserId });
    expect(filteredUnfiled.map((r) => r.id)).toEqual([rLegacyId, rEmptyId]);
  });

  it("uses indexed lateral and partial index plans under force_generic_plan at realistic volume", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Scale Co", issuePrefix: "SCL" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Scale Agent",
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    });

    const now = Date.now();
    const routineRows = Array.from({ length: 50 }, (_, i) => ({
      id: randomUUID(),
      companyId,
      assigneeAgentId: agentId,
      title: `Scale Routine ${i}`,
      status: "active",
      updatedAt: new Date(now - i * 60_000),
      createdAt: new Date(now - i * 120_000),
    }));
    await db.insert(routines).values(routineRows);

    const runRows = [];
    for (const r of routineRows) {
      for (let k = 0; k < 60; k++) {
        const ts = new Date(now - (60 - k) * 60_000);
        runRows.push({
          id: randomUUID(),
          companyId,
          routineId: r.id,
          source: "schedule",
          status: "completed",
          triggeredAt: ts,
          createdAt: ts,
          updatedAt: ts,
        });
      }
    }
    for (let i = 0; i < runRows.length; i += 500) {
      await db.insert(routineRuns).values(runRows.slice(i, i + 500));
    }

    const hbRows = Array.from({ length: 2000 }, (_, i) => ({
      id: randomUUID(),
      companyId,
      agentId,
      status: i < 3 ? "running" : "succeeded",
      contextSnapshot: { issueId: randomUUID() },
      createdAt: new Date(now - i * 10_000),
    }));
    for (let i = 0; i < hbRows.length; i += 500) {
      await db.insert(heartbeatRuns).values(hbRows.slice(i, i + 500));
    }

    const issueRows = Array.from({ length: 1000 }, (_, i) => ({
      id: randomUUID(),
      companyId,
      title: `Scale Execution ${i}`,
      identifier: `SCL-${i + 1}`,
      issueNumber: i + 1,
      status: i < 2 ? "in_progress" : "done",
      originKind: "routine_execution",
      originId: routineRows[i % routineRows.length]!.id,
      originFingerprint: `fp-scale-${i}`,
      executionRunId: i < 2 ? hbRows[i]!.id : null,
      updatedAt: new Date(now - i * 10_000),
      createdAt: new Date(now - i * 10_000),
    }));
    for (let i = 0; i < issueRows.length; i += 500) {
      await db.insert(issues).values(issueRows.slice(i, i + 500));
    }

    await db.execute(sql`ANALYZE routines, routine_triggers, routine_runs, issues, heartbeat_runs, plugin_managed_resources, plugins`);

    const planText = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL plan_cache_mode = force_generic_plan`);
      await tx.execute(sql.raw(`DEALLOCATE ALL`));
      await tx.execute(
        sql.raw(`
          PREPARE routines_list_plan(uuid) AS
          WITH matched_routines AS MATERIALIZED (
            SELECT * FROM routines WHERE company_id = $1 ORDER BY updated_at DESC, title ASC
          ),
          live_runs AS MATERIALIZED (
            SELECT
              hr.id,
              CASE
                WHEN (hr.context_snapshot ->> 'issueId') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
                THEN (hr.context_snapshot ->> 'issueId')::uuid
                ELSE NULL
              END AS ctx_issue_id
            FROM heartbeat_runs hr
            WHERE hr.company_id = $1 AND hr.status IN ('queued', 'running', 'scheduled_retry')
          ),
          active_issue_candidates AS (
            SELECT 0 AS match_priority, i.origin_id, i.id, i.identifier, i.title, i.status, i.priority, i.updated_at, i.created_at
            FROM issues i
            INNER JOIN live_runs lr ON lr.id = i.execution_run_id
            WHERE i.company_id = $1
              AND i.origin_kind = 'routine_execution'
              AND i.origin_id IS NOT NULL
              AND i.execution_run_id IS NOT NULL
              AND i.hidden_at IS NULL
              AND i.harness_kind IS NULL
              AND i.status IN ('backlog', 'todo', 'in_progress', 'in_review', 'blocked')
            UNION ALL
            SELECT 1 AS match_priority, i.origin_id, i.id, i.identifier, i.title, i.status, i.priority, i.updated_at, i.created_at
            FROM live_runs lr
            INNER JOIN issues i ON i.id = lr.ctx_issue_id
            WHERE lr.ctx_issue_id IS NOT NULL
              AND i.company_id = $1
              AND i.origin_kind = 'routine_execution'
              AND i.origin_id IS NOT NULL
              AND i.hidden_at IS NULL
              AND i.harness_kind IS NULL
              AND i.status IN ('backlog', 'todo', 'in_progress', 'in_review', 'blocked')
          ),
          active_issues AS (
            SELECT DISTINCT ON (origin_id) origin_id, id, identifier, title, status, priority, updated_at
            FROM active_issue_candidates
            ORDER BY origin_id, match_priority ASC, updated_at DESC, created_at DESC
          )
          SELECT r.id, lr.id AS last_run_id, ai.id AS active_issue_id
          FROM matched_routines r
          LEFT JOIN LATERAL (
            SELECT rr.id
            FROM routine_runs rr
            WHERE rr.company_id = $1 AND rr.routine_id = r.id
            ORDER BY rr.created_at DESC, rr.id DESC
            LIMIT 1
          ) lr ON true
          LEFT JOIN active_issues ai ON ai.origin_id = r.id::text
          ORDER BY r.updated_at DESC, r.title ASC
        `),
      );
      const rows = (await tx.execute(
        sql.raw(`EXPLAIN (ANALYZE, BUFFERS) EXECUTE routines_list_plan('${companyId}')`),
      )) as unknown as Array<{ "QUERY PLAN": string }>;
      return rows.map((r) => r["QUERY PLAN"]).join("\n");
    });

    expect(planText).toContain("routine_runs_company_routine_idx");
    expect(planText).toContain("heartbeat_runs_company_live_ctx_issue_idx");
    expect(planText).toContain("issues_open_routine_execution_uq");
    expect(planText).not.toContain("Seq Scan on heartbeat_runs");
    expect(planText).not.toContain("Seq Scan on routine_runs");
  });
});
