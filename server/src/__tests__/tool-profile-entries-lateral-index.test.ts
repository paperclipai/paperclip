import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  agents,
  chatEndpoints,
  companies,
  createDb,
  issues,
  toolApplications,
  toolCatalogEntries,
  toolConnections,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  captureClientQueries,
  explainGenericPlan,
  flattenPlan,
  type CapturedQuery,
} from "./helpers/query-plan.js";
import { readWarmTurnPrepareRevisionFingerprintDetailed } from "../services/heartbeat/warm-turn-prepare-fingerprint.js";
import {
  invalidateToolAccessReadCache,
  readCachedToolProfileEntriesByProfileIds,
} from "../services/tool-access-read-cache.js";
import { toolAccessService } from "../services/tool-access.js";
import { createConnectionProfileConfigurationReader } from "../services/tool-access/profiles/connection-configuration.js";
import { slackAuthorizationRevision } from "../services/connectors/slack-revision.js";
import { microsoftTeamsAuthorizationRevision } from "../services/connectors/microsoft-teams-revision.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("tool_profile_entries lateral index enforcement across warm-turn prepare, connector revisions, and profile readers", () => {
  let db: Db;
  let cleanup: () => Promise<void>;
  let companyId: string;
  let agentId: string;
  let issueId: string;
  let connectionId: string;
  let slackEndpointId: string;
  let teamsEndpointId: string;
  let managedProfileIds: string[];

  beforeAll(async () => {
    const tempDb = await startEmbeddedPostgresTestDatabase("paperclip-tpe-lateral-idx-");
    db = createDb(tempDb.connectionString);
    cleanup = async () => {
      await db.$client.end();
      await tempDb.cleanup();
    };

    companyId = randomUUID();
    agentId = randomUUID();
    issueId = randomUUID();
    const applicationId = randomUUID();
    connectionId = randomUUID();
    slackEndpointId = randomUUID();
    teamsEndpointId = randomUUID();
    const catalogEntryId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "TPE Lateral Test",
      issuePrefix: `TPE${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "TPE Agent",
      role: "engineer",
      adapterType: "claude_local",
      status: "idle",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Warm turn task",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "TPE App",
      type: "mcp_http",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      uid: `uid-${connectionId.slice(0, 8)}`,
      name: "TPE Connection",
      transport: "rest_api",
      status: "active",
      enabled: true,
    });
    await db.insert(toolCatalogEntries).values({
      id: catalogEntryId,
      companyId,
      applicationId,
      connectionId,
      name: "read_items",
      toolName: "read_items",
      versionHash: "v1",
      status: "active",
      riskLevel: "read",
    });

    // Seed 30 company-managed profiles (including app:<connectionId> and connection-intent:<connectionId>:<agentId>).
    const appProfileId = randomUUID();
    const intentProfileId = randomUUID();
    const otherManagedIds = Array.from({ length: 28 }, () => randomUUID());
    managedProfileIds = [appProfileId, intentProfileId, ...otherManagedIds];

    await db.insert(toolProfiles).values([
      {
        id: appProfileId,
        companyId,
        profileKey: `app:${connectionId}`,
        name: "Managed App Profile",
        status: "active",
        defaultAction: "deny",
      },
      {
        id: intentProfileId,
        companyId,
        profileKey: `connection-intent:${connectionId}:${agentId}`,
        name: "Intent Profile",
        status: "active",
        defaultAction: "deny",
        metadata: { source: "connection_intent", connectionId, agentId },
      },
      ...otherManagedIds.map((id, idx) => ({
        id,
        companyId,
        profileKey: `managed-${idx}`,
        name: `Managed Profile ${idx}`,
        status: "active" as const,
        defaultAction: "deny" as const,
      })),
    ]);

    await db.insert(toolProfileBindings).values([
      {
        companyId,
        profileId: appProfileId,
        targetType: "company",
        targetId: companyId,
      },
      {
        companyId,
        profileId: intentProfileId,
        targetType: "agent",
        targetId: agentId,
      },
      ...otherManagedIds.map((id, idx) => ({
        companyId,
        profileId: id,
        targetType: idx < 15 ? ("agent" as const) : ("team" as const),
        targetId: idx < 15 ? agentId : randomUUID(),
      })),
    ]);

    await db.insert(toolProfileEntries).values(
      managedProfileIds.map((profileId, idx) => ({
        companyId,
        profileId,
        selectorType: idx % 2 === 0 ? ("connection" as const) : ("catalog_entry" as const),
        effect: "include" as const,
        applicationId,
        connectionId,
        catalogEntryId: idx % 2 === 0 ? null : catalogEntryId,
      })),
    );

    // Seed 500 native runner snapshot profiles dominating tool_profiles and tool_profile_entries (~20,000 rows),
    // plus bindings for other agents in the company so all_profile_bindings is non-trivial.
    const nativeProfileIds = Array.from({ length: 500 }, () => randomUUID());
    await db.insert(toolProfiles).values(
      nativeProfileIds.map((id, idx) => ({
        id,
        companyId,
        profileKey: idx % 2 === 0 ? `native:${agentId}:snap-${idx}` : `runner-snap-${idx}`,
        name: `Native Snapshot ${idx}`,
        status: "active" as const,
        defaultAction: "deny" as const,
        metadata: idx % 2 === 0 ? {} : { source: "paperclip_runner" },
      })),
    );
    await db.insert(toolProfileBindings).values(
      nativeProfileIds.slice(0, 250).map((profileId) => ({
        companyId,
        profileId,
        targetType: "agent" as const,
        targetId: randomUUID(),
      })),
    );
    const nativeEntries: Array<typeof toolProfileEntries.$inferInsert> = [];
    for (const npId of nativeProfileIds) {
      for (let j = 0; j < 40; j += 1) {
        nativeEntries.push({
          companyId,
          profileId: npId,
          selectorType: "catalog_entry",
          effect: "include",
          applicationId,
          connectionId,
          catalogEntryId,
        });
      }
    }
    for (let offset = 0; offset < nativeEntries.length; offset += 2000) {
      await db.insert(toolProfileEntries).values(nativeEntries.slice(offset, offset + 2000));
    }

    await db.execute(sql`ANALYZE tool_profiles, tool_profile_entries, tool_profile_bindings`);
  }, 60_000);

  afterAll(async () => {
    await cleanup?.();
  });

  async function explainAutoPlan(captured: CapturedQuery) {
    const client = db.$client as unknown as {
      reserve: () => Promise<{
        unsafe: (q: string) => Promise<Array<Record<string, unknown>>>;
        (strings: TemplateStringsArray, ...values: unknown[]): Promise<Array<Record<string, unknown>>>;
        release: () => void;
      }>;
    };
    const stmtName = `auto_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const conn = await client.reserve();
    try {
      await conn.unsafe("SET plan_cache_mode = auto");
      try {
        await conn.unsafe(`PREPARE ${stmtName} AS ${captured.query}`);
        const [meta] = await conn`select parameter_types::text[] as parameter_types from pg_prepared_statements where name = ${stmtName}`;
        const paramTypes = (meta?.parameter_types as string[] | undefined) ?? [];
        const argsSql = captured.params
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
        const execSql = captured.params.length > 0 ? `EXECUTE ${stmtName}(${argsSql})` : `EXECUTE ${stmtName}`;
        const [explained] = await conn.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${execSql}`);
        return flattenPlan((explained!["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan);
      } finally {
        await conn.unsafe(`DEALLOCATE ${stmtName}`).catch(() => {});
        await conn.unsafe("RESET plan_cache_mode").catch(() => {});
      }
    } finally {
      conn.release();
    }
  }

  async function checkZeroToolProfileEntriesSeqScan(label: string, queries: CapturedQuery[]) {
    const entryQueries = queries.filter((q) => q.query.includes("tool_profile_entries"));
    expect(entryQueries.length, `${label} must execute a tool_profile_entries query`).toBeGreaterThan(0);
    const failures: string[] = [];
    for (const q of entryQueries) {
      for (const [mode, nodes] of [
        ["auto", await explainAutoPlan(q)],
        ["generic", await explainGenericPlan(db, q)],
      ] as const) {
        const seqNodes = nodes.filter(
          (n) => n.relation === "tool_profile_entries" && n.type === "Seq Scan" && (n.loops ?? 0) > 0,
        );
        const usedIdx = nodes.some((n) => n.index === "tool_profile_entries_company_profile_idx");
        if (seqNodes.length > 0 || !usedIdx) {
          failures.push(`${label} (${mode}): seqNodes=${JSON.stringify(seqNodes)} usedIdx=${usedIdx}`);
        }
      }
    }
    return failures;
  }

  it("uses tool_profile_entries_company_profile_idx without Seq Scan across warm-turn prepare, connector revisions, cache batch reads, and profile readers", async () => {
    const allFailures: string[] = [];

    const warmCaptured = await captureClientQueries(db, () =>
      readWarmTurnPrepareRevisionFingerprintDetailed(db, {
        companyId,
        agentId,
        issueId,
      }),
    );
    expect(warmCaptured.result.ok).toBe(true);
    allFailures.push(...await checkZeroToolProfileEntriesSeqScan("warmTurnPrepareFingerprint", warmCaptured.queries));

    const slackCaptured = await captureClientQueries(db, () =>
      slackAuthorizationRevision(db, companyId, slackEndpointId, connectionId, agentId, "user-1"),
    );
    expect(slackCaptured.result).toMatch(/^[0-9a-f]{64}$/);
    allFailures.push(...await checkZeroToolProfileEntriesSeqScan("slackAuthorizationRevision", slackCaptured.queries));

    const teamsCaptured = await captureClientQueries(db, () =>
      microsoftTeamsAuthorizationRevision(db, companyId, teamsEndpointId, connectionId, agentId, "user-1"),
    );
    expect(teamsCaptured.result).toMatch(/^[0-9a-f]{64}$/);
    allFailures.push(...await checkZeroToolProfileEntriesSeqScan("microsoftTeamsAuthorizationRevision", teamsCaptured.queries));

    invalidateToolAccessReadCache(db, "tool_profile_entries");
    const cacheCaptured = await captureClientQueries(db, () =>
      readCachedToolProfileEntriesByProfileIds(db, companyId, managedProfileIds),
    );
    expect(cacheCaptured.result).toHaveLength(managedProfileIds.length);
    allFailures.push(...await checkZeroToolProfileEntriesSeqScan("readCachedToolProfileEntriesByProfileIds", cacheCaptured.queries));

    const svc = toolAccessService(db);
    const listCaptured = await captureClientQueries(db, () => svc.listProfiles(companyId));
    expect(listCaptured.result).toHaveLength(managedProfileIds.length);
    allFailures.push(...await checkZeroToolProfileEntriesSeqScan("toolAccessService.listProfiles", listCaptured.queries));

    const readConnProfiles = createConnectionProfileConfigurationReader(db);
    const connCaptured = await captureClientQueries(db, () =>
      readConnProfiles(companyId, connectionId, async (rows) => rows),
    );
    expect(connCaptured.result).toHaveLength(2);
    allFailures.push(...await checkZeroToolProfileEntriesSeqScan("connectionProfileConfigurationReader", connCaptured.queries));

    expect(allFailures).toEqual([]);
  });
});
