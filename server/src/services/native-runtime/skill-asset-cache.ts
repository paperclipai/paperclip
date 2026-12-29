import { ensureSkillCacheDirectory } from "../skill-package-cache.js";
import { runtimeAssetPaths, withRuntimeAssetUse } from "./runtime-asset-retention.js";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { NativeRuntimeAssetReference } from "../../vendor/paperclip-runner/index.js";
import { hasVerifiedFileManifestDigest, type FileManifestEntry } from "../file-manifest-cache.js";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";

// A server-only receipt accompanies the directory through this preparation.
// JSON adapter configuration and persisted run snapshots keep their existing shape.
const prepared = Symbol("preparedSkill");
const remoteBundles = new WeakSet<NativeRuntimeAssetReference>();
export function preparedSkillSource(bundle: NativeRuntimeAssetReference, destination: "local" | "runner" = "local") {
  if (destination === "runner") remoteBundles.add(bundle);
  return { source: bundle.rootPath, [prepared]: bundle };
}

export function preparedSkillBundle(entry: { source: string; [prepared]?: NativeRuntimeAssetReference }) {
  const bundle = entry[prepared];
  return bundle?.rootPath === entry.source ? bundle : undefined;
}

export async function preparedSkillAvailable(entry: { source: string; [prepared]?: NativeRuntimeAssetReference }) {
  // A remote receipt is reauthorized and resolved by the launch transport.
  // It deliberately has no Core-side installation to check in a warm turn.
  const bundle = preparedSkillBundle(entry);
  if (!bundle || remoteBundles.has(bundle)) return true;
  return withRuntimeAssetUse(bundle.digest, () => installedSkillAvailable(bundle));
}

export type TreeSnapshotEntry = { path: string; signature: string };
export type TreeSnapshot = {
  directories: TreeSnapshotEntry[];
  files: TreeSnapshotEntry[];
};
type CachedSkill = {
  source: TreeSnapshot;
  bundle: NativeRuntimeAssetReference;
};

type CachedPublishedBundle = {
  bundle: NativeRuntimeAssetReference;
  bundleSnapshot: TreeSnapshot | null;
  rootSignature?: string;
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
      const fastStat = await withStatSlot(() => fs.lstat(target, { bigint: true }).catch(() => null));
      if (
        fastStat
        && fastStat.isFile()
        && !fastStat.isSymbolicLink()
        && fastStat.size === BigInt(expected.size)
        && Boolean(fastStat.mode & 0o111n) === expected.executable
        && (expected.mode === undefined || Number(fastStat.mode & 0o555n) === expected.mode)
        && hasVerifiedFileManifestDigest(target, fastStat, expected.sha256)
      ) {
        files.push({ path: nextRelative, signature: fileStatSignature(fastStat) });
        return true;
      }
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
          if (before.size <= 1024n * 1024n) {
            hash.update(await handle.readFile());
          } else {
            for await (const chunk of handle.createReadStream({ autoClose: false })) {
              hash.update(chunk);
            }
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
  fileCount -= existing.source.files.length;
  entries.delete(key);
}

// The manifest is committed last, after the complete read-only directory.
// Mutable source trees and non-skill assets still require their full snapshots.
export async function installedSkillAvailable(bundle: NativeRuntimeAssetReference): Promise<boolean> {
  const target = runtimeAssetPaths(bundle.digest);
  if (bundle.rootPath !== target.bundle) return false;
  try {
    const [root, manifest] = await Promise.all([
      fs.lstat(target.bundle, { bigint: true }), fs.lstat(target.manifest, { bigint: true }),
    ]);
    if (!root.isDirectory() || (root.mode & 0o777n) !== 0o555n || !manifest.isFile() || (manifest.mode & 0o222n)) return false;
    const cached = publishedBundles.get(publishedKey(bundle.digest, bundle.manifestDigest));
    const rootSignature = dirStatSignature(root);
    if (cached?.manifestSignature === fileStatSignature(manifest)) {
      return (cached.rootSignature ?? cached.bundleSnapshot?.directories[0]?.signature) === rootSignature;
    }
    // Only trust an unchanged pair of inodes. A new process or replacement
    // also validates the parent directories before opening the manifest.
    await Promise.all([ensureSkillCacheDirectory(path.dirname(target.bundle)), ensureSkillCacheDirectory(path.dirname(target.manifest))]);
    const signature = await verifyAndCaptureManifestSignature(target.manifest, bundle.manifestDigest);
    if (!signature) return false;
    rememberPublishedAsset(bundle, null, signature, rootSignature);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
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
  if (!cached?.bundleSnapshot) return null;
  const manifestPath = path.join(resolvePaperclipInstanceRoot(), "runtime-context-assets", "manifests", `${digest}.json`);
  const [manifestOk, treeOk] = await Promise.all([
    verifyFileSignature(manifestPath, cached.manifestSignature),
    verifyTreeSnapshot(cached.bundle.rootPath, cached.bundleSnapshot),
  ]);
  if (!treeOk) return null;
  // A lease refresh changes the manifest timestamps without changing its bytes.
  if (!manifestOk) {
    const signature = await verifyAndCaptureManifestSignature(manifestPath, manifestDigest);
    if (!signature) return null;
    cached.manifestSignature = signature;
  }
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
  bundleSnapshot: TreeSnapshot | null,
  manifestSignature: string,
  rootSignature?: string,
) {
  const count = bundleSnapshot?.files.length ?? 0;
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
  publishedBundles.set(key, { bundle, bundleSnapshot, manifestSignature, rootSignature, fileCount: count });
  publishedFileCount += count;
}

export function forgetPublishedAsset(digest: string, manifestDigest: string) {
  const key = publishedKey(digest, manifestDigest);
  const previous = publishedBundles.get(key);
  if (!previous) return;
  publishedFileCount -= previous.fileCount;
  publishedBundles.delete(key);
}

/** Mutable directory inputs need a source check. Bundle verification and
 * eviction are shared with all other published assets. */
export async function cachedSkillAsset(source: string): Promise<NativeRuntimeAssetReference | null> {
  const key = cacheKey(source);
  const cached = entries.get(key);
  if (!cached) return null;
  const { digest, manifestDigest } = cached.bundle;
  const [unchanged, published] = await Promise.all([
    verifyTreeSnapshot(source, cached.source),
    withRuntimeAssetUse(digest, () => verifyCachedPublishedAsset(digest, manifestDigest)),
  ]);
  if (!unchanged || !published) {
    if (entries.get(key) === cached) evictSkillEntry(key);
    return null;
  }
  touchSkillEntry(key, cached);
  return published.bundle;
}

export function rememberSkillAsset(source: string, snapshot: TreeSnapshot, bundle: NativeRuntimeAssetReference) {
  const count = snapshot.files.length;
  if (count > MAX_FILES) return;
  const key = cacheKey(source);
  evictSkillEntry(key);
  while (entries.size && (fileCount + count > MAX_FILES || entries.size >= MAX_ENTRIES)) {
    evictSkillEntry(entries.keys().next().value!);
  }
  entries.set(key, { source: snapshot, bundle });
  fileCount += count;
}
