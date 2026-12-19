import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { recoverSkillPackage, skillPackageRecoveryReader } from "./skill-package-recovery.js";
import { isSkillPackageActive, touchSkillPackage, trimSkillPackageCache, withActiveSkillPackage } from "./skill-package-cache.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream, promises as fs } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { companySkills, companySkillRepositorySnapshots as snapshots, companySkillVersions, companySkillSources, withDedicatedDbConnection, type Db, type SkillPackageFileMapping, type SkillPackageStorageReceipt, type SkillPackageRestoreRecipe, type SkillPackageUpload } from "@paperclipai/db";
import type { CompanySkillVersionFileInventoryEntry } from "@paperclipai/shared";
import { getStorageService, type StorageService } from "../storage/index.js";
import { isStorageUnavailableError, recordedStorageFailureDiagnostics } from "../storage/storage-unavailable.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { conflict, notFound } from "../errors.js";
import { currentControllerBootId, currentControllerProcessStamp, readCurrentControllerProcessStamp } from "./controller-process-identity.js";
import { effectiveControllerLeaseRenewMs, effectiveControllerLeaseTtlMs, proveControllerInstance } from "./controller-instance-lease.js";
import { proveOwnerGone } from "./owner-proof.js";
import { assertSkillSnapshotPath, skillFileBytes } from "./skill-snapshot.js";
import { deferAfterSkillVersionCacheLock, ensureSkillCacheDirectory, hasSkillVersionCacheLock, publishSkillDirectoryAtomically, SkillCacheBusy, withSkillVersionCacheLock } from "./skill-version-cache.js";
import { recordFileManifestVerification } from "./file-manifest-cache.js";
import { assertSkillPackageFileSize, boundedHashStream, extractSkillPackageArchive, MAX_SKILL_MANIFEST_BYTES, MAX_SKILL_PACKAGE_BYTES, packageSha256,
  skillPackageManifest, skillPackageManifestBytes, validateSkillPackageManifest, verifySkillPackageDirectory, relocateSkillPackageVerification, writeSkillPackageArchive,
  type SkillPackageManifest } from "./skill-package-files.js";

/** External storage is the default; false is an explicit rolling-upgrade escape hatch. */
export function skillPackageStorageEnabled() {
  return process.env.PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED !== "false";
}

export const descriptorColumns = { id: snapshots.id, companyId: snapshots.companyId, contentHash: snapshots.contentHash,
  storage: snapshots.storage, upload: snapshots.upload, createdAt: snapshots.createdAt,
  restorable: sql<boolean>`${snapshots.restore} is not null`, restoreRetryAt: snapshots.restoreRetryAt };
type Descriptor = Pick<typeof snapshots.$inferSelect, "id" | "companyId" | "contentHash" | "storage" | "upload" | "createdAt" | "restoreRetryAt"> & { restorable: boolean };
export const skillVersionMetadataColumns = { ...getTableColumns(companySkillVersions),
  fileInventory: sql<CompanySkillVersionFileInventoryEntry[]>`'[]'::jsonb` };
export type StoredSkillVersion = typeof companySkillVersions.$inferSelect;
export function skillVersionFileMap(files: Array<Pick<CompanySkillVersionFileInventoryEntry, "path" | "kind" | "encoding">>): SkillPackageFileMapping[] {
  return files.map(file => ({ path: file.path, sourcePath: file.path, kind: file.kind, encoding: file.encoding ?? "utf8" as const }));
}
type Archive = { file: Promise<string>; readers: number };
type ReadScope = {
  db: Db;
  descriptors: Map<string, Promise<Descriptor>>;
  durable: Map<string, Promise<boolean>>;
  versions: Map<string, StoredSkillVersion>;
  archives?: Map<string, Archive>;
  smallArchives: Map<string, Promise<Buffer>>;
  catalog?: Promise<Map<string, string>>;
};
const readScope = new AsyncLocalStorage<ReadScope>();
async function releaseArchive(archive: Archive) {
  if (--archive.readers > 0) return;
  const file = await archive.file.catch(() => null);
  if (file) await fs.rm(path.dirname(file), { recursive: true, force: true });
}
export async function withSkillPackageReadScope<T>(db: Db, action: () => Promise<T>): Promise<T> {
  if (readScope.getStore()?.db === db) return action();
  // Staggered entrypoints share one download. Consumers of a temporary
  // file keep their own lease in case a sibling fails first.
  const archives = new Map<string, Archive>();
  const context: ReadScope = { db, descriptors: new Map(), durable: new Map(), versions: new Map(), archives, smallArchives: new Map() };
  try {
    return await readScope.run(context, action);
  } finally {
    delete context.archives;
    context.smallArchives.clear();
    await Promise.all([...archives.values()].map(releaseArchive));
  }
}
const flights = new WeakMap<Db, Map<string, Promise<unknown>>>();
const flightStartedAt = new WeakMap<Promise<unknown>, number>();
function flight<T>(db: Db, key: string, action: () => Promise<T>): Promise<T> {
  let pending = flights.get(db);
  if (!pending) { pending = new Map(); flights.set(db, pending); }
  const existing = pending.get(key);
  if (existing) return existing as Promise<T>;
  const startedAt = Date.now();
  const work = action().finally(() => pending!.delete(key));
  flightStartedAt.set(work, startedAt);
  pending.set(key, work);
  return work;
}
type SharedFlight = { work: Promise<unknown>; controller: AbortController; waiters: number };
const sharedFlights = new WeakMap<Db, Map<string, SharedFlight>>();
type PackageFillOutcome = { published: true } | { published: false; root: string };
type PackageFill = {
  work: Promise<void>;
  controller: AbortController;
  startedAt: number;
  subscribers: number;
  stagingWaiters: number;
  published: boolean;
  outcome: Promise<PackageFillOutcome>;
  notifyIdle: () => void;
};
function isTimeoutError(error: unknown): boolean {
  if ((error instanceof Error || error instanceof DOMException) && error.name === "TimeoutError") return true;
  if (error instanceof Error && error.cause instanceof DOMException && error.cause.name === "TimeoutError") return true;
  return recordedStorageFailureDiagnostics(error)?.errorCode === "TimeoutError";
}
const packageFills = new WeakMap<Db, Map<string, PackageFill>>();
function awaitWithCancellation<T>(
  promise: Promise<T>,
  cancellation: AbortSignal | undefined,
  onAbort?: () => Promise<void> | void,
): Promise<T> {
  cancellation?.throwIfAborted();
  if (!cancellation) return promise;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const aborted = () => {
      if (settled) return;
      settled = true;
      void Promise.resolve(onAbort?.()).then(
        () => reject(cancellation.reason),
        () => reject(cancellation.reason),
      );
    };
    cancellation.addEventListener("abort", aborted, { once: true });
    promise.then(
      value => {
        if (settled) return;
        settled = true;
        cancellation.removeEventListener("abort", aborted);
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        cancellation.removeEventListener("abort", aborted);
        reject(error);
      },
    );
  });
}
function sharedFlight<T>(db: Db, key: string, cancellation: AbortSignal | undefined, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  cancellation?.throwIfAborted();
  let pending = sharedFlights.get(db);
  if (!pending) { pending = new Map(); sharedFlights.set(db, pending); }
  let entry = pending.get(key);
  if (!entry) {
    const controller = new AbortController();
    entry = { controller, waiters: 0, work: Promise.resolve() };
    const created = entry;
    entry.work = action(controller.signal).finally(() => {
      if (pending!.get(key) === created) pending!.delete(key);
    });
    pending.set(key, entry);
  }
  const current = entry;
  current.waiters++;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const release = () => {
      if (settled) return false;
      settled = true;
      cancellation?.removeEventListener("abort", aborted);
      current.waiters--;
      return true;
    };
    const aborted = () => {
      if (!release()) return;
      if (current.waiters) { reject(cancellation!.reason); return; }
      if (pending!.get(key) === current) pending!.delete(key);
      current.controller.abort(cancellation!.reason);
      // The last caller owns cancellation and waits for storage/queue cleanup.
      void current.work.then(() => reject(cancellation!.reason), () => reject(cancellation!.reason));
    };
    cancellation?.addEventListener("abort", aborted, { once: true });
    current.work.then(value => { if (release()) resolve(value as T); }, error => { if (release()) reject(error); });
  });
}
export const SKILL_PACKAGE_STORAGE_IO_CONCURRENCY = 8;
export const SKILL_PACKAGE_INVENTORY_IO_CONCURRENCY = 8;
export const SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY = 8;
export const SKILL_PACKAGE_CACHE_TRIM_CONCURRENCY = 2;
export const SKILL_PACKAGE_COLD_RESPONSE_MAX_BYTES = 2 * MAX_SKILL_PACKAGE_BYTES;
type PackageIoWaiter = { wake: () => void; bytes: number };
export type PackageIoQueue = {
  active: number;
  maxConcurrency: number;
  activeBytes: number;
  maxBytes: number | null;
  waiting: PackageIoWaiter[];
};
export function createPackageIoQueue(maxConcurrency: number, maxBytes: number | null = null): PackageIoQueue {
  return { active: 0, maxConcurrency, activeBytes: 0, maxBytes, waiting: [] };
}
const storageIo = createPackageIoQueue(SKILL_PACKAGE_STORAGE_IO_CONCURRENCY);
// A decoded cold response remains owned until its post-fill cleanup finishes.
const coldResponses = createPackageIoQueue(SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY, SKILL_PACKAGE_COLD_RESPONSE_MAX_BYTES);
// Bound local response buffers independently so stalled storage does not prevent
// verified cached reads, including reads inside an existing DB transaction.
const inventoryIo = createPackageIoQueue(SKILL_PACKAGE_INVENTORY_IO_CONCURRENCY);
// Bound detached background cache trims across all companies so eviction work
// cannot compete unboundedly with foreground DB connections or storage I/O,
// without dropping queued company trims on a waiter cap.
let activeCacheTrimSlots = 0;
const cacheTrimWaiters: Array<{ wake: () => void }> = [];
async function withCacheTrimSlot<T>(signal: AbortSignal, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  if (activeCacheTrimSlots < SKILL_PACKAGE_CACHE_TRIM_CONCURRENCY) {
    activeCacheTrimSlots++;
  } else {
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        wake: () => {
          signal.removeEventListener("abort", aborted);
          resolve();
        },
      };
      const aborted = () => {
        const index = cacheTrimWaiters.indexOf(waiter);
        if (index >= 0) cacheTrimWaiters.splice(index, 1);
        reject(signal.reason);
      };
      cacheTrimWaiters.push(waiter);
      signal.addEventListener("abort", aborted, { once: true });
    });
  }
  try {
    signal.throwIfAborted();
    return await action(signal);
  } finally {
    const next = cacheTrimWaiters.shift();
    if (next) next.wake();
    else activeCacheTrimSlots--;
  }
}
export function skillPackageStorageIoDepth() {
  return { active: storageIo.active, waiting: storageIo.waiting.length };
}
const PACKAGE_IO_DEADLINE_MS = 180_000;
function canAdmitPackageIo(queue: PackageIoQueue, bytes: number): boolean {
  if (queue.active >= queue.maxConcurrency) return false;
  if (queue.maxBytes === null) return true;
  return queue.active === 0 || queue.activeBytes + bytes <= queue.maxBytes;
}
function drainPackageIoWaiters(queue: PackageIoQueue) {
  while (queue.waiting.length > 0 && canAdmitPackageIo(queue, queue.waiting[0]!.bytes)) {
    const next = queue.waiting.shift()!;
    queue.active++;
    queue.activeBytes += next.bytes;
    next.wake();
  }
}
export async function withPackageIo<T>(action: (signal: AbortSignal) => Promise<T>, cancellation: AbortSignal | undefined,
  queue = storageIo, deadlineMs: number | null = null, reservedBytes = 0): Promise<T> {
  cancellation?.throwIfAborted();
  const bytes = queue.maxBytes === null
    ? 0
    : Math.min(Math.max(0, Number.isFinite(reservedBytes) ? reservedBytes : 0), queue.maxBytes);
  if (queue.waiting.length === 0 && canAdmitPackageIo(queue, bytes)) {
    queue.active++;
    queue.activeBytes += bytes;
  } else {
    if (queue.waiting.length >= 32) throw conflict("Skill package storage is busy; retry shortly.");
    await new Promise<void>((resolve, reject) => {
      const ready = () => { cancellation?.removeEventListener("abort", aborted); resolve(); };
      const waiter: PackageIoWaiter = { wake: ready, bytes };
      const aborted = () => {
        const index = queue.waiting.indexOf(waiter);
        if (index >= 0) {
          queue.waiting.splice(index, 1);
          drainPackageIoWaiters(queue);
        }
        reject(cancellation!.reason);
      };
      queue.waiting.push(waiter);
      cancellation?.addEventListener("abort", aborted, { once: true });
    });
  }
  try {
    cancellation?.throwIfAborted();
    const deadline = deadlineMs === null ? null : AbortSignal.timeout(deadlineMs);
    const signal = deadline && cancellation ? AbortSignal.any([cancellation, deadline]) : deadline ?? cancellation ?? new AbortController().signal;
    return await action(signal);
  } finally {
    queue.active--;
    queue.activeBytes -= bytes;
    drainPackageIoWaiters(queue);
  }
}
export const SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES = 256 * 1024;
const LEGACY_RESTORE_WRITE_CONCURRENCY = 24;
export const SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
export const SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRIES = 1024;

