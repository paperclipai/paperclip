import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  applyPendingMigrations,
  companies,
  createDb,
  environmentLeases,
  environments,
  executionWorkspaces,
  externalObjectMentions,
  externalObjects,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  projects,
} from "@paperclipai/db";
import { activityService } from "../services/activity.js";
import {
  nextRetainedOrphanDueAt,
  releasableRetainedOrphanCondition,
} from "../services/environment-retained-orphan-settlement.js";
import { externalObjectService } from "../services/external-objects.js";
import { recoveryService } from "../services/recovery/service.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_LEASES_EVENTS_LOCKS_PERF_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

async function captureStatements<T>(db: ReturnType<typeof createDb>, fn: () => Promise<T>) {
  const statements: Array<{ query: string; parameters: unknown[] }> = [];
  const prevDebug = db.$client.options.debug;
  db.$client.options.debug = (_connection, query, parameters) => {
    statements.push({ query, parameters: [...parameters] });
  };
  try {
    const result = await fn();
    return { result, statements };
  } finally {
    db.$client.options.debug = prevDebug;
  }
}

describe.skipIf(!support.supported)("Loop 3 perf: environment_leases, heartbeat_run_events, external_objects, and recovery hot callers", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (external) await applyPendingMigrations(external);
    else temporary = await startEmbeddedPostgresTestDatabase("l3-leases-events-locks-");
    db = createDb(external ?? temporary!.connectionString, {
      maxConnections: 6,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    db.$client.options.onnotice = () => {};
  }, 30_000);

  afterEach(async () => {
    await db.execute(sql`truncate companies, environments cascade`);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  it("batches workPreview into one heartbeat_run_events query and narrows environment_leases metadata in runsForIssues", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const environmentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Perf Co", issuePrefix: `P${companyId.slice(0, 5)}` });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(environments).values({
      id: environmentId,
      name: `Remote Sandbox ${environmentId.slice(0, 6)}`,
      driver: "daytona",
      config: {},
    });

    const issueIds: string[] = [];
    const nativeRunIds: string[] = [];
    const legacyIssueId = randomUUID();
    const legacyRunId = randomUUID();
    const largeMetadataBlob = "x".repeat(4096);

    for (let i = 0; i < 15; i += 1) {
      const issueId = randomUUID();
      issueIds.push(issueId);
      await db.insert(issues).values({ id: issueId, companyId, title: `Native Task ${i}`, status: "in_progress" });
      for (let r = 0; r < 2; r += 1) {
        const runId = randomUUID();
        nativeRunIds.push(runId);
        await db.insert(heartbeatRuns).values({
          id: runId,
          companyId,
          agentId,
          issueId,
          nativeIssueId: issueId,
          runtimeMode: "native",
          status: r === 0 ? "succeeded" : "failed",
          createdAt: new Date(Date.now() - (i * 2 + r) * 1000),
        });
        await db.insert(environmentLeases).values({
          companyId,
          environmentId,
          issueId,
          heartbeatRunId: runId,
          status: "released",
          provider: "daytona",
          providerLeaseId: `sbx-${runId}`,
          metadata: {
            remoteCwd: `/workspace/task-${i}`,
            hugeDiagnosticBlob: largeMetadataBlob,
          },
        });
        await db.insert(heartbeatRunEvents).values({
          companyId,
          runId,
          agentId,
          seq: 1,
          eventType: "research.completed",
          payload: {
            prpEvent: {
              schema: "paperclip.prp.event.v1",
              schemaVersion: 1,
              runId,
              eventType: "research.completed",
              payload: { schema: "paperclip.research.v1", researchId: `res-${i}-${r}`, status: "completed" },
            },
          },
        });
      }
    }

    await db.insert(issues).values({ id: legacyIssueId, companyId, title: "Legacy Task", status: "in_progress" });
    await db.insert(heartbeatRuns).values({
      id: legacyRunId,
      companyId,
      agentId,
      issueId: legacyIssueId,
      runtimeMode: "legacy",
      status: "succeeded",
    });

    const svc = activityService(db);
    // Warm up prepared statements once
    await svc.runsForIssues(companyId, [issueIds[0]!], null, 2, { skipLivenessBackfill: true });

    const { result: nativeMap, statements: nativeStmts } = await captureStatements(db, () =>
      svc.runsForIssues(companyId, issueIds, null, 2, { skipLivenessBackfill: true }),
    );

    // 30 native runs across 15 issues: workPreview runs as ONE batched query, not 30 correlated subqueries.
    const workPreviewQueries = nativeStmts.filter((s) => /from heartbeat_run_events e/i.test(s.query));
    expect(workPreviewQueries).toHaveLength(1);
    expect(nativeStmts.some((s) => /from "heartbeat_runs"[\s\S]*from heartbeat_run_events/i.test(s.query))).toBe(false);

    // environment_leases query selects workspacePath via SQL extraction, never raw full metadata column.
    const leaseQueries = nativeStmts.filter((s) => /from "environment_leases"/i.test(s.query));
    expect(leaseQueries).toHaveLength(1);
    expect(leaseQueries[0]!.query).not.toMatch(/"environment_leases"\."metadata"\s*(,|\s+from)/i);

    // Retry exhaustion uses literal event_type = 'lifecycle' so partial index matches under generic plans.
    const exhaustionQueries = nativeStmts.filter((s) => /Bounded retry exhausted/i.test(s.query));
    expect(exhaustionQueries).toHaveLength(1);
    expect(exhaustionQueries[0]!.query).toMatch(/"event_type"\s*=\s*'lifecycle'/i);

    // Verify exact payload equivalence
    const firstIssueRuns = nativeMap.get(issueIds[0]!) ?? [];
    expect(firstIssueRuns).toHaveLength(2);
    expect(firstIssueRuns[0]!.workPreview).toEqual([expect.objectContaining({ kind: "progress", name: "research" })]);
    expect(firstIssueRuns[0]!.environmentLease?.workspacePath).toBe("/workspace/task-0");

    // Legacy-only runs execute ZERO workPreview queries against heartbeat_run_events
    const { result: legacyMap, statements: legacyStmts } = await captureStatements(db, () =>
      svc.runsForIssues(companyId, [legacyIssueId], null, 2, { skipLivenessBackfill: true }),
    );
    expect(legacyStmts.filter((s) => /from heartbeat_run_events e/i.test(s.query))).toHaveLength(0);
    expect(legacyMap.get(legacyIssueId)?.[0]?.workPreview).toEqual([]);
  }, 60_000);

  it("deduplicates external_objects summary lookups, short-circuits empty mentions, narrows getIssueSummary, and skips pre-claim SELECT on scheduled refresh", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Ext Co", issuePrefix: `E${companyId.slice(0, 5)}` });
    await db.insert(projects).values({ id: projectId, companyId, name: "Ext Project", status: "in_progress" });

    const objIds = [randomUUID(), randomUUID()];
    for (let i = 0; i < objIds.length; i += 1) {
      await db.insert(externalObjects).values({
        id: objIds[i]!,
        companyId,
        providerKey: "github",
        objectType: "pull_request",
        externalId: `org/repo#${i + 1}`,
        displayKey: `#${i + 1}`,
        displayTitle: `PR ${i + 1}`,
        statusCategory: "open",
        statusTone: "info",
        liveness: "fresh",
        isTerminal: false,
        nextRefreshAt: new Date(Date.now() - 60_000),
        data: { hugePayload: "y".repeat(4096) },
      });
    }

    const linkedIssueIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const issueId = randomUUID();
      linkedIssueIds.push(issueId);
      await db.insert(issues).values({ id: issueId, companyId, projectId, title: `Linked ${i}`, status: "in_progress" });
      // Insert multiple mentions per issue pointing to the same 2 external_objects
      for (const objId of objIds) {
        await db.insert(externalObjectMentions).values([
          {
            companyId,
            sourceIssueId: issueId,
            sourceKind: "description",
            matchedTextRedacted: `https://github.com/org/repo/pull/1`,
            sanitizedDisplayUrl: `https://github.com/org/repo/pull/1`,
            canonicalIdentityHash: `hash-${objId}`,
            canonicalIdentity: {},
            objectId: objId,
            providerKey: "github",
            detectorKey: "github",
            objectType: "pull_request",
          },
          {
            companyId,
            sourceIssueId: issueId,
            sourceKind: "comment",
            matchedTextRedacted: `https://github.com/org/repo/pull/1`,
            sanitizedDisplayUrl: `https://github.com/org/repo/pull/1`,
            canonicalIdentityHash: `hash-${objId}`,
            canonicalIdentity: {},
            objectId: objId,
            providerKey: "github",
            detectorKey: "github",
            objectType: "pull_request",
          },
        ]);
      }
    }

    const emptyIssueId = randomUUID();
    await db.insert(issues).values({ id: emptyIssueId, companyId, title: "No links", status: "todo" });

    const resolver = {
      providerKey: "github",
      objectType: "pull_request",
      resolve: vi.fn(async () => ({
        ok: true as const,
        snapshot: {
          displayKey: "#1",
          displayTitle: "PR 1",
          statusKey: "open",
          statusLabel: "Open",
          statusCategory: "open" as const,
          statusTone: "info" as const,
          isTerminal: false,
          data: {},
        },
      })),
    };
    const svc = externalObjectService(db, { github: false, resolvers: [resolver] });

    // 1. Issues with no mentions execute ZERO queries against external_objects
    const { result: emptySummaries, statements: emptyStmts } = await captureStatements(db, () =>
      svc.getIssueSummaries(companyId, [emptyIssueId]),
    );
    expect(emptySummaries.size).toBe(0);
    expect(emptyStmts.filter((s) => /from "external_objects"/i.test(s.query))).toHaveLength(0);

    // 2. 10 issues with 40 mentions of 2 objects execute 1 deduplicated external_objects query (no data JSONB)
    const { result: summaries, statements: batchStmts } = await captureStatements(db, () =>
      svc.getIssueSummaries(companyId, linkedIssueIds),
    );
    expect(summaries.size).toBe(10);
    expect(summaries.get(linkedIssueIds[0]!)?.total).toBe(2);
    const extQueries = batchStmts.filter((s) => /from "external_objects"/i.test(s.query));
    expect(extQueries).toHaveLength(1);
    expect(extQueries[0]!.query).not.toMatch(/"external_objects"\."data"/i);
    expect(extQueries[0]!.parameters).toContainEqual(expect.arrayContaining(objIds));

    // 3. getIssueSummary omits wide data JSONB and preserves summary payload
    const { result: singleSummary, statements: singleStmts } = await captureStatements(db, () =>
      svc.getIssueSummary(linkedIssueIds[0]!),
    );
    expect(singleSummary.total).toBe(2);
    const singleExtQueries = singleStmts.filter((s) => /from "external_objects"/i.test(s.query));
    expect(singleExtQueries).toHaveLength(1);
    expect(singleExtQueries[0]!.query).not.toMatch(/"external_objects"\."data"/i);

    // 4. getProjectSummary deduplicates object_ids and omits data JSONB
    const { result: projectSummary, statements: projStmts } = await captureStatements(db, () =>
      svc.getProjectSummary(projectId),
    );
    expect(projectSummary.total).toBe(2);
    const projExtQueries = projStmts.filter((s) => /from "external_objects"/i.test(s.query));
    expect(projExtQueries).toHaveLength(1);
    expect(projExtQueries[0]!.query).not.toMatch(/"external_objects"\."data"/i);

    // 5. Scheduled refresh skips pre-claim SELECT * from external_objects
    const { result: refreshRes, statements: refreshStmts } = await captureStatements(db, () =>
      svc.refreshObject(objIds[0]!, { companyId, scheduled: true }),
    );
    expect(refreshRes.refreshed).toBe(true);
    const preClaimSelects = refreshStmts.filter((s) => /^select .* from "external_objects"/i.test(s.query));
    expect(preClaimSelects).toHaveLength(0);
  }, 60_000);

  it("evaluates cheap filters before newestRowForSandbox in retained-orphan settlement queries", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const envId = randomUUID();
    const wsId = randomUUID();
    const otherWsId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Orphan Co", issuePrefix: `O${companyId.slice(0, 5)}` });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(environments).values({ id: envId, name: `Env ${envId.slice(0, 6)}`, driver: "daytona", config: {} });
    await db.insert(executionWorkspaces).values([
      { id: wsId, companyId, mode: "isolated_workspace", strategyType: "project_primary", name: "WS1", providerType: "daytona" },
      { id: otherWsId, companyId, mode: "isolated_workspace", strategyType: "project_primary", name: "WS2", providerType: "daytona" },
    ]);

    const stableIssueId = randomUUID();
    await db.insert(issues).values({
      id: stableIssueId,
      companyId,
      title: "Stable",
      status: "in_progress",
      executionWorkspaceId: wsId,
    });
    const stableRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: stableRunId,
      companyId,
      agentId,
      issueId: stableIssueId,
      status: "succeeded",
    });

    // 40 historical stopped reusable leases on stable workspace (never moved, expires_at IS NULL)
    for (let i = 0; i < 40; i += 1) {
      const leaseId = randomUUID();
      await db.insert(environmentLeases).values({
        id: leaseId,
        companyId,
        environmentId: envId,
        executionWorkspaceId: wsId,
        issueId: stableIssueId,
        heartbeatRunId: stableRunId,
        status: "released",
        leasePolicy: "reuse_by_environment",
        cleanupStatus: "success",
        provider: "daytona",
        providerLeaseId: `stable-sbx-${i}`,
        expiresAt: null,
        metadata: {
          remoteExecutionTermination: { state: "stopped", leaseId, runId: stableRunId },
        },
      });
    }

    // 1 genuinely releasable abandoned warm sandbox (task moved to otherWsId)
    const movedIssueId = randomUUID();
    await db.insert(issues).values({
      id: movedIssueId,
      companyId,
      title: "Moved",
      status: "in_progress",
      executionWorkspaceId: otherWsId,
    });
    const movedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: movedRunId,
      companyId,
      agentId,
      issueId: movedIssueId,
      status: "succeeded",
    });
    const movedWsId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: movedWsId,
      companyId,
      mode: "isolated_workspace",
      strategyType: "project_primary",
      name: "OldWS",
      providerType: "daytona",
    });
    const releasableLeaseId = randomUUID();
    await db.insert(environmentLeases).values({
      id: releasableLeaseId,
      companyId,
      environmentId: envId,
      executionWorkspaceId: movedWsId,
      issueId: movedIssueId,
      heartbeatRunId: movedRunId,
      status: "released",
      leasePolicy: "reuse_by_environment",
      cleanupStatus: "success",
      provider: "daytona",
      providerLeaseId: "abandoned-sbx",
      expiresAt: null,
      metadata: {
        remoteExecutionTermination: { state: "stopped", leaseId: releasableLeaseId, runId: movedRunId },
      },
    });

    const releasable = await db
      .select({ id: environmentLeases.id })
      .from(environmentLeases)
      .where(and(eq(environmentLeases.companyId, companyId), releasableRetainedOrphanCondition()));
    expect(releasable.map((r) => r.id)).toEqual([releasableLeaseId]);

    // nextRetainedOrphanDueAt short-circuits on expires_at IS NOT NULL before evaluating correlated subqueries
    const { result: nextDue, statements: dueStmts } = await captureStatements(db, () =>
      nextRetainedOrphanDueAt(db, new Date()),
    );
    expect(nextDue).toBeNull();
    expect(dueStmts).toHaveLength(1);
    const dueSql = dueStmts[0]!.query;
    const expiresPos = dueSql.indexOf('"expires_at" is not null');
    const casePos = dueSql.indexOf("(case when");
    expect(expiresPos).toBeGreaterThan(-1);
    expect(expiresPos).toBeLessThan(casePos);
  }, 60_000);

  it("cuts recovery sweepStaleIssueLocks queries on idle/live locks and collapses hasActiveExecutionPath into one prepared query", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Rec Co", issuePrefix: `R${companyId.slice(0, 5)}` });
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "A1",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId,
        name: "A2",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    const svc = recoveryService(db, { enqueueWakeup: vi.fn() });

    // 1. sweepStaleIssueLocks with 0 locked issues executes ONLY 1 query (candidates)
    const { result: emptySweep, statements: emptySweepStmts } = await captureStatements(db, () =>
      svc.sweepStaleIssueLocks({ companyId }),
    );
    expect(emptySweep).toEqual({ cleared: 0, issueIds: [], terminalizedRunIds: [] });
    expect(emptySweepStmts).toHaveLength(1);

    // 2. sweepStaleIssueLocks on a live running lock executes ZERO native_run_finalizations queries
    const liveRunId = randomUUID();
    const liveIssueId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: liveRunId,
      companyId,
      agentId,
      status: "running",
      contextSnapshot: { issueId: liveIssueId },
    });
    await db.insert(issues).values({
      id: liveIssueId,
      companyId,
      title: "Live Locked",
      status: "in_progress",
      assigneeAgentId: agentId,
      checkoutRunId: liveRunId,
      executionRunId: liveRunId,
    });
    const liveSvc = recoveryService(db, {
      enqueueWakeup: vi.fn(),
      liveRunExecutions: new Set([liveRunId]),
    });
    const { result: liveSweep, statements: liveSweepStmts } = await captureStatements(db, () =>
      liveSvc.sweepStaleIssueLocks({ companyId, issueId: liveIssueId }),
    );
    expect(liveSweep.cleared).toBe(0);
    expect(liveSweepStmts.filter((s) => /native_run_finalizations/i.test(s.query))).toHaveLength(0);

    // 3. Reconcile stranded issue exercises prepared getLatestIssueRun + 1-query hasActiveExecutionPath
    const strandedIssueId = randomUUID();
    await db.insert(issues).values({
      id: strandedIssueId,
      companyId,
      title: "Stranded With Deferred Wake",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "assignment",
      status: "deferred_issue_execution",
      payload: { issueId: strandedIssueId },
    });
    const { statements: strandedStmts } = await captureStatements(db, () =>
      svc.reconcileStrandedAssignedIssues({ companyId, issueId: strandedIssueId }),
    );
    // Single combined EXISTS query replaces the 3 parallel queries in hasActiveExecutionPath
    const combinedActivePathQueries = strandedStmts.filter((s) =>
      /exists\s*\(\s*select 1 from "heartbeat_runs"[\s\S]*exists\s*\(\s*select 1 from "agent_wakeup_requests"[\s\S]*exists\s*\(\s*select 1 from "native_run_finalizations"/i.test(
        s.query,
      ),
    );
    expect(combinedActivePathQueries.length).toBeGreaterThanOrEqual(1);

    // 4. Verify native_run_finalizations branch in combined hasActiveExecutionPath
    const finIssueId = randomUUID();
    const finRunId = randomUUID();
    await db.insert(issues).values({
      id: finIssueId,
      companyId,
      title: "Native Recovery Path",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: finRunId,
      companyId,
      agentId,
      issueId: finIssueId,
      nativeIssueId: finIssueId,
      runtimeMode: "native",
      status: "failed",
      contextSnapshot: { issueId: finIssueId },
    });
    await db.insert(nativeRunFinalizations).values({
      companyId,
      runId: finRunId,
      issueId: finIssueId,
      phase: "retryable_failure",
      recoveryState: "resuming_session",
      resultId: null,
    });
    const enqueueWakeup = vi.fn();
    const rec2 = recoveryService(db, { enqueueWakeup });
    await rec2.reconcileStrandedAssignedIssues({ companyId, issueId: finIssueId });
    // Because hasActiveExecutionPath returned true via native_run_finalizations, no duplicate wake is enqueued
    expect(enqueueWakeup).not.toHaveBeenCalled();
  }, 60_000);
});
