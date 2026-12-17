import { and, eq, inArray, sql } from "drizzle-orm";
import { companySkills, type Db } from "@paperclipai/db";

export const SKILL_LIST_DESCRIPTION_MAX_CHARS = 280;
export const SKILL_LIST_DESCRIPTION_SQL_PREFIX_CHARS = 840;

export type SkillDescriptionPreviewOptions = {
  maxChars: number;
  sqlPrefixChars: number;
  boundedPrefix?: boolean;
};

export function formatSkillDescriptionPreview(
  raw: string | null,
  options: SkillDescriptionPreviewOptions,
): { preview: string | null; needsFullFallback: boolean } {
  if (raw == null) {
    return { preview: null, needsFullFallback: false };
  }
  const { maxChars, sqlPrefixChars, boundedPrefix = false } = options;
  const rawChars = Array.from(raw);
  const hitSqlPrefixCap = boundedPrefix && rawChars.length > sqlPrefixChars;
  const candidate = hitSqlPrefixCap
    ? rawChars.slice(0, sqlPrefixChars).join("")
    : raw;
  const collapsed = candidate.replace(/\s+/g, " ").trim();
  const collapsedChars = Array.from(collapsed);

  if (hitSqlPrefixCap && collapsedChars.length <= maxChars) {
    return { preview: collapsed.length > 0 ? collapsed : null, needsFullFallback: true };
  }
  if (collapsedChars.length === 0) {
    return { preview: null, needsFullFallback: false };
  }
  if (collapsedChars.length <= maxChars) {
    return { preview: collapsed, needsFullFallback: false };
  }
  return {
    preview: `${collapsedChars.slice(0, maxChars - 1).join("").trimEnd()}…`,
    needsFullFallback: false,
  };
}

export function formatSkillListDescription(
  raw: string | null,
  options?: { boundedPrefix?: boolean },
): { preview: string | null; needsFullFallback: boolean } {
  return formatSkillDescriptionPreview(raw, {
    maxChars: SKILL_LIST_DESCRIPTION_MAX_CHARS,
    sqlPrefixChars: SKILL_LIST_DESCRIPTION_SQL_PREFIX_CHARS,
    boundedPrefix: options?.boundedPrefix,
  });
}

export async function resolveSkillDescriptionPreviews(
  db: Db,
  companyId: string,
  rows: ReadonlyArray<{ id: string; description: string | null }>,
  options: SkillDescriptionPreviewOptions,
): Promise<Map<string, string | null>> {
  const initial = rows.map((row) => ({
    id: row.id,
    ...formatSkillDescriptionPreview(row.description, options),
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
      ? formatSkillDescriptionPreview(fallbackById.get(entry.id) ?? null, {
          maxChars: options.maxChars,
          sqlPrefixChars: options.sqlPrefixChars,
          boundedPrefix: false,
        }).preview
      : entry.preview;
    resolved.set(entry.id, preview);
  }
  return resolved;
}

export function resolveSlimListDescriptions(
  db: Db,
  companyId: string,
  rows: ReadonlyArray<{ id: string; description: string | null }>,
  options?: { boundedPrefix?: boolean },
): Promise<Map<string, string | null>> {
  return resolveSkillDescriptionPreviews(db, companyId, rows, {
    maxChars: SKILL_LIST_DESCRIPTION_MAX_CHARS,
    sqlPrefixChars: SKILL_LIST_DESCRIPTION_SQL_PREFIX_CHARS,
    boundedPrefix: options?.boundedPrefix,
  });
}

/**
 * Derives the slim SQL column projection for `GET /api/companies/:companyId/skills?view=list`
 * directly from the canonical list column selection: omits `fileInventory`,
 * bounds `description` transfer when no full-text `q` filter is active, and
 * projects only the 9 scalar `metadata` keys read by `toCompanySkillListItem`
 * and `deriveSkillSourceInfo`.
 */
export function selectCompanySkillSlimListColumns<
  TBase extends {
    fileInventory: unknown;
    description: unknown;
    metadata: unknown;
  },
>(baseColumns: TBase, options?: { fullDescription?: boolean }) {
  const {
    fileInventory: _fileInventory,
    description: _description,
    metadata: _metadata,
    ...rest
  } = baseColumns;

  const descriptionExpr = options?.fullDescription
    ? companySkills.description
    : sql<string | null>`left(${companySkills.description}, ${SKILL_LIST_DESCRIPTION_SQL_PREFIX_CHARS + 1})`;

  return {
    ...rest,
    description: descriptionExpr,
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
  };
}
