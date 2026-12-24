import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { companies, companyMemberships, type Db } from "@paperclipai/db";
import { cloudTenantPrimaryCompanyId, isCloudManagedInstance } from "./cloud-instance.js";

type DbOrTransaction = Pick<Db, "select" | "insert" | "update">;

let standbyCompanyMayBeUnclaimed = false;

/**
 * Only a process that stood by, or created the standby company, can hold an
 * unclaimed standby company. Every other process skips the adoption write.
 * If a placeholder ever survives, the legacy name and prefix repairs still
 * correct it, because the placeholders match those repairs' markers.
 */
export function noteCloudStandbyCompanyMayBeUnclaimed(): void {
  standbyCompanyMayBeUnclaimed = true;
}

export function cloudStandbyCompanyMayBeUnclaimed(): boolean {
  return standbyCompanyMayBeUnclaimed;
}

/** Called once an adoption commits; later tenant syncs skip the attempt. */
export function clearCloudStandbyCompanyMayBeUnclaimed(): void {
  standbyCompanyMayBeUnclaimed = false;
}

/**
 * Restores adoption eligibility from saved state at startup. A claim saves its
 * runtime identity before the owner's first request names the company, so a
 * restart in between starts outside standby with the standby company still
 * untouched. One primary-key read, only on Cloud instances.
 */
export async function recoverCloudStandbyCompanyEligibility(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const stackId = env.PAPERCLIP_CLOUD_STACK_ID?.trim();
  if (standbyCompanyMayBeUnclaimed) return true;
  if (!stackId || !isCloudManagedInstance(env)) return false;
  const seed = cloudStandbyCompanySeed(stackId);
  const [row] = await db
    .select({ id: companies.id, name: companies.name, issuePrefix: companies.issuePrefix, description: companies.description })
    .from(companies)
    .where(eq(companies.id, seed.id))
    .limit(1);
  if (!row || !isCloudStandbyCompanySeed(row, stackId)) return false;
  noteCloudStandbyCompanyMayBeUnclaimed();
  return true;
}

/**
 * The issue prefix that pre-name-derivation builds gave a tenant company.
 * A warm-standby company is created with it, so the existing legacy repair
 * still corrects the company if the claim cannot adopt it.
 */
export function legacyProvisionedIssuePrefix(stackId: string): string {
  const hash = createHash("sha256").update(stackId).digest("hex").slice(0, 4).toUpperCase();
  return `PC${hash}`;
}

/** The placeholder description that pre-name-derivation builds wrote. */
export const LEGACY_PROVISIONED_DESCRIPTION_PREFIX = "Provisioned by Paperclip Cloud for stack ";

/**
 * The tenant company that a warm standby creates before its claim. It has
 * the claim's company ID and machine placeholders that no operator chooses:
 * the company ID as its name, the legacy hash prefix and the legacy
 * description. The claim replaces all three.
 */
export function cloudStandbyCompanySeed(stackId: string) {
  const id = cloudTenantPrimaryCompanyId(stackId);
  return {
    id,
    name: id,
    issuePrefix: legacyProvisionedIssuePrefix(stackId),
    description: `${LEGACY_PROVISIONED_DESCRIPTION_PREFIX}${stackId}.`,
  };
}

/** True when the row still has every placeholder of the stack's standby company. */
export function isCloudStandbyCompanySeed(
  row: { id: string; name: string; issuePrefix: string; description: string | null },
  stackId: string,
): boolean {
  const seed = cloudStandbyCompanySeed(stackId);
  return row.id === seed.id
    && row.name === seed.name
    && row.issuePrefix === seed.issuePrefix
    && row.description === seed.description;
}

/**
 * True when the instance holds no company, or only its own unclaimed standby
 * company: every placeholder intact and no member. Any other data means the
 * instance belongs to a tenant.
 */
export async function hasOnlyCloudStandbyCompany(db: Db, stackId: string): Promise<boolean> {
  const rows = await db
    .select({ id: companies.id, name: companies.name, issuePrefix: companies.issuePrefix, description: companies.description })
    .from(companies)
    .limit(2);
  if (rows.length === 0) return true;
  if (rows.length > 1 || !isCloudStandbyCompanySeed(rows[0]!, stackId)) return false;
  const members = await db
    .select({ id: companyMemberships.id })
    .from(companyMemberships)
    .where(eq(companyMemberships.companyId, rows[0]!.id))
    .limit(1);
  return members.length === 0;
}

/**
 * Creates the standby company and publishes its skills in one transaction,
 * as a claim would. The claim then only adopts the company, so this work is
 * not on the signup's request.
 *
 * On a later standby boot, the untouched company's bundled skills are
 * refreshed on the same creation path. It writes new versions inline and
 * leaves package uploads to the workers that start after the claim, so a
 * release with changed bundled skills never makes a standby reach storage.
 * Returns true only when it created the company. A company that a claim
 * already named is left alone.
 */
export async function seedCloudStandbyCompany(db: Db, stackId: string): Promise<boolean> {
  const seed = cloudStandbyCompanySeed(stackId);
  noteCloudStandbyCompanyMayBeUnclaimed();
  return db.transaction(async (tx) => {
    const [created] = await tx.insert(companies).values({
      id: seed.id,
      name: seed.name,
      description: seed.description,
      status: "active",
      issuePrefix: seed.issuePrefix,
    }).onConflictDoNothing({ target: companies.id }).returning({ id: companies.id });
    if (!created?.id) {
      // The lock makes a concurrent claim's adoption wait for the refresh.
      const [row] = await tx
        .select({ id: companies.id, name: companies.name, issuePrefix: companies.issuePrefix, description: companies.description })
        .from(companies)
        .where(eq(companies.id, seed.id))
        .for("update");
      if (!row || !isCloudStandbyCompanySeed(row, stackId)) return false;
    }
    const { initializeCompanySkills } = await import("./company-skills.js");
    await initializeCompanySkills(tx, seed.id);
    return Boolean(created?.id);
  });
}

/**
 * Gives the claimed standby company the claim's name and issue prefix. The
 * update matches every placeholder, so it changes only a company that no one
 * has touched, and a repeated claim is a no-op. The creation time becomes the
 * claim time, because that is when the organization starts to exist.
 */
export async function adoptCloudStandbyCompany(
  db: DbOrTransaction,
  input: { stackId: string; companyName: string; issuePrefix: string; now: Date },
): Promise<boolean> {
  const seed = cloudStandbyCompanySeed(input.stackId);
  const adopted = await db.update(companies).set({
    name: input.companyName,
    issuePrefix: input.issuePrefix,
    description: null,
    createdAt: input.now,
    updatedAt: input.now,
  }).where(and(
    eq(companies.id, seed.id),
    eq(companies.name, seed.name),
    eq(companies.issuePrefix, seed.issuePrefix),
    eq(companies.description, seed.description),
  )).returning({ id: companies.id });
  return adopted.length > 0;
}
