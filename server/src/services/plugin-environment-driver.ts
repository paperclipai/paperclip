import { randomUUID } from "node:crypto";
import { agents, plugins, type Db } from "@paperclipai/db";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { conflict } from "../errors.js";
import type {
  EnvironmentProbeResult,
  PluginEnvironmentConfig,
  PluginEnvironmentDriverDeclaration,
} from "@paperclipai/shared";
import {
  parseEnvironmentTaskResult,
  type PluginEnvironmentExecuteParams,
  type PluginEnvironmentExecuteResult,
  type PluginEnvironmentInteractiveSetupSession,
  type PluginEnvironmentStartInteractiveSetupParams,
  type PluginEnvironmentGetInteractiveSetupParams,
  type PluginEnvironmentCaptureTemplateParams,
  type PluginEnvironmentCaptureTemplateResult,
  type PluginEnvironmentCancelInteractiveSetupParams,
  type PluginEnvironmentCancelInteractiveSetupResult,
  type PluginEnvironmentDeleteTemplateParams,
  type PluginEnvironmentDeleteTemplateResult,
  type PluginEnvironmentLease,
  type PluginEnvironmentRealizeWorkspaceParams,
  type PluginEnvironmentRealizeWorkspaceResult,
  type PluginEnvironmentTaskResult,
} from "@paperclipai/plugin-sdk";
import {
  defaultPluginTaskDescribeCache,
  type PluginTaskDescribeCache,
} from "./native-runtime/plugin-task-describe-cache.js";
import {
  PREWARM_STANDBY_LEASE_MIN_EXECUTION_REMAINING_MS,
  buildPrewarmStandbyLeaseKey,
  defaultPrewarmStandbyLeaseRegistry,
  isPrewarmStandbyLeasesEnabled,
  resolvePrewarmStandbyLeaseTtlMs,
  type PrewarmStandbyLeaseKey,
  type PrewarmStandbyLeaseRegistry,
} from "./native-runtime/prewarm-standby-lease-registry.js";
import { unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { ADAPTER_LOGIN_CREDENTIAL_SOURCE, adapterLoginCommandKey } from "@paperclipai/shared";
import {
  canonicalizeSchemaSecretRefBindings,
} from "./json-schema-secret-refs.js";
import { pluginManifestRevision } from "./plugin-manifest-revision.js";
import { RETIRED_BUNDLED_PLUGIN_ALIASES } from "./bundled-plugins.js";
import { pluginRegistryService } from "./plugin-registry.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

type AgentEnvironmentRef = { driver: string; config: Record<string, unknown> | null };
type AgentEnvironmentPlugin = {
  pluginKey: string;
  manifestJson: { environmentDrivers?: Array<{ driverKey: string; kind?: string; requiresAgent?: boolean }> };
};

export function pluginHasAgentEnvironments(plugin: AgentEnvironmentPlugin) {
  const drivers = plugin.manifestJson.environmentDrivers?.filter(driver => driver.requiresAgent === true) ?? [];
  return drivers.length > 0 && drivers.every(driver => driver.kind !== "sandbox_provider");
}

export function pluginServesAgentEnvironment(plugin: AgentEnvironmentPlugin, environment: AgentEnvironmentRef | null | undefined) {
  if (environment?.driver !== "plugin" || environment.config?.pluginKey !== plugin.pluginKey) return false;
  return plugin.manifestJson.environmentDrivers?.some(driver => driver.requiresAgent === true && driver.kind !== "sandbox_provider"
    && driver.driverKey === environment.config?.driverKey) ?? false;
}

export async function pluginForAgentEnvironment(db: Db, environment: AgentEnvironmentRef) {
  const pluginKey = environment.config?.pluginKey;
  if (environment.driver !== "plugin" || typeof pluginKey !== "string") return null;
  const plugin = await pluginRegistryService(db).getByKey(pluginKey);
  return plugin && pluginServesAgentEnvironment(plugin, environment) ? plugin : null;
}

export async function agentSetupTarget(db: Db, environment: AgentEnvironmentRef | null | undefined) {
  const plugin = environment ? await pluginForAgentEnvironment(db, environment) : null;
  return plugin ? { pluginId: plugin.id, driverKey: environment!.config?.driverKey } : null;
}

export function sameAgentSetupTarget(a: { pluginId: string; driverKey: unknown } | null, b: { pluginId: string; driverKey: unknown } | null) {
  return a !== null && b !== null && a.pluginId === b.pluginId && a.driverKey === b.driverKey;
}

export async function environmentChangeRequiresAgentSetup(db: Db, before: AgentEnvironmentRef | null | undefined,
  after: AgentEnvironmentRef | null | undefined, selectedPluginIds: string[] | null) {
  const target = await agentSetupTarget(db, after);
  if (!target) return false;
  if (!selectedPluginIds?.includes(target.pluginId)) return true;
  return !sameAgentSetupTarget(await agentSetupTarget(db, before), target);
}

/** Whether a saved environment change would give active agents a plugin that has not prepared them. */
export async function agentsNeedSetupForEnvironmentChange(db: Db, before: AgentEnvironmentRef | null | undefined,
  after: AgentEnvironmentRef | null | undefined, users: { environmentId?: string; inheritsDefault: boolean }) {
  const target = await agentSetupTarget(db, after);
  if (!target) return false;
  const previous = await agentSetupTarget(db, before);
  if (sameAgentSetupTarget(previous, target)) return false;
  const usesEnvironment = or(users.environmentId ? eq(agents.defaultEnvironmentId, users.environmentId) : undefined,
    users.inheritsDefault ? isNull(agents.defaultEnvironmentId) : undefined);
  if (!usesEnvironment) return false;
  const changesDriver = previous?.pluginId === target.pluginId;
  const unprepared = changesDriver ? undefined
    : sql`not coalesce(${agents.lifecycleRequiredPluginIds}, '[]'::jsonb) @> ${JSON.stringify([target.pluginId])}::jsonb`;
  const [waiting] = await db.select({ id: agents.id }).from(agents).where(and(usesEnvironment,
    inArray(agents.lifecycleState, changesDriver ? ["ready", "preparing", "verifying"] : ["ready", "verifying"]), unprepared)).limit(1);
  return Boolean(waiting);
}

/** Throws when a saved environment would give active agents a plugin that has not prepared them. */
export async function assertAgentsReadyForEnvironmentChange(db: Db, before: AgentEnvironmentRef | null | undefined,
  after: AgentEnvironmentRef | null | undefined, users: { environmentId?: string; inheritsDefault: boolean }) {
  if (await agentsNeedSetupForEnvironmentChange(db, before, after, users)) {
    throw conflict("Agents that use this environment need setup first. Pause those agents, save this change, and then resume them.",
      { code: "environment_requires_agent_setup" });
  }
}

export async function pluginEnvironmentRequiresAgent(db: Db, environment: AgentEnvironmentRef) {
  return await pluginForAgentEnvironment(db, environment) !== null;
}

/**
 * The worker methods a sandbox provider must advertise before the host reuses
 * a provider lease across runs. The host resumes a lease through
 * `environmentResumeLease`, ends it through `environmentReleaseLease`, and tears
 * down a stale lease through `environmentDestroyLease`. The reuse path destroys
 * the stale lease when a resume fails and then acquires a fresh lease, so a
 * provider that omits any of the three methods can strand the stale lease and
 * can never complete the reuse path.
 *
 * The runtime capability normalizer maps `reusableLeases` to these same methods,
 * so the acquisition guard, the effective-capability snapshot, and the published
 * provider-capabilities value all read one source and cannot drift.
 */
export const REUSABLE_LEASE_WORKER_METHODS = [
  "environmentResumeLease",
  "environmentReleaseLease",
  "environmentDestroyLease",
] as const;

/**
 * The worker methods a sandbox provider must advertise before the customImage
 * setup gate in `environment-custom-images.ts` allows an interactive setup
 * session. The setup lifecycle starts a session through
 * `environmentStartInteractiveSetup`, polls it through
 * `environmentGetInteractiveSetup`, and cancels it through
 * `environmentCancelInteractiveSetup`. A provider that omits any of the three
 * can strand a setup session partway through the lifecycle.
 */
export const INTERACTIVE_SETUP_WORKER_METHODS = [
  "environmentStartInteractiveSetup",
  "environmentGetInteractiveSetup",
  "environmentCancelInteractiveSetup",
] as const;

/** The worker method the customImage template-capture gate in `environment-custom-images.ts` requires. */
export const TEMPLATE_CAPTURE_WORKER_METHODS = [
  "environmentCaptureTemplate",
] as const;

/** The worker method the customImage template-delete gate in `environment-custom-images.ts` requires. */
export const TEMPLATE_DELETE_WORKER_METHODS = [
  "environmentDeleteTemplate",
] as const;

export interface ReadyPluginWorkerRecovery {
  pluginKeys: readonly string[];
  startWorker(plugin: { id: string; pluginKey: string }): Promise<boolean>;
  timeoutMs?: number;
}

/** Shared admission/presentation check for allocation, recovery, cleanup and PTY transport. */
export function pluginSupportsLoginPty(
  driver: Pick<PluginEnvironmentDriverDeclaration, "supportsLoginPty" | "creationOperationVersion">,
  methods: readonly string[],
  requireCredentialRead = false,
): boolean {
  return driver.supportsLoginPty === true && driver.creationOperationVersion === 1 && [
    "environmentAcquireLease", "environmentInspectLease", "environmentReleaseLease",
    "loginPtyOpen", "loginPtyInput", "loginPtyStop", "loginPtyClose",
    ...(requireCredentialRead ? ["loginPtyReadCredential"] : []),
  ].every(method => methods.includes(method));
}

const TASK_WORKER_METHODS = ["environmentTask", "environmentAcquireLease", "environmentReleaseLease"] as const;

type AdapterSupportDeclaration = Pick<PluginEnvironmentDriverDeclaration,
  "supportedAdapters" | "supportsTasks" | "supportsLoginPty" | "creationOperationVersion">;

export function pluginDriverSupportedAdapters(driver: AdapterSupportDeclaration, methods: readonly string[]): string[] | undefined {
  if (!driver.supportedAdapters) return undefined;
  if (driver.supportsTasks !== true || !TASK_WORKER_METHODS.every((method) => methods.includes(method))) return [];
  return driver.supportedAdapters.filter((adapter) => {
    const key = adapterLoginCommandKey(adapter);
    return !key || pluginSupportsLoginPty(driver, methods, ADAPTER_LOGIN_CREDENTIAL_SOURCE[key] === "file");
  });
}

export function pluginDriverLoginAdapters(driver: AdapterSupportDeclaration, methods: readonly string[]): string[] {
  const supported = pluginDriverSupportedAdapters(driver, methods);
  if (supported) return supported.filter((adapter) => adapterLoginCommandKey(adapter) !== undefined);
  if (!pluginSupportsLoginPty(driver, methods)) return [];
  return ["claude_local", ...(pluginSupportsLoginPty(driver, methods, true) ? ["codex_local"] : [])];
}

function supportedAdapterFields(pluginKey: string, driver: AdapterSupportDeclaration & { driverKey: string; kind?: string }, methods: readonly string[]) {
  if (driver.kind !== "environment_driver") return { loginAdapters: [] };
  const supportedAdapters = pluginDriverSupportedAdapters(driver, methods);
  if (supportedAdapters) reportUnsupportedAdapters(pluginKey, driver, supportedAdapters);
  return { ...(supportedAdapters ? { supportedAdapters } : {}), loginAdapters: pluginDriverLoginAdapters(driver, methods) };
}

const reportedUnsupportedAdapters = new Set<string>();
function reportUnsupportedAdapters(pluginKey: string, driver: AdapterSupportDeclaration & { driverKey: string }, supported: readonly string[]) {
  for (const adapter of driver.supportedAdapters ?? []) {
    const key = `${pluginKey}:${driver.driverKey}:${adapter}`;
    if (supported.includes(adapter) || reportedUnsupportedAdapters.has(key)) continue;
    reportedUnsupportedAdapters.add(key);
    logger.warn({ pluginKey, driverKey: driver.driverKey, adapter },
      "Plugin environment driver lists an adapter its worker cannot fully support; the adapter is unavailable");
  }
}

export function sandboxProviderSupportsLoginPty(driver: Pick<PluginEnvironmentDriverDeclaration, "supportsLoginPty">): boolean {
  return driver.supportsLoginPty === true;
}

export interface ReadyPluginEnvironmentDriver {
  kind?: "sandbox_provider" | "environment_driver";
  pluginId: string;
  pluginKey: string;
  driverKey: string;
  displayName: string;
  description?: string;
  configSchema: PluginEnvironmentDriverDeclaration["configSchema"];
  supportsReusableLeases?: PluginEnvironmentDriverDeclaration["supportsReusableLeases"];
  sandboxCapabilities?: PluginEnvironmentDriverDeclaration["sandboxCapabilities"];
  /**
   * The running worker for this exact plugin advertises ALL reusable-lease
   * lifecycle methods (`REUSABLE_LEASE_WORKER_METHODS`: resume, release, and
   * destroy). The published provider-capabilities value grants reusable leases
   * only when the declaration allows them AND this flag is true, so presentation
   * matches the acquisition guard, which also verifies the same methods live.
   */
  reusableLeaseMethodsVerified: boolean;
  supportedAdapters?: string[];
  loginAdapters: string[];
  supportsAgentlessLogin?: boolean;
  loginDriverPreference?: string[];
  supportsInteractiveSetup?: PluginEnvironmentDriverDeclaration["supportsInteractiveSetup"];
  interactiveSetupConnectionTypes?: PluginEnvironmentDriverDeclaration["interactiveSetupConnectionTypes"];
  supportsTemplateCapture?: PluginEnvironmentDriverDeclaration["supportsTemplateCapture"];
  templateRefKind?: PluginEnvironmentDriverDeclaration["templateRefKind"];
  templateConfigBinding?: PluginEnvironmentDriverDeclaration["templateConfigBinding"];
  supportsTemplateDelete?: PluginEnvironmentDriverDeclaration["supportsTemplateDelete"];
  supportsLoginPty?: PluginEnvironmentDriverDeclaration["supportsLoginPty"];
  supportsTasks?: boolean;
}

export function pluginDriverProviderKey(config: Pick<PluginEnvironmentConfig, "pluginKey" | "driverKey">): string {
  return `${config.pluginKey}:${config.driverKey}`;
}

const DEFAULT_READY_PLUGIN_WORKER_RECOVERY_TIMEOUT_MS = 2_000;

async function resolveWithTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutValue: T): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return await promise;
  let timeout: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timeout = setTimeout(() => resolve(timeoutValue), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

/**
 * Look up the plugin that serves a plugin environment driver without throwing.
 * A missing, disabled, or stopped plugin is a normal state of an installation,
 * so callers that report availability (such as the environment probe) receive
 * the reason instead of an exception.
 */
async function lookupPluginEnvironmentDriver(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  config: PluginEnvironmentConfig;
}) {
  const pluginRegistry = pluginRegistryService(input.db);
  const plugin = await pluginRegistry.getByKey(input.config.pluginKey);
  if (!plugin || plugin.status !== "ready") {
    return {
      ok: false as const,
      reason: `Plugin environment driver "${pluginDriverProviderKey(input.config)}" is not ready.`,
      pluginStatus: plugin?.status ?? null,
    };
  }
  const driver = plugin.manifestJson.environmentDrivers?.find(
    (candidate) => candidate.driverKey === input.config.driverKey,
  );
  if (!driver) {
    return {
      ok: false as const,
      reason: `Plugin "${input.config.pluginKey}" does not declare environment driver "${input.config.driverKey}".`,
      pluginStatus: plugin.status,
    };
  }
  if (!input.workerManager.isRunning(plugin.id)) {
    return {
      ok: false as const,
      reason: `Plugin environment driver "${pluginDriverProviderKey(input.config)}" has no running worker.`,
      pluginStatus: plugin.status,
    };
  }
  return { ok: true as const, plugin, driver };
}

