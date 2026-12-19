import { companySkillVersions, type Db } from "@paperclipai/db";
import { and, eq, inArray } from "drizzle-orm";

export async function verifyExistingBundledSkillReleases(input: {
  db: Db;
  companyId: string;
  skillId: string;
  releases: Array<{
    releaseId: string;
    validateInventory: (version: typeof companySkillVersions.$inferSelect) => void | Promise<void>;
  }>;
}): Promise<Set<string>> {
  const releases = new Map(input.releases.map(release => [release.releaseId, release]));
  const versions = await input.db.select().from(companySkillVersions).where(and(
    eq(companySkillVersions.companyId, input.companyId),
    eq(companySkillVersions.companySkillId, input.skillId),
    inArray(companySkillVersions.releaseId, [...releases.keys()]),
  ));
  const verified = new Set<string>();
  for (const version of versions) {
    if (!version.releaseId) continue;
    await releases.get(version.releaseId)!.validateInventory(version);
    verified.add(version.releaseId);
  }
  return verified;
}
