import { MAX_ASSET_BYTES, MAX_ASSET_FILES, runtimeAssetManifest, safeRelativePath } from "../skill-runtime-receipt.js";
import { LIVE_APP_CONTRACT, NO_APP_CONTRACT } from "./app-tool-contract.js";
import { mappedSkillPackageFiles, skillPackageManifest } from "../skill-package-files.js";
import { repositoryRuntimeFiles, skillPackageRuntime } from "../skill-package-runtime.js";
import { cachedSkillPackageManifest, skillPackageStore, withSkillPackageReadScope, type StoredSkillVersion } from "../skill-package-store.js";
import { readInstalledSkills, type InstalledRuntimeSkill } from "../../modules/skills/index.js";
import { skillAccessService } from "../skill-access.js";
import { readFileWithinFolder } from "@paperclipai/adapter-utils/folder-files";
import { runtimeAssetPaths, withRuntimeAssetUse, removeRuntimeAssetTree } from "./runtime-asset-retention.js";
import { authorizedSkillPackage, type AuthorizedSkillPackage } from "./remote-skill-delivery.js";
import {
  cachedSkillAsset,
  installedSkillAvailable,
  preparedSkillBundle,
  preparedSkillSource,
  dirStatSignature,
  fileStatSignature,
  forgetPublishedAsset,
  rememberPublishedAsset,
  rememberSkillAsset,
  verifyAndCaptureManifestSignature,
  verifyAndCaptureTreeSnapshot,
  verifyCachedPublishedAsset,
  type TreeSnapshot,
  type TreeSnapshotEntry,
} from "./skill-asset-cache.js";
import { recordFileManifestVerification, relocateFileManifestVerification, type FileManifestEntry } from "../file-manifest-cache.js";
import { discordConnectionsForRun, discordThreadEntry } from "../connectors/discord-catalog.js";
import { measureRunPhase } from "../execution-preparation-timing.js";
import { spekoToolsForSession } from "../voice/speko-agent-tools.js";
import { githubBotConnectionIdsForRun } from "../chat-github-tools.js";
import { boundRunIssueIdSql } from "../run-task-binding.js";
import { isBrowserUseConnection } from "../browser-use-client.js";
import { restConnectorFor } from "../connectors/rest-registry.js";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { and, desc, eq, isNull } from "drizzle-orm";
import { agentFileRoots, agentInstructionRevisions, agents, companySkillVersions, heartbeatRuns, type Db } from "@paperclipai/db";
import type { PaperclipSkillEntry } from "@paperclipai/adapter-utils/server-utils";
import { isToolConnectionAttentionHealth } from "@paperclipai/shared";
import {
  PAPERCLIP_OPERATIONAL_SKILL_KEY,
  resolvePaperclipDesiredSkillNames,
} from "@paperclipai/adapter-utils/server-utils";
import {
  NATIVE_RUNTIME_ASSET_SCHEMA,
  PAPERCLIP_EXECUTION_PROMPT,
  PAPERCLIP_EXECUTION_PROMPT_REVISION,
  canonicalNativeRuntimeContextDigest,
  nativeRuntimePromptDigest,
  parseNativeRuntimeContext,
  type NativeRuntimeAssetReference,
  type NativeRuntimeContextSnapshot,
} from "../../vendor/paperclip-runner/index.js";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import {
  agentInstructionsService,
  agentInstructionsBundleMode,
} from "../agent-instructions.js";
import { agentInstructionRevisionService } from "../agent-instruction-revisions.js";
import {
  readDurableAgentFileBytes,
  resolveDurableAgentFileEntry,
} from "../agent-file-durability.js";
import {
  deleteCachedInstructionBundle,
  getCachedInstructionBundle,
  isRealInstructionCacheDbHandle,
  managedAgentInstructionBundleMap,
  readImplicitManagedRootSnapshotKey,
  readManagedAgentInstructionCacheGeneration,
  rememberInstructionBundle,
  rememberManagedAgentInstructionBundle,
} from "./runtime-instruction-cache.js";
import {
  maxDurableInstructionBundleEncodedBytes,
  persistDurableInstructionBundle,
  readDurableInstructionBundleFiles,
} from "./runtime-instruction-bundle-storage.js";
import { toolAccessService } from "../tool-access.js";
import { filterResolvedGitHubConnectionsForRun } from "../git-credentials.js";
import { rehydratePreservedRuntimeSkill } from "./runtime-skill-preservation.js";


const MAX_ASSET_IO_CONCURRENCY = 16;
type RuntimeAgent = { id: string; companyId: string; name: string; adapterType?: string | null; adapterConfig: unknown };
type AssetFile = { path: string; content: Buffer; mode: number };
const inflightSkillAssets = new Map<string, Promise<NativeRuntimeAssetReference>>();
const MAX_DURABLE_INSTRUCTION_BUNDLE_ENCODED_BYTES = maxDurableInstructionBundleEncodedBytes(
  MAX_ASSET_FILES,
  MAX_ASSET_BYTES,
);

