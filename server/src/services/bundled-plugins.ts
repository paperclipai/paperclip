import path from "node:path";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { and, eq, ne, sql } from "drizzle-orm";
import { environmentLeases, sandboxCreationOperations, type Db } from "@paperclipai/db";
import { isCloudManagedInstance } from "./cloud-instance.js";
import { pluginManifestJson } from "./bundled-plugin-package.js";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { assertDistributionManifestCapabilities, readDistributionPluginCatalog, type DistributionPlugin } from "./distribution-plugin-catalog.js";

/**
 * Bundled plugin auto-provisioning.
 *
 * Managed-cloud instances receive a `plugins.autoInstall` key list through
 * `PAPERCLIP_MANAGED_CONFIG` (parsed fail-closed at startup — see
 * `managed-config.ts`). Each key maps to a plugin bundled into
 * the release image under the bundled catalog root. Nobody "installs" on a
 * managed instance: the control plane provisions, tenants use.
 *
 * Two distinct failure postures, deliberately split:
 *
 * 1. **Resolution (this file, `resolveBundledPluginInstalls`) fails to
 *    start.** An unknown key or a path that escapes the bundled catalog
 *    root is a configuration/security violation — a positive allowlist,
 *    not a lookup. Throwing here happens
 *    synchronously inside `createApp`, before the server listens, so a bad
 *    document refuses to start rather than silently widening what code can
 *    be loaded into the host.
 *
 * 2. **Installation (`ensureBundledPlugins`) is fail-safe.**
 *    Missing bundle on disk, install error, load error: caught, logged,
 *    and swallowed per entry so the server ALWAYS finishes booting. A
 *    degraded boot (one provider unavailable) is strictly preferable to a
 *    crash loop across a fleet.
 *
 * Removal of a key from `autoInstall` stops future installs but never
 * auto-uninstalls: there is intentionally no uninstall
 * path anywhere in this module.
 */

/** Default location of the bundled plugin catalog inside the release image. */
export const DEFAULT_BUNDLED_CATALOG_ROOT = "/app/packages/plugins";

/**
 * Env var that relocates the bundled catalog root (dev images, tests).
 */
export const BUNDLED_CATALOG_ROOT_ENV_VAR = "PAPERCLIP_BUNDLED_PLUGIN_ROOT";

export interface BundledPluginCatalogEntry {
  /** Key the managed config's `plugins.autoInstall` list uses. */
  key: string;
  /** Manifest id / registry `pluginKey` the bundle installs as. */
  pluginKey: string;
  /** Bundle location relative to the bundled catalog root. */
  relativePath: string;
  /**
   * Legacy absolute-path override honored for compatibility (the kubernetes
   * bundle predates the catalog). Overrides are still subject to catalog
   * containment when enforcement is on.
   */
  pathOverrideEnvVar?: string;
}

/**
 * The positive allowlist of plugins the control plane may auto-provision.
 * Keys outside this table can never be installed through this path,
 * regardless of what the managed config document says.
 */
export const BUNDLED_PLUGIN_CATALOG: readonly BundledPluginCatalogEntry[] = [
  {
    key: "boxd",
    pluginKey: "paperclip.boxd-sandbox-provider",
    relativePath: "sandbox-providers/boxd",
  },
  {
    key: "createos",
    pluginKey: "paperclip.createos-sandbox-provider",
    relativePath: "sandbox-providers/createos",
  },
  {
    key: "cloudflare",
    pluginKey: "paperclip.cloudflare-sandbox-provider",
    relativePath: "sandbox-providers/cloudflare",
  },
  {
    key: "codewire",
    pluginKey: "paperclip.codewire-sandbox-provider",
    relativePath: "sandbox-providers/codewire",
  },
  {
    key: "daytona",
    pluginKey: "paperclip.daytona-sandbox-provider",
    relativePath: "sandbox-providers/daytona",
  },
  {
    key: "e2b",
    pluginKey: "paperclip.e2b-sandbox-provider",
    relativePath: "sandbox-providers/e2b",
  },
  {
    key: "exe-dev",
    pluginKey: "paperclip.exe-dev-sandbox-provider",
    relativePath: "sandbox-providers/exe-dev",
  },
  {
    key: "kubernetes",
    pluginKey: "paperclip.kubernetes-sandbox-provider",
    relativePath: "sandbox-providers/kubernetes",
    pathOverrideEnvVar: "PAPERCLIP_KUBERNETES_PLUGIN_PATH",
  },
  {
    key: "modal",
    pluginKey: "paperclip.modal-sandbox-provider",
    relativePath: "sandbox-providers/modal",
  },
  {
    key: "novita",
    pluginKey: "paperclip.novita-sandbox-provider",
    relativePath: "sandbox-providers/novita",
  },
];

