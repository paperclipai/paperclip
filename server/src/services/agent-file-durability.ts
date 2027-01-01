import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { and, eq } from "drizzle-orm";
import { agentFileRoots, agents, type Db, type DurableAgentFileEntry } from "@paperclipai/db";
import { HttpError, notFound, unprocessable } from "../errors.js";
import { resolveEffectiveStorageProvider } from "../storage/company-storage-router.js";
import { getStorageService, type StorageService } from "../storage/index.js";
import { isRemoteObjectStorageProvider } from "../storage/types.js";
import { assertInstructionPathSafe, instructionPath, isBinaryInstructionBuffer, MAX_INSTRUCTION_BYTES } from "./agent-instruction-files.js";
import { cachedAgentFileManifest } from "./agent-file-checkpoints.js";
import { AgentFileLimitError, MAX_AGENT_DIRECTORY_BYTES, MAX_AGENT_DIRECTORY_ENTRIES, MAX_AGENT_FILE_BYTES } from "./agent-file-store.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Owner = { companyId: string; id: string; createdAt: Date };
export type DurableAgentFileHead = typeof agentFileRoots.$inferSelect;
type Head = DurableAgentFileHead;
const EMPTY_SHA256 = createHash("sha256").update(Buffer.alloc(0)).digest("hex");
const DURABLE_FILE_BYTES_CACHE_MAX_ENTRIES = 128;
const DURABLE_FILE_BYTES_CACHE_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const DURABLE_FILE_BYTES_CACHE_MAX_ENTRY_BYTES = MAX_INSTRUCTION_BYTES;

const durableFileBytesCache = new Map<string, Buffer>();
let durableFileBytesCacheTotalBytes = 0;

export type DurableGenerationCache<V> = {
  get(companyId: string, agentId: string, generation: string, relativePath: string, contentHash: string): { hit: true; value: V } | { hit: false };
  set(companyId: string, agentId: string, generation: string, relativePath: string, contentHash: string, value: V, ttlMs: number): void;
  invalidateAgent(companyId: string, agentId: string): void;
};

export function createDurableGenerationCache<V>(options?: { maxEntries?: number }): (db: Db) => DurableGenerationCache<V> {
  const maxEntries = options?.maxEntries ?? 512;
  const caches = new WeakMap<Db, Map<string, { value: V; expiresAt: number }>>();
  const keyOf = (companyId: string, agentId: string, generation: string, relativePath: string, contentHash: string) =>
    `${companyId}\0${agentId}\0${generation}\0${relativePath}\0${contentHash}`;
  return (db: Db) => {
    let cache = caches.get(db);
    if (!cache) {
      cache = new Map();
      caches.set(db, cache);
    }
    return {
      get(companyId, agentId, generation, relativePath, contentHash) {
        const key = keyOf(companyId, agentId, generation, relativePath, contentHash);
        const entry = cache.get(key);
        if (!entry) return { hit: false };
        if (entry.expiresAt <= Date.now()) {
          cache.delete(key);
          return { hit: false };
        }
        cache.delete(key);
        cache.set(key, entry);
        return { hit: true, value: entry.value };
      },
      set(companyId, agentId, generation, relativePath, contentHash, value, ttlMs) {
        const key = keyOf(companyId, agentId, generation, relativePath, contentHash);
        if (cache.has(key)) {
          cache.delete(key);
        } else if (cache.size >= maxEntries) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey !== undefined) cache.delete(oldestKey);
        }
        cache.set(key, { value, expiresAt: Date.now() + ttlMs });
      },
      invalidateAgent(companyId, agentId) {
        const prefix = `${companyId}\0${agentId}\0`;
        for (const key of cache.keys()) {
          if (key.startsWith(prefix)) cache.delete(key);
        }
      },
    };
  };
}

const snapshotDurableGenerations = new WeakMap<object, string>();

export function tagSnapshotDurableGeneration(snapshot: object, generation: string): void {
  snapshotDurableGenerations.set(snapshot, generation);
}

export function getSnapshotDurableGeneration(snapshot: object): string | undefined {
  return snapshotDurableGenerations.get(snapshot);
}

function durableFileBytesCacheKey(companyId: string, objectKey: string, sha256: string): string {
  return `${companyId}\0${objectKey}\0${sha256}`;
}

function getCachedDurableFileBytes(key: string, expectedSize: number): Buffer | null {
  const cached = durableFileBytesCache.get(key);
  if (!cached || cached.length !== expectedSize) return null;
  durableFileBytesCache.delete(key);
  durableFileBytesCache.set(key, cached);
  return Buffer.from(cached);
}

