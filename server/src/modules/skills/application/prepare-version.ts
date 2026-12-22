import type { CompanySkillVersionFileInventoryEntry as File } from "@paperclipai/shared";
import type { FileMapping } from "../domain/publication.js";

type Manifest = { files: Pick<File, "path" | "kind" | "encoding">[] };
type PackageStore<M extends Manifest> = {
  preparePackage(companyId: string, files: File[], migrateLegacy: boolean, signal?: AbortSignal):
    Promise<{ id: string; verifiedManifest?: M }>;
  verifyDurable(companyId: string, id: string, signal?: AbortSignal): Promise<boolean>;
  manifest(companyId: string, id: string, signal?: AbortSignal): Promise<M>;
};

export type PreparedSkillContent<M extends Manifest> = {
  manifest?: M;
  files: File[];
  packageSnapshotId: string | null;
  packageFileMap: FileMapping[] | null;
  implicitFileMap?: FileMapping[] | null;
};

export async function prepareVersion<M extends Manifest>(
  store: PackageStore<M> | null, companyId: string, files: File[],
  fileMap: (entries: Pick<File, "path" | "kind" | "encoding">[]) => FileMapping[],
  signal?: AbortSignal,
): Promise<PreparedSkillContent<M> | null> {
  signal?.throwIfAborted();
  if (!store) return { files, packageSnapshotId: null, packageFileMap: null };
  const { id, verifiedManifest } = await store.preparePackage(companyId, files, false, signal);
  if (!verifiedManifest && !await store.verifyDurable(companyId, id, signal)) return null;
  const manifest = verifiedManifest ?? await store.manifest(companyId, id, signal);
  return { files, manifest, packageSnapshotId: id, packageFileMap: fileMap(files),
    implicitFileMap: fileMap(manifest.files) };
}
