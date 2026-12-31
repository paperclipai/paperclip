import type { AdapterEnvironmentTestResult } from "@paperclipai/adapter-utils";
import { parseObject } from "@paperclipai/adapter-utils/server-utils";
import type { Db } from "@paperclipai/db";
import { ENVIRONMENT_TASK_PROVIDER_CREDENTIAL_KEY_SETS } from "@paperclipai/plugin-sdk";
import { isAgentUsingCloudTrialInference, type PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { AI_AUTH_ENV_KEYS } from "./ai-connection-runtime.js";
import { parseEnvironmentDriverConfig } from "./environment-config.js";
import { pluginDriverSupportedAdapters } from "./plugin-environment-driver.js";

const ENV_BOUND_PLUGIN_RUNNER_ACPX_AGENTS = ["cursor", "kimi", "pi"] as const;
type EnvBoundPluginRunnerAcpxAgent = (typeof ENV_BOUND_PLUGIN_RUNNER_ACPX_AGENTS)[number];

let cachedKnownPluginCredentialEnvKeys: ReadonlySet<string> | null = null;
function getKnownPluginCredentialEnvKeys(): ReadonlySet<string> {
  if (!cachedKnownPluginCredentialEnvKeys) {
    cachedKnownPluginCredentialEnvKeys = new Set([
      ...(Array.isArray(AI_AUTH_ENV_KEYS) ? AI_AUTH_ENV_KEYS : []),
      ...Object.values(ENVIRONMENT_TASK_PROVIDER_CREDENTIAL_KEY_SETS).flat(2),
    ]);
  }
  return cachedKnownPluginCredentialEnvKeys;
}

function isNonEmptyEnvBinding(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.type === "plain") return typeof record.value === "string" && record.value.trim().length > 0;
  if (record.type === "secret_ref") return typeof record.secretId === "string" && record.secretId.trim().length > 0;
  if (record.type === "user_secret_ref") return typeof record.key === "string" && record.key.trim().length > 0;
  return false;
}

/**
 * Returns true when an ACPX `cursor`, `kimi`, or `pi` Runner configuration has
 * an explicit, unambiguous company/environment credential binding matching its
 * `ENVIRONMENT_TASK_PROVIDER_CREDENTIAL_KEY_SETS` allowlist and no foreign AI
 * credential keys.
 */
export function hasEnvBoundPluginRunnerCredential(input: {
  adapterConfig?: unknown;
  environmentEnvVars?: unknown;
  testCredentials?: unknown;
}): boolean {
  const config = parseObject(input.adapterConfig);
  if (config.provider !== "acpx" || config.managedAiConnection) return false;
  const acpxAgent = config.acpxAgent;
  if (
    typeof acpxAgent !== "string" ||
    !(ENV_BOUND_PLUGIN_RUNNER_ACPX_AGENTS as readonly string[]).includes(acpxAgent)
  ) {
    return false;
  }
  const agent = acpxAgent as EnvBoundPluginRunnerAcpxAgent;
  const knownKeys = getKnownPluginCredentialEnvKeys();
  const mergedEnv: Record<string, unknown> = {
    ...parseObject(input.environmentEnvVars),
    ...parseObject(config.env),
    ...parseObject(input.testCredentials),
  };
  const presentKnownKeys = Object.entries(mergedEnv)
    .filter(([key, value]) => knownKeys.has(key) && isNonEmptyEnvBinding(value))
    .map(([key]) => key)
    .sort();
  if (presentKnownKeys.length === 0) return false;
  const allowedSets: readonly (readonly string[])[] = ENVIRONMENT_TASK_PROVIDER_CREDENTIAL_KEY_SETS[agent];
  return allowedSets.some(
    (set) =>
      set.length === presentKnownKeys.length &&
      [...set].sort().every((name, index) => name === presentKnownKeys[index]),
  );
}

/**
 * A plugin environment that runs Runner tasks executes only runs with a
 * managed AI connection. The account installed on the provider's machine is
 * not a supported credential source, so Core refuses these runs and setup
 * probes before it leases or calls the provider.
 */
export const PLUGIN_RUNNER_AI_CONNECTION_REQUIRED = "ai_connection_required";

export const PLUGIN_RUNNER_AI_CONNECTION_REQUIRED_MESSAGE =
  "This agent's environment requires a managed AI connection. Choose an AI connection for this agent in Configuration, then retry.";

