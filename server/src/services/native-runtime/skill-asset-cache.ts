import { withRuntimeAssetUse } from "./runtime-asset-retention.js";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { NativeRuntimeAssetReference } from "../../vendor/paperclip-runner/index.js";
import type { FileManifestEntry } from "../file-manifest-cache.js";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";

export type TreeSnapshotEntry = { path: string; signature: string };
export type TreeSnapshot = {
  directories: TreeSnapshotEntry[];
  files: TreeSnapshotEntry[];
};
export type SkillAssetSnapshots = {
  source: TreeSnapshot;
  bundle: TreeSnapshot;
  manifestSignature: string;
};

type CachedSkill = {
  manifest: FileManifestEntry[];
  bundle: NativeRuntimeAssetReference;
  snapshots?: SkillAssetSnapshots;
};

type CachedPublishedBundle = {
  bundle: NativeRuntimeAssetReference;
  bundleSnapshot: TreeSnapshot;
  manifestSignature: string;
  fileCount: number;
};

const entries = new Map<string, CachedSkill>();
let fileCount = 0;
const MAX_FILES = 64_000;
const MAX_ENTRIES = 512;

const publishedBundles = new Map<string, CachedPublishedBundle>();
let publishedFileCount = 0;
const MAX_PUBLISHED_FILES = 64_000;
const MAX_PUBLISHED_ENTRIES = 512;

const MAX_CONCURRENT_STATS = 64;
let activeStats = 0;
const waitingStats: Array<() => void> = [];

const MAX_CONCURRENT_READS = 16;
let activeReads = 0;
const waitingReads: Array<() => void> = [];

async function withStatSlot<T>(action: () => Promise<T>): Promise<T> {
  if (activeStats >= MAX_CONCURRENT_STATS) {
    await new Promise<void>((resolve) => waitingStats.push(resolve));
  } else {
    activeStats++;
  }
  try {
    return await action();
  } finally {
    const next = waitingStats.shift();
    if (next) next();
    else activeStats--;
  }
}

async function withReadSlot<T>(action: () => Promise<T>): Promise<T> {
  if (activeReads >= MAX_CONCURRENT_READS) {
    await new Promise<void>((resolve) => waitingReads.push(resolve));
  } else {
    activeReads++;
  }
  try {
    return await action();
  } finally {
    const next = waitingReads.shift();
    if (next) next();
    else activeReads--;
  }
}

const cacheKey = (source: string) => `${resolvePaperclipInstanceRoot()}:${source}`;
const publishedKey = (digest: string, manifestDigest: string) =>
  `${resolvePaperclipInstanceRoot()}:${digest}:${manifestDigest}`;

export function fileStatSignature(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`;
}

export function dirStatSignature(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`;
}

export async function verifyFileSignature(filePath: string, expectedSignature: string): Promise<boolean> {
  const stat = await withStatSlot(() => fs.lstat(filePath, { bigint: true }).catch(() => null));
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) return false;
  return fileStatSignature(stat) === expectedSignature;
}

export async function verifyAndCaptureManifestSignature(
  manifestPath: string,
  expectedDigest: string,
): Promise<string | null> {
  return withReadSlot(async () => {
    const handle = await fs.open(manifestPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW).catch(() => null);
    if (!handle) return null;
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || before.isSymbolicLink()) return null;
      const content = await handle.readFile();
      if (createHash("sha256").update(content).digest("hex") !== expectedDigest) return null;
      const after = await handle.stat({ bigint: true });
      const signature = fileStatSignature(before);
      if (fileStatSignature(after) !== signature) return null;
      return signature;
    } catch {
      return null;
    } finally {
      await handle.close();
    }
  });
}