export type CachedVersionFile = {
  size: number;
  kind: CompanySkillVersionFileInventoryEntry["kind"];
  encoding: "utf8" | "base64";
  executable: boolean;
  content: string;
  approxBytes: number;
};
export type VersionFileLruCache = {
  entries: Map<string, CachedVersionFile>;
  bytes: number;
  maxEntryBytes: number;
  maxBytes: number;
  maxEntries: number;
  get: (key: string) => CachedVersionFile | undefined;
  set: (key: string, entry: Omit<CachedVersionFile, "approxBytes">) => boolean;
};

export function createVersionFileLruCache(
  maxEntryBytes = SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES,
  maxBytes = SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_BYTES,
  maxEntries = SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRIES,
): VersionFileLruCache {
  const cache: VersionFileLruCache = {
    entries: new Map(),
    bytes: 0,
    maxEntryBytes,
    maxBytes,
    maxEntries,
    get(key) {
      const hit = cache.entries.get(key);
      if (!hit) return undefined;
      cache.entries.delete(key);
      cache.entries.set(key, hit);
      return hit;
    },
    set(key, entry) {
      const approxBytes = Math.max(entry.size, Buffer.byteLength(entry.content, "utf8"));
      if (approxBytes > cache.maxEntryBytes || approxBytes > cache.maxBytes) return false;
      const previous = cache.entries.get(key);
      if (previous) {
        cache.bytes -= previous.approxBytes;
        cache.entries.delete(key);
      }
      while (
        cache.entries.size > 0 &&
        (cache.entries.size >= cache.maxEntries || cache.bytes + approxBytes > cache.maxBytes)
      ) {
        const oldestKey = cache.entries.keys().next().value!;
        cache.bytes -= cache.entries.get(oldestKey)!.approxBytes;
        cache.entries.delete(oldestKey);
      }
      cache.entries.set(key, { ...entry, approxBytes });
      cache.bytes += approxBytes;
      return true;
    },
  };
  return cache;
}

const versionFileCaches = new WeakMap<Db, VersionFileLruCache>();

function versionFileCacheFor(owner: Db): VersionFileLruCache {
  let cache = versionFileCaches.get(owner);
  if (!cache) {
    cache = createVersionFileLruCache();
    versionFileCaches.set(owner, cache);
  }
  return cache;
}

function getCachedVersionFile(owner: Db, key: string): CachedVersionFile | undefined {
  return versionFileCaches.get(owner)?.get(key);
}

function setCachedVersionFile(owner: Db, key: string, entry: Omit<CachedVersionFile, "approxBytes">) {
  versionFileCacheFor(owner).set(key, entry);
}

type PendingCacheTrim = {
  work: Promise<void>;
  controller: AbortController;
  pendingPasses: number;
  latestDirectory: string;
};
const pendingCacheTrims = new WeakMap<Db, Map<string, PendingCacheTrim>>();
const activeCacheTrims = new Set<PendingCacheTrim>();

export async function flushPendingSkillPackageCacheTrims(db?: Db): Promise<void> {
  if (db) {
    const pending = pendingCacheTrims.get(db);
    if (!pending || pending.size === 0) return;
    await Promise.allSettled([...pending.values()].map(entry => entry.work));
    return;
  }
  while (activeCacheTrims.size > 0) {
    await Promise.allSettled([...activeCacheTrims].map(entry => entry.work));
  }
}

export async function shutdownSkillPackageCacheTrims(db?: Db): Promise<void> {
  const reason = new Error("Skill package cache trim cancelled for shutdown");
  const targets = db
    ? [...(pendingCacheTrims.get(db)?.values() ?? [])]
    : [...activeCacheTrims];
  for (const entry of targets) {
    entry.pendingPasses = 0;
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(reason);
    }
  }
  if (targets.length > 0) {
    await Promise.allSettled(targets.map(entry => entry.work));
  }
}

const manifests = new Map<string, { manifest: SkillPackageManifest; bytes: number }>();
let manifestBytes = 0;
const MAX_MANIFEST_CACHE = 16 * 1024 * 1024;
function rememberManifest(key: string, manifest: SkillPackageManifest, bytes: number) {
  if (bytes > MAX_MANIFEST_CACHE) return;
  const previous = manifests.get(key);
  if (previous) manifestBytes -= previous.bytes;
  manifests.delete(key);
  while (manifests.size && manifestBytes + bytes > MAX_MANIFEST_CACHE) {
    const first = manifests.keys().next().value!;
    manifestBytes -= manifests.get(first)!.bytes;
    manifests.delete(first);
  }
  manifests.set(key, { manifest, bytes });
  manifestBytes += bytes;
}
export function skillPackagePaths(companyId: string, snapshotId: string) {
  if (![companyId, snapshotId].every(id => /^[a-f0-9-]{36}$/i.test(id))) throw new Error("Invalid skill package identity");
  const parent = path.join(resolvePaperclipInstanceRoot(), "skills", companyId, "__packages__");
  return { parent, directory: path.join(parent, snapshotId), manifest: path.join(parent, `${snapshotId}.json`) };
}
async function readBoundedObject(storage: StorageService, companyId: string, key: string, length: number, hash: string, signal: AbortSignal) {
  if (!Number.isSafeInteger(length) || length < 0 || length > MAX_SKILL_MANIFEST_BYTES) throw new Error("Invalid skill manifest size");
  const object = await storage.getObject(companyId, key, { signal });
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of object.stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > length) throw new Error("Skill manifest exceeds its recorded size");
      chunks.push(buffer);
    }
  } finally { object.stream.destroy(); }
  const result = Buffer.concat(chunks);
  if (bytes !== length || packageSha256(result) !== hash) throw new Error("Skill manifest checksum mismatch");
  return result;
}

