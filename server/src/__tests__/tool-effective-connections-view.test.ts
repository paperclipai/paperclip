import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  agents,
  companies,
  createDb,
  toolApplications,
  toolCatalogEntries,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import { captureClientQueries } from "./helpers/query-plan.js";
import { toolAccessService } from "../services/tool-access.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("effective tool profile connections view", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("effective-connections-view-");
    db = createDb(database.connectionString, { maxConnections: 1 });
  });
  afterEach(async () => {
    await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
  });
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function fixture() {
    const [company] = await db.insert(companies).values({ name: "Assignments", issuePrefix: `CV${randomUUID().slice(0, 6)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Assigned agent" }).returning();
    const [application] = await db.insert(toolApplications).values({ companyId: company.id, name: "Fixture app", type: "mcp_http" }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: company.id,
      applicationId: application.id,
      name: "Fixture connection",
      uid: randomUUID(),
      transport: "mcp_remote",
      status: "active",
      enabled: true,
    }).returning();
    await db.insert(toolCatalogEntries).values([
      { name: "read_item", riskLevel: "read" as const },
      { name: "write_item", riskLevel: "write" as const },
      { name: "removed_item", riskLevel: "read" as const, status: "removed" as const },
    ].map((entry) => ({
      companyId: company.id,
      applicationId: application.id,
      connectionId: connection.id,
      ...entry,
      toolName: entry.name,
      versionHash: entry.name,
      firstSeenAt: new Date(Date.now() - 86_400_000),
    })));
    return { company, agent, application, connection };
  }

  it("view=connections matches full/summary allowedConnectionIds across tool-level include/exclude rules and skips catalog hydration", async () => {
    const f = await fixture();
    const [secondConnection] = await db.insert(toolConnections).values({
      companyId: f.company.id,
      applicationId: f.application.id,
      name: "Second Connection",
      uid: "second_connection",
      transport: "mcp_remote",
      status: "active",
      enabled: true,
    }).returning();
    const [excludedOnlyConnection] = await db.insert(toolConnections).values({
      companyId: f.company.id,
      applicationId: f.application.id,
      name: "Excluded Connection",
      uid: "excluded_connection",
      transport: "mcp_remote",
      status: "active",
      enabled: true,
    }).returning();
    const [secondTool, excludedTool] = await db.insert(toolCatalogEntries).values([
      {
        companyId: f.company.id,
        applicationId: f.application.id,
        connectionId: secondConnection.id,
        name: "second_read",
        toolName: "second_read",
        versionHash: "v_second",
        riskLevel: "read",
      },
      {
        companyId: f.company.id,
        applicationId: f.application.id,
        connectionId: excludedOnlyConnection.id,
        name: "blocked_tool",
        toolName: "blocked_tool",
        versionHash: "v_blocked",
        riskLevel: "write",
      },
    ]).returning();

    const [profile] = await db.insert(toolProfiles).values({
      companyId: f.company.id,
      profileKey: "connections-parity",
      name: "Connections Parity",
      defaultAction: "deny",
    }).returning();
    await db.insert(toolProfileBindings).values({
      companyId: f.company.id,
      profileId: profile.id,
      targetType: "agent",
      targetId: f.agent.id,
      priority: 1,
    });
    // Include f.connection (read + write), secondTool by catalog_entry, and excludedOnlyConnection by connection,
    // then exclude excludedTool by tool_name so excludedOnlyConnection has 0 allowed tools left.
    await db.insert(toolProfileEntries).values([
      {
        companyId: f.company.id,
        profileId: profile.id,
        selectorType: "connection",
        effect: "include",
        connectionId: f.connection.id,
      },
      {
        companyId: f.company.id,
        profileId: profile.id,
        selectorType: "catalog_entry",
        effect: "include",
        catalogEntryId: secondTool.id,
      },
      {
        companyId: f.company.id,
        profileId: profile.id,
        selectorType: "connection",
        effect: "include",
        connectionId: excludedOnlyConnection.id,
      },
      {
        companyId: f.company.id,
        profileId: profile.id,
        selectorType: "tool_name",
        effect: "exclude",
        toolName: excludedTool.toolName,
      },
    ]);

    const service = toolAccessService(db);
    const [full, summary] = await Promise.all([
      service.getEffectiveProfilesForAgent(f.company.id, f.agent.id),
      service.getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "summary" }),
    ]);
    const connectionsCapture = await captureClientQueries(db, () =>
      service.getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "connections" }),
    );

    const expectedConnectionIds = [
      ...new Set(full.allowedTools.map((tool) => tool.connectionId)),
    ].sort((a, b) => a.localeCompare(b));
    const summaryConnectionIds = [
      ...new Set(summary.allowedTools.map((tool) => tool.connectionId)),
    ].sort((a, b) => a.localeCompare(b));

    expect(expectedConnectionIds).toEqual(
      [f.connection.id, secondConnection.id].sort((a, b) => a.localeCompare(b)),
    );
    expect(connectionsCapture.result.allowedConnectionIds).toEqual(expectedConnectionIds);
    expect(connectionsCapture.result.allowedConnectionIds).toEqual(summaryConnectionIds);
    expect(connectionsCapture.result.allowedConnectionIds).not.toContain(excludedOnlyConnection.id);
    expect(connectionsCapture.result.profileIds).toEqual(full.profiles.map((p) => p.id));
    expect(connectionsCapture.result.installedConnections.map((connection) => ({
      id: connection.id,
      name: connection.name,
      status: connection.status,
      enabled: connection.enabled,
      agentInstructions: connection.agentInstructions,
      config: connection.config,
      transportConfig: connection.transportConfig,
      credentialSecretRefs: connection.credentialSecretRefs,
      lastError: connection.lastError,
      installs: connection.installs,
    }))).toEqual(
      full.installedConnections.map((connection) => ({
        id: connection.id,
        name: connection.name,
        status: connection.status,
        enabled: connection.enabled,
        agentInstructions: connection.agentInstructions,
        config: {},
        transportConfig: {},
        credentialSecretRefs: [],
        lastError: null,
        installs: undefined,
      })),
    );

    // Must read tool_catalog_entries only ONCE (lightweight match columns, no second hydration query)
    const catalogQueries = connectionsCapture.queries.filter((q) => q.query.includes('from "tool_catalog_entries"'));
    expect(catalogQueries).toHaveLength(1);
    expect(catalogQueries[0]!.query).not.toContain("input_schema");
    expect(catalogQueries[0]!.query).not.toContain("order by");
  });

  it("view=connections slims installedConnections at the SQL layer, strips secrets/transportConfig/installs, and preserves instruction config and retired Composio handling", async () => {
    const f = await fixture();
    const [honchoConnection] = await db.insert(toolConnections).values({
      companyId: f.company.id,
      applicationId: f.application.id,
      name: "Honcho Memory",
      uid: "honcho_memory",
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      agentInstructions: {
        enabled: true,
        text: "Use Honcho to recall user preferences.",
        template: { id: "honcho.usage", version: 1 },
      },
      config: {
        sourceTemplateKey: "honcho",
        connectionMethodKey: "mcp-api-key",
        methodConfig: {
          workspaceId: "ws-team",
          apiKey: "secret-api-key-must-never-appear",
          extraUnrelated: "x".repeat(4096),
        },
        unrelatedBlob: "y".repeat(4096),
      },
      transportConfig: {
        url: "https://mcp.honcho.dev",
        headers: { Authorization: "Bearer top-secret-header" },
      },
      credentialRefs: [{
        name: "HONCHO_API_KEY",
        secretId: randomUUID(),
        placement: "header",
        key: "Authorization",
      }],
      credentialSecretRefs: [{
        secretId: randomUUID(),
        configPath: "methodConfig.apiKey",
      }],
      healthMessage: "Verbose health payload ".repeat(50),
      lastError: "Sensitive stack trace ".repeat(50),
    }).returning();

    const [legacyTransportConnection] = await db.insert(toolConnections).values({
      companyId: f.company.id,
      applicationId: f.application.id,
      name: "Legacy Honcho",
      uid: "legacy_honcho",
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      agentInstructions: {
        enabled: true,
        text: "Legacy transport config instructions.",
      },
      config: {},
      transportConfig: {
        sourceTemplateKey: "honcho",
        connectionMethodKey: "mcp-api-key",
        methodConfig: {
          workspaceId: "ws-legacy",
          apiKey: "legacy-secret-must-not-leak",
        },
      },
    }).returning();

    const [retiredComposio] = await db.insert(toolConnections).values({
      companyId: f.company.id,
      applicationId: f.application.id,
      name: "Retired Composio",
      uid: "retired_composio",
      transport: "rest_api",
      status: "active",
      enabled: true,
      config: { sourceTemplateKey: "composio" },
    }).returning();

    await db.insert(toolConnectionInstalls).values([
      {
        companyId: f.company.id,
        connectionId: honchoConnection.id,
        targetType: "agent",
        targetId: f.agent.id,
      },
      {
        companyId: f.company.id,
        connectionId: legacyTransportConnection.id,
        targetType: "company",
        targetId: f.company.id,
      },
      {
        companyId: f.company.id,
        connectionId: retiredComposio.id,
        targetType: "agent",
        targetId: f.agent.id,
      },
    ]);

    const service = toolAccessService(db);
    const capture = await captureClientQueries(db, () =>
      service.getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "connections" }),
    );

    const rawJson = JSON.stringify(capture.result);
    expect(rawJson).not.toContain("secret-api-key-must-never-appear");
    expect(rawJson).not.toContain("legacy-secret-must-not-leak");
    expect(rawJson).not.toContain("top-secret-header");
    expect(rawJson).not.toContain("extraUnrelated");
    expect(rawJson).not.toContain("unrelatedBlob");
    expect(rawJson).not.toContain("credentialRefs");
    expect(rawJson).not.toContain("healthMessage");
    expect(rawJson).not.toContain("Sensitive stack trace");
    expect(rawJson).not.toContain("installs");

    const byId = new Map(capture.result.installedConnections.map((c) => [c.id, c]));
    expect(byId.get(honchoConnection.id)).toMatchObject({
      id: honchoConnection.id,
      name: "Honcho Memory",
      status: "active",
      enabled: true,
      agentInstructions: {
        enabled: true,
        text: "Use Honcho to recall user preferences.",
        template: { id: "honcho.usage", version: 1 },
      },
      config: {
        sourceTemplateKey: "honcho",
        connectionMethodKey: "mcp-api-key",
        methodConfig: {
          workspaceId: "ws-team",
        },
      },
      transportConfig: {},
      credentialSecretRefs: [],
      lastError: null,
    });
    expect(byId.get(honchoConnection.id)!.installs).toBeUndefined();
    expect(byId.get(legacyTransportConnection.id)).toMatchObject({
      id: legacyTransportConnection.id,
      name: "Legacy Honcho",
      status: "active",
      enabled: true,
      agentInstructions: {
        enabled: true,
        text: "Legacy transport config instructions.",
      },
      config: {
        sourceTemplateKey: "honcho",
        connectionMethodKey: "mcp-api-key",
        methodConfig: {
          workspaceId: "ws-legacy",
        },
      },
      transportConfig: {},
      credentialSecretRefs: [],
      lastError: null,
    });
    expect(byId.get(retiredComposio.id)).toMatchObject({
      id: retiredComposio.id,
      name: "Retired Composio",
      status: "active",
      enabled: false,
      healthStatus: "error",
      agentInstructions: null,
      config: {},
      transportConfig: {},
      credentialSecretRefs: [],
      lastError: null,
    });

    // Must use a single slim SQL query on tool_connections without hydrating credential/error columns
    // and gating methodConfig JSONB extraction on agent_instructions being present
    const connectionQueries = capture.queries.filter((q) => q.query.includes('from "tool_connections"'));
    expect(connectionQueries).toHaveLength(1);
    const connectionSql = connectionQueries[0]!.query.toLowerCase();
    expect(connectionSql).not.toContain("credential_secret_refs");
    expect(connectionSql).not.toContain("external_credential");
    expect(connectionSql).not.toContain("health_message");
    expect(connectionSql).not.toContain("last_error");
    expect(connectionSql).toContain('case when "agent_instructions" is not null then "config" -> \'methodconfig\' else null end');
    expect(connectionSql).toContain('case when "agent_instructions" is not null then "transport_config" -> \'methodconfig\' else null end');
  });

  it("view=connections preserves 100% allowedConnectionIds parity across allow-default, empty-catalog connections, catalog_entry-only profiles, and install boundaries while minimizing queries", async () => {
    const f = await fixture();
    const [connInstalled] = await db.insert(toolConnections).values({
      companyId: f.company.id,
      applicationId: f.application.id,
      name: "Installed Conn",
      uid: "installed_conn",
      transport: "mcp_remote",
      status: "active",
      enabled: true,
    }).returning();
    const [connZeroTools] = await db.insert(toolConnections).values({
      companyId: f.company.id,
      applicationId: f.application.id,
      name: "Zero Tools Conn",
      uid: "zero_tools_conn",
      transport: "mcp_remote",
      status: "active",
      enabled: true,
    }).returning();
    const [connRequiresInstallUninstalled] = await db.insert(toolConnections).values({
      companyId: f.company.id,
      applicationId: f.application.id,
      name: "Blocked Uninstalled Conn",
      uid: "blocked_uninstalled_conn",
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      config: { agentAccessConfigured: true },
    }).returning();
    const [installedTool] = await db.insert(toolCatalogEntries).values([
      {
        companyId: f.company.id,
        applicationId: f.application.id,
        connectionId: connInstalled.id,
        name: "installed_tool",
        toolName: "installed_tool",
        versionHash: "v_installed",
        riskLevel: "read",
      },
      {
        companyId: f.company.id,
        applicationId: f.application.id,
        connectionId: connRequiresInstallUninstalled.id,
        name: "blocked_uninstalled_tool",
        toolName: "blocked_uninstalled_tool",
        versionHash: "v_blocked_uninstalled",
        riskLevel: "read",
      },
    ]).returning();

    await db.insert(toolConnectionInstalls).values([
      {
        companyId: f.company.id,
        connectionId: connInstalled.id,
        targetType: "agent",
        targetId: f.agent.id,
      },
      {
        companyId: f.company.id,
        connectionId: connZeroTools.id,
        targetType: "agent",
        targetId: f.agent.id,
      },
    ]);

    // Case 1: defaultAction = "allow" with connection exclude on f.connection
    const [allowProfile] = await db.insert(toolProfiles).values({
      companyId: f.company.id,
      profileKey: "allow-default-parity",
      name: "Allow Default Parity",
      defaultAction: "allow",
    }).returning();
    await db.insert(toolProfileBindings).values({
      companyId: f.company.id,
      profileId: allowProfile.id,
      targetType: "agent",
      targetId: f.agent.id,
      priority: 1,
    });
    await db.insert(toolProfileEntries).values({
      companyId: f.company.id,
      profileId: allowProfile.id,
      selectorType: "connection",
      effect: "exclude",
      connectionId: f.connection.id,
    });

    const service = toolAccessService(db);
    const fullAllow = await service.getEffectiveProfilesForAgent(f.company.id, f.agent.id);
    const connAllowCapture = await captureClientQueries(db, () =>
      service.getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "connections" }),
    );
    const expectedAllowIds = [...new Set(fullAllow.allowedTools.map((t) => t.connectionId))].sort((a, b) => a.localeCompare(b));
    expect(expectedAllowIds).toEqual([connInstalled.id]);
    expect(connAllowCapture.result.allowedConnectionIds).toEqual(expectedAllowIds);
    expect(connAllowCapture.result.allowedConnectionIds).not.toContain(connZeroTools.id);
    expect(connAllowCapture.result.allowedConnectionIds).not.toContain(connRequiresInstallUninstalled.id);
    const allowCatalogQueries = connAllowCapture.queries.filter((q) => q.query.includes('from "tool_catalog_entries"'));
    expect(allowCatalogQueries).toHaveLength(1);
    expect(allowCatalogQueries[0]!.query.toLowerCase()).toContain("select distinct");

    // Case 2: defaultAction = "deny" with catalog_entry include ONLY (app-wizard case) on installed connection ->
    // must use SELECT DISTINCT and skip readConnectionAccessBoundaries completely!
    await db.delete(toolProfileEntries).where(eq(toolProfileEntries.profileId, allowProfile.id));
    await db.update(toolProfiles).set({ defaultAction: "deny" }).where(eq(toolProfiles.id, allowProfile.id));
    await db.insert(toolProfileEntries).values({
      companyId: f.company.id,
      profileId: allowProfile.id,
      selectorType: "catalog_entry",
      effect: "include",
      catalogEntryId: installedTool.id,
    });

    const fullWizard = await service.getEffectiveProfilesForAgent(f.company.id, f.agent.id);
    const connWizardCapture = await captureClientQueries(db, () =>
      service.getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "connections" }),
    );
    expect(connWizardCapture.result.allowedConnectionIds).toEqual(
      [...new Set(fullWizard.allowedTools.map((t) => t.connectionId))].sort((a, b) => a.localeCompare(b)),
    );
    expect(connWizardCapture.result.allowedConnectionIds).toEqual([connInstalled.id]);
    const wizardCatalogQueries = connWizardCapture.queries.filter((q) => q.query.includes('from "tool_catalog_entries"'));
    expect(wizardCatalogQueries).toHaveLength(1);
    expect(wizardCatalogQueries[0]!.query.toLowerCase()).toContain("select distinct");
    // All allowed connections are already installed -> zero boundary queries on tool_connection_installs!
    const wizardInstallQueries = connWizardCapture.queries.filter((q) => q.query.includes('from "tool_connection_installs"'));
    expect(wizardInstallQueries).toHaveLength(1); // Only the EXISTS inside the single slim tool_connections query

    // Case 3: defaultAction = "deny" with 0 entries -> 0 catalog queries!
    await db.delete(toolProfileEntries).where(eq(toolProfileEntries.profileId, allowProfile.id));
    const connEmptyCapture = await captureClientQueries(db, () =>
      service.getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "connections" }),
    );
    expect(connEmptyCapture.result.allowedConnectionIds).toEqual([]);
    expect(connEmptyCapture.queries.filter((q) => q.query.includes('from "tool_catalog_entries"'))).toHaveLength(0);

    // Case 4: defaultAction = "deny" with connection + application includes, application exclude, and a second
    // profile that includes what the first excludes (exercises the !hasPerToolRule default-deny distinct branch).
    const [secondApp] = await db.insert(toolApplications).values({
      companyId: f.company.id,
      name: "Second App",
      type: "mcp_http",
    }).returning();
    const [secondAppConn] = await db.insert(toolConnections).values({
      companyId: f.company.id,
      applicationId: secondApp.id,
      name: "Second App Conn",
      uid: "second_app_conn",
      transport: "mcp_remote",
      status: "active",
      enabled: true,
    }).returning();
    await db.insert(toolCatalogEntries).values({
      companyId: f.company.id,
      applicationId: secondApp.id,
      connectionId: secondAppConn.id,
      name: "second_app_read",
      toolName: "second_app_read",
      versionHash: "v_second_app",
      riskLevel: "read",
    });
    const [secondProfile] = await db.insert(toolProfiles).values({
      companyId: f.company.id,
      profileKey: "deny-mixed-override",
      name: "Deny Mixed Override",
      defaultAction: "deny",
    }).returning();
    await db.insert(toolProfileBindings).values({
      companyId: f.company.id,
      profileId: secondProfile.id,
      targetType: "agent",
      targetId: f.agent.id,
      priority: 2,
    });
    await db.insert(toolProfileEntries).values([
      {
        companyId: f.company.id,
        profileId: allowProfile.id,
        selectorType: "application",
        effect: "include",
        applicationId: secondApp.id,
      },
      {
        companyId: f.company.id,
        profileId: allowProfile.id,
        selectorType: "connection",
        effect: "include",
        connectionId: connInstalled.id,
      },
      {
        companyId: f.company.id,
        profileId: allowProfile.id,
        selectorType: "connection",
        effect: "exclude",
        connectionId: connInstalled.id,
      },
      {
        companyId: f.company.id,
        profileId: secondProfile.id,
        selectorType: "connection",
        effect: "include",
        connectionId: connInstalled.id,
      },
    ]);

    const fullMixedDeny = await service.getEffectiveProfilesForAgent(f.company.id, f.agent.id);
    const connMixedDenyCapture = await captureClientQueries(db, () =>
      service.getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "connections" }),
    );
    const expectedMixedDenyIds = [...new Set(fullMixedDeny.allowedTools.map((t) => t.connectionId))].sort((a, b) => a.localeCompare(b));
    expect(expectedMixedDenyIds).toEqual(
      [connInstalled.id, secondAppConn.id].sort((a, b) => a.localeCompare(b)),
    );
    expect(connMixedDenyCapture.result.allowedConnectionIds).toEqual(expectedMixedDenyIds);
    const mixedCatalogQueries = connMixedDenyCapture.queries.filter((q) => q.query.includes('from "tool_catalog_entries"'));
    expect(mixedCatalogQueries).toHaveLength(1);
    expect(mixedCatalogQueries[0]!.query.toLowerCase()).toContain("select distinct");
  });
});
