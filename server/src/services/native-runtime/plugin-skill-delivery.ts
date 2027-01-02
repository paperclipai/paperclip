import type { Db } from "@paperclipai/db";
import {
  parseEnvironmentTaskResult,
  type PluginEnvironmentTaskAssets,
  type PluginEnvironmentTaskOperation,
} from "@paperclipai/plugin-sdk";
import { mapWithConcurrency } from "../../lib/map-with-concurrency.js";
import {
  canonicalNativeRuntimeContextDigest,
  parseNativeRuntimeContext,
  type NativeRuntimeAssetReference,
  type NativeRuntimeContextSnapshot,
} from "../../vendor/paperclip-runner/index.js";
import { withSkillPackageReadScope } from "../skill-package-store.js";
import { prepareRuntimeContextSource } from "./runtime-context.js";
import { readLocalManifest } from "./runtime-skill-preservation.js";
import { stageMissingSkillPackages, type AuthorizedSkillPackage } from "./remote-skill-delivery.js";
import type { PrefetchedPluginAssetRun } from "./warm-plugin-skill-access.js";

type Prepare = Extract<PluginEnvironmentTaskOperation, { kind: "prepare" }>;
type DirectoryDescription = Awaited<ReturnType<typeof loadDirectory>>;
type SkillManifestFiles = Awaited<ReturnType<NonNullable<AuthorizedSkillPackage["files"]>>>;

const MAX_CACHED_FILE_DESCRIPTIONS = 256;
const directoryDescriptions = new Map<string, DirectoryDescription>();
const packageFileDescriptions = new Map<string, SkillManifestFiles>();
const authorizedTaskOffers = new Map<string, PluginEnvironmentTaskAssets>();

function rememberBounded<T>(cache: Map<string, T>, key: string, value: T): T {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_CACHED_FILE_DESCRIPTIONS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
  return value;
}

async function loadDirectory(bundle: NativeRuntimeAssetReference) {
  const { entries, expected } = await readLocalManifest(bundle);
  return { files: entries, rootPath: expected };
}

async function directory(bundle: NativeRuntimeAssetReference): Promise<DirectoryDescription> {
  const key = `${bundle.rootPath}:${bundle.digest}:${bundle.manifestDigest}:${bundle.fileCount}:${bundle.totalBytes}`;
  const cached = directoryDescriptions.get(key);
  if (cached) {
    return rememberBounded(directoryDescriptions, key, cached);
  }
  const loaded = await loadDirectory(bundle);
  return rememberBounded(directoryDescriptions, key, loaded);
}

async function describePackageFiles(
  item: AuthorizedSkillPackage,
  bundle: NativeRuntimeAssetReference,
): Promise<SkillManifestFiles> {
  if (!item.files) throw new Error("Missing authorized skill manifest");
  const key = `${item.reference.archiveSha256}:${item.reference.versionId}:${item.reference.digest}:${bundle.manifestDigest}:${item.reference.fileCount}:${item.reference.totalBytes}`;
  const cached = packageFileDescriptions.get(key);
  if (cached) {
    return rememberBounded(packageFileDescriptions, key, cached);
  }
  const loaded = await item.files();
  return rememberBounded(packageFileDescriptions, key, loaded);
}

function offerMatchesAuthorizedStaging(
  cached: PluginEnvironmentTaskAssets,
  staged: NativeRuntimeContextSnapshot,
  packages: ReadonlyMap<number, AuthorizedSkillPackage>,
): boolean {
  if (cached.skills.length !== staged.skills.length) return false;
  for (let index = 0; index < staged.skills.length; index += 1) {
    const cachedSkill = cached.skills[index]!;
    const item = packages.get(index);
    if (item) {
      if (!("package" in cachedSkill)) return false;
      const ref = cachedSkill.package;
      if (
        ref.versionId !== item.reference.versionId ||
        ref.digest !== item.reference.digest ||
        ref.archiveSha256 !== item.reference.archiveSha256
      ) {
        return false;
      }
    } else {
      if ("package" in cachedSkill) return false;
      if (cachedSkill.rootPath !== staged.skills[index]!.bundle.rootPath) return false;
    }
  }
  return true;
}

export type { PrefetchedPluginAssetRun };

/** Called only after the host has bound the worker, lease, run and project scope.
 * Keep the same requirements (and digest) on both calls. Only delivery changes. */