export async function verifyAndCaptureTreeSnapshot(
  root: string,
  manifest: readonly FileManifestEntry[],
): Promise<TreeSnapshot | null> {
  const expectedFiles = new Map(manifest.map((entry) => [entry.path, entry]));
  const directories: TreeSnapshotEntry[] = [];
  const files: TreeSnapshotEntry[] = [];
  const seenFiles = new Set<string>();

  async function walk(relative: string): Promise<boolean> {
    const currentPath = relative ? path.join(root, relative) : root;
    const beforeStat = await withStatSlot(() => fs.lstat(currentPath, { bigint: true }).catch(() => null));
    if (!beforeStat || !beforeStat.isDirectory() || beforeStat.isSymbolicLink()) return false;
    const dirEntries = await withStatSlot(() => fs.readdir(currentPath, { withFileTypes: true }).catch(() => null));
    if (!dirEntries) return false;
    const afterStat = await withStatSlot(() => fs.lstat(currentPath, { bigint: true }).catch(() => null));
    const directorySignature = dirStatSignature(beforeStat);
    if (!afterStat || dirStatSignature(afterStat) !== directorySignature) return false;
    directories.push({ path: relative, signature: directorySignature });

    const outcomes = await Promise.all(dirEntries.map(async (entry) => {
      const nextRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) return walk(nextRelative);
      if (!entry.isFile()) return false;
      const expected = expectedFiles.get(nextRelative);
      if (!expected) return false;
      seenFiles.add(nextRelative);
      const target = path.join(root, nextRelative);
      return withReadSlot(async () => {
        const handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW).catch(() => null);
        if (!handle) return false;
        try {
          const before = await handle.stat({ bigint: true });
          if (
            !before.isFile()
            || before.isSymbolicLink()
            || before.size !== BigInt(expected.size)
            || Boolean(before.mode & 0o111n) !== expected.executable
            || (expected.mode !== undefined && Number(before.mode & 0o555n) !== expected.mode)
          ) {
            return false;
          }
          const hash = createHash("sha256");
          for await (const chunk of handle.createReadStream({ autoClose: false })) {
            hash.update(chunk);
          }
          if (hash.digest("hex") !== expected.sha256) return false;
          const after = await handle.stat({ bigint: true });
          const signature = fileStatSignature(before);
          if (fileStatSignature(after) !== signature) return false;
          files.push({ path: nextRelative, signature });
          return true;
        } catch {
          return false;
        } finally {
          await handle.close();
        }
      });
    }));
    return outcomes.every(Boolean);
  }

  if (!await walk("") || seenFiles.size !== expectedFiles.size) return null;
  directories.sort((a, b) => a.path.localeCompare(b.path));
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { directories, files };
}

export async function verifyTreeSnapshot(root: string, snapshot: TreeSnapshot): Promise<boolean> {
  const dirChecks = snapshot.directories.map((entry) =>
    withStatSlot(async () => {
      const target = entry.path ? path.join(root, entry.path) : root;
      const stat = await fs.lstat(target, { bigint: true }).catch(() => null);
      return Boolean(stat && stat.isDirectory() && !stat.isSymbolicLink() && dirStatSignature(stat) === entry.signature);
    }),
  );
  const fileChecks = snapshot.files.map((entry) =>
    withStatSlot(async () => {
      const target = path.join(root, entry.path);
      const stat = await fs.lstat(target, { bigint: true }).catch(() => null);
      return Boolean(stat && stat.isFile() && !stat.isSymbolicLink() && fileStatSignature(stat) === entry.signature);
    }),
  );
  const results = await Promise.all([...dirChecks, ...fileChecks]);
  return results.every(Boolean);
}

function touchSkillEntry(key: string, cached: CachedSkill) {
  if (entries.get(key) !== cached) return;
  entries.delete(key);
  entries.set(key, cached);
}

function evictSkillEntry(key: string) {
  const existing = entries.get(key);
  if (!existing) return;
  fileCount -= existing.manifest.length;
  entries.delete(key);
}

export async function verifyCachedPublishedAsset(
  digest: string,
  manifestDigest: string,
): Promise<{
  bundle: NativeRuntimeAssetReference;
  bundleSnapshot: TreeSnapshot;
  manifestSignature: string;
} | null> {
  const key = publishedKey(digest, manifestDigest);
  const cached = publishedBundles.get(key);
  if (!cached) return null;
  const manifestPath = path.join(resolvePaperclipInstanceRoot(), "runtime-context-assets", "manifests", `${digest}.json`);
  const [manifestOk, treeOk] = await Promise.all([
    verifyFileSignature(manifestPath, cached.manifestSignature),
    verifyTreeSnapshot(cached.bundle.rootPath, cached.bundleSnapshot),
  ]);
  if (!manifestOk || !treeOk) return null;
  if (publishedBundles.get(key) === cached) {
    publishedBundles.delete(key);
    publishedBundles.set(key, cached);
  }
  return {
    bundle: cached.bundle,
    bundleSnapshot: cached.bundleSnapshot,
    manifestSignature: cached.manifestSignature,
  };
}

export function rememberPublishedAsset(
  bundle: NativeRuntimeAssetReference,
  bundleSnapshot: TreeSnapshot,
  manifestSignature: string,
) {
  const count = bundleSnapshot.files.length;
  if (count > MAX_PUBLISHED_FILES) return;
  const key = publishedKey(bundle.digest, bundle.manifestDigest);
  const previous = publishedBundles.get(key);
  if (previous) {
    publishedFileCount -= previous.fileCount;
    publishedBundles.delete(key);
  }
  while (
    publishedBundles.size
    && (publishedFileCount + count > MAX_PUBLISHED_FILES || publishedBundles.size >= MAX_PUBLISHED_ENTRIES)
  ) {
    const first = publishedBundles.keys().next().value!;
    publishedFileCount -= publishedBundles.get(first)!.fileCount;
    publishedBundles.delete(first);
  }
  publishedBundles.set(key, { bundle, bundleSnapshot, manifestSignature, fileCount: count });
  publishedFileCount += count;
}

