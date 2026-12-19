import { REPOSITORY_BUSY_CODE, REPOSITORY_NOT_WRITABLE_CODE } from "./repository-lock.js";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createWorkspaceManifest, WorkspaceManifestMap, workspacePathMatcher, type PathManifest, type WorkspacePaths, type WorkspaceManifestWriter } from "./workspace-manifest.js";
import { describeRestoredRepositories, listRestoredRepositoryChanges, planRestoredRepositories, writeOrdinarySettings, completesRepository, opensRepository, type RestoredRepositoryChanges, type RestoredSettingsLimits } from "./restored-repositories.js";
import { ReadOnlyFolders, assertFolderCanBeDeleted, describeUnwrittenFiles, isNotPermitted } from "./read-only-folders.js";
import { shouldExcludePath } from "./exclude-patterns.js";
import { runSnapshotThread } from "./workspace-snapshot-thread.js";
import type { WorkspaceRestoreDiagnostic } from "./workspace-restore-diagnostics.js";

export type SnapshotEntry =
  | { kind: "dir" }
  | { kind: "file"; mode: number; hash: string }
  | { kind: "symlink"; target: string };

export interface DirectorySnapshot {
  exclude: string[];
  entries: Map<string, SnapshotEntry> | WorkspaceManifestMap<SnapshotEntry>;
  ignoredPaths?: WorkspacePaths;
}

export interface LegacySerializedDirectorySnapshot {
  version: 1;
  exclude: string[];
  entries: Array<[string, SnapshotEntry]>;
}

export type SerializedDirectorySnapshot = LegacySerializedDirectorySnapshot | {
  version: 2;
  exclude: string[];
  entries: PathManifest;
  ignoredPaths?: WorkspacePaths;
};
const ownedDirectorySnapshots = new WeakMap<DirectorySnapshot, string>();
export async function disposeDirectorySnapshot(snapshot: DirectorySnapshot | null): Promise<void> {
  if (!snapshot) return;
  if (snapshot.entries instanceof WorkspaceManifestMap) {
    snapshot.entries.close();
    const ownedDirectory = ownedDirectorySnapshots.get(snapshot);
    ownedDirectorySnapshots.delete(snapshot);
    if (ownedDirectory) await fs.rm(ownedDirectory, { recursive: true, force: true });
  }
}

function parseManifestEntry(value: string): SnapshotEntry {
  const result = parseSnapshotEntry(JSON.parse(value));
  if (!result) throw new Error("Invalid workspace baseline entry");
  return result;
}

/** Call only after the controller validates a persisted manifest's path and digest. */
export function openDirectorySnapshot(value: Extract<SerializedDirectorySnapshot, { version: 2 }>): DirectorySnapshot {
  return { exclude: value.exclude, entries: new WorkspaceManifestMap(value.entries, parseManifestEntry), ignoredPaths: value.ignoredPaths };
}

function isSafeSnapshotRelativePath(value: string): boolean {
  if (!value || path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) {
    return false;
  }
  return !value.split(/[\\/]/).some((segment) => segment === "..");
}

function parseSnapshotEntry(value: unknown): SnapshotEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === "dir") return { kind: "dir" };
  if (candidate.kind === "symlink" && typeof candidate.target === "string") {
    return { kind: "symlink", target: candidate.target };
  }
  if (
    candidate.kind === "file" &&
    typeof candidate.mode === "number" &&
    Number.isInteger(candidate.mode) &&
    candidate.mode >= 0 &&
    typeof candidate.hash === "string" &&
    /^[0-9a-f]{64}$/.test(candidate.hash)
  ) {
    return { kind: "file", mode: candidate.mode, hash: candidate.hash };
  }
  return null;
}

export function serializeDirectorySnapshot(
  snapshot: DirectorySnapshot,
): SerializedDirectorySnapshot {
  if (snapshot.entries instanceof WorkspaceManifestMap) return {
    version: 2, exclude: [...snapshot.exclude], entries: snapshot.entries.manifest,
    ...(snapshot.ignoredPaths ? { ignoredPaths: snapshot.ignoredPaths } : {}),
  };
  return {
    version: 1,
    exclude: [...snapshot.exclude],
    entries: [...snapshot.entries.entries()].sort(([left], [right]) =>
      left.localeCompare(right),
    ),
  };
}

export function parseDirectorySnapshot(
  value: unknown,
): DirectorySnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.version !== 1 ||
    !Array.isArray(candidate.exclude) ||
    !candidate.exclude.every((entry) => typeof entry === "string") ||
    !Array.isArray(candidate.entries)
  ) {
    return null;
  }
  const entries = new Map<string, SnapshotEntry>();
  for (const rawEntry of candidate.entries) {
    if (!Array.isArray(rawEntry) || rawEntry.length !== 2) return null;
    const [relative, rawSnapshotEntry] = rawEntry;
    if (typeof relative !== "string" || !isSafeSnapshotRelativePath(relative)) {
      return null;
    }
    const entry = parseSnapshotEntry(rawSnapshotEntry);
    if (!entry || entries.has(relative)) return null;
    entries.set(relative, entry);
  }
  return {
    exclude: [...new Set(candidate.exclude as string[])],
    entries,
  };
}

