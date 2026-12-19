import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import type { Db } from "@paperclipai/db";
import type { NativeRuntimeAssetReference, RuntimeSkillDelivery, RuntimeSkillPackage } from "../../vendor/paperclip-runner/index.js";
import { skillPackageStore, type StoredSkillVersion } from "../skill-package-store.js";
import { repositoryPolicyPath } from "../skill-repository-package.js";

type Upload = NonNullable<RuntimeSkillDelivery["uploads"]>[number];
export type AuthorizedSkillPackage = {
  reference: RuntimeSkillPackage;
  projection: Upload["projections"][number];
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
  const projection: AuthorizedSkillPackage["projection"] = { index };
  if (version.repositorySnapshotId) {
    if (version.repositoryWrapper == null || !version.repositorySkillPath) return null;
    projection.wrapper = version.repositoryWrapper;
    const policy = repositoryPolicyPath(version.repositorySkillPath);
    if ((await store.manifest(version.companyId, id)).files.some(file => file.path === policy)) projection.policy = policy;
  } else if (version.packageFileMap) {
    // A projection over a subset must never disclose its sibling files.
    const { files } = await store.manifest(version.companyId, id);
    const paths = new Set(version.packageFileMap.map(file => file.path));
    if (version.packageFileMap.length !== files.length || paths.size !== files.length
      || version.packageFileMap.some(file => file.path !== file.sourcePath)
      || files.some(file => !paths.has(file.path))) return null;
  }
  const { archiveSha256, archiveBytes } = storage;
  const { digest, fileCount, totalBytes } = bundle;
  return {
    reference: { index, versionId: version.id, digest, fileCount, totalBytes, archiveSha256, archiveBytes },
    projection,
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
  const uploads = new Map<string, { upload: Upload; stage: AuthorizedSkillPackage["stage"] }>();
  for (const index of missing) {
    const { reference: { archiveSha256 }, projection, stage } = packages.get(index)!;
    const item = uploads.get(archiveSha256) ?? { upload: { archiveSha256, id: randomUUID(), projections: [] }, stage };
    item.upload.projections.push(projection);
    uploads.set(archiveSha256, item);
  }
  try {
    await stageBatch([...uploads.values()].map(({ stage, upload }) => () =>
      stage((sourcePath, signal) => stageFile({ sourcePath, signal,
        targetPath: posix.join(filesystemRoot, "context", "skill-uploads", upload.id), mode: 0o600 }))));
    const outstanding = await exchange({ ...request, uploads: [...uploads.values()].map(item => item.upload) });
    if (outstanding.length) throw new Error("runner_skill_delivery_incomplete");
  } catch (error) {
    // The receiver unlinks each transfer before decoding. Release any other
    // staged archives from this attempt without touching concurrent uploads.
    await exchange({ ...request, packages: [], discard: [...uploads.values()].map(item => item.upload.id) }).catch(() => {});
    throw error;
  }
}
