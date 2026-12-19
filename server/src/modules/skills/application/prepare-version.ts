import type { CompanySkillVersionFileInventoryEntry as File } from "@paperclipai/shared";
import type { FileMapping } from "../domain/publication.js";

type Manifest = { files: Pick<File, "path" | "kind" | "encoding">[] };
type PackageStore = {
  preparePackage(companyId: string, files: File[], migrateLegacy: boolean, signal?: AbortSignal):
    Promise<{ id: string; verifiedManifest?: Manifest }>;
  verifyDurable(companyId: string, id: string, signal?: AbortSignal): Promise<boolean>;
  manifest(companyId: string, id: string, signal?: AbortSignal): Promise<Manifest>;
};

export type PreparedSkillContent = {
  files: File[];
  packageSnapshotId: string | null;
  packageFileMap: FileMapping[] | null;
  implicitFileMap?: FileMapping[] | null;
};

export async function prepareVersion(
  store: PackageStore | null, companyId: string, files: File[],
  fileMap: (entries: Pick<File, "path" | "kind" | "encoding">[]) => FileMapping[],
  signal?: AbortSignal,
): Promise<PreparedSkillContent | null> {
  signal?.throwIfAborted();
  if (!store) return { files, packageSnapshotId: null, packageFileMap: null };
  const { id, verifiedManifest } = await store.preparePackage(companyId, files, false, signal);
  if (!verifiedManifest && !await store.verifyDurable(companyId, id, signal)) return null;
  return { files, packageSnapshotId: id, packageFileMap: fileMap(files),
    implicitFileMap: fileMap((verifiedManifest ?? await store.manifest(companyId, id, signal)).files) };
}