export function directorySnapshotSha256(snapshot: DirectorySnapshot): string {
  if (!(snapshot.entries instanceof WorkspaceManifestMap)) return createHash("sha256")
    .update(JSON.stringify(serializeDirectorySnapshot(snapshot))).digest("hex");
  const digest = createHash("sha256").update("workspace-baseline-v2\0").update(JSON.stringify(snapshot.exclude));
  for (const entry of snapshot.entries) digest.update(JSON.stringify(entry)).update("\0");
  return digest.digest("hex");
}

async function hashFile(filePath: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

const isVanishedEntry = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

type OpenedDirectory = Awaited<ReturnType<typeof fs.opendir>>;

async function* walkDirectory(
  root: string, exclude: readonly string[], ignored: ReturnType<typeof workspacePathMatcher>, relative = "",
  opened?: OpenedDirectory,
): AsyncGenerator<[string, SnapshotEntry]> {
  const readEntry = async (nextRelative: string): Promise<[string, SnapshotEntry | null]> => {
    const fullPath = path.join(root, nextRelative);
    try {
      const stats = await fs.lstat(fullPath);
      if (stats.isDirectory()) return [nextRelative, { kind: "dir" }];
      if (stats.isSymbolicLink()) return [nextRelative, { kind: "symlink", target: await fs.readlink(fullPath) }];
      if (stats.isFile()) return [nextRelative, { kind: "file", mode: stats.mode, hash: await hashFile(fullPath) }];
    } catch (error) {
      if (!isVanishedEntry(error)) throw error;
    }
    return [nextRelative, null];
  };
  const visitBatch = async function* (paths: string[]): AsyncGenerator<[string, SnapshotEntry]> {
    const results = await Promise.allSettled(paths.map(readEntry));
    for (const result of results) if (result.status === "rejected") throw result.reason;
    for (const result of results) {
      if (result.status !== "fulfilled") continue;
      const [nextRelative, entry] = result.value;
      if (!entry) continue;
      if (entry.kind !== "dir") {
        yield [nextRelative, entry];
        continue;
      }
      const child = await fs.opendir(path.join(root, nextRelative)).catch((error: unknown) => {
        if (isVanishedEntry(error)) return null;
        throw error;
      });
      if (!child) continue;
      let handedOff = false;
      try {
        yield [nextRelative, entry];
        handedOff = true;
        yield* walkDirectory(root, exclude, ignored, nextRelative, child);
      } finally {
        if (!handedOff) await child.close().catch(() => undefined);
      }
    }
  };
  const current = relative ? path.join(root, relative) : root;
  const dir = opened ?? await fs.opendir(current).catch((error: unknown) => {
    if (relative && isVanishedEntry(error)) return null;
    throw error;
  });
  if (!dir) return;
  let batch: string[] = [];
  for await (const entry of dir) {
    const nextRelative = relative ? path.posix.join(relative, entry.name) : entry.name;
    if (shouldExcludePath(nextRelative, exclude) || ignored.matches(nextRelative)) continue;
    batch.push(nextRelative);
    if (batch.length === 16) {
      yield* visitBatch(batch);
      batch = [];
    }
  }
  if (batch.length) yield* visitBatch(batch);
}

async function readSnapshotEntry(root: string, relative: string): Promise<SnapshotEntry | null> {
  const fullPath = path.join(root, relative);
  let stats;
  try {
    stats = await fs.lstat(fullPath);
  } catch {
    return null;
  }

  if (stats.isDirectory()) return { kind: "dir" };
  if (stats.isSymbolicLink()) {
    return {
      kind: "symlink",
      target: await fs.readlink(fullPath),
    };
  }
  if (!stats.isFile()) return null;

  return {
    kind: "file",
    mode: stats.mode,
    hash: await hashFile(fullPath),
  };
}

function entriesMatch(left: SnapshotEntry | null | undefined, right: SnapshotEntry | null | undefined): boolean {
  if (!left || !right) return false;
  if (left.kind !== right.kind) return false;
  if (left.kind === "dir") return true;
  if (left.kind === "symlink" && right.kind === "symlink") {
    return left.target === right.target;
  }
  if (left.kind === "file" && right.kind === "file") {
    return left.mode === right.mode && left.hash === right.hash;
  }
  return false;
}

function directorySnapshotsMatch(left: DirectorySnapshot, right: DirectorySnapshot): boolean {
  if (left.entries.size !== right.entries.size) return false;
  for (const [relative, entry] of right.entries) {
    if (!entriesMatch(left.entries.get(relative), entry)) return false;
  }
  return true;
}

const LOCK_WAIT_MS = 30_000;
const LOCK_DIAGNOSTIC_READ_TIMEOUT_MS = 100;
const activeDirectoryMergeLocks = new Set<string>();
const MAX_LOCK_DIAGNOSTIC_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export type DirectoryMergeLockOperation =
  | "agent_directory_prepare"
  | "agent_directory_release"
  | "agent_directory_collect"
  | "agent_directory_checkpoint"
  | "agent_directory_handoff";

/** Evidence only: neither process age nor this module's holder set can prove
 * that a lock in another process or PID namespace is safe to reclaim. */
async function directoryMergeLockDiagnostics(lockDir: string, waitMs: number, ownerPath: string): Promise<Record<string, string | number | boolean>> {
  const diagnostics: Record<string, string | number | boolean> = {
    ownerState: "unknown",
    knownLocalHolder: activeDirectoryMergeLocks.has(lockDir),
    waitMs: Math.min(MAX_LOCK_DIAGNOSTIC_AGE_MS, Math.max(0, Math.floor(waitMs))),
  };
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    // Abort is best effort: race the read as well so a stalled filesystem
    // cannot keep the original lock timeout from reaching its caller.
    const raw = await Promise.race([
      fs.readFile(ownerPath, { encoding: "utf8", signal: controller.signal }),
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => resolve(undefined), LOCK_DIAGNOSTIC_READ_TIMEOUT_MS);
      }),
    ]);
    if (raw === undefined) return diagnostics;
    let owner: { pid?: unknown; createdAt?: unknown } | null;
    try {
      owner = JSON.parse(raw) as typeof owner;
    } catch {
      diagnostics.ownerState = "invalid";
      return diagnostics;
    }
    if (!owner || !Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0) {
      diagnostics.ownerState = "invalid";
      return diagnostics;
    }
    const pid = owner.pid as number;
    diagnostics.ownerSameProcess = pid === process.pid;
    try {
      process.kill(pid, 0);
      diagnostics.ownerState = "alive";
    } catch (error) {
      diagnostics.ownerState = (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
    }
    const createdAt = typeof owner.createdAt === "string" ? Date.parse(owner.createdAt) : NaN;
    const ageMs = Date.now() - createdAt;
    if (Number.isFinite(ageMs) && ageMs >= 0) {
      diagnostics.ownerAgeMs = Math.min(MAX_LOCK_DIAGNOSTIC_AGE_MS, Math.floor(ageMs));
      if (pid === process.pid) diagnostics.ownerPredatesProcess = ageMs > process.uptime() * 1000 + 1000;
    }
  } catch (error) {
    diagnostics.ownerState = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unknown";
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
  return diagnostics;
}

