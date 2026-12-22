import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  assets,
  companies,
  createDb,
  decisionRetention,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  issueThreadInteractions,
  projects,
  runnerApiResponseReservations,
} from "@paperclipai/db";
import { enableDatabaseWorkNotifications, subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree } from "./helpers/query-plan.js";
import { authorizationPreparedStatements, issueReadSqlCondition } from "../services/authorization.js";
import { attentionRetentionService, listAttentionRetentionCandidates, registerAttentionRetentionWork } from "../services/attention-retention.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { executionControlSchedule } from "../services/execution-control-work.js";
import { runnerApiCaptureUsageBytes } from "../services/native-runtime/runner-api-capture-retention.js";
import { notifyAttentionRetentionWork } from "../services/retention-work-notifications.js";
import { idleWorkSnapshot } from "../services/task-admission.js";
import { reconcileRetainedWorkspaces, type PassiveSweep } from "../services/workspace-recovery.js";
import type { EnvironmentRuntimeService } from "../services/environment-runtime.js";

function countRelationScans(plan: Record<string, unknown>, relation: string): { nodes: number; totalLoops: number } {
  let nodes = 0;
  let totalLoops = 0;
  if (plan["Relation Name"] === relation) {
    nodes += 1;
    totalLoops += Number(plan["Actual Loops"] ?? 1);
  }
  if (Array.isArray(plan.Plans)) {
    for (const child of plan.Plans) {
      const sub = countRelationScans(child as Record<string, unknown>, relation);
      nodes += sub.nodes;
      totalLoops += sub.totalLoops;
    }
  }
  return { nodes, totalLoops };
}

