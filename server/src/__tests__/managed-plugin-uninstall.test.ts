import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, environments, instanceSettings, plugins, type Db } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import type { ManagedInstanceConfig } from "../services/managed-config.js";
import {
  moveAgentsOffRetiredEnvironments,
  resolveManagedPluginUninstallKeys,
  retireUninstalledPluginEnvironments,
  uninstallManagedPlugins,
} from "../services/managed-plugin-uninstall.js";

const logger = { warn: vi.fn(), error: vi.fn() };

describe("resolveManagedPluginUninstallKeys", () => {
  it("maps catalog keys to plugin keys and reports unknown keys", () => {
    expect(resolveManagedPluginUninstallKeys(["daytona", "missing"], [])).toEqual({
      pluginKeys: ["paperclip.daytona-sandbox-provider"],
      unknownKeys: ["missing"],
    });
  });
});

describe("uninstallManagedPlugins", () => {
  it("soft-uninstalls registered plugins, finishes connector cleanup for uninstalled ones, and skips absent ones", async () => {
    const records: Record<string, { id: string; status: string }> = {
      "a.ready": { id: "1", status: "ready" },
      "a.error": { id: "2", status: "error" },
      "a.gone": { id: "3", status: "uninstalled" },
    };
    const unload = vi.fn(async (id: string) => {
      if (id === "2") throw new Error("boom");
    });
    const retireConnections = vi.fn(async () => 0);
    await uninstallManagedPlugins(["a.ready", "a.error", "a.gone", "a.absent"], {
      registry: { getByKey: async (key) => records[key] ?? null },
      lifecycle: { unload },
      retireConnections,
      logger,
    });
    expect(unload.mock.calls).toEqual([["1", false], ["2", false]]);
    expect(retireConnections.mock.calls).toEqual([["a.gone"]]);
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ pluginKey: "a.error" }), "managed plugin uninstall failed");
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("environments and agents of uninstalled managed plugins", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let companyId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-managed-plugin-uninstall-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); });
  beforeEach(async () => {
    await db.delete(activityLog);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(instanceSettings);
    await db.delete(environments);
    await db.delete(plugins);
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Managed", issuePrefix: `M${companyId.slice(0, 7)}` });
  });

  const manifest = (id: string, drivers: { driverKey: string; kind: string }[]) =>
    ({ id, version: "1.0.0", environmentDrivers: drivers }) as unknown as PaperclipPluginManifestV1;
  const plugin = (pluginKey: string, status: string, drivers: { driverKey: string; kind: string }[] = []) =>
    db.insert(plugins).values({ pluginKey, packageName: pluginKey, version: "1.0.0", manifestJson: manifest(pluginKey, drivers), status: status as never });
  const environment = async (name: string, driver: string, config: Record<string, unknown>, metadata: Record<string, unknown> = {}) =>
    (await db.insert(environments).values({ name, driver, status: "active", config, metadata }).returning())[0]!.id;
  const retiredEnvironment = async (name: string, driver: string, config: Record<string, unknown>) => {
    const id = await environment(name, driver, config);
    await db.update(environments).set({ status: "archived" }).where(eq(environments.id, id));
    return id;
  };
  const statusOf = async (id: string) => (await db.select().from(environments).where(eq(environments.id, id)))[0]!.status;
  const setDefault = (environmentId: string) => db.insert(instanceSettings).values({ singletonKey: "default", defaultEnvironmentId: environmentId });
  const instanceDefault = async () =>
    (await db.select().from(instanceSettings).where(eq(instanceSettings.singletonKey, "default")))[0]?.defaultEnvironmentId ?? null;
  const agent = async (name: string, defaultEnvironmentId: string | null, status = "idle") =>
    (await db.insert(agents).values({ companyId, name, adapterType: "process", defaultEnvironmentId, status }).returning())[0]!.id;
  const agentEnvironment = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0]!.defaultEnvironmentId;
  const lifecycle = () => ({
    updateConfiguration: vi.fn(async (id: string, data: { defaultEnvironmentId: string | null }, _options: unknown) =>
      db.update(agents).set(data).where(eq(agents.id, id))),
  });
  const computerConfig = {
    pluginEnvironments: [{ driver: "plugin", name: "Computer", pluginKey: "example.computer", driverKey: "tasks", instanceDefault: true }],
  } as unknown as ManagedInstanceConfig;
  const computerEnvironment = () => environment("Computer", "plugin", { pluginKey: "example.computer", driverKey: "tasks" },
    { managedByPaperclip: true, managedPluginEnvironment: "example.computer:tasks" });

  it("archives every environment served by an uninstalled plugin and leaves the rest", async () => {
    await plugin("example.sandbox", "uninstalled", [{ driverKey: "legacy", kind: "sandbox_provider" }]);
    await plugin("example.tasks", "uninstalled", [{ driverKey: "tasks", kind: "environment" }]);
    await plugin("example.computer", "ready", [{ driverKey: "tasks", kind: "environment" }]);
    const managed = await environment("Legacy", "sandbox", { provider: "legacy" }, { managedByPaperclip: true, managedSandboxProvider: "legacy" });
    const handMade = await environment("Hand made", "sandbox", { provider: "legacy" });
    const tasks = await environment("Tasks", "plugin", { pluginKey: "example.tasks", driverKey: "tasks" });
    const computer = await computerEnvironment();

    const retired = await retireUninstalledPluginEnvironments(db, ["example.sandbox", "example.tasks"], { logger });

    expect(retired.sort()).toEqual([managed, handMade, tasks].sort());
    expect(await statusOf(managed)).toBe("archived");
    expect(await statusOf(handMade)).toBe("archived");
    expect(await statusOf(tasks)).toBe("archived");
    expect(await statusOf(computer)).toBe("active");
  });

  it("keeps sandbox environments that another installed plugin still serves", async () => {
    await plugin("example.sandbox", "uninstalled", [{ driverKey: "legacy", kind: "sandbox_provider" }]);
    await plugin("example.replacement", "ready", [{ driverKey: "legacy", kind: "sandbox_provider" }]);
    const sandbox = await environment("Legacy", "sandbox", { provider: "legacy" });

    expect(await retireUninstalledPluginEnvironments(db, ["example.sandbox"], { logger })).toEqual([]);
    expect(await statusOf(sandbox)).toBe("active");
  });

  it("retires nothing for a plugin whose uninstall did not happen", async () => {
    await plugin("example.sandbox", "ready", [{ driverKey: "legacy", kind: "sandbox_provider" }]);
    const sandbox = await environment("Legacy", "sandbox", { provider: "legacy" });

    expect(await retireUninstalledPluginEnvironments(db, ["example.sandbox"], { logger })).toEqual([]);
    expect(await statusOf(sandbox)).toBe("active");
  });

  it("moves agents following a retired default, then the default, then agents pinned to retired environments", async () => {
    const legacy = await retiredEnvironment("Legacy", "sandbox", { provider: "legacy" });
    const computer = await computerEnvironment();
    await setDefault(legacy);
    const follower = await agent("Follower", null);
    const pinned = await agent("Pinned", legacy);
    const elsewhere = await agent("Elsewhere", computer);
    const terminated = await agent("Terminated", null, "terminated");
    const pendingFollower = await agent("Pending follower", null, "pending_approval");
    const pendingPinned = await agent("Pending pinned", legacy, "pending_approval");
    const moves = lifecycle();

    await moveAgentsOffRetiredEnvironments(db, [legacy], computerConfig, { lifecycle: moves, logger });

    const allow = { allowPendingApprovalConfigUpdate: true };
    expect(moves.updateConfiguration.mock.calls).toEqual([
      [follower, { defaultEnvironmentId: computer }, allow],
      [pinned, { defaultEnvironmentId: null }, allow],
      [pendingPinned, { defaultEnvironmentId: null }, allow],
    ]);
    expect(await instanceDefault()).toBe(computer);
    expect(await agentEnvironment(follower)).toBe(computer);
    expect(await agentEnvironment(pinned)).toBeNull();
    expect(await agentEnvironment(elsewhere)).toBe(computer);
    expect(await agentEnvironment(terminated)).toBeNull();
    expect(await agentEnvironment(pendingFollower)).toBeNull();
    expect(await agentEnvironment(pendingPinned)).toBeNull();
    const activity = await db.select().from(activityLog).where(eq(activityLog.action, "agent.environment_moved"));
    expect(activity.map((row) => row.entityId).sort()).toEqual([follower, pinned, pendingPinned].sort());
  });

  it("only moves pinned agents when the default is still usable", async () => {
    const legacy = await retiredEnvironment("Legacy", "sandbox", { provider: "legacy" });
    const computer = await computerEnvironment();
    await setDefault(computer);
    const follower = await agent("Follower", null);
    const pinned = await agent("Pinned", legacy);
    const moves = lifecycle();

    await moveAgentsOffRetiredEnvironments(db, [legacy], computerConfig, { lifecycle: moves, logger });

    expect(moves.updateConfiguration.mock.calls).toEqual([[pinned, { defaultEnvironmentId: null }, { allowPendingApprovalConfigUpdate: true }]]);
    expect(await agentEnvironment(follower)).toBeNull();
    expect(await instanceDefault()).toBe(computer);
  });

  it("leaves agents and the default alone when the default is retired and no managed default exists", async () => {
    const legacy = await retiredEnvironment("Legacy", "sandbox", { provider: "legacy" });
    await setDefault(legacy);
    const pinned = await agent("Pinned", legacy);
    const moves = lifecycle();

    await moveAgentsOffRetiredEnvironments(db, [legacy], { pluginEnvironments: [] } as unknown as ManagedInstanceConfig, { lifecycle: moves, logger });

    expect(moves.updateConfiguration).not.toHaveBeenCalled();
    expect(await instanceDefault()).toBe(legacy);
    expect(await agentEnvironment(pinned)).toBe(legacy);
  });

  it("keeps a retired default until every agent following it has moved", async () => {
    const legacy = await retiredEnvironment("Legacy", "sandbox", { provider: "legacy" });
    const computer = await computerEnvironment();
    await setDefault(legacy);
    const stuck = await agent("Stuck", null);
    const moved = await agent("Moved", null);
    const moves = {
      updateConfiguration: vi.fn(async (id: string, data: { defaultEnvironmentId: string | null }, _options: unknown) => {
        if (id === stuck) throw new Error("conflict");
        await db.update(agents).set(data).where(eq(agents.id, id));
      }),
    };

    await moveAgentsOffRetiredEnvironments(db, [legacy], computerConfig, { lifecycle: moves, logger });

    expect(await agentEnvironment(moved)).toBe(computer);
    expect(await agentEnvironment(stuck)).toBeNull();
    expect(await instanceDefault()).toBe(legacy);
  });

  it("leaves agents on a retired environment that is active again", async () => {
    const reused = await environment("Sandbox", "sandbox", { provider: "other" });
    await computerEnvironment();
    await setDefault(reused);
    const follower = await agent("Follower", null);
    const pinned = await agent("Pinned", reused);
    const moves = lifecycle();

    await moveAgentsOffRetiredEnvironments(db, [reused], computerConfig, { lifecycle: moves, logger });

    expect(moves.updateConfiguration).not.toHaveBeenCalled();
    expect(await instanceDefault()).toBe(reused);
    expect(await agentEnvironment(follower)).toBeNull();
    expect(await agentEnvironment(pinned)).toBe(reused);
  });

  it("keeps moving other agents when one move fails", async () => {
    const legacy = await retiredEnvironment("Legacy", "sandbox", { provider: "legacy" });
    const first = await agent("First", legacy);
    const second = await agent("Second", legacy);
    const moves = {
      updateConfiguration: vi.fn(async (id: string, data: { defaultEnvironmentId: string | null }, _options: unknown) => {
        if (id === first) throw new Error("conflict");
        await db.update(agents).set(data).where(eq(agents.id, id));
      }),
    };

    await moveAgentsOffRetiredEnvironments(db, [legacy], computerConfig, { lifecycle: moves, logger });

    expect(await agentEnvironment(first)).toBe(legacy);
    expect(await agentEnvironment(second)).toBeNull();
  });
});
