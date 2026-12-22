import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  companyMemberships,
  connectionGrantDelegations,
  connectionGrantMembers,
  connectionGrants,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
  toolConnectionInstalls,
  toolConnections,
  toolPolicies,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { createToolAccessDecisionCache, toolAccessPolicyService } from "../services/tool-access-policy.js";
import { runAppCatalog } from "../services/native-runtime/run-app-catalog.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries } from "./helpers/query-plan.js";
import { createListingFixture, recordingDb } from "./helpers/tool-gateway-listing-fixture.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("runAppCatalog direct-tool batching and query budget", () => {
  let db!: ReturnType<typeof createDb>;
  let database!: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-run-app-catalog-perf-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  it("resolves 120 direct tool candidates in a single resolveRunTools pass with 1 audit write and enforces batch/mode/install boundaries", async () => {
    const f = await createListingFixture(db, 120);
    const companyId = f.company.id;
    const agentId = f.agent.id;
    const connectionId = f.connection.id;
    const binding = { companyId, agentId, runId: f.run.id, issueId: f.issue.id };

    await db.insert(toolConnectionInstalls).values({
      companyId,
      connectionId,
      targetType: "agent",
      targetId: agentId,
    });
    await db.insert(connectionGrants).values({
      companyId,
      connectionId,
      kind: "organization",
      isDefault: true,
    });
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.companyId, companyId));
    await db.delete(toolPolicies).where(eq(toolPolicies.companyId, companyId));

    const gateway = createToolGatewayService(db);
    const createAndResolveSpy = vi.spyOn(gateway, "createSessionAndResolveRunTools");
    const resolveSpy = vi.spyOn(gateway, "resolveRunTools");
    const catalog = runAppCatalog(db, gateway, binding);

    const { result, queries } = await captureClientQueries(db, () =>
      catalog.select(
        {
          toolCatalog: {
            maxOperations: 200,
            maxBytes: 512 * 1024,
          },
        },
        [],
      ),
    );

    expect(result.definitions.length).toBeGreaterThan(80);
    expect(createAndResolveSpy).toHaveBeenCalledTimes(1);
    expect(createAndResolveSpy.mock.calls[0]![0].catalogEntryIds).toHaveLength(120);
    expect(resolveSpy).toHaveBeenCalledTimes(0);

    const sessionReads = queries.filter((q) =>
      q.query.includes('from "tool_gateway_sessions"'),
    );
    const runReads = queries.filter((q) =>
      q.query.includes('from "heartbeat_runs"'),
    );
    const auditInserts = queries.filter((q) =>
      q.query.includes('insert into "tool_access_audit_events"'),
    );
    expect(sessionReads).toHaveLength(0);
    expect(runReads.length).toBeLessThanOrEqual(2);
    expect(auditInserts).toHaveLength(2);

    const auth = await catalog.authenticate();
    const resolvedAll = await gateway.resolveRunTools({
      ...auth,
      catalogEntryIds: f.entries.map((entry) => entry.id),
    });
    expect(resolvedAll).toHaveLength(120);

    const oversized = Array.from({ length: 257 }, () => randomUUID());
    await expect(
      gateway.resolveRunTools({ ...auth, catalogEntryIds: oversized }),
    ).rejects.toThrow("Invalid tool candidate batch");

    await db.update(issues).set({ workMode: "planning" }).where(eq(issues.id, binding.issueId));
    const planningCatalog = runAppCatalog(db, gateway, binding);
    const planningResult = await planningCatalog.select(
      {
        toolCatalog: {
          maxOperations: 200,
          maxBytes: 512 * 1024,
        },
      },
      [],
    );
    const expectedReadOnlyCount = f.entries.filter((entry) => entry.riskLevel === "read").length;
    expect(expectedReadOnlyCount).toBeGreaterThan(0);
    expect(expectedReadOnlyCount).toBeLessThan(120);
    expect(planningResult.definitions).toHaveLength(expectedReadOnlyCount);

    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, connectionId));
    const uninstalledCatalog = runAppCatalog(db, gateway, binding);
    const uninstalledResult = await uninstalledCatalog.select(
      {
        toolCatalog: {
          maxOperations: 200,
          maxBytes: 512 * 1024,
        },
      },
      [],
    );
    expect(uninstalledResult.definitions).toHaveLength(0);

    catalog.close();
    planningCatalog.close();
    uninstalledCatalog.close();
  });

  it("profiles 20 connections x 120 tools x 50 policies without N+1 queries", async () => {
    const f = await createListingFixture(db, 120, { connectionCount: 20 });
    const companyId = f.company.id;
    const agentId = f.agent.id;
    const userId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "member",
    });
    await db.update(heartbeatRuns).set({ responsibleUserId: userId }).where(eq(heartbeatRuns.id, f.run.id));
    const allConnections = await db
      .select()
      .from(toolConnections)
      .where(eq(toolConnections.companyId, companyId));
    expect(allConnections).toHaveLength(20);

    for (let idx = 0; idx < allConnections.length; idx += 1) {
      if (idx % 2 === 1) {
        await db
          .update(toolConnections)
          .set({ credentialPolicy: "per_user" })
          .where(eq(toolConnections.id, allConnections[idx]!.id));
      }
    }

    await db.insert(toolConnectionInstalls).values(
      allConnections.map((conn) => ({
        companyId,
        connectionId: conn.id,
        targetType: "agent" as const,
        targetId: agentId,
      })),
    );
    await db.insert(connectionGrants).values(
      allConnections.map((conn, idx) => ({
        companyId,
        connectionId: conn.id,
        kind: idx % 2 === 0 ? ("organization" as const) : ("user" as const),
        subjectUserId: idx % 2 === 0 ? null : userId,
        isDefault: idx % 2 === 0,
        status: "active" as const,
      })),
    );
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.companyId, companyId));
    const additiveProfiles = await db
      .insert(toolProfiles)
      .values(
        allConnections.map((conn) => ({
          companyId,
          profileKey: `app:${conn.id}`,
          name: `App ${conn.id}`,
          defaultAction: "deny" as const,
          status: "active" as const,
          metadata: { source: "app_gallery_finish", connectionId: conn.id },
        })),
      )
      .returning();
    await db.insert(toolProfileBindings).values(
      additiveProfiles.map((profile) => ({
        companyId,
        profileId: profile.id,
        targetType: "agent" as const,
        targetId: agentId,
      })),
    );
    await db.insert(toolProfileEntries).values(
      additiveProfiles.map((profile, idx) => ({
        companyId,
        profileId: profile.id,
        selectorType: "connection" as const,
        connectionId: allConnections[idx]!.id,
        effect: "include" as const,
      })),
    );
    await db.delete(toolPolicies).where(eq(toolPolicies.companyId, companyId));
    await db.insert(toolPolicies).values(
      Array.from({ length: 50 }, (_, idx) => ({
        companyId,
        name: `Policy ${idx}`,
        policyType: "allow" as const,
        priority: 100 + idx,
        enabled: true,
        selectors: { connectionId: allConnections[idx % allConnections.length]!.id },
      })),
    );

    const recorded = recordingDb(db);
    const gateway = createToolGatewayService(recorded.db);
    const binding = { companyId, agentId, runId: f.run.id, issueId: f.issue.id };
    const catalog = runAppCatalog(recorded.db, gateway, binding);

    const { result, queries } = await captureClientQueries(db, () =>
      catalog.select(
        {
          toolCatalog: {
            maxOperations: 200,
            maxBytes: 512 * 1024,
          },
        },
        [],
      ),
    );

    expect(result.definitions).toHaveLength(120);
    expect(queries.length).toBeLessThanOrEqual(32);

    const connectionGrantReads = queries.filter((q) =>
      q.query.includes('from "connection_grants"'),
    );
    const grantMemberReads = queries.filter((q) =>
      q.query.includes('from "connection_grant_members"'),
    );
    const membershipReads = queries.filter((q) =>
      q.query.includes('from "company_memberships"'),
    );
    const runGrantReads = queries.filter((q) =>
      q.query.includes('select "responsible_user_id", "invocation_source" from "heartbeat_runs"'),
    );
    const splitPartQueries = queries.filter((q) =>
      q.query.includes('from "tool_catalog_entries"') && q.query.includes("split_part("),
    );
    const profileEntryReads = queries.filter((q) =>
      q.query.includes('from "tool_profile_entries"'),
    );
    const separateToolProfileReads = queries.filter(
      (q) =>
        q.query.includes('from "tool_profiles"') &&
        q.query.includes('"tool_profiles"."id" in') &&
        !q.query.includes('"tool_profile_bindings"'),
    );
    const joinedProfileBindingReads = queries.filter(
      (q) =>
        q.query.includes('from "tool_profile_bindings"') &&
        q.query.includes('inner join "tool_profiles"'),
    );
    const enabledPolicyReads = queries.filter((q) =>
      q.query.includes('from "tool_policies"'),
    );
    const fullCatalogDecisionReads = queries.filter(
      (q) =>
        q.query.includes('from "tool_catalog_entries"') &&
        q.query.includes('"risk_level"') &&
        !q.query.includes('"input_schema"'),
    );
    expect(connectionGrantReads).toHaveLength(1);
    expect(grantMemberReads).toHaveLength(1);
    expect(membershipReads).toHaveLength(1);
    expect(runGrantReads).toHaveLength(0);
    expect(splitPartQueries).toHaveLength(0);
    expect(profileEntryReads).toHaveLength(1);
    expect(separateToolProfileReads).toHaveLength(0);
    expect(joinedProfileBindingReads).toHaveLength(1);
    expect(enabledPolicyReads).toHaveLength(1);
    expect(fullCatalogDecisionReads).toHaveLength(0);

    await db.execute(sql`analyze tool_catalog_entries`);
    const catalogIndex = recorded.statements.findIndex(
      (stmt) =>
        stmt.includes('"input_schema"') &&
        stmt.includes('order by "tool_connections"."name", "tool_catalog_entries"."name"'),
    );
    expect(catalogIndex).toBeGreaterThanOrEqual(0);
    const catalogSql = recorded.statements[catalogIndex]!;
    const catalogParams = recorded.statementParams[catalogIndex]!;
    expect(catalogSql).toContain('"tool_catalog_entries"."connection_id" >=');
    expect(catalogSql).toContain('"tool_catalog_entries"."connection_id" <=');
    expect(catalogSql).not.toContain("split_part(");
    const explainRows = await db.$client.unsafe(
      `explain (analyze, format json) ${catalogSql}`,
      catalogParams as never[],
    );
    const planText = JSON.stringify(explainRows);
    expect(planText).toMatch(/Index Scan|Bitmap Index Scan/);
    expect(planText).toContain("connection_id >=");
    expect(planText).toContain("connection_id <=");

    const userGrants = await db
      .select()
      .from(connectionGrants)
      .where(eq(connectionGrants.companyId, companyId))
      .then((rows) => rows.filter((row) => row.kind === "user"));
    await db.insert(connectionGrantDelegations).values(
      userGrants.map((grant) => ({
        companyId,
        grantId: grant.id,
        agentId,
        createdByUserId: userId,
      })),
    );
    await db
      .update(heartbeatRuns)
      .set({ responsibleUserId: null, invocationSource: "automation" })
      .where(eq(heartbeatRuns.id, f.run.id));
    const delegatedCatalog = runAppCatalog(db, gateway, binding);
    const { result: delegatedResult, queries: delegatedQueries } = await captureClientQueries(db, () =>
      delegatedCatalog.select(
        {
          toolCatalog: {
            maxOperations: 200,
            maxBytes: 512 * 1024,
          },
        },
        [],
      ),
    );
    expect(delegatedResult.definitions).toHaveLength(120);
    const delegatedMembershipReads = delegatedQueries.filter((q) =>
      q.query.includes('from "company_memberships"'),
    );
    expect(delegatedMembershipReads).toHaveLength(1);
    delegatedCatalog.close();

    await db
      .update(heartbeatRuns)
      .set({ responsibleUserId: userId, invocationSource: "assignment" })
      .where(eq(heartbeatRuns.id, f.run.id));

    const restrictedOrgConn = allConnections[0]!;
    const [restrictedOrgGrant] = await db
      .select()
      .from(connectionGrants)
      .where(eq(connectionGrants.connectionId, restrictedOrgConn.id));
    await db.insert(connectionGrantMembers).values({
      companyId,
      grantId: restrictedOrgGrant!.id,
      subjectType: "user",
      subjectId: `other-user-${randomUUID()}`,
    });

    const reauthConn = allConnections[2]!;
    await db
      .update(connectionGrants)
      .set({ status: "needs_reauthorization" })
      .where(eq(connectionGrants.connectionId, reauthConn.id));

    const restrictedCatalog = runAppCatalog(db, gateway, binding);
    const restrictedResult = await restrictedCatalog.select(
      {
        toolCatalog: {
          maxOperations: 200,
          maxBytes: 512 * 1024,
        },
      },
      [],
    );
    expect(restrictedResult.definitions).toHaveLength(108);

    await db
      .update(companyMemberships)
      .set({ status: "suspended" })
      .where(eq(companyMemberships.principalId, userId));
    const inactiveMemberCatalog = runAppCatalog(db, gateway, binding);
    const inactiveMemberResult = await inactiveMemberCatalog.select(
      {
        toolCatalog: {
          maxOperations: 200,
          maxBytes: 512 * 1024,
        },
      },
      [],
    );
    expect(inactiveMemberResult.definitions).toHaveLength(0);

    catalog.close();
    restrictedCatalog.close();
    inactiveMemberCatalog.close();
  });

  it("fails closed in createSessionAndResolveRunTools and retires sessions if closed in flight", async () => {
    const f = await createListingFixture(db, 4);
    const binding = {
      companyId: f.company.id,
      agentId: f.agent.id,
      runId: f.run.id,
      issueId: f.issue.id,
    };
    await db.insert(toolConnectionInstalls).values({
      companyId: f.company.id,
      connectionId: f.connection.id,
      targetType: "agent",
      targetId: f.agent.id,
    });
    await db.insert(connectionGrants).values({
      companyId: f.company.id,
      connectionId: f.connection.id,
      kind: "organization",
      isDefault: true,
    });
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.companyId, f.company.id));
    await db.delete(toolPolicies).where(eq(toolPolicies.companyId, f.company.id));

    const gateway = createToolGatewayService(db);
    const oversized = Array.from({ length: 257 }, () => randomUUID());
    await expect(
      gateway.createSessionAndResolveRunTools({ ...binding, catalogEntryIds: oversized }),
    ).rejects.toThrow("Invalid tool candidate batch");

    const sessionsAfterOversized = await db.execute<{ count: string }>(sql`
      select count(*)::text as count from tool_gateway_sessions where run_id = ${f.run.id}
    `);
    expect(Number(sessionsAfterOversized[0]?.count ?? 0)).toBe(0);

    let releaseCombined!: () => void;
    let combinedStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCombined = resolve;
    });
    const started = new Promise<void>((resolve) => {
      combinedStarted = resolve;
    });
    const origCombined = gateway.createSessionAndResolveRunTools.bind(gateway);
    const revokeSpy = vi.spyOn(gateway, "revokeSession");
    vi.spyOn(gateway, "createSessionAndResolveRunTools").mockImplementationOnce(async (input) => {
      combinedStarted();
      const result = await origCombined(input);
      await gate;
      return result;
    });

    const catalog = runAppCatalog(db, gateway, binding);
    const selectPromise = catalog.select(
      { toolCatalog: { maxOperations: 50, maxBytes: 256 * 1024 } },
      [],
    );
    await started;
    catalog.close();
    releaseCombined();
    await expect(selectPromise).rejects.toThrow("run_tool_session_closed");
    await vi.waitFor(() => {
      expect(revokeSpy).toHaveBeenCalledTimes(1);
    });

    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.run.id));
    await expect(
      gateway.createSessionAndResolveRunTools({
        ...binding,
        catalogEntryIds: f.entries.map((entry) => entry.id),
      }),
    ).rejects.toThrow("Run is not active");

    await db
      .update(heartbeatRuns)
      .set({ status: "running", nativeIssueId: null, issueId: null, contextSnapshot: {} })
      .where(eq(heartbeatRuns.id, f.run.id));
    await expect(
      gateway.createSessionAndResolveRunTools({
        ...binding,
        catalogEntryIds: f.entries.map((entry) => entry.id),
      }),
    ).rejects.toThrow("Invalid tool session for this run");

    await db
      .update(heartbeatRuns)
      .set({ nativeIssueId: f.issue.id, issueId: f.issue.id, contextSnapshot: { issueId: f.issue.id } })
      .where(eq(heartbeatRuns.id, f.run.id));
    const origInsert = db.insert.bind(db);
    const insertSpy = vi.spyOn(db, "insert").mockImplementation(((table: unknown) => {
      if ((table as { [key: symbol]: unknown })?.toString?.() === undefined && table === (db as unknown)) {
        return origInsert(table as never);
      }
      const builder = origInsert(table as never);
      const origValues = builder.values.bind(builder);
      builder.values = ((vals: unknown) => {
        if (
          typeof vals === "object" &&
          vals !== null &&
          "action" in vals &&
          (vals as { action?: string }).action === "discovery"
        ) {
          throw new Error("simulated_discovery_audit_failure");
        }
        return origValues(vals as never);
      }) as typeof builder.values;
      return builder;
    }) as typeof db.insert);
    try {
      await expect(
        gateway.createSessionAndResolveRunTools({
          ...binding,
          catalogEntryIds: f.entries.map((entry) => entry.id),
        }),
      ).rejects.toThrow("simulated_discovery_audit_failure");
    } finally {
      insertSpy.mockRestore();
    }
    const activeSessionsAfterFailure = await db.execute<{ count: string }>(sql`
      select count(*)::text as count
      from tool_gateway_sessions
      where run_id = ${f.run.id} and revoked_at is null
    `);
    expect(Number(activeSessionsAfterFailure[0]?.count ?? 0)).toBe(0);
  });

  it("prewarms channelConnectionIds in prefetchEvaluationContext so prefetchForListing skips redundant connection and app queries", async () => {
    const f = await createListingFixture(db, 4);
    const policy = toolAccessPolicyService(db);
    const cache = createToolAccessDecisionCache();
    const connectionIds = [f.connection.id];
    const applicationIds = [f.application.id];

    await policy.prefetchEvaluationContext(
      {
        companyId: f.company.id,
        agentId: f.agent.id,
        projectId: null,
        routineId: null,
        issueId: f.issue.id,
        gatewayId: null,
        boundaryConnectionIds: connectionIds,
        channelConnectionIds: connectionIds,
      },
      cache,
    );

    const { queries } = await captureClientQueries(db, () =>
      policy.prefetchForListing(
        {
          companyId: f.company.id,
          actorType: "agent",
          agentId: f.agent.id,
          connectionIds,
          applicationIds,
        },
        cache,
      ),
    );

    expect(queries).toHaveLength(0);
  });
});
