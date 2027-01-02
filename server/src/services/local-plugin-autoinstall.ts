import path from "node:path";
import { ensureBundledPlugins, type BundledPluginProvisionerDeps } from "./bundled-plugins.js";

/**
 * Operator-listed local plugin folders, ensured at boot on a self-hosted
 * instance.
 *
 * `PAPERCLIP_LOCAL_PLUGIN_AUTOINSTALL` holds absolute plugin folders separated
 * by the platform path delimiter (`path.delimiter`: `:` on Linux and macOS,
 * `;` on Windows, as in `PATH`). Each folder goes through the same in-process
 * path as a bundled plugin (`ensureBundledPlugins`): no HTTP, no user. The
 * plugin key comes from the folder's own manifest, so no catalog entry is
 * needed.
 *
 * - Not installed: install from the folder, then `ready`.
 * - Present: keep it, but point it at the listed folder when the folder
 *   changed (so its code loads from there), reconcile the stored manifest
 *   when the folder's version differs, and move `error` back to `ready`.
 * - Uninstalled: left alone (the operator's choice).
 * - Fail-safe per entry: a bad folder logs an error and boot goes on.
 */
export const LOCAL_PLUGIN_AUTOINSTALL_ENV_VAR = "PAPERCLIP_LOCAL_PLUGIN_AUTOINSTALL";

export function parseLocalPluginAutoInstallPaths(
  env: Record<string, string | undefined> = process.env,
  delimiter: string = path.delimiter,
): string[] {
  const entries = (env[LOCAL_PLUGIN_AUTOINSTALL_ENV_VAR] ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return [...new Set(entries)];
}

export async function ensureLocalPluginAutoInstalls(
  paths: readonly string[],
  deps: Omit<BundledPluginProvisionerDeps, "registry"> & {
    registry: BundledPluginProvisionerDeps["registry"] & {
      listInstalled(): Promise<Array<{ id: string; pluginKey: string; packagePath?: string | null }>>;
    };
  },
): Promise<void> {
  const fail = (err: unknown, pluginPath: string) => deps.logger.error(
    { err, pluginPath },
    "Failed to auto-install local plugin; continuing boot (degraded: plugin unavailable)",
  );
  // Keyed by plugin, so the last folder wins when two hold the same plugin.
  const folders = new Map<string, string>();
  for (const localPath of paths) {
    try {
      if (!path.isAbsolute(localPath)) {
        throw new Error(`${LOCAL_PLUGIN_AUTOINSTALL_ENV_VAR} entries must be absolute paths`);
      }
      const manifest = await deps.loader.loadManifest(localPath);
      if (!manifest) throw new Error("No Paperclip plugin manifest found in the folder");
      folders.set(manifest.id, localPath);
    } catch (err) {
      fail(err, localPath);
    }
  }
  if (folders.size === 0) return;

  const installed = new Map<string, { id: string; packagePath?: string | null }>();
  try {
    for (const plugin of await deps.registry.listInstalled()) installed.set(plugin.pluginKey, plugin);
  } catch (err) {
    for (const localPath of folders.values()) fail(err, localPath);
    return;
  }

  for (const [pluginKey, localPath] of folders) {
    try {
      const existing = installed.get(pluginKey);
      if (existing && existing.packagePath !== localPath) {
        await deps.registry.update(existing.id, { packagePath: localPath });
        deps.logger.info(
          { pluginId: existing.id, pluginKey, fromPackagePath: existing.packagePath ?? null, toPackagePath: localPath },
          "moved local plugin to its configured folder",
        );
      }
      await ensureBundledPlugins(
        [{ key: pluginKey, pluginKey, localPath }],
        // The manifest was just read from this folder; it need not sit at dist/manifest.js.
        { ...deps, bundleManifestExists: () => true },
        { reinstallUninstalled: false },
      );
    } catch (err) {
      fail(err, localPath);
    }
  }
}