/** Owns immutable package storage. Authorization belongs to the referencing
 * skill/source, and must be checked even when package bytes are already cached.
 * Transaction readers supply their originating DB as cacheOwner for dedicated
 * cache locks; metadata queries remain on the caller's transaction. */
export function skillPackageStore(
  db: Db,
  suppliedStorage?: StorageService,
  cacheOwner: Db = db,
  options: { leaseNotifyDelayMs?: number } = {},
) {
  const storage = () => suppliedStorage ?? getStorageService();
  const scope = (companyId: string, id: string) => and(eq(snapshots.companyId, companyId), eq(snapshots.id, id));
  async function descriptor(companyId: string, id: string): Promise<Descriptor> {
    const load = async () => {
      const [row] = await db.select(descriptorColumns).from(snapshots).where(scope(companyId, id));
      if (!row || (!row.storage && !row.restorable && row.upload && !row.upload.legacy)) throw notFound("Installed skill package is unavailable");
      return row;
    };
    const context = readScope.getStore();
    if (context?.db !== db) return load();
    const key = `${companyId}:${id}`;
    if (!context.descriptors.has(key)) context.descriptors.set(key, load());
    return context.descriptors.get(key)!;
  }
  async function version(companyId: string, skillId: string, id: string): Promise<StoredSkillVersion | null> {
    const context = readScope.getStore();
    const cached = context?.db === db ? context.versions.get(`${companyId}:${id}`) : null;
    if (cached) return cached.companySkillId === skillId ? cached : null;
    const [row] = await db.select(skillVersionMetadataColumns).from(companySkillVersions).where(and(
      eq(companySkillVersions.companyId, companyId), eq(companySkillVersions.companySkillId, skillId), eq(companySkillVersions.id, id)));
    return row ?? null;
  }
  function remember(version: StoredSkillVersion, receipt: Descriptor | null) {
    const context = readScope.getStore();
    if (context?.db !== db) return;
    context.versions.set(`${version.companyId}:${version.id}`, version);
    if (receipt && (receipt.storage || receipt.restorable || !receipt.upload || receipt.upload.legacy)) {
      context.descriptors.set(`${receipt.companyId}:${receipt.id}`, Promise.resolve(receipt));
    }
  }
  async function prefetch(companyId: string, versionIds: string[]) {
    const context = readScope.getStore();
    if (!versionIds.length) return [];
    const rows = await db.select(skillVersionMetadataColumns).from(companySkillVersions).where(and(
      eq(companySkillVersions.companyId, companyId), inArray(companySkillVersions.id, [...new Set(versionIds)])));
    if (context?.db !== db) return rows;
    for (const row of rows) remember(row, null);
    const ids = [...new Set(rows.flatMap(row => [row.repositorySnapshotId, row.packageSnapshotId]).filter((id): id is string => Boolean(id)))];
    if (!ids.length) return rows;
    const packages = await db.select(descriptorColumns).from(snapshots).where(and(eq(snapshots.companyId, companyId), inArray(snapshots.id, ids)));
    for (const row of packages) if (row.storage || row.restorable || !row.upload || row.upload.legacy) {
      context.descriptors.set(`${companyId}:${row.id}`, Promise.resolve(row));
    }
    return rows;
  }
  async function restoreRecipe(row: Descriptor, database = db) {
    const [saved] = await database.select({ restore: snapshots.restore }).from(snapshots).where(scope(row.companyId, row.id));
    const recipe = saved?.restore;
    if (!recipe || recipe.version !== 1) throw notFound("This skill package has no exact-commit restore recipe");
    const url = new URL(recipe.repositoryUrl);
    if (!/^[a-f0-9]{40}$/i.test(recipe.commitSha) || !recipe.sourceId || !recipe.repositoryId
      || url.protocol !== "https:" || url.hostname !== "github.com" || url.username || url.password
      || !/^\/[^/]+\/[^/]+$/.test(url.pathname) || url.search || url.hash) {
      throw new Error("Invalid immutable skill package recipe");
    }
    if (recipe.skillPath) assertSkillSnapshotPath(recipe.skillPath);
    const manifest = validateSkillPackageManifest(recipe.manifest);
    if (manifest.contentHash !== row.contentHash || (row.storage && packageSha256(skillPackageManifestBytes(manifest)) !== row.storage.manifestSha256)) {
      throw new Error("Skill package restore recipe does not match its receipt");
    }
    return recipe;
  }
  async function acquireFiles(row: Descriptor, signal: AbortSignal, database = db) {
    signal.throwIfAborted();
    const [current] = await database.select({ retryAt: snapshots.restoreRetryAt }).from(snapshots).where(scope(row.companyId, row.id));
    if (current?.retryAt && current.retryAt.getTime() > Date.now()) throw conflict("The original skill package could not be acquired. Reconnect its repository and retry after the recovery backoff.");
    try {
      const recipe = await restoreRecipe(row, database);
      const read = await skillPackageRecoveryReader(database, row.companyId, recipe);
      const files = await recoverSkillPackage(recipe, read, signal);
      await database.update(snapshots).set({ restoreRetryAt: null }).where(scope(row.companyId, row.id));
      return files;
    } catch (error) {
      if (!signal.aborted) await database.update(snapshots).set({ restoreRetryAt: new Date(Date.now() + 5 * 60_000) }).where(scope(row.companyId, row.id));
      throw error;
    }
  }
  async function legacyFiles(row: Descriptor, database = db) {
    const [legacy] = await database.select({ files: snapshots.fileInventory, storage: snapshots.storage, upload: snapshots.upload })
      .from(snapshots).where(scope(row.companyId, row.id));
    if (!legacy || (!legacy.files.length && !legacy.storage)) throw notFound("Installed skill package has no saved contents");
    // A reader may have loaded its descriptor just before a migration clears
    // the legacy payload. Upgrade this request's descriptor to the published
    // receipt instead of reporting a missing historical version.
    if (legacy.storage) { row.storage = legacy.storage; row.upload = legacy.upload; }
    return legacy.files;
  }
  function verifiedManifest(row: Descriptor, bytes: Buffer) {
    const manifest = validateSkillPackageManifest(JSON.parse(bytes.toString("utf8")));
    if (row.storage && (manifest.contentHash !== row.contentHash || manifest.files.length !== row.storage.fileCount
      || manifest.totalBytes !== row.storage.totalBytes)) throw new Error("Skill package receipt does not match its manifest");
    return manifest;
  }
  async function publishManifest(row: Descriptor, paths: ReturnType<typeof skillPackagePaths>, key: string, bytes: Buffer, signal: AbortSignal) {
    signal.throwIfAborted();
    if (bytes.length > MAX_SKILL_MANIFEST_BYTES) throw new Error("Skill manifest exceeds its byte bound");
    const manifest = verifiedManifest(row, bytes);
    const temp = `${paths.manifest}.${randomUUID()}`;
    try { await fs.writeFile(temp, bytes, { flag: "wx", mode: 0o600, signal }); signal.throwIfAborted(); await fs.rename(temp, paths.manifest); }
    finally { await fs.rm(temp, { force: true }); }
    rememberManifest(key, manifest, bytes.length);
    return manifest;
  }
  // Catalog contents are mutable. Only accept a complete reproduction of a
  // single-file receipt, never an override of the admitted package.
  async function installationFile(version: StoredSkillVersion) {
    const context = readScope.getStore();
    if (context?.db !== db) return;
    const candidate = async (item: StoredSkillVersion) => {
      const map = item.packageFileMap;
      if (item.companyId !== version.companyId || item.repositorySnapshotId || !item.packageSnapshotId
        || (map && (map.length !== 1 || map[0]!.path !== "SKILL.md" || map[0]!.sourcePath !== "SKILL.md"))) return;
      const row = await context.descriptors.get(`${item.companyId}:${item.packageSnapshotId}`);
      if (row?.storage?.fileCount !== 1 || row.storage.totalBytes > SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES) return;
      const key = `${skillPackagePaths(row.companyId, row.id).manifest}:${row.storage.manifestSha256}`;
      if (!manifests.has(key)) return { key, row, receipt: row.storage };
    };
    const match = await candidate(version);
    if (!match) return;
    context.catalog ??= (async () => {
      const versions = [...context.versions.values()];
      const eligible = await Promise.all(versions.map(candidate));
      const ids = versions.filter((_, i) => eligible[i]).map(item => item.id);
      if (!ids.length) return new Map<string, string>();
      const rows = await db.select({ id: companySkills.currentVersionId, markdown: companySkills.markdown }).from(companySkills)
        .where(and(eq(companySkills.companyId, version.companyId), inArray(companySkills.currentVersionId, ids),
          sql`octet_length(${companySkills.markdown}) <= ${SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES}`)).limit(32);
      return new Map(rows.map(row => [row.id!, row.markdown]));
    })();
    const markdown = (await context.catalog).get(version.id);
    if (markdown === undefined || Buffer.byteLength(markdown) !== match.receipt.totalBytes) return;
    const manifest = skillPackageManifest([{ path: "SKILL.md", kind: "skill", content: markdown }]);
    const bytes = skillPackageManifestBytes(manifest);
    if (manifest.contentHash !== match.row.contentHash || bytes.length !== match.receipt.manifestBytes
      || packageSha256(bytes) !== match.receipt.manifestSha256) return;
    rememberManifest(match.key, manifest, bytes.length);
    return { ...manifest.files[0]!, generated: Buffer.from(markdown) };
  }

  async function manifestFor(row: Descriptor, cancellation?: AbortSignal): Promise<SkillPackageManifest> {
    cancellation?.throwIfAborted();
    const paths = skillPackagePaths(row.companyId, row.id);
    const key = `${paths.manifest}:${row.storage?.manifestSha256 ?? row.contentHash}`;
    const cached = manifests.get(key);
    if (cached) {
      manifests.delete(key);
      manifests.set(key, cached);
      return cached.manifest;
    }
    const load = async (signal: AbortSignal) => {
      await ensureSkillCacheDirectory(paths.parent, true);
      // Legacy manifests have no independently stored checksum. Derive them once
      // per process from the authoritative row until the operator migrates it.
      let bytes: Buffer | null = null;
      if (row.storage) {
        try {
          const file = await fs.open(paths.manifest, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const stat = await file.stat();
            if (stat.isFile() && stat.size <= MAX_SKILL_MANIFEST_BYTES) bytes = await file.readFile();
          } finally { await file.close(); }
        } catch (error) {
          if (!["ENOENT", "ELOOP", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        }
        signal.throwIfAborted();
        if (bytes && bytes.length <= MAX_SKILL_MANIFEST_BYTES && packageSha256(bytes) === row.storage.manifestSha256) {
          const manifest = verifiedManifest(row, bytes);
          rememberManifest(key, manifest, bytes.length);
          return manifest;
        }
        try {
          if (row.storage.provider !== storage().provider) throw new Error("Skill package storage provider changed");
          bytes = await withPackageIo(io => readBoundedObject(storage(), row.companyId, row.storage!.manifestKey,
            row.storage!.manifestBytes, row.storage!.manifestSha256, io), signal, storageIo, PACKAGE_IO_DEADLINE_MS);
        } catch (error) {
          signal.throwIfAborted();
          const saved = await withPackageIo(() => withDedicatedDbConnection(cacheOwner, async database => {
            const [legacy] = await database.select({ files: snapshots.fileInventory }).from(snapshots).where(scope(row.companyId, row.id));
            return legacy?.files.length ? skillPackageManifestBytes(skillPackageManifest(legacy.files)) : null;
          }), signal);
          if (saved && packageSha256(saved) === row.storage!.manifestSha256) bytes = saved;
          else if (row.restorable) bytes = skillPackageManifestBytes((await restoreRecipe(row)).manifest);
          else throw error;
        }
      } else if (row.restorable) {
        bytes = skillPackageManifestBytes((await restoreRecipe(row)).manifest);
      } else if (!bytes) {
        bytes = await withPackageIo(() => withDedicatedDbConnection(cacheOwner, async database => {
          const files = await legacyFiles(row, database);
          return row.storage ? null : skillPackageManifestBytes(skillPackageManifest(files));
        }), signal);
        if (!bytes) return manifestFor(row, signal);
      }
      return publishManifest(row, paths, key, bytes, signal);
    };
    return sharedFlight(db, `manifest:${key}`, cancellation, load);
  }
  async function restoreInto(row: Descriptor, manifest: SkillPackageManifest, staging: string,
    archivePath: string, signal: AbortSignal, allowRecovery = true, database = db) {
    let legacy: CompanySkillVersionFileInventoryEntry[] | null = null;
    if (!row.storage && !row.restorable) legacy = await legacyFiles(row, database);
    try {
      if (row.storage) {
        await downloadArchive(row, archivePath, signal);
        await extractSkillPackageArchive(archivePath, staging, manifest, signal);
      }
    } catch (error) {
      if (isStorageUnavailableError(error) && signal.aborted) throw error;
      signal.throwIfAborted();
      // A missing/corrupt archive must not hide a still-authoritative legacy
      // body. Only then use the saved, authorized immutable Git recipe.
      const [saved] = await database.select({ files: snapshots.fileInventory }).from(snapshots).where(scope(row.companyId, row.id));
      if (saved?.files.length && skillPackageManifest(saved.files).contentHash === row.contentHash) legacy = saved.files;
      else if (row.restorable && allowRecovery) legacy = await acquireFiles(row, signal, database);
      else throw error;
      await fs.rm(staging, { recursive: true, force: true });
      await fs.mkdir(staging);
    }
    if (!row.storage && row.restorable && !legacy) {
      if (!allowRecovery) throw notFound("Skill package bytes are not stored");
      legacy = await acquireFiles(row, signal, database);
    }
    if (legacy) {
      const expectedByPath = new Map(manifest.files.map(entry => [entry.path, entry]));
      const stagedFiles = legacy.map(file => {
        const normalizedPath = assertSkillSnapshotPath(file.path);
        return { file, normalizedPath, target: path.join(staging, normalizedPath) };
      });
      const parentDirs = new Set<string>();
      for (const item of stagedFiles) {
        const dir = path.dirname(item.target);
        if (dir !== staging) parentDirs.add(dir);
      }
      const runPool = async <T>(items: readonly T[], work: (item: T) => Promise<void>) => {
        if (items.length === 0) return;
        let nextIndex = 0;
        let hasError = false;
        let firstError: unknown;
        await Promise.all(Array.from({ length: Math.min(LEGACY_RESTORE_WRITE_CONCURRENCY, items.length) }, async () => {
          while (!hasError) {
            const index = nextIndex++;
            if (index >= items.length) return;
            try {
              signal.throwIfAborted();
              await work(items[index]!);
            } catch (error) {
              if (!hasError) {
                hasError = true;
                firstError = error;
              }
              return;
            }
          }
        }));
        if (hasError) throw firstError;
      };
      await runPool([...parentDirs], async dir => {
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      });
      await runPool(stagedFiles, async ({ file, normalizedPath, target }) => {
        const mode = file.executable ? 0o555 : 0o444;
        const content = skillFileBytes(file);
        const handle = await fs.open(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, mode);
        let stat;
        try {
          await handle.chmod(mode);
          if (content.byteLength > 0) await handle.writeFile(content, { signal });
          stat = await handle.stat({ bigint: true });
        } finally {
          await handle.close();
        }
        const expected = expectedByPath.get(normalizedPath);
        if (expected && content.byteLength === expected.size && packageSha256(content) === expected.sha256) {
          recordFileManifestVerification(target, stat, expected.sha256);
        }
      });
    }
    if (!await verifySkillPackageDirectory(staging, manifest.files)) throw new Error("Restored skill package does not match its manifest");
  }
  async function downloadArchive(row: Descriptor, archivePath: string, signal: AbortSignal) {
    if (!row.storage) throw notFound("Skill package archive is unavailable");
    if (row.storage.provider !== storage().provider) throw new Error("Skill package storage provider changed");
    const { archiveKey, archiveBytes, archiveSha256 } = row.storage;
    if (!Number.isSafeInteger(archiveBytes) || archiveBytes <= 0 || archiveBytes > MAX_SKILL_PACKAGE_BYTES + MAX_SKILL_MANIFEST_BYTES) {
      throw new Error("Invalid skill package archive size");
    }
    const object = await storage().getObject(row.companyId, archiveKey, { signal });
    const digest = boundedHashStream(archiveBytes);
    await pipeline(object.stream, digest.stream, createWriteStream(archivePath, { flags: "wx", mode: 0o600 }), { signal });
    const actual = digest.result();
    if (actual.bytes !== archiveBytes || actual.sha256 !== archiveSha256) throw new Error("Skill package archive checksum mismatch");
  }

  async function withArchive<T>(companyId: string, id: string, consume: (archivePath: string, signal: AbortSignal) => Promise<T>): Promise<T>;
  async function withArchive<T>(companyId: string, id: string, consume: (archive: string | Buffer, signal: AbortSignal) => Promise<T>, allowBuffer: true): Promise<T>;
  async function withArchive<T>(companyId: string, id: string, ...args:
    [(archivePath: string, signal: AbortSignal) => Promise<T>] | [(archive: string | Buffer, signal: AbortSignal) => Promise<T>, true]
  ): Promise<T> {
    const row = await descriptor(companyId, id);
    if (!row.storage) throw notFound("Skill package archive is unavailable");
    const paths = skillPackagePaths(companyId, id);
    const key = `${paths.directory}:${row.storage.archiveSha256}`;
    const context = readScope.getStore();
    const archives = context?.db === db ? context.archives : undefined;
    // Keep small installs off disk. At most eight 256 KiB compressed objects
    // per preparation can use this path, regardless of the number of skills.
    if (args.length === 2 && row.storage.archiveBytes <= SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES) {
      const small = archives ? context!.smallArchives : undefined;
      const existing = small?.get(key);
      if (existing || !small || small.size < SKILL_PACKAGE_STORAGE_IO_CONCURRENCY) {
        const { provider, archiveKey, archiveBytes, archiveSha256 } = row.storage;
        if (provider !== storage().provider) throw new Error("Skill package storage provider changed");
        const bytes = existing ?? withPackageIo(signal => readBoundedObject(storage(), companyId, archiveKey,
          archiveBytes, archiveSha256, signal), undefined, storageIo, PACKAGE_IO_DEADLINE_MS);
        small?.set(key, bytes);
        const file = await bytes;
        return withPackageIo(signal => args[0](file, signal), undefined, storageIo, PACKAGE_IO_DEADLINE_MS);
      }
    }
    let active = archives?.get(key);
    if (!active) {
      const file = withPackageIo(async signal => {
        await ensureSkillCacheDirectory(paths.parent, true);
        const temp = await fs.mkdtemp(path.join(paths.parent, ".package-"));
        const archive = path.join(temp, "archive.tar.gz");
        try {
          await downloadArchive(row, archive, signal);
          return archive;
        } catch (error) {
          await fs.rm(temp, { recursive: true, force: true });
          throw error;
        }
      }, undefined, storageIo, PACKAGE_IO_DEADLINE_MS);
      active = { file, readers: archives ? 1 : 0 };
      archives?.set(key, active);
    }
    active.readers++;
    try {
      const file = await active.file;
      return await withPackageIo(signal => args[0](file, signal), undefined, storageIo, PACKAGE_IO_DEADLINE_MS);
    } finally {
      await releaseArchive(active);
    }
  }

  function scheduleCacheTrim(companyId: string, directory: string) {
    let pending = pendingCacheTrims.get(cacheOwner);
    if (!pending) {
      pending = new Map();
      pendingCacheTrims.set(cacheOwner, pending);
    }
    const trimKey = `${companyId}:${path.dirname(directory)}`;
    const existing = pending.get(trimKey);
    if (existing) {
      existing.latestDirectory = directory;
      existing.pendingPasses++;
      return;
    }
    const activeStorage = storage();
    const state: PendingCacheTrim = {
      work: Promise.resolve(),
      controller: new AbortController(),
      pendingPasses: 1,
      latestDirectory: directory,
    };
    const work = (async () => {
      while (state.pendingPasses > 0 && !state.controller.signal.aborted) {
        state.pendingPasses--;
        const targetDirectory = state.latestDirectory;
        await withCacheTrimSlot(
          state.controller.signal,
          signal => withDedicatedDbConnection(cacheOwner, async database => {
            // Verify possible eviction candidates outside both the preparation lock
            // and the storage slot used for this fill; take the lock only to remove.
            const reader = skillPackageStore(database, activeStorage, cacheOwner);
            await trimSkillPackageCache(
              database,
              companyId,
              targetDirectory,
              (candidateId, verifySignal) => reader.verifyDurable(companyId, candidateId, verifySignal).catch(() => false),
              async remove => {
                try { await withSkillVersionCacheLock(cacheOwner, companyId, remove, true, "exclusive"); }
                catch (error) { if (!(error instanceof SkillCacheBusy)) throw error; }
              },
              signal,
            );
          }),
        ).catch(() => undefined);
      }
    })().finally(() => {
      activeCacheTrims.delete(state);
      if (pending!.get(trimKey) === state) pending!.delete(trimKey);
    });
    state.work = work;
    activeCacheTrims.add(state);
    pending.set(trimKey, state);
  }
  // Archive reads and verification own private scratch space outside the warm
  // preparation lock. Administrative reads briefly try that lock to publish.
  async function withIsolatedPackage<T>(companyId: string, id: string,
    consume: (root: string, manifest: SkillPackageManifest, signal: AbortSignal) => Promise<T>, allowRecovery = true, cancellation?: AbortSignal, cacheRead = false) {
    cancellation?.throwIfAborted();
    // Preserve the caller's transaction view before taking an I/O permit. All
    // later SQL uses a private connection, so a queued transaction cannot hold
    // the ordinary pool connection needed by an active cold response.
    const row = await descriptor(companyId, id);
    const manifest = await manifestFor(row, cancellation);
    const read = () => readIsolatedPackage(row, manifest, consume, allowRecovery, cancellation, cacheRead);
    return cacheRead ? withPackageIo(read, cancellation, coldResponses, null, manifest.totalBytes) : read();
  }
  async function readIsolatedPackage<T>(row: Descriptor, manifest: SkillPackageManifest,
    consume: (root: string, manifest: SkillPackageManifest, signal: AbortSignal) => Promise<T>, allowRecovery: boolean,
    cancellation: AbortSignal | undefined, cacheRead: boolean,
    onPublishSkipped?: (staging: string, signal: AbortSignal) => Promise<void>) {
    const { companyId, id } = row;
    let published = false;
    const result = await withPackageIo(signal => withDedicatedDbConnection(cacheOwner, async database => {
      const parent = skillPackagePaths(companyId, id).parent;
      await ensureSkillCacheDirectory(parent, true);
      const staging = await fs.mkdtemp(path.join(parent, ".verify-"));
      const archive = `${staging}.tar.gz`;
      try {
        await restoreInto(row, manifest, staging, archive, signal, allowRecovery, database);
        const result = await consume(staging, manifest, signal);
        if (cacheRead) {
          // Network, extraction, hashing and response reads all happen before
          // this short publication lock. Busy preparation keeps its priority.
          const paths = skillPackagePaths(companyId, id);
          const previous = await fs.mkdtemp(path.join(parent, ".verify-"));
          try {
            await withSkillVersionCacheLock(cacheOwner, companyId, async () => {
              if (isSkillPackageActive(paths.directory) || flights.get(db)?.has(`files:${paths.directory}`)) return;
              const didPublish = await publishSkillDirectoryAtomically(
                cacheOwner,
                staging,
                paths.directory,
                () => verifySkillPackageDirectory(paths.directory, manifest.files),
              );
              if (didPublish) {
                relocateSkillPackageVerification(staging, paths.directory, manifest.files);
                touchSkillPackage(paths.directory);
                published = true;
              }
            }, true, "shared");
          } catch (error) { if (!(error instanceof SkillCacheBusy)) throw error; }
          finally { await fs.rm(previous, { recursive: true, force: true }); }
          if (!published && onPublishSkipped) {
            await onPublishSkipped(staging, signal);
          }
        }
        return result;
      } finally { await fs.rm(staging, { recursive: true, force: true }); await fs.rm(archive, { force: true }); }
    }, { admitWithoutWaiting: true }), cancellation, storageIo, PACKAGE_IO_DEADLINE_MS);
    cancellation?.throwIfAborted();
    if (published) {
      // Schedule eviction off the response critical path so cold reads never
      // stall on S3 verification of unrelated cached packages.
      scheduleCacheTrim(companyId, skillPackagePaths(companyId, id).directory);
    }
    return result;
  }
  async function materialize(row: Descriptor, manifest: SkillPackageManifest, allowTimeoutRetry = true): Promise<{ directory: string; created: boolean }> {
    const paths = skillPackagePaths(row.companyId, row.id);
    const joinedAt = Date.now();
    const work = flight(db, `files:${paths.directory}`, async () => {
      await ensureSkillCacheDirectory(paths.parent, true);
      if (await verifySkillPackageDirectory(paths.directory, manifest.files)) return { directory: paths.directory, created: false };
      return withPackageIo(async signal => {
        const staging = await fs.mkdtemp(path.join(paths.parent, ".package-"));
        const archivePath = `${staging}.tar.gz`;
        try {
          await restoreInto(row, manifest, staging, archivePath, signal);
          // Atomic publication under shared locks: never unlink a valid peer copy
          // out from under concurrent readers.
          const published = await publishSkillDirectoryAtomically(cacheOwner, staging, paths.directory, () => verifySkillPackageDirectory(paths.directory, manifest.files));
          if (published) relocateSkillPackageVerification(staging, paths.directory, manifest.files);
          return { directory: paths.directory, created: published };
        } finally { await fs.rm(staging, { recursive: true, force: true }); await fs.rm(archivePath, { force: true }); }
      }, undefined, storageIo, PACKAGE_IO_DEADLINE_MS);
    });
    const startedAt = flightStartedAt.get(work) ?? joinedAt;
    try {
      return await work;
    } catch (error) {
      if (
        allowTimeoutRetry
        && isTimeoutError(error)
        && joinedAt > startedAt
        && Date.now() - joinedAt < PACKAGE_IO_DEADLINE_MS
      ) {
        return materialize(row, manifest, false);
      }
      throw error;
    }
  }
  async function withPackage<T>(companyId: string, id: string, consume: (root: string, manifest: SkillPackageManifest) => Promise<T>) {
    const row = await descriptor(companyId, id);
    const manifest = await manifestFor(row);
    return withSkillVersionCacheLock(db, companyId, async () => {
      const restored = await materialize(row, manifest);
      return withActiveSkillPackage(restored.directory, async () => {
        touchSkillPackage(restored.directory);
        if (restored.created) {
          // Schedule package-cache trimming off the foreground startup path after
          // the outermost shared lock releases so cold fills never stall on S3
          // durability verification of unrelated cached packages.
          const triggerTrim = async () => {
            scheduleCacheTrim(companyId, restored.directory);
          };
          if (!deferAfterSkillVersionCacheLock(db, companyId, triggerTrim)) {
            scheduleCacheTrim(companyId, restored.directory);
          }
        }
        return consume(restored.directory, manifest);
      });
    }, false, "shared");
  }
  async function files(companyId: string, id: string, isolated = false): Promise<CompanySkillVersionFileInventoryEntry[]> {
    return (isolated ? withIsolatedPackage : withPackage)(companyId, id, async (root, manifest) => {
      const result: CompanySkillVersionFileInventoryEntry[] = [];
      for (const entry of manifest.files) result.push({ path: entry.path, kind: entry.kind, content: (await fs.readFile(path.join(root, entry.path))).toString(entry.encoding),
        ...(entry.encoding === "base64" ? { encoding: entry.encoding } : {}), ...(entry.executable ? { executable: true } : {}) });
      return result;
    });
  }
  async function expireFailedUpload(companyId: string, id: string, token: string) {
    const deadline = performance.now() + 1_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        db.transaction(async tx => {
          if (performance.now() >= deadline) return;
          const remainingMs = Math.max(1, Math.floor(deadline - performance.now()));
          await tx.execute(sql`select set_config('statement_timeout', ${`${remainingMs}ms`}, true)`);
          if (performance.now() >= deadline) return;
          await tx.update(snapshots).set({ upload: sql`jsonb_set(${snapshots.upload}, '{expiresAt}', to_jsonb(now()))` })
            .where(and(scope(companyId, id), sql`${snapshots.storage} is null`, sql`${snapshots.upload}->>'token' = ${token}`));
        }),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 1_000); }),
      ]);
    } catch {
    } finally { clearTimeout(timer); }
  }
  async function isUploadOwnerDead(existingUpload: SkillPackageUpload | null | undefined): Promise<boolean> {
    const owner = existingUpload?.ownerStamp;
    if (!owner || !owner.bootId) return false;
    if (owner.bootId === currentControllerBootId()) return false;
    const localProof = await proveOwnerGone({
      kind: "local",
      scope: "skill_package_upload",
      generation: null,
      host: owner.host,
      processSpace: owner.processSpace,
      bootId: owner.bootId,
      pid: owner.pid,
      processStartedAt: owner.processStartedAt,
      processGroupId: null,
      touchedAt: existingUpload.claimedAt ?? null,
    });
    if (localProof.verdict === "gone") return true;
    // Cross-space proofs already consulted controllerInstance via proveOwnerGone.
    if (
      localProof.reason === "controller_lease_held"
      || localProof.reason === "controller_lease_grace"
    ) {
      return false;
    }
    const touchedAtMs = existingUpload.claimedAt ? Date.parse(existingUpload.claimedAt) : Number.NaN;
    const touchedAt = Number.isFinite(touchedAtMs) ? new Date(touchedAtMs) : null;
    const leaseState = await proveControllerInstance(db, owner.bootId, touchedAt);
    return leaseState === "stopped" || leaseState === "fenced";
  }
  async function prepare(companyId: string, files: CompanySkillVersionFileInventoryEntry[], migrateLegacy = false, cancellation?: AbortSignal, restore?: SkillPackageRestoreRecipe): Promise<string> {
    return (await preparePackage(companyId, files, migrateLegacy, cancellation, restore)).id;
  }

  // Share the actual upload's verification with its callers. A pre-existing
  // receipt does not prove that the archived content is still readable.
  async function preparePackage(companyId: string, files: CompanySkillVersionFileInventoryEntry[],
    migrateLegacy = false, cancellation?: AbortSignal, restore?: SkillPackageRestoreRecipe,
  ): Promise<{ id: string; verifiedManifest?: SkillPackageManifest }> {
    cancellation?.throwIfAborted();
    const manifest = skillPackageManifest(files);
    if (restore && !skillPackageManifestBytes(restore.manifest).equals(skillPackageManifestBytes(manifest))) throw new Error("Restore recipe does not describe these package bytes");
    const prepared = await flight(db, `prepare:${companyId}:${manifest.contentHash}`, async () => {
      const signal = cancellation ? AbortSignal.any([cancellation, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000);
      const token = randomUUID();
      const prefix = `${companyId}/skill-packages/${token}`;
      const ownerProcess = readCurrentControllerProcessStamp();
      const ownerHost = hostname();
      const makeUploadClaim = (legacy: boolean): SkillPackageUpload => {
        const nowMs = Date.now();
        return {
          token,
          legacy,
          provider: storage().provider,
          archiveKey: `${prefix}/files.tar.gz`,
          manifestKey: `${prefix}/manifest.json`,
          expiresAt: new Date(nowMs + 10 * 60_000).toISOString(),
          claimedAt: new Date(nowMs).toISOString(),
          ownerStamp: {
            bootId: ownerProcess.bootId,
            pid: ownerProcess.pid,
            processStartedAt: ownerProcess.processStartedAt,
            host: ownerHost,
            processSpace: ownerProcess.hostHash,
          },
        };
      };
      let upload = makeUploadClaim(false);
      const [created] = await db.transaction(async tx => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillPackages);
        return tx.insert(snapshots).values({ companyId, contentHash: manifest.contentHash, upload, restore,
          migrationAt: null, maintenanceAt: new Date(Date.now() + 24 * 60 * 60_000) }).onConflictDoNothing().returning(descriptorColumns);
      });
      let existing = created ?? (await db.select(descriptorColumns).from(snapshots).where(and(eq(snapshots.companyId, companyId), eq(snapshots.contentHash, manifest.contentHash))))[0]!;
      while (!created) {
        signal.throwIfAborted();
        if (existing.storage || (!existing.upload && !migrateLegacy && !existing.restorable)) {
          // Content deduplication must not attach a recipe with different kind or
          // encoding metadata to an already published manifest.
          if (restore && !existing.restorable && existing.storage?.manifestSha256 === packageSha256(skillPackageManifestBytes(manifest))) {
            await db.update(snapshots).set({ restore }).where(and(scope(companyId, existing.id), sql`${snapshots.restore} is null`));
          }
          return { id: existing.id, durable: existing.storage?.durable === true };
        }
        // A stale claim (expired, or whose uploading process is proven dead/fenced/expired)
        // is replaced atomically; the DB trigger retains its exact keys in the deletion outbox.
        // Never reuse keys from another attempt.
        const ownerDead = existing.upload ? await isUploadOwnerDead(existing.upload) : false;
        upload = makeUploadClaim(!existing.upload || Boolean(existing.upload.legacy));
        const reclaimGuard = ownerDead && existing.upload?.token
          ? sql`(${snapshots.upload} is null or (${snapshots.upload}->>'expiresAt')::timestamptz <= now() or ${snapshots.upload}->>'token' = ${existing.upload.token})`
          : sql`(${snapshots.upload} is null or (${snapshots.upload}->>'expiresAt')::timestamptz <= now())`;
        const [claimed] = await db.update(snapshots).set({
          upload,
          // Push maintenance_at into the future so concurrent skillPackageWork.retire()
          // (`where maintenance_at <= now()`) cannot clear it while this upload is active.
          maintenanceAt: sql`greatest(coalesce(${snapshots.maintenanceAt}, now()), now() + interval '24 hours')`,
        }).where(and(scope(companyId, existing.id),
          sql`${snapshots.storage} is null`,
          reclaimGuard)).returning(descriptorColumns);
        if (claimed) { existing = claimed; break; }
        try { await delay(250, undefined, { signal }); }
        catch (error) { signal.throwIfAborted(); throw error; }
        const [current] = await db.select(descriptorColumns).from(snapshots).where(scope(companyId, existing.id));
        if (!current) throw notFound("Skill package was removed during preparation");
        existing = current;
      }
      // Fast completed uploads release their temporary upload lease immediately; defer notifying the controller
      // lease worker so routine package checks and startup syncs do not trigger idle lease renewals, while
      // bounding the delay by the active controller lease timings so a short-TTL boot renews before fencing.
      const leaseNotifyDelayMs = options.leaseNotifyDelayMs ?? Math.min(
        5_000,
        effectiveControllerLeaseRenewMs(),
        Math.max(100, Math.floor(effectiveControllerLeaseTtlMs() / 3)),
      );
      const leaseNotifyTimer = setTimeout(() => { currentControllerProcessStamp(); }, leaseNotifyDelayMs);
      leaseNotifyTimer.unref?.();
      return withPackageIo(async () => {
        const root = skillPackagePaths(companyId, existing.id).parent;
        await ensureSkillCacheDirectory(root, true);
        const staging = await fs.mkdtemp(path.join(root, ".upload-"));
        const archivePath = path.join(staging, "files.tar.gz");
        const manifestBuffer = skillPackageManifestBytes(manifest);
        if (manifestBuffer.length > MAX_SKILL_MANIFEST_BYTES) throw new Error("Skill manifest exceeds its byte bound");
        const backend = storage();
        try {
          const archive = await writeSkillPackageArchive(archivePath, files, signal);
          await backend.putFile({ companyId, namespace: "skill-packages", objectKey: upload.archiveKey, originalFilename: "files.tar.gz",
            contentType: "application/gzip", body: createReadStream(archivePath), byteSize: archive.bytes, sha256: archive.sha256, sourceFile: archivePath, signal });
          await backend.putFile({ companyId, namespace: "skill-packages", objectKey: upload.manifestKey, originalFilename: "manifest.json",
            contentType: "application/json", body: manifestBuffer, signal });
          const receipt: SkillPackageStorageReceipt = { format: "tar-gzip-v1", provider: backend.provider, ...(!restore ? { durable: true } : {}),
            archiveKey: upload.archiveKey, archiveSha256: archive.sha256, archiveBytes: archive.bytes,
            manifestKey: upload.manifestKey, manifestSha256: packageSha256(manifestBuffer), manifestBytes: manifestBuffer.length,
            fileCount: manifest.files.length, totalBytes: manifest.totalBytes };
          // A complete read verifies storage independently before publishing any reference.
          await readBoundedObject(backend, companyId, receipt.manifestKey, receipt.manifestBytes, receipt.manifestSha256, signal);
          const verify = await backend.getObject(companyId, receipt.archiveKey, { signal });
          const digest = boundedHashStream(receipt.archiveBytes);
          const downloaded = path.join(staging, "verified.tar.gz");
          await pipeline(verify.stream, digest.stream, createWriteStream(downloaded, { flags: "wx", mode: 0o600 }), { signal });
          const actual = digest.result();
          if (actual.bytes !== receipt.archiveBytes || actual.sha256 !== receipt.archiveSha256) throw new Error("Uploaded skill package checksum mismatch");
          const restored = path.join(staging, "restored");
          await fs.mkdir(restored);
          await extractSkillPackageArchive(downloaded, restored, manifest, signal);
          signal.throwIfAborted();
          const [saved] = await db.transaction(async tx => {
            await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillPackages);
            return tx.update(snapshots).set({ storage: receipt, upload: null, ...(restore ? { restore } : {}) })
              .where(and(scope(companyId, existing.id), sql`${snapshots.upload}->>'token' = ${token}`)).returning({ id: snapshots.id });
          });
          if (!saved) throw conflict("Skill package upload ownership changed");
          return { id: saved.id, verifiedManifest: manifest, durable: receipt.durable === true };
        } finally {
          await fs.rm(staging, { recursive: true, force: true });
        }
      }, signal).catch(async error => {
        await expireFailedUpload(companyId, existing.id, token);
        throw error;
      }).finally(() => {
        clearTimeout(leaseNotifyTimer);
      });
    });
    // An existing durable receipt needs no promotion. Rewriting it before
    // locking the skill would invert the publisher's skill -> package order.
    if (!prepared.durable) {
      const [retained] = await db.update(snapshots).set({ maintenanceAt: new Date(Date.now() + 24 * 60 * 60_000),
        ...(!restore ? { storage: sql`jsonb_set(${snapshots.storage}, '{durable}', 'true'::jsonb)` } : {}) })
        .where(and(scope(companyId, prepared.id), sql`${snapshots.storage} is not null`)).returning({ id: snapshots.id });
      if (!retained) return preparePackage(companyId, files, true, cancellation, restore);
    }
    return prepared;
  }
  async function bindRestore(companyId: string, id: string, restore: SkillPackageRestoreRecipe) {
    const manifest = validateSkillPackageManifest(restore.manifest);
    // Called in the source publication transaction. A failed import must not
    // leave a later successful import bound to an uncommitted source identity.
    await db.update(snapshots).set({ restore }).where(and(scope(companyId, id),
      eq(snapshots.contentHash, manifest.contentHash),
      sql`${snapshots.storage}->>'manifestSha256' = ${packageSha256(skillPackageManifestBytes(manifest))}`,
      sql`exists (select 1 from ${companySkillSources} s where s.company_id = ${companyId}
        and s.id = ${restore.sourceId} and s.removed_at is null)`,
      sql`not exists (select 1 from ${companySkillSources} s where s.company_id = ${companyId}
        and s.id::text = ${snapshots.restore}->>'sourceId' and s.removed_at is null)`));
  }
  async function verifyDurable(companyId: string, id: string, cancellation?: AbortSignal,
    validate?: (root: string, manifest: SkillPackageManifest) => Promise<boolean>): Promise<boolean> {
    const action = async () => {
      cancellation?.throwIfAborted();
      const row = await descriptor(companyId, id);
      if (!row.storage) {
        await manifestFor(row, cancellation);
        if (!row.storage) return validate ? withIsolatedPackage(companyId, id, validate, false, cancellation) : true;
      }
      if (row.storage.provider !== storage().provider) throw new Error("Skill package storage provider changed; migrate its objects before switching storage");
      return withPackageIo(async signal => {
        const receipt = row.storage!;
        const bytes = await readBoundedObject(storage(), companyId, receipt.manifestKey, receipt.manifestBytes, receipt.manifestSha256, signal);
        const manifest = validateSkillPackageManifest(JSON.parse(bytes.toString("utf8")));
        if (manifest.contentHash !== row.contentHash) return false;
        const parent = skillPackagePaths(companyId, id).parent;
        await ensureSkillCacheDirectory(parent, true);
        const staging = await fs.mkdtemp(path.join(parent, ".verify-"));
        try {
          const object = await storage().getObject(companyId, receipt.archiveKey, { signal });
          const digest = boundedHashStream(receipt.archiveBytes);
          const archive = path.join(staging, "files.tar.gz");
          await pipeline(object.stream, digest.stream, createWriteStream(archive, { flags: "wx", mode: 0o600 }), { signal });
          const actual = digest.result();
          if (actual.bytes !== receipt.archiveBytes || actual.sha256 !== receipt.archiveSha256) return false;
          const restored = path.join(staging, "files");
          await fs.mkdir(restored);
          await extractSkillPackageArchive(archive, restored, manifest, signal);
          return validate ? await validate(restored, manifest) : true;
        } finally { await fs.rm(staging, { recursive: true, force: true }); }
      }, cancellation, storageIo, PACKAGE_IO_DEADLINE_MS);
    };
    const context = readScope.getStore();
    const key = `${companyId}:${id}`;
    if (context?.db !== db || validate || cancellation) return action();
    if (!context.durable.has(key)) context.durable.set(key, action());
    return context.durable.get(key)!;
  }
  async function readPackageFile(root: string, entry: SkillPackageManifest["files"][number], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const filename = path.join(root, entry.path);
    await ensureSkillCacheDirectory(path.dirname(filename));
    const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== entry.size) throw new Error("Invalid cached skill file");
      const bytes = Buffer.alloc(entry.size);
      let offset = 0;
      while (offset < bytes.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Error("Invalid cached skill file");
        offset += bytesRead;
      }
      if (packageSha256(bytes) !== entry.sha256) throw new Error("Invalid cached skill file");
      return bytes;
    } finally { await handle.close(); }
  }
  async function readFromPackageOrFallback<T>(
    row: Descriptor,
    manifest: SkillPackageManifest,
    allowRecovery: boolean,
    cancellation: AbortSignal | undefined,
    readFromDirectory: (root: string, signal: AbortSignal) => Promise<T>,
    allowPublishedRetry = true,
    allowTimeoutRetry = true,
  ): Promise<T> {
    const directory = skillPackagePaths(row.companyId, row.id).directory;
    const cached = await withPackageIo(
      signal => readFromDirectory(directory, signal).catch(() => null),
      cancellation,
      inventoryIo,
      PACKAGE_IO_DEADLINE_MS,
    );
    if (cached !== null) return cached;
    cancellation?.throwIfAborted();

    let pending = packageFills.get(cacheOwner);
    if (!pending) {
      pending = new Map();
      packageFills.set(cacheOwner, pending);
    }
    const key = `${row.companyId}:${row.id}:${allowRecovery}`;
    let entry = pending.get(key);
    if (!entry) {
      const controller = new AbortController();
      let resolveOutcome!: (outcome: PackageFillOutcome) => void;
      let rejectOutcome!: (error: unknown) => void;
      const outcome = new Promise<PackageFillOutcome>((resolve, reject) => {
        resolveOutcome = resolve;
        rejectOutcome = reject;
      });
      void outcome.catch(() => undefined);
      let notifyIdle = () => {};
      const created: PackageFill = {
        controller,
        startedAt: Date.now(),
        subscribers: 1,
        stagingWaiters: 0,
        published: false,
        outcome,
        work: Promise.resolve(),
        notifyIdle: () => notifyIdle(),
      };
      let ownerActive = true;
      let hasOwnerResult = false;
      let ownerResult: T | undefined;
      created.work = withPackageIo(
        () => readIsolatedPackage(
          row,
          manifest,
          async (root, _m, innerSignal) => {
            if (!ownerActive) return;
            try {
              const result = await withPackageIo(
                signal => readFromDirectory(root, signal),
                innerSignal,
                inventoryIo,
                PACKAGE_IO_DEADLINE_MS,
              );
              if (ownerActive) {
                ownerResult = result;
                hasOwnerResult = true;
              }
            } catch (error) {
              if (ownerActive) throw error;
            }
          },
          allowRecovery,
          controller.signal,
          true,
          async staging => {
            if (pending!.get(key) === created) pending!.delete(key);
            resolveOutcome({ published: false, root: staging });
            while (created.stagingWaiters > 0) {
              await new Promise<void>(resolve => { notifyIdle = resolve; });
            }
          },
        ),
        controller.signal,
        coldResponses,
        null,
        manifest.totalBytes,
      )
        .then(() => {
          created.published = true;
          if (pending!.get(key) === created) pending!.delete(key);
          resolveOutcome({ published: true });
        })
        .catch(error => {
          if (pending!.get(key) === created) pending!.delete(key);
          rejectOutcome(error);
          throw error;
        });
      void created.work.catch(() => undefined);
      pending.set(key, created);

      let ownerReleased = false;
      const releaseOwner = () => {
        if (ownerReleased) return;
        ownerReleased = true;
        ownerActive = false;
        ownerResult = undefined;
        hasOwnerResult = false;
        created.subscribers--;
      };
      try {
        await awaitWithCancellation(created.work, cancellation, () => {
          releaseOwner();
          if (created.subscribers === 0 && !created.published) {
            if (pending!.get(key) === created) pending!.delete(key);
            created.controller.abort(cancellation!.reason);
            return created.work.then(() => undefined, () => undefined);
          }
        });
        if (!hasOwnerResult) {
          throw new Error("Skill package cold read completed without a result");
        }
        return ownerResult!;
      } finally {
        if (!ownerReleased) {
          ownerReleased = true;
          created.subscribers--;
        }
      }
    }

    const current = entry;
    const joinedAt = Date.now();
    current.subscribers++;
    current.stagingWaiters++;
    let subscriberReleased = false;
    let stagingReleased = false;
    const releaseStagingWaiter = () => {
      if (stagingReleased) return;
      stagingReleased = true;
      current.stagingWaiters--;
      current.notifyIdle();
    };
    const releaseSubscriber = () => {
      if (subscriberReleased) return;
      subscriberReleased = true;
      current.subscribers--;
    };

    try {
      let outcome: PackageFillOutcome;
      try {
        outcome = await awaitWithCancellation(current.outcome, cancellation, () => {
          releaseStagingWaiter();
          releaseSubscriber();
          if (current.subscribers === 0 && !current.published) {
            if (pending!.get(key) === current) pending!.delete(key);
            current.controller.abort(cancellation!.reason);
            return current.work.then(() => undefined, () => undefined);
          }
        });
      } catch (error) {
        // A late subscriber that joined an already-running fill near expiry
        // should get one fresh attempt instead of inheriting the owner's timeout.
        if (
          allowTimeoutRetry
          && !cancellation?.aborted
          && isTimeoutError(error)
          && joinedAt > current.startedAt
          && Date.now() - joinedAt < PACKAGE_IO_DEADLINE_MS
        ) {
          releaseStagingWaiter();
          releaseSubscriber();
          return readFromPackageOrFallback(
            row,
            manifest,
            allowRecovery,
            cancellation,
            readFromDirectory,
            allowPublishedRetry,
            false,
          );
        }
        throw error;
      }
      if (outcome.published) {
        releaseStagingWaiter();
        const publishedRead = await withActiveSkillPackage(
          directory,
          () => withPackageIo(
            signal => readFromDirectory(directory, signal).catch(() => null),
            cancellation,
            inventoryIo,
            PACKAGE_IO_DEADLINE_MS,
          ),
        );
        cancellation?.throwIfAborted();
        if (publishedRead !== null) return publishedRead;
        releaseSubscriber();
        if (allowPublishedRetry) {
          return readFromPackageOrFallback(row, manifest, allowRecovery, cancellation, readFromDirectory, false);
        }
        return withPackageIo(
          () => readIsolatedPackage(
            row,
            manifest,
            (root, _manifest, signal) => readFromDirectory(root, signal),
            allowRecovery,
            cancellation,
            true,
          ),
          cancellation,
          coldResponses,
          null,
          manifest.totalBytes,
        );
      }
      try {
        return await withPackageIo(
          signal => readFromDirectory(outcome.root, signal),
          cancellation,
          inventoryIo,
          PACKAGE_IO_DEADLINE_MS,
        );
      } finally {
        releaseStagingWaiter();
      }
    } finally {
      releaseStagingWaiter();
      releaseSubscriber();
    }
  }
  async function versionFiles(version: StoredSkillVersion, allowRecovery = true, cancellation?: AbortSignal): Promise<CompanySkillVersionFileInventoryEntry[]> {
    cancellation?.throwIfAborted();
    if (!version.packageSnapshotId) {
      const [row] = await db.select({ ...skillVersionMetadataColumns, files: companySkillVersions.fileInventory }).from(companySkillVersions).where(and(
        eq(companySkillVersions.companyId, version.companyId), eq(companySkillVersions.id, version.id)));
      if (row?.packageSnapshotId) return versionFiles(row, allowRecovery, cancellation);
      return row?.files ?? [];
    }
    const id = version.packageSnapshotId;
    const row = await descriptor(version.companyId, id);
    const manifest = await manifestFor(row, cancellation);
    const read = async (root: string, signal: AbortSignal) => {
      const byPath = new Map(manifest.files.map(file => [file.path, file]));
      const result: CompanySkillVersionFileInventoryEntry[] = [];
      for (const mapping of version.packageFileMap ?? manifest.files.map(file => ({ ...file, sourcePath: file.path }))) {
        assertSkillSnapshotPath(mapping.path);
        assertSkillSnapshotPath(mapping.sourcePath);
        const file = byPath.get(mapping.sourcePath);
        if (!file) throw new Error("Skill version references a missing package file");
        const encoding = mapping.encoding ?? file.encoding;
        result.push({ path: mapping.path, kind: mapping.kind,
          content: (await readPackageFile(root, file, signal)).toString(encoding),
          ...(encoding === "base64" ? { encoding } : {}), ...(file.executable ? { executable: true } : {}) });
      }
      return result;
    };
    // Verify bytes as they are read, without holding the warm preparation lock.
    // A descriptor survives eviction; a missing/racing file falls back to storage.
    const root = skillPackagePaths(version.companyId, id).directory;
    const result = await withPackageIo(signal => read(root, signal).catch(() => null), cancellation, inventoryIo, PACKAGE_IO_DEADLINE_MS);
    if (result) {
      touchSkillPackage(root);
      return result;
    }
    cancellation?.throwIfAborted();
    const acquire = () => readFromPackageOrFallback(row, manifest, allowRecovery, cancellation, read);
    return cancellation ? acquire() : flight(db, `version-read:${version.companyId}:${version.id}:${allowRecovery}`, acquire);
  }
  async function readVersionFile(version: StoredSkillVersion, relativePath: string, allowRecovery = true, maxBytes = Number.MAX_SAFE_INTEGER) {
    assertSkillSnapshotPath(relativePath);
    if (!version.packageSnapshotId) {
      const [row] = await db.select({ ...skillVersionMetadataColumns,
        file: sql<(CompanySkillVersionFileInventoryEntry & { tooLarge?: boolean }) | null>`(
          select case when octet_length(f->>'content')::bigint > ${maxBytes}::bigint
            then jsonb_build_object('tooLarge', true) else f end
          from jsonb_array_elements(${companySkillVersions.fileInventory}) f
          where f->>'path' = ${relativePath} limit 1)` })
        .from(companySkillVersions).where(and(eq(companySkillVersions.companyId, version.companyId), eq(companySkillVersions.id, version.id)));
      if (row?.packageSnapshotId) return readVersionFile(row, relativePath, allowRecovery, maxBytes);
      if (row?.file?.tooLarge) assertSkillPackageFileSize(maxBytes + 1, maxBytes);
      return row?.file ?? undefined;
    }
    const id = version.packageSnapshotId;
    const mapping = version.packageFileMap?.find(file => file.path === relativePath);
    if (version.packageFileMap && !mapping) return undefined;
    const sourcePath = mapping?.sourcePath ?? relativePath;
    const fileCacheKey = `${version.companyId}:${id}:${sourcePath}:${mapping?.encoding ?? "default"}`;
    const memoryCached = getCachedVersionFile(cacheOwner, fileCacheKey);
    if (memoryCached) {
      assertSkillPackageFileSize(memoryCached.size, maxBytes);
      touchSkillPackage(skillPackagePaths(version.companyId, id).directory);
      return {
        path: relativePath,
        kind: mapping?.kind ?? memoryCached.kind,
        content: memoryCached.content,
        encoding: memoryCached.encoding,
        executable: memoryCached.executable,
      };
    }
    const row = await descriptor(version.companyId, id);
    const manifest = await manifestFor(row);
    const entry = manifest.files.find(file => file.path === sourcePath);
    if (!entry) return undefined;
    assertSkillPackageFileSize(entry.size, maxBytes);
    const read = async (root: string, signal: AbortSignal) => {
      const bytes = await readPackageFile(root, entry, signal);
      const encoding = mapping?.encoding ?? entry.encoding;
      return { path: relativePath, kind: mapping?.kind ?? entry.kind, content: bytes.toString(encoding),
        encoding, executable: entry.executable };
    };
    const rememberIfImmutable = (
      result: { path: string; kind: CompanySkillVersionFileInventoryEntry["kind"]; content: string; encoding: "utf8" | "base64"; executable: boolean },
    ) => {
      if (row.storage) {
        setCachedVersionFile(cacheOwner, fileCacheKey, {
          size: entry.size,
          kind: entry.kind,
          encoding: result.encoding,
          executable: entry.executable,
          content: result.content,
        });
      }
      return result;
    };
    // Immutable cache files can be read without the preparation lock. An open
    // descriptor survives eviction; missing/racing files fall back to storage.
    const directory = skillPackagePaths(version.companyId, id).directory;
    const cached = await withPackageIo(signal => read(directory, signal).catch(() => null), undefined, inventoryIo, PACKAGE_IO_DEADLINE_MS);
    if (cached) {
      touchSkillPackage(directory);
      return rememberIfImmutable(cached);
    }
    if (hasSkillVersionCacheLock(db, version.companyId)) {
      return rememberIfImmutable(await withPackage(version.companyId, id, (root) => read(root, new AbortController().signal)));
    }
    return rememberIfImmutable(await flight(db, `file-read:${version.companyId}:${version.id}:${relativePath}:${allowRecovery}`,
      () => readFromPackageOrFallback(row, manifest, allowRecovery, undefined, read)));
  }
  async function versionInventory(version: StoredSkillVersion): Promise<Array<{ path: string; kind: CompanySkillVersionFileInventoryEntry["kind"] }>> {
    if (version.packageSnapshotId) {
      const index = version.packageFileMap ?? (await manifestFor(await descriptor(version.companyId, version.packageSnapshotId))).files;
      return index.map(({ path, kind }) => ({ path, kind }));
    }
    const [row] = await db.select({ ...skillVersionMetadataColumns, files: sql<Array<{ path: string; kind: CompanySkillVersionFileInventoryEntry["kind"] }>>`
      coalesce((select jsonb_agg(jsonb_build_object('path', f->>'path', 'kind', f->>'kind'))
        from jsonb_array_elements(${companySkillVersions.fileInventory}) f), '[]'::jsonb)` })
      .from(companySkillVersions).where(and(eq(companySkillVersions.companyId, version.companyId), eq(companySkillVersions.id, version.id)));
    if (row?.packageSnapshotId) return versionInventory(row);
    return row?.files ?? [];
  }
  return { descriptor, remember, withArchive, installationFile, prepare, preparePackage, bindRestore, files, version, prefetch, versionFiles, versionInventory, readVersionFile, withPackage, withIsolatedPackage, verifyDurable,
    recoveryRecipe: async (companyId: string, id: string) => restoreRecipe(await descriptor(companyId, id)),
    manifest: async (companyId: string, id: string, cancellation?: AbortSignal) => manifestFor(await descriptor(companyId, id), cancellation) };
}
