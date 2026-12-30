import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  issues,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES, type DeliveryQueue } from "../delivery-work-notifications.js";
import { OWNABLE_KINDS } from "../recovery/ownership-registry.js";
import { registerCancelledWorkspacePreservationWork } from "./native-failed-workspace-recovery.js";

type CapturedQuery = { query: string; params: unknown[] };

function formatParam(p: unknown): string {
  if (p === null || p === undefined) return "NULL";
  if (p instanceof Date) return `'${p.toISOString()}'::timestamptz`;
  if (typeof p === "number" || typeof p === "boolean") return String(p);
  return `'${String(p).replaceAll("'", "''")}'`;
}

async function explainGenericPlan(
  client: ReturnType<typeof createDb>["$client"],
  queryText: string,
  params: unknown[],
): Promise<string> {
  const prepName = `plan_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await client.unsafe("SET plan_cache_mode = 'force_generic_plan'");
  await client.unsafe(`PREPARE ${prepName} AS ${queryText}`);
  try {
    const paramList = params.map(formatParam).join(", ");
    const execSql = params.length
      ? `EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${prepName}(${paramList})`
      : `EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${prepName}`;
    const rows = await client.unsafe(execSql);
    return rows.map((row: Record<string, unknown>) => String(row["QUERY PLAN"] ?? "")).join("\n");
  } finally {
    await client.unsafe(`DEALLOCATE ${prepName}`);
  }
}

async function captureQueries(
  client: ReturnType<typeof createDb>["$client"],
  fn: () => Promise<unknown>,
): Promise<CapturedQuery[]> {
  const captured: CapturedQuery[] = [];
  const original = client.unsafe.bind(client);
  const spy = vi.spyOn(client, "unsafe").mockImplementation(((query: string, params?: unknown[], options?: unknown) => {
    captured.push({ query, params: Array.isArray(params) ? [...params] : [] });
    return original(query, params as never, options as never);
  }) as typeof client.unsafe);
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return captured;
}

describe("heartbeat_runs prepared workspace partial index plans", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;
  let issueId: string;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-ws-prepared-idx-");
    db = createDb(temporary.connectionString, { maxConnections: 4, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    companyId = randomUUID();
    agentId = randomUUID();
    issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Workspace Index Perf",
      issuePrefix: `WI${companyId.slice(0, 6)}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Workspace Perf Agent",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Workspace Perf Issue",
      status: "in_progress",
      assigneeAgentId: agentId,
    });

    await db.$client.unsafe(`
      INSERT INTO heartbeat_runs (
        id, company_id, agent_id, scope_kind, issue_id, native_issue_id,
        status, runtime_mode, native_phase, created_at, updated_at, finished_at,
        context_snapshot, result_json, runner_profile_json
      )
      SELECT
        gen_random_uuid(),
        '${companyId}'::uuid,
        '${agentId}'::uuid,
        'issue',
        '${issueId}'::uuid,
        '${issueId}'::uuid,
        CASE
          WHEN n <= 2000 THEN 'succeeded'
          WHEN n <= 2495 THEN 'failed'
          WHEN n <= 3995 THEN 'cancelled'
          ELSE 'running'
        END,
        'native',
        CASE
          WHEN n <= 2000 THEN 'applied'
          WHEN n <= 3995 THEN 'terminal_failure'
          ELSE 'observed'
        END,
        now() - (n || ' seconds')::interval,
        now() - (n || ' seconds')::interval,
        CASE WHEN n <= 3995 THEN now() - (n || ' seconds')::interval ELSE NULL END,
        '{}'::jsonb,
        CASE
          WHEN n BETWEEN 3986 AND 3995 THEN '{"nativeCancellation":{"dispatchState":"acknowledged"}}'::jsonb
          ELSE '{}'::jsonb
        END,
        CASE
          WHEN n <= 2000 THEN '{"nativeWorkspaceSync":{"state":"finalized","workspaceId":"ws-1"}}'::jsonb
          WHEN n <= 3985 THEN '{"remoteWorkspace":{"state":"saved","workspaceId":"ws-2"}}'::jsonb
          WHEN n BETWEEN 3986 AND 3990 THEN '{"nativeWorkspaceSync":{"state":"prepared","workspaceId":"ws-1"}}'::jsonb
          WHEN n BETWEEN 3991 AND 3995 THEN '{"remoteWorkspace":{"state":"prepared","workspaceId":"ws-2"}}'::jsonb
          ELSE '{"nativeWorkspaceSync":{"state":"prepared","workspaceId":"ws-1"}}'::jsonb
        END
      FROM generate_series(1, 4000) AS n
    `);

    await db.$client.unsafe("VACUUM ANALYZE heartbeat_runs");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  it("explains ownership-registry native_pending_workspace_export using heartbeat_runs_native_workspace_sync_prepared_idx", async () => {
    const kind = OWNABLE_KINDS.find((entry) => entry.id === "native_pending_workspace_export");
    expect(kind?.listInProgress).toBeDefined();

    let result: Awaited<ReturnType<NonNullable<NonNullable<typeof kind>["listInProgress"]>>> | null = null;
    const queries = await captureQueries(db.$client, async () => {
      result = await kind!.listInProgress!(db, 200, 0);
    });

    expect(result).not.toBeNull();
    expect(result!.truncated).toBe(false);
    expect(result!.records).toHaveLength(10);
    const ids = result!.records.map((record) => record.recordId);
    expect(ids).toEqual([...ids].sort());

    const query = queries.find((entry) => entry.query.includes("'nativeWorkspaceSync'->>'state' = 'prepared'"));
    expect(query).toBeDefined();
    const plan = await explainGenericPlan(db.$client, query!.query, query!.params);
    expect(plan).toContain("heartbeat_runs_native_workspace_sync_prepared_idx");
    expect(plan).not.toContain("Seq Scan on heartbeat_runs");
    expect(plan).not.toContain("heartbeat_runs_pkey");
  });

  it("explains registerCancelledWorkspacePreservationWork load using both prepared partial indexes", async () => {
    const tasks = new Map<DeliveryQueue, { run: (signal: AbortSignal) => Promise<void> }>();
    const coordinator = {
      register(queue: DeliveryQueue, task: { run: (signal: AbortSignal) => Promise<void> }) {
        tasks.set(queue, task);
        return {
          invalidate() {},
          async stop() {},
          wake() {},
        };
      },
    } as unknown as ReturnType<typeof createDeliveryWorkCoordinator>;

    const handle = registerCancelledWorkspacePreservationWork(
      db,
      coordinator,
      () => true,
      async () => true,
    );

    try {
      const controller = new AbortController();
      const queries = await captureQueries(db.$client, () =>
        tasks.get(DELIVERY_QUEUES.cancelledWorkspacePreservation)!.run(controller.signal),
      );
      const loadQuery = queries.find(
        (entry) =>
          entry.query.includes("'nativeWorkspaceSync'->>'state' = 'prepared'") &&
          entry.query.includes("'remoteWorkspace'->>'state' = 'prepared'") &&
          entry.query.includes('order by "heartbeat_runs"."id" asc'),
      );
      expect(loadQuery).toBeDefined();
      const plan = await explainGenericPlan(db.$client, loadQuery!.query, loadQuery!.params);
      expect(plan).toMatch(/heartbeat_runs_(cancelled_workspace_preservation|native_workspace_sync_prepared)_idx/);
      expect(plan).toContain("heartbeat_runs_remote_workspace_prepared_idx");
      expect(plan).not.toContain("Seq Scan on heartbeat_runs");
      expect(plan).not.toContain("heartbeat_runs_company_status_process_started_idx");
    } finally {
      await handle.stop();
    }
  });
});
