import { agents, environmentLeases, type Db } from "@paperclipai/db";
import { adapterLoginCommandKey, preferredLoginEnvironmentId, type PluginLoginTarget } from "@paperclipai/shared";
import { and, asc, eq, isNull, notExists, notInArray, or, sql } from "drizzle-orm";
import { badRequest, forbidden, notFound } from "../errors.js";
import { assertEnvironmentSelectionForCompany } from "./environment-selection.js";
import { environmentService } from "./environments.js";
import { pluginRegistryService } from "./plugin-registry.js";
import { instanceSettingsService } from "./instance-settings.js";
import { pluginDriverLoginAdapters, type ReadyPluginEnvironmentDriver } from "./plugin-environment-driver.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

type LoginDriver = Pick<ReadyPluginEnvironmentDriver, "pluginKey" | "driverKey" | "loginAdapters" | "loginDriverPreference">;

/** The same company-scoped catalog is used to present and to start a login. */
export async function listPluginLoginTargets(db: Db, companyId: string, drivers: LoginDriver[]) {
  const preferences = new Map(drivers.flatMap(driver =>
    driver.loginDriverPreference ? [[driver.pluginKey, driver.loginDriverPreference] as const] : []));
  if (!preferences.size) return {};
  const environments = environmentService(db);
  const rows = await environments.list({ status: "active", driver: "plugin" });
  rows.sort((a, b) => a.id.localeCompare(b.id));
  const visible = await Promise.all(rows.filter(row => {
    const { pluginKey, driverKey } = row.config;
    return typeof pluginKey === "string" && typeof driverKey === "string" && preferences.get(pluginKey)?.includes(driverKey);
  }).map(async row => {
    const companies = await environments.listBoundCompanyIds(row.id);
    return !companies.length || companies.includes(companyId) ? row : null;
  }));
  const targets: Record<string, PluginLoginTarget[]> = Object.create(null);
  for (const [pluginKey, preference] of preferences) {
    const ordered: PluginLoginTarget[] = [];
    for (const driverKey of preference) {
      const driver = drivers.find(item => item.pluginKey === pluginKey && item.driverKey === driverKey);
      if (!driver?.loginAdapters.length) continue;
      for (const row of visible) {
        if (row && row.config.pluginKey === pluginKey && row.config.driverKey === driverKey) {
          ordered.push({ environmentId: row.id, driverKey, loginAdapters: driver.loginAdapters });
        }
      }
    }
    targets[pluginKey] = ordered;
  }
  return targets;
}

type LoginEnvironmentTarget = { companyId: string; environmentId: string; agentId?: string; adapterType?: string };

export async function assertLoginEnvironmentTarget(db: Db, input: LoginEnvironmentTarget) {
  return (await resolveLoginEnvironmentTarget(db, input)).environment;
}