export async function resolvePluginEnvironmentDriver(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  config: PluginEnvironmentConfig;
}) {
  const resolved = await lookupPluginEnvironmentDriver(input);
  if (!resolved.ok) throw new Error(resolved.reason);
  return { plugin: resolved.plugin, driver: resolved.driver };
}

export async function resolvePluginEnvironmentDriverByKey(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  driverKey: string;
}) {
  return await resolvePluginSandboxProviderDriverByKey({
    db: input.db,
    driverKey: input.driverKey,
    workerManager: input.workerManager,
    requireRunning: true,
  });
}

type CachedProviderSchema = {
  pluginId: string; revision: string; schema: Record<string, unknown> | null;
  checkedAt: number; manifestRevision: number; lookup: number;
};
const providerSchemas = new WeakMap<Db, Map<string, CachedProviderSchema>>();
const MAX_CACHED_PROVIDER_SCHEMAS = 32;
const MAX_CACHED_PROVIDER_SCHEMA_BYTES = 64 * 1024;
export const PROVIDER_SCHEMA_REUSE_MS = 5_000;
let providerSchemaLookups = 0;

function deepFreezeJson<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreezeJson(child);
  }
  return value;
}

export async function resolvePluginSandboxProviderConfigSchema(input: {
  db: Db; driverKey: string; clone?: boolean;
}): Promise<Record<string, unknown> | null> {
  const { db, driverKey } = input;
  const shouldClone = input.clone !== false;
  let cache = providerSchemas.get(db);
  const cached = cache?.get(driverKey);
  const manifestRevision = pluginManifestRevision();
  const startedAt = Date.now();
  const lookup = ++providerSchemaLookups;
  if (cached && cached.manifestRevision === manifestRevision
    && startedAt >= cached.checkedAt && startedAt - cached.checkedAt < PROVIDER_SCHEMA_REUSE_MS) {
    return shouldClone ? structuredClone(cached.schema) : cached.schema;
  }
  const unchanged = sql`coalesce(plugin_id = ${cached?.pluginId ?? null}::uuid
    and revision = ${cached?.revision ?? null}, false)`;
  const [row] = await db.execute<{
    pluginId: string; revision: string; unchanged: boolean; configSchema: unknown;
  }>(sql`with selected_provider as materialized (
    select ${plugins.id} as plugin_id, (
      select declaration.value->'configSchema'
      from jsonb_array_elements(${plugins.manifestJson}->'environmentDrivers')
        with ordinality as declaration(value, position)
      where declaration.value->'driverKey' = to_jsonb(${driverKey}::text)
        and declaration.value->>'kind' = 'sandbox_provider'
      order by declaration.position limit 1
    ) as schema_value
    from ${plugins}
    where ${plugins.status} <> 'uninstalled'
      and ${plugins.manifestJson} @> ${JSON.stringify({ environmentDrivers: [{ driverKey, kind: "sandbox_provider" }] })}::jsonb
    order by ${plugins.installOrder} asc limit 1
  ), versioned_provider as materialized (
    select plugin_id, schema_value,
      encode(sha256(convert_to(coalesce(schema_value::text, 'null'), 'UTF8')), 'hex') as revision
    from selected_provider
  )
  select plugin_id as "pluginId", revision, ${unchanged} as unchanged,
    case when ${unchanged} then null else schema_value end as "configSchema"
  from versioned_provider`);
  if (!row) {
    cache?.delete(driverKey);
    return null;
  }
  if (row.unchanged) {
    if (!cached || cached.pluginId !== row.pluginId || cached.revision !== row.revision) {
      throw new Error("Sandbox provider schema revision did not match the retained definition");
    }
    if (cache!.get(driverKey) === cached) cache!.set(driverKey, { ...cached, checkedAt: startedAt, manifestRevision, lookup });
    return shouldClone ? structuredClone(cached.schema) : cached.schema;
  }
  const schema = row.configSchema && typeof row.configSchema === "object" && !Array.isArray(row.configSchema)
    ? row.configSchema as Record<string, unknown> : null;
  const current = cache?.get(driverKey);
  if (current && current.lookup > lookup) return schema;
  cache?.delete(driverKey);
  if (Buffer.byteLength(JSON.stringify(schema)) <= MAX_CACHED_PROVIDER_SCHEMA_BYTES) {
    if (!cache) { cache = new Map(); providerSchemas.set(db, cache); }
    if (cache.size >= MAX_CACHED_PROVIDER_SCHEMAS) cache.delete(cache.keys().next().value!);
    cache.set(driverKey, {
      pluginId: row.pluginId,
      revision: row.revision,
      schema: deepFreezeJson(structuredClone(schema)),
      checkedAt: startedAt,
      manifestRevision,
      lookup,
    });
  }
  return schema;
}

