import path from "node:path";
import { ensureBundledPlugins, type BundledPluginProvisionerDeps } from "./bundled-plugins.js";

/**
 * Operator-listed local plugin folders, ensured at boot on a self-hosted
 * instance.
 *
 * `PAPERCLIP_LOCAL_PLUGIN_AUTOINSTALL` holds absolute plugin folders separated
 * by `:`. Each folder goes through the same in-process path as a bundled
 * plugin (`ensureBundledPlugins`): no HTTP, no user. The plugin key comes from
 * the folder's own manifest, so no catalog entry is needed.
 *
 * - Not installed: install from the folder, then `ready`.
 * - Present: skip, but reconcile the stored manifest when the folder's
 *   version differs, and move `error` back to `ready`.
 * - Uninstalled: left alone (the operator's choice).
 * - Fail-safe per entry: a bad folder logs an error and boot goes on.
 */
export const LOCAL_PLUGIN_AUTOINSTALL_ENV_VAR = "PAPERCLIP_LOCAL_PLUGIN_AUTOINSTALL";

export function parseLocalPluginAutoInstallPaths(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const entries = (env[LOCAL_PLUGIN_AUTOINSTALL_ENV_VAR] ?? "")
    .split(":")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return [...new Set(entries)];
}

export async function ensureLocalPluginAutoInstalls(
  paths: readonly string[],
  deps: BundledPluginProvisionerDeps,
): Promise<void> {
  for (const localPath of paths) {
    try {
      if (!path.isAbsolute(localPath)) {
        throw new Error(`${LOCAL_PLUGIN_AUTOINSTALL_ENV_VAR} entries must be absolute paths`);
      }
      const manifest = await deps.loader.loadManifest(localPath);
      if (!manifest) throw new Error("No Paperclip plugin manifest found in the folder");
      await ensureBundledPlugins(
        [{ key: manifest.id, pluginKey: manifest.id, localPath }],
        // The manifest was just read from this folder; it need not sit at dist/manifest.js.
        { ...deps, bundleManifestExists: () => true },
        { reinstallUninstalled: false },
      );
    } catch (err) {
      deps.logger.error(
        { err, pluginPath: localPath },
        "Failed to auto-install local plugin; continuing boot (degraded: plugin unavailable)",
      );
    }
  }
}