/**
 * Keys ensured on a self-hosted instance (no managed config present).
 * Exactly the pre-refactor behavior: the kubernetes sandbox provider is
 * auto-installed when its bundle is present, nothing else.
 */
export const SELF_HOSTED_AUTO_INSTALL_KEYS: readonly string[] = ["kubernetes"];

export function resolveManagedBundledPluginKeys(
  keys: readonly string[] | null | undefined,
  env: Record<string, string | undefined> = process.env,
): readonly string[] | null {
  return keys ?? (isCloudManagedInstance(env) ? [] : null);
}

export function resolveBundledCatalogRoot(
  env: Record<string, string | undefined>,
): string {
  const override = env[BUNDLED_CATALOG_ROOT_ENV_VAR]?.trim();
  return override ? override : DEFAULT_BUNDLED_CATALOG_ROOT;
}

export interface ResolvedBundledPlugin {
  key: string;
  pluginKey: string;
  /** Absolute path handed to `loader.installPlugin({ localPath })`. */
  localPath: string;
  /** Image-owned entries require exact manifest identity/version matching. */
  distribution?: DistributionPlugin;
}

/**
 * Canonicalize a path for containment comparison. Symlinks are resolved
 * when the path exists so a link inside the catalog cannot point install
 * resolution at a directory outside it; nonexistent paths fall back to a
 * lexical resolve (`..` segments still collapse).
 */