export async function resolvePluginSandboxProviderDriverByKey(input: {
  db: Db;
  driverKey: string;
  workerManager?: PluginWorkerManager;
  requireRunning?: boolean;
}): Promise<{ plugin: Awaited<ReturnType<ReturnType<typeof pluginRegistryService>["list"]>>[number]; driver: PluginEnvironmentDriverDeclaration } | null> {
  const pluginRegistry = pluginRegistryService(input.db);
  const plugins = await pluginRegistry.list({ sandboxProviderDriverKey: input.driverKey });
  for (const plugin of plugins) {
    if (plugin.status === "uninstalled") continue;
    const driver = plugin.manifestJson.environmentDrivers?.find(
      (candidate) => candidate.driverKey === input.driverKey && candidate.kind === "sandbox_provider",
    ) as PluginEnvironmentDriverDeclaration | undefined;
    if (!driver) continue;
    if (input.requireRunning) {
      if (plugin.status !== "ready") continue;
      if (!input.workerManager?.isRunning(plugin.id)) continue;
    }
    return { plugin, driver };
  }
  return null;
}

/**
 * Resolve the sandbox-provider driver declaration from one exact plugin id.
 *
 * A driver key is only unique inside a single manifest. Two installed plugins
 * can declare the same driver key. A lease pins the plugin that acquired it
 * through `metadata.pluginId`. Use this resolver, not the by-key resolver, when
 * the caller must read the declaration from that exact plugin. The by-key
 * resolver returns the first installed plugin with the key, which can be a
 * different, even disabled, plugin.
 *
 * This resolver fails closed. It returns `null` when the plugin id is unknown,
 * or when that plugin no longer declares a `sandbox_provider` driver with the
 * given key.
 */
