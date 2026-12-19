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
  const managedRoot = await fs.realpath(managedSkillsRoot).catch(() => managedSkillsRoot);
  const instance = path.dirname(path.dirname(managedSkillsRoot));
  const reserved = [
    path.join(instance, "runtime-context-assets"),
    ...["__packages__", "__versions__", "__runtime__", "__runtime_cache_v1__"].map(name => path.join(managedRoot, name)),
  ];
  const roots = await Promise.all(reserved.map(root => fs.realpath(root).catch(() => root)));
  if ([...reserved, ...roots].some(root => contains(root, sourceRealPath) || contains(sourceRealPath, root))) {
    throw unprocessable("Skill package caches cannot be imported as local sources. Fork the installed skill to retain its access restrictions.",
      { code: "skill_package_cache_import_denied" });
  }
}