function canonicalize(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isInsideRoot(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve auto-install keys to concrete bundle paths.
 *
 * Throws — and the instance must refuse to start — when a key is not in
 * the bundled catalog, or when `enforceCatalogRoot` is set and the
 * resolved path escapes the catalog root. Callers pass
 * `enforceCatalogRoot: true` for managed (control-plane-driven) key lists
 * and `false` for the self-hosted built-in list, where the legacy
 * kubernetes path override may point anywhere (unchanged behavior).
 */
/**
 * Retired built-in auto-install keys that migrated into image-owned
 * distribution plugins. During rolling fleet upgrades, older managed configs
 * that still list a retired key automatically resolve to its superseding
 * distribution plugin when present (or skip cleanly if that distribution
 * bundle is absent), and provisioning soft-retires the legacy built-in row so
 * startup does not attempt to load a removed built-in bundle.
 */
export const RETIRED_BUNDLED_PLUGIN_ALIASES: Readonly<
  Record<
    string,
    {
      driverKey: string;
      distributionKey: string;
      retiredPluginKey: string;
      replacementPluginKey: string;
    }
  >
> = {
  "azure-foundry": {
    driverKey: "azure-foundry",
    distributionKey: "byoc",
    retiredPluginKey: "paperclip.azure-foundry-sandbox-provider",
    replacementPluginKey: "paperclip-cloud.plugin-byoc",
  },
};

export interface SupersededSandboxProviderHandoverInput {
  driverKey: string;
  fromPluginId: string;
  fromPluginKey: string;
  toPluginId: string;
  toPluginKey: string;
}

export async function handoverSupersededSandboxProviderState(
  db: Db,
  input: SupersededSandboxProviderHandoverInput,
): Promise<{ leasesUpdated: number; creationOperationsUpdated: number }> {
  return db.transaction(async (tx) => {
    const updatedLeases = await tx
      .update(environmentLeases)
      .set({
        metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || jsonb_build_object('pluginId', ${input.toPluginId}::text, 'pluginKey', ${input.toPluginKey}::text)`,
        updatedAt: new Date(),
      })
      .where(
        and(
          sql`coalesce(${environmentLeases.provider}, ${environmentLeases.metadata}->>'provider') = ${input.driverKey}`,
          sql`(${environmentLeases.metadata}->>'pluginId' = ${input.fromPluginId} or ${environmentLeases.metadata}->>'pluginKey' = ${input.fromPluginKey})`,
        ),
      )
      .returning({ id: environmentLeases.id });

    const updatedOperations = await tx
      .update(sandboxCreationOperations)
      .set({
        pluginId: input.toPluginId,
        metadata: sql`case when coalesce(${sandboxCreationOperations.metadata}, '{}'::jsonb) ? 'pluginId' or coalesce(${sandboxCreationOperations.metadata}, '{}'::jsonb) ? 'pluginKey' then coalesce(${sandboxCreationOperations.metadata}, '{}'::jsonb) || jsonb_build_object('pluginId', ${input.toPluginId}::text, 'pluginKey', ${input.toPluginKey}::text) else ${sandboxCreationOperations.metadata} end`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(sandboxCreationOperations.driverKey, input.driverKey),
          ne(sandboxCreationOperations.state, "resolved"),
          sql`(${sandboxCreationOperations.pluginId} = ${input.fromPluginId}::uuid or ${sandboxCreationOperations.metadata}->>'pluginId' = ${input.fromPluginId} or ${sandboxCreationOperations.metadata}->>'pluginKey' = ${input.fromPluginKey})`,
        ),
      )
      .returning({ id: sandboxCreationOperations.id });

    return {
      leasesUpdated: updatedLeases.length,
      creationOperationsUpdated: updatedOperations.length,
    };
  });
}

export function resolveBundledPluginInstalls(
  keys: readonly string[],
  opts: {
    catalogRoot: string;
    env: Record<string, string | undefined>;
    enforceCatalogRoot: boolean;
    distributionPlugins?: readonly DistributionPlugin[];
  },
): ResolvedBundledPlugin[] {
  const resolved: ResolvedBundledPlugin[] = [];
  const seen = new Set<string>();
  const canonicalRoot = canonicalize(opts.catalogRoot);
  const distributionPlugins = opts.distributionPlugins ?? readDistributionPluginCatalog(opts.catalogRoot, BUNDLED_PLUGIN_CATALOG);
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = BUNDLED_PLUGIN_CATALOG.find((candidate) => candidate.key === key);
    if (!entry) {
      const distribution = distributionPlugins.find((candidate) => candidate.key === key);
      if (distribution) {
        resolved.push({ key, pluginKey: distribution.pluginKey, localPath: distribution.localPath, distribution });
        continue;
      }
      const retiredAlias = Object.prototype.hasOwnProperty.call(RETIRED_BUNDLED_PLUGIN_ALIASES, key)
        ? RETIRED_BUNDLED_PLUGIN_ALIASES[key]
        : undefined;
      if (retiredAlias) {
        const replacement = distributionPlugins.find(
          (candidate) => candidate.key === retiredAlias.distributionKey,
        );
        if (replacement && !seen.has(replacement.key)) {
          seen.add(replacement.key);
          resolved.push({
            key: replacement.key,
            pluginKey: replacement.pluginKey,
            localPath: replacement.localPath,
            distribution: replacement,
          });
        }
        continue;
      }
      const known = BUNDLED_PLUGIN_CATALOG.map((candidate) => candidate.key).join(", ");
      throw new Error(
        `bundled plugin auto-install key "${key}" is not in the bundled catalog (known keys: ${known}); refusing to start`,
      );
    }
    const override = entry.pathOverrideEnvVar
      ? opts.env[entry.pathOverrideEnvVar]?.trim()
      : undefined;
    const localPath = override
      ? path.resolve(override)
      : path.resolve(opts.catalogRoot, entry.relativePath);
    if (opts.enforceCatalogRoot && !isInsideRoot(canonicalize(localPath), canonicalRoot)) {
      throw new Error(
        `bundled plugin "${key}" resolves to "${localPath}", outside the bundled catalog root "${opts.catalogRoot}"; refusing to start`,
      );
    }
    resolved.push({ key: entry.key, pluginKey: entry.pluginKey, localPath: opts.enforceCatalogRoot ? canonicalize(localPath) : localPath });
  }
  return resolved;
}

interface RegistryPluginRow {
  id: string;
  pluginKey: string;
  status: string;
  version: string;
  manifestJson: PaperclipPluginManifestV1;
  packagePath?: string | null;
  lastError?: string | null;
}

export interface BundledPluginProvisionerDeps {
  registry: {
    getByKey(pluginKey: string): Promise<RegistryPluginRow | null>;
    update(
      id: string,
      data: { version?: string; manifest?: PaperclipPluginManifestV1; packagePath?: string; status?: "upgrade_pending" },
    ): Promise<unknown>;
    updateStatus(id: string, input: { status: "ready" | "uninstalled"; lastError: string | null }): Promise<unknown>;
    wasOperatorDisabled?: (pluginId: string) => Promise<boolean>;
  };
  loader: {
    installPlugin(options: { localPath: string }): Promise<{
      manifest: { id: string } | null;
    }>;
    loadManifest(packagePath: string): Promise<PaperclipPluginManifestV1 | null>;
  };
  lifecycle: {
    load(pluginId: string): Promise<unknown>;
  };
  logger: {
    info(obj: unknown, msg?: string): void;
    warn(obj: unknown, msg?: string): void;
    error(obj: unknown, msg?: string): void;
  };
  /** Overridable for tests; defaults to checking `dist/manifest.js`. */
  bundleManifestExists?: (localPath: string) => boolean;
  /**
   * Optional transactional handover hook that transfers saved sandbox leases
   * and in-flight creation operations pinned to a superseded built-in plugin
   * (`metadata.pluginId` / `plugin_id`) over to the active replacement plugin
   * strictly before retiring the superseded row.
   */
  handoverSandboxProviderState?: (
    input: SupersededSandboxProviderHandoverInput,
  ) => Promise<{ leasesUpdated: number; creationOperationsUpdated: number }>;
}

function defaultBundleManifestExists(localPath: string): boolean {
  return fs.existsSync(path.join(localPath, "dist", "manifest.js"));
}

function withoutDisplayDescriptions(manifest: PaperclipPluginManifestV1): unknown {
  const copy = pluginManifestJson(manifest) as unknown as Record<string, unknown>;
  const removeDescription = (value: unknown) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const object = value as Record<string, unknown>;
      if (typeof object.description === "string") delete object.description;
    }
  };
  removeDescription(copy);
  if (Array.isArray(copy.environmentDrivers)) for (const driver of copy.environmentDrivers) {
    removeDescription(driver);
    const schema = driver?.configSchema;
    removeDescription(schema);
    if (schema?.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
      for (const property of Object.values(schema.properties)) removeDescription(property);
    }
  }
  return copy;
}

/**
 * Reconcile a present bundled plugin's persisted manifest with the shipped
 * bundle. The bundle is part of the release image, so its manifest is the
 * source of truth. When the bundle declares a version that differs from the
 * persisted version, update the stored manifest and version. Distribution
 * entries also adopt the image's package path, including same-version installs.
 * This propagates
 * a manifest change (for example a new driver capability) to an existing
 * install that the auto-install path skips.
 *
 * The step is fail-safe. A missing bundle, a manifest read error, or a
 * database error is caught, logged, and swallowed, so boot always completes.
 * The step updates only the stored manifest row; it never restarts the worker.
 */
async function reconcileBundledPluginManifest(
  existing: RegistryPluginRow,
  install: ResolvedBundledPlugin,
  deps: BundledPluginProvisionerDeps,
  bundleManifestExists: (localPath: string) => boolean,
  verifiedManifest?: PaperclipPluginManifestV1,
  preservePackagePath = false,
  autoApproveDistributionCapabilities = false,
): Promise<"ok" | "upgrade_pending" | "failed"> {
  try {
    // Managed reinstalls take the install path instead; this branch means the
    // operator's uninstall must be retained, including its status.
    if (install.distribution && existing.status === "uninstalled") return "ok";
    if (!verifiedManifest && !bundleManifestExists(install.localPath)) return "ok";
    const bundleManifest = verifiedManifest ?? await deps.loader.loadManifest(install.localPath);
    if (!bundleManifest) return "ok";
    let requiresApproval = false;
    if (install.distribution) {
      assertDistributionManifestCapabilities(bundleManifest);
      if (!autoApproveDistributionCapabilities) {
        const approved = new Set(existing.manifestJson.capabilities ?? []);
        requiresApproval = bundleManifest.capabilities.some((capability) => !approved.has(capability));
      }
    }
    const rebindPackage = !preservePackagePath && install.distribution && existing.packagePath !== install.localPath && existing.status !== "uninstalled";
    const refreshDistribution = install.distribution && !isDeepStrictEqual(bundleManifest, existing.manifestJson);
    const refreshDescriptions = !install.distribution && !["uninstalled", "upgrade_pending"].includes(existing.status) &&
      !isDeepStrictEqual(pluginManifestJson(bundleManifest), pluginManifestJson(existing.manifestJson)) &&
      isDeepStrictEqual(withoutDisplayDescriptions(bundleManifest), withoutDisplayDescriptions(existing.manifestJson));
    if (bundleManifest.version === existing.version && !rebindPackage && !requiresApproval && !refreshDistribution && !refreshDescriptions) return "ok";
    await deps.registry.update(existing.id, {
      version: bundleManifest.version,
      manifest: bundleManifest,
      ...(rebindPackage ? { packagePath: install.localPath } : {}),
      // Persist the replacement and its approval gate in one write. A crash
      // between separate manifest/status updates must never grant capabilities.
      ...(requiresApproval ? { status: "upgrade_pending" as const } : {}),
    });
    deps.logger.info(
      {
        pluginKey: install.pluginKey,
        fromVersion: existing.version,
        toVersion: bundleManifest.version,
        ...(rebindPackage ? { packagePath: install.localPath } : {}),
      },
      "reconciled bundled plugin manifest to the shipped bundle version",
    );
    return requiresApproval ? "upgrade_pending" : "ok";
  } catch (err) {
    deps.logger.error(
      { err, pluginKey: install.pluginKey },
      "Failed to reconcile bundled plugin manifest; continuing boot with the stored manifest",
    );
    return "failed";
  }
}

/**
 * Re-enable a bundled plugin that a previous boot left in `error`.
 *
 * `error` is not an operator choice: the loader records it when activation
 * fails (for example the worker's `initialize` RPC timed out once) and it
 * also switches off the worker's auto-restart. Every automatic path
 * afterwards (`loadAll()`, the lazy worker recovery, the run lease) only
 * considers `ready` plugins, so a bundled plugin in `error` stays unusable
 * across restarts until an operator enables it by hand, and every run that
 * needs its provider fails with "that plugin is currently error". The bundle
 * ships with the release image and is expected to work, so one fresh attempt
 * per boot is the right default: the row goes back to `ready` (with its
 * `lastError` cleared), and the startup `loadAll()` activates it. If
 * activation fails again the loader marks `error` again and nothing retries
 * until the next boot, so this cannot loop within one process.
 *
 * This is a plain registry status reset, not `lifecycle.enable()`: the
 * lifecycle call would emit `plugin.enabled` before `loadAll()` has started
 * the worker, and a consumer of that event (the dev watcher, activity
 * listeners) would act on a plugin that may still fail to activate.
 * Activation, and its own events, stay with `loadAll()`.
 *
 * Fail-safe like the rest of the provisioner: a failed status reset is
 * logged and boot continues with the plugin unavailable.
 */
async function reenableErroredBundledPlugin(
  existing: RegistryPluginRow,
  install: ResolvedBundledPlugin,
  deps: BundledPluginProvisionerDeps,
): Promise<boolean> {
  deps.logger.warn(
    {
      pluginId: existing.id,
      pluginKey: install.pluginKey,
      lastError: existing.lastError ?? null,
    },
    "bundled plugin is in error status from a previous activation; re-enabling it for this boot",
  );
  try {
    await deps.registry.updateStatus(existing.id, { status: "ready", lastError: null });
    deps.logger.info(
      { pluginId: existing.id, pluginKey: install.pluginKey },
      "bundled plugin reset to ready; the startup loader will activate it",
    );
    return true;
  } catch (err) {
    deps.logger.error(
      { err, pluginId: existing.id, pluginKey: install.pluginKey },
      "Failed to re-enable errored bundled plugin; continuing boot (degraded: plugin unavailable)",
    );
    return false;
  }
}

async function approvePendingDistributionPlugin(
  existing: RegistryPluginRow,
  install: ResolvedBundledPlugin,
  deps: BundledPluginProvisionerDeps,
): Promise<boolean> {
  try {
    if (!deps.registry.wasOperatorDisabled) {
      deps.logger.warn(
        { pluginId: existing.id, pluginKey: install.pluginKey },
        "operator disable history lookup is unavailable; leaving managed distribution plugin upgrade_pending",
      );
      return false;
    }
    if (await deps.registry.wasOperatorDisabled(existing.id)) {
      deps.logger.info(
        { pluginId: existing.id, pluginKey: install.pluginKey },
        "managed distribution plugin was previously disabled by an operator; leaving upgrade_pending",
      );
      return false;
    }
    deps.logger.info(
      {
        pluginId: existing.id,
        pluginKey: install.pluginKey,
        version: install.distribution?.version ?? existing.version,
      },
      "managed distribution plugin is upgrade_pending; auto-approving to ready for this boot",
    );
    await deps.registry.updateStatus(existing.id, { status: "ready", lastError: null });
    deps.logger.info(
      { pluginId: existing.id, pluginKey: install.pluginKey },
      "managed distribution plugin promoted to ready; the startup loader will activate it",
    );
    return true;
  } catch (err) {
    deps.logger.error(
      { err, pluginId: existing.id, pluginKey: install.pluginKey },
      "Failed to auto-approve managed distribution plugin; continuing boot (degraded: plugin unavailable)",
    );
    return false;
  }
}

/**
 * Ensure each resolved bundled plugin is installed and loaded.
 *
 * Same mechanism the kubernetes bundle has always used: in-process
 * `loader.installPlugin({ localPath })` at boot — no HTTP, no user, no
 * role. Fully fail-safe per entry: any disk/install/load
 * failure is caught, logged, and swallowed so boot always completes.
 *
 * Skip semantics:
 * - A plugin present in any non-uninstalled state is skipped, so an
 *   operator-disabled plugin is not silently re-enabled on reboot. Before the
 *   skip, the persisted manifest is reconciled to the shipped bundle version
 *   (see `reconcileBundledPluginManifest`).
 * - The one exception is `error`, which the loader sets when an activation
 *   fails and which no automatic path ever clears. A bundled plugin in
 *   `error` is moved back to `ready` once per boot so `loadAll()` gets a
 *   fresh attempt (see `reenableErroredBundledPlugin`).
 * - A soft-uninstalled plugin is reinstalled only when
 *   `reinstallUninstalled` is set (managed mode, where the control plane
 *   owns provisioning). Self-hosted keeps the pre-refactor behavior of
 *   leaving an operator's uninstall alone.
 */
async function retireSupersededBundledPluginsForInstall(
  install: ResolvedBundledPlugin,
  replacement: { id: string; manifest: PaperclipPluginManifestV1 | undefined },
  deps: BundledPluginProvisionerDeps,
): Promise<void> {
  if (!install.distribution) return;
  for (const alias of Object.values(RETIRED_BUNDLED_PLUGIN_ALIASES)) {
    if (alias.distributionKey !== install.key) continue;
    const declaresReplacementDriver = replacement.manifest?.environmentDrivers?.some(
      (driver) => driver.driverKey === alias.driverKey && driver.kind === "sandbox_provider",
    );
    if (!declaresReplacementDriver) continue;
    try {
      const legacy = await deps.registry.getByKey(alias.retiredPluginKey);
      if (!legacy) continue;
      if (deps.handoverSandboxProviderState) {
        await deps.handoverSandboxProviderState({
          driverKey: alias.driverKey,
          fromPluginId: legacy.id,
          fromPluginKey: alias.retiredPluginKey,
          toPluginId: replacement.id,
          toPluginKey: install.pluginKey,
        });
      }
      if (legacy.status === "uninstalled") continue;
      await deps.registry.updateStatus(legacy.id, { status: "uninstalled", lastError: null });
      deps.logger.info(
        {
          retiredPluginId: legacy.id,
          retiredPluginKey: alias.retiredPluginKey,
          supersededByPluginId: replacement.id,
          supersededByPluginKey: install.pluginKey,
        },
        "retired superseded built-in plugin after handing over saved leases to distribution replacement",
      );
    } catch (err) {
      deps.logger.error(
        { err, retiredPluginKey: alias.retiredPluginKey, supersededByPluginKey: install.pluginKey },
        "Failed to retire superseded built-in plugin; continuing boot",
      );
    }
  }
}

export async function ensureBundledPlugins(
  installs: readonly ResolvedBundledPlugin[],
  deps: BundledPluginProvisionerDeps,
  opts: {
    reinstallUninstalled: boolean;
    preservePackagePath?: boolean;
    autoApproveDistributionCapabilities?: boolean;
    recoverUpgradePendingDistributionPlugins?: boolean;
  },
): Promise<void> {
  const bundleManifestExists = deps.bundleManifestExists ?? defaultBundleManifestExists;
  for (const install of installs) {
    try {
      let verifiedManifest: PaperclipPluginManifestV1 | undefined;
      if (install.distribution) {
        const manifest = await deps.loader.loadManifest(install.localPath);
        if (manifest?.id !== install.pluginKey || manifest.version !== install.distribution.version) {
          throw new Error("Distribution manifest does not match its catalog identity/version");
        }
        verifiedManifest = manifest;
      }
      const existing = await deps.registry.getByKey(install.pluginKey);
      if (existing && (existing.status !== "uninstalled" || !opts.reinstallUninstalled)) {
        // The bundle ships with the release image, so its manifest is the
        // source of truth for a present plugin. Reconcile the persisted
        // manifest when the shipped bundle declares a different version. Without
        // this step a manifest capability added to a bundle never reaches an
        // existing install, because the auto-install below skips a present
        // plugin. Distribution entries also replace a legacy/npm package path
        // before loadAll resolves the worker. Configuration and status stay put.
        const reconciledStatus = await reconcileBundledPluginManifest(
          existing,
          install,
          deps,
          bundleManifestExists,
          verifiedManifest,
          opts.preservePackagePath,
          opts.autoApproveDistributionCapabilities,
        );
        if (reconciledStatus === "upgrade_pending" || reconciledStatus === "failed") continue;
        const replacementManifest = verifiedManifest ?? existing.manifestJson;
        if (existing.status === "error") {
          const reenabled = await reenableErroredBundledPlugin(existing, install, deps);
          if (reenabled) {
            await retireSupersededBundledPluginsForInstall(
              install,
              { id: existing.id, manifest: replacementManifest },
              deps,
            );
          }
          continue;
        }
        if (
          opts.autoApproveDistributionCapabilities &&
          opts.recoverUpgradePendingDistributionPlugins &&
          install.distribution &&
          existing.status === "upgrade_pending"
        ) {
          const approved = await approvePendingDistributionPlugin(existing, install, deps);
          if (approved) {
            await retireSupersededBundledPluginsForInstall(
              install,
              { id: existing.id, manifest: replacementManifest },
              deps,
            );
          }
          continue;
        }
        if (existing.status === "ready") {
          await retireSupersededBundledPluginsForInstall(
            install,
            { id: existing.id, manifest: replacementManifest },
            deps,
          );
        }
        deps.logger.info(
          { pluginKey: install.pluginKey, status: existing.status },
          "bundled plugin already present; skipping auto-install",
        );
        continue;
      }
      // Skip silently when the bundle is absent (e.g. local dev or an image
      // built without the plugin). Not an error condition.
      if (!verifiedManifest && !bundleManifestExists(install.localPath)) {
        deps.logger.info(
          { pluginKey: install.pluginKey, pluginPath: install.localPath },
          "bundled plugin bundle not present; skipping auto-install",
        );
        continue;
      }
      deps.logger.info(
        { pluginKey: install.pluginKey, pluginPath: install.localPath },
        "auto-installing bundled plugin",
      );
      const discovered = await deps.loader.installPlugin({ localPath: install.localPath });
      if (!discovered.manifest) {
        deps.logger.error(
          { pluginKey: install.pluginKey },
          "bundled plugin installed but manifest is missing",
        );
        continue;
      }
      // Transition installed -> ready. Whether this also starts the worker
      // depends on the injected lifecycle manager: one built with a
      // runtime-capable loader activates here; the boot-time manager in
      // app.ts is not, so at startup this only records `ready` and the
      // worker is started exactly once by the subsequent loader.loadAll().
      const installed = await deps.registry.getByKey(discovered.manifest.id);
      if (installed) {
        await deps.lifecycle.load(installed.id);
        await retireSupersededBundledPluginsForInstall(
          install,
          { id: installed.id, manifest: verifiedManifest ?? installed.manifestJson },
          deps,
        );
        deps.logger.info(
          { pluginId: installed.id, pluginKey: installed.pluginKey },
          "bundled plugin auto-installed and loaded",
        );
      } else {
        deps.logger.error(
          { pluginKey: install.pluginKey },
          "bundled plugin installed but not found in registry",
        );
      }
    } catch (err) {
      deps.logger.error(
        { err, pluginKey: install.pluginKey },
        "Failed to auto-install bundled plugin; continuing boot (degraded: plugin unavailable)",
      );
    }
  }
}