function createConcurrencyLimiter(limit: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function withSlot<T>(action: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      active++;
    }
    try {
      return await action();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const withAssetIoSlot = createConcurrencyLimiter(MAX_ASSET_IO_CONCURRENCY);

async function awaitAllSettledOrThrow(promises: readonly Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(promises);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
async function collectDirectoryFilesWithSnapshot(
  sourceRoot: string,
): Promise<{ files: AssetFile[]; sourceSnapshot: TreeSnapshot | null }> {
  const root = path.resolve(sourceRoot);
  const rootStat = await fs.lstat(root, { bigint: true }).catch(() => null);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error(`runtime context source is not a safe directory: ${root}`);
  }
  const files: AssetFile[] = [];
  const snapshotDirs: TreeSnapshotEntry[] = [];
  const snapshotFiles: TreeSnapshotEntry[] = [];
  let totalBytes = 0;
  let fileCount = 0;
  let snapshotStable = true;

  async function visit(relativeDirectory: string): Promise<void> {
    const currentDir = relativeDirectory ? path.join(root, relativeDirectory) : root;
    const { beforeStat, entries, afterStat } = await withAssetIoSlot(async () => {
      const before = await fs.lstat(currentDir, { bigint: true });
      if (before.isSymbolicLink()) {
        throw new Error(`runtime context bundles do not permit symlinks: ${relativeDirectory || "."}`);
      }
      if (!before.isDirectory()) {
        throw new Error(`runtime context source is not a safe directory: ${currentDir}`);
      }
      const listed = await fs.readdir(currentDir, { withFileTypes: true });
      const after = await fs.lstat(currentDir, { bigint: true });
      return { beforeStat: before, entries: listed, afterStat: after };
    });
    if (dirStatSignature(beforeStat) !== dirStatSignature(afterStat)) {
      snapshotStable = false;
    }
    snapshotDirs.push({ path: relativeDirectory, signature: dirStatSignature(beforeStat) });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    await Promise.all(entries.map(async (entry) => {
      const relativePath = safeRelativePath(
        relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name,
        "runtime context path",
      );
      if (entry.isSymbolicLink()) {
        throw new Error(`runtime context bundles do not permit symlinks: ${relativePath}`);
      }
      if (entry.isDirectory()) {
        await visit(relativePath);
        return;
      }
      if (!entry.isFile()) {
        throw new Error(`runtime context bundle contains an unsupported file: ${relativePath}`);
      }
      const absolutePath = path.join(root, relativePath);
      const collected = await withAssetIoSlot(async () => {
        const handle = await fs.open(absolutePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ELOOP") {
            throw new Error(`runtime context bundles do not permit symlinks: ${relativePath}`);
          }
          throw error;
        });
        try {
          const before = await handle.stat({ bigint: true });
          if (before.isSymbolicLink()) {
            throw new Error(`runtime context bundles do not permit symlinks: ${relativePath}`);
          }
          if (!before.isFile()) {
            throw new Error(`runtime context bundle contains an unsupported file: ${relativePath}`);
          }
          fileCount += 1;
          totalBytes += Number(before.size);
          if (fileCount > MAX_ASSET_FILES || totalBytes > MAX_ASSET_BYTES) {
            throw new Error("runtime context bundle exceeds its bound");
          }
          const content = await handle.readFile();
          const after = await handle.stat({ bigint: true });
          const stable = fileStatSignature(before) === fileStatSignature(after) && content.byteLength === Number(before.size);
          if (content.byteLength !== Number(before.size)) {
            totalBytes += content.byteLength - Number(before.size);
            if (totalBytes > MAX_ASSET_BYTES) {
              throw new Error("runtime context bundle exceeds its bound");
            }
          }
          return {
            file: { path: relativePath, content, mode: Number(before.mode & 0o555n) },
            signature: fileStatSignature(before),
            stable,
          };
        } finally {
          await handle.close();
        }
      });
      if (!collected.stable) snapshotStable = false;
      files.push(collected.file);
      snapshotFiles.push({ path: relativePath, signature: collected.signature });
    }));
  }

  await visit("");
  if (!files.length) throw new Error(`runtime context source is empty: ${root}`);
  files.sort((a, b) => a.path.localeCompare(b.path));
  snapshotDirs.sort((a, b) => a.path.localeCompare(b.path));
  snapshotFiles.sort((a, b) => a.path.localeCompare(b.path));
  return {
    files,
    sourceSnapshot: snapshotStable ? { directories: snapshotDirs, files: snapshotFiles } : null,
  };
}

type SkillProjection = Awaited<ReturnType<ReturnType<typeof skillPackageRuntime>["prepare"]>>;

function runtimeBundle({ digest, manifestDigest, fileCount, totalBytes }: Pick<NativeRuntimeAssetReference,
  "digest" | "manifestDigest" | "fileCount" | "totalBytes">): NativeRuntimeAssetReference {
  // Historical package versions can exceed the Runner limit. Enforce it
  // when constructing a runtime bundle, never while migrating saved content.
  if (!fileCount || fileCount > MAX_ASSET_FILES || totalBytes > MAX_ASSET_BYTES) throw new Error("runtime context bundle is empty or exceeds its bound");
  return { schema: NATIVE_RUNTIME_ASSET_SCHEMA, digest, manifestDigest, fileCount, totalBytes,
    rootPath: runtimeAssetPaths(digest).bundle };
}

async function describeAsset(files: AssetFile[] | Pick<SkillProjection, "files">, admitted?: NativeRuntimeAssetReference) {
  return measureRunPhase("runtime_context.asset_manifest", () => {
    const { identity, manifestFiles, manifestText, legacyModes } = runtimeAssetManifest(files, admitted);
    const expectedManifest = manifestFiles.map(file => ({ ...file, executable: Boolean(file.mode & 0o111) }));
    return { manifestFiles, expectedManifest, bundle: runtimeBundle(identity), manifestText, legacyModes };
  });
}

