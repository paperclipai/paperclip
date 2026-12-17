import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  applyPendingMigrations,
  chatActions,
  chatConversations,
  chatEndpoints,
  chatExternalPrincipals,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { readChatControlRecoveryStop } from "../services/chat-control-recovery-stop.js";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries, explainGenericPlan, type CapturedQuery, type GenericPlanNode } from "./helpers/query-plan.js";

const MIGRATION_FILE = "0554_tense_goblin_queen.sql";
const COALESCED_INTO_INDEX = "agent_wakeup_requests_coalesced_into_idx";
const WORKSPACE_OPERATION_STATUS_INDEX = "workspace_operations_status_id_idx";
const EXPECTED_INDEXES = [COALESCED_INTO_INDEX, WORKSPACE_OPERATION_STATUS_INDEX] as const;
const INDEX_SCAN_NODE_TYPES = new Set(["Index Scan", "Index Only Scan", "Bitmap Index Scan"]);
const STATUS_ONLY_WORKSPACE_OPERATION_KINDS = [
  "workspace_runtime_control_operation",
  "native_workspace_finalize_attempt",
  "workspace_command_operation",
  "remote_snapshot_save",
  "remote_workspace_migration",
] as const;

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_WAKEUP_WORKSPACE_INDEX_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

function expectIndexedPlan(plan: GenericPlanNode[], expectedIndex: string, relation: string) {
  expect(
    plan.some((node) => node.index === expectedIndex && INDEX_SCAN_NODE_TYPES.has(node.type)),
    `expected ${expectedIndex} in plan: ${JSON.stringify(plan)}`,
  ).toBe(true);
  expect(
    plan.some((node) => node.type === "Seq Scan" && node.relation === relation),
    `unexpected Seq Scan on ${relation} in plan: ${JSON.stringify(plan)}`,
  ).toBe(false);
}

function flattenPlan(node: Record<string, unknown>, out: GenericPlanNode[] = []): GenericPlanNode[] {
  out.push({
    type: String(node["Node Type"] ?? ""),
    index: typeof node["Index Name"] === "string" ? node["Index Name"] : undefined,
    relation: typeof node["Relation Name"] === "string" ? node["Relation Name"] : undefined,
    removed: Number(node["Rows Removed by Filter"] ?? 0),
  });
  for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? []) flattenPlan(child, out);
  return out;
}