export async function resolvePluginSandboxProviderDriverById(input: {
  db: Db;
  pluginId: string;
  driverKey: string;
}): Promise<{ plugin: Awaited<ReturnType<ReturnType<typeof pluginRegistryService>["getById"]>>; driver: PluginEnvironmentDriverDeclaration } | null> {
  const pluginRegistry = pluginRegistryService(input.db);
  let plugin = await pluginRegistry.getById(input.pluginId);
  if (!plugin) return null;
  if (plugin.status === "uninstalled") {
    const alias = Object.values(RETIRED_BUNDLED_PLUGIN_ALIASES).find(
      (entry) => entry.retiredPluginKey === plugin!.pluginKey && entry.driverKey === input.driverKey,
    );
    if (!alias) return null;
    const replacement = await pluginRegistry.getByKey(alias.replacementPluginKey);
    if (!replacement || replacement.status === "uninstalled") return null;
    plugin = replacement;
  }
  const driver = plugin.manifestJson.environmentDrivers?.find(
    (candidate) => candidate.driverKey === input.driverKey && candidate.kind === "sandbox_provider",
  ) as PluginEnvironmentDriverDeclaration | undefined;
  if (!driver) return null;
  return { plugin, driver };
}

export async function listReadyPluginEnvironmentDrivers(input: {
  kind?: "sandbox_provider" | "environment_driver" | "all";
  db: Db;
  workerManager?: PluginWorkerManager;
  recoverMissingWorker?: ReadyPluginWorkerRecovery;
}) {
  if (!input.workerManager) return [];
  const pluginRegistry = pluginRegistryService(input.db);
  const plugins = await pluginRegistry.list();
  const recoverablePluginKeys = new Set(input.recoverMissingWorker?.pluginKeys ?? []);
  const readyPlugins = plugins.filter((plugin) => plugin.status === "ready");
  const recoveryAttempts: Promise<boolean>[] = [];

  for (const plugin of readyPlugins) {
    const hasSandboxProviderDriver = plugin.manifestJson.environmentDrivers?.some(
      (driver) => driver.kind === "sandbox_provider",
    ) ?? false;
    const canRecover =
      hasSandboxProviderDriver
      && !input.workerManager.isRunning(plugin.id)
      && recoverablePluginKeys.has(plugin.pluginKey)
      && !input.workerManager.getWorker(plugin.id);
    if (!canRecover || !input.recoverMissingWorker) continue;
    const timeoutMs =
      input.recoverMissingWorker.timeoutMs ?? DEFAULT_READY_PLUGIN_WORKER_RECOVERY_TIMEOUT_MS;
    recoveryAttempts.push(resolveWithTimeout(
      input.recoverMissingWorker.startWorker({
        id: plugin.id,
        pluginKey: plugin.pluginKey,
      }).catch(() => false),
      timeoutMs,
      false,
    ));
  }

  if (recoveryAttempts.length > 0) {
    await Promise.all(recoveryAttempts);
  }

  const rows: ReadyPluginEnvironmentDriver[] = [];
  for (const plugin of readyPlugins) {
    if (!input.workerManager.isRunning(plugin.id)) {
      continue;
    }
    // The plugin is running, so read the live worker's verified methods once per
    // plugin. A provider advertises reusable leases only when its worker carries
    // all reuse lifecycle methods; the declaration alone never grants them.
    const workerMethods = new Set(input.workerManager.getWorker(plugin.id)?.supportedMethods ?? []);
    const reusableLeaseMethodsVerified = REUSABLE_LEASE_WORKER_METHODS.every(
      (method) => workerMethods.has(method),
    );
    rows.push(
      ...(plugin.manifestJson.environmentDrivers ?? [])
        .filter((driver) =>
          input.kind === "all"
            ? driver.kind === "sandbox_provider" || driver.kind === "environment_driver"
            : driver.kind === (input.kind ?? "sandbox_provider"),
        )
        .map((driver) => ({
          kind: driver.kind as "sandbox_provider" | "environment_driver",
          pluginId: plugin.id,
          pluginKey: plugin.pluginKey,
          driverKey: driver.driverKey,
          displayName: driver.displayName,
          description: driver.description,
          configSchema: driver.configSchema,
          supportsReusableLeases: driver.supportsReusableLeases,
          sandboxCapabilities: driver.sandboxCapabilities,
          reusableLeaseMethodsVerified,
          supportsInteractiveSetup: driver.supportsInteractiveSetup,
          interactiveSetupConnectionTypes: driver.interactiveSetupConnectionTypes,
          supportsTemplateCapture: driver.supportsTemplateCapture,
          templateRefKind: driver.templateRefKind,
          templateConfigBinding: driver.templateConfigBinding,
          supportsTemplateDelete: driver.supportsTemplateDelete,
          supportsLoginPty: driver.kind === "environment_driver" ? pluginSupportsLoginPty(driver, [...workerMethods]) : sandboxProviderSupportsLoginPty(driver),
          supportsTasks: driver.kind === "environment_driver"
            ? driver.supportsTasks === true && TASK_WORKER_METHODS.every((method) => workerMethods.has(method))
            : false,
          ...(driver.supportsAgentlessLogin ? { supportsAgentlessLogin: true } : {}),
          ...(plugin.manifestJson.loginDriverPreference ? { loginDriverPreference: plugin.manifestJson.loginDriverPreference } : {}),
          ...supportedAdapterFields(plugin.pluginKey, driver, [...workerMethods]),
        })),
    );
  }
  return rows;
}

