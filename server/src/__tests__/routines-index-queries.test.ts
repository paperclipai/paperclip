import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  routineRevisions,
  routineRuns,
  routines,
  routineTriggers,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";
import { routineService } from "../services/routines.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
if (!embeddedPostgresSupport.supported) {
  console.warn(`Skipping routines-index-queries embedded Postgres tests: ${embeddedPostgresSupport.reason}`);
}
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("routineService composite-index alignment and redundant lookup elimination", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let otherCompanyId: string;
  let agentId: string;
  let routineId: string;
  let otherRoutineId: string;
  let expectedNewestRunIds: string[];
  let expectedActiveTriggerIds: string[];

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-routines-index-");
    db = createDb(temporary.connectionString, {
      maxConnections: 1,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    companyId = randomUUID();
    otherCompanyId = randomUUID();
    agentId = randomUUID();
    routineId = randomUUID();
    otherRoutineId = randomUUID();

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Routines Index Primary",
        issuePrefix: `RI${companyId.slice(0, 6)}`,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: otherCompanyId,
        name: "Routines Index Secondary",
        issuePrefix: `RS${otherCompanyId.slice(0, 6)}`,
        requireBoardApprovalForNewAgents: false,
      },
    ]);

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Routine Index Agent",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } },
    });

    await db.insert(routines).values([
      {
        id: routineId,
        companyId,
        title: "Primary Routine",
        assigneeAgentId: agentId,
        status: "active",
      },
      {
        id: otherRoutineId,
        companyId: otherCompanyId,
        title: "Secondary Routine",
        status: "active",
      },
    ]);

    const baseTime = new Date("2026-01-01T00:00:00.000Z").getTime();
    const activeTrigger1 = randomUUID();
    const activeTrigger2 = randomUUID();
    const archivedTrigger = randomUUID();
    expectedActiveTriggerIds = [activeTrigger1, activeTrigger2];

    await db.insert(routineTriggers).values([
      {
        id: activeTrigger1,
        companyId,
        routineId,
        kind: "schedule",
        label: "Morning",
        enabled: true,
        archived: false,
        createdAt: new Date(baseTime + 1_000),
      },
      {
        id: activeTrigger2,
        companyId,
        routineId,
        kind: "schedule",
        label: "Evening",
        enabled: true,
        archived: false,
        createdAt: new Date(baseTime + 2_000),
      },
      {
        id: archivedTrigger,
        companyId,
        routineId,
        kind: "schedule",
        label: "Archived",
        enabled: false,
        archived: true,
        createdAt: new Date(baseTime + 3_000),
      },
    ]);

    await db.$client.unsafe(`
      INSERT INTO routine_triggers (id, company_id, routine_id, kind, label, enabled, archived, created_at)
      SELECT
        gen_random_uuid(),
        '${otherCompanyId}'::uuid,
        '${otherRoutineId}'::uuid,
        'schedule',
        'Noise ' || n::text,
        true,
        false,
        timestamp with time zone '2026-01-01T00:00:00Z' + (n * interval '1 second')
      FROM generate_series(1, 400) AS n
    `);

    const targetRunIds: string[] = [];
    const targetRunRows = [];
    for (let i = 1; i <= 35; i += 1) {
      const id = randomUUID();
      targetRunIds.push(id);
      targetRunRows.push({
        id,
        companyId,
        routineId,
        triggerId: activeTrigger1,
        source: "schedule",
        status: "completed",
        triggeredAt: new Date(baseTime + i * 60_000),
        createdAt: new Date(baseTime + i * 60_000),
        updatedAt: new Date(baseTime + i * 60_000),
      });
    }
    await db.insert(routineRuns).values(targetRunRows);
    expectedNewestRunIds = [...targetRunIds].reverse();

    await db.$client.unsafe(`
      INSERT INTO routine_runs (id, company_id, routine_id, source, status, triggered_at, created_at, updated_at)
      SELECT
        gen_random_uuid(),
        '${otherCompanyId}'::uuid,
        '${otherRoutineId}'::uuid,
        'manual',
        'completed',
        timestamp with time zone '2026-01-01T00:00:00Z' + (n * interval '1 second'),
        timestamp with time zone '2026-01-01T00:00:00Z' + (n * interval '1 second'),
        timestamp with time zone '2026-01-01T00:00:00Z' + (n * interval '1 second')
      FROM generate_series(1, 1500) AS n
    `);

    const snapshot = {
      version: 1 as const,
      routine: {
        id: routineId,
        companyId,
        title: "Primary Routine",
        description: null,
        projectId: null,
        goalId: null,
        parentIssueId: null,
        assigneeAgentId: agentId,
        responsibleUserId: null,
        priority: "medium" as const,
        status: "active" as const,
        concurrencyPolicy: "coalesce_if_active" as const,
        catchUpPolicy: "skip_missed" as const,
        activityGatePolicy: "always" as const,
        activityGateScope: "company" as const,
        variables: [],
        env: null,
      },
      triggers: [],
    };
    await db.insert(routineRevisions).values([
      {
        id: randomUUID(),
        companyId,
        routineId,
        revisionNumber: 1,
        title: "Primary Routine",
        snapshot,
        createdAt: new Date(baseTime + 1_000),
      },
      {
        id: randomUUID(),
        companyId,
        routineId,
        revisionNumber: 2,
        title: "Primary Routine v2",
        snapshot: {
          ...snapshot,
          routine: { ...snapshot.routine, title: "Primary Routine v2" },
        },
        createdAt: new Date(baseTime + 2_000),
      },
    ]);

    await db.$client.unsafe("ANALYZE routines, routine_triggers, routine_runs, routine_revisions");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 }).catch(() => {});
    await temporary?.cleanup();
  });

  it("uses routine_runs_company_routine_idx with inline literal LIMIT in listRunsForRoutine under force_generic_plan", async () => {
    const svc = routineService(db);

    const baseline = await svc.listRuns(routineId, 10);
    const { result, queries } = await captureClientQueries(db, () =>
      svc.listRunsForRoutine({ id: routineId, companyId }, 10),
    );

    expect(result.map((run) => run.id)).toEqual(expectedNewestRunIds.slice(0, 10));
    expect(result.map((run) => run.id)).toEqual(baseline.map((run) => run.id));
    expect(queries).toHaveLength(1);
    expect(queries[0]!.query.toLowerCase()).toContain("limit 10");

    const plan = await explainGenericPlan(db, queries[0]!, { disableSeqScan: true });
    expect(
      plan.some(
        (node) =>
          node.relation === "routine_runs"
          && node.index === "routine_runs_company_routine_idx",
      ),
    ).toBe(true);
    expect(
      plan.some((node) => node.relation === "routine_runs" && node.type === "Seq Scan"),
    ).toBe(false);

    const wrongCompany = await svc.listRunsForRoutine({ id: routineId, companyId: otherCompanyId }, 10);
    expect(wrongCompany).toEqual([]);
    expect(await svc.listRunsForRoutine({ id: "not-a-uuid", companyId }, 10)).toEqual([]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("uses composite company_id indexes for triggers and recentRuns in hydrateDetail under force_generic_plan", async () => {
    const svc = routineService(db);
    const [routineRow] = await db.select().from(routines).where(eq(routines.id, routineId));
    expect(routineRow).toBeDefined();

    const { result, queries } = await captureClientQueries(db, () =>
      svc.hydrateDetail(routineRow!),
    );

    expect(result.triggers.map((trigger) => trigger.id)).toEqual(expectedActiveTriggerIds);
    expect(result.recentRuns.map((run) => run.id)).toEqual(expectedNewestRunIds.slice(0, 25));

    const triggerQuery = queries.find((q) => /from\s+"routine_triggers"/i.test(q.query));
    expect(triggerQuery).toBeDefined();
    expect(triggerQuery!.query.toLowerCase()).toContain('"routine_triggers"."company_id"');
    const triggerPlan = await explainGenericPlan(db, triggerQuery!, { disableSeqScan: true });
    expect(
      triggerPlan.some(
        (node) => node.index === "routine_triggers_company_routine_idx",
      ),
    ).toBe(true);
    expect(
      triggerPlan.some((node) => node.relation === "routine_triggers" && node.type === "Seq Scan"),
    ).toBe(false);

    const runsQuery = queries.find((q) => /from\s+"routine_runs"/i.test(q.query));
    expect(runsQuery).toBeDefined();
    expect(runsQuery!.query.toLowerCase()).toContain("limit 25");
    const runsPlan = await explainGenericPlan(db, runsQuery!, { disableSeqScan: true });
    expect(
      runsPlan.some(
        (node) =>
          node.relation === "routine_runs"
          && node.index === "routine_runs_company_routine_idx",
      ),
    ).toBe(true);
    expect(
      runsPlan.some((node) => node.relation === "routine_runs" && node.type === "Seq Scan"),
    ).toBe(false);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("skips redundant routine lookup in listRevisionsForRoutine while preserving isolation and 404 contracts", async () => {
    const svc = routineService(db);

    const baselineCapture = await captureClientQueries(db, () => svc.listRevisions(routineId));
    expect(baselineCapture.queries).toHaveLength(2);
    expect(baselineCapture.result.map((rev) => rev.revisionNumber)).toEqual([2, 1]);

    const fastCapture = await captureClientQueries(db, () =>
      svc.listRevisionsForRoutine({ id: routineId, companyId }),
    );
    expect(fastCapture.queries).toHaveLength(1);
    expect(fastCapture.result.map((rev) => rev.id)).toEqual(
      baselineCapture.result.map((rev) => rev.id),
    );

    const wrongCompanyCapture = await captureClientQueries(db, () =>
      svc.listRevisionsForRoutine({ id: routineId, companyId: otherCompanyId }),
    );
    expect(wrongCompanyCapture.queries).toHaveLength(1);
    expect(wrongCompanyCapture.result).toEqual([]);

    await expect(svc.listRevisionsForRoutine({ id: "not-a-uuid", companyId })).rejects.toMatchObject({
      status: 404,
      message: "Routine not found",
    });

    await expect(svc.listRevisions(randomUUID())).rejects.toMatchObject({
      status: 404,
      message: "Routine not found",
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});
