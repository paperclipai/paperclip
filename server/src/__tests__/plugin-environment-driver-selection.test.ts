import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { createDb, companies, environmentLeases, plugins, sandboxCreationOperations } from "@paperclipai/db";
import type { PaperclipPluginManifestV1, PluginEnvironmentDriverDeclaration } from "@paperclipai/shared";
import { handoverSupersededSandboxProviderState } from "../services/bundled-plugins.js";
import { pluginRegistryService } from "../services/plugin-registry.js";
import {
  resolvePluginSandboxProviderConfigSchema,
  resolvePluginSandboxProviderDriverById,
  resolvePluginSandboxProviderDriverByKey,
} from "../services/plugin-environment-driver.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("sandbox-provider plugin selection", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const key = "fixture-provider";
  const ids = Array.from({ length: 6 }, () => randomUUID());
  const driver = (driverKey: string, kind: PluginEnvironmentDriverDeclaration["kind"] = "sandbox_provider") => ({
    driverKey, kind, displayName: driverKey, configSchema: { type: "object" },
  });
  const manifest = (id: string, environmentDrivers: PluginEnvironmentDriverDeclaration[]): PaperclipPluginManifestV1 => ({
    id: `test.selection.${id}`, apiVersion: 1, version: "1.0.0", displayName: "Selection fixture",
    description: "Fixture", author: "Test", categories: ["automation"],
    capabilities: ["environment.drivers.register"], entrypoints: { worker: "worker.js" }, environmentDrivers,
  });
  const largeDriver = { ...driver("other-provider"), configSchema: { type: "object", description: randomBytes(64 * 1024).toString("hex") } };

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-provider-selection-");
    db = createDb(temporary.connectionString);
  }, 60_000);
  beforeEach(async () => {
    await db.delete(plugins);
    await db.insert(plugins).values(ids.map((id, index) => ({
      id, pluginKey: `test.selection.${id}`, packageName: "@test/selection", version: "1.0.0",
      installOrder: index, status: index === 1 ? "disabled" as const : "ready" as const,
      manifestJson: manifest(id, index === 0 ? [driver(key, "environment_driver"), largeDriver]
        : index < 4 ? [driver(key)] : index === 4 ? [largeDriver] : []),
    })));
  });
  afterAll(async () => { await temporary?.cleanup(); });

  it("keeps the unfiltered catalog and filters matching declarations in install order", async () => {
    const registry = pluginRegistryService(db);
    expect((await registry.list()).map(plugin => plugin.id)).toEqual(ids);
    const selected = await registry.list({ sandboxProviderDriverKey: key });
    expect(selected.map(plugin => plugin.id)).toEqual(ids.slice(1, 4));
    expect(selected[0].status).toBe("disabled");
    expect(selected.every(plugin => plugin.manifestJson.environmentDrivers?.some(
      entry => entry.driverKey === key && entry.kind === "sandbox_provider",
    ))).toBe(true);
    expect(await registry.list({ sandboxProviderDriverKey: "unknown-provider" })).toEqual([]);
  });

  it("filters the actual resolver query before large unrelated manifests cross the DB boundary and prefers ready rows", async () => {
    const statements: string[] = [];
    const recorded = drizzle(db.$client, {
      schema: db._.fullSchema,
      logger: { logQuery: query => statements.push(query) },
    }) as typeof db;
    const selected = await resolvePluginSandboxProviderDriverByKey({ db: recorded, driverKey: key });
    expect(selected?.plugin.id).toBe(ids[2]);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('where "plugins"."manifest_json" @>');
    expect(statements[0]).toContain('order by "plugins"."install_order" asc');
  });

  it("keeps readiness and worker selection after the database filter", async () => {
    const isRunning = vi.fn((id: string) => id === ids[3]);
    const workerManager = { isRunning } as unknown as PluginWorkerManager;
    const selected = await resolvePluginSandboxProviderDriverByKey({ db, driverKey: key, workerManager, requireRunning: true });
    expect(selected?.plugin.id).toBe(ids[3]);
    expect(isRunning.mock.calls.map(([id]) => id)).toEqual([ids[2], ids[3]]);
    expect(await resolvePluginSandboxProviderDriverByKey({ db, driverKey: key, requireRunning: true })).toBeNull();
  });

  it("reads changed status and declarations on the next lookup", async () => {
    const workerManager = { isRunning: () => true } as unknown as PluginWorkerManager;
    const resolve = () => resolvePluginSandboxProviderDriverByKey({ db, driverKey: key, workerManager, requireRunning: true });
    expect((await resolve())?.plugin.id).toBe(ids[2]);
    await db.update(plugins).set({ status: "disabled" }).where(eq(plugins.id, ids[2]));
    expect((await resolve())?.plugin.id).toBe(ids[3]);
    await db.update(plugins).set({ manifestJson: manifest(ids[3], [driver("replacement-provider")]) }).where(eq(plugins.id, ids[3]));
    expect(await resolve()).toBeNull();
  });

  it("binds unusual driver keys as JSON values", async () => {
    const unusual = "provider-\"quoted' OR true --";
    await db.update(plugins).set({ manifestJson: manifest(ids[4], [driver(unusual)]) }).where(eq(plugins.id, ids[4]));
    expect((await pluginRegistryService(db).list({ sandboxProviderDriverKey: unusual })).map(plugin => plugin.id)).toEqual([ids[4]]);
    expect((await resolvePluginSandboxProviderDriverByKey({ db, driverKey: unusual }))?.plugin.id).toBe(ids[4]);
  });

  it("skips retired uninstalled rows, invalidates schema cache immediately on status switch, and hands over saved leases", async () => {
    const registry = pluginRegistryService(db);
    await db.update(plugins).set({
      manifestJson: manifest(ids[2], [{
        ...driver(key),
        configSchema: { type: "object", properties: { firstSecret: { type: "string", format: "secret-ref" } } },
      }]),
    }).where(eq(plugins.id, ids[2]));
    await db.update(plugins).set({
      manifestJson: manifest(ids[3], [{
        ...driver(key),
        configSchema: { type: "object", properties: { secondSecret: { type: "string", format: "secret-ref" } } },
      }]),
    }).where(eq(plugins.id, ids[3]));
    await registry.updateStatus(ids[2], { status: "ready", lastError: null });

    // Prime the 5s schema cache with ids[2] ("ready").
    expect(await resolvePluginSandboxProviderConfigSchema({ db, driverKey: key })).toEqual({
      type: "object",
      properties: { firstSecret: { type: "string", format: "secret-ref" } },
    });
    expect((await resolvePluginSandboxProviderDriverByKey({ db, driverKey: key }))?.plugin.id).toBe(ids[2]);

    // Switching ids[2] to "disabled" within the 5s reuse window invalidates the cached schema immediately.
    await registry.updateStatus(ids[2], { status: "disabled", lastError: null });
    expect((await resolvePluginSandboxProviderDriverByKey({ db, driverKey: key }))?.plugin.id).toBe(ids[3]);
    expect(await resolvePluginSandboxProviderConfigSchema({ db, driverKey: key })).toEqual({
      type: "object",
      properties: { secondSecret: { type: "string", format: "secret-ref" } },
    });

    // Hand over an existing saved lease and pending creation operation from retired ids[1] to active ids[3] before retiring ids[1].
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Handover Co", issuePrefix: "HND" });
    const leaseId = randomUUID();
    await db.insert(environmentLeases).values({
      id: leaseId,
      companyId,
      status: "active",
      leasePolicy: "reuse_by_environment",
      provider: key,
      providerLeaseId: "pc-agent-handover",
      metadata: {
        driver: "sandbox",
        provider: key,
        pluginId: ids[1],
        pluginKey: `test.selection.${ids[1]}`,
        sandboxProviderPlugin: true,
      },
    });
    const opId = randomUUID();
    await db.insert(sandboxCreationOperations).values({
      id: opId,
      companyId,
      originalEnvironmentId: randomUUID(),
      runId: randomUUID(),
      provider: key,
      pluginId: ids[1],
      driverKey: key,
      state: "pending",
      config: {},
      metadata: { pluginId: ids[1], pluginKey: `test.selection.${ids[1]}` },
      nextAttemptAt: new Date(),
    });

    const handover = await handoverSupersededSandboxProviderState(db, {
      driverKey: key,
      fromPluginId: ids[1],
      fromPluginKey: `test.selection.${ids[1]}`,
      toPluginId: ids[3],
      toPluginKey: `test.selection.${ids[3]}`,
    });
    expect(handover).toEqual({ leasesUpdated: 1, creationOperationsUpdated: 1 });
    await registry.updateStatus(ids[1], { status: "uninstalled", lastError: null });
    await registry.updateStatus(ids[3], { status: "disabled", lastError: null });

    // Even when all remaining installed rows (ids[2], ids[3]) are disabled, uninstalled ids[1] is skipped.
    expect((await resolvePluginSandboxProviderDriverByKey({ db, driverKey: key }))?.plugin.id).toBe(ids[2]);

    // Saved lease now resolves cleanly to the active replacement plugin via resolvePluginSandboxProviderDriverById.
    await registry.updateStatus(ids[3], { status: "ready", lastError: null });
    const [updatedLease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
    expect(updatedLease?.metadata).toMatchObject({
      pluginId: ids[3],
      pluginKey: `test.selection.${ids[3]}`,
    });
    const pinned = await resolvePluginSandboxProviderDriverById({
      db,
      pluginId: String(updatedLease?.metadata?.pluginId),
      driverKey: key,
    });
    expect(pinned?.plugin?.id).toBe(ids[3]);
    expect(pinned?.plugin?.status).toBe("ready");
  });
});