export async function validatePluginSandboxProviderConfig(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  provider: string;
  config: Record<string, unknown>;
}): Promise<{
  normalizedConfig: Record<string, unknown>;
  pluginId: string;
  pluginKey: string;
  driver: PluginEnvironmentDriverDeclaration;
}> {
  const resolved = await resolvePluginSandboxProviderDriverByKey({
    db: input.db,
    driverKey: input.provider,
    workerManager: input.workerManager,
    requireRunning: true,
  });
  if (!resolved) {
    throw unprocessable(`Sandbox provider "${input.provider}" is not installed or its plugin worker is not running.`);
  }

  // Secret pickers submit `{ type: "secret_ref", secretId, version }` binding
  // objects for `format: "secret-ref"` fields. Plugins only understand string
  // config values, so canonicalize bindings to the bare secret id (the
  // persisted shape) before the plugin validates.
  const configSchema =
    resolved.driver.configSchema && typeof resolved.driver.configSchema === "object" && !Array.isArray(resolved.driver.configSchema)
      ? resolved.driver.configSchema as Record<string, unknown>
      : null;
  const config = canonicalizeSchemaSecretRefBindings(input.config, configSchema);

  const result = await input.workerManager.call(resolved.plugin.id, "environmentValidateConfig", {
    driverKey: input.provider,
    config,
  });

  if (!result.ok) {
    throw unprocessable(
      result.errors?.[0] ?? `Sandbox provider "${input.provider}" rejected its config.`,
      {
        errors: result.errors ?? [],
        warnings: result.warnings ?? [],
      },
    );
  }

  return {
    normalizedConfig: result.normalizedConfig ?? config,
    pluginId: resolved.plugin.id,
    pluginKey: resolved.plugin.pluginKey,
    driver: resolved.driver,
  };
}

export async function validatePluginEnvironmentDriverConfig(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  config: PluginEnvironmentConfig;
}): Promise<PluginEnvironmentConfig> {
  const { plugin, driver } = await resolvePluginEnvironmentDriver(input);
  const configSchema =
    driver.configSchema && typeof driver.configSchema === "object" && !Array.isArray(driver.configSchema)
      ? driver.configSchema as Record<string, unknown>
      : null;
  const { resolvedConnection: _clientResolvedConnection, ...rawDriverConfig } = input.config.driverConfig;
  const driverConfig = canonicalizeSchemaSecretRefBindings(rawDriverConfig, configSchema);
  const result = await input.workerManager.call(plugin.id, "environmentValidateConfig", {
    driverKey: input.config.driverKey,
    config: driverConfig,
  });

  if (!result.ok) {
    throw unprocessable(
      result.errors?.[0] ?? `Plugin environment driver "${pluginDriverProviderKey(input.config)}" rejected its config.`,
      {
        errors: result.errors ?? [],
        warnings: result.warnings ?? [],
      },
    );
  }

  return {
    ...input.config,
    driverConfig: result.normalizedConfig ?? driverConfig,
  };
}

export async function probePluginEnvironmentDriver(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  companyId: string;
  environmentId: string;
  config: PluginEnvironmentConfig;
  timeoutMs?: number;
  onWorkerSettled?: () => void;
}): Promise<EnvironmentProbeResult> {
  let forwardedToWorker = false;
  try {
    const resolved = await lookupPluginEnvironmentDriver(input);
    if (!resolved.ok) {
      return {
        ok: false,
        driver: "plugin",
        summary: resolved.reason,
        details: {
          pluginKey: input.config.pluginKey,
          driverKey: input.config.driverKey,
          pluginStatus: resolved.pluginStatus,
        },
      };
    }
    const { plugin } = resolved;
    forwardedToWorker = true;
    const payload = {
      driverKey: input.config.driverKey,
      companyId: input.companyId,
      environmentId: input.environmentId,
      config: input.config.driverConfig,
    };
    const result =
      input.onWorkerSettled !== undefined
        ? await input.workerManager.call(
            plugin.id,
            "environmentProbe",
            payload,
            input.timeoutMs ?? 120_000,
            undefined,
            input.onWorkerSettled,
          )
        : await input.workerManager.call(plugin.id, "environmentProbe", payload, input.timeoutMs ?? 120_000);

    return {
      ok: result.ok,
      driver: "plugin",
      summary: result.summary ?? `Plugin environment driver "${pluginDriverProviderKey(input.config)}" probe ${result.ok ? "passed" : "failed"}.`,
      details: {
        pluginKey: input.config.pluginKey,
        driverKey: input.config.driverKey,
        diagnostics: result.diagnostics ?? [],
        metadata: result.metadata ?? {},
      },
    };
  } finally {
    if (!forwardedToWorker) {
      input.onWorkerSettled?.();
    }
  }
}