describe("upstream zero-write retention, recovery, projects, and capture scan storms", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let otherCompanyId: string;
  let agentId: string;
  let userId: string;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-upstream-scans-");
    db = createDb(temporary.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    companyId = randomUUID();
    otherCompanyId = randomUUID();
    agentId = randomUUID();
    userId = `user-${randomUUID()}`;

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Upstream Scans Primary",
        issuePrefix: `US${companyId.slice(0, 6)}`,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: otherCompanyId,
        name: "Upstream Scans Secondary",
        issuePrefix: `UO${otherCompanyId.slice(0, 6)}`,
        requireBoardApprovalForNewAgents: false,
      },
    ]);

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Upstream Scans Agent",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } },
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  it("reuses joined projects in decideSingleActorIssues and keeps issueReadSqlCondition bounded with unrelated private projects", async () => {
    const openProjectIds = Array.from({ length: 15 }, () => randomUUID());
    const privateProjectId = randomUUID();
    const unrelatedPrivateProjectIds = Array.from({ length: 50 }, () => randomUUID());

    await db.insert(projects).values([
      ...openProjectIds.map((id, i) => ({
        id,
        companyId,
        name: `Open Project ${i}`,
        visibility: "open" as const,
      })),
      {
        id: privateProjectId,
        companyId,
        name: "Private Project",
        visibility: "private" as const,
      },
      ...unrelatedPrivateProjectIds.map((id, i) => ({
        id,
        companyId: otherCompanyId,
        name: `Other Private Project ${i}`,
        visibility: "private" as const,
      })),
    ]);

    const openIssueIds = Array.from({ length: 150 }, () => randomUUID());
    const privateProjectIssueId = randomUUID();
    await db.insert(issues).values([
      ...openIssueIds.map((id, i) => ({
        id,
        companyId,
        projectId: openProjectIds[i % openProjectIds.length]!,
        title: `Open Project Issue ${i}`,
        status: "todo" as const,
        visibility: "open" as const,
      })),
      {
        id: privateProjectIssueId,
        companyId,
        projectId: privateProjectId,
        title: "Private Project Issue",
        status: "todo" as const,
        visibility: "open" as const,
      },
    ]);

    await db.$client.unsafe("VACUUM ANALYZE projects");
    await db.$client.unsafe("VACUUM ANALYZE issues");

    const actor = {
      type: "board" as const,
      userId,
      companyIds: [companyId],
      source: "session" as const,
      isInstanceAdmin: false,
    };
    const condition = await issueReadSqlCondition(db, actor);

    const { result: visible, queries } = await captureClientQueries(db, () =>
      db
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), condition)),
    );

    const visibleSet = new Set(visible.map((row) => row.id));
    for (const id of openIssueIds) expect(visibleSet.has(id)).toBe(true);
    expect(visibleSet.has(privateProjectIssueId)).toBe(false);

    const issueQuery = queries.find((q) => q.query.includes('from "issues"'));
    expect(issueQuery).toBeDefined();
    const tree = await explainGenericPlanTree(db, issueQuery!);
    const projectScans = countRelationScans(tree, "projects");
    expect(projectScans.totalLoops).toBeLessThanOrEqual(5);

    // Verify `authorizationPreparedStatements.decideSingleActorIssues` for an agent running on behalf
    // of a user (`agent:1`) reuses the already-LEFT-JOINed `projects` row instead of firing redundant `projects` SubPlans.
    const decideCapture = await captureClientQueries(db, () =>
      authorizationPreparedStatements
        .decideSingleActorIssues(db, "agent:1")
        .execute({ principalId: agentId, userId0: userId, ids: openIssueIds.slice(0, 20) }),
    );
    const decideIssueQuery = decideCapture.queries.find((q) =>
      q.query.includes('from "issues"') && q.query.includes('left join "projects"'),
    );
    expect(decideIssueQuery).toBeDefined();
    const decideTree = await explainGenericPlanTree(db, decideIssueQuery!);
    const decideProjectScans = countRelationScans(decideTree, "projects");
    // Before fix: LEFT JOIN projects + 2 correlated NOT EXISTS SubPlans on projects (3+ scans).
    // After fix: 1 scan of projects (the LEFT JOIN itself; 0 redundant SubPlans for open projects).
    expect(decideProjectScans.totalLoops).toBeLessThanOrEqual(1);
  });

  it("scans runner_api_response_reservations once and uses index scans on assets in runnerApiCaptureUsageBytes", async () => {
    const captureCompanyId = randomUUID();
    await db.insert(companies).values({
      id: captureCompanyId,
      name: "Capture Usage Company",
      issuePrefix: `CU${captureCompanyId.slice(0, 6)}`,
      requireBoardApprovalForNewAgents: false,
    });

    // Seed 10 decoy companies with 300 unrelated assets each (3,000 decoy assets)
    // plus 200 unrelated assets in captureCompanyId (~6% selectivity, realistic multi-tenant DB),
    // plus 20 runner-api assets (10 linked, 10 unlinked) and 5 non-prefix linked assets.
    const decoyCompanies = Array.from({ length: 10 }, (_, i) => ({
      id: randomUUID(),
      name: `Capture Decoy Company ${i}`,
      issuePrefix: `CD${i}${captureCompanyId.slice(0, 4)}`,
      requireBoardApprovalForNewAgents: false,
    }));
    await db.insert(companies).values(decoyCompanies);

    const decoyIdsSql = decoyCompanies.map((c) => `'${c.id}'::uuid`).join(", ");
    await db.$client.unsafe(`
      INSERT INTO assets (id, company_id, provider, object_key, content_type, byte_size, sha256)
      SELECT
        gen_random_uuid(),
        company_id,
        'local_disk',
        company_id::text || '/issues/' || n::text || '.bin',
        'application/octet-stream',
        1000,
        md5(company_id::text || ':' || n::text)
      FROM (
        SELECT '${captureCompanyId}'::uuid AS company_id, n FROM generate_series(1, 200) AS n
        UNION ALL
        SELECT cid AS company_id, n
        FROM unnest(ARRAY[${decoyIdsSql}]) AS cid
        CROSS JOIN generate_series(1, 300) AS n
      ) seeded
    `);

    const linkedRunnerApiAssetIds = Array.from({ length: 10 }, () => randomUUID());
    const nonPrefixLinkedAssetIds = Array.from({ length: 5 }, () => randomUUID());

    await db.insert(assets).values([
      ...linkedRunnerApiAssetIds.map((id, i) => ({
        id,
        companyId: captureCompanyId,
        provider: "local_disk",
        objectKey: `${captureCompanyId}/runner-api/linked-${i}.json`,
        contentType: "application/json",
        byteSize: 200,
        sha256: `linked-${i}`,
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        id: randomUUID(),
        companyId: captureCompanyId,
        provider: "local_disk",
        objectKey: `${captureCompanyId}/runner-api/unlinked-${i}.json`,
        contentType: "application/json",
        byteSize: 300,
        sha256: `unlinked-${i}`,
      })),
      ...nonPrefixLinkedAssetIds.map((id, i) => ({
        id,
        companyId: captureCompanyId,
        provider: "local_disk",
        objectKey: `${captureCompanyId}/custom-capture/${i}.json`,
        contentType: "application/json",
        byteSize: 400,
        sha256: `custom-${i}`,
      })),
    ]);

    // Link reservations to assets (including duplicate reservation rows pointing at the same asset to verify no double-counting)
    // plus 10 in-flight / pending-delete reservations (asset_id IS NULL) and a decoy reservation in another company.
    await db.insert(runnerApiResponseReservations).values([
      ...linkedRunnerApiAssetIds.flatMap((assetId) => [
        { companyId: captureCompanyId, runId: null, assetId, reservedBytes: 200 },
        { companyId: captureCompanyId, runId: null, assetId, reservedBytes: 200 },
      ]),
      ...nonPrefixLinkedAssetIds.map((assetId) => ({
        companyId: captureCompanyId,
        runId: null,
        assetId,
        reservedBytes: 400,
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        companyId: captureCompanyId,
        runId: null,
        assetId: null,
        reservedBytes: 50,
        pendingDeleteObjectKey: i < 5 ? `${captureCompanyId}/runner-api/deleted-${i}.json` : null,
      })),
      {
        companyId: otherCompanyId,
        runId: null,
        assetId: null,
        reservedBytes: 999_999,
      },
    ]);

    await db.$client.unsafe("VACUUM ANALYZE assets");
    await db.$client.unsafe("VACUUM ANALYZE runner_api_response_reservations");

    // Expected: 10*200 (linked runner-api, no double-count) + 10*300 (unlinked runner-api) + 5*400 (non-prefix linked) + 10*50 (asset_id IS NULL) = 7500
    const { result: bytes, queries } = await captureClientQueries(db, () =>
      runnerApiCaptureUsageBytes(db, captureCompanyId),
    );
    expect(bytes).toBe(7_500);

    const usageQuery = queries.find((q) => q.query.includes("runner_api_response_reservations"));
    expect(usageQuery).toBeDefined();
    const nodes = await explainGenericPlan(db, usageQuery!);
    const tree = await explainGenericPlanTree(db, usageQuery!);
    const reservationScans = countRelationScans(tree, "runner_api_response_reservations");
    // Before fix: 2 separate scans of runner_api_response_reservations.
    // After fix: 1 single CTE scan of runner_api_response_reservations.
    expect(reservationScans.nodes).toBe(1);
    expect(reservationScans.totalLoops).toBe(1);
    // Verify `assets` uses index scans rather than a full-table Seq Scan.
    expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "assets")).toBe(false);
    expect(
      nodes.some(
        (n) =>
          n.relation === "assets" &&
          (n.index === "assets_company_object_key_uq" || n.index === "assets_pkey" || n.index === "assets_company_created_idx"),
      ),
    ).toBe(true);
  });

  it("avoids redundant empty-cursor workspace recovery scans, preserves settlement-generation re-adoption, and short-circuits disposition deadline scans", async () => {
    const runtime = {} as EnvironmentRuntimeService;
    const sweep: PassiveSweep = {};

    // First idle pass with empty cursor: should NOT call retainedWorkspaceCandidates twice for unfinishedOnly=true.
    const firstPass = await captureClientQueries(db, () =>
      reconcileRetainedWorkspaces(db, runtime, async () => {}, true, undefined, sweep),
    );
    const firstRecoveryQueries = firstPass.queries.filter((q) =>
      q.query.includes('from "issue_recovery_actions" inner join "heartbeat_runs"'),
    );
    // Before fix: 4 queries (unfinishedRows + redundant unfinishedRows wrap + obligations + due).
    // After fix: 3 queries (unfinishedRows once + obligations + due).
    expect(firstRecoveryQueries.length).toBeLessThanOrEqual(3);

    // Second idle pass when nothing settled: should skip adoptHistoricalWorkspaceRecoveries completely.
    const secondPass = await captureClientQueries(db, () =>
      reconcileRetainedWorkspaces(db, runtime, async () => {}, true, undefined, sweep),
    );
    const secondAdoptionQueries = secondPass.queries.filter((q) =>
      q.query.includes("systemRecoveryAdoption"),
    );
    expect(secondAdoptionQueries.length).toBe(0);

    // After a new settlement advances settledGeneration, the next pass MUST re-run adoption.
    sweep.settledGeneration = (sweep.settledGeneration ?? 0) + 1;
    const thirdPass = await captureClientQueries(db, () =>
      reconcileRetainedWorkspaces(db, runtime, async () => {}, true, undefined, sweep),
    );
    const thirdAdoptionQueries = thirdPass.queries.filter((q) =>
      q.query.includes("systemRecoveryAdoption"),
    );
    expect(thirdAdoptionQueries.length).toBeGreaterThan(0);

    // Seed an active recovery action that makes disposition() return retry() immediately:
    // disposition() should short-circuit before running nextFreshContinuationCheckAt / nextNativeInterruptionCheckAt.
    const dispIssueId = randomUUID();
    const dispRunId = randomUUID();
    await db.insert(issues).values({
      id: dispIssueId,
      companyId,
      title: "Disposition Short Circuit Issue",
      status: "blocked",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: dispRunId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId: dispIssueId,
      nativeIssueId: dispIssueId,
      status: "failed",
      runtimeMode: "legacy",
      errorCode: "process_lost",
      finishedAt: new Date(),
      contextSnapshot: { issueId: dispIssueId },
      resultJson: {},
      runnerProfileJson: {},
    });
    await db.insert(issueRecoveryActions).values({
      id: randomUUID(),
      companyId,
      sourceIssueId: dispIssueId,
      kind: "active_run_watchdog",
      status: "active",
      ownerType: "agent",
      cause: "legacy_execution_requires_reconciliation",
      fingerprint: `disp-short-${dispRunId}`,
      nextAction: "reconcile",
      evidence: { runId: dispRunId },
    });

    const schedule = executionControlSchedule(db);
    const dispCapture = await captureClientQueries(db, () => schedule.disposition());
    const minNextCheckQueries = dispCapture.queries.filter((q) =>
      q.query.includes("min((") && q.query.includes("freshContinuationCheck,nextCheckAt"),
    );
    // Before fix: always ran nextFreshContinuationCheckAt and nextNativeInterruptionCheckAt in parallel even when immediate work existed.
    // After fix: 0 deadline-min queries when due-now work is already present.
    expect(minNextCheckQueries.length).toBe(0);
  });

  it("uses anti-join without per-row decision_retention Seq Scans and throttles attentionRetention bursts", async () => {
    const retentionCompanyId = randomUUID();
    await db.insert(companies).values({
      id: retentionCompanyId,
      name: "Retention Storm Company",
      issuePrefix: `RS${retentionCompanyId.slice(0, 6)}`,
      requireBoardApprovalForNewAgents: false,
    });

    const reviewIssueIds = Array.from({ length: 40 }, () => randomUUID());
    await db.insert(issues).values(
      reviewIssueIds.map((id, i) => ({
        id,
        companyId: retentionCompanyId,
        title: `Review Issue ${i}`,
        status: "in_review" as const,
      })),
    );
    // Seed 55 decision_retention rows (mix of kept, archived, and plain) in a single batch.
    const now = new Date();
    await db.insert(decisionRetention).values(
      Array.from({ length: 55 }, (_, i) => ({
        companyId: retentionCompanyId,
        sourceKind: i < 40 ? ("review" as const) : ("decision" as const),
        sourceId: i < 40 ? reviewIssueIds[i]! : randomUUID(),
        sourceActivityAt: now,
        keep: i % 5 === 0,
        archivedAt: i % 7 === 0 ? now : null,
        archivedByType: i % 7 === 0 ? ("system" as const) : null,
      })),
    );

    await db.$client.unsafe("VACUUM ANALYZE decision_retention");
    await db.$client.unsafe("VACUUM ANALYZE issues");

    const { result: candidates, queries } = await captureClientQueries(db, () =>
      listAttentionRetentionCandidates(db, { companyId: retentionCompanyId }),
    );
    // Every kept (i%5===0) or archived (i%7===0) review issue must be excluded.
    const expectedIds = reviewIssueIds
      .filter((_, i) => i % 5 !== 0 && i % 7 !== 0)
      .sort();
    expect(
      candidates
        .filter((c) => c.sourceKind === "review")
        .map((c) => c.sourceId)
        .sort(),
    ).toEqual(expectedIds);

    const candidateSql = queries.find((q) => q.query.includes("source_candidates"));
    expect(candidateSql).toBeDefined();
    const nodes = await explainGenericPlan(db, candidateSql!);
    const tree = await explainGenericPlanTree(db, candidateSql!);
    const retentionScans = countRelationScans(tree, "decision_retention");
    // No branch should do a per-row Nested Loop scan of decision_retention (7 branches max -> totalLoops <= 14).
    expect(retentionScans.totalLoops).toBeLessThanOrEqual(14);
    expect(nodes.some((n) => n.relation === "decision_retention" && n.type === "Seq Scan" && (n.loops ?? 1) > 1)).toBe(false);

    // Verify registerAttentionRetentionWork throttles rapid bursts via minimumPassIntervalMs / reconstructionIntervalMs.
    let loadCalls = 0;
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: () => {},
    });
    const worker = registerAttentionRetentionWork(
      coordinator,
      {
        load: async () => {
          loadCalls += 1;
          return { rows: [], complete: true };
        },
        check: async () => null,
      },
      () => true,
    );
    try {
      await worker.ready;
      expect(loadCalls).toBe(1);
      // Burst of 5 rapid invalidations for the same company must NOT re-run immediately (throttled for 90-day archive sweeper).
      for (let i = 0; i < 5; i += 1) {
        worker.invalidate(JSON.stringify({ companyId: retentionCompanyId, issueId: randomUUID() }));
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(loadCalls).toBe(1);
    } finally {
      await coordinator.stop();
    }
  });

  it("settles idle tracking immediately when attentionRetention auto-archives or throttles notifications", async () => {
    const settleCompanyId = randomUUID();
    const settleIssueId = randomUUID();
    const interactionId = randomUUID();
    await db.insert(companies).values({
      id: settleCompanyId,
      name: "Retention Settle Company",
      issuePrefix: `RZ${settleCompanyId.slice(0, 6)}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: settleIssueId,
      companyId: settleCompanyId,
      title: "Overdue Retention Interaction Issue",
      status: "todo",
    });
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId: settleCompanyId,
      issueId: settleIssueId,
      kind: "request_confirmation",
      title: "Overdue Retention Confirmation",
      continuationPolicy: "none",
      payload: { version: 1, prompt: "Choose a color?" },
      updatedAt: new Date(Date.now() - 91 * 86_400_000),
    });

    const notifiedDb = createDb(temporary!.connectionString, { maxConnections: 2, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    enableDatabaseWorkNotifications(notifiedDb);
    const settledEvents: string[] = [];
    const unsubscribe = subscribeDatabaseWork(notifiedDb, DELIVERY_QUEUES.attentionRetention, (event) => {
      if (event === "settled") settledEvents.push(event);
    });
    const coordinator = createDeliveryWorkCoordinator({
      owner: notifiedDb,
      canRun: () => true,
      onError: (error) => {
        throw error;
      },
    });
    const service = attentionRetentionService(notifiedDb);
    let loadCalls = 0;
    const worker = registerAttentionRetentionWork(
      coordinator,
      {
        load: async (...args) => {
          loadCalls += 1;
          return service.load(...args);
        },
        check: service.check,
      },
      () => true,
    );
    try {
      await worker.ready;
      await expect.poll(async () => {
        const [row] = await notifiedDb
          .select({ archivedReason: decisionRetention.archivedReason, archivedAt: decisionRetention.archivedAt })
          .from(decisionRetention)
          .where(eq(decisionRetention.sourceId, interactionId));
        return row?.archivedAt ? row.archivedReason : null;
      }, { timeout: 5_000 }).toBe("idle_ttl");

      // Self-archiving must not re-notify attentionRetention or leave finishIntent active for 30s.
      expect(settledEvents).toEqual([]);
      expect(idleWorkSnapshot().active).toBe(0);
      expect(worker.reconciliationSnapshot().reconciled).toBe(true);

      // External notifications during the 30s pass-throttle window still schedule the deferred pass
      // without holding idle tracking active while throttled.
      await notifiedDb.transaction(async (tx) => {
        await notifyAttentionRetentionWork(tx, { companyId: settleCompanyId, issueId: randomUUID() });
      });
      await expect.poll(() => idleWorkSnapshot().active, { timeout: 2_000 }).toBe(0);
      expect(settledEvents).toEqual(["settled"]);
      expect(loadCalls).toBe(1);
      expect(worker.reconciliationSnapshot().reconciled).toBe(false);
      expect(coordinator.nextWakeAt()).toBeGreaterThan(Date.now());
    } finally {
      unsubscribe();
      await coordinator.stop();
      await notifiedDb.$client.end({ timeout: 1 });
    }
  });
});