/**
 * The stable `code` a lock-timeout error carries, so a caller can identify it
 * without matching on the error message text (the message embeds the lock
 * directory path).
 */
export const WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE = "ERR_WORKSPACE_RESTORE_LOCK_TIMEOUT";

/**
 * The closed set of codes a failed workspace restore can carry off the
 * sandbox. Every code is safe to store on a run record readable by any
 * same-company actor: none embeds a filesystem path, a raw error message, or
 * a process id.
 */
export type WorkspaceRestoreFailureCode =
  | "restore_permission_denied"
  | "restore_lock_timeout"
  | "restore_unsafe_archive"
  | "restore_invalid_metadata"
  | "restore_failed";

/**
 * The outcome of one workspace restore. `ok: true` on a clean restore. `ok:
 * false` carries one allowlisted {@link WorkspaceRestoreFailureCode} — never a
 * raw error, a path, or a process id.
 */
export type WorkspaceRestoreOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: WorkspaceRestoreFailureCode; readonly diagnostic?: WorkspaceRestoreDiagnostic };

/**
 * Classifies a caught workspace-restore error into one allowlisted code. Maps
 * `EACCES` and `EPERM` to a permission failure, the merge-lock timeout
 * (matched by {@link WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE}, never by the error
 * message text) to a lock-timeout failure, and every other error to a generic
 * failure. The known Daytona confinement diagnostic also identifies unsafe
 * archives across plugin transports that retain only a message. Never returns
 * raw messages, paths or process IDs.
 */
export function classifyWorkspaceRestoreFailure(error: unknown): WorkspaceRestoreFailureCode {
  const given = error && typeof error === "object" ? error as NodeJS.ErrnoException : undefined;
  const code = given?.code === REPOSITORY_NOT_WRITABLE_CODE ? (given.cause as NodeJS.ErrnoException | undefined)?.code : given?.code;
  if (code === "WORKSPACE_RESTORE_INVALID_GIT_METADATA") return "restore_invalid_metadata";
  if (code === "EACCES" || code === "EPERM") return "restore_permission_denied";
  if (code === WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE || code === REPOSITORY_BUSY_CODE) return "restore_lock_timeout";
  const message = error instanceof Error ? error.message : "";
  const archiveRefused = /Daytona syncOut refusing (?:tarball (?:with an unparseable entry listing|(?:link whose target|member that) escapes the extraction dir)|unparseable or ambiguous (?:sym|hard)link entry)/.test(message);
  const outboundPathRefused = /Daytona sync source path (?:is not a confined absolute path|escapes the workspace remote dir):/.test(message);
  // These are the fail-closed guard's own exit codes. Transport/command failures
  // with other exit codes retain the existing transient failure policy.
  const outboundGuardRefused = /Daytona outbound symlink-escape guard command failed \(exit (?:40|41|42|44|45)\)/.test(message);
  if (code === "WORKSPACE_RESTORE_UNSAFE_ARCHIVE" ||
      archiveRefused || outboundPathRefused || outboundGuardRefused) {
    return "restore_unsafe_archive";
  }
  return "restore_failed";
}

/**
 * The fixed, allowlisted line an ACP adapter writes to the run log when a
 * workspace restore fails. Every call site must pass this to `onLog` instead
 * of the caught error's own message: the caught error can carry a host
 * filesystem path or the lock owner's process id, and the run log is
 * readable by any same-company actor. Never add the code's raw
 * `Error.message` to this text.
 */
