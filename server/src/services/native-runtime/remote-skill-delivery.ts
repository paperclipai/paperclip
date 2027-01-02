import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import type { Db } from "@paperclipai/db";
import type { NativeRuntimeAssetReference, RuntimeSkillDelivery, RuntimeSkillPackage } from "../../vendor/paperclip-runner/index.js";
import { skillPackageStore, type StoredSkillVersion } from "../skill-package-store.js";
import { fullSkillArchive } from "../skill-runtime-receipt.js";
import { repositoryPolicyPath } from "../skill-repository-package.js";

type Upload = NonNullable<RuntimeSkillDelivery["uploads"]>[number];
export type AuthorizedSkillPackage = {
  reference: RuntimeSkillPackage;
  files?: () => Promise<Array<{ path: string; sha256: string; size: number; mode: number }>>;
  archiveFiles?: AuthorizedSkillPackage["files"];
  recover?: () => Promise<void>;
  stage: (consume: (archive: string, signal?: AbortSignal) => Promise<void>) => Promise<void>;
};

// Called inside the existing run/actor/version read scope. Do not delegate
// authorization or allow a Runner to name a package, company or storage key.
export async function authorizedSkillPackage(
  db: Db, version: StoredSkillVersion, index: number, bundle: NativeRuntimeAssetReference,
): Promise<AuthorizedSkillPackage | null> {
  const id = version.repositorySnapshotId ?? version.packageSnapshotId;
  if (!id) return null;
  const store = skillPackageStore(db);
  const { storage } = await store.descriptor(version.companyId, id);
  if (!storage) return null;
  const receipt = version.runtimeReceipt;
  if (receipt && !receipt.archive) return null;
  const projection: Pick<RuntimeSkillPackage, "wrapper" | "policy"> = {};
  if (version.repositorySnapshotId) {
    if (version.repositoryWrapper == null || !version.repositorySkillPath) return null;
    projection.wrapper = version.repositoryWrapper;
    if (receipt) {
      if (receipt.policy) projection.policy = receipt.policy;
    } else {
      const policy = repositoryPolicyPath(version.repositorySkillPath);
      if ((await store.manifest(version.companyId, id)).files.some(file => file.path === policy)) projection.policy = policy;
    }
  } else if (!receipt && version.packageFileMap &&
      !fullSkillArchive(await store.manifest(version.companyId, id), version.packageFileMap)) return null;
  const { archiveSha256, archiveBytes } = storage;
  const { digest, fileCount, totalBytes } = bundle;
  return {
    reference: { index, versionId: version.id, digest, fileCount, totalBytes, archiveSha256, archiveBytes, ...projection },
    // Only authorized whole archives reach this point. A v2 miss carries
    // the shared tree once, independent of the entrypoint projections.
    archiveFiles: async () => (await store.manifest(version.companyId, id)).files.map(file => ({
      path: file.path, sha256: file.sha256, size: file.size, mode: file.executable ? 0o555 : 0o444,
    })),
    stage: consume => store.withArchive(version.companyId, id, consume),
  };
}

export type RemoteSkillDelivery = {
  binary: string;
  workspace: string;
  packages: Map<number, AuthorizedSkillPackage>;
};

export async function deliverSkillPackages(
  delivery: RemoteSkillDelivery,
  filesystemRoot: string,
  runner: CommandManagedRuntimeRunner,
  stageFile: (asset: { sourcePath: string; targetPath: string; mode: number; signal?: AbortSignal }) => Promise<void>,
  stageBatch: (jobs: Array<() => Promise<void>>) => Promise<void>,
): Promise<void> {
  const { binary, workspace, packages } = delivery;
  if (!packages.size) return;
  const request: RuntimeSkillDelivery = {
    schema: "paperclip.runtime-skill-packages.v1", workspace, filesystemRoot,
    packages: [...packages.values()].map(({ reference }) => reference),
  };
  async function exchange(payload: RuntimeSkillDelivery): Promise<number[]> {
    const result = await runner.execute({ command: binary, args: ["runtime-skill-packages"],
      stdin: JSON.stringify(payload), bypassSession: true, timeoutMs: 300_000 });
    if (result.exitCode !== 0 || result.timedOut) throw new Error("runner_skill_delivery_failed");
    let missing: unknown;
    try { missing = JSON.parse(result.stdout)?.missing; }
    catch { throw new Error("runner_skill_delivery_invalid_response"); }
    if (!Array.isArray(missing) || missing.length > packages.size || new Set(missing).size !== missing.length
      || missing.some(index => !Number.isSafeInteger(index) || !packages.has(index))) {
      throw new Error("runner_skill_delivery_invalid_response");
    }
    return missing;
  }

  const missing = await exchange(request);
  if (!missing.length) return;
  const uploads: Upload[] = [];
  try {
    await stageMissingSkillPackages(packages, missing, stageBatch, async (archiveSha256, sourcePath, signal) => {
      const id = randomUUID();
      uploads.push({ archiveSha256, id });
      await stageFile({ sourcePath, signal, targetPath: posix.join(filesystemRoot, "context", "skill-uploads", id), mode: 0o600 });
    });
    if (!uploads.length) return;
    const requested = missing.flatMap(index => packages.has(index) ? [packages.get(index)!.reference] : []);
    const outstanding = await exchange({ ...request, packages: requested, uploads });
    if (outstanding.length) throw new Error("runner_skill_delivery_incomplete");
  } catch (error) {
    // Release unused or interrupted uploads from this request.
    await exchange({ ...request, packages: [], discard: uploads.map(item => item.id) }).catch(() => {});
    throw error;
  }
}

/** Only the authorized selection can supply bytes or recover a missing package. */
export async function stageMissingSkillPackages(
  packages: Map<number, AuthorizedSkillPackage>,
  missing: number[],
  stageBatch: (jobs: Array<() => Promise<void>>) => Promise<void>,
  stage: (sha256: string, sourcePath: string, signal?: AbortSignal) => Promise<void>,
  cancellation?: AbortSignal,
) {
  const groups = new Map<string, AuthorizedSkillPackage[]>();
  for (const index of missing) {
    const item = packages.get(index)!;
    const hash = item.reference.archiveSha256;
    const group = groups.get(hash) ?? [];
    group.push(item);
    groups.set(hash, group);
  }
  await stageBatch([...groups].map(([archiveSha256, group]) => async () => {
    cancellation?.throwIfAborted();
    let transferring = false;
    try {
      await group[0]!.stage(async (sourcePath, signal) => {
        transferring = true;
        await stage(archiveSha256, sourcePath, signal);
      });
    } catch (error) {
      // Only acquisition failures can use the pinned directory recovery path.
      if (transferring) throw error;
      for (const item of group) {
        cancellation?.throwIfAborted();
        if (!item.recover) throw error;
        await item.recover();
        packages.delete(item.reference.index);
      }
    }
  }));
}