export async function preparePluginAssets(
  db: Db,
  binding: { companyId: string; runId: string; agentId: string },
  taskId: string,
  operation: Prepare,
  { version, deadline, cancellation, prefetchedRun }: {
    version?: 1 | 2;
    deadline: number;
    cancellation?: AbortSignal;
    prefetchedRun?: PrefetchedPluginAssetRun;
  },
  dispatch: (request: Prepare, remainingMs: number) => Promise<unknown>,
) {
  if (operation.requirements.identity.runId !== binding.runId) throw new Error("Plugin asset run mismatch");
  const context = parseNativeRuntimeContext(operation.requirements.runtimeContext);
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new Error("Task asset preparation timed out");
    return ms;
  };
  const expiry = AbortSignal.timeout(remaining());
  const signal = cancellation ? AbortSignal.any([cancellation, expiry]) : expiry;
  async function send(request: Prepare) {
    signal.throwIfAborted();
    return parseEnvironmentTaskResult(request, taskId, await dispatch(request, remaining()));
  }

  const offerKey =
    version === 1 || version === 2
      ? `${taskId}:${version}:${canonicalNativeRuntimeContextDigest(context)}`
      : null;

  // The read scope holds a lease on each temporary archive through the final
  // worker reply, without holding a storage I/O slot while the worker runs.
  return withSkillPackageReadScope(db, async () => {
    const packages = version === 1 || version === 2 ? new Map<number, AuthorizedSkillPackage>() : undefined;
    const cachedOffer = offerKey !== null ? authorizedTaskOffers.get(offerKey) : undefined;
    let staged: NativeRuntimeContextSnapshot;
    let initialAssets: PluginEnvironmentTaskAssets | null = null;
    let initialResult: Awaited<ReturnType<typeof send>> | null = null;

    if (packages && offerKey !== null && cachedOffer) {
      // Same-task warm turn: overlap the current-run skill access DB check with
      // the plugin prepare RPC, and fail closed before returning if access was revoked.
      const accessCheckPromise = (async () => {
        if (prefetchedRun !== undefined) {
          const { verifyCachedOfferSkillAccessFast } = await import("./warm-plugin-skill-access.js");
          const fastStaged = await verifyCachedOfferSkillAccessFast(
            db,
            binding,
            context,
            prefetchedRun,
            packages,
          );
          if (fastStaged !== null) return fastStaged;
          packages.clear();
        }
        const source = await prepareRuntimeContextSource(db, binding, context, {
          deferUntilStaged: false,
          remoteLaunch: true,
        });
        return source.forStaging(packages);
      })();
      const [accessSettled, sendSettled] = await Promise.allSettled([
        accessCheckPromise,
        send({ ...operation, assets: cachedOffer }),
      ]);
      if (accessSettled.status === "rejected") {
        authorizedTaskOffers.delete(offerKey);
        throw accessSettled.reason;
      }
      staged = accessSettled.value;
      if (offerMatchesAuthorizedStaging(cachedOffer, staged, packages)) {
        if (sendSettled.status === "rejected") throw sendSettled.reason;
        if (sendSettled.value.kind !== "missing_skill_packages") {
          rememberBounded(authorizedTaskOffers, offerKey, cachedOffer);
          return sendSettled.value;
        }
        initialAssets =
          cachedOffer.version === 1
            ? { ...cachedOffer, skills: [...cachedOffer.skills] }
            : { ...cachedOffer, skills: [...cachedOffer.skills] };
        initialResult = sendSettled.value;
      } else {
        authorizedTaskOffers.delete(offerKey);
      }
    } else {
      const source = await prepareRuntimeContextSource(db, binding, context, {
        deferUntilStaged: false,
        remoteLaunch: true,
      });
      staged = await source.forStaging(packages);
    }

    if (!packages) {
      if (staged.instructions.bundle.rootPath !== context.instructions.bundle.rootPath ||
          staged.skills.some((skill, index) => skill.bundle.rootPath !== context.skills[index]!.bundle.rootPath)) {
        throw new Error("Pinned plugin asset root changed");
      }
      return send(operation);
    }

    let assets: PluginEnvironmentTaskAssets;
    let result: Awaited<ReturnType<typeof send>>;
    if (initialAssets && initialResult) {
      assets = initialAssets;
      result = initialResult;
    } else {
      const instructions = await directory(staged.instructions.bundle);
      const offer = <T>(describe: (item: AuthorizedSkillPackage, bundle: NativeRuntimeAssetReference) => Promise<T>) =>
        mapWithConcurrency(staged.skills, 8, async ({ bundle }, index) => {
          const item = packages.get(index);
          return item ? describe(item, bundle) : directory(bundle);
        });
      assets = version === 2
        ? { version, instructions, skills: await offer(async item => ({ package: item.reference })) }
        : { version: 1, instructions, skills: await offer(async (item, bundle) => ({
          files: await describePackageFiles(item, bundle),
          package: item.reference,
        })) };
      result = await send({ ...operation, assets });
      if (result.kind !== "missing_skill_packages") {
        if (offerKey !== null) rememberBounded(authorizedTaskOffers, offerKey, assets);
        return result;
      }
    }

    const archives: Array<{ archiveSha256: string; path: string }> = [];
    await stageMissingSkillPackages(packages, result.missing,
      async jobs => { await mapWithConcurrency(jobs, 8, job => job()); },
      async (archiveSha256, path) => { archives.push({ archiveSha256, path }); }, signal);
    // The shared transport recovers unavailable archives from the pinned version.
    // Its recovery callback replaces the source bundle and drops the offer.
    const requested = new Map<string, AuthorizedSkillPackage>();
    for (const index of result.missing) {
      const item = packages.get(index);
      if (item) requested.set(item.reference.archiveSha256, item);
      else assets.skills[index] = await loadDirectory(staged.skills[index]!.bundle);
    }
    if (assets.version === 1) {
      const delivered = await send({ ...operation, assets: { ...assets, archives } });
      if (offerKey !== null && delivered.kind !== "missing_skill_packages") {
        rememberBounded(authorizedTaskOffers, offerKey, assets);
      }
      return delivered;
    }
    // Read manifests after releasing the archive I/O slots. The read scope
    // still owns the temporary files until the worker's final reply.
    const deliveries = await mapWithConcurrency(archives, 8, async archive => {
      const load = requested.get(archive.archiveSha256)?.archiveFiles;
      if (!load) throw new Error("Missing authorized archive manifest");
      return { ...archive, files: await load() };
    });
    const delivered = await send({ ...operation, assets: { ...assets, archives: deliveries } });
    if (offerKey !== null && delivered.kind !== "missing_skill_packages") {
      rememberBounded(authorizedTaskOffers, offerKey, assets);
    }
    return delivered;
  }, signal);
}
