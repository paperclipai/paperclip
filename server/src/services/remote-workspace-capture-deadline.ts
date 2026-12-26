import { MAX_SANDBOX_SYNC_TIMEOUT_MS } from "@paperclipai/adapter-utils/sandbox-managed-runtime";
import { EXCLUDED_DEPENDENCY_MARKERS } from "./remote-workspace-readonly-inventory.js";

export type RemoteWorkspaceCaptureSize = { byteSize: number; entries: number; complete: boolean };

const CAPTURE_FLOOR_MS = 300_000;
const CAPTURE_SIZE_WALK_BUDGET_MS = 15_000;

export function remoteWorkspaceCaptureTimeoutMs(size: RemoteWorkspaceCaptureSize | null) {
  if (!size) return CAPTURE_FLOOR_MS;
  if (!size.complete) return MAX_SANDBOX_SYNC_TIMEOUT_MS;
  return Math.min(MAX_SANDBOX_SYNC_TIMEOUT_MS, Math.max(CAPTURE_FLOOR_MS,
    60_000 + Math.ceil(size.byteSize / 1024 ** 2) * 250 + size.entries));
}

export function parseRemoteWorkspaceCaptureSize(output: string): RemoteWorkspaceCaptureSize | null {
  try {
    const value = JSON.parse(output.trim()) as Partial<RemoteWorkspaceCaptureSize> | null;
    if (!value || typeof value.complete !== "boolean" || !Number.isSafeInteger(value.byteSize) || value.byteSize! < 0
      || !Number.isSafeInteger(value.entries) || value.entries! < 0) return null;
    return { byteSize: value.byteSize!, entries: value.entries!, complete: value.complete };
  } catch { return null; }
}

export async function measureRemoteWorkspaceCaptureSize(root: string, budgetMs: number,
  markers: typeof EXCLUDED_DEPENDENCY_MARKERS): Promise<RemoteWorkspaceCaptureSize> {
  const fs = await import("node:fs/promises"), path = await import("node:path"), { execFile } = await import("node:child_process");
  const deadline = Date.now() + budgetMs;
  let byteSize = 0, entries = 0;
  const unfinished = () => ({ byteSize, entries, complete: false });
  const expired = () => Date.now() > deadline;
  const inside = (target: string) => {
    const relative = path.relative(root, target);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };
  const readSmall = async (file: string) => {
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile() || stat.size > 4096) return null;
    return fs.readFile(file, "utf8").catch(() => null);
  };
  const exists = (file: string) => fs.lstat(file).then(() => true, () => false);
  const sharedHistory = async (directory: string) => {
    const entry = await fs.lstat(path.join(directory, ".git"));
    let gitDir = path.join(directory, ".git");
    if (entry.isSymbolicLink()) return true;
    if (entry.isFile()) {
      const link = /^gitdir: (.+)$/mu.exec(await readSmall(gitDir) ?? "");
      if (!link) return true;
      gitDir = path.resolve(directory, link[1]!.trim());
    }
    if (!inside(gitDir)) return true;
    let common = gitDir;
    if (await exists(path.join(gitDir, "commondir"))) {
      const value = (await readSmall(path.join(gitDir, "commondir")))?.trim();
      if (!value) return true;
      common = path.resolve(gitDir, value);
    }
    if (!inside(common)) return true;
    return await exists(path.join(common, "objects", "info", "alternates"))
      || await exists(path.join(common, "objects", "info", "http-alternates"));
  };
  const storageGuard = Object.fromEntries(["PAPERCLIP_GIT_MIN_FREE_BYTES", "PAPERCLIP_GIT_MIN_FREE_INODES", "PAPERCLIP_GIT_MAX_GROWTH_BYTES"]
    .flatMap(name => typeof process.env[name] === "string" ? [[name, process.env[name]]] : []));
  const untracked = (cwd: string, name: string) => new Promise<boolean>(resolve => {
    const timeout = Math.min(10_000, deadline - Date.now());
    if (timeout <= 0) return resolve(false);
    execFile("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", cwd, "ls-files", "-z", "--", name], {
      timeout, maxBuffer: 64 * 1024 * 1024,
      env: { PATH: process.env.PATH, ...storageGuard, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0",
        GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
    }, (error, stdout) => resolve(!error && stdout === ""));
  });
  const pending: Array<{ directory: string; repository: boolean; git: boolean }> = [{ directory: root, repository: false, git: false }];
  while (pending.length) {
    if (expired()) return unfinished();
    const current = pending.pop()!;
    const names = (await fs.readdir(current.directory, { withFileTypes: true }))
      .filter(entry => current.directory !== root || entry.name !== ".paperclip-runtime");
    const repository = current.repository || (!current.git && names.some(entry => entry.name === ".git"));
    if (!current.git && names.some(entry => entry.name === ".git") && await sharedHistory(current.directory)) return unfinished();
    for (const entry of names) {
      if (expired()) return unfinished();
      const next = path.join(current.directory, entry.name);
      if (entry.isDirectory() && !current.git && entry.name !== ".git") {
        const marker = await fs.lstat(entry.name === markers.nodeModulesDir
          ? path.join(current.directory, markers.nodeModulesSiblingMarker)
          : path.join(next, markers.pythonVenvChildMarker)).catch(() => null);
        if (marker?.isFile() && !marker.isSymbolicLink() && (!repository || await untracked(current.directory, entry.name))) continue;
      }
      entries++;
      if (entry.isDirectory()) pending.push({ directory: next, repository, git: current.git || entry.name === ".git" });
      else if (entry.isFile()) byteSize += (await fs.lstat(next)).size;
    }
  }
  return expired() ? unfinished() : { byteSize, entries, complete: true };
}

export function remoteWorkspaceCaptureSizeScript() {
  const source = measureRemoteWorkspaceCaptureSize.toString().replaceAll("__vite_ssr_dynamic_import__", "import");
  return `const __name=value=>value;const measureCaptureSize=root=>(${source})(root,${CAPTURE_SIZE_WALK_BUDGET_MS},${JSON.stringify(EXCLUDED_DEPENDENCY_MARKERS)});`;
}
