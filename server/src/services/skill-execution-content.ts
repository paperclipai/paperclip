import type { Db } from "@paperclipai/db";
import type { AuthorizationActor } from "./authorization.js";
import { notFound } from "../errors.js";
import { skillAccessService } from "./skill-access.js";
import { skillPackageStore, type StoredSkillVersion } from "./skill-package-store.js";
import { skillPackageRuntime } from "./skill-package-runtime.js";
import { skillVersionCachePaths, touchSkillVersionCache, withSkillVersionCacheLock } from "./skill-version-cache.js";

export type SkillContentReference = { companyId: string; skillId: string; versionId: string };

export function skillExecutionContent(db: Db, options: { actor?: AuthorizationActor; packageDb?: Db } = {}) {
  const packageDb = options.packageDb ?? db;
  const packages = skillPackageStore(packageDb);
  const runtime = skillPackageRuntime(packageDb);
  async function withVersion<T>(reference: SkillContentReference, consume: (directory: string) => Promise<T>): Promise<T> {
    await skillAccessService(db, options.actor).assertSkill(reference.companyId, reference.skillId);
    const { companyId, skillId, versionId } = reference;
    return withSkillVersionCacheLock(packageDb, companyId, async () => {
      const version = await packages.version(companyId, skillId, versionId);
      if (!version) throw notFound("Skill version not found");
      return consume(await materialize(version));
    });
  }
  /** Caller holds the company cache lock through selection and consumption. */
  async function materialize(version: StoredSkillVersion) {
    const { companyId, companySkillId: skillId, id: versionId } = version;
    const { directory } = skillVersionCachePaths(companyId, skillId, versionId);
    await runtime.materialize(version, directory);
    await touchSkillVersionCache(companyId, skillId, versionId);
    return directory;
  }
  return { withVersion, materialize };
}