export function describeWorkspaceRestoreFailure(code: WorkspaceRestoreFailureCode): string {
  switch (code) {
    case "restore_permission_denied":
      return "the restore could not write to the workspace (permission denied)";
    case "restore_lock_timeout":
      return "the restore timed out waiting for the workspace merge lock";
    case "restore_unsafe_archive":
      return "the archive contains an unsafe link or path; workspace repair is required";
    case "restore_invalid_metadata":
      return "the restore metadata is invalid; workspace repair is required";
    case "restore_failed":
      return "the restore failed";
  }
}

async function acquireDirectoryMergeLock(lockDir: string, operation?: DirectoryMergeLockOperation, waitMs: number = LOCK_WAIT_MS): Promise<() => Promise<void>> {
  const startedAt = performance.now();
  const deadline = Date.now() + waitMs;
  const databasePath = `${lockDir}.sqlite`;
  const ownerPath = `${lockDir}.owner.json`;
  async function waitForLock(diagnosticOwnerPath: string) {
    if (Date.now() >= deadline) {
      const timeoutError: NodeJS.ErrnoException & { workspaceRestoreLock?: Record<string, string | number | boolean> } = new Error(
        `Timed out waiting for workspace restore lock at ${lockDir}`,
      );
      timeoutError.code = WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE;
      // Keep the original timeout if the diagnostic read itself fails.
      timeoutError.workspaceRestoreLock = await directoryMergeLockDiagnostics(lockDir, performance.now() - startedAt, diagnosticOwnerPath).catch(() => undefined);
      if (operation && timeoutError.workspaceRestoreLock) timeoutError.workspaceRestoreLock.operation = operation;
      throw timeoutError;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  // SQLite's RESERVED file lock is the authority, including across processes
  // and PID namespaces. It is released by the OS on a crash. The empty database
  // is permanent: unlinking it would let contenders lock different inodes.
  // node:sqlite is already required for workspace manifests; no native add-on
  // or external flock command is needed on macOS, Linux, or Windows.
  const databaseStat = await fs.lstat(databasePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (databaseStat && (!databaseStat.isFile() || databaseStat.isSymbolicLink() || databaseStat.nlink !== 1)) {
    throw new Error("Directory merge lock database is not a plain, unshared file.");
  }
  // Let SQLite create and manage every descriptor for this inode. On POSIX,
  // closing a raw fs.open descriptor could release another connection's locks.
  // The parent is private (0700), including while a new file is chmodded.
  const database = new DatabaseSync(databasePath, { allowExtension: false });
  try {
    await fs.chmod(databasePath, 0o600);
    // Never block the event loop while another async operation holds the lock.
    database.exec("PRAGMA busy_timeout=0;");
    while (true) {
      try {
        database.exec("BEGIN IMMEDIATE;");
        break;
      } catch (error) {
        const code = (error as { errcode?: number }).errcode;
        if (typeof code !== "number" || (code & 0xff) !== 5) throw error; // SQLITE_BUSY
        await waitForLock(ownerPath);
      }
    }

    // Old processes do not participate in the SQLite protocol. Never infer
    // that a legacy owner is dead from PID existence, age, or missing metadata.
    // Drain old writers before upgrading. A leftover legacy directory requires
    // explicit offline cleanup; a live legacy holder can still release normally.
    while (await fs.lstat(lockDir).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    })) await waitForLock(path.join(lockDir, "owner.json"));

    const owner = await fs.open(ownerPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW, 0o600);
    try {
      await owner.writeFile(`${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`, "utf8");
    } finally { await owner.close(); }
    activeDirectoryMergeLocks.add(lockDir);
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      try {
        // This sidecar is diagnostic only. A failed removal cannot retain
        // ownership, and the next holder replaces it while holding the DB lock.
        await fs.unlink(ownerPath).catch(() => undefined);
      } finally {
        activeDirectoryMergeLocks.delete(lockDir);
        database.close();
      }
    };
  } catch (error) {
    database.close();
    throw error;
  }
}

const DIRECTORY_MERGE_LOCK_ROOT_MODE = 0o700;