async function explainSettledPlan(planDb: ReturnType<typeof createDb>, captured: CapturedQuery) {
  const stmtName = `settled_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await planDb.$client.unsafe(`PREPARE ${stmtName} AS ${captured.query}`);
  try {
    const [meta] = await planDb.$client<{ parameter_types: string[] }[]>`
      SELECT parameter_types::text[] AS parameter_types FROM pg_prepared_statements WHERE name = ${stmtName}
    `;
    const args = captured.params
      .map((value, index) => `'${String(value).replace(/'/g, "''")}'::${meta!.parameter_types[index]}`)
      .join(", ");
    for (let attempt = 0; attempt < 6; attempt++) await planDb.$client.unsafe(`EXECUTE ${stmtName}(${args})`);
    const [explained] = await planDb.$client.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE ${stmtName}(${args})`);
    return flattenPlan((explained["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan);
  } finally {
    await planDb.$client.unsafe(`DEALLOCATE ${stmtName}`);
  }
}

describe.skipIf(!support.supported)("coalesced wakeup and workspace operation status indexes", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    database = externalDatabaseUrl
      ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("wakeup-workspace-op-indexes-");
    db = createDb(database.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  it("builds both indexes outside a transaction, re-runs idempotently, and marks them valid and ready", async () => {
    const migrationSql = await readFile(
      new URL(`../../../packages/db/src/migrations/${MIGRATION_FILE}`, import.meta.url),
      "utf8",
    );
    const hash = createHash("sha256").update(migrationSql).digest("hex");
    for (const name of EXPECTED_INDEXES) {
      expect(migrationSql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}"`);
    }

    await db.$client`DELETE FROM drizzle.__drizzle_migrations WHERE hash = ${hash}`;
    for (const name of EXPECTED_INDEXES) await db.$client.unsafe(`DROP INDEX IF EXISTS "${name}"`);
    await applyPendingMigrations(database.connectionString);

    await db.$client`DELETE FROM drizzle.__drizzle_migrations WHERE hash = ${hash}`;
    await applyPendingMigrations(database.connectionString);
    await applyPendingMigrations(database.connectionString);

    const [history] = await db.$client<{ count: number }[]>`
      SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations WHERE hash = ${hash}
    `;
    expect(history?.count).toBe(1);

    const rows = await db.$client<{ name: string; indisvalid: boolean; indisready: boolean; definition: string }[]>`
      SELECT c.relname AS name, i.indisvalid, i.indisready, pg_get_indexdef(i.indexrelid) AS definition
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname = ANY(${[...EXPECTED_INDEXES]}::text[])
      ORDER BY c.relname
    `;
    expect(rows).toHaveLength(EXPECTED_INDEXES.length);
    const byName = new Map(rows.map((row) => [row.name, row]));
    expect(byName.get(COALESCED_INTO_INDEX)).toMatchObject({ indisvalid: true, indisready: true });
    expect(byName.get(COALESCED_INTO_INDEX)?.definition).toContain(
      "(company_id, ((payload ->> 'coalescedIntoWakeupRequestId'::text)))",
    );
    expect(byName.get(WORKSPACE_OPERATION_STATUS_INDEX)).toMatchObject({ indisvalid: true, indisready: true });
    expect(byName.get(WORKSPACE_OPERATION_STATUS_INDEX)?.definition).toContain("(status, id)");
  }, 90_000);

  it("serves the chat recovery stop source lookup under force_generic_plan", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const endpointId = randomUUID();
    const wakeupRequestId = randomUUID();
    const principalId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Coalesced Index Proof", issuePrefix: `CI${companyId.slice(0, 6).toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Chat agent", adapterType: "process" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Chat task" });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: `chat:slack:${endpointId}`,
      name: "Slack",
      type: "chat",
      status: "active",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Slack channel",
      uid: `chat-slack-${endpointId}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
    });
    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId,
      provider: "slack",
      publicId: randomUUID(),
      assignedAgentId: agentId,
      status: "active",
    });
    const [conversation] = await db
      .insert(chatConversations)
      .values({
        companyId,
        endpointId,
        issueId,
        externalConversationId: `slack-conversation-${issueId}`,
        externalLabel: "Slack thread",
      })
      .returning({ id: chatConversations.id });

    await db.$client`
      WITH seeded AS (
        SELECT gen_random_uuid() AS id, g FROM generate_series(1, 20000) g
      ), wakes AS (
        INSERT INTO agent_wakeup_requests (id, company_id, agent_id, source, status, payload, run_id)
        SELECT id, ${companyId}::uuid, ${agentId}::uuid, 'chat', 'completed',
          jsonb_build_object('issueId', ${issueId}::text, 'note', repeat('x', 200)), gen_random_uuid()
        FROM seeded
      )
      INSERT INTO chat_actions (id, company_id, endpoint_id, conversation_id, kind, provider_action_id, status, payload)
      SELECT id, ${companyId}::uuid, ${endpointId}::uuid, ${conversation!.id}::uuid, 'inbound_wakeup',
        'inbound_wakeup:' || id::text, 'processed', jsonb_build_object('issueId', ${issueId}::text)
      FROM seeded WHERE g % 4 = 0
    `;
    await db.$client`
      INSERT INTO agent_wakeup_requests (company_id, agent_id, source, status, payload)
      SELECT ${companyId}::uuid, ${agentId}::uuid, 'chat', 'coalesced',
        jsonb_build_object('issueId', ${issueId}::text, 'coalescedIntoWakeupRequestId', gen_random_uuid()::text)
      FROM generate_series(1, 200)
    `;

    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "chat",
      status: "completed",
      payload: { issueId },
    });
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        status: "succeeded",
        wakeupRequestId,
        contextSnapshot: { issueId },
      })
      .returning({ id: heartbeatRuns.id });
    await db.$client`UPDATE agent_wakeup_requests SET run_id = ${run!.id}::uuid WHERE id = ${wakeupRequestId}::uuid`;
    await db.insert(chatExternalPrincipals).values({
      id: principalId,
      companyId,
      provider: "slack",
      providerAccountId: "test-workspace",
      externalId: randomUUID(),
    });
    await db.insert(chatActions).values({
      id: wakeupRequestId,
      companyId,
      endpointId,
      conversationId: conversation!.id,
      principalId,
      kind: "inbound_wakeup",
      providerActionId: `inbound_wakeup:${wakeupRequestId}`,
      status: "processed",
      payload: { version: 1, issueId, agentId, sessionGeneration: 1 },
    });
    await db.$client.unsafe("VACUUM ANALYZE agent_wakeup_requests");
    await db.$client.unsafe("VACUUM ANALYZE chat_actions");

    const captured = await captureClientQueries(db, () =>
      readChatControlRecoveryStop(db, { companyId, agentId, issueId, sourceRunId: run!.id }),
    );
    const sourceQuery = captured.queries.find(
      (q) => q.query.includes('"chat_actions"') && q.query.includes("coalescedIntoWakeupRequestId"),
    );
    expect(sourceQuery, JSON.stringify(captured.queries.map((q) => q.query))).toBeDefined();

    expectIndexedPlan(await explainGenericPlan(db, sourceQuery!), COALESCED_INTO_INDEX, "agent_wakeup_requests");
  }, 90_000);

  it("serves the recovery sweep's workspace operation status lookups once the prepared plan settles", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Workspace Op Index Proof", issuePrefix: `WO${companyId.slice(0, 6).toUpperCase()}` });
    await db.$client`
      INSERT INTO workspace_operations (company_id, phase, status, metadata, finished_at)
      SELECT ${companyId}::uuid,
        (ARRAY['workspace_finalize', 'worktree_prepare', 'remote_workspace_snapshot', 'remote_workspace_migration'])[1 + (g % 4)],
        'succeeded', jsonb_build_object('note', repeat('x', 200)), now()
      FROM generate_series(1, 20000) g
    `;
    await db.$client`
      INSERT INTO workspace_operations (company_id, phase, status, metadata)
      SELECT ${companyId}::uuid,
        (ARRAY['workspace_finalize', 'worktree_prepare', 'remote_workspace_snapshot', 'remote_workspace_migration'])[1 + (g % 4)],
        CASE WHEN g % 2 = 0 THEN 'running' ELSE 'pending' END,
        CASE WHEN g % 5 = 0 THEN jsonb_build_object('runtimeControlOwner', jsonb_build_object()) ELSE '{}'::jsonb END
      FROM generate_series(1, 20) g
    `;
    await db.$client.unsafe("VACUUM ANALYZE workspace_operations");

    for (const kindId of STATUS_ONLY_WORKSPACE_OPERATION_KINDS) {
      const kind = OWNABLE_KINDS.find((candidate) => candidate.id === kindId);
      expect(kind?.listInProgress, kindId).toBeTruthy();
      const captured = await captureClientQueries(db, () => kind!.listInProgress!(db, 50, 0));
      const listQuery = captured.queries.find((q) => q.query.includes('from "workspace_operations"'));
      expect(listQuery, kindId).toBeDefined();
      expectIndexedPlan(await explainSettledPlan(db, listQuery!), WORKSPACE_OPERATION_STATUS_INDEX, "workspace_operations");
    }
  }, 90_000);
});
