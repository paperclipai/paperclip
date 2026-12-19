import { companyMemberships, companySecrets, userSecretDefinitions, type Db } from "@paperclipai/db";
import type { UserSecretCoverageSummary } from "@paperclipai/shared";
import { and, desc, eq, ne } from "drizzle-orm";

export function buildUserSecretCoverageMap(
  definitionIds: readonly string[],
  members: readonly { principalId: string }[],
  values: readonly { userSecretDefinitionId: string | null; status: string; ownerUserId: string | null }[],
): Map<string, UserSecretCoverageSummary> {
  const memberIds = new Set(members.map((member) => member.principalId));
  const counts = new Map<string, { configuredCount: number; inactiveCount: number }>();
  for (const definitionId of definitionIds) {
    counts.set(definitionId, { configuredCount: 0, inactiveCount: 0 });
  }
  for (const value of values) {
    if (!value.userSecretDefinitionId || !value.ownerUserId || !memberIds.has(value.ownerUserId)) continue;
    const entry = counts.get(value.userSecretDefinitionId);
    if (!entry) continue;
    if (value.status === "active") {
      entry.configuredCount += 1;
    } else {
      entry.inactiveCount += 1;
    }
  }
  const summaries = new Map<string, UserSecretCoverageSummary>();
  for (const definitionId of definitionIds) {
    const entry = counts.get(definitionId) ?? { configuredCount: 0, inactiveCount: 0 };
    summaries.set(definitionId, {
      definitionId,
      configuredCount: entry.configuredCount,
      inactiveCount: entry.inactiveCount,
      missingCount: Math.max(0, memberIds.size - entry.configuredCount - entry.inactiveCount),
    });
  }
  return summaries;
}

export async function getUserSecretDefinitionCoverageSummary(
  db: Pick<Db, "select">,
  companyId: string,
  definitionId: string,
): Promise<UserSecretCoverageSummary> {
  const [members, values] = await Promise.all([
    db
      .select({ principalId: companyMemberships.principalId })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.status, "active"),
      )),
    db
      .select({
        userSecretDefinitionId: companySecrets.userSecretDefinitionId,
        status: companySecrets.status,
        ownerUserId: companySecrets.ownerUserId,
      })
      .from(companySecrets)
      .where(and(
        eq(companySecrets.companyId, companyId),
        eq(companySecrets.scope, "user"),
        eq(companySecrets.userSecretDefinitionId, definitionId),
        ne(companySecrets.status, "deleted"),
      )),
  ]);
  return buildUserSecretCoverageMap([definitionId], members, values).get(definitionId)!;
}

export async function listUserSecretDefinitionsWithCoverage(db: Pick<Db, "select">, companyId: string) {
  const [definitions, members, values] = await Promise.all([
    db
      .select()
      .from(userSecretDefinitions)
      .where(and(eq(userSecretDefinitions.companyId, companyId), ne(userSecretDefinitions.status, "deleted")))
      .orderBy(desc(userSecretDefinitions.createdAt)),
    db
      .select({ principalId: companyMemberships.principalId })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.status, "active"),
      )),
    db
      .select({
        userSecretDefinitionId: companySecrets.userSecretDefinitionId,
        status: companySecrets.status,
        ownerUserId: companySecrets.ownerUserId,
      })
      .from(companySecrets)
      .where(and(
        eq(companySecrets.companyId, companyId),
        eq(companySecrets.scope, "user"),
        ne(companySecrets.status, "deleted"),
      )),
  ]);
  const coverageByDefinitionId = buildUserSecretCoverageMap(
    definitions.map((definition) => definition.id),
    members,
    values,
  );
  return definitions.map((definition) => ({
    ...definition,
    coverage: coverageByDefinitionId.get(definition.id)!,
  }));
}
