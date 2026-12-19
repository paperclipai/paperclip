import type { Db } from "@paperclipai/db";
import type { AuthorizationActor } from "./authorization.js";
import { notFound } from "../errors.js";
import { skillAccessService } from "./skill-access.js";
import { skillPackageStore } from "./skill-package-store.js";
import { skillPackageRuntime } from "./skill-package-runtime.js";
import { skillVersionCachePaths, touchSkillVersionCache, withSkillVersionCacheLock } from "./skill-version-cache.js";
import { runVersionSnapshotFlight } from "./skill-version-retention.js";

export type SkillContentReference = { companyId: string; skillId: string; versionId: string };

export function skillExecutionContent(db: Db, options: { actor?: AuthorizationActor; packageDb?: Db } = {}) {
  const packages = skillPackageStore(options.packageDb ?? db);
  const runtime = skillPackageRuntime(options.packageDb ?? db);
  async function withVersion<T>(reference: SkillContentReference, consume: (directory: string) => Promise<T>): Promise<T> {
    await skillAccessService(db, options.actor).assertSkill(reference.companyId, reference.skillId);
    return withReadableVersion(reference, consume);
  }
  async function withReadableVersion<T>(reference: SkillContentReference, consume: (directory: string) => Promise<T>): Promise<T> {
    const { companyId, skillId, versionId } = reference;
    return withSkillVersionCacheLock(db, companyId, async () => {
      const version = await packages.version(companyId, skillId, versionId);
      if (!version) throw notFound("Skill version not found");
      const { directory } = skillVersionCachePaths(companyId, skillId, versionId);
      await runVersionSnapshotFlight(directory, () => runtime.materialize(version, directory));
      await touchSkillVersionCache(companyId, skillId, versionId);
      return consume(directory);
    }, false, "shared");
  }
  return { withVersion, withReadableVersion };
}