function nonEmpty(value: string | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Resolves the private, instance-scoped root for every directory-merge lock:
 * `<instance root>/locks/directory-merge`. Every process that can mutate one
 * target directory must resolve to the same `PAPERCLIP_HOME` and
 * `PAPERCLIP_INSTANCE_ID`. That shared resolution is what keeps mutual
 * exclusion true for all five callers of `withDirectoryMergeLock`, including
 * the three Codex credential call sites that never touch a workspace.
 *
 * This never falls back to `os.tmpdir()` and never places the lock beside the
 * target directory: both paths funnel through this one instance-scoped root,
 * so a read-only target parent (the workspace-restore bug) cannot block a
 * lock acquisition.
 *
 * The root reads `PAPERCLIP_HOME` and `PAPERCLIP_INSTANCE_ID` from `env`, so an
 * environment-parameterized caller (a Codex credential call site that builds
 * its own `env` object instead of reading `process.env`) resolves its lock
 * root under the same instance root as the directory it protects. This never
 * reads `process.env` when the caller passes an `env`: every fallback inside
 * the resolver also reads from that same `env` object. A caller that omits
 * `env` gets `process.env`, which keeps the resolution unchanged for the
 * workspace-restore call site.
 *
 * The root is validated, not trusted: `lstat` rejects a symlink and rejects
 * any non-directory before use (fail closed). `fs.mkdir` does not change the
 * mode of a directory that already exists, so an existing valid directory
 * keeps whatever mode it already has; only a freshly created root gets mode
 * `0o700`.
 *
 * The existence check and the `mkdir` below are two separate calls, so a
 * racing writer can plant a symlink at `lockRoot` in between them. `fs.mkdir`
 * with `recursive: true` does not fail on a leaf that already exists as a
 * symlink to a real directory, so a successful `mkdir` call alone does not
 * prove the path is a plain directory. The `lstat` after `mkdir` closes that
 * window: it validates what is actually at `lockRoot` (never a `stat`, which
 * would follow the symlink) before any caller treats it as the lock root.
 */
async function resolveDirectoryMergeLockRoot(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const { resolvePaperclipInstanceRootForAdapter } = await import("./server-utils.js");
  const instanceRoot = resolvePaperclipInstanceRootForAdapter({
    homeDir: nonEmpty(env.PAPERCLIP_HOME) ?? undefined,
    instanceId: nonEmpty(env.PAPERCLIP_INSTANCE_ID) ?? undefined,
    env,
  });
  const lockRoot = path.join(instanceRoot, "locks", "directory-merge");
  const existing = await fs.lstat(lockRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`Directory merge lock root at ${lockRoot} is not a plain directory.`);
    }
    return lockRoot;
  }
  await fs.mkdir(lockRoot, { recursive: true, mode: DIRECTORY_MERGE_LOCK_ROOT_MODE });
  const created = await fs.lstat(lockRoot);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(`Directory merge lock root at ${lockRoot} is not a plain directory.`);
  }
  return lockRoot;
}

export async function withDirectoryMergeLock<T>(
  targetDir: string,
  fn: (canonicalTargetDir: string) => Promise<T>,
  env: NodeJS.ProcessEnv = process.env,
  diagnosticOperation?: DirectoryMergeLockOperation,
  // Test seam only: overrides how long acquisition waits before it reports a
  // timeout. Production callers must omit this and keep the real budget.
  waitMs: number = LOCK_WAIT_MS,
): Promise<T> {
  // Canonicalize before we hash or lock: a retargeted symlink must not let the
  // lock protect one directory while the caller mutates another.
  const canonicalTargetDir = await fs.realpath(targetDir);
  return withCanonicalDirectoryMergeLock(canonicalTargetDir, fn, env, diagnosticOperation, waitMs);
}

export async function withDirectoryPublicationLock<T>(
  targetDir: string,
  fn: (canonicalTargetDir: string) => Promise<T>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  const absoluteTarget = path.resolve(targetDir);
  const parent = await fs.realpath(path.dirname(absoluteTarget));
  const canonicalTargetDir = path.join(parent, path.basename(absoluteTarget));
  const assertSafeLeaf = async () => {
    const leaf = await fs.lstat(canonicalTargetDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (leaf && (!leaf.isDirectory() || leaf.isSymbolicLink())) {
      throw new Error(`Directory publication target at ${canonicalTargetDir} is not a plain directory.`);
    }
  };
  await assertSafeLeaf();
  return withCanonicalDirectoryMergeLock(canonicalTargetDir, async () => {
    await assertSafeLeaf();
    return fn(canonicalTargetDir);
  }, env);
}

export async function tryWithDirectoryMergeLock<T>(targetDir: string, fn: () => Promise<T>): Promise<T | undefined> {
  const canonicalTargetDir = await fs.realpath(targetDir);
  try {
    return await withCanonicalDirectoryMergeLock(canonicalTargetDir, fn, process.env, undefined, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE) return undefined;
    throw error;
  }
}

async function withCanonicalDirectoryMergeLock<T>(
  canonicalTargetDir: string,
  fn: (canonicalTargetDir: string) => Promise<T>,
  env: NodeJS.ProcessEnv,
  diagnosticOperation?: DirectoryMergeLockOperation,
  waitMs: number = LOCK_WAIT_MS,
): Promise<T> {
  const lockRoot = await resolveDirectoryMergeLockRoot(env);
  const lockKey = createHash("sha256").update(canonicalTargetDir).digest("hex");
  const releaseLock = await acquireDirectoryMergeLock(path.join(lockRoot, `${lockKey}.lock`), diagnosticOperation, waitMs);
  try {
    return await fn(canonicalTargetDir);
  } finally {
    await releaseLock();
  }
}

async function directoryContainsExcludedEntry(directory: string, relative: string, exclude: readonly string[]): Promise<boolean> {
  if (exclude.length === 0) return false;
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if (isVanishedEntry(error)) return null;
    throw error;
  });
  if (!entries) return false;
  for (const entry of entries) {
    const child = path.posix.join(relative, entry.name);
    if (shouldExcludePath(child, exclude)) return true;
    if (entry.isDirectory() && await directoryContainsExcludedEntry(path.join(directory, entry.name), child, exclude)) return true;
  }
  return false;
}

async function replacementWouldDiscardExcludedEntry(targetPath: string, relative: string, exclude: readonly string[]): Promise<boolean> {
  const existing = await fs.lstat(targetPath).catch(() => null);
  if (!existing?.isDirectory()) return false;
  if (!(await directoryContainsExcludedEntry(targetPath, relative, exclude))) return false;
  console.warn(`workspace restore: skipped replacing ${relative} because it contains paths excluded from the restored snapshot`);
  return true;
}

