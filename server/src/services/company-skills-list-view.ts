import { and, eq, inArray, sql } from "drizzle-orm";
import { companySkills, type Db } from "@paperclipai/db";

export const SKILL_LIST_DESCRIPTION_MAX_CHARS = 280;
export const SKILL_LIST_DESCRIPTION_SQL_PREFIX_CHARS = 840;

export function formatSkillListDescription(
  raw: string | null,
  options?: { boundedPrefix?: boolean },
): { preview: string | null; needsFullFallback: boolean } {
  if (raw == null) {
    return { preview: null, needsFullFallback: false };
  }
  const boundedPrefix = options?.boundedPrefix ?? false;
  const rawChars = Array.from(raw);
  const hitSqlPrefixCap = boundedPrefix && rawChars.length > SKILL_LIST_DESCRIPTION_SQL_PREFIX_CHARS;
  const candidate = hitSqlPrefixCap
    ? rawChars.slice(0, SKILL_LIST_DESCRIPTION_SQL_PREFIX_CHARS).join("")
    : raw;
  const collapsed = candidate.replace(/\s+/g, " ").trim();
  const collapsedChars = Array.from(collapsed);

  if (hitSqlPrefixCap && collapsedChars.length <= SKILL_LIST_DESCRIPTION_MAX_CHARS) {
    return { preview: collapsed.length > 0 ? collapsed : null, needsFullFallback: true };
  }
  if (collapsedChars.length === 0) {
    return { preview: null, needsFullFallback: false };
  }
  if (collapsedChars.length <= SKILL_LIST_DESCRIPTION_MAX_CHARS) {
    return { preview: collapsed, needsFullFallback: false };
  }
  return {
    preview: `${collapsedChars.slice(0, SKILL_LIST_DESCRIPTION_MAX_CHARS - 1).join("").trimEnd()}…`,
    needsFullFallback: false,
  };
}

/**
 * Slim SQL column projection for `GET /api/companies/:companyId/skills?view=list`.
 *
 * Omits `markdown` and `fileInventory` (returning `[]` in the DTO), bounds
 * `description` transfer when no full-text `q` filter is active, and projects
 * only the 9 scalar `metadata` keys read by `toCompanySkillListItem` and
 * `deriveSkillSourceInfo`.
 */
export function selectCompanySkillSlimListColumns(options?: { fullDescription?: boolean }) {
  const descriptionExpr = options?.fullDescription
    ? companySkills.description
    : sql<string | null>`left(${companySkills.description}, ${SKILL_LIST_DESCRIPTION_SQL_PREFIX_CHARS + 1})`;

  return {
    id: companySkills.id,
    companyId: companySkills.companyId,
    folderId: companySkills.folderId,
    key: companySkills.key,
    slug: companySkills.slug,
    name: companySkills.name,
    description: descriptionExpr,
    sourceType: companySkills.sourceType,
    sourceLocator: companySkills.sourceLocator,
    sourceRef: companySkills.sourceRef,
    trustLevel: companySkills.trustLevel,
    compatibility: companySkills.compatibility,
    iconUrl: companySkills.iconUrl,
    color: companySkills.color,
    tagline: companySkills.tagline,
    authorName: companySkills.authorName,
    homepageUrl: companySkills.homepageUrl,
    categories: companySkills.categories,
    accessSourceId: companySkills.accessSourceId,
    sharingScope: companySkills.sharingScope,
    publicShareToken: companySkills.publicShareToken,
    forkedFromSkillId: companySkills.forkedFromSkillId,
    forkedFromCompanyId: companySkills.forkedFromCompanyId,
    starCount: companySkills.starCount,
    installCount: companySkills.installCount,
    forkCount: companySkills.forkCount,
    currentVersionId: companySkills.currentVersionId,
    metadata: sql<Record<string, unknown> | null>`CASE
      WHEN ${companySkills.metadata} IS NULL THEN NULL
      ELSE jsonb_strip_nulls(jsonb_build_object(
        'sourceKind', ${companySkills.metadata}->'sourceKind',
        'catalogKind', ${companySkills.metadata}->'catalogKind',
        'originHash', ${companySkills.metadata}->'originHash',
        'packageName', ${companySkills.metadata}->'packageName',
        'packageVersion', ${companySkills.metadata}->'packageVersion',
        'owner', ${companySkills.metadata}->'owner',
        'repo', ${companySkills.metadata}->'repo',
        'projectName', ${companySkills.metadata}->'projectName',
        'workspaceName', ${companySkills.metadata}->'workspaceName'
      ))
    END`,
    createdAt: companySkills.createdAt,
    updatedAt: companySkills.updatedAt,
  };
}

export async function resolveSlimListDescriptions(
  db: Db,
  companyId: string,
  rows: ReadonlyArray<{ id: string; description: string | null }>,
  options?: { boundedPrefix?: boolean },
): Promise<Map<string, string | null>> {
  const boundedPrefix = options?.boundedPrefix ?? false;
  const initial = rows.map((row) => ({
    id: row.id,
    ...formatSkillListDescription(row.description, { boundedPrefix }),
  }));
  const fallbackIds = initial
    .filter((entry) => entry.needsFullFallback)
    .map((entry) => entry.id);

  let fallbackById: Map<string, string | null> | null = null;
  if (fallbackIds.length > 0) {
    const fallbackRows = await db
      .select({
        id: companySkills.id,
        description: companySkills.description,
      })
      .from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), inArray(companySkills.id, fallbackIds)));
    fallbackById = new Map(fallbackRows.map((row) => [row.id, row.description]));
  }

  const resolved = new Map<string, string | null>();
  for (const entry of initial) {
    const preview = fallbackById?.has(entry.id)
      ? formatSkillListDescription(fallbackById.get(entry.id) ?? null).preview
      : entry.preview;
    resolved.set(entry.id, preview);
  }
  return resolved;
}
