import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan, type CapturedQuery } from "./helpers/query-plan.js";
import {
  abandonedWorkspaceFilesHeldOnLease,
  abandonedWorkspaceFilesHeldSql,
  expireAbandonedWorkspaceFileHolds,
  nextAbandonedWorkspaceFileHoldExpiryAt,
  parkAbandonedWorkspaceFilesLease,
} from "../services/remote-workspace-abandoned-files-hold.js";
import { REMOTE_WORKSPACE_ABANDONED_EPOCH_SCHEMA } from "../services/remote-workspace-epoch-abandonment.js";
import { abandonedPreparedRemoteWorkspaceExists } from "../services/remote-workspace-abandoned-preparation.js";

describe("execution_workspaces abandoned epochs query plans under force_generic_plan", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let otherCompanyId: string;
  let agentId: string;
  let otherAgentId: string;
  let environmentId: string;
  let issueId: string;
  let heldRunId: string;
  let preparedAbandonedRunId: string;
  let preparedInvalidUuidRunId: string;
  let preparedUpperUuidRunId: string;
  let preparedSyncedRunId: string;
  let preparedWrongCompanyRunId: string;
  let dueWorkspaceId: string;
  let futureWorkspaceId: string;
  let releasedWorkspaceId: string;
  let nonArrayWorkspaceId: string;
  let otherCompanyWorkspaceId: string;
  let heldLeaseId: string;
  let releasedLeaseId: string;
  let unheldLeaseId: string;
  let crossCompanyLeaseId: string;
  let dueRetainUntilIso: string;
  let futureRetainUntilIso: string;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-abandoned-epochs-plan-");
    db = createDb(temporary.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    companyId = randomUUID();
    otherCompanyId = randomUUID();
    agentId = randomUUID();
    otherAgentId = randomUUID();
    environmentId = randomUUID();
    issueId = randomUUID();
    heldRunId = randomUUID();
    preparedAbandonedRunId = randomUUID();
    preparedInvalidUuidRunId = randomUUID();
    preparedUpperUuidRunId = randomUUID();
    preparedSyncedRunId = randomUUID();
    preparedWrongCompanyRunId = randomUUID();
    dueWorkspaceId = randomUUID();
    futureWorkspaceId = randomUUID();
    releasedWorkspaceId = randomUUID();
    nonArrayWorkspaceId = randomUUID();
    otherCompanyWorkspaceId = randomUUID();
    heldLeaseId = randomUUID();
    releasedLeaseId = randomUUID();
    unheldLeaseId = randomUUID();
    crossCompanyLeaseId = randomUUID();

    const nowMs = Date.now();
    dueRetainUntilIso = new Date(nowMs - 60_000).toISOString();
    futureRetainUntilIso = new Date(nowMs + 3_600_000).toISOString();
    const pastAbandonedIso = new Date(nowMs - 31 * 86_400_000).toISOString();

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Abandoned Epochs Plan Company",
        issuePrefix: `AE${companyId.slice(0, 6)}`,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: otherCompanyId,
        name: "Other Abandoned Epochs Company",
        issuePrefix: `OE${otherCompanyId.slice(0, 6)}`,
        requireBoardApprovalForNewAgents: false,
      },
    ]);

    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "Abandoned Epochs Agent",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } },
      },
      {
        id: otherAgentId,
        companyId: otherCompanyId,
        name: "Other Abandoned Epochs Agent",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } },
      },
    ]);

    await db.insert(environments).values({
      id: environmentId,
      name: "Abandoned Epochs Sandbox",
      driver: "daytona",
      status: "active",
      config: {},
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Abandoned Epochs Issue",
      status: "done",
      assigneeAgentId: agentId,
    });

    await db.$client.unsafe(`
      INSERT INTO execution_workspaces (
        id, company_id, mode, strategy_type, name, status, provider_type,
        metadata, last_used_at, opened_at, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        '${companyId}'::uuid,
        'isolated',
        'remote_sandbox',
        'hist-workspace-' || n::text,
        'closed',
        'daytona',
        jsonb_build_object('driver', 'daytona', 'seq', n),
        now() - (n || ' minutes')::interval,
        now() - (n || ' minutes')::interval,
        now() - (n || ' minutes')::interval,
        now() - (n || ' minutes')::interval
      FROM generate_series(1, 20000) AS n
    `);

    await db.insert(executionWorkspaces).values([
      {
        id: dueWorkspaceId,
        companyId,
        sourceIssueId: issueId,
        mode: "isolated",
        strategyType: "remote_sandbox",
        name: "due-abandoned-workspace",
        status: "active",
        providerType: "daytona",
        metadata: {
          remoteWorkspaceAbandonedEpochs: [
            {
              schema: REMOTE_WORKSPACE_ABANDONED_EPOCH_SCHEMA,
              epoch: 1,
              runId: preparedAbandonedRunId,
              abandonedAt: pastAbandonedIso,
              retainUntil: dueRetainUntilIso,
              location: {
                environmentId,
                leaseId: heldLeaseId,
                providerLeaseId: "sbx-held-due",
                remoteCwd: "/workspaces/due",
              },
            },
          ],
        },
      },
      {
        id: futureWorkspaceId,
        companyId,
        sourceIssueId: issueId,
        mode: "isolated",
        strategyType: "remote_sandbox",
        name: "future-abandoned-workspace",
        status: "active",
        providerType: "daytona",
        metadata: {
          remoteWorkspaceAbandonedEpochs: [
            {
              schema: REMOTE_WORKSPACE_ABANDONED_EPOCH_SCHEMA,
              epoch: 2,
              runId: heldRunId,
              abandonedAt: pastAbandonedIso,
              retainUntil: futureRetainUntilIso,
              location: {
                environmentId,
                leaseId: heldLeaseId,
                providerLeaseId: "sbx-held-future",
                remoteCwd: "/workspaces/future",
              },
            },
          ],
        },
      },
      {
        id: releasedWorkspaceId,
        companyId,
        sourceIssueId: issueId,
        mode: "isolated",
        strategyType: "remote_sandbox",
        name: "released-abandoned-workspace",
        status: "active",
        providerType: "daytona",
        metadata: {
          remoteWorkspaceAbandonedEpochs: [
            {
              schema: REMOTE_WORKSPACE_ABANDONED_EPOCH_SCHEMA,
              epoch: 3,
              runId: heldRunId,
              abandonedAt: pastAbandonedIso,
              retainUntil: new Date(nowMs - 3_600_000).toISOString(),
              released: {
                reason: "discarded",
                releasedAt: pastAbandonedIso,
                actorType: "system",
                actorId: "test",
              },
              location: {
                environmentId,
                leaseId: releasedLeaseId,
                providerLeaseId: "sbx-released-only",
                remoteCwd: "/workspaces/released",
              },
            },
          ],
        },
      },
      {
        id: nonArrayWorkspaceId,
        companyId,
        mode: "isolated",
        strategyType: "remote_sandbox",
        name: "non-array-abandoned-workspace",
        status: "active",
        providerType: "daytona",
        metadata: {
          remoteWorkspaceAbandonedEpochs: { malformed: true },
        },
      },
      {
        id: otherCompanyWorkspaceId,
        companyId: otherCompanyId,
        mode: "isolated",
        strategyType: "remote_sandbox",
        name: "other-company-abandoned-workspace",
        status: "active",
        providerType: "daytona",
        metadata: {
          remoteWorkspaceAbandonedEpochs: [
            {
              schema: REMOTE_WORKSPACE_ABANDONED_EPOCH_SCHEMA,
              epoch: 4,
              runId: preparedWrongCompanyRunId,
              abandonedAt: pastAbandonedIso,
              retainUntil: new Date(nowMs + 7_200_000).toISOString(),
              location: {
                environmentId,
                leaseId: crossCompanyLeaseId,
                providerLeaseId: "sbx-other-company-only",
                remoteCwd: "/workspaces/other",
              },
            },
          ],
        },
      },
    ]);

    await db.$client.unsafe(`
      INSERT INTO heartbeat_runs (
        id, company_id, agent_id, scope_kind, issue_id, native_issue_id,
        status, runtime_mode, error_code, created_at, updated_at, finished_at,
        context_snapshot, result_json, runner_profile_json
      ) VALUES
      (
        '${heldRunId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue',
        '${issueId}'::uuid, '${issueId}'::uuid,
        'failed', 'native', NULL,
        now() - interval '15 minutes', now() - interval '10 minutes', now() - interval '10 minutes',
        '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
      ),
      (
        '${preparedAbandonedRunId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue',
        '${issueId}'::uuid, '${issueId}'::uuid,
        'failed', 'native', NULL,
        now() - interval '15 minutes', now() - interval '10 minutes', now() - interval '10 minutes',
        '{}'::jsonb, '{}'::jsonb,
        jsonb_build_object(
          'remoteWorkspace',
          jsonb_build_object(
            'state', 'prepared',
            'workspaceId', '${dueWorkspaceId}',
            'epoch', 1,
            'leaseId', '${heldLeaseId}',
            'providerLeaseId', 'sbx-held-due',
            'remoteCwd', '/workspaces/due'
          )
        )
      ),
      (
        '${preparedInvalidUuidRunId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue',
        '${issueId}'::uuid, '${issueId}'::uuid,
        'failed', 'native', NULL,
        now() - interval '15 minutes', now() - interval '10 minutes', now() - interval '10 minutes',
        '{}'::jsonb, '{}'::jsonb,
        jsonb_build_object(
          'remoteWorkspace',
          jsonb_build_object('state', 'prepared', 'workspaceId', 'not-a-valid-uuid', 'epoch', 1)
        )
      ),
      (
        '${preparedUpperUuidRunId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue',
        '${issueId}'::uuid, '${issueId}'::uuid,
        'failed', 'native', NULL,
        now() - interval '15 minutes', now() - interval '10 minutes', now() - interval '10 minutes',
        '{}'::jsonb, '{}'::jsonb,
        jsonb_build_object(
          'remoteWorkspace',
          jsonb_build_object('state', 'prepared', 'workspaceId', '${dueWorkspaceId.toUpperCase()}', 'epoch', 1)
        )
      ),
      (
        '${preparedSyncedRunId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue',
        '${issueId}'::uuid, '${issueId}'::uuid,
        'failed', 'native', NULL,
        now() - interval '15 minutes', now() - interval '10 minutes', now() - interval '10 minutes',
        '{}'::jsonb, '{}'::jsonb,
        jsonb_build_object(
          'nativeWorkspaceSync', jsonb_build_object('state', 'synced'),
          'remoteWorkspace',
          jsonb_build_object('state', 'prepared', 'workspaceId', '${dueWorkspaceId}', 'epoch', 1)
        )
      ),
      (
        '${preparedWrongCompanyRunId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue',
        '${issueId}'::uuid, '${issueId}'::uuid,
        'failed', 'native', NULL,
        now() - interval '15 minutes', now() - interval '10 minutes', now() - interval '10 minutes',
        '{}'::jsonb, '{}'::jsonb,
        jsonb_build_object(
          'remoteWorkspace',
          jsonb_build_object('state', 'prepared', 'workspaceId', '${otherCompanyWorkspaceId}', 'epoch', 4)
        )
      )
    `);

    await db.insert(environmentLeases).values([
      {
        id: heldLeaseId,
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: heldRunId,
        status: "pending_cleanup",
        leasePolicy: "ephemeral",
        provider: "daytona",
        providerLeaseId: "sbx-held-future",
        cleanupStatus: "failed",
        metadata: { pendingCleanupInFlight: false },
      },
      {
        id: releasedLeaseId,
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: heldRunId,
        status: "pending_cleanup",
        leasePolicy: "ephemeral",
        provider: "daytona",
        providerLeaseId: "sbx-released-only",
        cleanupStatus: "failed",
        metadata: { pendingCleanupInFlight: false },
      },
      {
        id: unheldLeaseId,
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: heldRunId,
        status: "pending_cleanup",
        leasePolicy: "ephemeral",
        provider: "daytona",
        providerLeaseId: "sbx-unheld",
        cleanupStatus: "failed",
        metadata: { pendingCleanupInFlight: false },
      },
      {
        id: crossCompanyLeaseId,
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: heldRunId,
        status: "pending_cleanup",
        leasePolicy: "ephemeral",
        provider: "daytona",
        providerLeaseId: "sbx-other-company-only",
        cleanupStatus: "failed",
        metadata: { pendingCleanupInFlight: false },
      },
    ]);

    await db.$client.unsafe("VACUUM ANALYZE execution_workspaces");
    await db.$client.unsafe("VACUUM ANALYZE environment_leases");
    await db.$client.unsafe("VACUUM ANALYZE heartbeat_runs");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 }).catch(() => {});
    await temporary?.cleanup();
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("uses execution_workspaces_abandoned_epochs_idx for nextAbandonedWorkspaceFileHoldExpiryAt", async () => {
    const { result, queries } = await captureClientQueries(db, () => nextAbandonedWorkspaceFileHoldExpiryAt(db));
    expect(result).toBe(Date.parse(dueRetainUntilIso));
    const query = queries.find((q) => q.query.includes("execution_workspaces"));
    expect(query).toBeDefined();
    const nodes = await explainGenericPlan(db, query!);
    expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "execution_workspaces")).toBe(false);
    expect(nodes.some((n) => n.index === "execution_workspaces_abandoned_epochs_idx")).toBe(true);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("uses execution_workspaces_abandoned_epochs_idx for abandonedWorkspaceFilesHeldSql and abandonedWorkspaceFilesHeldOnLease", async () => {
    const heldCheck = await captureClientQueries(db, () =>
      abandonedWorkspaceFilesHeldOnLease(db, {
        companyId,
        provider: "daytona",
        providerLeaseId: "sbx-held-future",
      }),
    );
    expect(heldCheck.result).toBe(true);
    const heldQuery = heldCheck.queries.find((q) => q.query.includes("execution_workspaces"));
    expect(heldQuery).toBeDefined();
    const heldNodes = await explainGenericPlan(db, heldQuery!);
    expect(heldNodes.some((n) => n.type === "Seq Scan" && n.relation === "execution_workspaces")).toBe(false);
    expect(heldNodes.some((n) => n.index === "execution_workspaces_abandoned_epochs_idx")).toBe(true);

    expect(
      await abandonedWorkspaceFilesHeldOnLease(db, {
        companyId,
        provider: "daytona",
        providerLeaseId: "sbx-released-only",
      }),
    ).toBe(false);
    expect(
      await abandonedWorkspaceFilesHeldOnLease(db, {
        companyId,
        provider: "daytona",
        providerLeaseId: "sbx-other-company-only",
      }),
    ).toBe(false);

    const directSql = await captureClientQueries(db, () =>
      db
        .select({ held: sql<boolean>`${abandonedWorkspaceFilesHeldSql(companyId, "sbx-held-future")}` })
        .from(companies)
        .where(eq(companies.id, companyId))
        .limit(1),
    );
    expect(directSql.result[0]?.held).toBe(true);
    const directQuery = directSql.queries.find((q) => q.query.includes("execution_workspaces"));
    expect(directQuery).toBeDefined();
    const directNodes = await explainGenericPlan(db, directQuery!);
    expect(directNodes.some((n) => n.type === "Seq Scan" && n.relation === "execution_workspaces")).toBe(false);
    expect(directNodes.some((n) => n.index === "execution_workspaces_abandoned_epochs_idx")).toBe(true);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("uses execution_workspaces_abandoned_epochs_idx for parkAbandonedWorkspaceFilesLease", async () => {
    expect(
      await parkAbandonedWorkspaceFilesLease(
        db,
        { id: releasedLeaseId, companyId, heartbeatRunId: heldRunId },
        ["pending_cleanup"],
      ),
    ).toBe(false);
    expect(
      await parkAbandonedWorkspaceFilesLease(
        db,
        { id: unheldLeaseId, companyId, heartbeatRunId: heldRunId },
        ["pending_cleanup"],
      ),
    ).toBe(false);
    expect(
      await parkAbandonedWorkspaceFilesLease(
        db,
        { id: crossCompanyLeaseId, companyId, heartbeatRunId: heldRunId },
        ["pending_cleanup"],
      ),
    ).toBe(false);

    const txQueries: CapturedQuery[] = [];
    const client = db.$client as unknown as {
      begin: (...args: unknown[]) => Promise<unknown>;
    };
    const origBegin = client.begin.bind(client);
    client.begin = (...args: unknown[]) => {
      const fnIdx = args.findIndex((arg) => typeof arg === "function");
      if (fnIdx >= 0) {
        const origCb = args[fnIdx] as (sqlClient: { unsafe: (...a: unknown[]) => unknown }) => unknown;
        args[fnIdx] = (sqlClient: { unsafe: (...a: unknown[]) => unknown }) => {
          const origUnsafe = sqlClient.unsafe.bind(sqlClient);
          sqlClient.unsafe = (query: unknown, params?: unknown, opts?: unknown) => {
            if (typeof query === "string") {
              txQueries.push({ query, params: Array.isArray(params) ? params : [] });
            }
            return origUnsafe(query, params, opts);
          };
          return origCb(sqlClient);
        };
      }
      return origBegin(...args);
    };
    let result = false;
    try {
      result = await parkAbandonedWorkspaceFilesLease(
        db,
        { id: heldLeaseId, companyId, heartbeatRunId: heldRunId },
        ["pending_cleanup"],
      );
    } finally {
      client.begin = origBegin;
    }
    expect(result).toBe(true);
    const updateQuery = txQueries.find(
      (q) => q.query.includes('"environment_leases"') && q.query.includes("execution_workspaces"),
    );
    expect(updateQuery).toBeDefined();

    await db
      .update(environmentLeases)
      .set({ status: "pending_cleanup", metadata: { pendingCleanupInFlight: false } })
      .where(and(eq(environmentLeases.id, heldLeaseId), eq(environmentLeases.companyId, companyId)));

    const nodes = await explainGenericPlan(db, updateQuery!);
    expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "execution_workspaces")).toBe(false);
    expect(nodes.some((n) => n.index === "execution_workspaces_abandoned_epochs_idx")).toBe(true);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("uses partial or primary key index with zero Seq Scans for abandonedPreparedRemoteWorkspaceExists", async () => {
    const { result, queries } = await captureClientQueries(db, () =>
      db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(abandonedPreparedRemoteWorkspaceExists()),
    );
    expect(result.map((r) => r.id)).toEqual([preparedAbandonedRunId]);
    const query = queries.find((q) => q.query.includes("execution_workspaces"));
    expect(query).toBeDefined();
    const nodes = await explainGenericPlan(db, query!);
    expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "execution_workspaces")).toBe(false);
    expect(
      nodes.some(
        (n) =>
          n.index === "execution_workspaces_abandoned_epochs_idx"
          || n.index === "execution_workspaces_pkey",
      ),
    ).toBe(true);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("uses execution_workspaces_abandoned_epochs_idx for expireAbandonedWorkspaceFileHolds", async () => {
    const { result, queries } = await captureClientQueries(db, () =>
      expireAbandonedWorkspaceFileHolds(db, new Date()),
    );
    expect(result).toEqual({ expired: 1 });
    const selectQuery = queries.find(
      (q) =>
        q.query.includes('"execution_workspaces"')
        && q.query.includes("remoteWorkspaceAbandonedEpochs")
        && q.query.toLowerCase().includes("select"),
    );
    expect(selectQuery).toBeDefined();
    const nodes = await explainGenericPlan(db, selectQuery!);
    expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "execution_workspaces")).toBe(false);
    expect(nodes.some((n) => n.index === "execution_workspaces_abandoned_epochs_idx")).toBe(true);

    const nextAfterExpire = await nextAbandonedWorkspaceFileHoldExpiryAt(db);
    expect(nextAfterExpire).toBe(Date.parse(futureRetainUntilIso));
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});
