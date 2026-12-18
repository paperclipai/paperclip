import { agents, environmentLeases, type Db } from "@paperclipai/db";
import { adapterLoginCommandKey, type PluginLoginTarget } from "@paperclipai/shared";
import { and, asc, eq, notExists, notInArray, or, sql } from "drizzle-orm";
import { badRequest, forbidden, notFound } from "../errors.js";
import { assertEnvironmentSelectionForCompany } from "./environment-selection.js";
import { environmentService } from "./environments.js";
import { pluginRegistryService } from "./plugin-registry.js";
import { instanceSettingsService } from "./instance-settings.js";
import { pluginDriverLoginAdapters, type ReadyPluginEnvironmentDriver } from "./plugin-environment-driver.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

type LoginDriver = Pick<ReadyPluginEnvironmentDriver, "pluginKey" | "driverKey" | "loginAdapters" | "loginDriverPreference" | "supportsAgentlessLogin">;

/** The same company-scoped catalog is used to present and to start a login. */
export async function listPluginLoginTargets(db: Db, companyId: string, drivers: LoginDriver[], includeComputerAvailability = true) {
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
  let computers: Awaited<ReturnType<typeof availableLoginComputers>> | undefined;
  for (const [pluginKey, preference] of preferences) {
    const ordered: PluginLoginTarget[] = [];
    for (const driverKey of preference) {
      const driver = drivers.find(item => item.pluginKey === pluginKey && item.driverKey === driverKey);
      if (!driver?.loginAdapters.length) continue;
      for (const row of visible) {
        if (row && row.config.pluginKey === pluginKey && row.config.driverKey === driverKey) {
          const target: PluginLoginTarget = { environmentId: row.id, driverKey, loginAdapters: driver.loginAdapters };
          if (!driver.supportsAgentlessLogin && includeComputerAvailability) {
            computers ??= await availableLoginComputers(db, companyId);
            target.automaticComputerAvailable = computers.has(row.id);
          }
          ordered.push(target);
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
  const environment = await environments.getById(input.environmentId);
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
      loginAdapters: pluginDriverLoginAdapters(driver, methods), supportsAgentlessLogin: driver.supportsAgentlessLogin,
    }));
    const targets = (await listPluginLoginTargets(db, input.companyId, drivers, false))[plugin.pluginKey] ?? [];
    const eligible = targets.filter(target => target.loginAdapters.includes(input.adapterType ?? ""));
    // Within a driver, try the requested environment before its siblings.
    const ownIndex = eligible.findIndex(target => target.environmentId === environment.id);
    if (ownIndex >= 0) {
      const own = eligible[ownIndex]!;
      eligible.splice(ownIndex, 1);
      const firstSibling = eligible.findIndex(target => target.driverKey === own.driverKey);
      eligible.splice(firstSibling < 0 ? ownIndex : firstSibling, 0, own);
    }
    let computers = input.agentId ? await availableLoginComputers(db, input.companyId, input.agentId) : undefined;
    for (const candidate of eligible) {
      const agentless = drivers.find(driver => driver.driverKey === candidate.driverKey)?.supportsAgentlessLogin;
      let agentId: string | undefined;
      if (!agentless) {
        if (!input.agentId && !input.selectComputer) continue;
        computers ??= await availableLoginComputers(db, input.companyId);
        agentId = computers.get(candidate.environmentId);
        if (!agentId) continue;
      }
      const selected = await environments.getById(candidate.environmentId);
      if (selected?.status === "active" && selected.config.pluginKey === plugin.pluginKey && selected.config.driverKey === candidate.driverKey) {
        return { environment: selected, agentId };
      }
    }
    throw badRequest("No eligible login environment is available.", { code: "login_environment_unavailable" });
  }
  const driver = plugin?.manifestJson.environmentDrivers?.find(item => item.driverKey === environment.config.driverKey);
  if (!input.agentId && plugin?.status === "ready" && driver?.kind !== "sandbox_provider" && driver?.supportsLoginPty && driver.supportsAgentlessLogin) {
    return { environment, agentId: undefined };
  }
  if (!input.agentId && !input.selectComputer) throw badRequest("Select an agent computer for sign-in.", { code: "login_agent_required" });
  const computers = await availableLoginComputers(db, input.companyId, input.agentId);
  const agentId = computers.get(environment.id);
  if (!agentId) throw badRequest("No agent computer is available for sign-in.", { code: "login_agent_unavailable" });
  return { environment, agentId };
}

/** First usable computer per environment, or the caller's exact computer when supplied. */
async function availableLoginComputers(db: Db, companyId: string, agentId?: string): Promise<Map<string, string>> {
  if (agentId) {
    const [agent] = await db.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.companyId, companyId))).limit(1);
    if (!agent || agent.companyId !== companyId) throw notFound("Agent not found");
    if (agent.adapterType !== "paperclip_runner" || !["ready", "verifying"].includes(agent.lifecycleState)) return new Map();
    const environmentId = agent.defaultEnvironmentId ?? (await instanceSettingsService(db).get()).defaultEnvironmentId;
    return environmentId ? new Map([[environmentId, agent.id]]) : new Map();
  }
  const settings = await instanceSettingsService(db).get();
  const effective = sql<string>`coalesce(${agents.defaultEnvironmentId}, ${settings.defaultEnvironmentId}::uuid)`;
  const activeLogin = db.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
    eq(environmentLeases.companyId, companyId), eq(environmentLeases.environmentId, effective),
    eq(environmentLeases.status, "active"), sql`${environmentLeases.metadata}->>'purpose' = 'login'`,
    sql`${environmentLeases.metadata}->>'agentId' = ${agents.id}::text`,
  ));
  // Sort once so the first agent for each environment is deterministic, including agents that inherit the instance default.
  const key = sql`"login_environment_id"`;
  const rows = await db.selectDistinctOn([key], { environmentId: effective.as("login_environment_id"), id: agents.id }).from(agents).where(and(
    eq(agents.companyId, companyId), eq(agents.adapterType, "paperclip_runner"), notExists(activeLogin),
    or(
      and(eq(agents.lifecycleState, "ready"), notInArray(agents.status, ["paused", "terminated", "pending_approval"])),
      and(eq(agents.lifecycleState, "verifying"), notInArray(agents.status, ["terminated", "pending_approval"])),
    ),
  )).orderBy(key, asc(agents.lifecycleState), asc(agents.id));
  return new Map(rows.filter(row => row.environmentId).map(row => [row.environmentId, row.id]));
}
