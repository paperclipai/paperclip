import { afterEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import type { Db, toolConnections } from "@paperclipai/db";
import { createConnectionHealth } from "../services/tool-access/catalog/health.js";

vi.mock("../services/chat-channels/configuration-work-notifications.js", () => ({ notifyChatConnectionObservation: vi.fn() }));
vi.mock("../services/plugin-connector-runtime.js", () => ({ assertPluginConnectionWorker: vi.fn(), PLUGIN_CONNECTOR_UNAVAILABLE_CODE: "unavailable" }));
vi.mock("../services/native-provider-catalogs.js", () => ({ nativeProviderCatalogFor: () => null }));
vi.mock("../services/connectors/rest-registry.js", () => ({
  restConnectorFor: (connection: { transport: string }) => connection.transport === "rest_api" ? { name: "Fixture" } : null,
}));
vi.mock("../services/browser-use-client.js", () => ({ isBrowserUseConnection: () => false }));
vi.mock("../services/tool-access/catalog/discovery.js", () => ({ isAgentMailConnection: () => false }));
vi.mock("../services/tool-access/connections/projection.js", () => ({ toConnection: (row: unknown) => row }));
vi.mock("../services/tool-access/connections/setup-policy.js", () => ({ assertSupportedConnection: vi.fn() }));
vi.mock("../services/tool-connection-health-notifications.js", () => ({
  notifyToolConnectionHealth: vi.fn(),
  writeToolConnectionHealthChange: (db: Db, _target: unknown, write: (tx: Db) => unknown) => write(db),
}));

type Endpoint = { status: string; healthMessage: string | null; lastError?: string | null };

function fixture(endpoint?: Endpoint) {
  const connection = {
    id: "connection-1", companyId: "company-1", transport: "chat_sdk", connectionPurpose: "channel",
    config: {}, healthStatus: "error", healthMessage: "Unsupported transport", lastError: "Unsupported transport",
  } as typeof toolConnections.$inferSelect;
  const returning = vi.fn();
  const set = vi.fn((patch: object) => {
    returning.mockResolvedValue([{ ...connection, ...patch }]);
    return { where: vi.fn(() => ({ returning })) };
  });
  const where = vi.fn((_condition: SQL | undefined) => ({ limit: vi.fn().mockResolvedValue(endpoint ? [endpoint] : []) }));
  const db = {
    select: vi.fn(() => ({ from: vi.fn(() => ({ where })) })),
    update: vi.fn(() => ({ set })),
  };
  const discoverTools = vi.fn(), remoteTools = vi.fn(), resolveCredentialHeaders = vi.fn();
  const audit = vi.fn(), ensureRuntimeSlot = vi.fn();
  const dependencies = {
    now: () => new Date(), audit, getConnectionRow: vi.fn().mockResolvedValue(connection),
    discovery: { discoverTools, remoteTools, validateAgentMailConnection: vi.fn(), validateCogneeConnection: vi.fn() },
    setupPolicy: { assertConnectorConnectionSetupEnabled: vi.fn() }, resolveCredentialHeaders,
    vaultGrantForConnection: vi.fn(), refreshManagedGitHubGrantAccess: vi.fn(), ensureRuntimeSlot,
    stdioTemplateId: vi.fn(),
  };
  const service = createConnectionHealth(db as unknown as Db, dependencies as unknown as Parameters<typeof createConnectionHealth>[1]);
  return { service, connection, db, set, where, discoverTools, remoteTools, resolveCredentialHeaders, ensureRuntimeSlot, audit };
}

afterEach(() => vi.unstubAllGlobals());

describe("manual chat connection health", () => {
  it("clears a stale error from an active endpoint without probing tools or the network", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const f = fixture({ status: "active", healthMessage: "Chat connected" });
    const result = await f.service.checkConnectionHealth(f.connection.id);
    expect(result).toMatchObject({ connection: { healthStatus: "ok", healthMessage: "Chat connected", lastError: null }, runtimeSlot: null });
    expect(f.set).toHaveBeenCalledWith(expect.objectContaining({ healthCheckedAt: expect.any(Date), lastHealthAt: expect.any(Date) }));
    expect(f.discoverTools).not.toHaveBeenCalled();
    expect(f.remoteTools).not.toHaveBeenCalled();
    expect(f.resolveCredentialHeaders).not.toHaveBeenCalled();
    expect(f.ensureRuntimeSlot).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    const query = new PgDialect().sqlToQuery(f.where.mock.calls[0]![0]!);
    expect(query.sql).toContain('"chat_endpoints"."company_id"');
    expect(query.sql).toContain('"chat_endpoints"."connection_id"');
    expect(query.params).toEqual(expect.arrayContaining(["company-1", "connection-1"]));
  });

  it.each(["attention", "revoked"])("reports %s from the endpoint", async (status) => {
    const f = fixture({ status, healthMessage: "Reconnect the chat account" });
    const result = await f.service.checkConnectionHealth(f.connection.id);
    expect(result.connection).toMatchObject({ healthStatus: "error", healthMessage: "Reconnect the chat account", lastError: "Reconnect the chat account" });
    expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "tool_connection.health_check", outcome: "failure" }));
  });

  it.each(["attention", "revoked"])("preserves the operator recovery stop for a %s endpoint", async (status) => {
    const f = fixture({ status, healthMessage: "Provider credentials need attention", lastError: "Invalid credentials" });
    f.connection.healthStatus = "failed";
    const result = await f.service.checkConnectionHealth(f.connection.id);
    expect(result.connection.healthStatus).toBe("failed");
    expect(f.set).toHaveBeenCalledWith(expect.objectContaining({ healthStatus: "failed" }));
    expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "failure" }));
  });

  it.each(["degraded", "error"] as const)("keeps an active endpoint outage visible from %s health", async (healthStatus) => {
    const f = fixture({ status: "active", healthMessage: "Discord guild unavailable", lastError: "Guild outage" });
    f.connection.healthStatus = healthStatus;
    const result = await f.service.checkConnectionHealth(f.connection.id);
    expect(result.connection).toMatchObject({ healthStatus: "degraded", healthMessage: "Discord guild unavailable", lastError: "Discord guild unavailable" });
    expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "failure" }));
  });

  it("keeps a failed connection stopped while its active endpoint still has an error", async () => {
    const f = fixture({ status: "active", healthMessage: null, lastError: "Provider unavailable" });
    f.connection.healthStatus = "failed";
    const result = await f.service.checkConnectionHealth(f.connection.id);
    expect(result.connection).toMatchObject({ healthStatus: "failed", lastError: "Provider unavailable" });
  });

  it("clears failed health after the endpoint recovers and clears its error", async () => {
    const f = fixture({ status: "active", healthMessage: "Connected", lastError: null });
    f.connection.healthStatus = "failed";
    const result = await f.service.checkConnectionHealth(f.connection.id);
    expect(result.connection).toMatchObject({ healthStatus: "ok", lastError: null });
  });

  it.each(["paused", "draft", "verifying", "archived"])("leaves health unchanged for %s", async (status) => {
    const f = fixture({ status, healthMessage: "Not ready" });
    expect(await f.service.checkConnectionHealth(f.connection.id)).toEqual({ connection: f.connection, runtimeSlot: null });
    expect(f.db.update).not.toHaveBeenCalled();
    expect(f.audit).not.toHaveBeenCalled();
  });

  it("leaves health unchanged when no endpoint exists", async () => {
    const f = fixture();
    expect(await f.service.checkConnectionHealth(f.connection.id)).toEqual({ connection: f.connection, runtimeSlot: null });
    expect(f.db.update).not.toHaveBeenCalled();
  });

  it("keeps remote MCP health checks live", async () => {
    const f = fixture();
    f.connection.transport = "mcp_remote";
    await f.service.checkConnectionHealth(f.connection.id);
    expect(f.remoteTools).toHaveBeenCalledWith(f.connection, undefined, undefined, undefined, [], { live: true });
    expect(f.set).toHaveBeenCalledWith(expect.objectContaining({ healthStatus: "ok" }));
    expect(f.db.select).not.toHaveBeenCalled();
  });

  it("keeps REST health checks on connector discovery", async () => {
    const f = fixture();
    f.connection.transport = "rest_api";
    await f.service.checkConnectionHealth(f.connection.id);
    expect(f.discoverTools).toHaveBeenCalledWith(f.connection, undefined, undefined);
    expect(f.set).toHaveBeenCalledWith(expect.objectContaining({ healthStatus: "ok", healthMessage: "Fixture API access is connected." }));
    expect(f.db.select).not.toHaveBeenCalled();
  });
});