export async function probePluginSandboxProviderDriver(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  companyId: string;
  environmentId: string;
  provider: string;
  config: Record<string, unknown>;
}): Promise<EnvironmentProbeResult> {
  const resolved = await resolvePluginEnvironmentDriverByKey({
    db: input.db,
    workerManager: input.workerManager,
    driverKey: input.provider,
  });
  if (!resolved) {
    return {
      ok: false,
      driver: "sandbox",
      summary: `Sandbox provider "${input.provider}" is not installed or its plugin worker is not running.`,
      details: {
        provider: input.provider,
      },
    };
  }

  const { provider: _provider, ...driverConfig } = input.config;
  const result = await input.workerManager.call(resolved.plugin.id, "environmentProbe", {
    driverKey: input.provider,
    companyId: input.companyId,
    environmentId: input.environmentId,
    config: driverConfig,
  }, 120_000);

  return {
    ok: result.ok,
    driver: "sandbox",
    summary: result.summary ?? `Sandbox provider "${input.provider}" probe ${result.ok ? "passed" : "failed"}.`,
    details: {
      provider: input.provider,
      pluginKey: resolved.plugin.pluginKey,
      diagnostics: result.diagnostics ?? [],
      metadata: result.metadata ?? {},
    },
  };
}

export async function resumePluginEnvironmentLease(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  companyId: string;
  environmentId: string;
  issueId?: string | null;
  config: PluginEnvironmentConfig;
  providerLeaseId: string;
  leaseMetadata?: Record<string, unknown>;
  requestedCwd?: string;
  timeoutMs?: number;
  onWorkerSettled?: () => void;
}): Promise<PluginEnvironmentLease> {
  let forwardedToWorker = false;
  try {
    const { plugin } = await resolvePluginEnvironmentDriver(input);
    forwardedToWorker = true;
    const payload = {
      driverKey: input.config.driverKey,
      companyId: input.companyId,
      environmentId: input.environmentId,
      issueId: input.issueId ?? null,
      config: input.config.driverConfig,
      providerLeaseId: input.providerLeaseId,
      leaseMetadata: input.leaseMetadata,
      ...(input.requestedCwd !== undefined ? { requestedCwd: input.requestedCwd } : {}),
    };
    const resumed =
      input.timeoutMs !== undefined || input.onWorkerSettled !== undefined
        ? await input.workerManager.call(
            plugin.id,
            "environmentResumeLease",
            payload,
            input.timeoutMs,
            undefined,
            input.onWorkerSettled,
          )
        : await input.workerManager.call(plugin.id, "environmentResumeLease", payload);
    if (resumed?.providerLeaseId && resumed.providerLeaseId !== input.providerLeaseId) {
      defaultPluginTaskDescribeCache.invalidateByLease(input.companyId, input.providerLeaseId);
    }
    return resumed;
  } catch (err) {
    defaultPluginTaskDescribeCache.invalidateByLease(input.companyId, input.providerLeaseId);
    throw err;
  } finally {
    if (!forwardedToWorker) {
      input.onWorkerSettled?.();
    }
  }
}

/**
 * Read-only prewarm describe call for a retained reusable plugin environment
 * task. Populates the short-TTL PluginTaskDescribeCache so the first turn's
 * backend_setup skips a serial plugin_task_describe RPC.
 */
export async function describePluginEnvironmentTaskForPrewarm(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  companyId: string;
  agentId: string;
  environmentId: string;
  projectId: string | null;
  config: PluginEnvironmentConfig;
  providerLeaseId: string;
  leaseMetadata?: Record<string, unknown>;
  timeoutMs?: number;
  onWorkerSettled?: () => void;
  describeCache?: PluginTaskDescribeCache;
}): Promise<PluginEnvironmentTaskResult | null> {
  const cache = input.describeCache ?? defaultPluginTaskDescribeCache;
  let forwardedToWorker = false;
  try {
    const resolved = await lookupPluginEnvironmentDriver(input);
    if (!resolved.ok) return null;
    const { plugin } = resolved;
    const worker = input.workerManager.getWorker(plugin.id);
    if (!worker?.supportedMethods.includes("environmentTask")) return null;
    const cacheKey = {
      companyId: input.companyId,
      agentId: input.agentId,
      environmentId: input.environmentId,
      providerLeaseId: input.providerLeaseId,
      workerProcessToken: worker.processToken ?? null,
    };
    const cached = cache.get(cacheKey);
    if (cached) return cached;
    forwardedToWorker = true;
    const raw = await input.workerManager.call(
      plugin.id,
      "environmentTask",
      {
        driverKey: input.config.driverKey,
        companyId: input.companyId,
        environmentId: input.environmentId,
        issueId: null,
        config: input.config.driverConfig,
        taskId: input.providerLeaseId,
        runId: null,
        agentId: input.agentId,
        projectIds: [],
        lease: {
          providerLeaseId: input.providerLeaseId,
          metadata: input.leaseMetadata,
        },
        operation: { kind: "describe" },
        executionContextSupported: 1 as const,
      },
      input.timeoutMs,
      undefined,
      input.onWorkerSettled,
    );
    const parsed = parseEnvironmentTaskResult({ kind: "describe" }, input.providerLeaseId, raw);
    if (parsed.kind === "description") {
      cache.set(cacheKey, parsed);
    }
    return parsed;
  } catch (err) {
    cache.invalidateByLease(input.companyId, input.providerLeaseId);
    throw err;
  } finally {
    if (!forwardedToWorker) {
      input.onWorkerSettled?.();
    }
  }
}

export async function releaseStandbyPluginEnvironmentLease(input: {
  workerManager: PluginWorkerManager;
  pluginId: string;
  companyId: string;
  environmentId: string;
  config: PluginEnvironmentConfig;
  providerLeaseId: string;
  leaseMetadata?: Record<string, unknown>;
}): Promise<void> {
  defaultPluginTaskDescribeCache.invalidateByLease(input.companyId, input.providerLeaseId);
  const worker = input.workerManager.getWorker(input.pluginId);
  if (!worker) return;
  const method = worker.supportedMethods.includes("environmentReleaseLease")
    ? "environmentReleaseLease"
    : worker.supportedMethods.includes("environmentDestroyLease")
      ? "environmentDestroyLease"
      : null;
  if (!method) return;
  await input.workerManager.call(
    input.pluginId,
    method,
    {
      driverKey: input.config.driverKey,
      companyId: input.companyId,
      environmentId: input.environmentId,
      issueId: null,
      config: input.config.driverConfig,
      providerLeaseId: input.providerLeaseId,
      leaseMetadata: input.leaseMetadata,
    },
    10_000,
  ).catch((err) => {
    logger.debug(
      { err, pluginId: input.pluginId, companyId: input.companyId, providerLeaseId: input.providerLeaseId },
      "failed to release prewarm standby plugin environment lease",
    );
  });
}

