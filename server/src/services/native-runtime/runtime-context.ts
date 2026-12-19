import { LIVE_APP_CONTRACT, NO_APP_CONTRACT } from "./app-tool-contract.js";
import { skillPackageRuntime } from "../skill-package-runtime.js";
import { skillPackageStore, withSkillPackageReadScope, type StoredSkillVersion } from "../skill-package-store.js";
import { skillAccessService } from "../skill-access.js";
import { withRuntimeAssetUse, removeRuntimeAssetTree } from "./runtime-asset-retention.js";
import {
  cachedSkillAsset,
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
import type { FileManifestEntry } from "../file-manifest-cache.js";
import { measureRunPhase } from "../execution-preparation-timing.js";
import { spekoToolsForSession } from "../voice/speko-agent-tools.js";
import { githubBotConnectionIdsForRun } from "../chat-github-tools.js";
import { boundRunIssueIdSql } from "../run-task-binding.js";
import { isBrowserUseConnection } from "../browser-use-client.js";
import { restConnectorFor } from "../connectors/rest-registry.js";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { and, desc, eq, inArray } from "drizzle-orm";
import { agentFileRoots, agentInstructionRevisions, agents, companySkills, heartbeatRuns, type Db } from "@paperclipai/db";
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
import { agentInstructionsService, agentInstructionsBundleMode } from "../agent-instructions.js";
import { agentInstructionRevisionService } from "../agent-instruction-revisions.js";
import { readDurableAgentFileBytes, resolveDurableAgentFileEntry } from "../agent-file-durability.js";
import { getStorageService } from "../../storage/index.js";
import { toolAccessService } from "../tool-access.js";
import { filterResolvedGitHubConnectionsForRun } from "../git-credentials.js";
import { rehydratePreservedRuntimeSkill } from "./runtime-skill-preservation.js";

const MAX_ASSET_FILES = 10_000;
const MAX_ASSET_BYTES = 64 * 1024 * 1024;
const MAX_ASSET_IO_CONCURRENCY = 16;
type RuntimeAgent = { id: string; companyId: string; name: string; adapterType?: string | null; adapterConfig: unknown };
type AssetFile = { path: string; content: Buffer; mode: number };
type MaterializedAssetResult = {
  bundle: NativeRuntimeAssetReference;
  bundleSnapshot: TreeSnapshot | null;
  manifestSignature: string | null;
};

const inflightSkillAssets = new Map<string, Promise<NativeRuntimeAssetReference>>();
const DURABLE_INSTRUCTION_BUNDLE_SCHEMA = "paperclip.runtime-instruction-bundle.v1";
const persistedInstructionBundles = new Set<string>();

function sharedInstructionBundleStorage() {
  try {
    const service = getStorageService();
    return service.provider === "s3" ? service : null;
  } catch {
    return null;
  }
}

function durableInstructionBundleObjectKey(companyId: string, digest: string) {
  return `${companyId}/runtime-instruction-bundles/${digest}.json`;
}

async function persistDurableInstructionBundle(
  companyId: string,
  bundle: NativeRuntimeAssetReference,
  files: readonly AssetFile[],
): Promise<void> {
  const storage = sharedInstructionBundleStorage();
  if (!storage) return;
  const cacheKey = `${companyId}:${bundle.digest}`;
  if (persistedInstructionBundles.has(cacheKey)) return;
  const objectKey = durableInstructionBundleObjectKey(companyId, bundle.digest);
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
  await storage.putFile({
    companyId,
    namespace: "runtime-instruction-bundles",
    objectKey,
    originalFilename: `${bundle.digest}.json`,
    contentType: "application/json",
    body: payload,
  });
  if (persistedInstructionBundles.size >= 1024) {
    persistedInstructionBundles.delete(persistedInstructionBundles.keys().next().value!);
  }
  persistedInstructionBundles.add(cacheKey);
}

async function readDurableInstructionBundleFiles(
  companyId: string,
  pinned: NativeRuntimeAssetReference,
): Promise<AssetFile[] | null> {
  const storage = sharedInstructionBundleStorage();
  if (!storage) return null;
  try {
    const objectKey = durableInstructionBundleObjectKey(companyId, pinned.digest);
    const object = await storage.getObject(companyId, objectKey);
    const chunks: Buffer[] = [];
    let readBytes = 0;
    const maxEncodedBytes = Math.ceil((MAX_ASSET_BYTES * 4) / 3) + 1024 * 1024;
    for await (const chunk of object.stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      readBytes += buffer.byteLength;
      if (readBytes > maxEncodedBytes) return null;
      chunks.push(buffer);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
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
    const files: AssetFile[] = [];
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
        path: safeRelativePath((entry as { path: string }).path, "instruction path"),
        content: Buffer.from((entry as { contentBase64: string }).contentBase64, "base64"),
        mode,
      });
    }
    return files;
  } catch {
    return null;
  }
}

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
const safeRelativePath = (value: string, label: string) => {
  const normalized = value.replaceAll("\\", "/");
  if (!normalized || normalized.includes("\0") || normalized.startsWith("/") || normalized.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`${label} must stay within its bundle root`);
  }
  return normalized;
};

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

