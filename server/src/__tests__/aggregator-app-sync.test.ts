import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { eq, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, companyMemberships, connectionGrants, createDb, toolApplications, toolCatalogEntries, toolConnections, toolConnectionAppSnapshots, toolConnectionAppSyncs } from "@paperclipai/db";
import { toolAccessService } from "../services/tool-access.js";
import { createAggregatorAccounts } from "../services/tool-access/catalog/aggregator-accounts.js";
import { createOAuthCredentialStore } from "../services/tool-access/oauth/credential-store.js";
import { secretService } from "../services/secrets.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { errorHandler } from "../middleware/error-handler.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";

const track = vi.fn();
vi.mock("../telemetry.js", () => ({
  getTelemetryClient: () => ({ track, isRegisteredEventName: () => true, hashPrivateRef: (value: string) => value, trackDynamic: vi.fn() }),
}));

// Optional reuse of the explicitly disposable browser-test cluster on hosts with limited PostgreSQL startup resources.
const acceptanceDatabaseUrl = process.env.PAPERCLIP_AGGREGATOR_TEST_DATABASE_URL;
if (acceptanceDatabaseUrl && !["127.0.0.1", "localhost"].includes(new URL(acceptanceDatabaseUrl).hostname)) throw new Error("The acceptance database must be local and disposable");
const support = acceptanceDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Managed-account database tests unavailable: ${support.reason}`);
(support.supported ? describe : describe.skip)("provider-neutral account sync", () => {
  let db: ReturnType<typeof createDb>;
  let connectionString: string;
  let cleanup: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    if (acceptanceDatabaseUrl) { connectionString = acceptanceDatabaseUrl; db = createDb(acceptanceDatabaseUrl); return; }
    const database = await startEmbeddedPostgresTestDatabase("paperclip-aggregator-sync-"); connectionString = database.connectionString; db = createDb(database.connectionString); cleanup = database.cleanup;
  }, 90_000);
  afterAll(async () => { await cleanup?.(); });
  async function fixture(provider: "arcade" | "executor" = "executor") {
    const [company] = await db.insert(companies).values({ name: "Aggregator sync test", issuePrefix: randomUUID().slice(0, 6).toUpperCase() }).returning();
    const userId = randomUUID();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: userId, membershipRole: "admin", status: "active" });
    const [application] = await db.insert(toolApplications).values({ companyId: company.id, applicationKey: randomUUID(), name: provider, type: "mcp_http", metadata: { sourceTemplateKey: provider } }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId: company.id, applicationId: application.id, uid: randomUUID(), name: `${provider} gateway`, transport: "mcp_remote", authKind: "none", credentialPolicy: "shared", status: "active", enabled: true, config: { sourceTemplateKey: provider, url: provider === "arcade" ? "https://api.arcade.dev/mcp/test" : "https://executor.example/mcp", managementUrl: "https://executor.example/team/integrations" } }).returning();
    await db.insert(connectionGrants).values({ companyId: company.id, connectionId: connection.id, kind: "organization", status: "active", isDefault: true });
    const names = provider === "executor" ? ["integrations"] : ["Notion.ListPages"];
    await db.insert(toolCatalogEntries).values(names.map(toolName => ({ companyId: company.id, connectionId: connection.id, name: toolName, toolName, versionHash: "v1", status: "active" as const, riskLevel: "read" as const })));
    let accounts = [{ integration: "notion", owner: "user", connection: "Work", lastHealth: { status: "healthy", checkedAt: Date.now() } }];
    let fail = false;
    let partial = false;
    const calls: { url: string; method: string; name?: string; authorization?: string }[] = [];
    const access = toolAccessService(db, { remoteHttpRequest: async (url, init) => {
      const rpc = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: String(url), method: init.method ?? "GET", name: rpc?.params?.name, authorization: new Headers(init.headers).get("Authorization") ?? undefined });
      if (rpc?.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: names.map(name => ({ name, inputSchema: { type: "object" } })) } });
      if (fail) return new Response("upstream error with private token", { status: 401 });
      if (!rpc) return Response.json({ items: String(url).includes("/v1/tools") ? [{ qualified_name: names[0], toolkit: { name: "Notion" }, requirements: { met: true, authorization: { provider_id: "notion", token_status: "completed" } } }] : [{ id: "arcade-work", provider_id: "notion", user_id: "arcade-user", connection_status: "active", provider_user_info: { email: "Work" } }] });
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: { items: accounts, hasMore: partial, nextOffset: partial ? 0 : null } } });
    } });
    return { company, connection, actor: { actorType: "user" as const, actorId: userId }, access, calls, disconnect: () => { accounts = []; }, fail: () => { fail = true; }, partial: () => { partial = true; } };
  }
  async function sync(f: Awaited<ReturnType<typeof fixture>>) {
    await f.access.syncAggregatorApps(f.connection.id, true, f.actor);
    let result = await f.access.listAggregatorApps(f.connection.id, f.actor);
    await vi.waitFor(async () => { result = await f.access.listAggregatorApps(f.connection.id, f.actor); expect(result.sync.status).not.toBe("syncing"); }, { timeout: 5000 });
    return result;
  }
  it("replays the account migrations without losing observations or weakening company boundaries", async () => {
    const f = await fixture();
    await sync(f);
    const before = await db.select().from(toolConnectionAppSnapshots).where(eq(toolConnectionAppSnapshots.connectionId, f.connection.id));
    for (const name of ["0295_public_captain_cross", "0296_stiff_thaddeus_ross"]) {
      const migration = await readFile(new URL(`../../../packages/db/src/migrations/${name}.sql`, import.meta.url), "utf8");
      for (const statement of migration.split("--> statement-breakpoint")) await db.execute(sql.raw(statement));
    }
    expect(await db.select().from(toolConnectionAppSnapshots).where(eq(toolConnectionAppSnapshots.connectionId, f.connection.id))).toEqual(before);
    const other = await fixture();
    await expect(db.insert(toolConnectionAppSnapshots).values({ companyId: other.company.id, connectionId: f.connection.id,
      userId: other.actor.actorId, credentialKey: "different", toolkit: "notion", status: "connected", accounts: [] })).rejects.toThrow();
  });
  it("imports and reconciles Executor accounts without new executable connections or access grants", async () => {
    const f = await fixture();
    const grants = await db.select().from(connectionGrants).where(eq(connectionGrants.connectionId, f.connection.id));
    expect((await sync(f)).apps[0]).toMatchObject({ provider: "executor", appSlug: "notion", status: "connected" });
    expect(await db.select().from(toolConnections).where(eq(toolConnections.companyId, f.company.id))).toHaveLength(1);
    expect(await db.select().from(connectionGrants).where(eq(connectionGrants.connectionId, f.connection.id))).toEqual(grants);
    f.disconnect();
    expect((await sync(f)).apps.flatMap(app => app.accounts)).toHaveLength(0);
  });
  it.each(["fail", "partial"] as const)("retains stale observations after %s and isolates users, gateways and credential changes", async failure => {
    const f = await fixture(); await sync(f); f[failure]();
    const result = await sync(f);
    expect(result.sync.status).toBe("error");
    expect(result.apps[0].accounts).toHaveLength(1);
    expect(result.apps[0].errorAt).toBeTruthy();
    expect(JSON.stringify(result)).not.toContain("private token");
    expect((await f.access.listAggregatorApps(f.connection.id, { actorType: "user", actorId: randomUUID() })).apps).toHaveLength(0);
    const other = await fixture(); expect((await other.access.listAggregatorApps(other.connection.id, other.actor)).apps).toHaveLength(0);
    await db.update(toolConnections).set({ config: { ...f.connection.config, url: "https://executor.example/rotated" } }).where(eq(toolConnections.id, f.connection.id));
    expect((await f.access.listAggregatorApps(f.connection.id, f.actor)).apps).toHaveLength(0);
  });
  it("never reports a finished failed sync with snapshots read before that failure committed", async () => {
    const f = await fixture(); await sync(f);
    const client = db.$client as unknown as { unsafe: (query: string, params?: unknown[]) => { values: () => Promise<unknown> } };
    const unsafe = client.unsafe;
    let snapshotRead: Promise<unknown> | undefined;
    let failure: Promise<void> | undefined;
    const commitFailure = async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
      await snapshotRead?.catch(() => undefined);
      await unsafe.call(client, `with failed as (update "tool_connection_app_snapshots" set "error_at" = now() where "connection_id" = $1)
        update "tool_connection_app_syncs" set "status" = 'error', "failed" = 1, "updated_at" = now() where "connection_id" = $1`, [f.connection.id]);
    };
    client.unsafe = (query, params) => {
      const run = () => unsafe.call(client, query, params);
      if (/^select\b[\s\S]*\bfrom "tool_connection_app_snapshots"/.test(query)) {
        return { values: () => (snapshotRead = run().values()) };
      }
      if (!failure && /^select\b[\s\S]*\bfrom "tool_connection_app_syncs"/.test(query)) {
        failure = commitFailure();
        return { values: () => failure!.then(() => run().values()) };
      }
      return run();
    };
    let result: Awaited<ReturnType<typeof f.access.listAggregatorApps>>;
    try { result = await f.access.listAggregatorApps(f.connection.id, f.actor); } finally { client.unsafe = unsafe; }
    expect(failure).toBeDefined();
    expect(result.sync.status).toBe("error");
    expect(result.apps[0].errorAt).toBeTruthy();
    expect(result.apps[0].freshness).toBe("stale");
  });
  it("emits app_linked once when a synced account first becomes connected, not on every re-sync", async () => {
    const f = await fixture();
    const linked = () => track.mock.calls.filter(([name]) => name === "connection.app_linked");
    track.mockClear();
    await sync(f);
    await sync(f);
    expect(linked()).toEqual([["connection.app_linked", { provider: "executor", app: "notion" }]]);
    f.disconnect();
    await sync(f);
    expect(linked()).toHaveLength(1);
    expect(JSON.stringify(track.mock.calls)).not.toMatch(/executor\.example|Work/);
  });
  it("reports unsupported Executor inventory without trying arbitrary tools", async () => {
    const f = await fixture(); await sync(f); f.calls.length = 0; await db.update(toolCatalogEntries).set({ status: "disabled" }).where(eq(toolCatalogEntries.connectionId, f.connection.id));
    expect((await f.access.syncAggregatorApps(f.connection.id, true, f.actor)).discovery.availability).toBe("unsupported");
    expect(f.calls).toHaveLength(0);
    expect((await f.access.listAggregatorApps(f.connection.id, f.actor)).apps[0].freshness).toBe("stale");
  });
  it("reuses an existing Arcade API key and secret-backed user header without extra sync setup", async () => {
    const f = await fixture("arcade");
    const key = await secretService(db).create(f.company.id, { name: "Arcade project", provider: "local_encrypted", value: "existing-key" }, { userId: f.actor.actorId });
    const user = await secretService(db).create(f.company.id, { name: "Arcade user", provider: "local_encrypted", value: "arcade-user" }, { userId: f.actor.actorId });
    await db.update(toolConnections).set({ authKind: "api_key", credentialRefs: [
      { name: "authorization", secretId: key.id, placement: "header", key: "Authorization", prefix: "Bearer " },
      { name: "headers.Arcade-User-ID", secretId: user.id, placement: "header", key: "Arcade-User-ID", prefix: "" },
    ], credentialSecretRefs: [
      { secretId: key.id, configPath: "credentials.authorization", versionSelector: "latest" },
      { secretId: user.id, configPath: "headers.Arcade-User-ID", versionSelector: "latest" },
    ] }).where(eq(toolConnections.id, f.connection.id));
    for (const [secretId, configPath] of [[key.id, "credentials.authorization"], [user.id, "headers.Arcade-User-ID"]]) await secretService(db).createBinding({ companyId: f.company.id, secretId, targetType: "tool_connection", targetId: f.connection.id, configPath });
    expect((await f.access.listAggregatorApps(f.connection.id, f.actor)).discovery.availability).toBe("available");
    expect((await sync(f)).apps[0]).toMatchObject({ provider: "arcade", appSlug: "notion" });
    expect(f.calls.filter(call => call.method === "GET").every(call => call.authorization === "Bearer existing-key")).toBe(true);
  });

  it("keeps optional Arcade discovery credentials in the vault, uses them only for discovery, and invalidates rotation", async () => {
    const f = await fixture("arcade");
    expect((await f.access.listAggregatorApps(f.connection.id, f.actor)).discovery.availability).toBe("setup_required");
    await f.access.configureArcadeDiscovery(f.connection.id, { apiKey: "project-discovery-key", userId: "arcade-user" }, f.actor);
    const result = await sync(f);
    expect(result.apps[0]).toMatchObject({ provider: "arcade", appSlug: "notion" });
    const [saved] = await db.select().from(toolConnections).where(eq(toolConnections.id, f.connection.id));
    expect(JSON.stringify(saved)).not.toContain("project-discovery-key");
    expect(saved.credentialSecretRefs).toHaveLength(0);
    expect(f.calls.filter(call => call.method === "POST").every(call => call.authorization !== "Bearer project-discovery-key")).toBe(true);
    expect(f.calls.filter(call => call.method === "GET").every(call => call.authorization === "Bearer project-discovery-key")).toBe(true);
    const metadata = (saved.config.aggregatorDiscovery as Record<string, { secretId: string }>)[f.actor.actorId];
    await secretService(db).rotateCurrentUserSecretValue(f.company.id, f.actor.actorId, metadata.secretId, { value: "rotated-discovery-key" }, { userId: f.actor.actorId });
    expect((await f.access.listAggregatorApps(f.connection.id, f.actor)).apps).toHaveLength(0);
    expect(await db.select().from(toolConnectionAppSnapshots).where(eq(toolConnectionAppSnapshots.connectionId, f.connection.id))).toHaveLength(1);
    expect((await sync(f)).apps[0].accounts).toHaveLength(1);
    expect(f.calls.filter(call => call.method === "GET").at(-1)?.authorization).toBe("Bearer rotated-discovery-key");
  });
  it("rejects optional sync configuration by ordinary members and agents", async () => {
    const f = await fixture("arcade");
    const memberId = randomUUID();
    await db.insert(companyMemberships).values({ companyId: f.company.id, principalType: "user", principalId: memberId, membershipRole: "member", status: "active" });
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.actor = req.headers["x-test-agent"] ? { type: "agent", agentId: randomUUID(), companyId: f.company.id } : { type: "board", userId: memberId, source: "session", isInstanceAdmin: false, companyIds: [f.company.id] }; next(); });
    app.use("/api", toolAccessRoutes(db)); app.use(errorHandler);
    for (const agent of [false, true]) {
      const response = await request(app).put(`/api/tool-connections/${f.connection.id}/aggregator/discovery`).set("x-test-agent", agent ? "yes" : "").send({ apiKey: "not-saved", userId: "arcade-user" });
      expect(response.status).toBe(403);
    }
    const [saved] = await db.select().from(toolConnections).where(eq(toolConnections.id, f.connection.id));
    expect(saved.config.aggregatorDiscovery).toBeUndefined();
  });

  it("enforces company membership and connection-manager access on all generic endpoints", async () => {
    const f = await fixture("arcade");
    const app = express(); app.use(express.json());
    let viewingUser = randomUUID();
    app.use((req, _res, next) => { req.actor = { type: "board", userId: viewingUser, source: "session", isInstanceAdmin: false, companyIds: viewingUser === f.actor.actorId ? [f.company.id] : [] }; next(); });
    app.use("/api", toolAccessRoutes(db)); app.use(errorHandler);
    for (const path of ["/aggregator/apps", "/aggregator/apps/sync", "/aggregator/apps/refresh", "/aggregator/discovery"]) {
      const endpoint = `/api/tool-connections/${f.connection.id}${path}`;
      const response = path.endsWith("discovery") ? await request(app).put(endpoint).send({ apiKey: "no", userId: "no" }) : path.endsWith("apps") ? await request(app).get(endpoint) : await request(app).post(endpoint).send({});
      expect([403, 404]).toContain(response.status);
    }
    viewingUser = f.actor.actorId;
    await request(app).get(`/api/tool-connections/${f.connection.id}/aggregator/apps`).expect(200).expect("Cache-Control", "private, no-store");
  });

  it("computes credential key once, reuses sync row, and bounds tool_catalog_entries lookup in listAggregatorApps", async () => {
    const f = await fixture("executor");
    const secret = await secretService(db).create(
      f.company.id,
      { name: "Executor bearer", provider: "local_encrypted", value: "exec-secret" },
      { userId: f.actor.actorId },
    );
    await db
      .update(toolConnections)
      .set({
        authKind: "api_key",
        credentialSecretRefs: [{ secretId: secret.id, configPath: "credentials.authorization", versionSelector: "latest" }],
      })
      .where(eq(toolConnections.id, f.connection.id));
    await db.insert(toolCatalogEntries).values([
      // Three duplicate rows with a Composio discovery tool_name on an Executor gateway
      // must not crowd out Executor's own `integrations` tool_name under `.limit(3)`.
      {
        companyId: f.company.id,
        connectionId: f.connection.id,
        name: "dup_composio_1",
        toolName: "COMPOSIO_MANAGE_CONNECTIONS",
        versionHash: "v1",
        status: "active" as const,
        riskLevel: "read" as const,
      },
      {
        companyId: f.company.id,
        connectionId: f.connection.id,
        name: "dup_composio_2",
        toolName: "COMPOSIO_MANAGE_CONNECTIONS",
        versionHash: "v1",
        status: "active" as const,
        riskLevel: "read" as const,
      },
      {
        companyId: f.company.id,
        connectionId: f.connection.id,
        name: "dup_composio_3",
        toolName: "COMPOSIO_MANAGE_CONNECTIONS",
        versionHash: "v1",
        status: "active" as const,
        riskLevel: "read" as const,
      },
      ...Array.from({ length: 200 }, (_, idx) => ({
        companyId: f.company.id,
        connectionId: f.connection.id,
        name: `extra_tool_${idx}`,
        toolName: `extra_tool_${idx}`,
        versionHash: "v1",
        status: "active" as const,
        riskLevel: "read" as const,
      })),
    ]);
    await sync(f);

    await db.execute(sql`analyze tool_catalog_entries`);

    const { result, queries } = await captureClientQueries(db, () =>
      f.access.listAggregatorApps(f.connection.id, f.actor),
    );
    expect(result.discovery.availability).toBe("available");
    expect(result.apps[0]).toMatchObject({ provider: "executor", appSlug: "notion", status: "connected" });

    const secretQueries = queries.filter((q) => q.query.includes('"company_secrets"'));
    const syncQueries = queries.filter((q) => q.query.includes('"tool_connection_app_syncs"'));
    const catalogQueries = queries.filter((q) => q.query.includes('"tool_catalog_entries"'));
    expect(secretQueries).toHaveLength(1);
    expect(syncQueries).toHaveLength(1);
    expect(catalogQueries).toHaveLength(1);
    expect(catalogQueries[0]!.query.toLowerCase()).not.toContain("distinct");
    expect(catalogQueries[0]!.query.toLowerCase()).toContain("exists");
    expect(catalogQueries[0]!.query).not.toContain("COMPOSIO_MANAGE_CONNECTIONS");

    const boundedDiscoveryIndexes = new Set([
      "tool_catalog_entries_connection_name_uq",
      "tool_catalog_entries_company_active_tool_name_idx",
    ]);

    const planDb = createDb(connectionString, { maxConnections: 1 });
    try {
      const catalogPlan = await explainGenericPlan(planDb, catalogQueries[0]!);
      const catalogScanNodes = catalogPlan.filter((node) => node.relation === "tool_catalog_entries");
      expect(catalogScanNodes.length).toBeGreaterThan(0);
      expect(catalogScanNodes.every((node) => Boolean(node.index && boundedDiscoveryIndexes.has(node.index)))).toBe(true);
      expect(catalogPlan.some((node) => node.type === "Aggregate" || node.type === "Unique")).toBe(false);
    } finally {
      await planDb.$client.end();
    }

    // HTTP GET /aggregator/apps must not run svc.getConnection's 5 UI annotation queries (e.g. tool_connection_installs)
    // or fetch tool_connections 3-4 times per request.
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: f.actor.actorId,
        source: "session",
        isInstanceAdmin: false,
        companyIds: [f.company.id],
      };
      next();
    });
    app.use("/api", toolAccessRoutes(db));
    app.use(errorHandler);

    const routeCapture = await captureClientQueries(db, () =>
      request(app).get(`/api/tool-connections/${f.connection.id}/aggregator/apps`).expect(200),
    );
    expect(routeCapture.result.body.discovery.availability).toBe("available");
    const installQueries = routeCapture.queries.filter((q) => q.query.includes('"tool_connection_installs"'));
    const connectionQueries = routeCapture.queries.filter((q) => q.query.includes('"tool_connections"'));
    expect(installQueries).toHaveLength(0);
    // managementGuard performs 2 authz lookups; composioAppManager + listAggregatorApps share 1 row lookup (down from 3 + 5 annotation queries).
    expect(connectionQueries.length).toBeLessThanOrEqual(3);

    // Even when the discovery tool is disabled/missing on a 200+ tool gateway, every catalog probe stays bounded on tool_catalog_entries_connection_name_uq.
    await db
      .update(toolCatalogEntries)
      .set({ status: "disabled" })
      .where(eq(toolCatalogEntries.connectionId, f.connection.id));
    const missCapture = await captureClientQueries(db, () =>
      f.access.listAggregatorApps(f.connection.id, f.actor),
    );
    expect(missCapture.result.discovery.availability).toBe("unsupported");
    const missCatalogQuery = missCapture.queries.find((q) => q.query.includes('"tool_catalog_entries"'));
    expect(missCatalogQuery).toBeDefined();
    const missPlanDb = createDb(connectionString, { maxConnections: 1 });
    try {
      const missPlan = await explainGenericPlan(missPlanDb, missCatalogQuery!);
      const missScans = missPlan.filter((node) => node.relation === "tool_catalog_entries");
      expect(missScans.length).toBeGreaterThan(0);
      expect(missScans.every((node) => Boolean(node.index && boundedDiscoveryIndexes.has(node.index)))).toBe(true);
    } finally {
      await missPlanDb.$client.end();
    }
  });

  it("fast-paths fresh and active Composio syncs without opening the MCP gateway or double-reading, and opens the gateway in the background on stale/forced syncs", async () => {
    const [company] = await db.insert(companies).values({ name: "Composio fast-path test", issuePrefix: randomUUID().slice(0, 6).toUpperCase() }).returning();
    const userId = randomUUID();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: userId, membershipRole: "admin", status: "active" });
    const [application] = await db.insert(toolApplications).values({ companyId: company.id, applicationKey: randomUUID(), name: "composio", type: "mcp_http", metadata: { sourceTemplateKey: "composio" } }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: company.id,
      applicationId: application.id,
      uid: randomUUID(),
      name: "Composio gateway",
      transport: "mcp_remote",
      authKind: "none",
      credentialPolicy: "shared",
      status: "active",
      enabled: true,
      config: { sourceTemplateKey: "composio", url: "https://composio.example/mcp", mcpSessionRequired: true },
    }).returning();
    await db.insert(connectionGrants).values({ companyId: company.id, connectionId: connection.id, kind: "organization", status: "active", isDefault: true });
    await db.insert(toolCatalogEntries).values({
      companyId: company.id,
      connectionId: connection.id,
      name: "COMPOSIO_MANAGE_CONNECTIONS",
      toolName: "COMPOSIO_MANAGE_CONNECTIONS",
      versionHash: "v1",
      status: "active",
      riskLevel: "read",
    });

    const actor = { actorType: "user" as const, actorId: userId };
    const mcpCalls: { method: string }[] = [];
    let releaseInit: (() => void) | null = null;
    let initGate: Promise<void> | null = null;
    let failInit = false;

    const access = toolAccessService(db, {
      composioAppToolkits: ["github"],
      remoteHttpRequest: async (_url, init) => {
        const rpc = init.body ? JSON.parse(String(init.body)) : undefined;
        mcpCalls.push({ method: String(rpc?.method ?? "unknown") });
        if (rpc?.method === "initialize") {
          if (initGate) await initGate;
          if (failInit) return new Response("gateway unavailable", { status: 503 });
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2024-11-05" } }), {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "sess-composio-1" },
          });
        }
        if (rpc?.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            content: [{
              type: "text",
              text: JSON.stringify({
                results: {
                  github: {
                    toolkit: "github",
                    status: "active",
                    active_connection: true,
                    accounts: [{ id: "acct-gh-1", status: "ACTIVE", alias: "octocat" }],
                  },
                },
              }),
            }],
          },
        });
      },
    });

    // 1. Cold sync must NOT block POST /aggregator/apps/sync on the MCP initialize handshake.
    initGate = new Promise<void>((resolve) => { releaseInit = resolve; });
    let guardTimer: ReturnType<typeof setTimeout> | undefined;
    const coldResult = await Promise.race([
      access.syncAggregatorApps(connection.id, false, actor),
      new Promise<"timed_out">((resolve) => { guardTimer = setTimeout(() => resolve("timed_out"), 750); }),
    ]).finally(() => {
      if (guardTimer) clearTimeout(guardTimer);
    });
    expect(coldResult).not.toBe("timed_out");
    if (coldResult === "timed_out") throw new Error("syncAggregatorApps blocked on openComposioGateway");
    expect(coldResult.sync.status).toBe("syncing");

    // 2. While the syncing lease is active, both non-forced and forced calls return immediately with zero extra MCP calls.
    const callsWhileSyncing = mcpCalls.length;
    const activeSyncCapture = await captureClientQueries(db, () =>
      access.syncAggregatorApps(connection.id, false, actor),
    );
    expect(activeSyncCapture.result.sync.status).toBe("syncing");
    expect(mcpCalls.length).toBe(callsWhileSyncing);
    expect(activeSyncCapture.queries.filter((q) => q.query.includes('"tool_connection_app_syncs"'))).toHaveLength(1);

    // Release MCP initialize and wait for the background job to finish.
    releaseInit!();
    initGate = null;
    await vi.waitFor(async () => {
      const current = await access.listAggregatorApps(connection.id, actor);
      expect(current.sync.status).toBe("ready");
      expect(current.apps[0]).toMatchObject({ provider: "composio", toolkit: "github", status: "connected" });
    }, { timeout: 5000 });

    // 3. Fresh ready sync (force: false) returns immediately with zero MCP calls and single DB read.
    mcpCalls.length = 0;
    const freshCapture = await captureClientQueries(db, () =>
      access.syncAggregatorApps(connection.id, false, actor),
    );
    expect(freshCapture.result.sync.status).toBe("ready");
    expect(freshCapture.result.apps[0]).toMatchObject({ provider: "composio", toolkit: "github", status: "connected" });
    expect(mcpCalls).toHaveLength(0);
    expect(freshCapture.queries.filter((q) => q.query.includes('"tool_connection_app_syncs"'))).toHaveLength(1);
    expect(freshCapture.queries.filter((q) => q.query.includes('"tool_connections"'))).toHaveLength(1);

    // 4. Sync whose background openComposioGateway fails during MCP initialize records status="error" cleanly without leaving a stuck lease.
    const failingUserId = randomUUID();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: failingUserId, membershipRole: "admin", status: "active" });
    const failingActor = { actorType: "user" as const, actorId: failingUserId };
    failInit = true;
    const failedStart = await access.syncAggregatorApps(connection.id, true, failingActor);
    expect(failedStart.sync.status).toBe("syncing");
    await vi.waitFor(async () => {
      const current = await access.listAggregatorApps(connection.id, failingActor);
      expect(current.sync.status).toBe("error");
    }, { timeout: 5000 });
  });

  it("fast-paths fresh non-Composio aggregator syncs without resolving credentials or double-reading", async () => {
    const f = await fixture("executor");
    const secret = await secretService(db).create(
      f.company.id,
      { name: "Executor token", provider: "local_encrypted", value: "exec-fastpath-token" },
      { userId: f.actor.actorId },
    );
    await db
      .update(toolConnections)
      .set({
        authKind: "api_key",
        credentialRefs: [{ name: "authorization", secretId: secret.id, placement: "header", key: "Authorization", prefix: "Bearer " }],
        credentialSecretRefs: [{ secretId: secret.id, configPath: "credentials.authorization", versionSelector: "latest" }],
      })
      .where(eq(toolConnections.id, f.connection.id));
    await secretService(db).createBinding({
      companyId: f.company.id,
      secretId: secret.id,
      targetType: "tool_connection",
      targetId: f.connection.id,
      configPath: "credentials.authorization",
    });

    await sync(f);
    f.calls.length = 0;

    const freshCapture = await captureClientQueries(db, () =>
      f.access.syncAggregatorApps(f.connection.id, false, f.actor),
    );
    expect(freshCapture.result.sync.status).toBe("ready");
    expect(freshCapture.result.apps[0]).toMatchObject({ provider: "executor", appSlug: "notion", status: "connected" });
    expect(f.calls).toHaveLength(0);
    expect(freshCapture.queries.filter((q) => q.query.includes('"tool_connection_app_syncs"'))).toHaveLength(1);
    expect(freshCapture.queries.filter((q) => q.query.includes('"tool_connections"'))).toHaveLength(1);
    expect(freshCapture.queries.filter((q) => q.query.includes('"company_secret_versions"'))).toHaveLength(0);
  });

  it("transfers the Composio sync lease cleanly when background gateway opening refreshes an expired OAuth token", async () => {
    const [company] = await db.insert(companies).values({ name: "Composio OAuth refresh test", issuePrefix: randomUUID().slice(0, 6).toUpperCase() }).returning();
    const userId = randomUUID();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: userId, membershipRole: "admin", status: "active" });
    const [application] = await db.insert(toolApplications).values({ companyId: company.id, applicationKey: randomUUID(), name: "composio", type: "mcp_http", metadata: { sourceTemplateKey: "composio" } }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: company.id,
      applicationId: application.id,
      uid: randomUUID(),
      name: "Composio OAuth gateway",
      transport: "mcp_remote",
      authKind: "oauth",
      credentialPolicy: "shared",
      status: "active",
      enabled: true,
      credentialRefs: [],
      credentialSecretRefs: [],
      credentialDestinations: { endpoint: "https://composio.example", tokenEndpoint: "https://composio.example" },
      config: {
        sourceTemplateKey: "composio",
        url: "https://composio.example/mcp",
        oauth: {
          provider: "composio",
          clientId: "composio-client",
          clientRegistrationSource: "cimd",
          tokenUrl: "https://composio.example/token",
        },
      },
    }).returning();
    const oauthStore = createOAuthCredentialStore(db, secretService(db));
    const accessRef = await oauthStore.createOrRotateOAuthSecret({
      companyId: company.id,
      connection,
      configPath: "oauth.access_token",
      label: "Composio access token",
      value: "expired-access-token",
    });
    const refreshRef = await oauthStore.createOrRotateOAuthSecret({
      companyId: company.id,
      connection,
      configPath: "oauth.refresh_token",
      label: "Composio refresh token",
      value: "valid-refresh-token",
    });
    const credentialSecretRefs = [accessRef, refreshRef];
    await db.update(toolConnections).set({
      credentialSecretRefs,
    }).where(eq(toolConnections.id, connection.id));
    await oauthStore.syncCredentialBindings(connection, credentialSecretRefs);
    await db.insert(connectionGrants).values({
      companyId: company.id,
      connectionId: connection.id,
      kind: "organization",
      status: "active",
      isDefault: true,
      credentialSecretRefs,
      providerTenant: { oauth: { accessTokenExpiresAt: new Date(Date.now() - 60_000).toISOString(), scopes: [] } },
    });
    await db.insert(toolCatalogEntries).values({
      companyId: company.id,
      connectionId: connection.id,
      name: "COMPOSIO_MANAGE_CONNECTIONS",
      toolName: "COMPOSIO_MANAGE_CONNECTIONS",
      versionHash: "v1",
      status: "active",
      riskLevel: "read",
    });

    const actor = { actorType: "user" as const, actorId: userId };
    let tokenRefreshed = false;
    const mcpAuthHeaders: string[] = [];
    const access = toolAccessService(db, {
      composioAppToolkits: ["github"],
      remoteHttpRequest: async (url, init) => {
        if (String(url) === "https://composio.example/token") {
          tokenRefreshed = true;
          return Response.json({
            access_token: "fresh-access-token",
            refresh_token: "rotated-refresh-token",
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        mcpAuthHeaders.push(new Headers(init.headers).get("Authorization") ?? "");
        const rpc = init.body ? JSON.parse(String(init.body)) : undefined;
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            content: [{
              type: "text",
              text: JSON.stringify({
                results: {
                  github: {
                    toolkit: "github",
                    status: "active",
                    active_connection: true,
                    accounts: [{ id: "acct-oauth-1", status: "ACTIVE", alias: "refreshed-user" }],
                  },
                },
              }),
            }],
          },
        });
      },
    });

    const started = await access.syncAggregatorApps(connection.id, false, actor);
    expect(started.sync.status).toBe("syncing");

    await vi.waitFor(async () => {
      const current = await access.listAggregatorApps(connection.id, actor);
      expect(current.sync.status).toBe("ready");
      expect(current.apps[0]).toMatchObject({ provider: "composio", toolkit: "github", status: "connected" });
    }, { timeout: 5000 });

    expect(tokenRefreshed).toBe(true);
    expect(mcpAuthHeaders).toContain("Bearer fresh-access-token");
    const syncRows = await db.select().from(toolConnectionAppSyncs).where(eq(toolConnectionAppSyncs.connectionId, connection.id));
    expect(syncRows).toHaveLength(1);
    expect(syncRows[0]?.status).toBe("ready");
  });

  it("reads Arcade vault grant only once during listAggregatorApps and runs discovery probe concurrently with app sync load", async () => {
    const f = await fixture("arcade");
    await db
      .update(toolConnections)
      .set({ authKind: "oauth", credentialPolicy: "shared" })
      .where(eq(toolConnections.id, f.connection.id));

    const capture = await captureClientQueries(db, () =>
      f.access.listAggregatorApps(f.connection.id, f.actor),
    );
    expect(capture.result.discovery.availability).toBe("setup_required");
    // One vaultGrantForConnection call checks user grant then organization grant (2 queries total, down from 4).
    const grantQueries = capture.queries.filter((q) => q.query.includes('"connection_grants"'));
    expect(grantQueries).toHaveLength(2);

    // Also prove Arcade OAuth calls vaultGrantForConnection exactly once (reused by aggregatorDiscoveryState)
    const arcadeVaultSpy = vi.fn(async () => null);
    const fakeArcadeSelect = () => ({
      from: () => ({
        where: () => {
          const promise = Promise.resolve([]);
          return Object.assign(promise, { orderBy: () => promise });
        },
      }),
    });
    const arcadeAccounts = createAggregatorAccounts(
      { select: fakeArcadeSelect, execute: vi.fn(async () => []) } as unknown as ReturnType<typeof createDb>,
      {
        options: {},
        secrets: {} as never,
        audit: vi.fn() as never,
        credentials: {
          vaultGrantForConnection: arcadeVaultSpy,
          resolveCredentialHeaders: vi.fn() as never,
          resolvedRemoteEndpoint: vi.fn() as never,
        } as never,
        getConnectionRow: vi.fn() as never,
        requestRemoteHttpEndpoint: vi.fn() as never,
        remoteTools: vi.fn() as never,
      },
    );
    const arcadeConn = {
      id: "conn-arcade-1",
      companyId: "company-1",
      transport: "mcp_remote",
      authKind: "oauth",
      credentialPolicy: "shared",
      status: "active",
      enabled: true,
      credentialSecretRefs: [],
      config: { sourceTemplateKey: "arcade", url: "https://api.arcade.dev/mcp/test" },
    } as unknown as typeof toolConnections.$inferSelect;
    await arcadeAccounts.listAggregatorApps(arcadeConn, { actorType: "user", actorId: "user-1" });
    expect(arcadeVaultSpy).toHaveBeenCalledTimes(1);

    // Prove hasActiveDiscoveryTool runs concurrently with loadComposioAppsAndSync (without waiting for vaultGrantForConnection)
    let releaseGrant!: () => void;
    const grantGate = new Promise<void>((resolve) => { releaseGrant = resolve; });
    let discoveryExecutedWhileGrantPending = false;
    let grantResolved = false;

    const fakeSelect = () => ({
      from: () => ({
        where: () => {
          const promise = Promise.resolve([]);
          return Object.assign(promise, { orderBy: () => promise });
        },
      }),
    });
    const fakeDb = {
      select: fakeSelect,
      execute: vi.fn(async () => {
        if (!grantResolved) {
          discoveryExecutedWhileGrantPending = true;
          releaseGrant();
        }
        return [{ hasDiscoveryTool: true }];
      }),
    } as unknown as ReturnType<typeof createDb>;

    const fakeConnection = {
      id: "conn-1",
      companyId: "company-1",
      transport: "mcp_remote",
      authKind: "oauth",
      credentialPolicy: "shared",
      status: "active",
      enabled: true,
      credentialSecretRefs: [],
      config: { sourceTemplateKey: "composio", url: "https://composio.example/mcp" },
    } as unknown as typeof toolConnections.$inferSelect;

    const accounts = createAggregatorAccounts(fakeDb, {
      options: {},
      secrets: {} as never,
      audit: vi.fn() as never,
      credentials: {
        vaultGrantForConnection: vi.fn(async () => {
          await grantGate;
          grantResolved = true;
          return null;
        }),
        resolveCredentialHeaders: vi.fn() as never,
        resolvedRemoteEndpoint: vi.fn() as never,
      } as never,
      getConnectionRow: vi.fn(async () => fakeConnection),
      requestRemoteHttpEndpoint: vi.fn() as never,
      remoteTools: vi.fn() as never,
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const raceResult = await Promise.race([
      accounts.listAggregatorApps(fakeConnection, { actorType: "user", actorId: "user-1" }),
      new Promise<"timed_out">((resolve) => {
        timer = setTimeout(() => {
          releaseGrant();
          resolve("timed_out");
        }, 500);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });

    expect(raceResult).not.toBe("timed_out");
    expect(discoveryExecutedWhileGrantPending).toBe(true);
  });
});
