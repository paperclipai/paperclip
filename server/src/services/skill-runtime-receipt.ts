import { createHash } from "node:crypto";
import type { StoredSkillVersion } from "./skill-package-store.js";
import { mappedSkillPackageFiles, packageSha256, skillPackageManifestBytes, type SkillPackageManifest } from "./skill-package-files.js";
import { repositoryRuntimeFiles } from "./skill-package-runtime.js";
import { repositoryPolicyPath } from "./skill-repository-package.js";

export type RuntimeReceipt = NonNullable<StoredSkillVersion["runtimeReceipt"]>;
type Identity = Pick<RuntimeReceipt, "digest" | "manifestDigest" | "fileCount" | "totalBytes">;
type AssetFile = { path: string; content: Buffer; mode: number };
type Projection = { files: Pick<SkillPackageManifest["files"][number], "path" | "sha256" | "size" | "executable">[] };
export const MAX_ASSET_FILES = 10_000;
export const MAX_ASSET_BYTES = 64 * 1024 * 1024;
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const safeRelativePath = (value: string, label: string) => {
  const normalized = value.replaceAll("\\", "/");
  if (!normalized || /^[a-z]:/i.test(normalized) || normalized.includes("\0") || normalized.startsWith("/") || normalized.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`${label} must stay within its bundle root`);
  }
  return normalized;
};

function matchLegacyUmask<T extends { mode: number }>(files: T[], digest: string) {
  const groupAndOtherBits = 0o055;
  for (let mask = groupAndOtherBits; mask; mask = (mask - 1) & groupAndOtherBits) {
    const candidate = files.map(file => ({ ...file, mode: file.mode & ~mask }));
    if (sha256(JSON.stringify(candidate)) === digest) return candidate;
  }
  throw new Error("Recovered skill projection does not match its admitted digest");
}

export function runtimeAssetManifest(files: AssetFile[] | Projection, admitted?: Identity) {
  // A package already has verified sizes, executable bits and file digests.
  // Preserve the exact v1 field order for existing run and Runner receipts.
  let manifestFiles = (Array.isArray(files)
    ? files.map(file => ({ path: safeRelativePath(file.path, "runtime context path"), sha256: sha256(file.content), mode: file.mode & 0o555, size: file.content.byteLength }))
    : files.files.map(file => ({ path: safeRelativePath(file.path, "runtime context path"), sha256: file.sha256, mode: file.executable ? 0o555 : 0o444, size: file.size }))
  ).sort((a, b) => a.path.localeCompare(b.path));
  if (new Set(manifestFiles.map(file => file.path)).size !== manifestFiles.length) throw new Error("Duplicate runtime context path");
  const totalBytes = manifestFiles.reduce((sum, file) => sum + file.size, 0);
  const currentDigest = sha256(JSON.stringify(manifestFiles));
  const legacyModes = admitted !== undefined && admitted.digest !== currentDigest;
  if (legacyModes) manifestFiles = matchLegacyUmask(manifestFiles, admitted.digest);
  const assetDigest = admitted?.digest ?? currentDigest;
  const manifestText = `${JSON.stringify({ schema: "paperclip.runtime-asset-manifest.v1", digest: assetDigest, fileCount: manifestFiles.length, totalBytes, files: manifestFiles })}\n`;
  const manifestDigest = sha256(manifestText);
  if (admitted && (manifestDigest !== admitted.manifestDigest || manifestFiles.length !== admitted.fileCount || totalBytes !== admitted.totalBytes)) {
    throw new Error("Recovered skill projection does not match its admitted digest");
  }
  return { identity: { digest: assetDigest, manifestDigest, fileCount: manifestFiles.length, totalBytes },
    manifestFiles, manifestText, legacyModes };
}

type ProjectionSource = Partial<Pick<StoredSkillVersion, "repositorySnapshotId" | "repositorySkillPath" | "repositoryWrapper" | "packageFileMap">>;

/** Only a full, unrenamed package can be offered. Repository versions explicitly
 * expose the complete tree under .paperclip-repository plus their entrypoint. */
export function fullSkillArchive(manifest: SkillPackageManifest, mapping: StoredSkillVersion["packageFileMap"]) {
  if (!mapping) return true;
  if (mapping.length !== manifest.files.length || mapping.some(file => file.path !== file.sourcePath)) return false;
  const paths = new Set(mapping.map(file => file.path));
  return paths.size === manifest.files.length && manifest.files.every(file => paths.has(file.path));
}

export function projectRuntimeReceipt(source: ProjectionSource, packageId: string,
  manifest: SkillPackageManifest): RuntimeReceipt | null {
  const { repositorySnapshotId, repositorySkillPath, repositoryWrapper, packageFileMap } = source;
  if (repositorySnapshotId && (repositorySnapshotId !== packageId || !repositorySkillPath || repositoryWrapper == null)) return null;
  const files = repositorySnapshotId
    ? repositoryRuntimeFiles(manifest, repositorySkillPath!, repositoryWrapper!)
    : mappedSkillPackageFiles(manifest, packageFileMap ?? null);
  const policy = repositorySnapshotId ? repositoryPolicyPath(repositorySkillPath!) : undefined;
  const { identity } = runtimeAssetManifest({ files });
  return { version: 1, packageId, manifestSha256: packageSha256(skillPackageManifestBytes(manifest)), ...identity,
    archive: !!repositorySnapshotId || fullSkillArchive(manifest, packageFileMap ?? null),
    ...(policy && manifest.files.some(file => file.path === policy) ? { policy } : {}) };
}
