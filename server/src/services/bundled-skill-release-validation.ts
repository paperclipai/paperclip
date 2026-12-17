import { companySkillVersions, type Db } from "@paperclipai/db";
import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";

type Version = typeof companySkillVersions.$inferSelect;
type Verification = { tupleToken: string; expectedInventoryHash: string };

const MAX_RETAINED_COMPANIES = 512;
const MAX_RETAINED_RELEASES_PER_COMPANY = 64;
const verifiedInventories = new WeakMap<Db, Map<string, Map<string, Verification>>>();
const tupleToken = sql<string>`concat(${companySkillVersions.id}::text, ':', "company_skill_versions"."xmin"::text, ':', "company_skill_versions"."cmin"::text, ':', "company_skill_versions"."ctid"::text)`;

export function invalidateBundledSkillReleaseValidation(db: Db, companyId: string): void {
  verifiedInventories.get(db)?.delete(companyId);
}

function getCompanyVerificationCache(db: Db, companyId: string): Map<string, Verification> {
  let byCompany = verifiedInventories.get(db);
  if (!byCompany) {
    byCompany = new Map();
    verifiedInventories.set(db, byCompany);
  }
  let companyVerified = byCompany.get(companyId);
  if (companyVerified) {
    byCompany.delete(companyId);
    byCompany.set(companyId, companyVerified);
    return companyVerified;
  }
  companyVerified = new Map();
  byCompany.set(companyId, companyVerified);
  while (byCompany.size > MAX_RETAINED_COMPANIES) {
    const oldestCompany = byCompany.keys().next().value;
    if (oldestCompany !== undefined) byCompany.delete(oldestCompany);
  }
  return companyVerified;
}

export async function verifyExistingBundledSkillRelease(input: {
  db: Db;
  companyId: string;
  skillId: string;
  releaseId: string;
  expectedInventoryHash: string;
  validateInventory: (version: Version) => void | Promise<void>;
}): Promise<boolean> {
  const verified = await verifyExistingBundledSkillReleases({
    db: input.db,
    companyId: input.companyId,
    skillId: input.skillId,
    releases: [{
      releaseId: input.releaseId,
      expectedInventoryHash: input.expectedInventoryHash,
      validateInventory: input.validateInventory,
    }],
  });
  return verified.has(input.releaseId);
}

export async function verifyExistingBundledSkillReleases(input: {
  db: Db;
  companyId: string;
  skillId: string;
  releases: Array<{
    releaseId: string;
    expectedInventoryHash: string;
    validateInventory: (version: Version) => void | Promise<void>;
  }>;
}): Promise<Set<string>> {
  const verifiedIds = new Set<string>();
  if (input.releases.length === 0) return verifiedIds;
  const currentRows = await input.db
    .select({ id: companySkillVersions.id, releaseId: companySkillVersions.releaseId, tupleToken })
    .from(companySkillVersions)
    .where(and(
      eq(companySkillVersions.companyId, input.companyId),
      eq(companySkillVersions.companySkillId, input.skillId),
      inArray(companySkillVersions.releaseId, input.releases.map((release) => release.releaseId)),
    ));
  const currentByReleaseId = new Map<string, { id: string; tupleToken: string }>();
  for (const row of currentRows) {
    if (row.releaseId && !currentByReleaseId.has(row.releaseId)) {
      currentByReleaseId.set(row.releaseId, { id: row.id, tupleToken: row.tupleToken });
    }
  }
  const verified = getCompanyVerificationCache(input.db, input.companyId);
  for (const release of input.releases) {
    const current = currentByReleaseId.get(release.releaseId);
    if (!current) continue;
    const previous = verified.get(current.id);
    if (previous?.tupleToken === current.tupleToken
      && previous.expectedInventoryHash === release.expectedInventoryHash) {
      verified.delete(current.id);
      verified.set(current.id, previous);
      verifiedIds.add(release.releaseId);
      continue;
    }
    const [version] = await input.db
      .select({ ...getTableColumns(companySkillVersions), tupleToken })
      .from(companySkillVersions)
      .where(and(
        eq(companySkillVersions.companyId, input.companyId),
        eq(companySkillVersions.companySkillId, input.skillId),
        eq(companySkillVersions.releaseId, release.releaseId),
      ))
      .limit(1);
    if (!version) continue;
    await release.validateInventory(version);
    verified.delete(version.id);
    verified.set(version.id, { tupleToken: version.tupleToken, expectedInventoryHash: release.expectedInventoryHash });
    while (verified.size > MAX_RETAINED_RELEASES_PER_COMPANY) {
      const oldest = verified.keys().next().value;
      if (oldest !== undefined) verified.delete(oldest);
    }
    verifiedIds.add(release.releaseId);
  }
  return verifiedIds;
}
