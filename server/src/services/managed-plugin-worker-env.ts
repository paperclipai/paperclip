import { resolveBundledCatalogRoot, resolveBundledPluginInstalls, type ResolvedBundledPlugin } from "./bundled-plugins.js";
import { getManagedInstanceConfig, type ManagedConfigEnv, type ManagedInstanceConfig } from "./managed-config.js";

let cache: { config: ManagedInstanceConfig; catalogRoot: string; installs: readonly ResolvedBundledPlugin[] } | null = null;

function managedInstalls(config: ManagedInstanceConfig, env: ManagedConfigEnv) {
  const catalogRoot = resolveBundledCatalogRoot(env);
  if (cache?.config === config && cache.catalogRoot === catalogRoot) return cache.installs;
  const keys = new Set([
    ...config.plugins.autoInstall,
    ...Object.keys(config.plugins.workerEnv ?? {}),
    ...Object.keys(config.plugins.enabledCompanies ?? {}),
  ]);
  const installs = keys.size === 0
    ? []
    : resolveBundledPluginInstalls([...keys], { catalogRoot, env, enforceCatalogRoot: true });
  cache = { config, catalogRoot, installs };
  return installs;
}

function managedCatalogKey(config: ManagedInstanceConfig, pluginKey: string, env: ManagedConfigEnv): string | undefined {
  return managedInstalls(config, env).find(install => install.pluginKey === pluginKey)?.key;
}

function managedAutoInstalledCatalogKey(pluginKey: string, env: ManagedConfigEnv): string | null {
  const config = getManagedInstanceConfig(env);
  if (!config || config.plugins.autoInstall.length === 0) return null;
  try {
    const key = managedCatalogKey(config, pluginKey, env);
    return key !== undefined && config.plugins.autoInstall.includes(key) ? key : null;
  } catch {
    return null;
  }
}

function managedEntry(section: "workerEnv" | "enabledCompanies", pluginKey: string, env: ManagedConfigEnv): readonly string[] {
  const config = getManagedInstanceConfig(env);
  const entries = config?.plugins[section];
  if (!config || !entries) return [];
  const key = managedCatalogKey(config, pluginKey, env);
  return key !== undefined && Object.hasOwn(entries, key) ? entries[key]! : [];
}

export function hasManagedPluginEnabledCompaniesScope(pluginKey: string, env: ManagedConfigEnv = process.env): boolean {
  const config = getManagedInstanceConfig(env);
  const entries = config?.plugins.enabledCompanies;
  if (!config || !entries) return false;
  const key = managedCatalogKey(config, pluginKey, env);
  return key !== undefined && Object.hasOwn(entries, key);
}

export function managedPluginWorkerEnvGrant(pluginKey: string, env: ManagedConfigEnv = process.env): readonly string[] {
  return managedEntry("workerEnv", pluginKey, env);
}

export function managedPluginEnabledCompanies(pluginKey: string, env: ManagedConfigEnv = process.env): readonly string[] {
  return managedEntry("enabledCompanies", pluginKey, env);
}

export function isManagedAutoInstalledPlugin(pluginKey: string, env: ManagedConfigEnv = process.env): boolean {
  return managedAutoInstalledCatalogKey(pluginKey, env) !== null;
}

export function isManagedPluginEnabledForCompany(
  pluginKey: string,
  companyId: string,
  env: ManagedConfigEnv = process.env,
): boolean {
  if (!companyId) return false;
  const config = getManagedInstanceConfig(env);
  if (!config) return false;
  const key = managedAutoInstalledCatalogKey(pluginKey, env);
  if (key === null) return false;
  const enabledCompanies = config.plugins.enabledCompanies;
  if (enabledCompanies && Object.hasOwn(enabledCompanies, key)) {
    return enabledCompanies[key]!.includes(companyId);
  }
  return true;
}