export async function acquireStandbyPluginEnvironmentLease(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  companyId: string;
  userId: string;
  agentId: string;
  environmentId: string;
  config: PluginEnvironmentConfig;
  source?: string;
  ttlMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onWorkerSettled?: () => void;
  standbyRegistry?: PrewarmStandbyLeaseRegistry;
}): Promise<
  | { status: "acquired"; providerLease: PluginEnvironmentLease; key: PrewarmStandbyLeaseKey; standbyRunId: string }
  | { status: "already_fresh" }
  | null
> {
  const registry = input.standbyRegistry ?? defaultPrewarmStandbyLeaseRegistry;
  let forwardedToWorker = false;
  try {
    if (input.signal?.aborted || !isPrewarmStandbyLeasesEnabled()) return null;
    const resolved = await lookupPluginEnvironmentDriver(input);
    if (!resolved.ok) return null;
    const { plugin, driver } = resolved;
    if (driver.supportsTasks !== true) return null;
    const worker = input.workerManager.getWorker(plugin.id);
    if (
      !worker ||
      !worker.supportedMethods.includes("environmentAcquireLease") ||
      !worker.supportedMethods.includes("environmentReleaseLease")
    ) {
      return null;
    }
    const warm =
      input.config.runnerLifecycleMode === "warm" &&
      driver.warmTaskVersion === 1 &&
      worker.supportedMethods.includes("environmentResumeLease");
    const lifecyclePolicy = warm
      ? { mode: "warm" as const, idleTimeoutMs: input.config.runnerIdleTimeoutMs ?? 300_000 }
      : { mode: "per_turn" as const, idleTimeoutMs: null };
    const key = buildPrewarmStandbyLeaseKey({
      companyId: input.companyId,
      agentId: input.agentId,
      environmentId: input.environmentId,
      pluginId: plugin.id,
      driverKey: input.config.driverKey,
      driverConfig: input.config.driverConfig,
      runnerIdleTimeoutMs: input.config.runnerIdleTimeoutMs,
      lifecycleMode: lifecyclePolicy.mode,
      workerProcessToken: worker.processToken ?? null,
    });
    if (registry.hasFresh(key, input.userId)) return { status: "already_fresh" };

    const ttlMs = input.ttlMs ?? resolvePrewarmStandbyLeaseTtlMs();
    const standbyRunId = randomUUID();
    const driverAcquireTimeoutMs =
      resolvePluginExecuteRpcTimeoutMs({
        requestedTimeoutMs: driver.defaultAcquireTimeoutMs,
        config: input.config.driverConfig,
      }) ?? 30_000;
    const workerRpcTimeoutMs = Math.min(
      driverAcquireTimeoutMs,
      Math.max(input.timeoutMs ?? 10_000, 30_000),
    );
    const releaseInFlightSlot = registry.tryAcquireInFlightSlot(input.companyId, input.userId);
    if (!releaseInFlightSlot) return null;
    forwardedToWorker = true;
    let workerAcquirePromise: Promise<unknown>;
    try {
      workerAcquirePromise = input.workerManager.call(
        plugin.id,
        "environmentAcquireLease",
        {
          driverKey: input.config.driverKey,
          companyId: input.companyId,
          environmentId: input.environmentId,
          issueId: null,
          config: input.config.driverConfig,
          runId: standbyRunId,
          agentId: input.agentId,
          adapterType: "paperclip_runner",
          ...(lifecyclePolicy.mode === "warm" ? { runnerLifecyclePolicy: lifecyclePolicy } : {}),
        },
        workerRpcTimeoutMs,
        undefined,
        input.onWorkerSettled,
      );
    } catch (err) {
      releaseInFlightSlot();
      throw err;
    }

    const releaseLease = (lease: PluginEnvironmentLease) => {
      if (!lease.providerLeaseId) return Promise.resolve();
      return releaseStandbyPluginEnvironmentLease({
        workerManager: input.workerManager,
        pluginId: plugin.id,
        companyId: input.companyId,
        environmentId: input.environmentId,
        config: input.config,
        providerLeaseId: lease.providerLeaseId,
        leaseMetadata: lease.metadata,
      });
    };

    let callerAbortedOrTimedOut = false;
    const settledAcquire = registry.trackBackgroundWork(
      workerAcquirePromise
        .then(
          async (rawLease) => {
            const lease = (rawLease ?? null) as PluginEnvironmentLease | null;
            if (callerAbortedOrTimedOut || input.signal?.aborted) {
              if (lease?.providerLeaseId) await releaseLease(lease);
              return null;
            }
            return lease;
          },
          () => null,
        )
        .finally(() => {
          releaseInFlightSlot();
        }),
    );

    let waitTimer: ReturnType<typeof setTimeout> | null = null;
    let removeAbort: (() => void) | null = null;
    const providerLease = await new Promise<PluginEnvironmentLease | null>((resolve) => {
      let finished = false;
      const done = (value: PluginEnvironmentLease | null, timedOutOrAborted: boolean) => {
        if (finished) return;
        finished = true;
        if (timedOutOrAborted) callerAbortedOrTimedOut = true;
        if (waitTimer) clearTimeout(waitTimer);
        removeAbort?.();
        resolve(value);
      };
      if (input.signal?.aborted) {
        done(null, true);
        return;
      }
      if (input.signal) {
        const onAbort = () => done(null, true);
        input.signal.addEventListener("abort", onAbort, { once: true });
        removeAbort = () => input.signal?.removeEventListener("abort", onAbort);
      }
      if (input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
        waitTimer = setTimeout(() => done(null, true), input.timeoutMs);
        waitTimer.unref?.();
      }
      void settledAcquire.then((lease) => done(lease, false));
    });

    if (!providerLease?.providerLeaseId) return null;

    if (providerLease.expiresAt !== undefined && providerLease.expiresAt !== null) {
      const parsedExpiryMs = Date.parse(providerLease.expiresAt);
      if (
        !Number.isFinite(parsedExpiryMs) ||
        parsedExpiryMs - Date.now() < ttlMs + PREWARM_STANDBY_LEASE_MIN_EXECUTION_REMAINING_MS
      ) {
        await releaseLease(providerLease);
        return null;
      }
    }

    if (input.signal?.aborted) {
      await releaseLease(providerLease);
      return null;
    }

    registry.register({
      key,
      userId: input.userId,
      standbyRunId,
      source: input.source,
      providerLease,
      ttlMs,
      onRelease: () => releaseLease(providerLease),
    });
    return { status: "acquired", providerLease, key, standbyRunId };
  } finally {
    if (!forwardedToWorker) {
      input.onWorkerSettled?.();
    }
  }
}