async function copySnapshotEntry(
  sourceDir: string,
  targetDir: string,
  relative: string,
  entry: SnapshotEntry,
  text?: string,
): Promise<void> {
  const sourcePath = path.join(sourceDir, relative);
  const targetPath = path.join(targetDir, relative);

  if (entry.kind === "dir") {
    const existing = await fs.lstat(targetPath).catch(() => null);
    if (existing?.isDirectory()) {
      return;
    }
    if (!existing) {
      await fs.mkdir(targetPath, { recursive: true });
      return;
    }
    const earlier = path.join(path.dirname(targetPath), `.paperclip-merge-${randomUUID()}`);
    await fs.rename(targetPath, earlier);
    try {
      await fs.mkdir(targetPath);
    } catch (error) {
      await fs.rename(earlier, targetPath);
      throw error;
    }
    await fs.rm(earlier, { force: true });
    return;
  }

  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  // An interrupted restore must not leave a truncated current file. Keep the
  // incoming tree until its owner records success; exact retries deduplicate.
  const temporary = path.join(path.dirname(targetPath), `.paperclip-merge-${randomUUID()}`);
  try {
    if (entry.kind === "symlink") {
      await fs.symlink(entry.target, temporary);
      const existing = await fs.lstat(targetPath).catch(() => null);
      if (existing?.isDirectory()) await fs.rm(targetPath, { recursive: true, force: true });
      await fs.rename(temporary, targetPath);
      return;
    }
    if (text !== undefined) await fs.writeFile(temporary, text, { flag: "wx", mode: 0o600 });
    else await fs.copyFile(sourcePath, temporary, fsConstants.COPYFILE_FICLONE).catch(async () => {
      await fs.copyFile(sourcePath, temporary);
    });
    await fs.chmod(temporary, entry.mode);
    const file = await fs.open(temporary, "r");
    try { await file.sync(); } finally { await file.close(); }
    const existing = await fs.lstat(targetPath).catch(() => null);
    if (existing?.isDirectory()) await fs.rm(targetPath, { recursive: true, force: true });
    await fs.rename(temporary, targetPath);
  } finally { await fs.rm(temporary, { force: true }); }

}

export async function captureDirectorySnapshot(
  rootDir: string,
  options: { exclude?: string[]; ignoredPaths?: WorkspacePaths; diskBacked?: boolean } = {},
): Promise<DirectorySnapshot> {
  const exclude = [...new Set(options.exclude ?? [])];
  const ignored = workspacePathMatcher(options.ignoredPaths);
  let writer: WorkspaceManifestWriter | null = null;
  try {
    writer = options.diskBacked ? await createWorkspaceManifest("paperclip-workspace-baseline-") : null;
    const memory = new Map<string, SnapshotEntry>();
    for await (const [relative, entry] of walkDirectory(rootDir, exclude, ignored)) {
      if (writer) writer.add("baseline", relative, JSON.stringify(entry));
      else memory.set(relative, entry);
    }
    const manifest = writer?.paths("baseline");
    writer?.close();
    const snapshot: DirectorySnapshot = {
      exclude, ignoredPaths: options.ignoredPaths,
      entries: manifest ? new WorkspaceManifestMap(manifest, parseManifestEntry) : memory,
    };
    if (writer) ownedDirectorySnapshots.set(snapshot, path.dirname(writer.filePath));
    return snapshot;
  } catch (error) {
    writer?.close(false);
    if (writer) await fs.rm(path.dirname(writer.filePath), { recursive: true, force: true });
    throw error;
  } finally { ignored.close(); }
}

export async function captureDirectorySnapshotOffThread(
  rootDir: string,
  options: { exclude?: string[]; ignoredPaths?: WorkspacePaths; diskBacked?: boolean } = {},
): Promise<DirectorySnapshot> {
  if (!options.diskBacked) return captureDirectorySnapshot(rootDir, options);
  const result = await runSnapshotThread({ rootDir, exclude: options.exclude, ignoredPaths: options.ignoredPaths });
  try {
    const snapshot = openDirectorySnapshot(result.snapshot);
    ownedDirectorySnapshots.set(snapshot, result.directory);
    return snapshot;
  } catch (error) {
    await fs.rm(result.directory, { recursive: true, force: true });
    throw error;
  }
}

/** A disk-backed subset for independent nested-repository merges. */
export async function selectDirectorySnapshot(snapshot: DirectorySnapshot, options: {
  prefix?: string; omit?: string[]; exclude: string[]; ignoredPaths?: WorkspacePaths;
}): Promise<DirectorySnapshot> {
  const writer = await createWorkspaceManifest("paperclip-workspace-baseline-");
  try {
    for (const [relative, entry] of snapshot.entries) {
      if (options.prefix && !relative.startsWith(options.prefix)) continue;
      if (options.omit?.some((omit) => relative === omit || relative.startsWith(`${omit}/`))) continue;
      writer.add("baseline", options.prefix ? relative.slice(options.prefix.length) : relative, JSON.stringify(entry));
    }
    const result: DirectorySnapshot = { exclude: options.exclude, ignoredPaths: options.ignoredPaths,
      entries: new WorkspaceManifestMap(writer.paths("baseline"), parseManifestEntry) };
    writer.close();
    ownedDirectorySnapshots.set(result, path.dirname(writer.filePath));
    return result;
  } catch (error) {
    writer.close(false);
    await fs.rm(path.dirname(writer.filePath), { recursive: true, force: true });
    throw error;
  }
}

