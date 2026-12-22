import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentConfigRevisions,
  agents,
  chatEndpoints,
  companySecrets,
  companySkills,
  connectionGrantDelegations,
  connectionGrants,
  projectAccessMembers,
  projects,
  toolApplications,
  toolCatalogEntries,
  toolConnectionInstalls,
  toolConnections,
  toolMcpGateways,
  toolMcpSkills,
  toolPolicies,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import {
  WarmTurnPrepareCache,
  diffFingerprints,
  readWarmTurnPrepareRevisionFingerprintDetailed,
} from "../services/heartbeat/warm-turn-prepare-cache.js";
import { getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";
import { createWarmTurnPrepareTestHarness } from "./helpers/warm-turn-prepare-cache-fixture.js";

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedSupport.supported ? describe : describe.skip;

describeEmbedded("WarmTurnPrepareCache watermark fast-path and query plan", () => {
  let harness: Awaited<ReturnType<typeof createWarmTurnPrepareTestHarness>>;

  beforeAll(async () => {
    harness = await createWarmTurnPrepareTestHarness("warm-turn-prepare-cache-perf-");
  }, 90_000);

  afterAll(async () => {
    await harness?.cleanup();
  });

  it("validates warm hits in 1 zero-TOAST query without jsonb_array_elements or repeated tool_profile_bindings scans", async () => {
    const f = await harness.seedFixture();
    const { db } = harness;

    const appRows = await db.insert(toolApplications).values(
      Array.from({ length: 20 }, (_, i) => ({
        companyId: f.companyId,
        name: `App ${i}`,
        type: "mcp_http" as const,
      })),
    ).returning();

    const largeInstructions = { text: "Standing guidance ".repeat(200) };
    const largeConfig = {
      url: "https://mcp.example.com/v1",
      headers: { "x-a": "1", "x-b": "2" },
      metadata: { notes: "x".repeat(2000) },
    };

    const connRows = await db.insert(toolConnections).values(
      Array.from({ length: 60 }, (_, i) => ({
        companyId: f.companyId,
        applicationId: appRows[i % appRows.length]!.id,
        name: `Conn ${i}`,
        uid: `conn-${i}-${randomUUID().slice(0, 8)}`,
        transport: "mcp_remote" as const,
        status: "active" as const,
        healthStatus: "healthy" as const,
        enabled: true,
        agentInstructions: largeInstructions as never,
        config: largeConfig as never,
      })),
    ).returning();

    const catalogRows = await db.insert(toolCatalogEntries).values(
      Array.from({ length: 1200 }, (_, i) => ({
        companyId: f.companyId,
        applicationId: appRows[i % appRows.length]!.id,
        connectionId: connRows[i % connRows.length]!.id,
        name: `tool_${i}`,
        toolName: `tool_${i}`,
        title: `Tool ${i}`,
        description: "Tool description ".repeat(20),
        versionHash: `vh-${i}`,
        status: "active" as const,
      })),
    ).returning();

    const otherAgents = await db.insert(agents).values(
      Array.from({ length: 10 }, (_, i) => ({
        companyId: f.companyId,
        name: `Other Bot ${i}`,
        adapterType: "paperclip_runner" as const,
        status: "idle" as const,
        adapterConfig: { provider: "codex" },
        runtimeConfig: {},
      })),
    ).returning();

    const channelConnRows = await db.insert(toolConnections).values(
      Array.from({ length: 40 }, (_, i) => ({
        companyId: f.companyId,
        applicationId: appRows[i % appRows.length]!.id,
        name: `Channel Conn ${i}`,
        uid: `ch-conn-${i}-${randomUUID().slice(0, 8)}`,
        connectionPurpose: "channel" as const,
        transport: "chat_sdk" as const,
        status: "active" as const,
        healthStatus: "healthy" as const,
        enabled: true,
        config: { provider: "discord", idx: i },
        transportConfig: { provider: "discord", idx: i },
      })),
    ).returning();

    await db.insert(chatEndpoints).values(
      channelConnRows.map((c, i) => ({
        companyId: f.companyId,
        connectionId: c.id,
        provider: "discord" as const,
        publicId: `ep-${i}-${randomUUID().slice(0, 8)}`,
        status: "active" as const,
        assignedAgentId: otherAgents[i % otherAgents.length]!.id,
      })),
    );

    await db.insert(toolConnectionInstalls).values(
      connRows.slice(0, 50).map((c, i) => ({
        companyId: f.companyId,
        connectionId: c.id,
        targetType: "agent" as const,
        targetId: otherAgents[i % otherAgents.length]!.id,
      })),
    );

    const profileRows = await db.insert(toolProfiles).values(
      Array.from({ length: 80 }, (_, i) => ({
        companyId: f.companyId,
        name: `Profile ${i}`,
        profileKey: i < 40 ? `app:conn-${i}` : `custom-${i}`,
        status: "active" as const,
        metadata: i < 40 ? { source: "connection_intent", idx: i } : { idx: i },
      })),
    ).returning();

    await db.insert(toolProfileBindings).values(
      Array.from({ length: 120 }, (_, i) => ({
        companyId: f.companyId,
        profileId: profileRows[i % profileRows.length]!.id,
        targetType: (i % 3 === 0 ? "company" : "agent") as "company" | "agent",
        targetId: i % 3 === 0 ? f.companyId : (i % 6 === 1 ? f.agentId : randomUUID()),
      })),
    );

    await db.insert(toolProfileEntries).values(
      Array.from({ length: 1500 }, (_, i) => ({
        companyId: f.companyId,
        profileId: profileRows[i % profileRows.length]!.id,
        selectorType: (i % 2 === 0 ? "connection" : "catalog_entry") as "connection" | "catalog_entry",
        applicationId: i % 2 === 0 ? appRows[i % appRows.length]!.id : null,
        connectionId: i % 2 === 0 ? connRows[i % connRows.length]!.id : null,
        catalogEntryId: i % 2 === 1 ? catalogRows[i % catalogRows.length]!.id : null,
        effect: "include" as const,
      })),
    );

    const grantRows = await db.insert(connectionGrants).values(
      Array.from({ length: 120 }, (_, i) => ({
        companyId: f.companyId,
        connectionId: connRows[i % connRows.length]!.id,
        kind: (i < connRows.length ? "organization" : "agent") as "organization" | "agent",
        subjectAgentId: i < connRows.length ? null : f.agentId,
        status: "active" as const,
        providerTenant: {
          oauth: {
            strategy: "oauth2",
            scopes: ["read", "write", "admin", "repo", "channels:read", "chat:write"],
            requestedScopes: ["chat:write", "read", "write", "admin"],
            scopeSource: "provider",
            accessTokenExpiresAt: "2026-12-16T12:00:00Z",
            refreshedAt: "2026-12-16T11:00:00Z",
          },
          github: {
            userId: String(1000 + i),
            login: `bot-${i}`,
            installationCount: 1,
            repositoryCount: 5,
            repositorySelection: "all",
            installationIds: ["1"],
            installationOwnerLogins: [`bot-${i}`],
            accessRevision: `rev-${i}`,
            lastAccessRefreshAt: "2026-12-16T11:00:00Z",
          },
        } as never,
      })),
    ).returning();

    await db.insert(connectionGrantDelegations).values(
      grantRows.slice(0, 20).map((g) => ({
        companyId: f.companyId,
        grantId: g.id,
        agentId: f.agentId,
        createdByUserId: f.userId,
      })),
    );

    await db.insert(companySecrets).values(
      Array.from({ length: 150 }, (_, i) => ({
        companyId: f.companyId,
        name: `SECRET_${i}`,
        key: `secret_${i}`,
        provider: "local_encrypted" as const,
        status: "active" as const,
      })),
    );

    await db.insert(companySkills).values(
      Array.from({ length: 100 }, (_, i) => ({
        companyId: f.companyId,
        key: `skill-${i}`,
        slug: `skill-${i}`,
        name: `Skill ${i}`,
        markdown: "# Skill\n".repeat(50),
      })),
    );

    await db.insert(toolMcpSkills).values(
      Array.from({ length: 80 }, (_, i) => ({
        companyId: f.companyId,
        applicationId: appRows[i % appRows.length]!.id,
        connectionId: connRows[i % connRows.length]!.id,
        skillUri: `mcp://skill-${i}`,
        key: `mcp-skill-${i}`,
        slug: `mcp-skill-${i}`,
        name: `MCP Skill ${i}`,
        markdown: "# MCP Skill\n".repeat(20),
        frontmatter: {},
        contentHash: `ch-${i}`,
        status: "active" as const,
      })),
    );

    await db.insert(agentConfigRevisions).values(
      Array.from({ length: 100 }, (_, i) => ({
        companyId: f.companyId,
        agentId: f.agentId,
        source: "patch",
        beforeConfig: { i },
        afterConfig: { i: i + 1 },
        changedKeys: ["i"],
      })),
    );

    const projectRows = await db.insert(projects).values(
      Array.from({ length: 40 }, (_, i) => ({
        companyId: f.companyId,
        name: `Project ${i}`,
        status: "in_progress" as const,
      })),
    ).returning();

    await db.insert(projectAccessMembers).values(
      projectRows.map((p) => ({
        companyId: f.companyId,
        projectId: p.id,
        subjectType: "agent" as const,
        subjectId: f.agentId,
      })),
    );

    const nativeProfileRows = await db.insert(toolProfiles).values(
      Array.from({ length: 200 }, (_, i) => ({
        companyId: f.companyId,
        name: `Native Snapshot ${i}`,
        profileKey: `native:${f.agentId}:digest-${i}`,
        metadata: { source: "paperclip_runner", snapshotIndex: i },
        status: "active" as const,
      })),
    ).returning();

    const nativeGatewayRows = await db.insert(toolMcpGateways).values(
      nativeProfileRows.map((profile, i) => ({
        companyId: f.companyId,
        name: `Native Gateway ${i}`,
        slug: `native-gw-${i}-${randomUUID().slice(0, 6)}`,
        profileId: profile.id,
        agentId: i % 2 === 0 ? f.agentId : otherAgents[i % otherAgents.length]!.id,
        status: "active" as const,
      })),
    ).returning();

    await db.insert(toolProfileBindings).values(
      nativeGatewayRows.map((gw, i) => ({
        companyId: f.companyId,
        profileId: nativeProfileRows[i]!.id,
        targetType: "gateway" as const,
        targetId: gw.id,
      })),
    );

    await db.insert(toolPolicies).values(
      Array.from({ length: 100 }, (_, i) => ({
        companyId: f.companyId,
        name: `perf-trust-policy-${i}-${randomUUID().slice(0, 6)}`,
        policyType: "trust_rule" as const,
        priority: i,
        enabled: true,
        selectors: { connectionId: connRows[i % connRows.length]!.id },
        config: {
          trustRule: {
            action: "allow",
            hitCount: i + 1,
            lastHitAt: "2026-12-19T12:00:00Z",
          },
        },
      })),
    );

    await db.execute(sql`ANALYZE`);

    const cold = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
    });
    expect(cold.ok).toBe(true);
    if (!cold.ok) throw new Error("cold fingerprint failed");

    let capturedWarmQuery: unknown = null;
    let warmQueryCount = 0;
    const origExecute = db.execute.bind(db);
    (db as unknown as { execute: (q: unknown) => Promise<unknown> }).execute = async (q: unknown) => {
      warmQueryCount += 1;
      capturedWarmQuery = q;
      return origExecute(q as never);
    };
    const warmStart = performance.now();
    const warm = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
      prior: { fingerprint: cold.fingerprint, watermarks: cold.watermarks },
    });
    const warmMs = performance.now() - warmStart;
    (db as unknown as { execute: typeof origExecute }).execute = origExecute;

    expect(warm.ok).toBe(true);
    if (!warm.ok) throw new Error("warm fingerprint failed");
    expect(warm.fingerprint).toEqual(cold.fingerprint);
    expect(warmQueryCount).toBe(1);
    expect(capturedWarmQuery).toBeTruthy();

    const explainRows = await db.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${capturedWarmQuery as never}`);
    const firstExplainRow = (Array.isArray(explainRows) ? explainRows : (explainRows as { rows?: Array<Record<string, unknown>> }).rows ?? [])[0];
    const rawPlan = firstExplainRow ? Object.values(firstExplainRow)[0] : null;
    type ExplainPlanNode = {
      "Node Type"?: string;
      "Relation Name"?: string;
      "Subplan Name"?: string;
      "Function Name"?: string;
      "Actual Loops"?: number;
      "Total Cost"?: number;
      Plans?: ExplainPlanNode[];
    };
    const parsedPlan = (typeof rawPlan === "string" ? JSON.parse(rawPlan) : rawPlan) as Array<{
      Plan?: ExplainPlanNode;
      "Planning Time"?: number;
      "Execution Time"?: number;
    }>;
    const collectPlanNodes = (root: ExplainPlanNode): ExplainPlanNode[] => {
      const nodes: ExplainPlanNode[] = [];
      const stack: ExplainPlanNode[] = [root];
      while (stack.length > 0) {
        const current = stack.pop()!;
        nodes.push(current);
        if (Array.isArray(current.Plans)) {
          for (const child of current.Plans) {
            stack.push(child);
          }
        }
      }
      return nodes;
    };
    const rootEntry = parsedPlan?.[0];
    expect(rootEntry?.Plan).toBeDefined();
    const allNodes = collectPlanNodes(rootEntry!.Plan!);
    const jsonbNodes = allNodes.filter((node) => node["Function Name"] === "jsonb_array_elements");
    expect(jsonbNodes.length).toBeGreaterThan(0);
    expect(jsonbNodes.length).toBeLessThanOrEqual(12);
    for (const node of jsonbNodes) {
      expect(node["Actual Loops"] ?? 0).toBe(0);
    }
    const profileBindingScans = allNodes.filter((node) => node["Relation Name"] === "tool_profile_bindings");
    expect(profileBindingScans.length).toBe(1);
    const profileEntryScans = allNodes.filter((node) => node["Relation Name"] === "tool_profile_entries");
    expect(profileEntryScans.length).toBe(1);
    const chatEndpointScans = allNodes.filter((node) => node["Relation Name"] === "chat_endpoints");
    expect(chatEndpointScans.length).toBe(1);
    const installScans = allNodes.filter((node) => node["Relation Name"] === "tool_connection_installs");
    expect(installScans.length).toBe(1);
    const executedPolicyScans = allNodes.filter((node) => node["Relation Name"] === "tool_policies" && (node["Actual Loops"] ?? 0) > 0);
    expect(executedPolicyScans.length).toBe(1);
    const executedConnectionScans = allNodes.filter((node) => node["Relation Name"] === "tool_connections" && (node["Actual Loops"] ?? 0) > 0);
    expect(executedConnectionScans.length).toBe(1);
    const wmRoot = allNodes.find((node) => node["Subplan Name"] === "CTE relevant_tool_connections");
    expect(wmRoot).toBeDefined();
    const wmNodes = collectPlanNodes(wmRoot!);
    expect(wmNodes.length).toBeGreaterThan(1);
    expect(wmNodes.some((node) => node["Node Type"] === "Nested Loop")).toBe(false);
    expect(wmRoot!["Total Cost"] ?? Number.POSITIVE_INFINITY).toBeLessThan(200);
    console.log(
      `[warm-cache-validate-bench] warmWallMs=${warmMs.toFixed(2)} planningMs=${rootEntry?.["Planning Time"] ?? -1} executionMs=${rootEntry?.["Execution Time"] ?? -1} wmCost=${wmRoot?.["Total Cost"] ?? -1} jsonbNodes=${jsonbNodes.length}`,
    );
  }, 60_000);

  it("detects raw updates without updated_at changes via xmin/ctid watermarks and self-heals watermarks after harmless OAuth refresh", async () => {
    const f = await harness.seedFixture();
    const { db } = harness;

    const [app] = await db.insert(toolApplications).values({
      companyId: f.companyId,
      name: "Watermark App",
      type: "mcp_http",
    }).returning();
    const [conn] = await db.insert(toolConnections).values({
      companyId: f.companyId,
      applicationId: app!.id,
      name: "Watermark Conn",
      uid: `wm-conn-${randomUUID().slice(0, 8)}`,
      transport: "mcp_remote",
      status: "active",
      healthStatus: "healthy",
      enabled: true,
    }).returning();
    const [grant] = await db.insert(connectionGrants).values({
      companyId: f.companyId,
      connectionId: conn!.id,
      kind: "organization",
      status: "active",
      providerTenant: {
        oauth: {
          strategy: "oauth2",
          scopes: ["read"],
          scopeSource: "provider",
          accessTokenExpiresAt: "2026-12-16T12:00:00Z",
          refreshedAt: "2026-12-16T11:00:00Z",
        },
      } as never,
    }).returning();
    const [secret] = await db.insert(companySecrets).values({
      companyId: f.companyId,
      name: "WM_SECRET",
      key: "wm_secret",
      provider: "local_encrypted",
      status: "active",
    }).returning();

    const cache = new WarmTurnPrepareCache();
    const turn1 = await harness.runPrepare(f, cache);
    expect(turn1.prepared.prepared).toBe(true);
    expect(cache.size).toBe(1);

    await db.update(connectionGrants)
      .set({
        providerTenant: {
          oauth: {
            strategy: "oauth2",
            scopes: ["read"],
            scopeSource: "provider",
            accessTokenExpiresAt: "2026-12-16T13:00:00Z",
            refreshedAt: "2026-12-16T12:00:00Z",
          },
        } as never,
      })
      .where(eq(connectionGrants.id, grant!.id));

    const executedQueries: unknown[] = [];
    const origExecute = db.execute.bind(db);
    (db as unknown as { execute: (q: unknown) => Promise<unknown> }).execute = async (q: unknown) => {
      executedQueries.push(q);
      return origExecute(q as never);
    };
    const turn2 = await harness.runPrepare(f, cache);
    const turn2Count = executedQueries.length;
    const turn2ValidationQuery = executedQueries[0];
    executedQueries.length = 0;
    const turn3 = await harness.runPrepare(f, cache);
    const turn3Count = executedQueries.length;
    const turn3ValidationQuery = executedQueries[0];
    (db as unknown as { execute: typeof origExecute }).execute = origExecute;

    expect(turn2.prepared.prepared).toBe(true);
    expect(turn3.prepared.prepared).toBe(true);
    expect(turn2Count).toBe(turn3Count);
    expect(turn2ValidationQuery).toBeTruthy();
    expect(turn3ValidationQuery).toBeTruthy();

    const turn3Explain = await db.execute(sql`EXPLAIN (ANALYZE, FORMAT TEXT) ${turn3ValidationQuery as never}`);
    const turn3PlanLines = (Array.isArray(turn3Explain) ? turn3Explain : (turn3Explain as { rows?: Array<Record<string, string>> }).rows ?? [])
      .map((row) => Object.values(row)[0])
      .filter((line): line is string => typeof line === "string");
    const turn3JsonbLines = turn3PlanLines.filter((line) => line.includes("jsonb_array_elements"));
    for (const line of turn3JsonbLines) {
      expect(line).toContain("(never executed)");
    }

    const base = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
    });
    expect(base.ok).toBe(true);
    if (!base.ok) throw new Error("base read failed");

    await db.execute(sql`UPDATE tool_connections SET health_status = 'error' WHERE id = ${conn!.id}::uuid`);
    const afterConn = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
      prior: { fingerprint: base.fingerprint, watermarks: base.watermarks },
    });
    expect(afterConn.ok).toBe(true);
    if (!afterConn.ok) throw new Error("afterConn read failed");
    expect(diffFingerprints(base.fingerprint, afterConn.fingerprint)).toEqual(["toolConnectionsRev"]);

    await db.execute(sql`UPDATE connection_grants SET status = 'revoked' WHERE id = ${grant!.id}::uuid`);
    const afterGrant = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
      prior: { fingerprint: afterConn.fingerprint, watermarks: afterConn.watermarks },
    });
    expect(afterGrant.ok).toBe(true);
    if (!afterGrant.ok) throw new Error("afterGrant read failed");
    expect(diffFingerprints(afterConn.fingerprint, afterGrant.fingerprint)).toEqual(["connectionGrantsRev"]);

    await db.execute(sql`UPDATE company_secrets SET status = 'revoked' WHERE id = ${secret!.id}::uuid`);
    const afterSecret = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
      prior: { fingerprint: afterGrant.fingerprint, watermarks: afterGrant.watermarks },
    });
    expect(afterSecret.ok).toBe(true);
    if (!afterSecret.ok) throw new Error("afterSecret read failed");
    expect(diffFingerprints(afterGrant.fingerprint, afterSecret.fingerprint)).toEqual(["secretsRev"]);
  }, 60_000);
});
