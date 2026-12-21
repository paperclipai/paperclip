import { promises as fs } from "node:fs";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { companySkillRepositorySnapshots as snapshots, type Db } from "@paperclipai/db";
import { tryWithDirectoryMergeLock } from "@paperclipai/adapter-utils/workspace-restore-merge";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";

/** Never traverse a symlink below the configured instance root. */
export async function ensureSkillCacheDirectory(directory: string, create = false) {
  const root = path.resolve(resolvePaperclipInstanceRoot());
  const relative = path.relative(root, directory);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Skill cache escaped instance root");
  if (create) await fs.mkdir(root, { recursive: true });
  let cursor = root;
  for (const part of relative.split(path.sep)) {
    cursor = path.join(cursor, part);
    if (create) await fs.mkdir(cursor).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const stat = await fs.lstat(cursor);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe skill cache directory");
  }
}

const MAX_BYTES = 512 * 1024 * 1024;
const MAX_PACKAGES = 64;
const used = new Map<string, number>();
const activePackages = new Map<string, number>();
export function touchSkillPackage(directory: string) {
  if (used.size >= 4096) used.delete(used.keys().next().value!);
  used.set(directory, Date.now());
}
export function isSkillPackageActive(directory: string): boolean {
  return (activePackages.get(directory) ?? 0) > 0;
}
export async function withActiveSkillPackage<T>(directory: string, action: () => Promise<T>): Promise<T> {
  activePackages.set(directory, (activePackages.get(directory) ?? 0) + 1);
  try {
    return await action();
  } finally {
    const remaining = (activePackages.get(directory) ?? 1) - 1;
    if (remaining <= 0) activePackages.delete(directory);
    else activePackages.set(directory, remaining);
  }
}

/** Trim disposable package directories only after a cold fill. Verify durable
 * bytes before acquiring the candidate's publication lock. */
export async function trimSkillPackageCache(db: Db, companyId: string, directory: string,
  verifyDurable: (id: string, signal: AbortSignal) => Promise<boolean>,
  cancellation?: AbortSignal) {
  cancellation?.throwIfAborted();
  const parent = path.dirname(directory);
  await ensureSkillCacheDirectory(parent);
  const contents = await fs.readdir(parent, { withFileTypes: true });
  for (const entry of contents) {
    if (!/^\.(package|upload|verify)-[a-zA-Z0-9]{6}(\.tar\.gz)?$/.test(entry.name)) continue;
    const target = path.join(parent, entry.name);
    // Every I/O attempt has a three-minute deadline; leave a much longer crash
    // grace so housekeeping cannot race a live publisher in another process.
    const stat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (stat && Date.now() - stat.mtimeMs > 60 * 60_000) await fs.rm(target, { recursive: true, force: true });
  }
  const names = contents.filter(entry => entry.isDirectory() && /^[a-f0-9-]{36}$/i.test(entry.name)).map(entry => entry.name);
  if (!names.length) return;
  const rows = await db.select({ id: snapshots.id, storage: snapshots.storage }).from(snapshots)
    .where(and(eq(snapshots.companyId, companyId), inArray(snapshots.id, names)));
  const byId = new Map(rows.map(row => [row.id, row.storage]));
  const candidates = await Promise.all(names.map(async id => {
    const location = path.join(parent, id);
    const receipt = byId.get(id);
    const stat = await fs.lstat(location).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!stat?.isDirectory()) return null;
    return { id, location, receipt, lastUsed: used.get(location) ?? stat.mtimeMs,
      // Include an upper bound on block rounding and directory/manifest overhead.
      bytes: receipt ? receipt.totalBytes + receipt.fileCount * 8192 : 64 * 1024 * 1024 };
  }));
  const entries = candidates.filter(entry => entry !== null);
  let bytes = entries.reduce((total, entry) => total + entry.bytes, 0);
  let count = entries.length;
  const timeout = AbortSignal.timeout(10_000);
  const signal = cancellation ? AbortSignal.any([cancellation, timeout]) : timeout;
  let attempted = 0;
  for (const entry of entries.sort((a, b) => a.lastUsed - b.lastUsed)) {
    if (bytes <= MAX_BYTES && count <= MAX_PACKAGES) break;
    if (signal.aborted || attempted >= 2) break;
    if (entry.location === directory || activePackages.has(entry.location)) continue;
    attempted++;
    // A storage outage must not discard the last recoverable copy. Keep the
    // excess until the next cold fill can confirm a durable copy independently.
    if (byId.has(entry.id) && !await verifyDurable(entry.id, signal)) break;
    if (signal.aborted) break;
    // Publication holds the same lock. A future cold fill can retry a busy tree.
    const removed = await tryWithDirectoryMergeLock(entry.location, async () => {
      await ensureSkillCacheDirectory(entry.location);
      if (signal.aborted || activePackages.has(entry.location) || (used.get(entry.location) ?? entry.lastUsed) > entry.lastUsed) return;
      await fs.rm(entry.location, { recursive: true, force: true });
      await fs.rm(path.join(parent, `${entry.id}.json`), { force: true });
      used.delete(entry.location);
      return true;
    });
    if (!removed) continue;
    bytes -= entry.bytes;
    count--;
  }
}
