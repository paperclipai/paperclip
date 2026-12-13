import { and, eq, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, environments, instanceSettings, plugins } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { logActivity } from "./activity-log.js";
import { BUNDLED_PLUGIN_CATALOG } from "./bundled-plugins.js";
import type { DistributionPlugin } from "./distribution-plugin-catalog.js";
import { environmentService } from "./environments.js";
import { instanceSettingsService } from "./instance-settings.js";
import type { ManagedInstanceConfig } from "./managed-config.js";
import { MANAGED_PLUGIN_ENVIRONMENT_MARKER_KEY, managedPluginEnvironmentMarker } from "./managed-plugin-environments.js";

type Logger = Pick<typeof console, "warn" | "error">;

export function resolveManagedPluginUninstallKeys(keys: readonly string[], distributionPlugins: readonly DistributionPlugin[]) {
  const pluginKeys: string[] = [];
  const unknownKeys: string[] = [];
  for (const key of keys) {
    const pluginKey = BUNDLED_PLUGIN_CATALOG.find((entry) => entry.key === key)?.pluginKey
      ?? distributionPlugins.find((entry) => entry.key === key)?.pluginKey;
    if (pluginKey) pluginKeys.push(pluginKey);
    else unknownKeys.push(key);
  }
  return { pluginKeys, unknownKeys };
}

export async function uninstallManagedPlugins(
  pluginKeys: readonly string[],
  deps: {
    registry: { getByKey(pluginKey: string): Promise<{ id: string; status: string } | null | undefined> };
    lifecycle: { unload(pluginId: string, removeData?: boolean): Promise<unknown> };
    retireConnections(pluginKey: string): Promise<unknown>;
    logger: Logger;
  },
): Promise<void> {
  for (const pluginKey of pluginKeys) {
    try {
      const existing = await deps.registry.getByKey(pluginKey);
      if (!existing) continue;
      if (existing.status === "uninstalled") {
        await deps.retireConnections(pluginKey);
        continue;
      }
      await deps.lifecycle.unload(existing.id, false);
      deps.logger.warn({ pluginKey, previousStatus: existing.status }, "managed plugin uninstalled");
    } catch (err) {
      deps.logger.error({ err, pluginKey }, "managed plugin uninstall failed");
    }
  }
}

function sandboxProviderKeys(manifest: PaperclipPluginManifestV1 | null | undefined): string[] {
  return (manifest?.environmentDrivers ?? [])
    .filter((driver) => driver.kind === "sandbox_provider")
    .map((driver) => driver.driverKey);
}

export async function retireUninstalledPluginEnvironments(
  db: Db,
  pluginKeys: readonly string[],
  deps: { logger: Logger },
): Promise<string[]> {
  if (pluginKeys.length === 0) return [];
  const registrations = await db.select({ pluginKey: plugins.pluginKey, status: plugins.status, manifestJson: plugins.manifestJson })
    .from(plugins);
  const uninstalled = registrations.filter((row) => pluginKeys.includes(row.pluginKey) && row.status === "uninstalled");
  if (uninstalled.length === 0) return [];
  const servedElsewhere = new Set(registrations
    .filter((row) => row.status !== "uninstalled" && !pluginKeys.includes(row.pluginKey))
    .flatMap((row) => sandboxProviderKeys(row.manifestJson)));
  const retiredPluginKeys = uninstalled.map((row) => row.pluginKey);
  const providers = [...new Set(uninstalled.flatMap((row) => sandboxProviderKeys(row.manifestJson)))]
    .filter((provider) => !servedElsewhere.has(provider));
  const rows = await db.select({ id: environments.id, driver: environments.driver, status: environments.status, metadata: environments.metadata })
    .from(environments)
    .where(or(
      and(eq(environments.driver, "plugin"), inArray(sql<string>`${environments.config}->>'pluginKey'`, retiredPluginKeys)),
      providers.length > 0
        ? and(eq(environments.driver, "sandbox"), inArray(sql<string>`${environments.config}->>'provider'`, providers))
        : undefined,
    ));
  for (const row of rows.filter((candidate) => candidate.status === "active")) {
    try {
      const managedProvider = row.driver === "sandbox" ? row.metadata?.managedSandboxProvider : undefined;
      const archivedManaged = typeof managedProvider === "string" && row.metadata?.managedByPaperclip === true
        ? await environmentService(db).archiveManagedSandboxEnvironment({ provider: managedProvider })
        : null;
      if (!archivedManaged) {
        await db.update(environments).set({ status: "archived", updatedAt: new Date() })
          .where(and(eq(environments.id, row.id), eq(environments.status, "active")));
      }
      deps.logger.warn({ environmentId: row.id }, "environment of an uninstalled managed plugin archived");
    } catch (err) {
      deps.logger.error({ err, environmentId: row.id }, "could not archive the environment of an uninstalled managed plugin");
    }
  }
  return rows.map((row) => row.id);
}