export function forgetPublishedAsset(digest: string, manifestDigest: string) {
  const key = publishedKey(digest, manifestDigest);
  const previous = publishedBundles.get(key);
  if (!previous) return;
  publishedFileCount -= previous.fileCount;
  publishedBundles.delete(key);
}

/** The caller supplies freshly authorized runtime entries on every turn. This
 * cache retains no authority or file bodies, and verifies source and destination
 * identities before reusing the content-addressed native asset reference. */
export async function cachedSkillAsset(source: string): Promise<NativeRuntimeAssetReference | null> {
  const key = cacheKey(source);
  const cached = entries.get(key);
  if (!cached) return null;

  const verifySource = async (): Promise<{ valid: boolean; refreshed?: TreeSnapshot }> => {
    if (cached.snapshots && await verifyTreeSnapshot(source, cached.snapshots.source)) {
      return { valid: true };
    }
    const refreshed = await verifyAndCaptureTreeSnapshot(source, cached.manifest);
    if (!refreshed) return { valid: false };
    return { valid: true, refreshed };
  };

  const manifestPath = path.join(
    resolvePaperclipInstanceRoot(),
    "runtime-context-assets",
    "manifests",
    `${cached.bundle.digest}.json`,
  );

  const verifyBundle = async (): Promise<{ valid: boolean; refreshedBundle?: TreeSnapshot; refreshedManifest?: string }> => {
    const result = await withRuntimeAssetUse(cached.bundle.digest, async () => {
      if (cached.snapshots) {
        const [manifestOk, treeOk] = await Promise.all([
          verifyFileSignature(manifestPath, cached.snapshots.manifestSignature),
          verifyTreeSnapshot(cached.bundle.rootPath, cached.snapshots.bundle),
        ]);
        if (manifestOk && treeOk) return { valid: true, refreshedManifestNeeded: false };
      }
      const [manifestSignature, refreshedBundle] = await Promise.all([
        verifyAndCaptureManifestSignature(manifestPath, cached.bundle.manifestDigest),
        verifyAndCaptureTreeSnapshot(cached.bundle.rootPath, cached.manifest),
      ]);
      if (!manifestSignature || !refreshedBundle) return { valid: false, refreshedManifestNeeded: false };
      return {
        valid: true,
        refreshedBundle,
        refreshedManifestNeeded: true,
      };
    });
    if (!result.valid) return { valid: false };
    const refreshedManifest = result.refreshedManifestNeeded
      ? (await verifyAndCaptureManifestSignature(manifestPath, cached.bundle.manifestDigest)) ?? undefined
      : undefined;
    if (result.refreshedManifestNeeded && !refreshedManifest) return { valid: false };
    return { valid: true, refreshedBundle: result.refreshedBundle, refreshedManifest };
  };

  const [sourceResult, bundleResult] = await Promise.all([verifySource(), verifyBundle()]);
  if (!sourceResult.valid || !bundleResult.valid) {
    if (entries.get(key) === cached) evictSkillEntry(key);
    if (!bundleResult.valid) forgetPublishedAsset(cached.bundle.digest, cached.bundle.manifestDigest);
    return null;
  }

  const nextSource = sourceResult.refreshed ?? cached.snapshots?.source;
  const nextBundle = bundleResult.refreshedBundle ?? cached.snapshots?.bundle;
  const nextManifest = bundleResult.refreshedManifest ?? cached.snapshots?.manifestSignature;
  if (nextSource && nextBundle && nextManifest) {
    cached.snapshots = { source: nextSource, bundle: nextBundle, manifestSignature: nextManifest };
    rememberPublishedAsset(cached.bundle, nextBundle, nextManifest);
  }
  touchSkillEntry(key, cached);
  return cached.bundle;
}

export function rememberSkillAsset(
  source: string,
  manifest: FileManifestEntry[],
  bundle: NativeRuntimeAssetReference,
  snapshots?: SkillAssetSnapshots,
) {
  if (manifest.length > MAX_FILES) return;
  const key = cacheKey(source);
  const previous = entries.get(key);
  if (previous) {
    fileCount -= previous.manifest.length;
    entries.delete(key);
  }
  while (entries.size && (fileCount + manifest.length > MAX_FILES || entries.size >= MAX_ENTRIES)) {
    const first = entries.keys().next().value!;
    fileCount -= entries.get(first)!.manifest.length;
    entries.delete(first);
  }
  entries.set(key, { manifest, bundle, snapshots });
  fileCount += manifest.length;
  if (snapshots) {
    rememberPublishedAsset(bundle, snapshots.bundle, snapshots.manifestSignature);
  }
}
