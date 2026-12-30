import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { assets, type Db } from "@paperclipai/db";
import type { NativeRuntimeAssetReference } from "../../vendor/paperclip-runner/index.js";
import {
  isCompanyStorageRouter,
  onCompanyStorageRouterInvalidated,
  resolveEffectiveStorageDestinationNamespace,
  resolveEffectiveStorageProvider,
} from "../../storage/company-storage-router.js";
import { getStorageService } from "../../storage/index.js";
import { isRemoteObjectStorageProvider, type StorageService } from "../../storage/types.js";

export type DurableInstructionAssetFile = {
  path: string;
  content: Buffer;
  mode: number;
};

const DURABLE_INSTRUCTION_BUNDLE_SCHEMA = "paperclip.runtime-instruction-bundle.v1";
export const DURABLE_INSTRUCTION_BUNDLE_IO_TIMEOUT_MS = 10_000;

/**
 * Shared upper bound for the JSON+base64 instruction bundle snapshot on both
 * write and read paths so the reader never rejects a snapshot accepted by the
 * writer: base64 expansion of max asset bytes + worst-case per-file JSON/path
 * overhead + envelope padding.
 */
export function maxDurableInstructionBundleEncodedBytes(
  maxAssetFiles: number,
  maxAssetBytes: number,
): number {
  return Math.ceil((maxAssetBytes * 4) / 3) + maxAssetFiles * 2048 + 64 * 1024;
}

const persistedInstructionBundles = new Set<string>();

onCompanyStorageRouterInvalidated((companyId) => {
  if (!companyId) {
    persistedInstructionBundles.clear();
    return;
  }
  const prefix = `${companyId}:`;
  for (const key of persistedInstructionBundles) {
    if (key.startsWith(prefix)) persistedInstructionBundles.delete(key);
  }
});

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

async function resolveRemoteInstructionBundleStorage(
  companyId: string,
  override?: StorageService | null,
): Promise<{
  storage: StorageService;
  effectiveProvider: "s3" | "azure_blob";
  destinationNamespace: string;
} | null> {
  const candidate =
    override !== undefined
      ? override
      : (() => {
          try {
            return getStorageService();
          } catch {
            return null;
          }
        })();
  if (!candidate) return null;
  if (!isRemoteObjectStorageProvider(candidate.provider) && !isCompanyStorageRouter(candidate)) {
    return null;
  }
  const [effectiveProvider, destinationNamespace] = await Promise.all([
    resolveEffectiveStorageProvider(candidate, companyId),
    resolveEffectiveStorageDestinationNamespace(candidate, companyId),
  ]);
  if (!isRemoteObjectStorageProvider(effectiveProvider)) {
    return null;
  }
  return { storage: candidate, effectiveProvider, destinationNamespace };
}

export function durableInstructionBundleObjectKey(companyId: string, digest: string): string {
  return `${companyId}/runtime-instruction-bundles/${digest}.json`;
}

function readStreamWithLimitAndSignal(
  stream: NodeJS.ReadableStream,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer | null> {
  return new Promise<Buffer | null>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let readBytes = 0;
    let settled = false;
    const destroyStream = (err?: Error) => {
      if (stream instanceof Readable && !stream.destroyed) {
        stream.destroy(err);
      }
    };
    const finish = (value: Buffer | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(err);
    };
    const onAbort = () => {
      const reason = signal.reason instanceof Error ? signal.reason : new Error("Durable instruction bundle read aborted");
      destroyStream(reason);
      fail(reason);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    stream.on("data", (chunk: unknown) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      readBytes += buffer.byteLength;
      if (readBytes > maxBytes) {
        destroyStream();
        finish(null);
        return;
      }
      chunks.push(buffer);
    });
    stream.on("end", () => finish(Buffer.concat(chunks)));
    stream.on("close", () => {
      if (!settled) fail(new Error("Durable instruction bundle stream closed before completion"));
    });
    stream.on("error", fail);
  });
}

