import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { createDb, companies, environmentLeases, environments, plugins, sandboxCreationOperations } from "@paperclipai/db";
import type { Environment, EnvironmentLease, PaperclipPluginManifestV1, PluginEnvironmentDriverDeclaration } from "@paperclipai/shared";
import { handoverSupersededSandboxProviderState } from "../services/bundled-plugins.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { environmentService } from "../services/environments.js";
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

  it("filters the actual resolver query before large unrelated manifests cross the DB boundary", async () => {
    const statements: string[] = [];
    const recorded = drizzle(db.$client, {
      schema: db._.fullSchema,
      logger: { logQuery: query => statements.push(query) },
    }) as typeof db;
    const selected = await resolvePluginSandboxProviderDriverByKey({ db: recorded, driverKey: key });
    expect(selected?.plugin.id).toBe(ids[1]);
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

  it("skips retired uninstalled rows in lockstep across driver and schema lookups and hands over saved and in-flight leases", async () => {
    const registry = pluginRegistryService(db);
    await db.update(plugins).set({
      pluginKey: "paperclip.azure-foundry-sandbox-provider",
      manifestJson: {
        ...manifest(ids[1], [{
          ...driver("azure-foundry"),
          configSchema: { type: "object", properties: { legacySecret: { type: "string", format: "secret-ref" } } },
        }]),
        id: "paperclip.azure-foundry-sandbox-provider",
      },
    }).where(eq(plugins.id, ids[1]));
    await db.update(plugins).set({
      pluginKey: "paperclip-cloud.plugin-byoc",
      manifestJson: {
        ...manifest(ids[2], [{
          ...driver("azure-foundry"),
          configSchema: { type: "object", properties: { byocSecret: { type: "string", format: "secret-ref" } } },
        }]),
        id: "paperclip-cloud.plugin-byoc",
      },
    }).where(eq(plugins.id, ids[2]));

    // Prime the 5s schema cache while legacy ids[1] is still installed.
    expect(await resolvePluginSandboxProviderConfigSchema({ db, driverKey: "azure-foundry" })).toEqual({
      type: "object",
      properties: { legacySecret: { type: "string", format: "secret-ref" } },
    });
    expect((await resolvePluginSandboxProviderDriverByKey({ db, driverKey: "azure-foundry" }))?.plugin.id).toBe(ids[1]);

    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Handover Co", issuePrefix: "HND" });
    const [env] = await db.insert(environments).values({
      name: "Azure Foundry Computer",
      driver: "sandbox",
      status: "active",
      config: { provider: "azure-foundry", mode: "computer" },
    }).returning();

    // Before the legacy row is retired (while both rows coexist), a legacy lease write preserves the original provider identity.
    const preRetirementLease = await environmentService(db).acquireLease({
      companyId,
      environmentId: env!.id,
      provider: "azure-foundry",
      providerLeaseId: "pc-agent-pre-retire",
      metadata: {
        driver: "sandbox",
        provider: "azure-foundry",
        pluginId: ids[1],
        pluginKey: "paperclip.azure-foundry-sandbox-provider",
        sandboxProviderPlugin: true,
      },
    });
    expect(preRetirementLease.metadata).toMatchObject({
      pluginId: ids[1],
      pluginKey: "paperclip.azure-foundry-sandbox-provider",
    });

    // 1. Existing saved lease acquired before rolling upgrade.
    const savedLeaseId = randomUUID();
    await db.insert(environmentLeases).values({
      id: savedLeaseId,
      companyId,
      environmentId: env!.id,
      status: "active",
      leasePolicy: "reuse_by_environment",
      provider: "azure-foundry",
      providerLeaseId: "pc-agent-saved",
      metadata: {
        driver: "sandbox",
        provider: "azure-foundry",
        pluginId: ids[1],
        pluginKey: "paperclip.azure-foundry-sandbox-provider",
        sandboxProviderPlugin: true,
      },
    });

    // 2. In-flight creation operation started on an old replica before handover, finishing acquireLease AFTER handover.
    const opId = randomUUID();
    await db.insert(sandboxCreationOperations).values({
      id: opId,
      companyId,
      environmentId: env!.id,
      originalEnvironmentId: env!.id,
      runId: randomUUID(),
      provider: "azure-foundry",
      pluginId: ids[1],
      driverKey: "azure-foundry",
      state: "pending",
      config: { provider: "azure-foundry" },
      metadata: { pluginId: ids[1], pluginKey: "paperclip.azure-foundry-sandbox-provider", sandboxProviderPlugin: true },
      nextAttemptAt: new Date(),
    });

    const handover = await handoverSupersededSandboxProviderState(db, {
      driverKey: "azure-foundry",
      fromPluginId: ids[1],
      fromPluginKey: "paperclip.azure-foundry-sandbox-provider",
      toPluginId: ids[2],
      toPluginKey: "paperclip-cloud.plugin-byoc",
    });
    expect(handover).toEqual({ leasesUpdated: 2, creationOperationsUpdated: 1 });
    await registry.updateStatus(ids[1], { status: "uninstalled", lastError: null });

    // Within the 5s reuse window, retiring ids[1] invalidates the schema cache immediately so both driver & schema pick ids[2].
    expect((await resolvePluginSandboxProviderDriverByKey({ db, driverKey: "azure-foundry" }))?.plugin.id).toBe(ids[2]);
    expect(await resolvePluginSandboxProviderConfigSchema({ db, driverKey: "azure-foundry" })).toEqual({
      type: "object",
      properties: { byocSecret: { type: "string", format: "secret-ref" } },
    });

    // In-flight acquisition finishing AFTER handover writes the handed-over replacement pluginId onto the new lease.
    const postHandoverLease = await environmentService(db).acquireLease({
      companyId,
      environmentId: env!.id,
      creationOperationId: opId,
      provider: "azure-foundry",
      providerLeaseId: "pc-agent-inflight",
      metadata: {
        driver: "sandbox",
        provider: "azure-foundry",
        pluginId: ids[1],
        pluginKey: "paperclip.azure-foundry-sandbox-provider",
        sandboxProviderPlugin: true,
      },
    });
    expect(postHandoverLease.metadata).toMatchObject({
      pluginId: ids[2],
      pluginKey: "paperclip-cloud.plugin-byoc",
    });

    // Direct lease write without a pending creation operation (e.g. a late acquire finishing after handover) also rewrites the retired plugin identity.
    const lateDirectLease = await environmentService(db).acquireLease({
      companyId,
      environmentId: env!.id,
      provider: "azure-foundry",
      providerLeaseId: "pc-agent-late-direct",
      metadata: {
        driver: "sandbox",
        provider: "azure-foundry",
        pluginId: ids[1],
        pluginKey: "paperclip.azure-foundry-sandbox-provider",
        sandboxProviderPlugin: true,
      },
    });
    expect(lateDirectLease.metadata).toMatchObject({
      pluginId: ids[2],
      pluginKey: "paperclip-cloud.plugin-byoc",
    });

    // Even if an un-upgraded replica wrote a lease still carrying the retired pluginId, resumeRunLease dispatches through the active replacement worker.
    const [rawLegacyLease] = await db.insert(environmentLeases).values({
      id: randomUUID(),
      companyId,
      environmentId: env!.id,
      status: "active",
      leasePolicy: "reuse_by_environment",
      provider: "azure-foundry",
      providerLeaseId: "pc-agent-raw-legacy",
      metadata: {
        driver: "sandbox",
        provider: "azure-foundry",
        pluginId: ids[1],
        pluginKey: "paperclip.azure-foundry-sandbox-provider",
        sandboxProviderPlugin: true,
      },
    }).returning();

    const workerCall = vi.fn(async (_id: string, method: string) => {
      if (method === "environmentResumeLease") {
        return { providerLeaseId: "pc-agent-raw-legacy" };
      }
      throw new Error(`Unexpected worker RPC: ${method}`);
    });
    const workerManager = {
      isRunning: (id: string) => id === ids[2],
      getWorker: (id: string) =>
        id === ids[2]
          ? {
              status: "running",
              supportedMethods: [
                "environmentResumeLease",
                "environmentReleaseLease",
                "environmentDestroyLease",
              ],
            }
          : undefined,
      call: workerCall,
    } as unknown as PluginWorkerManager;

    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workerManager });
    const resumed = await runtime.resumeRunLease({
      environment: env! as unknown as Environment,
      lease: rawLegacyLease! as unknown as EnvironmentLease,
    });
    expect(resumed).toMatchObject({ providerLeaseId: "pc-agent-raw-legacy" });
    expect(workerCall).toHaveBeenCalledWith(
      ids[2],
      "environmentResumeLease",
      expect.objectContaining({ providerLeaseId: "pc-agent-raw-legacy" }),
      expect.any(Number),
    );

    // If the replacement is disabled, acquireLease does not rewrite a lease onto an unavailable replacement.
    await registry.updateStatus(ids[2], { status: "disabled", lastError: null });
    const disabledReplacementLease = await environmentService(db).acquireLease({
      companyId,
      environmentId: env!.id,
      provider: "azure-foundry",
      providerLeaseId: "pc-agent-disabled-replacement",
      metadata: {
        driver: "sandbox",
        provider: "azure-foundry",
        pluginId: ids[1],
        pluginKey: "paperclip.azure-foundry-sandbox-provider",
        sandboxProviderPlugin: true,
      },
    });
    expect(disabledReplacementLease.metadata).toMatchObject({
      pluginId: ids[1],
    });
    await registry.updateStatus(ids[2], { status: "ready", lastError: null });

    const resolvedFromRetiredId = await resolvePluginSandboxProviderDriverById({
      db,
      pluginId: ids[1],
      driverKey: "azure-foundry",
    });
    expect(resolvedFromRetiredId?.plugin?.id).toBe(ids[2]);
    expect(resolvedFromRetiredId?.plugin?.status).toBe("ready");
  });
});