function orderedEntries(snapshot: DirectorySnapshot, reverse = false): Iterable<[string, SnapshotEntry]> {
  if (snapshot.entries instanceof WorkspaceManifestMap) return snapshot.entries.entries(reverse);
  return [...snapshot.entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0) * (reverse ? -1 : 1));
}

export class DirectoryMergeConflict extends Error {
  readonly code = "DIRECTORY_MERGE_CONFLICT";
  constructor(readonly paths: string[]) {
    super("Directory contents changed concurrently");
  }
}

/** Preflight the entire delta before writing. Identical replays are safe after
 * an interrupted apply; unrelated edits are left alone. No history is retained. */
export function directoryMergeConflicts(baseline: DirectorySnapshot, source: DirectorySnapshot, current: DirectorySnapshot): string[] {
  const same = (a: SnapshotEntry | undefined, b: SnapshotEntry | undefined) =>
    (!a && !b) || entriesMatch(a, b);
  const conflicts = new Set<string>();
  function* changedPaths() {
    for (const [name] of baseline.entries) yield name;
    for (const [name] of source.entries) if (!baseline.entries.has(name)) yield name;
  }
  for (const relative of changedPaths()) {
    const before = baseline.entries.get(relative);
    const incoming = source.entries.get(relative);
    const present = current.entries.get(relative);
    if (same(before, incoming) || same(incoming, present)) continue;
    if (!same(before, present)) conflicts.add(relative);
    // A parent removed/replaced by another writer must never be traversed.
    for (let parent = path.posix.dirname(relative); parent !== "."; parent = path.posix.dirname(parent)) {
      if (current.entries.get(parent)?.kind !== "dir" &&
          !same(current.entries.get(parent), baseline.entries.get(parent))) conflicts.add(parent);
    }
  }
  // Stream each current entry once. A replacement must not remove children
  // omitted from the baseline, including excluded or newly created files.
  for (const [child, entry] of current.entries) {
    if (same(entry, baseline.entries.get(child)) || same(entry, source.entries.get(child))) continue;
    for (let parent = path.posix.dirname(child); parent !== "."; parent = path.posix.dirname(parent)) {
      if (baseline.entries.get(parent)?.kind === "dir" && source.entries.get(parent)?.kind !== "dir") {
        conflicts.add(child);
        break;
      }
    }
  }
  return [...conflicts].sort();
}