async function matchesRequiredFile(root: string, expected: FileManifestEntry) {
  try {
    const { bytes, mode } = await readFileWithinFolder(root, expected.path);
    return bytes.byteLength === expected.size && sha256(bytes) === expected.sha256 && (mode & 0o555) === expected.mode;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

async function materializeAssetInternal(files: AssetFile[] | SkillProjection, kind: "asset" | "skill",
  admitted?: NativeRuntimeAssetReference, repairPath?: string): Promise<NativeRuntimeAssetReference> {
  const { manifestFiles, expectedManifest, bundle, manifestText, legacyModes } = await describeAsset(files, admitted);
  const { digest, rootPath, manifestDigest, fileCount, totalBytes } = bundle;
  const { manifest, staging } = runtimeAssetPaths(digest);
  const required = repairPath === undefined ? undefined : expectedManifest.find(file => file.path === repairPath);
  if (repairPath !== undefined && !required) throw new Error("runner_skill_file_not_pinned");

  return withRuntimeAssetUse(digest, async function publishOrReuse(locked): Promise<NativeRuntimeAssetReference> {
    if (kind === "skill") {
      if (await installedSkillAvailable(bundle) && (!required || await matchesRequiredFile(rootPath, required))) return bundle;
    } else {
      const cached = await verifyCachedPublishedAsset(digest, manifestDigest);
      if (cached) return cached.bundle;
      const signature = await measureRunPhase("runtime_context.asset_cache", () => verifyAndCaptureManifestSignature(manifest, manifestDigest));
      const snapshot = signature && await verifyAndCaptureTreeSnapshot(rootPath, expectedManifest);
      if (signature && snapshot) {
        rememberPublishedAsset(bundle, snapshot, signature);
        return bundle;
      }
    }
    // A peer may have completed a repair while we waited for the digest lock.
    if (!locked) return withRuntimeAssetUse(digest, publishOrReuse, "repair");
    forgetPublishedAsset(digest, manifestDigest);
    await measureRunPhase("runtime_context.asset_materialize", async () => {
      // The digest lock already checked the asset root. Validate only the
      // two child directories we use for this publication.
      await Promise.all([path.dirname(staging), path.dirname(manifest)].map(async dir => {
        try { await fs.mkdir(dir, { mode: 0o700 }); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await fs.lstat(dir)).isDirectory()) throw error;
        }
      }));
      // Only the lock holder owns this staging area, including crash leftovers.
      try { await fs.mkdir(staging, { mode: 0o700 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await removeRuntimeAssetTree(staging);
        await fs.mkdir(staging, { mode: 0o700 });
      }
      const stagingRoot = path.join(staging, "files");
      const index = path.join(staging, "manifest.json");
      try {
        await fs.mkdir(stagingRoot, { mode: 0o700 });
        if (Array.isArray(files)) {
          const digestByPath = new Map(manifestFiles.map((file) => [file.path, file.sha256]));
          const parentDirs = new Set<string>();
          for (const file of manifestFiles) {
            const dir = path.dirname(path.join(stagingRoot, file.path));
            if (dir !== stagingRoot) parentDirs.add(dir);
          }
          await awaitAllSettledOrThrow([...parentDirs].map((dir) =>
            withAssetIoSlot(() => fs.mkdir(dir, { recursive: true, mode: 0o700 })),
          ));
          await awaitAllSettledOrThrow(files.map((file) =>
            withAssetIoSlot(async () => {
              const target = path.join(stagingRoot, safeRelativePath(file.path, "runtime context path"));
              const mode = file.mode & 0o555;
              await fs.writeFile(target, file.content, { mode, flag: "wx" });
              await fs.chmod(target, mode);
              const digest = kind === "asset" && digestByPath.get(file.path);
              if (digest) {
                const stat = await fs.lstat(target, { bigint: true });
                recordFileManifestVerification(target, stat, digest);
              }
            }),
          ));
        } else {
          await files.populate(stagingRoot);
          if (legacyModes) {
            await awaitAllSettledOrThrow(manifestFiles.map((file) =>
              withAssetIoSlot(() => fs.chmod(path.join(stagingRoot, file.path), file.mode)),
            ));
          }
        }
        // The archive reader already validated every output while extracting.
        // Seal directories from the manifest itself, without walking the tree.
        const directories = new Set<string>();
        for (const file of manifestFiles) {
          for (let dir = path.dirname(file.path); dir !== "."; dir = path.dirname(dir)) directories.add(dir);
        }
        await awaitAllSettledOrThrow([...directories].map(dir =>
          withAssetIoSlot(() => fs.chmod(path.join(stagingRoot, dir), 0o555))));
        await fs.writeFile(index, manifestText, { flag: "wx", mode: 0o400 });
        await fs.rm(manifest, { force: true });
        await removeRuntimeAssetTree(rootPath);
        // macOS requires a writable directory for rename. The manifest does
        // not become visible until the new root is read-only.
        await fs.rename(stagingRoot, rootPath);
        if (kind === "asset") relocateFileManifestVerification(stagingRoot, rootPath, expectedManifest);
        await fs.chmod(rootPath, 0o555);
        const snapshot = kind === "skill" ? null : await measureRunPhase("runtime_context.asset_verify", () =>
          measureRunPhase("runtime_context.asset_read", () => verifyAndCaptureTreeSnapshot(rootPath, expectedManifest)),
          { fileCount, bytes: totalBytes });
        if (kind !== "skill" && !snapshot) throw new Error("runtime context asset digest mismatch");
        await fs.rename(index, manifest);
        const [rootStat, manifestStat] = await Promise.all([
          fs.lstat(rootPath, { bigint: true }), fs.lstat(manifest, { bigint: true }),
        ]);
        rememberPublishedAsset(bundle, snapshot, fileStatSignature(manifestStat), dirStatSignature(rootStat));
        await fs.rmdir(staging);
      } catch (error) {
        await removeRuntimeAssetTree(staging);
        throw error;
      }
    }, { fileCount, bytes: totalBytes });
    return bundle;
  });
}

export function materializeAsset(files: AssetFile[], kind: "asset" | "skill" = "asset"): Promise<NativeRuntimeAssetReference> {
  return materializeAssetInternal(files, kind);
}

// Agent settings must never fetch package data or install a directory. A cold
// manifest or legacy wrapper is deferred to the next real directory consumer.
export async function cachedSkillSource(db: Db, version: StoredSkillVersion, receipt: InstalledRuntimeSkill["receipt"]) {
  if (!version.repositorySnapshotId && !version.packageSnapshotId) {
    // Selection omits inline file bodies. Read only that version, never follow
    // a concurrent migration into package storage from the settings page.
    const [row] = await db.select({ files: companySkillVersions.fileInventory }).from(companySkillVersions).where(and(
      eq(companySkillVersions.companyId, version.companyId), eq(companySkillVersions.id, version.id),
      isNull(companySkillVersions.repositorySnapshotId), isNull(companySkillVersions.packageSnapshotId)));
    if (!row?.files.length) return null;
    const { bundle } = await describeAsset(skillPackageManifest(row.files));
    return await installedSkillAvailable(bundle) ? bundle.rootPath : null;
  }
  if (!receipt || receipt.companyId !== version.companyId || receipt.id !== (version.repositorySnapshotId ?? version.packageSnapshotId)) return null;
  const manifest = cachedSkillPackageManifest(receipt);
  if (!manifest) return null;
  const files = version.repositorySnapshotId
    ? version.repositorySkillPath && version.repositoryWrapper != null
      ? repositoryRuntimeFiles(manifest, version.repositorySkillPath, version.repositoryWrapper)
      : null
    : mappedSkillPackageFiles(manifest, version.packageFileMap);
  if (!files) return null;
  const { bundle } = await describeAsset({ files });
  return await installedSkillAvailable(bundle) ? bundle.rootPath : null;
}

export async function describeSkillVersion(db: Db, version: StoredSkillVersion, admitted?: NativeRuntimeAssetReference) {
  // Runtime selection has already joined the receipt to this package and
  // manifest checksum. Historical pins can still need the legacy mode projection.
  if (!admitted && version.runtimeReceipt) return runtimeBundle(version.runtimeReceipt);
  const projection = await skillPackageRuntime(db).prepare(version);
  return (await describeAsset(projection, admitted)).bundle;
}

export async function installSkillVersion(db: Db, version: StoredSkillVersion,
  admitted?: NativeRuntimeAssetReference, repairPath?: string) {
  const projection = await skillPackageRuntime(db).prepare(version, true);
  return materializeAssetInternal(projection, "skill", admitted, repairPath);
}

export async function publishSkillVersion(db: Db, version: StoredSkillVersion): Promise<{ source: string }> {
  return preparedSkillSource(await installSkillVersion(db, version));
}

async function materializeInstructionBundle(db: Db, agent: RuntimeAgent, agentFiles = false) {
  const cacheKey = `${resolvePaperclipInstanceRoot()}:${agent.companyId}:${agent.id}:${agentFiles ? "agent_files" : "export"}`;
  const bundleMode = agentInstructionsBundleMode(agent);
  const canUseDbManagedCache = isRealInstructionCacheDbHandle(db) && (agentFiles || bundleMode !== "external");
  const implicitManagedRootKey =
    canUseDbManagedCache && !agentFiles && bundleMode === null
      ? await readImplicitManagedRootSnapshotKey(agent)
      : "";
  const configKey = canUseDbManagedCache
    ? sha256(JSON.stringify([agent.name ?? "", agent.adapterConfig ?? null, bundleMode, implicitManagedRootKey]))
    : "";
  if (canUseDbManagedCache) {
    const dbCached = managedAgentInstructionBundleMap(db).get(cacheKey);
    if (dbCached && dbCached.configKey === configKey) {
      const verified = await verifyCachedPublishedAsset(dbCached.bundle.digest, dbCached.bundle.manifestDigest);
      if (verified) {
        await persistDurableInstructionBundle(db, { companyId: agent.companyId, agentId: agent.id }, verified.bundle, dbCached.files, {
          maxEncodedBytes: MAX_DURABLE_INSTRUCTION_BUNDLE_ENCODED_BYTES,
        }).catch(() => undefined);
        return { entryPath: dbCached.entryPath, bundle: verified.bundle };
      }
      managedAgentInstructionBundleMap(db).delete(cacheKey);
    }
  }
  const instructionCacheGeneration = canUseDbManagedCache
    ? readManagedAgentInstructionCacheGeneration(db)
    : 0;
  if (agentFiles) {
    const current = await agentInstructionRevisionService(db).readCommittedForRuntime({ companyId: agent.companyId, agentId: agent.id });
    if (!current) throw new Error("Configured instruction entry is missing");
    const entryPath = safeRelativePath(current.revision.entryFile, "instruction entry path");
    const contentBuffer = Buffer.from(current.content, "utf8");
    const contentKey = `${current.revision.id}:${entryPath}:${sha256(contentBuffer)}`;
    const cached = getCachedInstructionBundle(cacheKey);
    const files = [{ path: entryPath, content: contentBuffer, mode: 0o444 }];
    if (cached && cached.contentKey === contentKey) {
      const verified = await verifyCachedPublishedAsset(cached.bundle.digest, cached.bundle.manifestDigest);
      if (verified) {
        if (canUseDbManagedCache) {
          rememberManagedAgentInstructionBundle(db, cacheKey, { configKey, entryPath, bundle: verified.bundle, files }, instructionCacheGeneration);
        }
        await persistDurableInstructionBundle(db, { companyId: agent.companyId, agentId: agent.id }, verified.bundle, files, {
          maxEncodedBytes: MAX_DURABLE_INSTRUCTION_BUNDLE_ENCODED_BYTES,
        }).catch(() => undefined);
        return { entryPath, bundle: verified.bundle };
      }
      deleteCachedInstructionBundle(cacheKey);
    }
    const bundle = await materializeAsset(files);
    rememberInstructionBundle(cacheKey, { contentKey, entryPath, bundle });
    if (canUseDbManagedCache) {
      rememberManagedAgentInstructionBundle(db, cacheKey, { configKey, entryPath, bundle, files }, instructionCacheGeneration);
    }
    await persistDurableInstructionBundle(db, { companyId: agent.companyId, agentId: agent.id }, bundle, files, {
      maxEncodedBytes: MAX_DURABLE_INSTRUCTION_BUNDLE_ENCODED_BYTES,
    }).catch(() => undefined);
    return { entryPath, bundle };
  }
  const isManaged = agentInstructionsBundleMode(agent) === "managed";
  const [exported, current] = await Promise.all([
    agentInstructionsService(db).exportFiles(agent, { rejectSymlinks: true }),
    isManaged
      ? agentInstructionRevisionService(db).readCommittedForRuntime({ companyId: agent.companyId, agentId: agent.id })
      : Promise.resolve(null),
  ]);
  if (current) {
    // The database head remains authoritative when a saved revision could not
    // update its disk projection. Overlay the exact committed snapshot directly;
    // a repair followed by a separate export can race another pending commit.
    exported.entryFile = current.revision.entryFile;
    exported.files[current.revision.entryFile] = current.content;
  }
  const entryPath = safeRelativePath(exported.entryFile, "instruction entry path");
  if (!(entryPath in exported.files)) throw new Error(`configured instruction entry is missing: ${entryPath}`);
  const files = Object.entries(exported.files).map(([relativePath, content]) => ({ path: safeRelativePath(relativePath, "instruction path"), content: Buffer.from(content, "utf8"), mode: 0o444 }));
  const contentKey = `${entryPath}:${manifestFilesDigest(files.map((file) => ({ path: file.path, sha256: sha256(file.content), size: file.content.byteLength })))}`;
  const cached = getCachedInstructionBundle(cacheKey);
  if (cached && cached.contentKey === contentKey) {
    const verified = await verifyCachedPublishedAsset(cached.bundle.digest, cached.bundle.manifestDigest);
    if (verified) {
      if (canUseDbManagedCache) {
        rememberManagedAgentInstructionBundle(db, cacheKey, { configKey, entryPath, bundle: verified.bundle, files }, instructionCacheGeneration);
      }
      await persistDurableInstructionBundle(db, { companyId: agent.companyId, agentId: agent.id }, verified.bundle, files, {
        maxEncodedBytes: MAX_DURABLE_INSTRUCTION_BUNDLE_ENCODED_BYTES,
      }).catch(() => undefined);
      return { entryPath, bundle: verified.bundle };
    }
    deleteCachedInstructionBundle(cacheKey);
  }
  const bundle = await materializeAsset(files);
  rememberInstructionBundle(cacheKey, { contentKey, entryPath, bundle });
  if (canUseDbManagedCache) {
    rememberManagedAgentInstructionBundle(db, cacheKey, { configKey, entryPath, bundle, files }, instructionCacheGeneration);
  }
  await persistDurableInstructionBundle(db, { companyId: agent.companyId, agentId: agent.id }, bundle, files, {
    maxEncodedBytes: MAX_DURABLE_INSTRUCTION_BUNDLE_ENCODED_BYTES,
  }).catch(() => undefined);
  return { entryPath, bundle };
}

export async function materializeSkillAsset(source: string) {
  const cached = await measureRunPhase("runtime_context.asset_verify", () => cachedSkillAsset(source));
  if (cached) return cached;
  const inflightKey = `${resolvePaperclipInstanceRoot()}:${source}`;
  const existing = inflightSkillAssets.get(inflightKey);
  if (existing) return existing;
  const pending = (async () => {
    const collected = await measureRunPhase("runtime_context.asset_read", () => collectDirectoryFilesWithSnapshot(source));
    const bundle = await materializeAsset(collected.files);
    if (collected.sourceSnapshot) rememberSkillAsset(source, collected.sourceSnapshot, bundle);
    return bundle;
  })();
  inflightSkillAssets.set(inflightKey, pending);
  try {
    return await pending;
  } finally {
    if (inflightSkillAssets.get(inflightKey) === pending) {
      inflightSkillAssets.delete(inflightKey);
    }
  }
}

async function localRuntimeAssetPresent(asset: NativeRuntimeAssetReference, entryPath?: string) {
  const root = path.join(resolvePaperclipInstanceRoot(), "runtime-context-assets");
  const manifest = await fs.readFile(path.join(root, "manifests", `${asset.digest}.json`), "utf8").catch(() => null);
  if (manifest === null || sha256(manifest) !== asset.manifestDigest) return false;
  const bundleRoot = path.join(root, "bundles", asset.digest);
  const bundleStat = await fs.lstat(bundleRoot).catch(() => null);
  if (!bundleStat?.isDirectory() || bundleStat.isSymbolicLink()) return false;
  if (entryPath !== undefined) {
    const safeEntry = safeRelativePath(entryPath, "instruction entry path");
    const entryStat = await fs.lstat(path.join(bundleRoot, safeEntry)).catch(() => null);
    if (!entryStat?.isFile() || entryStat.isSymbolicLink()) return false;
  }
  return true;
}

function manifestFilesDigest(entries: ReadonlyArray<{ path: string; sha256: string; size: number }>) {
  const sorted = [...entries]
    .map((entry) => ({ path: entry.path, sha256: entry.sha256, mode: 0o444, size: entry.size }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return sha256(JSON.stringify(sorted));
}

function singleFileAssetDigest(entryPath: string, content: Buffer) {
  return manifestFilesDigest([{ path: entryPath, sha256: sha256(content), size: content.byteLength }]);
}

export async function rehydratePinnedInstructionAsset(
  db: Db,
  binding: { companyId: string; agentId: string },
  context: NativeRuntimeContextSnapshot,
): Promise<NativeRuntimeContextSnapshot> {
  const pinned = context.instructions.bundle;
  const expectedRoot = path.join(resolvePaperclipInstanceRoot(), "runtime-context-assets", "bundles", pinned.digest);
  if (path.resolve(pinned.rootPath) !== path.resolve(expectedRoot)) return context;
  const entryPath = safeRelativePath(context.instructions.entryPath, "instruction entry path");
  if (await localRuntimeAssetPresent(pinned, entryPath)) return context;
  const matches = (bundle: NativeRuntimeAssetReference) => bundle.digest === pinned.digest
    && bundle.manifestDigest === pinned.manifestDigest && bundle.fileCount === pinned.fileCount && bundle.totalBytes === pinned.totalBytes;
  const materializeIfMatching = async (files: AssetFile[]): Promise<NativeRuntimeContextSnapshot | null> => {
    if (files.length !== pinned.fileCount) return null;
    const totalBytes = files.reduce((sum, file) => sum + file.content.byteLength, 0);
    if (totalBytes !== pinned.totalBytes) return null;
    const digest = manifestFilesDigest(files.map((file) => ({
      path: file.path,
      sha256: sha256(file.content),
      size: file.content.byteLength,
    })));
    if (digest !== pinned.digest) return null;
    const bundle = await materializeAsset(files);
    return matches(bundle) ? { ...context, instructions: { ...context.instructions, bundle } } : null;
  };

  // 0. Check content-addressed durable snapshot persisted at admission time.
  // This preserves exact admitted bytes even after modern saves replace agentFileRoots.
  const preservedFiles = await readDurableInstructionBundleFiles(binding.companyId, pinned, safeRelativePath, {
    maxEncodedBytes: MAX_DURABLE_INSTRUCTION_BUNDLE_ENCODED_BYTES,
  });
  if (preservedFiles) {
    const restored = await materializeIfMatching(preservedFiles);
    if (restored) return restored;
  }

  // 1. Check durable agentFileRoots directly (read-only, no exclusive lock or full disk restore).
  const durableHead = await db.select({ entries: agentFileRoots.entries }).from(agentFileRoots)
    .where(and(eq(agentFileRoots.companyId, binding.companyId), eq(agentFileRoots.agentId, binding.agentId)))
    .limit(1)
    .then((rows) => rows[0] ?? null)
    .catch(() => null);
  const durableFiles = durableHead
    ? durableHead.entries
        .filter((entry): entry is Extract<typeof entry, { kind: "file" }> => entry.kind === "file")
        .flatMap((entry) => {
          try {
            return [{ path: safeRelativePath(entry.path, "instruction path"), entry }];
          } catch {
            return [];
          }
        })
    : [];
  if (durableHead && pinned.fileCount === 1) {
    try {
      const resolved = resolveDurableAgentFileEntry(durableHead, entryPath);
      if (
        resolved
        && resolved.entry.size === pinned.totalBytes
        && manifestFilesDigest([{ path: entryPath, sha256: resolved.entry.sha256, size: resolved.entry.size }]) === pinned.digest
      ) {
        const content = await readDurableAgentFileBytes({ companyId: binding.companyId }, resolved.entry);
        const restored = await materializeIfMatching([{ path: entryPath, content, mode: 0o444 }]);
        if (restored) return restored;
      }
    } catch {
      // Fall through to revision history and bundle export sources.
    }
  } else if (durableFiles.length === pinned.fileCount && durableFiles.some((file) => file.path === entryPath)) {
    const durableTotalBytes = durableFiles.reduce((sum, file) => sum + file.entry.size, 0);
    if (
      durableTotalBytes === pinned.totalBytes
      && manifestFilesDigest(durableFiles.map((file) => ({ path: file.path, sha256: file.entry.sha256, size: file.entry.size }))) === pinned.digest
    ) {
      try {
        const files = await Promise.all(durableFiles.map((file) =>
          withAssetIoSlot(async () => ({
            path: file.path,
            content: await readDurableAgentFileBytes({ companyId: binding.companyId }, file.entry),
            mode: 0o444,
          })),
        ));
        const restored = await materializeIfMatching(files);
        if (restored) return restored;
      } catch {
        // Fall through to bundle export and revision overlay sources.
      }
    }
  }

  // 2. Check legacy single-file revision history.
  let revisionRows: Array<{ contentBase64: string }> | null = null;
  const loadRevisionRows = async () => {
    if (revisionRows !== null) return revisionRows;
    revisionRows = await db.select({ contentBase64: agentInstructionRevisions.contentBase64 }).from(agentInstructionRevisions)
      .where(and(eq(agentInstructionRevisions.companyId, binding.companyId), eq(agentInstructionRevisions.agentId, binding.agentId),
        eq(agentInstructionRevisions.entryFile, entryPath)))
      .orderBy(desc(agentInstructionRevisions.createdAt)).limit(500)
      .catch(() => []);
    return revisionRows;
  };
  if (pinned.fileCount === 1) {
    for (const row of await loadRevisionRows()) {
      const content = Buffer.from(row.contentBase64, "base64");
      if (singleFileAssetDigest(entryPath, content) !== pinned.digest) continue;
      const bundle = await materializeAsset([{ path: entryPath, content, mode: 0o444 }]);
      if (matches(bundle)) return { ...context, instructions: { ...context.instructions, bundle } };
    }
  }

  // 3. Rebuild from current agent configuration / managed bundle (including saved revisions fallback).
  const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, binding.companyId), eq(agents.id, binding.agentId)));
  let exportedFiles: Record<string, string> | null = null;
  if (agent) {
    if (pinned.fileCount === 1) {
      const rebuilt = await materializeInstructionBundle(db, agent, true).catch(() => null);
      if (rebuilt && rebuilt.entryPath === entryPath && matches(rebuilt.bundle)) {
        return { ...context, instructions: { ...context.instructions, bundle: rebuilt.bundle } };
      }
    }
    const exported = await agentInstructionsService(db).exportFiles(agent, { rejectSymlinks: true })
      .catch(() => agentInstructionsService(db).exportFiles(agent, { rejectSymlinks: true, savedRevisionsWhenFilesUnavailable: true }))
      .catch(() => null);
    if (exported) {
      exportedFiles = exported.files;
      const toAssetFiles = (record: Record<string, string>): AssetFile[] =>
        Object.entries(record).map(([relativePath, content]) => ({
          path: safeRelativePath(relativePath, "instruction path"),
          content: Buffer.from(content, "utf8"),
          mode: 0o444,
        }));
      try {
        const restored = await materializeIfMatching(toAssetFiles(exported.files));
        if (restored) return restored;
      } catch {
        // Ignore invalid paths and try committed head overlay below.
      }
      if (agentInstructionsBundleMode(agent) === "managed") {
        const current = await agentInstructionRevisionService(db)
          .readCommittedForRuntime({ companyId: agent.companyId, agentId: agent.id })
          .catch(() => null);
        if (current) {
          try {
            const overlaid = { ...exported.files, [current.revision.entryFile]: current.content };
            const restored = await materializeIfMatching(toAssetFiles(overlaid));
            if (restored) return restored;
          } catch {
            // Fall through to multi-file revision overlay.
          }
        }
      }
    }
  }

  // 4. For multi-file bundles whose entry file was edited after admission, overlay historical
  // entry revisions onto the current sibling files and materialize only on exact digest match.
  if (pinned.fileCount > 1) {
    const exportedSiblings: Array<{ path: string; content: Buffer; sha256: string; size: number }> = [];
    if (exportedFiles) {
      for (const [relativePath, content] of Object.entries(exportedFiles)) {
        try {
          const normalized = safeRelativePath(relativePath, "instruction path");
          if (normalized === entryPath) continue;
          const buffer = Buffer.from(content, "utf8");
          exportedSiblings.push({ path: normalized, content: buffer, sha256: sha256(buffer), size: buffer.byteLength });
        } catch {
          // Ignore invalid sibling paths.
        }
      }
    }
    const durableSiblings = durableFiles.filter((file) => file.path !== entryPath);
    const hasExportedCandidate = exportedSiblings.length + 1 === pinned.fileCount;
    const hasDurableCandidate = durableSiblings.length + 1 === pinned.fileCount;
    if (hasExportedCandidate || hasDurableCandidate) {
      const exportedSiblingBytes = exportedSiblings.reduce((sum, file) => sum + file.size, 0);
      const durableSiblingBytes = durableSiblings.reduce((sum, file) => sum + file.entry.size, 0);
      for (const row of await loadRevisionRows()) {
        const content = Buffer.from(row.contentBase64, "base64");
        const entryMeta = { path: entryPath, sha256: sha256(content), size: content.byteLength };
        if (
          hasExportedCandidate
          && exportedSiblingBytes + content.byteLength === pinned.totalBytes
          && manifestFilesDigest([entryMeta, ...exportedSiblings]) === pinned.digest
        ) {
          const restored = await materializeIfMatching([
            { path: entryPath, content, mode: 0o444 },
            ...exportedSiblings.map((sibling) => ({ path: sibling.path, content: sibling.content, mode: 0o444 })),
          ]);
          if (restored) return restored;
        }
        if (
          hasDurableCandidate
          && durableSiblingBytes + content.byteLength === pinned.totalBytes
          && manifestFilesDigest([
            entryMeta,
            ...durableSiblings.map((sibling) => ({ path: sibling.path, sha256: sibling.entry.sha256, size: sibling.entry.size })),
          ]) === pinned.digest
        ) {
          try {
            const siblingFiles = await Promise.all(durableSiblings.map((sibling) =>
              withAssetIoSlot(async () => ({
                path: sibling.path,
                content: await readDurableAgentFileBytes({ companyId: binding.companyId }, sibling.entry),
                mode: 0o444,
              })),
            ));
            const restored = await materializeIfMatching([
              { path: entryPath, content, mode: 0o444 },
              ...siblingFiles,
            ]);
            if (restored) return restored;
          } catch {
            // Continue checking other revisions.
          }
        }
      }
    }
  }
  return context;
}

export async function rehydratePinnedSkillAssets(
  db: Db,
  binding: { companyId: string; runId: string; agentId: string },
  context: NativeRuntimeContextSnapshot,
  repairPath?: string,
  packages?: Map<number, AuthorizedSkillPackage>,
): Promise<NativeRuntimeContextSnapshot> {
  if (!context.skills.length) return context;
  const [run] = await db.select({ responsibleUserId: heartbeatRuns.responsibleUserId,
    id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
    nativeIssueId: heartbeatRuns.nativeIssueId, runnerProfileJson: heartbeatRuns.runnerProfileJson,
    contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, binding.companyId), eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.agentId, binding.agentId)));
  if (!run) throw new Error("Skill recovery has no matching admitted run");
  const actor = { type: "agent" as const, companyId: binding.companyId, agentId: binding.agentId,
    runId: binding.runId, source: "agent_jwt" as const,
    onBehalfOfUserId: run.responsibleUserId === "local-board" ? null : run.responsibleUserId };
  const pins = run.contextSnapshot?.skillVersions;
  return withSkillPackageReadScope(db, async () => {
    const ids = context.skills.flatMap(skill => skill.versionId ? [skill.versionId] : []);
    const rows = await readInstalledSkills(db, skillAccessService(db, actor), binding.companyId,
      { keys: new Set(), versionIds: ids });
    const store = skillPackageStore(db);
    const versions = new Map<string, StoredSkillVersion>();
    for (const { version, receipt } of rows) {
      if (!version) continue;
      versions.set(version.id, version);
      store.remember(version, receipt);
    }
    if (ids.some(id => !versions.has(id))) throw new Error("Pinned skill version is unavailable for recovery");
    const skills = await Promise.all(context.skills.map(async (skill, index) => {
      if (!skill.versionId) {
        // Earlier runs can have local-only assets. Migrated ones use their durable receipts.
        if (!run.runnerProfileJson?.nativeRuntimeSkillPreservation) return skill;
        return { ...skill, bundle: await rehydratePreservedRuntimeSkill(db, run, skill, materializeSkillAsset) };
      }
      if (pins !== undefined && (!pins || typeof pins !== "object" || Array.isArray(pins)
        || (pins as Record<string, unknown>)[skill.key] !== skill.versionId)) {
        throw new Error("Skill recovery differs from the admitted version selection");
      }
      const version = versions.get(skill.versionId)!;
      if (packages) {
        const authorized = await authorizedSkillPackage(db, version, index, skill.bundle);
        if (authorized) {
          // Bind the saved v1 digest to the authorized version before exposing
          // a transfer. Older mode projections still use the original installer.
          const describe = async () => describeAsset(await skillPackageRuntime(db).prepare(version), skill.bundle);
          const legacy = version.runtimeReceipt ? undefined : await describeAsset(await skillPackageRuntime(db).prepare(version));
          const canonical = version.runtimeReceipt ?? legacy!.bundle;
          if (canonical.digest === skill.bundle.digest && canonical.manifestDigest === skill.bundle.manifestDigest
            && canonical.fileCount === skill.bundle.fileCount && canonical.totalBytes === skill.bundle.totalBytes) {
            const selected = { ...skill };
            // Runner needs only the identity. A plugin can request the inventory
            // separately without changing the admitted launch requirements.
            packages.set(index, { ...authorized, files: async () => (legacy ?? await describe()).manifestFiles, recover: async () => {
              selected.bundle = await installSkillVersion(db, version, skill.bundle);
            } });
            return selected;
          }
        }
      }
      const bundle = await installSkillVersion(db, version, skill.bundle, repairPath);
      return { ...skill, bundle };
    }));
    return { ...context, skills };
  });
}