async function makeDirectoriesReadOnly(directory: string): Promise<void> {
  const entries = await withAssetIoSlot(() => fs.readdir(directory, { withFileTypes: true }));
  await awaitAllSettledOrThrow(
    entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => makeDirectoriesReadOnly(path.join(directory, entry.name))),
  );
  await withAssetIoSlot(() => fs.chmod(directory, 0o555));
}

async function verifyMaterializedAsset(
  rootPath: string,
  expected: readonly FileManifestEntry[],
): Promise<TreeSnapshot> {
  const snapshot = await measureRunPhase("runtime_context.asset_read", () => verifyAndCaptureTreeSnapshot(rootPath, expected));
  if (!snapshot) {
    throw new Error("runtime context asset digest mismatch");
  }
  return snapshot;
}

type SkillProjection = Awaited<ReturnType<ReturnType<typeof skillPackageRuntime>["prepare"]>>;

function matchLegacyUmask<T extends { mode: number }>(files: T[], digest: string) {
  const groupAndOtherBits = 0o055;
  for (let mask = groupAndOtherBits; mask; mask = (mask - 1) & groupAndOtherBits) {
    const candidate = files.map(file => ({ ...file, mode: file.mode & ~mask }));
    if (sha256(JSON.stringify(candidate)) === digest) return candidate;
  }
  throw new Error("Recovered skill projection does not match its admitted digest");
}

