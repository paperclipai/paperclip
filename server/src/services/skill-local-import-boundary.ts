import { promises as fs } from "node:fs";
import path from "node:path";
import { unprocessable } from "../errors.js";

function contains(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

/** Package caches have package-level provenance, not local-import authority. */
export async function assertLocalImportOutsideSkillPackageCache(sourceRealPath: string, managedSkillsRoot: string) {
  // Bundles are shared across installations. Neither a broad workspace nor a
  // symlink into a retired cache may grant local access to another source.
  const instance = path.dirname(path.dirname(managedSkillsRoot));
  const root = await fs.realpath(instance).catch(() => instance);
  const skills = path.join(root, "skills");
  const managedRoot = path.join(skills, path.basename(managedSkillsRoot));
  const reserved = [
    path.join(root, "runtime-context-assets"),
    ...["__packages__", "__versions__", "__runtime__", "__runtime_cache_v1__"].map(name => path.join(managedRoot, name)),
  ];
  // Publication forbids links below the instance. A workspace pointing at
  // another company's managed files must never turn them into local sources.
  if ((contains(skills, sourceRealPath) && !contains(managedRoot, sourceRealPath))
    || reserved.some(cache => contains(cache, sourceRealPath) || contains(sourceRealPath, cache))) {
    throw unprocessable("Skill package caches cannot be imported as local sources. Fork the installed skill to retain its access restrictions.",
      { code: "skill_package_cache_import_denied" });
  }
}
