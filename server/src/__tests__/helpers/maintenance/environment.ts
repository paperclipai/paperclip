import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeRuntimeAssetTree } from "../../../services/native-runtime/runtime-asset-retention.js";
import { getEmbeddedPostgresTestSupport, type EmbeddedPostgresTestSupport } from "../embedded-postgres.js";

export async function maintenanceDatabaseSupport(databaseUrl?: string): Promise<EmbeddedPostgresTestSupport> {
  return databaseUrl ? { supported: true } : getEmbeddedPostgresTestSupport();
}

export async function createMaintenanceArtifacts(root = tmpdir()) {
  const directory = await mkdtemp(path.join(root, "paperclip-maintenance-"));
  const retainedDirectory = process.env.PAPERCLIP_MAINTENANCE_KEEP_ARTIFACTS === "1" ? directory : undefined;
  let disposal: Promise<void> | undefined;
  return {
    directory,
    retainedDirectory,
    dispose() {
      return disposal ??= (async () => {
        if (retainedDirectory) process.stdout.write(`[maintenance-test] retained artifacts: ${retainedDirectory}\n`);
        else {
          try {
            await rm(directory, { recursive: true, force: true });
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | null)?.code;
            if (code !== "EACCES" && code !== "EPERM" && code !== "ENOTEMPTY") throw error;
            // Real runs started by startMaintenanceServer materialize read-only
            // runtime-context bundle directories under instances/<id>/runtime-context-assets,
            // which plain rm fails to unlink with EACCES on POSIX.
            const instancesDir = path.join(directory, "instances");
            const entries = await readdir(instancesDir, { withFileTypes: true }).catch(() => []);
            for (const entry of entries) {
              if (entry.isDirectory()) {
                await removeRuntimeAssetTree(path.join(instancesDir, entry.name, "runtime-context-assets"));
              }
            }
            await rm(directory, { recursive: true, force: true });
          }
        }
      })();
    },
  };
}