/**
 * The admitted context names every skill by digest, so the Runner's copy is
 * described without local files. Pinned skill files are rehydrated on this
 * server now, or, when reconnecting to a live remote Runner that already holds
 * them, only if a launch must stage them again.
 */
export async function prepareRuntimeContextSource(
  db: Db,
  binding: { companyId: string; runId: string; agentId: string },
  context: NativeRuntimeContextSnapshot,
  options: { deferUntilStaged: boolean; remoteLaunch?: boolean },
) {
  // Defer only when preparation already checked access to every admitted skill:
  // each one is pinned to its exact version in the run's saved selection.
  const pinned = options.deferUntilStaged && context.skills.length > 0
    ? await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, binding.companyId), eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.agentId, binding.agentId)))
      .then(([run]) => {
        const pins = run?.contextSnapshot?.skillVersions;
        return Boolean(pins && typeof pins === "object" && !Array.isArray(pins)
          && context.skills.every(skill => skill.versionId && (pins as Record<string, unknown>)[skill.key] === skill.versionId));
      })
    : options.deferUntilStaged;
  const rehydrateContext = async (packages?: Map<number, AuthorizedSkillPackage>) => {
    const withInstructions = await rehydratePinnedInstructionAsset(db, binding, context);
    return rehydratePinnedSkillAssets(db, binding, withInstructions, undefined, packages);
  };
  let staged = pinned || options.remoteLaunch ? null : await rehydrateContext();
  return {
    described: staged ?? context,
    forStaging: async (packages?: Map<number, AuthorizedSkillPackage>) => packages
      ? rehydrateContext(packages)
      : (staged ??= await rehydrateContext()),
  };
}