async function managedDefaultTarget(db: Db, managedConfig: ManagedInstanceConfig, retired: readonly string[]) {
  const [settings] = await db.select({ defaultEnvironmentId: instanceSettings.defaultEnvironmentId })
    .from(instanceSettings).where(eq(instanceSettings.singletonKey, "default"));
  const current = settings?.defaultEnvironmentId ?? null;
  const entry = managedConfig.pluginEnvironments.find((spec) => spec.instanceDefault);
  if (!entry) return { current, target: null };
  const [row] = await db.select({ id: environments.id }).from(environments).where(and(
    eq(environments.status, "active"),
    sql`${environments.metadata}->>${MANAGED_PLUGIN_ENVIRONMENT_MARKER_KEY} = ${managedPluginEnvironmentMarker(entry)}`,
  ));
  return { current, target: row && !retired.includes(row.id) ? row.id : null };
}

async function replaceRetiredInstanceDefault(db: Db, retired: readonly string[], target: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ defaultEnvironmentId: instanceSettings.defaultEnvironmentId })
      .from(instanceSettings).where(eq(instanceSettings.singletonKey, "default")).for("update");
    if (!row?.defaultEnvironmentId || !retired.includes(row.defaultEnvironmentId)) return false;
    await instanceSettingsService(tx as unknown as Db).update({ defaultEnvironmentId: target }, { db: tx as unknown as Db });
    return true;
  });
}

export async function moveAgentsOffRetiredEnvironments(
  db: Db,
  retired: readonly string[],
  managedConfig: ManagedInstanceConfig,
  deps: {
    lifecycle: {
      updateConfiguration(id: string, data: { defaultEnvironmentId: string | null }, options: { allowPendingApprovalConfigUpdate: boolean }): Promise<unknown>;
    };
    logger: Logger;
  },
): Promise<void> {
  if (retired.length === 0) return;
  const stillActive = new Set((await db.select({ id: environments.id }).from(environments)
    .where(and(inArray(environments.id, [...retired]), eq(environments.status, "active")))).map((row) => row.id));
  retired = retired.filter((id) => !stillActive.has(id));
  if (retired.length === 0) return;
  const { current, target } = await managedDefaultTarget(db, managedConfig, retired);
  const defaultRetired = current !== null && retired.includes(current);
  if (defaultRetired && !target) {
    deps.logger.warn({ defaultEnvironmentId: current }, "the instance default is retired and no managed default is available; agents stay put");
    return;
  }
  const move = async (agent: { id: string; companyId: string; defaultEnvironmentId: string | null }, to: string | null) => {
    try {
      await deps.lifecycle.updateConfiguration(agent.id, { defaultEnvironmentId: to }, { allowPendingApprovalConfigUpdate: true });
      await logActivity(db, {
        companyId: agent.companyId, actorType: "system", actorId: "managed_plugin_uninstall",
        action: "agent.environment_moved", entityType: "agent", entityId: agent.id, agentId: agent.id,
        details: { fromEnvironmentId: agent.defaultEnvironmentId, toEnvironmentId: to },
      });
      return true;
    } catch (err) {
      deps.logger.error({ err, agentId: agent.id }, "could not move an agent off a retired environment");
      return false;
    }
  };
  const agentRow = { id: agents.id, companyId: agents.companyId, defaultEnvironmentId: agents.defaultEnvironmentId };
  if (defaultRetired && target) {
    const followers = await db.select(agentRow).from(agents)
      .where(and(isNull(agents.defaultEnvironmentId), notInArray(agents.status, ["terminated", "pending_approval"])));
    let followersMoved = true;
    for (const agent of followers) followersMoved = await move(agent, target) && followersMoved;
    if (!followersMoved) {
      deps.logger.warn({ defaultEnvironmentId: current }, "the instance default stays on a retired environment until every agent following it has moved");
      return;
    }
    if (await replaceRetiredInstanceDefault(db, retired, target)) {
      deps.logger.warn({ from: current, to: target }, "instance default moved off a retired environment");
    }
  }
  const pinned = await db.select(agentRow).from(agents)
    .where(and(inArray(agents.defaultEnvironmentId, [...retired]), ne(agents.status, "terminated")));
  for (const agent of pinned) await move(agent, null);
}