async function materializeAssetInternal(files: AssetFile[] | SkillProjection, admitted?: NativeRuntimeAssetReference): Promise<MaterializedAssetResult> {
  const { manifestFiles, expectedManifest, totalBytes, assetDigest, manifestText, manifestDigest, legacyModes } = await measureRunPhase("runtime_context.asset_manifest", () => {
    // A package already has verified sizes, executable bits and file digests.
    // Preserve the exact v1 field order for existing run and Runner receipts.
    let manifestFiles = (Array.isArray(files)
      ? files.map(file => ({ path: safeRelativePath(file.path, "runtime context path"), sha256: sha256(file.content), mode: file.mode & 0o555, size: file.content.byteLength }))
      : files.files.map(file => ({ path: safeRelativePath(file.path, "runtime context path"), sha256: file.sha256, mode: file.executable ? 0o555 : 0o444, size: file.size }))
    ).sort((a, b) => a.path.localeCompare(b.path));
    if (new Set(manifestFiles.map(file => file.path)).size !== manifestFiles.length) throw new Error("Duplicate runtime context path");
    const totalBytes = manifestFiles.reduce((sum, file) => sum + file.size, 0);
    if (!manifestFiles.length || manifestFiles.length > MAX_ASSET_FILES || totalBytes > MAX_ASSET_BYTES) throw new Error("runtime context bundle is empty or exceeds its bound");
    const currentDigest = sha256(JSON.stringify(manifestFiles));
    const legacyModes = admitted !== undefined && admitted.digest !== currentDigest;
    if (legacyModes) manifestFiles = matchLegacyUmask(manifestFiles, admitted.digest);
    const assetDigest = admitted?.digest ?? currentDigest;
    const expectedManifest: FileManifestEntry[] = manifestFiles.map((file) => ({ ...file, executable: Boolean(file.mode & 0o111) }));
    const manifestText = `${JSON.stringify({ schema: "paperclip.runtime-asset-manifest.v1", digest: assetDigest, fileCount: manifestFiles.length, totalBytes, files: manifestFiles })}\n`;
    const manifestDigest = sha256(manifestText);
    if (admitted && (manifestDigest !== admitted.manifestDigest || manifestFiles.length !== admitted.fileCount || totalBytes !== admitted.totalBytes)) {
      throw new Error("Recovered skill projection does not match its admitted digest");
    }
    return { manifestFiles, expectedManifest, totalBytes, assetDigest, manifestText, manifestDigest, legacyModes };
  });
  const result = await withRuntimeAssetUse(assetDigest, async function publishOrReuse(locked): Promise<MaterializedAssetResult> {
    const cached = await verifyCachedPublishedAsset(assetDigest, manifestDigest);
    if (cached) {
      return {
        bundle: cached.bundle,
        bundleSnapshot: cached.bundleSnapshot,
        manifestSignature: cached.manifestSignature,
      };
    }
    const assetsRoot = path.join(resolvePaperclipInstanceRoot(), "runtime-context-assets");
    const rootPath = path.join(assetsRoot, "bundles", assetDigest);
    const manifestPath = path.join(assetsRoot, "manifests", `${assetDigest}.json`);
    const [existingManifestSignature, rootStat] = await Promise.all([
      measureRunPhase("runtime_context.asset_cache", () => verifyAndCaptureManifestSignature(manifestPath, manifestDigest)),
      fs.stat(rootPath).catch(() => null),
    ]);
    const rootExists = rootStat?.isDirectory();
    if (existingManifestSignature !== null && rootExists) {
      const bundleSnapshot = await verifyAndCaptureTreeSnapshot(rootPath, expectedManifest);
      if (bundleSnapshot) {
        const bundle: NativeRuntimeAssetReference = {
          schema: NATIVE_RUNTIME_ASSET_SCHEMA,
          digest: assetDigest,
          manifestDigest,
          rootPath,
          fileCount: manifestFiles.length,
          totalBytes,
        };
        return { bundle, bundleSnapshot, manifestSignature: null };
      }
    }
    if (!locked) return withRuntimeAssetUse(assetDigest, publishOrReuse, true);
    forgetPublishedAsset(assetDigest, manifestDigest);
    // The caller supplied the exact authoritative bytes for this digest. A missing
    // or damaged disposable copy can be rebuilt under the publication/GC lock.
    if (rootExists) await removeRuntimeAssetTree(rootPath);
    let bundleSnapshot: TreeSnapshot | null = null;
    await measureRunPhase("runtime_context.asset_materialize", async () => {
      const stagingRoot = path.join(assetsRoot, ".staging", randomUUID());
      try {
        const setup = await Promise.allSettled([
          fs.mkdir(stagingRoot, { recursive: true, mode: 0o700 }),
          fs.mkdir(path.dirname(manifestPath), { recursive: true, mode: 0o700 }),
          fs.rm(manifestPath, { force: true }),
        ]);
        for (const step of setup) if (step.status === "rejected") throw step.reason;
        if (Array.isArray(files)) {
          const parentDirs = new Set<string>();
          for (const file of files) {
            const dir = path.dirname(path.join(stagingRoot, file.path));
            if (dir !== stagingRoot) parentDirs.add(dir);
          }
          await awaitAllSettledOrThrow([...parentDirs].map((dir) =>
            withAssetIoSlot(() => fs.mkdir(dir, { recursive: true, mode: 0o700 })),
          ));
          await awaitAllSettledOrThrow(files.map((file) =>
            withAssetIoSlot(async () => {
              const target = path.join(stagingRoot, file.path);
              await fs.writeFile(target, file.content, { mode: file.mode & 0o555 });
              await fs.chmod(target, file.mode & 0o555);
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
        let publishedRoot = false;
        await fs.rename(stagingRoot, rootPath).then(() => {
          publishedRoot = true;
        }).catch(async (error: NodeJS.ErrnoException) => {
          // Concurrent publishers can surface EACCES on macOS when the winning
          // destination has already been made read-only. Treat that as a race only
          // when the content-addressed destination now exists; a genuine permission
          // failure with no published destination must still fail loudly.
          const publishedByPeer = (await fs.stat(rootPath).catch(() => null))?.isDirectory() === true;
          if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY" && !publishedByPeer) throw error;
          await fs.rm(stagingRoot, { recursive: true, force: true });
        });
        // Publish the writable staging directory first. Renaming a read-only
        // directory can fail with EACCES on macOS even when both parents are owned
        // and writable. Files are already immutable; directories become immutable
        // immediately after this process wins publication.
        const [tree, index] = await Promise.allSettled([
          (async () => {
            if (publishedRoot) await makeDirectoriesReadOnly(rootPath);
            return measureRunPhase("runtime_context.asset_verify", () => verifyMaterializedAsset(rootPath, expectedManifest),
              { fileCount: manifestFiles.length, bytes: totalBytes });
          })(),
          fs.writeFile(manifestPath, manifestText, { flag: "wx", mode: 0o400 }),
        ]);
        if (tree.status === "rejected") throw tree.reason;
        if (index.status === "rejected" && (index.reason as NodeJS.ErrnoException).code !== "EEXIST") throw index.reason;
        if (index.status === "rejected" && !await verifyAndCaptureManifestSignature(manifestPath, manifestDigest)) {
          throw new Error(`runtime context manifest race mismatch: ${assetDigest}`);
        }
        bundleSnapshot = tree.value;
      } catch (error) {
        await fs.rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    }, { fileCount: manifestFiles.length, bytes: totalBytes });
    const bundle: NativeRuntimeAssetReference = {
      schema: NATIVE_RUNTIME_ASSET_SCHEMA,
      digest: assetDigest,
      manifestDigest,
      rootPath,
      fileCount: manifestFiles.length,
      totalBytes,
    };
    return { bundle, bundleSnapshot, manifestSignature: null };
  });
  if (result.bundleSnapshot && !result.manifestSignature) {
    const manifestPath = path.join(resolvePaperclipInstanceRoot(), "runtime-context-assets", "manifests", `${assetDigest}.json`);
    const manifestSignature = await verifyAndCaptureManifestSignature(manifestPath, manifestDigest);
    if (manifestSignature) {
      rememberPublishedAsset(result.bundle, result.bundleSnapshot, manifestSignature);
      return { ...result, manifestSignature };
    }
  }
  return result;
}

export async function materializeAsset(files: AssetFile[]): Promise<NativeRuntimeAssetReference> {
  return (await materializeAssetInternal(files)).bundle;
}

async function materializeSkillVersion(db: Db, version: StoredSkillVersion, markdown?: string, admitted?: NativeRuntimeAssetReference) {
  const projection = await skillPackageRuntime(db).prepare(version, markdown);
  return (await materializeAssetInternal(projection, admitted)).bundle;
}

export async function publishSkillVersion(db: Db, version: StoredSkillVersion, markdown?: string): Promise<{ source: string }> {
  return preparedSkillSource(await materializeSkillVersion(db, version, markdown));
}

async function materializeInstructionBundle(db: Db, agent: RuntimeAgent, agentFiles = false) {
  if (agentFiles) {
    const current = await agentInstructionRevisionService(db).readCommittedForRuntime({ companyId: agent.companyId, agentId: agent.id });
    if (!current) throw new Error("Configured instruction entry is missing");
    const entryPath = safeRelativePath(current.revision.entryFile, "instruction entry path");
    const files = [{ path: entryPath, content: Buffer.from(current.content, "utf8"), mode: 0o444 }];
    const bundle = await materializeAsset(files);
    await persistDurableInstructionBundle(agent.companyId, bundle, files).catch(() => undefined);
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
  const bundle = await materializeAsset(files);
  await persistDurableInstructionBundle(agent.companyId, bundle, files).catch(() => undefined);
  return { entryPath, bundle };
}

async function materializeSkillAsset(source: string) {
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
  const preservedFiles = await readDurableInstructionBundleFiles(binding.companyId, pinned);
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
    const rows = await skillPackageStore(db).prefetch(binding.companyId, ids);
    const versions = new Map(rows.map(row => [row.id, row]));
    if (ids.some(id => !versions.has(id))) throw new Error("Pinned skill version is unavailable for recovery");
    const markdown = new Map<string, string>();
    if (rows.length) {
      const owners = [...new Set(rows.map(row => row.companySkillId))];
      const visible = await db.select({ id: companySkills.id, markdown: companySkills.markdown }).from(companySkills).where(and(
        eq(companySkills.companyId, binding.companyId), inArray(companySkills.id, owners),
        await skillAccessService(db, actor).condition(binding.companyId)));
      if (visible.length !== owners.length) throw new Error("Pinned skill is unavailable for recovery");
      for (const skill of visible) markdown.set(skill.id, skill.markdown);
    }
    const skills = await Promise.all(context.skills.map(async skill => {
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
      const bundle = await materializeSkillVersion(db, version, markdown.get(version.companySkillId), skill.bundle);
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
  options: { deferUntilStaged: boolean },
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
  const rehydrateContext = async () => {
    const withInstructions = await rehydratePinnedInstructionAsset(db, binding, context);
    return rehydratePinnedSkillAssets(db, binding, withInstructions);
  };
  let staged = pinned ? null : await rehydrateContext();
  return {
    described: staged ?? context,
    forStaging: async () => (staged ??= await rehydrateContext()),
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
  const [runIdentity] = hasGitHubConnection || hasVoiceConnection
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
    && (["mcp_remote", "local_stdio", "plugin"].includes(connection.transport) || isBrowserUseConnection(connection) || restConnectorFor(connection) || githubBotConnectionIds.has(connection.id) || spekoConnectionIds.has(connection.id))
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