export async function materializeSelectedSkills(runtimeConfig: Record<string, unknown>, entries: PaperclipSkillEntry[], omitLegacy: boolean) {
  const desiredKeys = resolvePaperclipDesiredSkillNames(runtimeConfig, entries).filter(
    (key) => !omitLegacy || key !== PAPERCLIP_OPERATIONAL_SKILL_KEY,
  );
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  return Promise.all(desiredKeys.sort().map(async (key) => {
    const entry = byKey.get(key);
    if (!entry) throw new Error(`assigned runtime skill is missing from the company library: ${key}`);
    if (entry.sourceStatus === "missing") throw new Error(entry.missingDetail ?? `assigned runtime skill source is missing: ${key}`);
    const bundle = preparedSkillBundle(entry) ?? await materializeSkillAsset(entry.source);
    return { key: entry.key, runtimeName: safeRelativePath(entry.runtimeName, `runtime name for ${key}`), versionId: entry.versionId ?? entry.currentVersionId ?? null, bundle };
  }));
}

export async function resolveNativeRuntimeMcpSnapshot(input: { db: Db; agent: Pick<RuntimeAgent, "id" | "companyId">; runId: string }) {
  const [effective, githubBotConnectionIds] = await Promise.all([
    toolAccessService(input.db).getEffectiveToolAssignmentsForAgent(input.agent.companyId, input.agent.id),
    // App access is optional runtime context. Keep usable assignments pinned, but
    // do not stop unrelated work because an assigned app needs attention.
    githubBotConnectionIdsForRun(input.db, input.agent.companyId, input.agent.id, input.runId),
  ]);
  const permitted = new Set([...effective.entries.filter((entry) => entry.effect === "include" && entry.connectionId).map((entry) => entry.connectionId!), ...effective.allowedTools.map((tool) => tool.connectionId)]);
  const hasGitHubConnection = effective.installedConnections.some((connection) => {
    const config = connection.config && typeof connection.config === "object"
      ? connection.config as Record<string, unknown>
      : {};
    const transportConfig = connection.transportConfig && typeof connection.transportConfig === "object"
      ? connection.transportConfig as Record<string, unknown>
      : {};
    return config.sourceTemplateKey === "github" || transportConfig.sourceTemplateKey === "github";
  });
  const hasVoiceConnection = effective.installedConnections.some(connection => connection.transport === "voice");
  const hasDiscordReader = effective.allowedTools.some(tool => tool.toolName === discordThreadEntry.toolName);
  const [runIdentity] = hasGitHubConnection || hasVoiceConnection || hasDiscordReader
    ? await input.db.select({ issueId: boundRunIssueIdSql(), responsibleUserId: heartbeatRuns.responsibleUserId, activeIdentityContextId: heartbeatRuns.activeIdentityContextId })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.id, input.runId),
        eq(heartbeatRuns.companyId, input.agent.companyId),
        eq(heartbeatRuns.agentId, input.agent.id),
      ))
      .limit(1)
    : [];
  // Broker runs pin the permitted tool catalog, not one person’s credential.
  // Selection happens at each operation and can change through steering.
  const [resolvedInstalledConnections, spekoTools] = await Promise.all([
    runIdentity?.activeIdentityContextId
      ? Promise.resolve(effective.installedConnections)
      : filterResolvedGitHubConnectionsForRun({
          db: input.db,
          companyId: input.agent.companyId,
          agentId: input.agent.id,
          responsibleUserId: runIdentity?.responsibleUserId ?? null,
          connections: effective.installedConnections,
        }),
    hasVoiceConnection
      ? spekoToolsForSession(input.db, { companyId: input.agent.companyId, agentId: input.agent.id, runId: input.runId, issueId: runIdentity?.issueId ?? null, identityContextId: runIdentity?.activeIdentityContextId })
      : Promise.resolve([]),
  ]);
  const discordConnectionIds = hasDiscordReader
    ? await discordConnectionsForRun(input.db, input.agent, input.runId, runIdentity ?? undefined, effective.allowedTools)
    : new Set<string>();
  const spekoConnectionIds = new Set(spekoTools.map(tool => tool.connectionId));
  const availableConnectionIds = new Set(resolvedInstalledConnections.filter((connection) =>
    permitted.has(connection.id)
    && connection.status === "active"
    && connection.enabled
    && (Boolean(runIdentity?.activeIdentityContextId) && (connection.config?.sourceTemplateKey === "github" || connection.transportConfig?.sourceTemplateKey === "github")
      || connection.credentialPolicy === "per_user"
      || connection.transport === "plugin"
      || !isToolConnectionAttentionHealth(connection.healthStatus))
    // Keep this transport list equal to buildPaperclipRuntimeMcpServers.
    && (["mcp_remote", "local_stdio", "plugin"].includes(connection.transport) || isBrowserUseConnection(connection) || restConnectorFor(connection) || githubBotConnectionIds.has(connection.id) || spekoConnectionIds.has(connection.id) || discordConnectionIds.has(connection.id))
  ).map((connection) => connection.id));
  const assignment = {
    version: 1,
    agentId: input.agent.id,
    connections: [...availableConnectionIds].sort(),
    tools: effective.allowedTools
      .filter((tool) => availableConnectionIds.has(tool.connectionId))
      .map((tool) => tool.id)
      .sort(),
  };
  const assignmentDigest = sha256(JSON.stringify(assignment));
  return { assignmentSetId: `sha256:${assignmentDigest}`, digest: assignmentDigest, bindingId: assignment.connections.length ? `native-mcp:${input.runId}` : null };
}

