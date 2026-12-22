import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * When OpenCode bootstraps a project it installs `@opencode-ai/plugin` into
 * its global config directory, even when no plugin is configured. OpenCode
 * 1.18 runs that install with npm's Arborist inside the `opencode serve`
 * process: it downloads about 100 MB of packages into a fresh npm cache and
 * keeps OpenCode's event loop busy while it allocates. OpenCode then stops
 * answering, and a sandbox with an 8 GiB limit can reach it within a minute.
 *
 * OpenCode skips the install when the directory has `node_modules` and a
 * `package-lock.json` whose root entry lists every dependency it would add.
 * The runner pins OpenCode and loads only local plugin files, which import
 * nothing from that package, so the dependency is recorded as installed.
 */
export const OPENCODE_CONFIG_DEPENDENCY = "@opencode-ai/plugin";

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

function listsDependency(lock: unknown): boolean {
  if (!lock || typeof lock !== "object") return false;
  const root = (lock as { packages?: Record<string, unknown> }).packages?.[""];
  if (!root || typeof root !== "object") return false;
  return DEPENDENCY_FIELDS.some((field) => {
    const dependencies = (root as Record<string, unknown>)[field];
    return Boolean(dependencies && typeof dependencies === "object" && OPENCODE_CONFIG_DEPENDENCY in dependencies);
  });
}

/** Record OpenCode's config dependency as installed so OpenCode does not install it at startup. */
export async function markOpenCodeConfigDependenciesInstalled(configDirectory: string): Promise<void> {
  await mkdir(join(configDirectory, "node_modules"), { recursive: true, mode: 0o700 });
  const lockPath = join(configDirectory, "package-lock.json");
  const existing = await readFile(lockPath, "utf8").then(
    (text) => { try { return JSON.parse(text) as unknown; } catch { return null; } },
    (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; },
  );
  // Keep a lock that already satisfies OpenCode, including one a completed install wrote.
  if (listsDependency(existing)) return;
  const lock = { lockfileVersion: 3, packages: { "": { dependencies: { [OPENCODE_CONFIG_DEPENDENCY]: "*" } } } };
  const temporary = `${lockPath}.${process.pid}.${randomBytes(6).toString("hex")}`;
  await writeFile(temporary, `${JSON.stringify(lock)}\n`, { mode: 0o600 });
  await rename(temporary, lockPath);
}