export async function persistDurableInstructionBundle(
  db: Db,
  owner: { companyId: string; agentId: string },
  bundle: NativeRuntimeAssetReference,
  files: readonly DurableInstructionAssetFile[],
  options: {
    maxEncodedBytes: number;
    timeoutMs?: number;
    storage?: StorageService | null;
  },
): Promise<boolean> {
  const resolvedStorage = await resolveRemoteInstructionBundleStorage(
    owner.companyId,
    options.storage,
  );
  if (!resolvedStorage) return false;
  const { storage, effectiveProvider, destinationNamespace } = resolvedStorage;
  const cacheKey = `${owner.companyId}:${destinationNamespace}:${bundle.digest}`;
  if (persistedInstructionBundles.has(cacheKey)) return true;

  const payload = Buffer.from(
    JSON.stringify({
      schema: DURABLE_INSTRUCTION_BUNDLE_SCHEMA,
      digest: bundle.digest,
      manifestDigest: bundle.manifestDigest,
      fileCount: bundle.fileCount,
      totalBytes: bundle.totalBytes,
      files: files.map((file) => ({
        path: file.path,
        mode: file.mode & 0o555,
        contentBase64: file.content.toString("base64"),
      })),
    }),
    "utf8",
  );
  if (payload.byteLength > options.maxEncodedBytes) {
    return false;
  }

  const objectKey = durableInstructionBundleObjectKey(owner.companyId, bundle.digest);
  const signal = AbortSignal.timeout(options.timeoutMs ?? DURABLE_INSTRUCTION_BUNDLE_IO_TIMEOUT_MS);

  // Register the shared content-addressed key in `assets` BEFORE uploading so
  // company deletion always tracks it and a DB failure never touches or deletes
  // an existing S3 snapshot needed by earlier retained runs.
  await db
    .insert(assets)
    .values({
      companyId: owner.companyId,
      provider: effectiveProvider,
      objectKey,
      contentType: "application/json",
      byteSize: payload.byteLength,
      sha256: sha256(payload),
      originalFilename: `${bundle.digest}.json`,
      createdByAgentId: owner.agentId,
    })
    .onConflictDoNothing({ target: [assets.companyId, assets.objectKey] });

  const existing = await storage.headObject(owner.companyId, objectKey, { signal }).catch(() => null);
  if (!existing?.exists) {
    await storage.putFile({
      companyId: owner.companyId,
      namespace: "runtime-instruction-bundles",
      objectKey,
      originalFilename: `${bundle.digest}.json`,
      contentType: "application/json",
      body: payload,
      signal,
    });
  }

  if (persistedInstructionBundles.size >= 1024) {
    persistedInstructionBundles.delete(persistedInstructionBundles.keys().next().value!);
  }
  persistedInstructionBundles.add(cacheKey);
  return true;
}

export async function readDurableInstructionBundleFiles(
  companyId: string,
  pinned: NativeRuntimeAssetReference,
  normalizePath: (relativePath: string, label: string) => string,
  options: {
    maxEncodedBytes: number;
    timeoutMs?: number;
    storage?: StorageService | null;
  },
): Promise<DurableInstructionAssetFile[] | null> {
  const resolvedStorage = await resolveRemoteInstructionBundleStorage(
    companyId,
    options.storage,
  );
  if (!resolvedStorage) return null;
  const { storage } = resolvedStorage;
  const signal = AbortSignal.timeout(options.timeoutMs ?? DURABLE_INSTRUCTION_BUNDLE_IO_TIMEOUT_MS);
  try {
    const objectKey = durableInstructionBundleObjectKey(companyId, pinned.digest);
    const object = await storage.getObject(companyId, objectKey, { signal });
    const raw = await readStreamWithLimitAndSignal(object.stream, options.maxEncodedBytes, signal);
    if (!raw) return null;
    const parsed = JSON.parse(raw.toString("utf8")) as {
      schema?: unknown;
      digest?: unknown;
      manifestDigest?: unknown;
      files?: unknown;
    };
    if (
      parsed.schema !== DURABLE_INSTRUCTION_BUNDLE_SCHEMA
      || parsed.digest !== pinned.digest
      || parsed.manifestDigest !== pinned.manifestDigest
      || !Array.isArray(parsed.files)
    ) {
      return null;
    }
    const files: DurableInstructionAssetFile[] = [];
    for (const entry of parsed.files) {
      if (
        !entry
        || typeof entry !== "object"
        || typeof (entry as { path?: unknown }).path !== "string"
        || typeof (entry as { contentBase64?: unknown }).contentBase64 !== "string"
      ) {
        return null;
      }
      const mode = typeof (entry as { mode?: unknown }).mode === "number"
        ? ((entry as { mode: number }).mode & 0o555)
        : 0o444;
      files.push({
        path: normalizePath((entry as { path: string }).path, "instruction path"),
        content: Buffer.from((entry as { contentBase64: string }).contentBase64, "base64"),
        mode,
      });
    }
    return files;
  } catch {
    return null;
  }
}

export function clearPersistedInstructionBundleCacheForTests(): void {
  persistedInstructionBundles.clear();
}
