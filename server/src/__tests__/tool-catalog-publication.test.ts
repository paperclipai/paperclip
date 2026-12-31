import { randomUUID } from "node:crypto";
import express from "express";
import http from "supertest";
import { and, eq, sql } from "drizzle-orm";
import {
  agents,
  companies,
  companyMemberships,
  connectionGrants,
  createDb,
  plugins,
  principalPermissionGrants,
  toolApplications,
  toolCallEvents,
  toolCatalogEntries,
  toolConnectionInstalls,
  toolConnections,
  toolProfiles,
  toolProfileBindings,
  toolProfileEntries,
  type Db,
} from "@paperclipai/db";
import { pluginAppSlug, type PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/error-handler.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { toolAccessService } from "../services/tool-access.js";
import { toolAccessPolicyService } from "../services/tool-access-policy.js";
import { clearCompanyProviderToolIconsCache, listCompanyProviderToolIcons } from "../services/tool-access/catalog/icons.js";
import { assignedToolName } from "../services/native-runtime/assigned-mcp-tools.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("catalog publication", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let companyId: string;
  let applicationId: string;
  let connectionId: string;
  beforeAll(async () => { database = await startEmbeddedPostgresTestDatabase("paperclip-catalog-publication-"); db = createDb(database.connectionString); }, 90_000);
  afterAll(async () => { await database?.cleanup(); });
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Catalog fixture", issuePrefix: `C${companyId.slice(0, 6)}` });
    const [application] = await db.insert(toolApplications).values({ companyId, name: "Fixture MCP", type: "mcp_http" }).returning(); applicationId = application.id;
    const [connection] = await db.insert(toolConnections).values({ companyId, applicationId, name: "Fixture connection", uid: randomUUID(), transport: "mcp_remote", authKind: "none", enabled: true, status: "active", config: { url: "https://mcp.example.test/mcp" } }).returning(); connectionId = connection.id;
  });

  const serviceWithTools = (tools: unknown[]) => toolAccessService(db, {
    remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }],
    remoteHttpRequest: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: body.method === "initialize" ? { protocolVersion: "2025-06-18" } : { tools } }), { headers: { "content-type": "application/json" } });
    },
  });
  it.each([250, 2500])("publishes a real %i-tool catalog in bounded chunks and preserves row identities", async count => {
    const tools = Array.from({ length: count }, (_, index) => ({ name: `search_${index}`, description: "Search fixture records", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }));
    await db.update(toolConnections).set({ config: { url: "https://mcp.example.test/mcp" } }).where(eq(toolConnections.id, connectionId));
    const service = toolAccessService(db, {
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }],
      remoteHttpRequest: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: body.method === "initialize" ? { protocolVersion: "2025-06-18" } : { tools } }), { headers: { "content-type": "application/json" } });
      },
    });
    let catalogWrites = 0;
    const transaction = db.transaction.bind(db);
    const transactionSpy = vi.spyOn(db, "transaction").mockImplementation((async (operation, config) => transaction(async tx => {
      const insert = tx.insert.bind(tx);
      const insertSpy = vi.spyOn(tx, "insert").mockImplementation(((table: Parameters<typeof tx.insert>[0]) => {
        if (table === toolCatalogEntries) catalogWrites += 1;
        return insert(table);
      }) as typeof tx.insert);
      try { return await operation(tx); }
      finally { insertSpy.mockRestore(); }
    }, config)) as typeof db.transaction);
    expect((await service.refreshCatalog(connectionId)).catalog).toHaveLength(count);
    expect(catalogWrites).toBe(Math.ceil(count / 500));
    const first = await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connectionId)).orderBy(toolCatalogEntries.toolName);
    expect((await service.refreshCatalog(connectionId)).catalog).toHaveLength(count);
    expect(catalogWrites).toBe(2 * Math.ceil(count / 500));
    transactionSpy.mockRestore();
    const second = await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connectionId)).orderBy(toolCatalogEntries.toolName);
    expect(second.map(row => [row.id, row.firstSeenAt, row.status])).toEqual(first.map(row => [row.id, row.firstSeenAt, row.status]));
  });
  it("stores sanitized provider icons outside the version hash and lists them by gateway name", async () => {
    const tool = (icons: unknown) => ({ name: "DisplayMeetings", description: "Show meetings", inputSchema: { type: "object" }, annotations: { readOnlyHint: true }, ...(icons === undefined ? {} : { icons }) });
    await serviceWithTools([tool(undefined)]).refreshCatalog(connectionId);
    const [before] = await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connectionId));
    expect(before.icons).toBeNull();
    await serviceWithTools([tool([
      { src: "https://cdn.example.com/meetings.png", mimeType: "image/png", sizes: ["32x32"] },
      { src: "https://cdn.example.com/meetings.svg" },
      { src: "javascript:alert(1)" },
      { src: "data:image/svg+xml;base64,PHN2Zy8+", theme: "dark" },
    ])]).refreshCatalog(connectionId);
    const [after] = await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connectionId));
    expect(after.icons).toEqual([
      { src: "https://cdn.example.com/meetings.png", mimeType: "image/png", sizes: ["32x32"] },
      { src: "data:image/svg+xml;base64,PHN2Zy8+", theme: "dark" },
    ]);
    // Icons are display data: adding them never changes the reviewed version.
    expect(after.versionHash).toBe(before.versionHash);
    expect(after.status).toBe(before.status);
    const listed = await listCompanyProviderToolIcons(db, companyId, [connectionId]);
    const gatewayToolName = `mcp.fixture-connection-${connectionId.replace(/-/g, "").slice(0, 8)}:displaymeetings`;
    // Native runners name the same tool `app_<name>_<digest>`; transcripts show that name.
    expect(listed).toEqual([{ gatewayToolName, nativeToolName: assignedToolName(gatewayToolName), icons: after.icons }]);
    expect(listed[0]!.nativeToolName).toMatch(/^app_[A-Za-z0-9_]*_[0-9a-f]{12}$/);
    // Another company sees none of them.
    const otherCompanyId = randomUUID();
    await db.insert(companies).values({ id: otherCompanyId, name: "Other", issuePrefix: `O${otherCompanyId.slice(0, 6)}` });
    expect(await listCompanyProviderToolIcons(db, otherCompanyId, [connectionId])).toEqual([]);
    // Only connections the caller may see are listed.
    expect(await listCompanyProviderToolIcons(db, companyId, [])).toEqual([]);
    expect(await listCompanyProviderToolIcons(db, companyId, [randomUUID()])).toEqual([]);
  });
  it("refreshes known tools from overlapping MCP pages using the last descriptor", async () => {
    await db.update(toolConnections).set({ config: { url: "https://mcp.example.test/mcp" } }).where(eq(toolConnections.id, connectionId));
    let overlap = false;
    const descriptor = (description: string) => ({ name: "search", description, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } });
    const service = toolAccessService(db, {
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }],
      remoteHttpRequest: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        const result = body.method === "initialize" ? { protocolVersion: "2025-06-18" }
          : body.params?.cursor ? { tools: [descriptor("Last page")] }
          : { tools: [descriptor("First page")], ...(overlap ? { nextCursor: "overlap" } : {}) };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { headers: { "content-type": "application/json" } });
      },
    });
    await service.refreshCatalog(connectionId);
    const [first] = await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connectionId));
    overlap = true;
    expect((await service.refreshCatalog(connectionId)).catalog).toHaveLength(1);
    const rows = await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connectionId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first.id, firstSeenAt: first.firstSeenAt, description: "Last page" });
  });

  it("preserves operator-disabled tools and unchanged pending reviews", async () => {
    const tools = ["off", "review"].map(name => ({ name, description: "Initial tool", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }));
    const service = serviceWithTools(tools);
    await service.refreshCatalog(connectionId);
    await db.update(toolConnections).set({ config: { url: "https://mcp.example.test/mcp", quarantineNewEntries: true } }).where(eq(toolConnections.id, connectionId));
    await db.update(toolCatalogEntries).set({ status: "disabled", quarantineReason: null }).where(and(eq(toolCatalogEntries.connectionId, connectionId), eq(toolCatalogEntries.toolName, "off")));
    const reviewedAt = new Date("2020-01-01T00:00:00Z");
    await db.update(toolCatalogEntries).set({ status: "quarantined", quarantineReason: "pending_review", quarantinedAt: reviewedAt }).where(and(eq(toolCatalogEntries.connectionId, connectionId), eq(toolCatalogEntries.toolName, "review")));
    const before = await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connectionId)).orderBy(toolCatalogEntries.toolName);
    const result = await service.refreshCatalog(connectionId);
    expect(result.catalog.map(entry => [entry.toolName, entry.status])).toEqual([["off", "disabled"], ["review", "quarantined"]]);
    const after = await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connectionId)).orderBy(toolCatalogEntries.toolName);
    expect(after.map(row => [row.id, row.firstSeenAt, row.status, row.quarantinedAt, row.quarantineReason])).toEqual(before.map(row => [row.id, row.firstSeenAt, row.status, row.quarantinedAt, row.quarantineReason]));
  });

  it.each(["new", "quarantined"] as const)("does not restore an Off action after overlapping refreshes of a %s tool", async state => {
    await serviceWithTools([]).refreshCatalog(connectionId);
    if (state === "quarantined") await db.insert(toolCatalogEntries).values({
      companyId, applicationId, connectionId, name: "search", toolName: "search", riskLevel: "read",
      status: "quarantined", versionHash: "fixture-version", schemaHash: "fixture-schema", quarantineReason: "pending_review", quarantinedAt: new Date("2020-01-01T00:00:00Z"),
    });
    const [agent] = await db.insert(agents).values({ companyId, name: "Catalog permission fixture", role: "engineer", adapterType: "process", adapterConfig: {}, runtimeConfig: {} }).returning();
    const service = serviceWithTools([{ name: "search", annotations: { readOnlyHint: true } }]);
    const transaction = db.transaction.bind(db);
    let paused = false;
    let release!: () => void;
    const resume = new Promise<void>(resolve => { release = resolve; });
    const transactionSpy = vi.spyOn(db, "transaction").mockImplementation((async (operation, config) => {
      if (!paused) { paused = true; await resume; }
      return transaction(operation, config);
    }) as typeof db.transaction);
    const later = Promise.allSettled([service.refreshCatalog(connectionId, undefined, { enableAllByDefault: true })]);
    try {
      await vi.waitFor(() => expect(paused).toBe(true), { timeout: 5000 });
      const first = await service.refreshCatalog(connectionId, undefined, { enableAllByDefault: true });
      const entry = first.catalog[0];
      const decide = () => toolAccessPolicyService(db).decide({ companyId, actor: { actorType: "agent", actorId: agent.id }, request: { connectionId, catalogEntryId: entry.id, toolName: entry.toolName, arguments: {} } });
      await expect(decide()).resolves.toMatchObject({ decision: "allow", reasonCode: "allow_profile" });
      const [selection] = await db.select().from(toolProfileEntries).where(eq(toolProfileEntries.catalogEntryId, entry.id));
      await service.deleteProfileEntry(selection.id);
      await expect(decide()).resolves.toMatchObject({ decision: "deny" });
      release();
      const [result] = await later;
      if (result.status === "rejected") throw result.reason;
      await expect(decide()).resolves.toMatchObject({ decision: "deny" });
      expect(await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connectionId))).toHaveLength(1);
      expect(await db.select().from(toolProfileEntries).where(eq(toolProfileEntries.catalogEntryId, entry.id))).toHaveLength(0);
    } finally { release(); await later; transactionSpy.mockRestore(); }
  }, 15000);

  it("keeps committed chunks and rolls back a failed default-profile publication", async () => {
    const service = serviceWithTools(Array.from({ length: 501 }, (_, index) => ({ name: `search_${index}`, annotations: { readOnlyHint: true } })));
    const transaction = db.transaction.bind(db);
    let catalogWrites = 0;
    let failProfile = false;
    const transactionSpy = vi.spyOn(db, "transaction").mockImplementation((async (operation, config) => transaction(async tx => {
      const insert = tx.insert.bind(tx);
      const insertSpy = vi.spyOn(tx, "insert").mockImplementation(((table: Parameters<typeof tx.insert>[0]) => {
        if (table === toolCatalogEntries && ++catalogWrites === 2) throw new Error("second chunk failed");
        if (table === toolProfileBindings && failProfile) throw new Error("profile binding failed");
        return insert(table);
      }) as typeof tx.insert);
      try { return await operation(tx); }
      finally { insertSpy.mockRestore(); }
    }, config)) as typeof db.transaction);
    await expect(service.refreshCatalog(connectionId)).rejects.toThrow("second chunk failed");
    expect(await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connectionId))).toHaveLength(500);
    failProfile = true;
    await expect(service.refreshCatalog(connectionId)).rejects.toThrow("profile binding failed");
    expect(await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connectionId))).toHaveLength(501);
    expect(await db.select().from(toolProfiles).where(eq(toolProfiles.companyId, companyId))).toHaveLength(0);
    expect(await db.select().from(toolProfileBindings).where(eq(toolProfileBindings.companyId, companyId))).toHaveLength(0);
    transactionSpy.mockRestore();
    await service.refreshCatalog(connectionId);
    expect(await db.select().from(toolProfiles).where(eq(toolProfiles.companyId, companyId))).toHaveLength(1);
  });

  it("waits for application publication before changing catalog rows", async () => {
    const tools = [{ name: "search", description: "Initial search", annotations: { readOnlyHint: true } }];
    const service = serviceWithTools(tools);
    await service.refreshCatalog(connectionId);
    tools[0].description = "Changed search";
    let locked!: () => void;
    let release!: () => void;
    const held = new Promise<void>(resolve => { locked = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const blocker = db.transaction(async tx => {
      await tx.select().from(toolApplications).where(eq(toolApplications.id, applicationId)).for("no key update");
      locked(); await resume;
    });
    await held;
    const transaction = db.transaction.bind(db);
    let started!: (pid: number) => void;
    const begun = new Promise<number>(resolve => { started = resolve; });
    const transactionSpy = vi.spyOn(db, "transaction").mockImplementation((async (operation, config) => transaction(async tx => {
      await tx.execute(sql`SET LOCAL lock_timeout = '8s'`);
      const [backend] = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
      started(Number(backend.pid));
      return operation(tx);
    }, config)) as typeof db.transaction);
    const refresh = Promise.allSettled([service.refreshCatalog(connectionId)]);
    try {
      const pid = await begun;
      await vi.waitFor(async () => {
        const [activity] = await db.execute(sql`SELECT wait_event_type FROM pg_stat_activity WHERE pid = ${pid}`);
        expect(activity.wait_event_type).toBe("Lock");
      }, { timeout: 5000 });
      expect((await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connectionId)))[0].description).toBe("Initial search");
    } finally { release(); await blocker; }
    const [result] = await refresh;
    if (result.status === "rejected") throw result.reason;
    transactionSpy.mockRestore();
    expect((await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connectionId)))[0].description).toBe("Changed search");
  }, 15000);

  it("serves GET /companies/:companyId/tool-icons without querying tool_call_events, installs, or grants while preserving visibility rules", async () => {
    const memberUserId = `member-${randomUUID()}`;
    const otherUserId = `other-${randomUUID()}`;
    const managerMemberUserId = `manager-member-${randomUUID()}`;
    const adminUserId = `admin-${randomUUID()}`;
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: memberUserId, status: "active", membershipRole: "member" },
      { companyId, principalType: "user", principalId: otherUserId, status: "active", membershipRole: "member" },
      { companyId, principalType: "user", principalId: managerMemberUserId, status: "active", membershipRole: "member" },
      { companyId, principalType: "user", principalId: adminUserId, status: "active", membershipRole: "admin" },
    ]);
    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "user",
      principalId: managerMemberUserId,
      permissionKey: "tools:manage_connections",
      scope: null,
    });

    const pluginKey = `icon-fixture-${randomUUID().slice(0, 8)}`;
    const pluginSourceSlug = pluginAppSlug(pluginKey, "default");
    const manifestJson: PaperclipPluginManifestV1 = {
      id: pluginKey,
      apiVersion: 1,
      version: "1.0.0",
      displayName: "Icon Fixture Plugin",
      description: "Plugin connector fixture",
      author: "Paperclip",
      categories: ["connector"],
      capabilities: ["agent.tools.register"],
      entrypoints: { worker: "./dist/worker.js" },
      tools: [{ name: "plugin_lookup", displayName: "Plugin Lookup", description: "Lookup", parametersSchema: { type: "object", properties: {} } }],
    };
    const [pluginRow] = await db.insert(plugins).values({
      pluginKey,
      packageName: `@fixture/${pluginKey}`,
      version: "1.0.0",
      categories: ["connector"],
      manifestJson,
      status: "disabled",
    }).returning();

    const makeConnectionWithIcon = async (input: {
      name: string;
      status: "active" | "draft" | "archived";
      createdByUserId: string;
      toolName: string;
      iconUrl: string;
      transport?: "mcp_remote" | "plugin";
      authKind?: "none" | "oauth";
      credentialPolicy?: "shared" | "per_user";
      config?: Record<string, unknown>;
    }) => {
      const [appRow] = await db.insert(toolApplications).values({
        companyId,
        name: input.name,
        type: input.transport === "plugin" ? "paperclip_plugin" : "mcp_http",
      }).returning();
      const [connRow] = await db.insert(toolConnections).values({
        companyId,
        applicationId: appRow.id,
        name: input.name,
        uid: randomUUID(),
        transport: input.transport ?? "mcp_remote",
        authKind: input.authKind ?? "none",
        credentialPolicy: input.credentialPolicy ?? "shared",
        enabled: input.status === "active",
        status: input.status,
        createdByUserId: input.createdByUserId,
        config: input.config ?? { url: "https://mcp.example.test/mcp" },
      }).returning();
      await db.insert(toolCatalogEntries).values({
        companyId,
        applicationId: appRow.id,
        connectionId: connRow.id,
        name: input.toolName,
        toolName: input.toolName,
        versionHash: "v1",
        status: "active",
        icons: [{ src: input.iconUrl }],
      });
      return connRow;
    };

    const activeConn = await makeConnectionWithIcon({
      name: "Active Shared",
      status: "active",
      createdByUserId: otherUserId,
      toolName: "active_tool",
      iconUrl: "https://cdn.example.com/active.png",
      config: { url: "https://api.githubcopilot.com/mcp/", sourceTemplateKey: "github" },
    });
    const ownDraftConn = await makeConnectionWithIcon({
      name: "Own Draft",
      status: "draft",
      createdByUserId: memberUserId,
      toolName: "own_draft_tool",
      iconUrl: "https://cdn.example.com/own-draft.png",
      authKind: "oauth",
      credentialPolicy: "per_user",
    });
    await makeConnectionWithIcon({
      name: "Foreign Draft",
      status: "draft",
      createdByUserId: otherUserId,
      toolName: "foreign_draft_tool",
      iconUrl: "https://cdn.example.com/foreign-draft.png",
      authKind: "oauth",
    });
    await makeConnectionWithIcon({
      name: "Archived Tool",
      status: "archived",
      createdByUserId: memberUserId,
      toolName: "archived_tool",
      iconUrl: "https://cdn.example.com/archived.png",
    });
    await makeConnectionWithIcon({
      name: "Plugin Tool",
      status: "active",
      createdByUserId: otherUserId,
      toolName: "plugin_lookup",
      iconUrl: "https://cdn.example.com/plugin.png",
      transport: "plugin",
      config: { sourceTemplateKey: pluginSourceSlug },
    });
    // Also add an AI runtime_auth connection + grants + installs + heavy tool_call_events rows
    // that previously forced listConnections to scan enrichment tables on every tool-icons load.
    const [aiApp] = await db.insert(toolApplications).values({
      companyId,
      name: "AI Account",
      type: "mcp_http",
    }).returning();
    const [aiConn] = await db.insert(toolConnections).values({
      companyId,
      applicationId: aiApp.id,
      name: "AI Account",
      uid: randomUUID(),
      connectionPurpose: "ai",
      transport: "runtime_auth",
      authKind: "oauth",
      status: "active",
      enabled: true,
      createdByUserId: adminUserId,
    }).returning();
    await db.insert(connectionGrants).values({
      companyId,
      connectionId: aiConn.id,
      kind: "organization",
      status: "active",
    });
    await db.insert(toolConnectionInstalls).values({
      companyId,
      connectionId: activeConn.id,
      targetType: "company",
      targetId: companyId,
    });
    await db.insert(toolCallEvents).values(
      Array.from({ length: 1_500 }, (_, index) => ({
        companyId,
        connectionId: activeConn.id,
        eventType: "call_completed" as const,
        toolName: `tool_${index % 10}`,
        outcome: "success" as const,
      })),
    );

    let currentActor: { userId: string; role: "member" | "admin" } = { userId: memberUserId, role: "member" };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: currentActor.userId,
        source: "session",
        companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: currentActor.role }],
      };
      next();
    });
    app.use(toolAccessRoutes(db));
    app.use(errorHandler);

    const queriedTables: unknown[] = [];
    const originalSelect = db.select.bind(db);
    const selectSpy = vi.spyOn(db, "select").mockImplementation(((...args: Parameters<typeof db.select>) => {
      const builder = originalSelect(...args);
      const originalFrom = builder.from.bind(builder);
      builder.from = ((table: Parameters<typeof originalFrom>[0]) => {
        queriedTables.push(table);
        return originalFrom(table);
      }) as typeof builder.from;
      return builder;
    }) as typeof db.select);

    const iconUrlsFromResponse = (body: { icons: Array<{ icons: Array<{ src: string }> }> }) =>
      body.icons.flatMap((entry) => entry.icons.map((icon) => icon.src)).sort();

    try {
      // 1. Regular member sees active connections + own draft, NOT foreign draft, archived, or disabled-plugin connection.
      queriedTables.length = 0;
      const memberRes = await http(app).get(`/companies/${companyId}/tool-icons`).expect(200);
      expect(memberRes.headers["cache-control"]).toBe("private, max-age=300");
      expect(iconUrlsFromResponse(memberRes.body)).toEqual([
        "https://cdn.example.com/active.png",
        "https://cdn.example.com/own-draft.png",
      ]);
      expect(queriedTables).not.toContain(toolCallEvents);
      expect(queriedTables).not.toContain(toolConnectionInstalls);
      expect(queriedTables).not.toContain(connectionGrants);

      // 2. Member granted tools:manage_connections sees foreign drafts too (still excluding archived & disabled plugin).
      currentActor = { userId: managerMemberUserId, role: "member" };
      const managerMemberRes = await http(app).get(`/companies/${companyId}/tool-icons`).expect(200);
      expect(iconUrlsFromResponse(managerMemberRes.body)).toEqual([
        "https://cdn.example.com/active.png",
        "https://cdn.example.com/foreign-draft.png",
        "https://cdn.example.com/own-draft.png",
      ]);

      // 3. Company admin sees all drafts as well; once plugin becomes ready, plugin tool icon becomes visible too.
      await db.update(plugins).set({ status: "ready" }).where(eq(plugins.id, pluginRow.id));
      currentActor = { userId: adminUserId, role: "admin" };
      const adminRes = await http(app).get(`/companies/${companyId}/tool-icons`).expect(200);
      expect(iconUrlsFromResponse(adminRes.body)).toEqual([
        "https://cdn.example.com/active.png",
        "https://cdn.example.com/foreign-draft.png",
        "https://cdn.example.com/own-draft.png",
        "https://cdn.example.com/plugin.png",
      ]);
    } finally {
      selectSpy.mockRestore();
      await db.delete(plugins).where(eq(plugins.id, pluginRow.id));
    }
  });

  it("skips querying tool_catalog_entries when a viewer has no visible non-archived tool connections", async () => {
    const emptyCompanyId = randomUUID();
    const creatorId = `creator-${randomUUID()}`;
    const viewerId = `viewer-${randomUUID()}`;
    await db.insert(companies).values({ id: emptyCompanyId, name: "No visible tool icons", issuePrefix: `N${emptyCompanyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({
      companyId: emptyCompanyId,
      principalType: "user",
      principalId: viewerId,
      status: "active",
      membershipRole: "member",
    });
    const [appRow] = await db.insert(toolApplications).values({
      companyId: emptyCompanyId,
      name: "Hidden and non-tool connections",
      type: "mcp_http",
    }).returning();
    await db.insert(toolConnections).values([
      {
        companyId: emptyCompanyId,
        applicationId: appRow.id,
        name: "Other User Draft",
        uid: randomUUID(),
        transport: "mcp_remote",
        status: "draft",
        createdByUserId: creatorId,
        config: { url: "https://mcp.example.test/mcp" },
      },
      {
        companyId: emptyCompanyId,
        applicationId: appRow.id,
        name: "Archived Tool",
        uid: randomUUID(),
        transport: "mcp_remote",
        status: "archived",
        createdByUserId: viewerId,
        config: { url: "https://mcp.example.test/mcp" },
      },
      {
        companyId: emptyCompanyId,
        applicationId: appRow.id,
        name: "AI Account",
        uid: randomUUID(),
        connectionPurpose: "ai",
        transport: "runtime_auth",
        status: "active",
        enabled: true,
        createdByUserId: viewerId,
      },
    ]);

    const app = express();
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: viewerId,
        source: "session",
        companyIds: [emptyCompanyId],
        memberships: [{ companyId: emptyCompanyId, status: "active", membershipRole: "member" }],
      };
      next();
    });
    app.use(toolAccessRoutes(db));
    app.use(errorHandler);

    const queriedTables: unknown[] = [];
    const originalSelect = db.select.bind(db);
    const selectSpy = vi.spyOn(db, "select").mockImplementation(((...args: Parameters<typeof db.select>) => {
      const builder = originalSelect(...args);
      const originalFrom = builder.from.bind(builder);
      builder.from = ((table: Parameters<typeof originalFrom>[0]) => {
        queriedTables.push(table);
        return originalFrom(table);
      }) as typeof builder.from;
      return builder;
    }) as typeof db.select);

    try {
      queriedTables.length = 0;
      const res = await http(app).get(`/companies/${emptyCompanyId}/tool-icons`).expect(200);
      expect(res.body).toEqual({ icons: [] });
      expect(queriedTables).not.toContain(toolCatalogEntries);
      expect(queriedTables).not.toContain(toolCallEvents);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it("runs listConnections post-row enrichment queries concurrently and skips tool_call_events for non-tool-only companies", async () => {
    const viewerId = `viewer-${randomUUID()}`;
    const [githubConn] = await db.insert(toolConnections).values({
      companyId,
      applicationId,
      name: "GitHub MCP",
      uid: randomUUID(),
      transport: "mcp_remote",
      authKind: "oauth",
      credentialPolicy: "per_user",
      status: "active",
      enabled: true,
      createdByUserId: viewerId,
      config: { url: "https://api.githubcopilot.com/mcp/", sourceTemplateKey: "github" },
    }).returning();
    const [draftOAuthConn] = await db.insert(toolConnections).values({
      companyId,
      applicationId,
      name: "Draft OAuth",
      uid: randomUUID(),
      transport: "mcp_remote",
      authKind: "oauth",
      status: "draft",
      enabled: false,
      createdByUserId: viewerId,
      config: { url: "https://mcp.example.test/oauth" },
    }).returning();
    const [aiConn] = await db.insert(toolConnections).values({
      companyId,
      applicationId,
      name: "AI Account",
      uid: randomUUID(),
      connectionPurpose: "ai",
      transport: "runtime_auth",
      authKind: "oauth",
      status: "active",
      enabled: true,
      createdByUserId: viewerId,
    }).returning();
    const [voiceConn] = await db.insert(toolConnections).values({
      companyId,
      applicationId,
      name: "Speko Voice",
      uid: randomUUID(),
      connectionPurpose: "channel",
      transport: "voice",
      status: "active",
      enabled: true,
      createdByUserId: viewerId,
      config: { provider: "speko" },
    }).returning();
    const [foreignDraftConn] = await db.insert(toolConnections).values({
      companyId,
      applicationId,
      name: "Other User Draft",
      uid: randomUUID(),
      transport: "mcp_remote",
      status: "draft",
      enabled: false,
      createdByUserId: `other-${randomUUID()}`,
      config: { url: "https://mcp.example.test/other" },
    }).returning();
    await db.insert(connectionGrants).values({
      companyId,
      connectionId: aiConn.id,
      kind: "organization",
      status: "revoked",
    });
    await db.insert(toolConnectionInstalls).values({
      companyId,
      connectionId: githubConn.id,
      targetType: "company",
      targetId: companyId,
    });
    const usedAt = new Date("2026-06-09T12:30:00.000Z");
    const voiceUsedAt = new Date("2026-06-10T08:15:00.000Z");
    await db.insert(toolCallEvents).values([
      {
        companyId,
        connectionId: githubConn.id,
        eventType: "call_completed",
        toolName: "list_issues",
        outcome: "success",
        createdAt: usedAt,
      },
      {
        companyId,
        connectionId: voiceConn.id,
        eventType: "call_completed",
        toolName: "call_my_phone",
        outcome: "success",
        createdAt: voiceUsedAt,
      },
    ]);

    const enrichmentTables = new Set<unknown>([toolConnectionInstalls, toolCallEvents, connectionGrants]);
    const isLateralEventSource = (table: unknown) =>
      typeof table === "object" && table !== null && "queryChunks" in table;
    let inFlight = 0;
    let maxInFlight = 0;
    const queriedTables: unknown[] = [];
    const originalSelect = db.select.bind(db);
    const selectSpy = vi.spyOn(db, "select").mockImplementation(((...args: Parameters<typeof db.select>) => {
      const builder = originalSelect(...args);
      const originalFrom = builder.from.bind(builder);
      builder.from = ((table: Parameters<typeof originalFrom>[0]) => {
        queriedTables.push(table);
        const query = originalFrom(table);
        if (
          (enrichmentTables.has(table) || isLateralEventSource(table)) &&
          typeof query.execute === "function"
        ) {
          const origExecute = query.execute.bind(query);
          query.execute = (async (...execArgs: Parameters<typeof origExecute>) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            try {
              return await origExecute(...execArgs);
            } finally {
              inFlight -= 1;
            }
          }) as typeof query.execute;
        }
        return query;
      }) as typeof builder.from;
      return builder;
    }) as typeof db.select);

    try {
      queriedTables.length = 0;
      const { connections: listed, total } = await toolAccessService(db).listConnectionsWithTotal(companyId, viewerId);
      // Installs + LATERAL tool_call_events + single batched connection_grants query run concurrently.
      expect(maxInFlight).toBe(3);
      expect(queriedTables.filter((table) => table === connectionGrants)).toHaveLength(1);
      expect(total).toBe(listed.length);
      expect(queriedTables.filter((table) => table === toolConnections)).toHaveLength(1);
      expect(listed.some((c) => c.id === foreignDraftConn.id)).toBe(true);
      const githubListed = listed.find((c) => c.id === githubConn.id)!;
      const draftListed = listed.find((c) => c.id === draftOAuthConn.id)!;
      const aiListed = listed.find((c) => c.id === aiConn.id)!;
      const voiceListed = listed.find((c) => c.id === voiceConn.id)!;
      expect(githubListed.installs).toHaveLength(1);
      expect(new Date(githubListed.lastUsedAt!).toISOString()).toBe(usedAt.toISOString());
      expect(new Date(voiceListed.lastUsedAt!).toISOString()).toBe(voiceUsedAt.toISOString());
      expect(githubListed.requiresReauthorization).toBe(true);
      expect(draftListed.firstSignInPending).toBe(true);
      expect(aiListed.healthStatus).toBe("missing_secret");

      // Company with only AI runtime_auth connections skips tool_call_events completely.
      const aiOnlyCompanyId = randomUUID();
      await db.insert(companies).values({ id: aiOnlyCompanyId, name: "AI Only", issuePrefix: `A${aiOnlyCompanyId.slice(0, 6)}` });
      const [aiOnlyApp] = await db.insert(toolApplications).values({ companyId: aiOnlyCompanyId, name: "AI Only App", type: "mcp_http" }).returning();
      await db.insert(toolConnections).values({
        companyId: aiOnlyCompanyId,
        applicationId: aiOnlyApp.id,
        name: "AI Only Account",
        uid: randomUUID(),
        connectionPurpose: "ai",
        transport: "runtime_auth",
        authKind: "oauth",
        status: "active",
        enabled: true,
      });
      queriedTables.length = 0;
      const aiOnlyListed = await toolAccessService(db).listConnections(aiOnlyCompanyId, viewerId);
      expect(aiOnlyListed).toHaveLength(1);
      expect(aiOnlyListed[0]!.lastUsedAt).toBeNull();
      expect(queriedTables).not.toContain(toolCallEvents);
      expect(queriedTables.some(isLateralEventSource)).toBe(false);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it("slims reviewedTools from GET /companies/:companyId/tools/gallery, runs async lookups concurrently, and supports weak ETag / 304", async () => {
    const userId = `gallery-user-${randomUUID()}`;
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "admin",
    });

    let capabilitiesStarted = false;
    let relayStarted = false;
    let bothStartedBeforeResolve = false;
    let releaseCapabilities!: () => void;
    let releaseRelay!: () => void;
    const capabilitiesGate = new Promise<void>((resolve) => { releaseCapabilities = resolve; });
    const relayGate = new Promise<void>((resolve) => { releaseRelay = resolve; });

    const app = express();
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId,
        source: "session",
        companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "admin" }],
      };
      next();
    });
    app.use(toolAccessRoutes(db, {
      paperclipCloudConnector: {
        getCapabilities: async () => {
          capabilitiesStarted = true;
          if (relayStarted) {
            bothStartedBeforeResolve = true;
            releaseCapabilities();
            releaseRelay();
          }
          await capabilitiesGate;
          return [];
        },
        mcpOAuthRelay: {
          getConfig: async () => {
            relayStarted = true;
            if (capabilitiesStarted) {
              bothStartedBeforeResolve = true;
              releaseCapabilities();
              releaseRelay();
            }
            await relayGate;
            return null;
          },
          startOAuth: async () => { throw new Error("unused"); },
          exchangeCode: async () => { throw new Error("unused"); },
          refreshToken: async () => { throw new Error("unused"); },
        },
      } as never,
    }));
    app.use(errorHandler);

    const first = await http(app)
      .get(`/companies/${companyId}/tools/gallery`)
      .set("Host", "app.example.test")
      .expect(200);
    expect(bothStartedBeforeResolve).toBe(true);
    expect(first.headers["cache-control"]).toBe("private, no-cache");
    expect(first.headers.etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect(Array.isArray(first.body.apps)).toBe(true);
    expect(first.body.apps.length).toBeGreaterThan(0);
    expect(first.body.apps.every((entry: Record<string, unknown>) => !("reviewedTools" in entry))).toBe(true);
    expect(first.body.pluginApps.every((entry: Record<string, unknown>) => !("reviewedTools" in entry))).toBe(true);

    // Warm conditional revalidation returns 304 Not Modified with empty body.
    const notModified = await http(app)
      .get(`/companies/${companyId}/tools/gallery`)
      .set("Host", "app.example.test")
      .set("If-None-Match", first.headers.etag)
      .expect(304);
    expect(notModified.text).toBe("");
    expect(notModified.headers.etag).toBe(first.headers.etag);

    // Mismatched If-None-Match returns full 200 payload.
    const staleTag = await http(app)
      .get(`/companies/${companyId}/tools/gallery`)
      .set("Host", "app.example.test")
      .set("If-None-Match", 'W/"stale-etag"')
      .expect(200);
    expect(staleTag.headers.etag).toBe(first.headers.etag);
    expect(staleTag.body.apps.length).toBe(first.body.apps.length);
  });

  it("caches provider tool icons per (companyId, visibleConnectionIds) within TTL, enforces visibility boundaries, and supports ETag / 304", async () => {
    clearCompanyProviderToolIconsCache(db, companyId);
    const memberUserId = `icons-member-${randomUUID()}`;
    const adminUserId = `icons-admin-${randomUUID()}`;
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: memberUserId, status: "active", membershipRole: "member" },
      { companyId, principalType: "user", principalId: adminUserId, status: "active", membershipRole: "admin" },
    ]);

    const [draftConn] = await db.insert(toolConnections).values({
      companyId,
      applicationId,
      name: "Admin Draft Connection",
      uid: randomUUID(),
      transport: "mcp_remote",
      authKind: "none",
      enabled: false,
      status: "draft",
      createdByUserId: adminUserId,
      config: { url: "https://mcp.example.test/draft" },
    }).returning();

    await db.insert(toolCatalogEntries).values([
      {
        companyId,
        applicationId,
        connectionId,
        name: "public_tool",
        toolName: "public_tool",
        description: "Public tool",
        inputSchema: { type: "object" },
        icons: [{ src: "https://cdn.example.com/public.png" }],
        versionHash: "v-public",
        status: "active",
      },
      {
        companyId,
        applicationId,
        connectionId: draftConn.id,
        name: "draft_tool",
        toolName: "draft_tool",
        description: "Draft tool",
        inputSchema: { type: "object" },
        icons: [{ src: "https://cdn.example.com/draft.png" }],
        versionHash: "v-draft",
        status: "active",
      },
    ]);

    let catalogSelectCount = 0;
    const originalSelect = db.select.bind(db);
    const selectSpy = vi.spyOn(db, "select").mockImplementation(((...args: Parameters<typeof db.select>) => {
      const builder = originalSelect(...args);
      const originalFrom = builder.from.bind(builder);
      builder.from = ((table: Parameters<typeof originalFrom>[0]) => {
        if (table === toolCatalogEntries) catalogSelectCount += 1;
        return originalFrom(table);
      }) as typeof builder.from;
      return builder;
    }) as typeof db.select);

    let nowMs = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    let currentActor = { userId: memberUserId, role: "member" as "member" | "admin" };
    const app = express();
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: currentActor.userId,
        source: "session",
        companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: currentActor.role }],
      };
      next();
    });
    app.use(toolAccessRoutes(db));
    app.use(errorHandler);

    try {
      // Member first fetch populates cache for [connectionId].
      const memberFirst = await http(app).get(`/companies/${companyId}/tool-icons`).expect(200);
      expect(catalogSelectCount).toBe(1);
      expect(memberFirst.headers["cache-control"]).toBe("private, max-age=300");
      expect(memberFirst.headers.etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
      expect(memberFirst.body.icons).toHaveLength(1);
      expect(memberFirst.body.icons[0].icons).toEqual([{ src: "https://cdn.example.com/public.png" }]);

      // Repeat member fetch within TTL hits in-memory cache (0 new tool_catalog_entries queries) and supports 304.
      const member304 = await http(app)
        .get(`/companies/${companyId}/tool-icons`)
        .set("If-None-Match", memberFirst.headers.etag)
        .expect(304);
      expect(catalogSelectCount).toBe(1);
      expect(member304.text).toBe("");

      // Admin sees [connectionId, draftConn.id] — distinct cache key, never collides with member's entry.
      currentActor = { userId: adminUserId, role: "admin" };
      const adminFirst = await http(app).get(`/companies/${companyId}/tool-icons`).expect(200);
      expect(catalogSelectCount).toBe(2);
      expect(adminFirst.body.icons).toHaveLength(2);
      expect(adminFirst.headers.etag).not.toBe(memberFirst.headers.etag);

      // Member still only sees public icon and never leaks admin's draft icon.
      currentActor = { userId: memberUserId, role: "member" };
      const memberSecond = await http(app).get(`/companies/${companyId}/tool-icons`).expect(200);
      expect(catalogSelectCount).toBe(2);
      expect(memberSecond.body.icons).toHaveLength(1);

      // Direct service call with different ordering / duplicates hits the same cache entry.
      await listCompanyProviderToolIcons(db, companyId, [draftConn.id, connectionId, draftConn.id]);
      expect(catalogSelectCount).toBe(2);

      // Advancing past 60s TTL expires the entry and re-queries DB.
      nowMs += 61_000;
      await http(app).get(`/companies/${companyId}/tool-icons`).expect(200);
      expect(catalogSelectCount).toBe(3);
    } finally {
      nowSpy.mockRestore();
      selectSpy.mockRestore();
    }
  });
});
