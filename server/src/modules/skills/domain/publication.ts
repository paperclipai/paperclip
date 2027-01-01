import type { CompanySkillFileInventoryEntry } from "@paperclipai/shared";

export type FileMapping = CompanySkillFileInventoryEntry & { sourcePath: string; encoding?: "utf8" | "base64" };

// The archive identifies bytes and modes. A version also selects paths and
// encodings within it. Older whole-package versions have an implicit mapping.
export function fileMapIdentity(files: FileMapping[] | null | undefined) {
  return JSON.stringify(files?.map(({ path, sourcePath, kind, encoding = "utf8" }) =>
    ({ path, sourcePath, kind, encoding })).sort((a, b) => a.path.localeCompare(b.path)));
}