export async function buildNativeRuntimeContext(input: { appTools?: "live" | "disabled"; db: Db; agent: RuntimeAgent; runId: string; runtimeConfig: Record<string, unknown>; runtimeSkillEntries: PaperclipSkillEntry[]; instructionWorkingCopy?: { rootPath: string; entryPath: string; kind?: "agent_files" } }): Promise<NativeRuntimeContextSnapshot> {
  const preconfigured = input.runtimeConfig.homeMode === "preconfigured";
  const emptyMcpDigest = sha256("preconfigured");
  const [instructions, skills, mcp] = await Promise.all([
    measureRunPhase("runtime_context.instructions", () => materializeInstructionBundle(input.db, input.agent, input.instructionWorkingCopy?.kind === "agent_files")),
    measureRunPhase("runtime_context.skills", () => preconfigured ? [] : materializeSelectedSkills(input.runtimeConfig, input.runtimeSkillEntries, input.agent.adapterType === "paperclip_runner")),
    measureRunPhase("runtime_context.mcp", () => {
      if (preconfigured) return { assignmentSetId: `sha256:${emptyMcpDigest}`, digest: emptyMcpDigest, bindingId: null };
      if (!input.appTools) return resolveNativeRuntimeMcpSnapshot({ db: input.db, agent: input.agent, runId: input.runId });
      const assignmentSetId = input.appTools === "live" ? LIVE_APP_CONTRACT : NO_APP_CONTRACT;
      return { assignmentSetId, digest: sha256(assignmentSetId), bindingId: null };
    }),
  ]);
  const snapshot = {
    prompt: { revision: PAPERCLIP_EXECUTION_PROMPT_REVISION, text: PAPERCLIP_EXECUTION_PROMPT, digest: nativeRuntimePromptDigest() },
    instructions: { ...instructions, ...(input.instructionWorkingCopy ? { workingCopy: input.instructionWorkingCopy } : {}) },
    skills,
    mcp,
    ...(input.runtimeConfig.paperclipConnectionInstructions ? {
      connectionInstructions: input.runtimeConfig.paperclipConnectionInstructions as { text: string; digest: string },
    } : {}),
  };
  return parseNativeRuntimeContext({ ...snapshot, aggregateDigest: canonicalNativeRuntimeContextDigest(snapshot) });
}
