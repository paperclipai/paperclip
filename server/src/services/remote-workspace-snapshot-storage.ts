import { createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { decryptFileOffThread, digestFileOffThread, encryptFileOffThread, type FileDecryption } from "../storage/file-crypto-pool.js";
import { isStorageUnavailableError, sendThroughStorageOutage, storageOutageWaitFor, waitOutStorageOutages } from "../storage/storage-unavailable.js";
import { measureRunPhase, type ExecutionPhase } from "./execution-preparation-timing.js";
import { collectStorageRequestStats, newStorageRequestStats, type StorageRequestStats } from "../storage/request-stats.js";
import { constants, createReadStream, createWriteStream, rmSync } from "node:fs";
import { link, lstat, mkdtemp, open, realpath, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { pipeline as streamPipeline, Readable, Transform } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import { executionWorkspaceSnapshots, type Db } from "@paperclipai/db";
import { localEncryptedProvider } from "../secrets/local-encrypted-provider.js";
import type { StoredSecretVersionMaterial } from "../secrets/types.js";
import type { StorageService } from "../storage/types.js";
import { abortSnapshotAttemptUploads, notifyRemoteWorkspaceSnapshots, snapshotAttemptKeys, REMOTE_WORKSPACE_SNAPSHOT_GRACE_MS } from "./remote-workspace-snapshot-retention.js";
import { REMOTE_WORKSPACE_CAPTURE_TRANSFER_MISMATCH, WORKSPACE_ARCHIVE_IO_BUFFER_BYTES } from "./remote-workspace-archive-io.js";

const SCHEMA = "paperclip.workspace-snapshot.v1";
const KEY_SCHEMA = "paperclip.workspace-snapshot-key.v1";
const MAGIC = Buffer.from("PCWSE1\n");
const FORMAT = "paperclip.remote-workspace-archive.v1";
const DOWNLOAD_IDLE_TIMEOUT_MS = 5 * 60_000;
type SnapshotRow = typeof executionWorkspaceSnapshots.$inferSelect;
export interface WorkspaceSnapshotRef {
  schema: typeof SCHEMA;
  id: string;
  companyId: string;
  workspaceId: string;
  generation: number;
  objectKey: string;
  sha256: string;
  byteSize: number;
  key: StoredSecretVersionMaterial;
  manifestDigest: string;
}
type UploadAttempt = Omit<WorkspaceSnapshotRef, "schema" | "companyId" | "workspaceId" | "generation" | "id">;
function failure(reason: string): never { throw new Error(`remote_workspace_snapshot_${reason}`); }
const aad = (ref: Pick<WorkspaceSnapshotRef, "companyId" | "workspaceId" | "id" | "generation">) =>
  Buffer.from(JSON.stringify([SCHEMA, ref.companyId, ref.workspaceId, ref.id, ref.generation]));
const scope = (input: { companyId: string; workspaceId: string; snapshotId: string }) => and(
  eq(executionWorkspaceSnapshots.id, input.snapshotId), eq(executionWorkspaceSnapshots.companyId, input.companyId),
  eq(executionWorkspaceSnapshots.executionWorkspaceId, input.workspaceId),
);
function reference(row: SnapshotRow): WorkspaceSnapshotRef {
  if (!row.objectKey || !row.sha256 || !row.byteSize || !row.key || !row.manifestDigest) failure("not_uploaded");
  const value = { schema: SCHEMA, id: row.id, companyId: row.companyId, workspaceId: row.executionWorkspaceId,
    generation: row.generation, objectKey: row.objectKey!, sha256: row.sha256!, byteSize: row.byteSize!, key: row.key!, manifestDigest: row.manifestDigest! } as WorkspaceSnapshotRef;
  validateReference(value);
  return value;
}
function validateReference(ref: WorkspaceSnapshotRef) {
  if (ref.schema !== SCHEMA || !Number.isSafeInteger(ref.generation) || ref.generation < 1
    || !ref.objectKey.startsWith(`${ref.companyId}/workspace-snapshots/${ref.workspaceId}/${ref.id}/`)
    || !/^[a-f0-9]{64}$/.test(ref.sha256) || !/^[a-f0-9]{64}$/.test(ref.manifestDigest)
    || !Number.isSafeInteger(ref.byteSize) || ref.byteSize < MAGIC.length + 12 + 16
    || !ref.key || typeof ref.key !== "object") failure("reference_invalid");
}
async function verifyStoredSize(storage: StorageService, ref: WorkspaceSnapshotRef, signal?: AbortSignal) {
  const head = await storage.headObject(ref.companyId, ref.objectKey, { signal });
  if (!head.exists || head.contentLength !== ref.byteSize) failure("object_size_mismatch");
}
async function verifyObject(storage: StorageService, ref: WorkspaceSnapshotRef, signal?: AbortSignal) {
  const object = await storage.getObject(ref.companyId, ref.objectKey, { signal });
  const digest = createHash("sha256"); let size = 0;
  try {
    for await (const chunk of object.stream) {
      signal?.throwIfAborted(); size += chunk.length;
      if (size > ref.byteSize) failure("object_size_mismatch");
      digest.update(chunk);
    }
    if (size !== ref.byteSize || digest.digest("hex") !== ref.sha256) failure("object_hash_mismatch");
  } finally { object.stream.destroy(); }
}

export async function beginWorkspaceSnapshot(db: Db, input: {
  companyId: string; workspaceId: string; operationId: string; runId?: string | null;
  parentSnapshotId?: string | null; generation: number; epoch: number;
}) {
  if (!Number.isSafeInteger(input.generation) || input.generation < 1 || !Number.isSafeInteger(input.epoch) || input.epoch < 0) failure("generation_invalid");
  await db.transaction(async tx => {
    await notifyRemoteWorkspaceSnapshots(tx, `workspace:${input.workspaceId}`);
    await tx.insert(executionWorkspaceSnapshots).values({ companyId: input.companyId, executionWorkspaceId: input.workspaceId,
      sourceOperationId: input.operationId, sourceRunId: input.runId ?? null, parentSnapshotId: input.parentSnapshotId ?? null,
      generation: input.generation, epoch: input.epoch, format: FORMAT,
      deleteAfter: new Date(Date.now() + REMOTE_WORKSPACE_SNAPSHOT_GRACE_MS) }).onConflictDoNothing();
  });
  const [row] = await db.select().from(executionWorkspaceSnapshots).where(and(
    eq(executionWorkspaceSnapshots.companyId, input.companyId), eq(executionWorkspaceSnapshots.executionWorkspaceId, input.workspaceId),
    eq(executionWorkspaceSnapshots.sourceOperationId, input.operationId),
  ));
  if (!row || row.generation !== input.generation || row.epoch !== input.epoch || row.parentSnapshotId !== (input.parentSnapshotId ?? null)
    || row.sourceRunId !== (input.runId ?? null)) failure("operation_binding_changed");
  return row!;
}

export async function getWorkspaceSnapshot(db: Db, input: { companyId: string; workspaceId: string; snapshotId: string }) {
  const [row] = await db.select().from(executionWorkspaceSnapshots).where(scope(input));
  return row && ["uploaded", "committed", "superseded"].includes(row.status) ? reference(row) : null;
}

export async function findUnchangedWorkspaceSnapshot(input: {
  db: Db; storage: StorageService; snapshot: SnapshotRow; manifestDigest: string; archiveSha256: string; archiveBytes: number;
  timing?: WorkspaceSnapshotStorageTiming;
}): Promise<WorkspaceSnapshotRef | null> {
  return withRequestStats(input.timing, async () => {
    const { snapshot } = input;
    if (!snapshot.parentSnapshotId || snapshot.status !== "pending" || snapshot.objectKey !== null
      || snapshot.sha256 !== null || snapshot.byteSize !== null || snapshot.key !== null || snapshot.manifestDigest !== null
      || snapshot.metadata?.uploads !== undefined
        && (!Array.isArray(snapshot.metadata.uploads) || snapshot.metadata.uploads.length !== 0)) return null;
    const [parent] = await input.db.select().from(executionWorkspaceSnapshots).where(and(
      eq(executionWorkspaceSnapshots.companyId, snapshot.companyId),
      eq(executionWorkspaceSnapshots.executionWorkspaceId, snapshot.executionWorkspaceId),
      eq(executionWorkspaceSnapshots.id, snapshot.parentSnapshotId),
      eq(executionWorkspaceSnapshots.status, "committed"),
      eq(executionWorkspaceSnapshots.manifestDigest, input.manifestDigest)));
    if (!parent) return null;
    const ref = reference(parent);
    const key = await snapshotKey(ref);
    if (key.plaintextSha256 !== input.archiveSha256 || key.plaintextBytes !== input.archiveBytes) return null;
    const head = await input.storage.headObject(ref.companyId, ref.objectKey);
    return head.exists && head.contentLength === ref.byteSize ? ref : null;
  });
}

export async function recoverWorkspaceSnapshotUpload(input: {
  db: Db; storage: StorageService; snapshotId: string; companyId: string; workspaceId: string;
  signal?: AbortSignal;
}): Promise<WorkspaceSnapshotRef | null> {
  const [row] = await input.db.select().from(executionWorkspaceSnapshots).where(scope(input));
  if (!row) failure("missing");
  if (["uploaded", "committed", "superseded"].includes(row!.status)) {
    return reference(row!);
  }
  if (row!.status !== "pending") failure("not_writable");
  const attempts = Array.isArray(row!.metadata?.uploads) ? row!.metadata!.uploads as UploadAttempt[] : [];
  for (const attempt of attempts) {
    input.signal?.throwIfAborted();
    const ref: WorkspaceSnapshotRef = { schema: SCHEMA, ...attempt, id: row!.id, companyId: row!.companyId,
      workspaceId: row!.executionWorkspaceId, generation: row!.generation };
    validateReference(ref);
    if (!(await input.storage.headObject(ref.companyId, ref.objectKey, { signal: input.signal })).exists) continue;
    return ref;
  }
  return null;
}

export async function recoverWorkspaceSnapshotArchive(input: {
  db: Db; storage: StorageService; snapshotId: string; companyId: string; workspaceId: string;
  targetPath: string; signal?: AbortSignal;
}): Promise<WorkspaceSnapshotRef | null> {
  const ref = await recoverWorkspaceSnapshotUpload(input);
  if (ref) await loadWorkspaceSnapshotArchive({ ...input, reference: ref });
  return ref;
}

/**
 * Where a workspace snapshot save or restore spends its time. Each step is
 * also a `storage.snapshot.*` run phase, which reaches the run log when it runs
 * inside run preparation (a restore before the turn). Durations in ms; counts
 * only, no keys or paths.
 */
export type WorkspaceSnapshotStorageTiming = {
  priorAttemptCheckMs?: number; encryptMs?: number; digestMs?: number; putMs?: number; verifyMs?: number;
  downloadMs?: number; decryptMs?: number; plaintextVerifyMs?: number; publishMs?: number;
  bytes?: number; requests: StorageRequestStats;
};

export function newWorkspaceSnapshotStorageTiming(): WorkspaceSnapshotStorageTiming {
  return { requests: newStorageRequestStats() };
}

type TimedStep = "priorAttemptCheckMs" | "encryptMs" | "digestMs" | "putMs" | "verifyMs"
  | "downloadMs" | "decryptMs" | "plaintextVerifyMs" | "publishMs";

/** Runs one snapshot step as a run phase and adds its duration to `timing`. */
async function timedStep<T>(timing: WorkspaceSnapshotStorageTiming | undefined, key: TimedStep, phase: ExecutionPhase,
  work: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try { return await measureRunPhase(phase, work); }
  finally { if (timing) timing[key] = (timing[key] ?? 0) + Math.max(0, Math.round(performance.now() - started)); }
}

/** Collects the storage requests `work` sends into `timing`, when there is one. */
function withRequestStats<T>(timing: WorkspaceSnapshotStorageTiming | undefined, work: () => Promise<T>): Promise<T> {
  return timing ? collectStorageRequestStats(timing.requests, work) : work();
}

type WorkspaceSnapshotUpload = {
  db: Db; storage: StorageService; snapshotId: string; companyId: string; workspaceId: string;
  archivePath: string; manifestDigest: string; signal?: AbortSignal; verifiedArchivePath?: string;
  // Only an owner with an immutable logical source may replace an unavailable,
  // unpublished capture. A recoverable or concurrently published attempt wins,
  // and its returned manifest may differ from the new physical capture.
  unpublishedRecapture?: { sourceOperationId: string };
  /** Receives per-step durations and storage request counts. */
  timing?: WorkspaceSnapshotStorageTiming;
  verification?: "readback" | "upload";
  expectedArchive?: { sha256: string; byteSize: number };
};

/** Upload attempts are journaled before remote I/O. The caller owns publication. */
export async function uploadWorkspaceSnapshot(input: WorkspaceSnapshotUpload): Promise<WorkspaceSnapshotRef> {
  return withRequestStats(input.timing, () => waitOutStorageOutages(() => storageOutageWaitFor("saving the workspace", () => uploadWorkspaceSnapshotTimed(input))));
}

async function uploadWorkspaceSnapshotTimed(input: WorkspaceSnapshotUpload): Promise<WorkspaceSnapshotRef> {
  if (input.verification === "upload")
    return uploadVerifiedWorkspaceSnapshot(input, assertWorkspaceSnapshotKeyReadable, { acceptServerVerifiedUpload: false });
  if (input.verifiedArchivePath === undefined)
    return uploadVerifiedWorkspaceSnapshot(input, ref => verifyObject(input.storage, ref, input.signal), { acceptServerVerifiedUpload: true });
  input.signal?.throwIfAborted();
  const target = input.verifiedArchivePath, parent = path.dirname(target);
  if (!path.isAbsolute(target) || path.normalize(target) !== target) failure("readback_parent_invalid");
  const owner = await lstat(parent);
  const assertParent = async () => {
    const current = await lstat(parent);
    if (!current.isDirectory() || current.isSymbolicLink() || (current.mode & 0o777) !== 0o700
      || typeof process.getuid === "function" && current.uid !== process.getuid()
      || current.dev !== owner.dev || current.ino !== owner.ino || await realpath(parent) !== parent) failure("readback_parent_invalid");
  };
  await assertParent();
  await lstat(target).then(() => failure("readback_target_exists"), (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const scratch = await mkdtemp(path.join(parent, ".workspace-upload-readback-"));
  const verified: Array<{ ref: WorkspaceSnapshotRef; file: string }> = [];
  const verify = async (ref: WorkspaceSnapshotRef) => {
    if (verified.some(saved => isDeepStrictEqual(saved.ref, ref))) return;
    const file = path.join(scratch, `${randomUUID()}.pcws`);
    await loadWorkspaceSnapshotArchive({ storage: input.storage, reference: ref, targetPath: file,
      signal: input.signal, temporaryParent: scratch, bypassCache: true });
    verified.push({ ref: structuredClone(ref), file });
  };
  try {
    // This caller keeps the read-back file, so every upload is read back.
    const ref = await uploadVerifiedWorkspaceSnapshot(input, verify, { acceptServerVerifiedUpload: false });
    await verify(ref);
    const file = verified.find(saved => isDeepStrictEqual(saved.ref, ref))!.file;
    const wrapped = await snapshotKey(ref), handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat();
      if (!before.isFile() || (before.mode & 0o777) !== 0o600 || before.nlink !== 1
        || typeof process.getuid === "function" && before.uid !== process.getuid()) failure("readback_file_changed");
      // Digested through this open descriptor, off the server's thread.
      const kept = await digestFileOffThread({ fd: handle.fd, algorithm: "sha256" }, input.signal);
      const after = await handle.stat(), named = await lstat(file);
      if (!named.isFile() || named.isSymbolicLink() || named.dev !== before.dev || named.ino !== before.ino
        || named.nlink !== 1 || named.mode !== before.mode || after.size !== before.size
        || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
        || kept.bytes !== wrapped.plaintextBytes || kept.hex !== wrapped.plaintextSha256) failure("readback_file_changed");
      await assertParent(); input.signal?.throwIfAborted();
      await link(file, target);
    } finally { await handle.close(); }
    return ref;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

async function uploadVerifiedWorkspaceSnapshot(input: WorkspaceSnapshotUpload, verify: (ref: WorkspaceSnapshotRef) => Promise<void>,
  options: { acceptServerVerifiedUpload: boolean }): Promise<WorkspaceSnapshotRef> {
  // Reusing an earlier upload still reads it back: time that too.
  const verifyTimed = async (ref: WorkspaceSnapshotRef) => {
    if (input.timing) input.timing.bytes = ref.byteSize;
    await timedStep(input.timing, "verifyMs", "storage.snapshot.verify", () => verify(ref));
  };
  const [row] = await input.db.select().from(executionWorkspaceSnapshots).where(scope(input));
  if (!row) failure("missing");
  if (input.unpublishedRecapture && row!.sourceOperationId !== input.unpublishedRecapture.sourceOperationId) failure("operation_binding_changed");
  if (["uploaded", "committed", "superseded"].includes(row!.status)) {
    const saved = reference(row!);
    if (saved.manifestDigest !== input.manifestDigest) failure("operation_content_changed");
    await verifyTimed(saved); return saved;
  }
  if (row!.status !== "pending" || !/^[a-f0-9]{64}$/.test(input.manifestDigest)) failure("not_writable");
  const recapture = Boolean(input.unpublishedRecapture);
  const requireUnpublished = (current: SnapshotRow) => {
    if (current.sourceOperationId !== input.unpublishedRecapture!.sourceOperationId
      || current.objectKey !== null || current.sha256 !== null || current.byteSize !== null
      || current.key !== null || current.manifestDigest !== null) failure("not_unpublished");
  };
  if (recapture) requireUnpublished(row!);
  const identity = { id: row!.id, companyId: row!.companyId, workspaceId: row!.executionWorkspaceId, generation: row!.generation };
  const publish = async (attempt: UploadAttempt) => {
    const updated = await input.db.transaction(async tx => {
      await notifyRemoteWorkspaceSnapshots(tx, `workspace:${input.workspaceId}`);
      return (await tx.update(executionWorkspaceSnapshots).set({ ...attempt, status: "uploaded", updatedAt: new Date() })
        .where(and(scope(input), eq(executionWorkspaceSnapshots.status, "pending"))).returning())[0];
    });
    const winning = updated ?? (await input.db.select().from(executionWorkspaceSnapshots).where(scope(input)))[0];
    if (!winning || !["uploaded", "committed", "superseded"].includes(winning.status)) failure("publication_changed");
    const saved = reference(winning!);
    if (updated) await abortSnapshotAttemptUploads(input.storage, saved.companyId, snapshotAttemptKeys(updated));
    if (!recapture && saved.manifestDigest !== input.manifestDigest) failure("operation_content_changed");
    if (saved.objectKey !== attempt.objectKey) await verifyTimed(saved);
    return saved;
  };
  // Recover a completed upload even when the previous process lost its reply
  // and its scratch directory. Failed attempts remain referenced for cleanup.
  const availableAttempt = async (attempts: UploadAttempt[]) => {
    for (const attempt of attempts) {
      input.signal?.throwIfAborted();
      if (!recapture && attempt.manifestDigest !== input.manifestDigest) failure("operation_content_changed");
      const ref = { schema: SCHEMA, ...identity, ...attempt } as WorkspaceSnapshotRef;
      validateReference(ref);
      if ((await input.storage.headObject(ref.companyId, ref.objectKey, { signal: input.signal })).exists) {
        await verifyTimed(ref); return attempt;
      }
    }
    return null;
  };
  const attempts = Array.isArray(row!.metadata?.uploads) ? row!.metadata!.uploads as UploadAttempt[] : [];
  const available = await timedStep(input.timing, "priorAttemptCheckMs", "storage.snapshot.prior_attempts", () => availableAttempt(attempts));
  if (available) return publish(available);
  const scratch = await mkdtemp(path.join(os.tmpdir(), "pc-workspace-encrypt-"));
  try {
    const encrypted = path.join(scratch, "archive.encrypted"), dataKey = randomBytes(32), iv = randomBytes(12);
    // One read of the archive digests it, encrypts it and digests the stored
    // bytes, on a worker thread so the server's thread stays free. An unchanged
    // file identity across that read replaces the separate digest pass.
    const before = await lstat(input.archivePath);
    const sealed = await timedStep(input.timing, "encryptMs", "storage.snapshot.encrypt", () => encryptFileOffThread({
      source: input.archivePath, target: encrypted, prefix: Buffer.concat([MAGIC, iv]), key: dataKey, iv, aad: aad(identity),
    }, input.signal));
    const after = await lstat(input.archivePath);
    if (!before.isFile() || before.isSymbolicLink() || sealed.plaintextBytes !== before.size || after.dev !== before.dev || after.ino !== before.ino
      || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) failure("archive_changed");
    if (input.expectedArchive && (sealed.plaintextSha256 !== input.expectedArchive.sha256
      || sealed.plaintextBytes !== input.expectedArchive.byteSize)) throw new Error(REMOTE_WORKSPACE_CAPTURE_TRANSFER_MISMATCH);
    const plaintext = { sha256: sealed.plaintextSha256, byteSize: sealed.plaintextBytes };
    const { material } = await localEncryptedProvider.createVersion({ value: JSON.stringify({ schema: KEY_SCHEMA,
      ...identity, dataKey: dataKey.toString("base64"), plaintextSha256: plaintext.sha256, plaintextBytes: plaintext.byteSize }) });
    dataKey.fill(0);
    const content = await timedStep(input.timing, "digestMs", "storage.snapshot.digest", async () => ({
      sha256: sealed.sha256, byteSize: sealed.byteSize,
    }));
    if (input.timing) input.timing.bytes = content.byteSize;
    const attempt: UploadAttempt = { objectKey: `${identity.companyId}/workspace-snapshots/${identity.workspaceId}/${identity.id}/${randomUUID()}.pcws`,
      ...content, key: material, manifestDigest: input.manifestDigest };
    // Recheck after encryption, then bind admission to the unchanged ledger.
    // Remote I/O stays outside the row lock. An older upload completing after
    // this check can still win the pending-to-uploaded publication below.
    if (recapture) {
      const recovered = await availableAttempt(attempts);
      if (recovered) return publish(recovered);
    }
    const recorded = await input.db.transaction(async tx => {
      const [current] = await tx.select().from(executionWorkspaceSnapshots).where(scope(input)).for("update");
      if (!current || current.status !== "pending") return null;
      const previous = Array.isArray(current.metadata?.uploads) ? current.metadata.uploads as UploadAttempt[] : [];
      if (recapture) {
        requireUnpublished(current);
        if (!isDeepStrictEqual(previous, attempts)) failure("upload_attempts_changed");
      } else if (previous.some(saved => saved.manifestDigest !== input.manifestDigest)) failure("operation_content_changed");
      await notifyRemoteWorkspaceSnapshots(tx, `workspace:${input.workspaceId}`);
      await tx.update(executionWorkspaceSnapshots).set({ metadata: { ...current.metadata, uploads: [...previous, attempt] }, updatedAt: new Date() }).where(scope(input));
      return true;
    });
    if (!recorded) {
      const saved = await getWorkspaceSnapshot(input.db, input);
      if (!saved || (!recapture && saved.manifestDigest !== input.manifestDigest)) failure("publication_changed");
      await verifyTimed(saved); return saved;
    }
    // The object key is unique per attempt, so a late losing uploader cannot
    // overwrite an object already used by a committed generation.
    let stored: Awaited<ReturnType<StorageService["putFile"]>>;
    try {
      stored = await timedStep(input.timing, "putMs", "storage.snapshot.put", () => input.storage.putFile({ companyId: identity.companyId, namespace: "workspace-snapshots", objectKey: attempt.objectKey,
        originalFilename: null, contentType: "application/octet-stream", body: createReadStream(encrypted, { highWaterMark: WORKSPACE_ARCHIVE_IO_BUFFER_BYTES }),
        byteSize: attempt.byteSize, sha256: attempt.sha256, sourceFile: encrypted, signal: input.signal }));
    } catch (error) {
      if (input.signal?.aborted) throw error;
      const saved = await getWorkspaceSnapshot(input.db, input);
      if (!saved || (!recapture && saved.manifestDigest !== input.manifestDigest)) throw error;
      await verifyTimed(saved); return saved;
    }
    const uploaded = { schema: SCHEMA, ...identity, ...attempt } as WorkspaceSnapshotRef;
    // The backend checked every part of this upload against digests of these
    // exact bytes, so only its size needs confirming. Any other provider, and
    // a caller that needs the bytes back, still reads the object back.
    await timedStep(input.timing, "verifyMs", "storage.snapshot.verify", () =>
      options.acceptServerVerifiedUpload && stored.integrity === "server_verified_md5"
        ? verifyStoredSize(input.storage, uploaded, input.signal) : verify(uploaded));
    if (recapture) {
      const recovered = await availableAttempt(attempts);
      if (recovered) return publish(recovered);
    }
    return await publish(attempt);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

async function snapshotKey(ref: WorkspaceSnapshotRef) {
  validateReference(ref);
  const wrapped = JSON.parse(await localEncryptedProvider.resolveVersion({ material: ref.key, externalRef: null }));
  if (wrapped.schema !== KEY_SCHEMA || wrapped.companyId !== ref.companyId || wrapped.workspaceId !== ref.workspaceId
    || wrapped.id !== ref.id || wrapped.generation !== ref.generation || !/^[a-f0-9]{64}$/.test(wrapped.plaintextSha256 ?? "")
    || !Number.isSafeInteger(wrapped.plaintextBytes) || wrapped.plaintextBytes < 0) failure("key_binding_invalid");
  return wrapped;
}

export async function assertWorkspaceSnapshotKeyReadable(reference: WorkspaceSnapshotRef): Promise<void> {
  await snapshotKey(reference);
}

const SNAPSHOT_ARCHIVE_CACHE_MAX_BYTES = 512 * 1024 * 1024;
const SNAPSHOT_ARCHIVE_CACHE_MAX_ENTRY_BYTES = 256 * 1024 * 1024;

interface CachedSnapshotArchive {
  key: string; filePath: string; dev: number; ino: number; plaintextBytes: number; plaintextSha256: string;
}
interface InFlightSnapshotDownload {
  promise: Promise<void>; waiters: number; controller: AbortController;
}
interface SnapshotArchiveCache {
  dirPromise: Promise<string> | null; dirPath: string | null;
  entries: Map<string, CachedSnapshotArchive>; inFlight: Map<string, InFlightSnapshotDownload>;
  totalBytes: number; maxBytes: number; maxEntryBytes: number;
}

const snapshotArchiveCaches = new WeakMap<StorageService, SnapshotArchiveCache>();
const activeSnapshotCacheDirs = new Set<string>();
let snapshotCacheExitHookRegistered = false;

function registerSnapshotCacheExitCleanup(): void {
  if (snapshotCacheExitHookRegistered) return;
  snapshotCacheExitHookRegistered = true;
  process.once("exit", () => {
    for (const dir of activeSnapshotCacheDirs) { try { rmSync(dir, { recursive: true, force: true }); } catch {} }
    activeSnapshotCacheDirs.clear();
  });
}

function getSnapshotArchiveCache(storage: StorageService): SnapshotArchiveCache {
  let cache = snapshotArchiveCaches.get(storage);
  if (!cache) {
    cache = {
      dirPromise: null, dirPath: null, entries: new Map(), inFlight: new Map(), totalBytes: 0,
      maxBytes: SNAPSHOT_ARCHIVE_CACHE_MAX_BYTES, maxEntryBytes: SNAPSHOT_ARCHIVE_CACHE_MAX_ENTRY_BYTES,
    };
    snapshotArchiveCaches.set(storage, cache);
  }
  return cache;
}

async function ensureSnapshotCacheDir(cache: SnapshotArchiveCache): Promise<string> {
  if (cache.dirPath) return cache.dirPath;
  if (!cache.dirPromise) {
    registerSnapshotCacheExitCleanup();
    cache.dirPromise = mkdtemp(path.join(os.tmpdir(), "pc-workspace-snapshot-cache-")).then((dir) => {
      cache.dirPath = dir; activeSnapshotCacheDirs.add(dir); return dir;
    }).catch((error) => { cache.dirPromise = null; throw error; });
  }
  return cache.dirPromise;
}

function snapshotArchiveCacheKey(ref: WorkspaceSnapshotRef, wrapped: { plaintextSha256: string; plaintextBytes: number }): string {
  return JSON.stringify([
    ref.companyId, ref.workspaceId, ref.id, ref.generation, ref.objectKey,
    ref.sha256, ref.byteSize, wrapped.plaintextSha256, wrapped.plaintextBytes,
  ]);
}

async function evictSnapshotCacheEntry(cache: SnapshotArchiveCache, key: string): Promise<void> {
  const entry = cache.entries.get(key);
  if (!entry) return;
  cache.entries.delete(key);
  cache.totalBytes = Math.max(0, cache.totalBytes - entry.plaintextBytes);
  await rm(entry.filePath, { force: true }).catch(() => undefined);
}

async function storeSnapshotCacheEntry(cache: SnapshotArchiveCache, entry: CachedSnapshotArchive): Promise<void> {
  const existing = cache.entries.get(entry.key);
  if (existing) {
    cache.entries.delete(entry.key);
    cache.totalBytes = Math.max(0, cache.totalBytes - existing.plaintextBytes);
    if (existing.filePath !== entry.filePath) await rm(existing.filePath, { force: true }).catch(() => undefined);
  }
  while (cache.entries.size > 0 && cache.totalBytes + entry.plaintextBytes > cache.maxBytes) {
    const oldestKey = cache.entries.keys().next().value;
    if (!oldestKey) break;
    await evictSnapshotCacheEntry(cache, oldestKey);
  }
  cache.entries.set(entry.key, entry);
  cache.totalBytes += entry.plaintextBytes;
}

export async function configureWorkspaceSnapshotArchiveCacheForTests(
  storage: StorageService,
  options: { maxBytes?: number; maxEntryBytes?: number; clear?: boolean },
): Promise<{ cacheDir: string | null; entries: number; totalBytes: number; inFlightWaiters: number }> {
  const cache = getSnapshotArchiveCache(storage);
  if (options.clear) {
    for (const key of [...cache.entries.keys()]) await evictSnapshotCacheEntry(cache, key);
    if (cache.dirPath) {
      const dir = cache.dirPath; cache.dirPath = null; cache.dirPromise = null;
      activeSnapshotCacheDirs.delete(dir);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  if (options.maxBytes !== undefined) cache.maxBytes = options.maxBytes;
  if (options.maxEntryBytes !== undefined) cache.maxEntryBytes = options.maxEntryBytes;
  let inFlightWaiters = 0;
  for (const flight of cache.inFlight.values()) inFlightWaiters += flight.waiters;
  return { cacheDir: cache.dirPath, entries: cache.entries.size, totalBytes: cache.totalBytes, inFlightWaiters };
}

function createAbortError(signal: AbortSignal): Error {
  return Object.assign(new Error("The operation was aborted", { cause: signal.reason }), { name: "AbortError", code: "ABORT_ERR" });
}

async function awaitInFlightSnapshotDownload(
  cache: SnapshotArchiveCache, cacheKey: string, flight: InFlightSnapshotDownload, signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted) throw createAbortError(signal);
  flight.waiters += 1;
  let decremented = false;
  const releaseWaiter = (aborted: boolean): boolean => {
    if (decremented) return false;
    decremented = true;
    flight.waiters = Math.max(0, flight.waiters - 1);
    if (aborted && flight.waiters === 0) {
      if (cache.inFlight.get(cacheKey) === flight) cache.inFlight.delete(cacheKey);
      flight.controller.abort(signal?.reason);
      return true;
    }
    return false;
  };
  if (!signal) {
    try { await flight.promise; } finally { releaseWaiter(false); }
    return;
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let pendingAbortError: Error | null = null;
    const settleResolve = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const settleReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const onAbort = () => {
      const abortedFlight = releaseWaiter(true);
      pendingAbortError = createAbortError(signal);
      if (!abortedFlight) {
        settleReject(pendingAbortError);
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    flight.promise.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        releaseWaiter(false);
        if (pendingAbortError) settleReject(pendingAbortError);
        else settleResolve();
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        releaseWaiter(false);
        settleReject(pendingAbortError ?? error);
      },
    );
  });
}

async function tryMaterializeFromSnapshotCache(input: {
  cache: SnapshotArchiveCache;
  cacheKey: string;
  ref: WorkspaceSnapshotRef;
  wrapped: { plaintextSha256: string; plaintextBytes: number };
  targetPath: string;
  signal?: AbortSignal;
  timing?: WorkspaceSnapshotStorageTiming;
}): Promise<boolean> {
  const entry = input.cache.entries.get(input.cacheKey);
  if (!entry) return false;
  input.cache.entries.delete(input.cacheKey);
  input.cache.entries.set(input.cacheKey, entry);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(entry.filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    await evictSnapshotCacheEntry(input.cache, input.cacheKey);
    return false;
  }
  const staged = path.join(path.dirname(input.targetPath), `.workspace-snapshot-${randomUUID()}.tmp`);
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile()
      || (stat.mode & 0o777) !== 0o600
      || stat.nlink !== 1
      || stat.dev !== entry.dev
      || stat.ino !== entry.ino
      || stat.size !== entry.plaintextBytes
      || (typeof process.getuid === "function" && stat.uid !== process.getuid())
    ) {
      await evictSnapshotCacheEntry(input.cache, input.cacheKey);
      return false;
    }
    const actual = await timedStep(input.timing, "plaintextVerifyMs", "storage.snapshot.verify_plaintext", () =>
      digestFileOffThread({ fd: handle.fd, algorithm: "sha256", copyTo: staged }, input.signal));
    if (actual.hex !== input.wrapped.plaintextSha256 || actual.bytes !== input.wrapped.plaintextBytes) {
      await evictSnapshotCacheEntry(input.cache, input.cacheKey);
      return false;
    }
    if (input.timing) {
      input.timing.downloadMs ??= 0;
      input.timing.decryptMs ??= 0;
      input.timing.plaintextVerifyMs ??= 0;
      input.timing.bytes = input.ref.byteSize;
    }
    await timedStep(input.timing, "publishMs", "storage.snapshot.publish", async () => {
      input.signal?.throwIfAborted();
      await link(staged, input.targetPath);
    });
    return true;
  } finally {
    await handle.close();
    await rm(staged, { force: true });
  }
}

async function readExactFromHandle(
  handle: Awaited<ReturnType<typeof open>>,
  target: Buffer,
  position: number,
): Promise<boolean> {
  let offset = 0;
  while (offset < target.length) {
    const { bytesRead } = await handle.read(target, offset, target.length - offset, position + offset);
    if (bytesRead === 0) return false;
    offset += bytesRead;
  }
  return true;
}

async function downloadDecryptAndVerifyToFile(input: {
  storage: StorageService;
  ref: WorkspaceSnapshotRef;
  wrapped: { dataKey: string; plaintextSha256: string; plaintextBytes: number };
  outputPath: string;
  signal?: AbortSignal;
  temporaryParent?: string;
  timing?: WorkspaceSnapshotStorageTiming;
}): Promise<void> {
  const { ref, wrapped } = input;
  const scratch = await mkdtemp(path.join(input.temporaryParent ?? os.tmpdir(), "pc-workspace-decrypt-"));
  try {
    input.signal?.throwIfAborted();
    const ciphertext = path.join(scratch, "ciphertext");
    let received = 0;
    let lastActivityAt = Date.now();
    const stalled = new DOMException("remote_workspace_snapshot_download_stalled", "TimeoutError");
    const idle = new AbortController();
    const signal = input.signal ? AbortSignal.any([input.signal, idle.signal]) : idle.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleIdleTimeout = () => {
      const remaining = DOWNLOAD_IDLE_TIMEOUT_MS - (Date.now() - lastActivityAt);
      if (remaining <= 0) {
        idle.abort(stalled);
        return;
      }
      timer = setTimeout(scheduleIdleTimeout, remaining);
      timer.unref();
    };
    scheduleIdleTimeout();
    try {
      let attempts = 0;
      await timedStep(input.timing, "downloadMs", "storage.snapshot.download", () => sendThroughStorageOutage(async () => {
        if (attempts++ > 0) {
          lastActivityAt = Date.now();
          received = 0;
          await rm(ciphertext, { force: true });
        }
        const object = await input.storage.getObject(ref.companyId, ref.objectKey, { signal });
        const bounded = new Transform({
          highWaterMark: WORKSPACE_ARCHIVE_IO_BUFFER_BYTES,
          transform(bytes, _encoding, callback) {
            const chunk = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
            if (chunk.length > 0) lastActivityAt = Date.now();
            received += chunk.length;
            if (received > ref.byteSize) {
              callback(new Error("remote_workspace_snapshot_object_size_mismatch"));
              return;
            }
            callback(null, chunk);
          },
        });
        try {
          await pipeline(
            object.stream,
            bounded,
            createWriteStream(ciphertext, { flags: "wx", mode: 0o600, highWaterMark: WORKSPACE_ARCHIVE_IO_BUFFER_BYTES }),
            { signal },
          );
        } finally {
          object.stream.destroy();
        }
      }, signal));
      if (input.timing) input.timing.bytes = received;
    } catch (error) {
      if (signal.aborted && signal.reason === stalled) {
        throw isStorageUnavailableError(error)
          ? Object.assign(new DOMException(stalled.message, stalled.name), { cause: error })
          : stalled;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (received !== ref.byteSize) failure("object_hash_mismatch");
    const header = Buffer.alloc(GCM_HEADER_BYTES);
    const tail = Buffer.alloc(GCM_TAG_BYTES);
    const ciphertextHandle = await open(ciphertext, "r");
    try {
      if (
        !(await readExactFromHandle(ciphertextHandle, header, 0))
        || !(await readExactFromHandle(ciphertextHandle, tail, ref.byteSize - GCM_TAG_BYTES))
      ) {
        failure("object_hash_mismatch");
      }
    } finally {
      await ciphertextHandle.close();
    }
    const key = Buffer.from(wrapped.dataKey, "base64");
    let opened: FileDecryption;
    try {
      if (key.length !== 32) failure("key_invalid");
      opened = await timedStep(input.timing, "decryptMs", "storage.snapshot.decrypt", () =>
        decryptFileOffThread({
          source: ciphertext,
          target: input.outputPath,
          start: GCM_HEADER_BYTES,
          end: ref.byteSize - GCM_TAG_BYTES,
          key,
          iv: header.subarray(MAGIC.length),
          aad: aad(ref),
          authTag: tail,
          digestCiphertext: true,
          digestPlaintext: true,
        }, input.signal));
    } finally {
      key.fill(0);
    }
    if (opened.ciphertextSha256 !== ref.sha256) failure("object_hash_mismatch");
    if (!header.subarray(0, MAGIC.length).equals(MAGIC)) failure("ciphertext_header_invalid");
    if (opened.authenticationFailure) {
      throw Object.assign(
        new Error(opened.authenticationFailure.message),
        opened.authenticationFailure.code ? { code: opened.authenticationFailure.code } : {},
      );
    }
    if (input.timing) input.timing.plaintextVerifyMs ??= 0;
    if (opened.plaintextSha256 !== wrapped.plaintextSha256 || opened.plaintextBytes !== wrapped.plaintextBytes) {
      failure("plaintext_hash_mismatch");
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Authentication finishes in private scratch before any plaintext is published. */
export async function loadWorkspaceSnapshotArchive(input: {
  storage: StorageService; reference: WorkspaceSnapshotRef; targetPath: string; signal?: AbortSignal; temporaryParent?: string;
  /** Receives per-step durations and storage request counts. */
  timing?: WorkspaceSnapshotStorageTiming;
  bypassCache?: boolean;
}): Promise<void> {
  return withRequestStats(input.timing, () => waitOutStorageOutages(() => storageOutageWaitFor("restoring the workspace", () => loadWorkspaceSnapshotArchiveTimed(input))));
}

async function loadWorkspaceSnapshotArchiveTimed(input: Parameters<typeof loadWorkspaceSnapshotArchive>[0]): Promise<void> {
  input.signal?.throwIfAborted();
  const ref = input.reference, wrapped = await snapshotKey(ref);
  const cache = getSnapshotArchiveCache(input.storage);
  const cacheable = !input.bypassCache && wrapped.plaintextBytes <= cache.maxEntryBytes && cache.maxBytes >= wrapped.plaintextBytes;
  if (cacheable) {
    const cacheKey = snapshotArchiveCacheKey(ref, wrapped);
    if (await tryMaterializeFromSnapshotCache({
      cache,
      cacheKey,
      ref,
      wrapped,
      targetPath: input.targetPath,
      signal: input.signal,
      timing: input.timing,
    })) {
      return;
    }
    input.signal?.throwIfAborted();
    const existingFlight = cache.inFlight.get(cacheKey);
    if (existingFlight && !existingFlight.controller.signal.aborted) {
      await awaitInFlightSnapshotDownload(cache, cacheKey, existingFlight, input.signal);
      if (await tryMaterializeFromSnapshotCache({
        cache,
        cacheKey,
        ref,
        wrapped,
        targetPath: input.targetPath,
        signal: input.signal,
        timing: input.timing,
      })) {
        return;
      }
    } else {
      const controller = new AbortController();
      const flight: InFlightSnapshotDownload = {
        controller,
        waiters: 0,
        promise: Promise.resolve(),
      };
      flight.promise = (async () => {
        let cacheTemp: string | null = null;
        let cacheFinal: string | null = null;
        try {
          const cacheDir = await ensureSnapshotCacheDir(cache);
          cacheTemp = path.join(cacheDir, `.incoming-${randomUUID()}.pcws`);
          cacheFinal = path.join(cacheDir, `${randomUUID()}.pcws`);
          await downloadDecryptAndVerifyToFile({
            storage: input.storage,
            ref,
            wrapped,
            outputPath: cacheTemp,
            signal: controller.signal,
            temporaryParent: cacheDir,
            timing: input.timing,
          });
          await rename(cacheTemp, cacheFinal);
          const stat = await lstat(cacheFinal);
          await storeSnapshotCacheEntry(cache, {
            key: cacheKey,
            filePath: cacheFinal,
            dev: stat.dev,
            ino: stat.ino,
            plaintextBytes: wrapped.plaintextBytes,
            plaintextSha256: wrapped.plaintextSha256,
          });
        } catch (error) {
          if (cacheTemp) await rm(cacheTemp, { force: true }).catch(() => undefined);
          if (cacheFinal) await rm(cacheFinal, { force: true }).catch(() => undefined);
          throw error;
        } finally {
          if (cache.inFlight.get(cacheKey) === flight) cache.inFlight.delete(cacheKey);
          if (cache.entries.size === 0 && cache.inFlight.size === 0 && cache.dirPath) {
            const dir = cache.dirPath;
            cache.dirPath = null;
            cache.dirPromise = null;
            activeSnapshotCacheDirs.delete(dir);
            await rm(dir, { recursive: true, force: true }).catch(() => undefined);
          }
        }
      })();
      flight.promise.catch(() => undefined);
      cache.inFlight.set(cacheKey, flight);
      await awaitInFlightSnapshotDownload(cache, cacheKey, flight, input.signal);
      if (await tryMaterializeFromSnapshotCache({
        cache,
        cacheKey,
        ref,
        wrapped,
        targetPath: input.targetPath,
        signal: input.signal,
        timing: input.timing,
      })) {
        return;
      }
    }
  }
  const staged = path.join(path.dirname(input.targetPath), `.workspace-snapshot-${randomUUID()}.tmp`);
  try {
    await downloadDecryptAndVerifyToFile({
      storage: input.storage,
      ref,
      wrapped,
      outputPath: staged,
      signal: input.signal,
      temporaryParent: input.temporaryParent,
      timing: input.timing,
    });
    await timedStep(input.timing, "publishMs", "storage.snapshot.publish", async () => {
      input.signal?.throwIfAborted();
      await link(staged, input.targetPath);
    });
  } finally {
    await rm(staged, { force: true });
  }
}

const GCM_HEADER_BYTES = MAGIC.length + 12;
const GCM_TAG_BYTES = 16;
const CTR_BLOCK_BYTES = 16;
const GCM_MAX_PLAINTEXT_BYTES = (2 ** 32 - 2) * CTR_BLOCK_BYTES;

export interface WorkspaceSnapshotRanges {
  plaintextBytes: number;
  plaintextSha256: string;
  read(start: number, length: number, signal?: AbortSignal): Promise<Readable>;
  close(): void;
}

export async function openWorkspaceSnapshotRanges(input: {
  storage: StorageService; reference: WorkspaceSnapshotRef; signal?: AbortSignal; idleTimeoutMs?: number;
}): Promise<WorkspaceSnapshotRanges> {
  input.signal?.throwIfAborted();
  const idleTimeoutMs = input.idleTimeoutMs ?? DOWNLOAD_IDLE_TIMEOUT_MS;
  const ref = input.reference, wrapped = await snapshotKey(ref);
  if (ref.byteSize !== GCM_HEADER_BYTES + wrapped.plaintextBytes + GCM_TAG_BYTES
    || wrapped.plaintextBytes > GCM_MAX_PLAINTEXT_BYTES) failure("object_size_mismatch");
  const header = Buffer.concat(await collect(await openObjectRange(input.storage, ref, 0, GCM_HEADER_BYTES, idleTimeoutMs, input.signal),
    GCM_HEADER_BYTES));
  if (header.length !== GCM_HEADER_BYTES) failure("range_truncated");
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) failure("ciphertext_header_invalid");
  const iv = header.subarray(MAGIC.length);
  const key = Buffer.from(wrapped.dataKey, "base64");
  if (key.length !== 32) { key.fill(0); failure("key_invalid"); }
  let closed = false;
  return {
    plaintextBytes: wrapped.plaintextBytes,
    plaintextSha256: wrapped.plaintextSha256,
    async read(start, length, signal) {
      if (closed) failure("ranges_closed");
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length < 0
        || start + length > wrapped.plaintextBytes) failure("range_invalid");
      if (length === 0) return Readable.from([]);
      const block = Math.floor(start / CTR_BLOCK_BYTES), skip = start - block * CTR_BLOCK_BYTES;
      const counter = Buffer.alloc(16); iv.copy(counter, 0); counter.writeUInt32BE(2 + block, 12);
      const ciphertext = await openObjectRange(input.storage, ref, GCM_HEADER_BYTES + block * CTR_BLOCK_BYTES,
        skip + length, idleTimeoutMs, signal);
      let skipped = 0, emitted = 0;
      const bounded = new Transform({ transform(bytes: Buffer, _encoding, callback) {
        let part = bytes;
        if (skipped < skip) { const drop = Math.min(skip - skipped, part.length); skipped += drop; part = part.subarray(drop); }
        const room = length - emitted;
        if (part.length > room) part = part.subarray(0, room);
        emitted += part.length;
        callback(null, part.length ? part : undefined);
      }, flush(callback) { callback(emitted === length ? null : new Error("remote_workspace_snapshot_range_truncated")); } });
      return streamPipeline(ciphertext, createDecipheriv("aes-256-ctr", key, counter), bounded, () => undefined);
    },
    close() { closed = true; key.fill(0); },
  };
}

async function openObjectRange(storage: StorageService, ref: WorkspaceSnapshotRef, start: number, length: number,
  idleTimeoutMs: number, signal?: AbortSignal): Promise<Readable> {
  const stalled = new Error("remote_workspace_snapshot_download_stalled");
  const idle = new AbortController();
  let timer = setTimeout(() => idle.abort(stalled), idleTimeoutMs);
  timer.unref();
  const combined = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
  let object: Awaited<ReturnType<StorageService["getObject"]>>;
  try {
    object = await sendThroughStorageOutage(() => storage.getObject(ref.companyId, ref.objectKey, {
      range: { start, end: start + length - 1 }, signal: combined }), combined);
  } catch (error) { clearTimeout(timer); throw idle.signal.aborted ? stalled : error; }
  let received = 0;
  const guard = new Transform({ transform(bytes: Buffer, _encoding, callback) {
    timer.refresh();
    received += bytes.length;
    callback(received > length ? new Error("remote_workspace_snapshot_object_size_mismatch") : null, bytes);
  } });
  const output = streamPipeline(object.stream, guard, () => clearTimeout(timer));
  clearTimeout(timer);
  timer = setTimeout(() => output.destroy(stalled), idleTimeoutMs);
  timer.unref();
  output.once("close", () => clearTimeout(timer));
  return output;
}

async function collect(stream: Readable, limit: number): Promise<Buffer[]> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > limit) failure("object_size_mismatch");
      chunks.push(bytes);
    }
  } finally { stream.destroy(); }
  return chunks;
}
