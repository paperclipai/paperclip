import { logger } from "../middleware/logger.js";
import { EXCLUDED_DEPENDENCY_MARKERS } from "./remote-workspace-readonly-inventory.js";
import type { RemoteWorkspaceTarget } from "./remote-workspace-transport.js";

export type ManagedSandboxCacheReclaimResult = {
  changed: boolean;
  confirmed: boolean;
  removedPaths: string[];
};

const HOME_CACHE_RELATIVE_PATHS = [
  ".pnpm-store",
  ".npm/_cacache",
  ".cache/pnpm",
  ".cache/npm",
  ".cache/yarn",
  ".cache/pip",
  ".cache/uv",
  ".cache/ms-playwright",
  ".cargo/registry/cache",
] as const;

const DEFAULT_HOME_PREFIX_ALLOWLIST = ["/home/", "/root"] as const;

/**
 * Reclaims well-known regenerable package-manager caches and untracked dependency
 * directories (the exact dependency directories workspace snapshots already exclude)
 * inside a managed sandbox when saving fails because the sandbox disk is full.
 *
 * Safety invariants:
 * - Managed sandboxes only (`target.transport === "sandbox"`); never touches a local host.
 * - Resolves every candidate with `realpath` and verifies canonical equality (`real === target`),
 *   so symlinked ancestors or leaf symlinks can never redirect deletion outside the intended path.
 * - Uses the nearest enclosing Git repository for tracked-file checks, failing closed on any error.
 * - Needs zero free disk space (performs only stat/realpath/readdir/git-ls-files/rm).
 */
const RECLAIM_MANAGED_SANDBOX_CACHES_SCRIPT = String.raw`
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const cp = require("node:child_process");

const homeCachePaths = ${JSON.stringify(HOME_CACHE_RELATIVE_PATHS)};
// Shared source of truth from remote-workspace-readonly-inventory.ts so cache
// reclamation never drifts from the snapshot exclusion rule.
const excludedDependencyMarkers = ${JSON.stringify(EXCLUDED_DEPENDENCY_MARKERS)};
const MAX_SCAN_ENTRIES = 50000;
const MAX_SCAN_DEPTH = 6;

const gitLsFiles = (cwd, rel) => new Promise((resolve) => {
  cp.execFile("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", cwd, "ls-files", "-z", "--", rel], {
    timeout: 5000,
    maxBuffer: 1024 * 1024,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0", GIT_OPTIONAL_LOCKS: "0" },
  }, (error, stdout) => {
    if (error) return resolve(null);
    resolve(stdout.length > 0);
  });
});

const safeRealDir = async (dir) => {
  if (!dir || !path.isAbsolute(dir)) return null;
  const st = await fs.lstat(dir).catch(() => null);
  if (!st || !st.isDirectory() || st.isSymbolicLink()) return null;
  const real = await fs.realpath(dir).catch(() => null);
  return real === dir ? real : null;
};

const overlaps = (a, b) => a === b || a.startsWith(b + "/") || b.startsWith(a + "/");

const removeIfCanonicalDir = async (target, label, removed, forbiddenRoot) => {
  // Requiring realpath(target) === target guarantees neither target nor any
  // ancestor component is a symlink.
  const real = await safeRealDir(target);
  if (!real) return;
  if (forbiddenRoot && overlaps(real, forbiddenRoot)) return;
  await fs.rm(real, { recursive: true, force: true }).catch(() => null);
  const after = await fs.lstat(real).catch(() => null);
  if (!after) removed.push(label);
};

(async () => {
  const remoteCwd = process.argv[1];
  const allowedHomePrefixes = JSON.parse(process.argv[2] || "[]");
  const cwdReal = await safeRealDir(remoteCwd);
  const removed = [];

  // 1. Reclaim well-known package-manager caches under $HOME (strictly outside remoteCwd).
  //    Allow $HOME to contain remoteCwd (Daytona places workspaces under /home/daytona/...)
  //    while refusing if $HOME itself is equal to or inside remoteCwd; each candidate is also
  //    checked against cwdReal in removeIfCanonicalDir.
  const home = await safeRealDir(os.homedir());
  const homeAllowed = Boolean(home) && allowedHomePrefixes.some((prefix) =>
    prefix.endsWith("/") ? home.startsWith(prefix) : home === prefix || home.startsWith(prefix + "/")
  );
  if (home && homeAllowed && (!cwdReal || (home !== cwdReal && !home.startsWith(cwdReal + "/")))) {
    for (const rel of homeCachePaths) {
      const candidate = path.join(home, rel);
      await removeIfCanonicalDir(candidate, "~/" + rel, removed, cwdReal);
    }
  }

  // 2. Reclaim untracked dependency directories inside remoteCwd that snapshots already exclude
  //    (node_modules next to package.json, and Python venvs containing pyvenv.cfg).
  if (cwdReal) {
    let scanned = 0;
    const visit = async (dir, depth, repoRoot) => {
      if (depth > MAX_SCAN_DEPTH || scanned > MAX_SCAN_ENTRIES) return;
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => null);
      if (!entries) return;
      const names = entries.map((e) => e.name);
      // Always switch to the nearest enclosing Git repository so nested checkouts
      // check tracked files against their own Git index, never an outer repo.
      const currentRepo = names.includes(".git") ? dir : repoRoot;
      for (const entry of entries) {
        if (++scanned > MAX_SCAN_ENTRIES) return;
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        if (entry.name === ".git" || entry.name === ".paperclip-runtime") continue;
        const full = path.join(dir, entry.name);
        const markerPath = entry.name === excludedDependencyMarkers.nodeModulesDir
          ? path.join(dir, excludedDependencyMarkers.nodeModulesSiblingMarker)
          : path.join(full, excludedDependencyMarkers.pythonVenvChildMarker);
        const marker = await fs.lstat(markerPath).catch(() => null);
        if (marker && marker.isFile() && !marker.isSymbolicLink()) {
          if (currentRepo) {
            const relToRepo = path.relative(currentRepo, full).split(path.sep).join("/");
            const tracked = await gitLsFiles(currentRepo, relToRepo);
            // Fail closed: only delete if git confirms zero tracked files under this directory.
            if (tracked !== false) continue;
          }
          const relToCwd = path.relative(cwdReal, full).split(path.sep).join("/");
          await removeIfCanonicalDir(full, relToCwd, removed, null);
          continue;
        }
        await visit(full, depth + 1, currentRepo);
      }
    };
    await visit(cwdReal, 0, null);
  }

  process.stdout.write(JSON.stringify({ changed: removed.length > 0, removedPaths: removed.slice(0, 64) }));
})().catch(() => {
  process.stderr.write("managed_sandbox_cache_reclaim_failed");
  process.exitCode = 1;
});
`;

