import { withRuntimeAssetUse } from "./runtime-asset-retention.js";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { NativeRuntimeAssetReference } from "../../vendor/paperclip-runner/index.js";
import { verifyFileManifest, type FileManifestEntry } from "../file-manifest-cache.js";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";

type Interned = Readonly<FileManifestEntry> & { references: number; internKey: string };
type Cached = { manifest: Interned[]; bundle: NativeRuntimeAssetReference };
const entries = new Map<string, Cached>();
const interned = new Map<string, Interned>();
let fileCount = 0;
// Bound the total manifest pointers (and thus also the number of unique
// interned entries). Identical repository paths share one object and lookup key.
const MAX_FILES = 1_200_000;
const MAX_ENTRIES = 1_024;
const cacheKey = (source: string) => `${resolvePaperclipInstanceRoot()}:${source}`;

/** The caller supplies freshly authorized runtime entries on every turn. This
 * cache retains no authority or file bodies, and verifies source and destination
 * identities before reusing the content-addressed native asset reference. */
export async function cachedSkillAsset(source: string): Promise<NativeRuntimeAssetReference | null> {
  const key = cacheKey(source);
  const cached = entries.get(key);
  if (!cached || !await verifyFileManifest(source, cached.manifest)) return null;
  return withRuntimeAssetUse(cached.bundle.digest, async () => {
    const manifestPath = path.join(resolvePaperclipInstanceRoot(), "runtime-context-assets", "manifests", `${cached.bundle.digest}.json`);
    const manifest = await fs.readFile(manifestPath).catch(() => null);
    if (!manifest || !(await fs.lstat(cached.bundle.rootPath).catch(() => null))?.isDirectory()) return null;
    if (createHash("sha256").update(manifest).digest("hex") !== cached.bundle.manifestDigest
      || !await verifyFileManifest(cached.bundle.rootPath, cached.manifest)) {
      return null;
    }
    if (entries.get(key) === cached) {
      entries.delete(key);
      entries.set(key, cached);
    }
    return cached.bundle;
  });
}

function evict(key: string, cached: Cached) {
  entries.delete(key);
  fileCount -= cached.manifest.length;
  for (const file of cached.manifest) {
    if (--file.references === 0) interned.delete(file.internKey);
  }
}

export function rememberSkillAsset(source: string, manifest: FileManifestEntry[], bundle: NativeRuntimeAssetReference) {
  if (manifest.length > MAX_FILES) return;
  const key = cacheKey(source);
  const previous = entries.get(key);
  if (previous) evict(key, previous);
  while (entries.size && (fileCount + manifest.length > MAX_FILES || entries.size >= MAX_ENTRIES)) {
    const [first, oldest] = entries.entries().next().value!;
    evict(first, oldest);
  }
  const shared = manifest.map(file => {
    const internKey = JSON.stringify([file.path, file.size, file.sha256, file.executable, file.mode]);
    let entry = interned.get(internKey);
    if (!entry) {
      entry = { ...file, references: 0, internKey };
      interned.set(internKey, entry);
    }
    entry.references++;
    return entry;
  });
  entries.set(key, { manifest: shared, bundle });
  fileCount += shared.length;
}