/** A preconfigured Runner home does not use the agent's AI connection, even when one is saved. */
export const PLUGIN_RUNNER_ISOLATED_HOME_REQUIRED_MESSAGE =
  "This agent's environment requires a managed AI connection, which a preconfigured Runner home does not use. Switch this agent to an isolated Runner home in Configuration, then retry.";

export function pluginRunnerAiConnectionRequiredMessage(preconfiguredHome: boolean) {
  return preconfiguredHome ? PLUGIN_RUNNER_ISOLATED_HOME_REQUIRED_MESSAGE : PLUGIN_RUNNER_AI_CONNECTION_REQUIRED_MESSAGE;
}

/**
 * Shared admission/verification policy for plugin Runner-task environments:
 * a preconfigured Runner home is always refused, and an isolated home requires
 * either a managed AI connection or Cloud starter-trial inference.
 */
export function requiresPluginRunnerAiConnection(input: {
  adapterType: string;
  preconfiguredHome: boolean;
  hasAiBinding: boolean;
  runtimeConfig: unknown;
  adapterConfig?: unknown;
  environmentEnvVars?: unknown;
  testCredentials?: unknown;
}): boolean {
  if (input.adapterType !== "paperclip_runner") return false;
  if (input.preconfiguredHome) return true;
  if (input.hasAiBinding) return false;
  if (
    hasEnvBoundPluginRunnerCredential({
      adapterConfig: input.adapterConfig,
      environmentEnvVars: input.environmentEnvVars,
      testCredentials: input.testCredentials,
    })
  ) {
    return false;
  }
  return !isAgentUsingCloudTrialInference(input.runtimeConfig);
}

// The plugin's manifest declaration decides whether its environment runs
// Runner tasks. Run admission separately verifies a ready plugin and a live
// worker, so a plugin that is down still selects the Runner and fails its run.
export type PluginRunnerTaskWorkers = { getWorker(pluginId: string): { supportedMethods: readonly string[] } | undefined };

export async function pluginEnvironmentRunnerTaskDriver(db: Db, environment: Parameters<typeof parseEnvironmentDriverConfig>[0], workers?: PluginRunnerTaskWorkers) {
  let config: { pluginKey: string; driverKey: string };
  try {
    const parsed = parseEnvironmentDriverConfig(environment);
    if (parsed.driver !== "plugin") return undefined;
    config = parsed.config;
  } catch {
    return undefined;
  }
  const { pluginRegistryService } = await import("./plugin-registry.js");
  return declaredPluginRunnerTaskDriver(await pluginRegistryService(db).getByKey(config.pluginKey), config.driverKey, workers);
}

export function declaredPluginRunnerTaskDriver(plugin: { id: string; manifestJson: PaperclipPluginManifestV1 } | null,
  driverKey: string, workers?: PluginRunnerTaskWorkers) {
  const driver = plugin?.manifestJson.capabilities.includes("environment.drivers.register")
    ? plugin.manifestJson.environmentDrivers?.find(driver => driver.driverKey === driverKey && driver.supportsTasks === true) : undefined;
  const methods = driver?.supportedAdapters && plugin ? workers?.getWorker(plugin.id)?.supportedMethods : undefined;
  if (!driver || !methods) return driver;
  return { ...driver, supportedAdapters: pluginDriverSupportedAdapters(driver, methods) };
}

/** The setup probe result for a plugin Runner-task target without a managed AI connection. */
export function pluginRunnerAiConnectionRequiredTestResult(adapterType: string, preconfiguredHome = false, testedAt = new Date().toISOString()): AdapterEnvironmentTestResult {
  return { adapterType, status: "fail", testedAt, checks: [{ code: PLUGIN_RUNNER_AI_CONNECTION_REQUIRED, level: "error",
    message: pluginRunnerAiConnectionRequiredMessage(preconfiguredHome) }] };
}

/** Lifecycle verification throws this before it resolves a probe target or acquires a lease. */
export function pluginRunnerAiConnectionRequiredFailure(preconfiguredHome: boolean) {
  return Object.assign(new Error(pluginRunnerAiConnectionRequiredMessage(preconfiguredHome)), { code: PLUGIN_RUNNER_AI_CONNECTION_REQUIRED });
}