function setCachedDurableFileBytes(key: string, bytes: Buffer): void {
  if (bytes.length > DURABLE_FILE_BYTES_CACHE_MAX_ENTRY_BYTES) return;
  const existing = durableFileBytesCache.get(key);
  if (existing) {
    durableFileBytesCacheTotalBytes -= existing.length;
    durableFileBytesCache.delete(key);
  }
  while (
    durableFileBytesCache.size >= DURABLE_FILE_BYTES_CACHE_MAX_ENTRIES
    || durableFileBytesCacheTotalBytes + bytes.length > DURABLE_FILE_BYTES_CACHE_MAX_TOTAL_BYTES
  ) {
    const oldestKey = durableFileBytesCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = durableFileBytesCache.get(oldestKey);
    durableFileBytesCache.delete(oldestKey);
    if (oldest) durableFileBytesCacheTotalBytes -= oldest.length;
  }
  durableFileBytesCache.set(key, bytes);
  durableFileBytesCacheTotalBytes += bytes.length;
}

type ColdDurableRootRow = {
  agent: typeof agents.$inferSelect;
  head: Head | null;
};

const inFlightColdRootReads = new WeakMap<Db, Map<string, Promise<ColdDurableRootRow | undefined>>>();

export function hasLocalAgentFileProjection(root: string): Promise<boolean> {
  return hasLocalProjectionOnDisk(root);
}

export function readDurableAgentRoot(
  db: Db,
  owner: { companyId: string; id: string },
): Promise<ColdDurableRootRow | undefined> {
  return readColdDurableRoot(db, owner);
}

function readColdDurableRoot(
  db: Db,
  owner: { companyId: string; id: string },
): Promise<ColdDurableRootRow | undefined> {
  let byOwner = inFlightColdRootReads.get(db);
  if (!byOwner) {
    byOwner = new Map();
    inFlightColdRootReads.set(db, byOwner);
  }
  const key = `${owner.companyId}\0${owner.id}`;
  const existing = byOwner.get(key);
  if (existing) return existing;

  const pending = db
    .select({ agent: agents, head: agentFileRoots })
    .from(agents)
    .leftJoin(
      agentFileRoots,
      and(eq(agentFileRoots.companyId, agents.companyId), eq(agentFileRoots.agentId, agents.id)),
    )
    .where(and(eq(agents.id, owner.id), eq(agents.companyId, owner.companyId)))
    .then((rows) => rows[0])
    .finally(() => {
      if (byOwner.get(key) === pending) {
        byOwner.delete(key);
      }
    });
  byOwner.set(key, pending);
  return pending;
}
const where = (owner: Pick<Owner, "companyId" | "id">) => and(eq(agentFileRoots.companyId, owner.companyId), eq(agentFileRoots.agentId, owner.id));
const marker = (root: string) => path.join(path.dirname(root), "file-sync", "durable-generation");
const adoptionReceipt = (root: string) => path.join(path.dirname(root), "file-sync", "durable-adoption.json");
export const durableAgentFilesEnabled = () => process.env.PAPERCLIP_DURABLE_AGENT_FILES === "true";

/** A newly created agent has no legacy files to import. Commit its empty
 * authority with the agent row, before any API can acknowledge file mutations. */
export async function initializeDurableAgentFiles(tx: Db, owner: { companyId: string; id: string }) {
  if (!durableAgentFilesEnabled()) return;
  await storageForCompany(owner.companyId);
  await tx.insert(agentFileRoots).values({ companyId: owner.companyId, agentId: owner.id,
    generation: randomUUID(), entries: [] }).onConflictDoNothing();
}

async function storageForCompany(companyId: string): Promise<StorageService> {
  const service = getStorageService();
  const effectiveProvider = await resolveEffectiveStorageProvider(service, companyId);
  if (!isRemoteObjectStorageProvider(effectiveProvider)) {
    throw new HttpError(503, "Durable agent files require shared object storage");
  }
  return service;
}

/** Call before changing a projection: a failed write must not leave a valid cache marker. */
const managedInstructionsChangeListeners = new Set<(companyId?: string, agentId?: string) => void>();

export function onManagedAgentInstructionsChanged(
  listener: (companyId?: string, agentId?: string) => void,
): () => void {
  managedInstructionsChangeListeners.add(listener);
  return () => {
    managedInstructionsChangeListeners.delete(listener);
  };
}

export function notifyManagedAgentInstructionsChanged(companyId?: string, agentId?: string): void {
  for (const listener of managedInstructionsChangeListeners) {
    listener(companyId, agentId);
  }
}