export async function destroyPluginEnvironmentLease(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  companyId: string;
  environmentId: string;
  issueId?: string | null;
  config: PluginEnvironmentConfig;
  providerLeaseId: string | null;
  leaseMetadata?: Record<string, unknown>;
}): Promise<void> {
  if (input.providerLeaseId) {
    defaultPluginTaskDescribeCache.invalidateByLease(input.companyId, input.providerLeaseId);
  }
  const { plugin } = await resolvePluginEnvironmentDriver(input);
  await input.workerManager.call(plugin.id, "environmentDestroyLease", {
    driverKey: input.config.driverKey,
    companyId: input.companyId,
    environmentId: input.environmentId,
    issueId: input.issueId ?? null,
    config: input.config.driverConfig,
    providerLeaseId: input.providerLeaseId,
    leaseMetadata: input.leaseMetadata,
  });
}

export async function realizePluginEnvironmentWorkspace(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  pluginId?: string | null;
  params: PluginEnvironmentRealizeWorkspaceParams;
  config: PluginEnvironmentConfig;
}): Promise<PluginEnvironmentRealizeWorkspaceResult> {
  const { plugin } = input.pluginId
    ? { plugin: { id: input.pluginId } }
    : await resolvePluginEnvironmentDriver({
        db: input.db,
        workerManager: input.workerManager,
        config: input.config,
      });
  return await input.workerManager.call(plugin.id, "environmentRealizeWorkspace", input.params);
}

export async function executePluginEnvironmentCommand(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  pluginId?: string | null;
  params: PluginEnvironmentExecuteParams;
  config: PluginEnvironmentConfig;
}): Promise<PluginEnvironmentExecuteResult> {
  const { plugin } = input.pluginId
    ? { plugin: { id: input.pluginId } }
    : await resolvePluginEnvironmentDriver({
        db: input.db,
        workerManager: input.workerManager,
        config: input.config,
      });
  return await input.workerManager.call(
    plugin.id,
    "environmentExecute",
    input.params,
    resolvePluginExecuteRpcTimeoutMs({
      requestedTimeoutMs: input.params.timeoutMs,
      config: input.config.driverConfig,
    }),
  );
}

export async function startPluginEnvironmentInteractiveSetup(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  config: PluginEnvironmentConfig;
  params: Omit<PluginEnvironmentStartInteractiveSetupParams, "driverKey" | "config">;
}): Promise<PluginEnvironmentInteractiveSetupSession> {
  const { plugin } = await resolvePluginEnvironmentDriver({
    db: input.db,
    workerManager: input.workerManager,
    config: input.config,
  });
  return await input.workerManager.call(plugin.id, "environmentStartInteractiveSetup", {
    ...input.params,
    driverKey: input.config.driverKey,
    config: input.config.driverConfig,
  }, resolvePluginExecuteRpcTimeoutMs({
    requestedTimeoutMs: undefined,
    config: input.config.driverConfig,
  }));
}

export async function getPluginEnvironmentInteractiveSetup(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  config: PluginEnvironmentConfig;
  params: Omit<PluginEnvironmentGetInteractiveSetupParams, "driverKey" | "config">;
}): Promise<PluginEnvironmentInteractiveSetupSession> {
  const { plugin } = await resolvePluginEnvironmentDriver({
    db: input.db,
    workerManager: input.workerManager,
    config: input.config,
  });
  return await input.workerManager.call(plugin.id, "environmentGetInteractiveSetup", {
    ...input.params,
    driverKey: input.config.driverKey,
    config: input.config.driverConfig,
  }, resolvePluginExecuteRpcTimeoutMs({
    requestedTimeoutMs: undefined,
    config: input.config.driverConfig,
  }));
}

export async function capturePluginEnvironmentTemplate(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  config: PluginEnvironmentConfig;
  params: Omit<PluginEnvironmentCaptureTemplateParams, "driverKey" | "config">;
}): Promise<PluginEnvironmentCaptureTemplateResult> {
  const { plugin } = await resolvePluginEnvironmentDriver({
    db: input.db,
    workerManager: input.workerManager,
    config: input.config,
  });
  return await input.workerManager.call(plugin.id, "environmentCaptureTemplate", {
    ...input.params,
    driverKey: input.config.driverKey,
    config: input.config.driverConfig,
  }, resolvePluginExecuteRpcTimeoutMs({
    requestedTimeoutMs: input.params.timeoutMs ?? undefined,
    config: input.config.driverConfig,
  }));
}

export async function cancelPluginEnvironmentInteractiveSetup(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  config: PluginEnvironmentConfig;
  params: Omit<PluginEnvironmentCancelInteractiveSetupParams, "driverKey" | "config">;
}): Promise<PluginEnvironmentCancelInteractiveSetupResult> {
  const { plugin } = await resolvePluginEnvironmentDriver({
    db: input.db,
    workerManager: input.workerManager,
    config: input.config,
  });
  return await input.workerManager.call(plugin.id, "environmentCancelInteractiveSetup", {
    ...input.params,
    driverKey: input.config.driverKey,
    config: input.config.driverConfig,
  }, resolvePluginExecuteRpcTimeoutMs({
    requestedTimeoutMs: undefined,
    config: input.config.driverConfig,
  }));
}

export async function deletePluginEnvironmentTemplate(input: {
  db: Db;
  workerManager: PluginWorkerManager;
  config: PluginEnvironmentConfig;
  params: Omit<PluginEnvironmentDeleteTemplateParams, "driverKey" | "config">;
}): Promise<PluginEnvironmentDeleteTemplateResult> {
  const { plugin } = await resolvePluginEnvironmentDriver({
    db: input.db,
    workerManager: input.workerManager,
    config: input.config,
  });
  return await input.workerManager.call(plugin.id, "environmentDeleteTemplate", {
    ...input.params,
    driverKey: input.config.driverKey,
    config: input.config.driverConfig,
  }, resolvePluginExecuteRpcTimeoutMs({
    requestedTimeoutMs: undefined,
    config: input.config.driverConfig,
  }));
}

const RPC_OVERHEAD_BUFFER_MS = 30_000;

export function resolvePluginExecuteRpcTimeoutMs(input: {
  requestedTimeoutMs?: number;
  config: Record<string, unknown>;
}): number | undefined {
  let baseMs: number | undefined;
  if (Number.isFinite(input.requestedTimeoutMs) && (input.requestedTimeoutMs ?? 0) > 0) {
    baseMs = Math.trunc(input.requestedTimeoutMs!);
  } else {
    const configTimeoutMs = typeof input.config.timeoutMs === "number" ? input.config.timeoutMs : null;
    if (configTimeoutMs && Number.isFinite(configTimeoutMs) && configTimeoutMs > 0) {
      baseMs = Math.trunc(configTimeoutMs);
    }
  }
  return baseMs != null ? baseMs + RPC_OVERHEAD_BUFFER_MS : undefined;
}
