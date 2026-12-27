import { and, eq, inArray, or, sql } from "drizzle-orm";
import { companySkillRepositorySnapshots as packages, companySkillVersions as versions, companySkills as skills, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import type { skillAccessService } from "../../../services/skill-access.js";
import { descriptorColumns, skillVersionMetadataColumns, type StoredSkillVersion, type skillPackageStore } from "../../../services/skill-package-store.js";

const skill = {
  id: skills.id, key: skills.key, companyId: skills.companyId, name: skills.name, slug: skills.slug,
  accessSourceId: skills.accessSourceId, currentVersionId: skills.currentVersionId,
  sourceType: skills.sourceType, sourceLocator: skills.sourceLocator, metadata: skills.metadata,
};
// A verified whole-archive projection needs no per-file mapping at execution.
// Keep mappings for subsets, legacy versions and changed package receipts.
const currentReceipt = sql`${versions.runtimeReceipt}->>'version' = '1'
  and ${versions.runtimeReceipt}->>'packageId' = ${packages.id}::text
  and ${versions.runtimeReceipt}->>'manifestSha256' = ${packages.storage}->>'manifestSha256'`;
export const runtimeSkillColumns = {
  skill, receipt: descriptorColumns,
  version: {
    ...skillVersionMetadataColumns,
    runtimeReceipt: sql<typeof versions.$inferSelect.runtimeReceipt>`case when ${currentReceipt} then ${versions.runtimeReceipt} end`,
    packageFileMap: sql<typeof versions.$inferSelect.packageFileMap>`case when ${currentReceipt}
      and ${versions.runtimeReceipt}->>'archive' = 'true' then null else ${versions.packageFileMap} end`,
  },
};
const owner = and(eq(versions.companyId, skills.companyId), eq(versions.companySkillId, skills.id));
export const currentSkillVersion = and(owner, eq(versions.id, skills.currentVersionId));
export const currentSkillPackage = and(eq(packages.companyId, skills.companyId),
  eq(packages.id, sql`coalesce(${versions.repositorySnapshotId}, ${versions.packageSnapshotId})`));

export type InstalledRuntimeSkill = {
  skill: Pick<typeof skills.$inferSelect, keyof typeof skill>;
  version: StoredSkillVersion | null;
  receipt: Awaited<ReturnType<ReturnType<typeof skillPackageStore>["descriptor"]>> | null;
};

type Selection = {
  keys?: ReadonlySet<string>;
  versionIds?: string[];
  ownerId?: string;
  environmentRows?: InstalledRuntimeSkill[];
};

// A historical pin selects its owner by immutable id, even after a rename or
// key reuse. Never pair a version with the current holder of the old key.
export async function readInstalledSkills(db: Db, access: ReturnType<typeof skillAccessService>,
  companyId: string, { keys, versionIds = [], ownerId, environmentRows }: Selection): Promise<InstalledRuntimeSkill[]> {
  if (!access.canReadCompany(companyId)) return [];
  const pins = versionIds.filter(isUuidLike);
  const pinsOnly = keys?.size === 0;
  if (pinsOnly && !pins.length) return [];
  if (keys && !ownerId && !pins.length && environmentRows) {
    const matches = environmentRows.filter(({ skill }) =>
      skill.companyId === companyId && !skill.accessSourceId && keys.has(skill.key));
    if (new Set(matches.map(row => row.skill.key)).size === keys.size) return matches;
  }

  const pinned = pins.length ? inArray(versions.id, pins) : undefined;
  const rows = await db.select(runtimeSkillColumns).from(skills)
    .leftJoin(versions, and(owner, or(pinsOnly ? undefined : eq(versions.id, skills.currentVersionId), pinned)))
    .leftJoin(packages, currentSkillPackage)
    .where(and(eq(skills.companyId, companyId), ownerId ? eq(skills.id, ownerId) : undefined,
      keys ? or(pinsOnly ? undefined : inArray(skills.key, [...keys]), pinned) : undefined));
  // Only project-scoped installations require resolving project membership.
  if (!rows.some(row => row.skill.accessSourceId !== null)) return rows;
  const [visible, authorizedIds] = await Promise.all([
    access.visibleSourceIds(companyId),
    access.runAuthorizedSkillIds(companyId),
  ]);
  const authorizedSet = new Set(authorizedIds);
  return visible === null
    ? rows
    : rows.filter(({ skill }) =>
        !skill.accessSourceId || visible.includes(skill.accessSourceId) || authorizedSet.has(skill.id));
}