export async function invalidateAgentFileProjection(root: string) {
  notifyManagedAgentInstructionsChanged();
  await fs.rm(marker(root), { force: true });
}
async function mark(root: string, generation: string) {
  await atomicPrivateWrite(marker(root), generation);
}
async function atomicPrivateWrite(filename: string, contents: string) {
  await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomUUID()}`;
  try {
    await fs.writeFile(temporary, contents, { mode: 0o600 });
    await fs.rename(temporary, filename);
  } finally { await fs.rm(temporary, { force: true }); }
}

async function isLocalProjectionCurrent(head: Pick<Head, "generation"> | undefined, root: string): Promise<boolean> {
  const exists = (filename: string) => fs.stat(filename).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (!head) return !durableAgentFilesEnabled() && await exists(path.join(path.dirname(root), "file-sync", "adopted.json"));
  const generation = await fs.readFile(marker(root), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return generation === head.generation && await fs.stat(root).then(info => info.isDirectory(), () => false);
}

/**
 * True when the locked file-tree step of a save would change nothing for an
 * unchanged run: the durable head exists and the local projection is marked at
 * its generation (so restore is a no-op and persist only re-marks it), or
 * durable files are off, no head exists and the one-time local adoption is
 * already recorded (so persist returns at once). A false result asks the caller
 * to take the locked path, which adopts, restores or heals the head.
 */
export async function agentFileProjectionCurrent(db: Pick<Db, "select">, owner: { companyId: string; id: string }, root: string): Promise<boolean> {
  const [head] = await db.select({ generation: agentFileRoots.generation }).from(agentFileRoots).where(where(owner));
  return isLocalProjectionCurrent(head, root);
}

export function resolveDurableAgentFileEntry(
  head: Pick<Head, "entries">,
  relativePath: string,
  options?: { maxBytes?: number; oversizedError?: (normalizedPath: string) => Error },
): { normalizedPath: string; entry: Extract<DurableAgentFileEntry, { kind: "file" }> } | null {
  const normalizedPath = instructionPath(relativePath);
  const entry = head.entries.find((item) => item.path === normalizedPath);
  if (!entry) return null;
  if (entry.kind === "dir") {
    throw unprocessable("Instructions require regular files and directories without symlinks", { code: "INSTRUCTION_PATH_INVALID" });
  }
  if (options?.maxBytes !== undefined && entry.size > options.maxBytes) {
    throw options.oversizedError ? options.oversizedError(normalizedPath) : new Error("Agent file exceeds maximum readable size");
  }
  return { normalizedPath, entry };
}

async function readVerifiedLocalDurableFile(
  localRoot: string,
  entry: Extract<DurableAgentFileEntry, { kind: "file" }>,
): Promise<Buffer | null> {
  let handle: fs.FileHandle | undefined;
  try {
    const safeFilename = await assertInstructionPathSafe(localRoot, instructionPath(entry.path));
    handle = await fs.open(safeFilename, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== entry.size) return null;
    const bytes = await handle.readFile();
    if (bytes.length !== entry.size) return null;
    if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) return null;
    return bytes;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Read a single committed file directly from shared object storage, verifying
 * both its committed byte length and SHA-256 digest before returning bytes.
 * When `options.localRoot` is provided, a matching local file verified against
 * the committed byte length and SHA-256 digest is reused before downloading
 * from object storage.
 */
export async function readDurableAgentFileBytes(
  owner: Pick<Owner, "companyId">,
  entry: Extract<DurableAgentFileEntry, { kind: "file" }>,
  options?: { maxBytes?: number; signal?: AbortSignal; localRoot?: string },
): Promise<Buffer> {
  options?.signal?.throwIfAborted();
  const maxBytes = options?.maxBytes;
  if (maxBytes !== undefined && entry.size > maxBytes) {
    throw new Error("Agent file exceeds maximum readable size");
  }
  if (entry.objectKey === null) {
    if (entry.size !== 0 || entry.sha256 !== EMPTY_SHA256) {
      throw new Error("Agent file does not match its committed digest");
    }
    return Buffer.alloc(0);
  }
  const cacheKey = durableFileBytesCacheKey(owner.companyId, entry.objectKey, entry.sha256);
  const cached = getCachedDurableFileBytes(cacheKey, entry.size);
  if (cached !== null) {
    return cached;
  }
  if (options?.localRoot) {
    const localBytes = await readVerifiedLocalDurableFile(options.localRoot, entry);
    if (localBytes !== null) {
      setCachedDurableFileBytes(cacheKey, localBytes);
      return Buffer.from(localBytes);
    }
  }
  const service = await storageForCompany(owner.companyId);
  const signal = options?.signal
    ? AbortSignal.any([AbortSignal.timeout(30_000), options.signal])
    : AbortSignal.timeout(30_000);
  const object = await service.getObject(owner.companyId, entry.objectKey, { signal });
  const hash = createHash("sha256");
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of object.stream) {
      signal.throwIfAborted();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > entry.size || (maxBytes !== undefined && size > maxBytes)) {
        throw new Error("Agent file exceeds its committed size");
      }
      hash.update(buffer);
      chunks.push(buffer);
    }
  } catch (error) {
    object.stream.destroy?.();
    throw error;
  }
  if (size !== entry.size || hash.digest("hex") !== entry.sha256) {
    throw new Error("Agent file does not match its committed digest");
  }
  const result = Buffer.concat(chunks);
  setCachedDurableFileBytes(cacheKey, result);
  return Buffer.from(result);
}

type SharedProjectionReadOutcome<T> =
  | { kind: "value"; value: T }
  | { kind: "deferred"; finalize: () => Promise<T> }
  | { kind: "fallback" };

export type SharedAgentFileProjectionReadConnection = Db | Tx;

async function hasLocalProjectionOnDisk(root: string): Promise<boolean> {
  const exists = (filename: string) => fs.stat(filename).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  return await exists(root) || await exists(marker(root));
}

async function readLocalProjectionGeneration(root: string): Promise<string | null> {
  return fs.readFile(marker(root), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

/**
 * Run a read-only operation against a managed agent's local file projection
 * under a shared row lock (`FOR SHARE`) when the projection exists on disk.
 * Concurrent readers run in parallel without serializing on `FOR UPDATE`, while
 * writers (`FOR UPDATE`) remain mutually exclusive so reads never observe
 * half-written trees or removed files. When `options.coldRoot` does not exist
 * on disk (e.g. cold ephemeral Cloud disk) and `durableRead` is supplied, the
 * read fetches `agents` and `agent_file_roots` together in one joined MVCC
 * snapshot query without opening a `FOR SHARE` transaction so agent settings
 * and committed file entries stay atomically consistent. When a local
 * projection exists on disk, `FOR SHARE` is acquired; warm single-file reads
 * probe only `generation` unless `options.prefetchHeadForWarmRead` is set.
 */
export async function withSharedAgentFileProjectionRead<T>(
  db: Db,
  owner: { companyId: string; id: string },
  resolveRoot: (agent: typeof agents.$inferSelect) => string | null,
  read: (tx: Tx, agent: typeof agents.$inferSelect, root: string, head?: Head, headGeneration?: string) => Promise<T>,
  fallback: () => Promise<T>,
  durableRead?: (
    connection: SharedAgentFileProjectionReadConnection,
    agent: typeof agents.$inferSelect,
    root: string,
    head: Head,
  ) => Promise<(() => Promise<T>) | null>,
  options?: {
    coldRoot?: string;
    prefetchHeadForWarmRead?: boolean;
  },
): Promise<T> {
  if (durableRead && options?.coldRoot && !(await hasLocalProjectionOnDisk(options.coldRoot))) {
    const row = await readColdDurableRoot(db, owner);
    if (!row) throw notFound("Agent not found");
    const freshRoot = resolveRoot(row.agent);
    if (!freshRoot) return fallback();
    if (freshRoot === options.coldRoot || !(await hasLocalProjectionOnDisk(freshRoot))) {
      if (row.head) {
        const finalize = await durableRead(db, row.agent, freshRoot, row.head);
        if (finalize !== null) return finalize();
      }
      return fallback();
    }
  }
  const outcome: SharedProjectionReadOutcome<T> = await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.id, owner.id), eq(agents.companyId, owner.companyId)))
      .for("share");
    if (!current) throw notFound("Agent not found");
    const root = resolveRoot(current);
    if (!root) return { kind: "fallback" };
    if (durableRead) {
      const localGeneration = options?.prefetchHeadForWarmRead ? null : await readLocalProjectionGeneration(root);
      if (localGeneration !== null) {
        const [headMeta] = await tx.select({ generation: agentFileRoots.generation }).from(agentFileRoots).where(where(current));
        if (headMeta && headMeta.generation === localGeneration && await fs.stat(root).then((info) => info.isDirectory(), () => false)) {
          return { kind: "value", value: await read(tx, current, root, undefined, headMeta.generation) };
        }
        if (headMeta) {
          const [head] = await tx.select().from(agentFileRoots).where(where(current));
          if (head) {
            const finalize = await durableRead(tx, current, root, head);
            if (finalize !== null) return { kind: "deferred", finalize };
          }
        }
        return { kind: "fallback" };
      }
      const [head] = await tx.select().from(agentFileRoots).where(where(current));
      if (await isLocalProjectionCurrent(head, root)) {
        if (options?.prefetchHeadForWarmRead && head) {
          const finalize = await durableRead(tx, current, root, head);
          if (finalize !== null) return { kind: "deferred", finalize };
        }
        return { kind: "value", value: await read(tx, current, root, head, head?.generation) };
      }
      if (head) {
        const finalize = await durableRead(tx, current, root, head);
        if (finalize !== null) return { kind: "deferred", finalize };
      }
      return { kind: "fallback" };
    }
    const [headMeta] = await tx.select({ generation: agentFileRoots.generation }).from(agentFileRoots).where(where(current));
    if (await isLocalProjectionCurrent(headMeta, root)) {
      return { kind: "value", value: await read(tx, current, root, undefined, headMeta?.generation) };
    }
    return { kind: "fallback" };
  });
  if (outcome.kind === "value") return outcome.value;
  if (outcome.kind === "deferred") return outcome.finalize();
  return fallback();
}

/** Under the agent row lock. A durable head remains authoritative even after
 * the opt-in is removed; silently falling back would lose acknowledged writes. */
export async function restoreDurableAgentFiles(tx: Tx, owner: Owner, root: string): Promise<boolean> {
  let [head] = await tx.select().from(agentFileRoots).where(where(owner));
  if (!head) {
    const filename = await assertInstructionPathSafe(path.dirname(adoptionReceipt(root)), path.basename(adoptionReceipt(root)));
    const contents = await fs.readFile(filename, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (contents !== null) {
      const receipt = JSON.parse(contents) as { version: number; agentCreatedAt: string; head: Head };
      if (receipt.version !== 1 || receipt.head.companyId !== owner.companyId || receipt.head.agentId !== owner.id
        || receipt.agentCreatedAt !== owner.createdAt.toISOString() || !Array.isArray(receipt.head.entries)) {
        throw new Error("Agent file adoption receipt does not match its owner");
      }
      // A first save can roll back the head after changing local files. Replay
      // only the pre-mutation manifest whose immutable bytes were uploaded,
      // never adopt the now-dirty directory as fresh legacy input.
      [head] = await tx.insert(agentFileRoots).values({ companyId: owner.companyId, agentId: owner.id,
        generation: receipt.head.generation, entries: receipt.head.entries }).returning();
      await invalidateAgentFileProjection(root);
    }
  }
  if (!head) return false;
  const service = await storageForCompany(owner.companyId);
  const generation = await fs.readFile(marker(root), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (generation === head.generation && await fs.stat(root).then(s => s.isDirectory()).catch(() => false)) return true;
  const scope = restoreScope.getStore();
  const deferrable = scope?.deferring === true && !scope.used;
  if (scope) scope.used = true;
  const stageKey = `${owner.companyId}:${owner.id}:${root}`;
  const staged = scope?.staged.get(stageKey);
  if (staged?.generation === head.generation && !staged.claimed) {
    staged.claimed = true;
    scope!.staged.delete(stageKey);
    staged.refs--;
    try {
      await invalidateAgentFileProjection(root);
      await fs.rm(root, { recursive: true, force: true });
      await fs.rename(staged.directory, root);
      await mark(root, head.generation);
      return true;
    } finally { await fs.rm(staged.directory, { recursive: true, force: true }); }
  }
  if (deferrable) throw new AgentFilesRestoreDeferred(owner, root, head);
  const temporary = path.join(path.dirname(root), `.agent-files-${randomUUID()}`);
  try {
    await downloadAgentFiles(service, owner, head.entries, temporary);
    await invalidateAgentFileProjection(root);
    await fs.rm(root, { recursive: true, force: true });
    await fs.rename(temporary, root);
    await mark(root, head.generation);
    return true;
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}

async function downloadAgentFiles(service: StorageService, owner: Pick<Owner, "companyId">,
  entries: DurableAgentFileEntry[], temporary: string) {
  await fs.mkdir(temporary, { recursive: true, mode: 0o700 });
  const failed = new AbortController();
  const signal = AbortSignal.any([AbortSignal.timeout(30_000), failed.signal]);
  let next = 0;
  const restoreEntry = async (entry: DurableAgentFileEntry) => {
    signal.throwIfAborted();
    const relative = instructionPath(entry.path);
    if (entry.kind === "dir") {
      await assertInstructionPathSafe(temporary, `${relative}/.path-check`);
      await fs.mkdir(path.join(temporary, relative), { recursive: true, mode: 0o700 }); return;
    }
    const filename = await assertInstructionPathSafe(temporary, relative);
    await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    const handle = await fs.open(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, entry.mode & 0o777);
    try {
      const hash = createHash("sha256");
      let size = 0;
      if (entry.objectKey !== null) {
        const object = await service.getObject(owner.companyId, entry.objectKey, { signal });
        await pipeline(object.stream, new Transform({ transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length;
          if (size > entry.size) return callback(new Error("Agent file exceeds its committed size"));
          hash.update(chunk); callback(null, chunk);
        } }), handle.createWriteStream(), { signal });
      }
      if (size !== entry.size || hash.digest("hex") !== entry.sha256) throw new Error("Agent file does not match its committed digest");
    } finally { await handle.close(); }
  };
  const workers = Array.from({ length: Math.min(8, entries.length) }, async () => {
    try {
      while (next < entries.length) {
        signal.throwIfAborted();
        await restoreEntry(entries[next++]!);
      }
    } catch (error) {
      failed.abort(error);
      throw error;
    }
  });
  await Promise.allSettled(workers);
  signal.throwIfAborted();
}

class AgentFilesRestoreDeferred extends Error {
  constructor(readonly owner: Owner, readonly root: string, readonly head: Head) { super("agent_files_restore_deferred"); }
}
type StagedAgentFiles = { generation: string; directory: string; claimed: boolean; refs: number };
type SharedRestore = StagedAgentFiles & { promise: Promise<void> };
type RestoreScope = { staged: Map<string, StagedAgentFiles>; deferring: boolean; used: boolean };
const restoreScope = new AsyncLocalStorage<RestoreScope>();
const inFlightRestores = new Map<string, SharedRestore>();
const RESTORE_DEFERRALS = 2;

async function releaseStagedRestore(staged: StagedAgentFiles) {
  staged.refs--;
  if (staged.refs === 0 && !staged.claimed) {
    await fs.rm(staged.directory, { recursive: true, force: true });
  }
}

export async function withAgentFilesRestoredBeforeLock<T>(
  work: () => Promise<T>,
  options?: { singleflight?: boolean },
): Promise<T> {
  const singleflight = options?.singleflight === true;
  const scope: RestoreScope = { staged: new Map(), deferring: true, used: false };
  try {
    for (let attempt = 0; ; attempt++) {
      scope.deferring = attempt < RESTORE_DEFERRALS;
      scope.used = false;
      try {
        return await restoreScope.run(scope, work);
      } catch (error) {
        if (!(error instanceof AgentFilesRestoreDeferred)) throw error;
        const stageKey = `${error.owner.companyId}:${error.owner.id}:${error.root}`;
        const previous = scope.staged.get(stageKey);
        scope.staged.delete(stageKey);
        if (previous) await releaseStagedRestore(previous);

        const restoreKey = `${stageKey}:${error.head.generation}`;
        let shared = singleflight ? inFlightRestores.get(restoreKey) : undefined;
        if (shared) {
          shared.refs++;
        } else {
          const directory = path.join(path.dirname(error.root), `.agent-files-${randomUUID()}`);
          const created: SharedRestore = {
            generation: error.head.generation,
            directory,
            claimed: false,
            refs: 1,
            promise: Promise.resolve(),
          };
          created.promise = (async () => {
            try {
              const svc = await storageForCompany(error.owner.companyId);
              await downloadAgentFiles(svc, error.owner, error.head.entries, directory);
            } finally {
              if (singleflight && inFlightRestores.get(restoreKey) === created) {
                inFlightRestores.delete(restoreKey);
              }
            }
          })();
          if (singleflight) inFlightRestores.set(restoreKey, created);
          shared = created;
        }

        try {
          await shared.promise;
          scope.staged.set(stageKey, shared);
        } catch (failure) {
          await releaseStagedRestore(shared);
          throw failure;
        }
      }
    }
  } finally {
    await Promise.all([...scope.staged.values()].map(releaseStagedRestore));
  }
}

/** Objects uploaded before the agent row lock, by content (`sha256:size`). */
export type PreparedAgentFileObjects = ReadonlyMap<string, { objectKey: string; binary: boolean }>;
const contentKey = (sha256: string, size: number) => `${sha256}:${size}`;

/** Stream one file to object storage. The upload fails unless the bytes match
 * the expected size and digest, so a stored object always has that content. */
async function uploadAgentFile(service: StorageService, owner: { companyId: string; id: string },
  filename: string, size: number, sha256: string, signal: AbortSignal): Promise<{ objectKey: string; binary: boolean }> {
  const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  const source = handle.createReadStream();
  const hash = createHash("sha256");
  const chunks: Buffer[] | null = size <= MAX_INSTRUCTION_BYTES ? [] : null;
  let read = 0;
  const body = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    read += chunk.length;
    if (read > size) return callback(new Error("Agent file changed during upload"));
    hash.update(chunk);
    chunks?.push(chunk);
    callback(null, chunk);
  }, flush(callback) {
    callback(read === size && hash.digest("hex") === sha256 ? null : new Error("Agent file changed during upload"));
  } });
  try {
    const [result] = await Promise.all([service.putFile({ companyId: owner.companyId, namespace: `agent-files/${owner.id}`,
      originalFilename: null, contentType: "application/octet-stream", body,
      byteSize: size, sha256, signal }), pipeline(source, body, { signal })]);
    return { objectKey: result.objectKey, binary: chunks ? isBinaryInstructionBuffer(Buffer.concat(chunks)) : true };
  } finally { source.destroy(); body.destroy(); await handle.close(); }
}

/**
 * Upload the files a run changed before its save takes the agent row lock, so
 * the locked commit only records object keys. Objects are immutable and
 * verified by digest; the commit uses one only for a file with the same digest
 * and size. An object that no commit uses (a refused save, or a crash before
 * the commit) is never authoritative and is removed by the object collector
 * after its grace period. This step is an optimization: a file it could not
 * upload is uploaded by the locked commit as before.
 */
export async function uploadAgentFilesBeforeCommit(db: Db, owner: { companyId: string; id: string }, sourceDir: string,
  files: ReadonlyArray<{ path: string; size: number; sha256: string }>): Promise<PreparedAgentFileObjects> {
  const prepared = new Map<string, { objectKey: string; binary: boolean }>();
  if (files.length === 0) return prepared;
  try {
    const [head] = await db.select({ entries: agentFileRoots.entries }).from(agentFileRoots).where(where(owner));
    if (!head && !durableAgentFilesEnabled()) return prepared;
    const service = await storageForCompany(owner.companyId);
    const committed = new Map(head?.entries.map(entry => [entry.path, entry]));
    const signal = AbortSignal.timeout(30_000);
    for (const file of files) {
      const key = contentKey(file.sha256, file.size);
      const old = committed.get(file.path);
      if (file.size === 0 || prepared.has(key) || (old?.kind === "file" && old.sha256 === file.sha256 && old.size === file.size)) continue;
      const filename = await assertInstructionPathSafe(sourceDir, instructionPath(file.path));
      prepared.set(key, await uploadAgentFile(service, owner, filename, file.size, file.sha256, signal));
    }
  } catch {
    // The locked commit uploads whatever is missing and reports its own errors.
  }
  return prepared;
}

const inFlightLegacyBinaryBackfills = new WeakMap<Db, Map<string, Promise<Head>>>();

export async function backfillLegacyDurableBinaryFlags(
  db: Db,
  owner: { companyId: string; id: string },
  head: Head,
  localRoot?: string,
): Promise<Head> {
  if (head.entries.every((entry) => entry.kind !== "file" || entry.binary !== undefined)) {
    return head;
  }
  let byKey = inFlightLegacyBinaryBackfills.get(db);
  if (!byKey) {
    byKey = new Map();
    inFlightLegacyBinaryBackfills.set(db, byKey);
  }
  const key = `${owner.companyId}\0${owner.id}\0${head.generation}`;
  const existing = byKey.get(key);
  if (existing) return existing;

  const pending = (async (): Promise<Head> => {
    const healedEntries: DurableAgentFileEntry[] = [...head.entries];
    const pendingIndexes: number[] = [];
    let changed = false;
    for (let index = 0; index < healedEntries.length; index++) {
      const entry = healedEntries[index]!;
      if (entry.kind !== "file" || entry.binary !== undefined) continue;
      if (entry.size === 0) {
        healedEntries[index] = { ...entry, binary: false };
        changed = true;
      } else if (entry.size > MAX_INSTRUCTION_BYTES) {
        healedEntries[index] = { ...entry, binary: true };
        changed = true;
      } else {
        pendingIndexes.push(index);
      }
    }
    for (let offset = 0; offset < pendingIndexes.length; offset += 8) {
      await Promise.all(pendingIndexes.slice(offset, offset + 8).map(async (index) => {
        const entry = healedEntries[index] as Extract<DurableAgentFileEntry, { kind: "file" }>;
        if (localRoot) {
          try {
            const filename = await assertInstructionPathSafe(localRoot, instructionPath(entry.path));
            const binary = await classifyAgentFileBinary(filename, entry.size, entry.sha256);
            healedEntries[index] = { ...entry, binary };
            changed = true;
            return;
          } catch {
          }
        }
        try {
          const bytes = await readDurableAgentFileBytes(owner, entry, { maxBytes: MAX_INSTRUCTION_BYTES });
          healedEntries[index] = { ...entry, binary: isBinaryInstructionBuffer(bytes) };
          changed = true;
        } catch {
        }
      }));
    }
    if (changed) {
      await db
        .update(agentFileRoots)
        .set({ entries: healedEntries })
        .where(and(where(owner), eq(agentFileRoots.generation, head.generation)))
        .catch(() => {});
    }
    return { ...head, entries: healedEntries };
  })().finally(() => {
    if (byKey.get(key) === pending) {
      byKey.delete(key);
    }
  });
  byKey.set(key, pending);
  return pending;
}

async function classifyAgentFileBinary(filename: string, expectedSize: number, expectedSha256: string): Promise<boolean> {
  if (expectedSize === 0) return false;
  if (expectedSize > MAX_INSTRUCTION_BYTES) return true;
  const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== expectedSize) {
      throw new Error("Agent file changed during upload");
    }
    const buffer = Buffer.alloc(expectedSize + 1);
    let length = 0;
    while (length <= expectedSize) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== expectedSize) throw new Error("Agent file changed during upload");
    const bytes = buffer.subarray(0, length);
    if (createHash("sha256").update(bytes).digest("hex") !== expectedSha256) {
      throw new Error("Agent file changed during upload");
    }
    return isBinaryInstructionBuffer(bytes);
  } finally {
    await handle.close();
  }
}

/** Publish immutable bytes before the database head. A failed/uncertain database
 * commit never removes uploaded bytes that may have become authoritative. */
export async function persistDurableAgentFiles(tx: Tx, owner: Owner, root: string, importingLegacy = false,
  prepared: PreparedAgentFileObjects = new Map()) {
  const [previous] = await tx.select().from(agentFileRoots).where(where(owner));
  if (!previous && !durableAgentFilesEnabled()) return;
  const service = await storageForCompany(owner.companyId);
  const manifest = await cachedAgentFileManifest(root);
  if (!importingLegacy) {
    if (manifest.entries.length > MAX_AGENT_DIRECTORY_ENTRIES) throw new AgentFileLimitError("Agent directory exceeds the 100,000-entry limit (files and folders)");
    let total = 0;
    for (const [relative, entry] of manifest.entries) if (entry.kind === "file") {
      if (entry.size! > MAX_AGENT_FILE_BYTES) throw new AgentFileLimitError(`Agent file "${relative}" exceeds the 256 MiB per-file limit`);
      total += entry.size!;
    }
    if (total > MAX_AGENT_DIRECTORY_BYTES) throw new AgentFileLimitError("Agent directory exceeds the 2 GiB total storage limit");
  }
  const before = new Map(previous?.entries.map(entry => [entry.path, entry]));
  const entries: DurableAgentFileEntry[] = [];
  const signal = AbortSignal.timeout(30_000);
  for (const [relative, entry] of manifest.entries) {
    signal.throwIfAborted();
    if (entry.kind === "dir") { entries.push({ path: relative, kind: "dir" }); continue; }
    if (entry.kind !== "file") throw new Error("Agent files cannot contain symbolic links");
    if (entry.size === undefined || entry.mode === undefined || !entry.hash) throw new Error("Agent file metadata is incomplete");
    const old = before.get(relative);
    const sameContent = old?.kind === "file" && old.sha256 === entry.hash && old.size === entry.size;
    const preparedEntry = sameContent ? undefined : prepared.get(contentKey(entry.hash, entry.size));
    let objectKey = sameContent ? old.objectKey : preparedEntry?.objectKey ?? null;
    let binary: boolean | undefined = sameContent ? old.binary : preparedEntry?.binary;
    let safeFilename: string | null = null;
    if (!objectKey && entry.size !== 0) {
      safeFilename = await assertInstructionPathSafe(root, relative);
      const uploaded = await uploadAgentFile(service, owner, safeFilename, entry.size, entry.hash, signal);
      objectKey = uploaded.objectKey;
      binary = uploaded.binary;
    }
    if (binary === undefined) {
      binary = entry.size === 0
        ? false
        : entry.size > MAX_INSTRUCTION_BYTES
          ? true
          : await classifyAgentFileBinary(safeFilename ?? await assertInstructionPathSafe(root, relative), entry.size, entry.hash);
    }
    entries.push({ path: relative, kind: "file", mode: entry.mode, size: entry.size, sha256: entry.hash, objectKey, binary });
  }
  if (previous && JSON.stringify(previous.entries) === JSON.stringify(entries)) {
    await mark(root, previous.generation);
    return;
  }
  const generation = randomUUID();
  if (!previous) {
    // This is a retry receipt for the one-time local import, not serving
    // authority. Once committed, Postgres and S3 suffice without this file.
    await atomicPrivateWrite(adoptionReceipt(root), JSON.stringify({ version: 1, agentCreatedAt: owner.createdAt.toISOString(),
      head: { companyId: owner.companyId, agentId: owner.id, generation, entries } }));
  }
  await tx.insert(agentFileRoots).values({ companyId: owner.companyId, agentId: owner.id, generation, entries })
    .onConflictDoUpdate({ target: [agentFileRoots.companyId, agentFileRoots.agentId], set: { generation, entries, updatedAt: new Date() } });
  await mark(root, generation);
}