export async function mergeDirectoryWithBaseline(input: {
  baseline: DirectorySnapshot;
  sourceDir: string;
  targetDir: string;
  conflictPolicy?: "reject";
  workspaceSnapshotIsolation?: "worker";
  beforeApply?: () => Promise<void>;
  afterApply?: () => Promise<void>;
  /** Caller holds the target's writer lock and validated an immutable sparse
   * source. Unchanged entries need no payload and are never copied. */
  snapshots?: { source: DirectorySnapshot; current?: DirectorySnapshot };
  checkRepositories: boolean;
  runDir?: string;
  publishedDir?: string;
  repositoryLimits?: Partial<RestoredSettingsLimits>;
  onRepositoryFilesLeftOut?: (message: string, changes: RestoredRepositoryChanges) => void | Promise<void>;
  onFilesNotWritten?: (message: string) => void | Promise<void>;
}): Promise<void> {
  const capture = input.workspaceSnapshotIsolation === "worker" ? captureDirectorySnapshotOffThread : captureDirectorySnapshot;
  const options = { exclude: input.baseline.exclude, ignoredPaths: input.baseline.ignoredPaths, diskBacked: true };
  const source = input.snapshots?.source ?? await capture(input.sourceDir, options);
  try {
    await withDirectoryMergeLock(input.targetDir, async (canonicalTargetDir) => {
      const folders = new ReadOnlyFolders(canonicalTargetDir, path.join(await resolveDirectoryMergeLockRoot(process.env), `${createHash("sha256").update(canonicalTargetDir).digest("hex")}.folders`));
      await folders.restoreEarlier();
      if (!input.snapshots?.current && directorySnapshotsMatch(input.baseline, source)) {
        await input.beforeApply?.();
        await input.afterApply?.();
        return;
      }
      // Strict preflight must see excluded children before a directory is
      // replaced. The merge still applies only the filtered source/baseline.
      const current = input.snapshots?.current ?? await capture(canonicalTargetDir,
        input.conflictPolicy === "reject" ? { exclude: [], diskBacked: true } : options);
      try {
        if (input.conflictPolicy === "reject") {
          const conflicts = directoryMergeConflicts(input.baseline, source, current);
          if (conflicts.length) throw new DirectoryMergeConflict(conflicts);
        }
        const unreplaced: string[] = [];
        const notEmptied = new Map<string, unknown>();
        const isUnreplaced = (relative: string) => [...unreplaced, ...notEmptied.keys()].some((name) => relative === name || relative.startsWith(`${name}/`));
        for (const [relative, entry] of orderedEntries(source)) {
          if (entry.kind === "dir" || entriesMatch(input.baseline.entries.get(relative), entry)) continue;
          const folder = path.join(canonicalTargetDir, relative);
          if (await replacementWouldDiscardExcludedEntry(folder, relative, input.baseline.exclude)) unreplaced.push(relative);
          else if ((await fs.lstat(folder).catch(() => null))?.isDirectory()) {
            await folders.write(relative, () => assertFolderCanBeDeleted(folder)).catch((error: unknown) => {
              if (!isNotPermitted(error)) throw error;
              notEmptied.set(relative, error);
            });
          }
        }
        await folders.close();
        const plan = input.checkRepositories ? await planRestoredRepositories({
          sourceDir: input.sourceDir, targetDir: canonicalTargetDir, source: source.entries, local: current.entries, limits: input.repositoryLimits, runDir: input.runDir, publishedDir: input.publishedDir,
          isChanged: (relative) => !isUnreplaced(relative) && !entriesMatch(input.baseline.entries.get(relative), source.entries.get(relative)),
          isRemoved: (relative) => !source.entries.has(relative) && !isUnreplaced(relative) && entriesMatch(current.entries.get(relative), input.baseline.entries.get(relative)),
        }) : null;
        for (const [relative, error] of notEmptied) {
          if (plan?.staysLocal(relative)) notEmptied.delete(relative);
          else if (!input.onFilesNotWritten || input.conflictPolicy === "reject" || plan?.isInsideRepository(relative)) throw error;
        }
        if (plan && input.onRepositoryFilesLeftOut) {
          const changes = listRestoredRepositoryChanges(plan);
          const message = describeRestoredRepositories(plan, changes);
          if (message) await input.onRepositoryFilesLeftOut(message, changes);
        }
        await input.beforeApply?.();
        const notWritten: string[] = [];
        let firstFailure: unknown;
        const write = async (relative: string, work: () => Promise<void>, canStayLocal = true) => {
          if (notWritten.some((name) => relative === name || relative.startsWith(`${name}/`))) return;
          await folders.write(relative, work).catch((error: unknown) => {
            if (!canStayLocal || !input.onFilesNotWritten || input.conflictPolicy === "reject" || !isNotPermitted(error) || plan?.decidesGit(relative)) throw error;
            firstFailure ??= error;
            notWritten.push(relative);
          });
        };
        for (const [relative, baselineEntry] of orderedEntries(input.baseline)) {
          if (baselineEntry.kind === "dir" || source.entries.has(relative) || isUnreplaced(relative) || plan?.staysLocal(relative)) continue;
          if (!entriesMatch(current.entries.get(relative), baselineEntry)) continue;
          await write(relative, () => fs.rm(path.join(canonicalTargetDir, relative), { recursive: true, force: true }));
        }
        // Reverse path order visits descendants before their parent directory.
        for (const [relative, entry] of orderedEntries(input.baseline, true)) {
          if (entry.kind === "dir" && !source.entries.has(relative) && !isUnreplaced(relative) && !plan?.staysLocal(relative)) await write(relative, () => fs.rmdir(path.join(canonicalTargetDir, relative)).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY" && error.code !== "ENOTDIR") throw error;
          }));
        }
        const apply = async (relative: string, entry: SnapshotEntry) => {
          if (plan?.staysLocal(relative) || isUnreplaced(relative)) return;
          if (entriesMatch(input.baseline.entries.get(relative), entry) ||
              (input.conflictPolicy === "reject" && entriesMatch(current.entries.get(relative), entry))) return;
          if (plan && entry.kind !== "dir" && notWritten.length > 0 && plan.decidesGit(relative) && completesRepository(relative, current.entries.get(relative)?.kind)) throw firstFailure;
          const replacesFolder = entry.kind !== "dir" && (await fs.lstat(path.join(canonicalTargetDir, relative)).catch(() => null))?.isDirectory() === true;
          await write(relative, () => copySnapshotEntry(input.sourceDir, canonicalTargetDir, relative, entry, plan?.rewritten.get(relative)), !replacesFolder);
        }
        const links: Array<[string, SnapshotEntry]> = [];
        const last: Array<[string, SnapshotEntry]> = [];
        for (const [relative, entry] of orderedEntries(source)) {
          if (plan && opensRepository(relative, entry.kind)) last.push([relative, entry]);
          else if (plan && entry.kind === "symlink") links.push([relative, entry]);
          else await apply(relative, entry);
        }
        if (plan) await writeOrdinarySettings(plan, canonicalTargetDir, write);
        for (const [relative, entry] of [...links, ...last]) await apply(relative, entry);
        await folders.close();
        const message = describeUnwrittenFiles([...notEmptied.keys(), ...notWritten], unreplaced);
        if (message) await input.onFilesNotWritten?.(message);
        await input.afterApply?.();
      } finally {
        await folders.close().finally(() => disposeDirectorySnapshot(current));
      }
    });
  } finally { await disposeDirectorySnapshot(source); }
}

export async function directoryEntryMatchesBaseline(
  rootDir: string,
  relative: string,
  baselineEntry: SnapshotEntry,
): Promise<boolean> {
  return entriesMatch(await readSnapshotEntry(rootDir, relative), baselineEntry);
}