/** Resolve the transport target once at start. Subsequent lease checks use its exact agent ID. */
export async function resolveLoginEnvironmentTarget(
  db: Db,
  input: LoginEnvironmentTarget & { selectComputer?: boolean },
  start?: { workerManager?: PluginWorkerManager },
) {
  const environments = environmentService(db);
  await assertEnvironmentSelectionForCompany(environments, input.companyId, input.environmentId, {
    allowedDrivers: ["sandbox", "plugin"],
  });
  let environment = await environments.getById(input.environmentId);
  if (!environment) throw notFound("Environment not found");
  const companies = await environments.listBoundCompanyIds(environment.id);
  if (companies.length && !companies.includes(input.companyId)) throw forbidden("The selected environment belongs to another company.", { code: "environment_company_mismatch" });
  if (environment.driver !== "plugin") {
    if (input.agentId) throw badRequest("A temporary sandbox login does not take an agent computer target.");
    return { environment, agentId: undefined };
  }
  if (input.adapterType && !adapterLoginCommandKey(input.adapterType)) throw badRequest("This provider login is not supported on agent computers.", { code: "login_adapter_unsupported" });
  const config = environment.config;
  const plugin = typeof config?.pluginKey === "string" && (start || !input.agentId)
    ? await pluginRegistryService(db).getByKey(config.pluginKey) : null;
  const preference = plugin?.manifestJson.loginDriverPreference;
  if (start && plugin && preference) {
    const methods = plugin.status === "ready" && start.workerManager?.isRunning(plugin.id)
      ? start.workerManager.getWorker(plugin.id)?.supportedMethods ?? [] : [];
    const drivers = (plugin.manifestJson.environmentDrivers ?? []).map(driver => ({
      pluginKey: plugin.pluginKey, driverKey: driver.driverKey, loginDriverPreference: preference,
      loginAdapters: pluginDriverLoginAdapters(driver, methods),
    }));
    const targets = await listPluginLoginTargets(db, input.companyId, drivers);
    const id = preferredLoginEnvironmentId(environment, input.adapterType ?? "", targets);
    const selected = id ? await environments.getById(id) : null;
    if (!selected || selected.status !== "active" || selected.config.pluginKey !== plugin.pluginKey ||
        !targets[plugin.pluginKey]?.some(target => target.environmentId === selected.id && target.driverKey === selected.config.driverKey)) {
      throw badRequest("No eligible login environment is available.", { code: "login_environment_unavailable" });
    }
    environment = selected;
  }
  const driver = plugin?.manifestJson.environmentDrivers?.find(item => item.driverKey === environment.config.driverKey);
  if ((!input.agentId || (start && preference)) && plugin?.status === "ready" && driver?.kind !== "sandbox_provider" && driver?.supportsLoginPty && driver.supportsAgentlessLogin) {
    if (input.agentId) {
      const [agent] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId))).limit(1);
      if (!agent) throw notFound("Agent not found");
    }
    return { environment, agentId: undefined };
  }
  if (!input.agentId) {
    if (!input.selectComputer) throw badRequest("Select an agent computer for sign-in.", { code: "login_agent_required" });
    const settings = await instanceSettingsService(db).get();
    const matchesEnvironment = eq(agents.defaultEnvironmentId, environment.id);
    const activeLogin = db.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
      eq(environmentLeases.companyId, input.companyId),
      eq(environmentLeases.environmentId, environment.id),
      eq(environmentLeases.status, "active"),
      sql`${environmentLeases.metadata}->>'purpose' = 'login'`,
      sql`${environmentLeases.metadata}->>'agentId' = ${agents.id}::text`,
    ));
    const [agent] = await db.select({ id: agents.id }).from(agents).where(and(
      eq(agents.companyId, input.companyId),
      eq(agents.adapterType, "paperclip_runner"),
      notExists(activeLogin),
      settings.defaultEnvironmentId === environment.id
        ? or(matchesEnvironment, isNull(agents.defaultEnvironmentId))
        : matchesEnvironment,
      or(
        and(eq(agents.lifecycleState, "ready"), notInArray(agents.status, ["paused", "terminated", "pending_approval"])),
        and(eq(agents.lifecycleState, "verifying"), notInArray(agents.status, ["terminated", "pending_approval"])),
      ),
    )).orderBy(asc(agents.lifecycleState), asc(agents.id)).limit(1);
    if (!agent) throw badRequest("No agent computer is available for sign-in.", { code: "login_agent_unavailable" });
    return { environment, agentId: agent.id };
  }
  const [agent] = await db.select().from(agents).where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId))).limit(1);
  if (!agent || agent.companyId !== input.companyId) throw notFound("Agent not found");
  const inherited = agent.defaultEnvironmentId ?? (await instanceSettingsService(db).get()).defaultEnvironmentId;
  if (inherited !== environment.id || agent.adapterType !== "paperclip_runner" || !["ready", "verifying"].includes(agent.lifecycleState)) {
    throw badRequest("The selected agent computer is not available for sign-in.", { code: "login_agent_unavailable" });
  }
  return { environment, agentId: agent.id };
}