export async function reclaimManagedSandboxCaches(input: {
  target: RemoteWorkspaceTarget;
  assertOwned: () => Promise<void>;
  runId?: string;
  homePrefixAllowlist?: readonly string[];
}): Promise<ManagedSandboxCacheReclaimResult> {
  if (input.target.transport !== "sandbox" || !input.target.runner) {
    return { changed: false, confirmed: true, removedPaths: [] };
  }
  await input.assertOwned();
  const allowlist = input.homePrefixAllowlist ?? DEFAULT_HOME_PREFIX_ALLOWLIST;
  try {
    const response = await input.target.runner.execute({
      command: "node",
      args: ["-e", RECLAIM_MANAGED_SANDBOX_CACHES_SCRIPT, input.target.remoteCwd, JSON.stringify(allowlist)],
      cwd: input.target.remoteCwd,
      bypassSession: true,
      env: { NODE_OPTIONS: "", NODE_PATH: "" },
      timeoutMs: 45_000,
    });
    await input.assertOwned();
    if (response.exitCode !== 0 || response.timedOut || Buffer.byteLength(response.stdout) > 32_768) {
      return { changed: false, confirmed: false, removedPaths: [] };
    }
    const parsed = JSON.parse(response.stdout) as { changed?: unknown; removedPaths?: unknown };
    const removedPaths = Array.isArray(parsed.removedPaths)
      ? parsed.removedPaths.filter((item): item is string => typeof item === "string")
      : [];
    return {
      changed: parsed.changed === true && removedPaths.length > 0,
      confirmed: true,
      removedPaths,
    };
  } catch (error) {
    logger.warn({ err: error, runId: input.runId }, "Managed sandbox cache reclamation could not be confirmed");
    return { changed: false, confirmed: false, removedPaths: [] };
  }
}
