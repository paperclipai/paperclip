import { sql } from "drizzle-orm";
import { toolProfileEntries, type Db } from "@paperclipai/db";

export type ProfileSummaryEntryProjection = {
  catalogEntryId: string | null;
  connectionId: string | null;
  applicationId: string | null;
  selectorType: typeof toolProfileEntries.$inferSelect.selectorType;
  effect: typeof toolProfileEntries.$inferSelect.effect;
  toolName: string | null;
  riskLevel: typeof toolProfileEntries.$inferSelect.riskLevel;
};

export type ProfileSummaryEntryRow = ProfileSummaryEntryProjection & {
  profileId: string;
};

export type GroupedProfileSummaryEntryRow = ProfileSummaryEntryProjection & {
  profiles: number[];
};

const lateralProfileEntriesSql = (companyId: string, profileIdColumnSql: ReturnType<typeof sql>) => sql`
  cross join lateral (
    select
      ${toolProfileEntries.profileId} as profile_id,
      ${toolProfileEntries.catalogEntryId} as catalog_entry_id,
      ${toolProfileEntries.connectionId} as connection_id,
      ${toolProfileEntries.applicationId} as application_id,
      ${toolProfileEntries.selectorType} as selector_type,
      ${toolProfileEntries.effect} as effect,
      ${toolProfileEntries.toolName} as tool_name,
      ${toolProfileEntries.riskLevel} as risk_level
    from ${toolProfileEntries}
    where ${toolProfileEntries.companyId} = ${companyId}
      and ${toolProfileEntries.profileId} = ${profileIdColumnSql}
    offset 0
  ) as tpe
`;

/**
 * Reads narrow profile-entry summary columns for a bounded list of company-managed
 * profile IDs via a fenced `CROSS JOIN LATERAL (... OFFSET 0)` probe so PostgreSQL
 * always uses `tool_profile_entries_company_profile_idx` under both `auto` and
 * `force_generic_plan`, even when native runner snapshot profiles dominate table volume.
 */
export async function readIndexedProfileSummaryEntries(
  db: Db,
  companyId: string,
  profileIds: readonly string[],
): Promise<ProfileSummaryEntryRow[]> {
  if (profileIds.length === 0) return [];
  const rows = await db.execute<ProfileSummaryEntryRow>(sql`
    select
      tpe.profile_id as "profileId",
      tpe.catalog_entry_id as "catalogEntryId",
      tpe.connection_id as "connectionId",
      tpe.application_id as "applicationId",
      tpe.selector_type as "selectorType",
      tpe.effect as "effect",
      tpe.tool_name as "toolName",
      tpe.risk_level as "riskLevel"
    from unnest(${sql.param([...profileIds])}::uuid[]) as managed_profiles(id)
    ${lateralProfileEntriesSql(companyId, sql`managed_profiles.id`)}
  `);
  return Array.from(rows);
}

export async function readGroupedIndexedProfileSummaryEntries(
  db: Db,
  companyId: string,
  profileIds: readonly string[],
): Promise<GroupedProfileSummaryEntryRow[]> {
  if (profileIds.length === 0) return [];
  const rows = await db.execute<GroupedProfileSummaryEntryRow>(sql`
    select
      tpe.catalog_entry_id as "catalogEntryId",
      tpe.connection_id as "connectionId",
      tpe.application_id as "applicationId",
      tpe.selector_type as "selectorType",
      tpe.effect as "effect",
      tpe.tool_name as "toolName",
      tpe.risk_level as "riskLevel",
      json_agg(summary_profiles.ordinal) as "profiles"
    from unnest(${sql.param([...profileIds])}::uuid[]) with ordinality as summary_profiles(id, ordinal)
    ${lateralProfileEntriesSql(companyId, sql`summary_profiles.id`)}
    group by
      tpe.catalog_entry_id,
      tpe.connection_id,
      tpe.application_id,
      tpe.selector_type,
      tpe.effect,
      tpe.tool_name,
      tpe.risk_level
  `);
  return Array.from(rows);
}

/**
 * Builds the `tool_profile_entries` revision subquery for connector authorization
 * digests (`slack-revision`, `microsoft-teams-revision`) using a fenced
 * `CROSS JOIN LATERAL (... OFFSET 0)` probe over `relevant_profiles` so PostgreSQL
 * always uses `tool_profile_entries_company_profile_idx` under both `auto` and
 * `force_generic_plan`, even when native runner snapshot profiles dominate table volume.
 */
export function buildConnectorRelevantProfileEntriesSql(
  companyId: string,
  connectionId: string,
) {
  return sql`
    select
      tpe.id,
      tpe.profile_id,
      tpe.selector_type,
      tpe.effect,
      tpe.application_id,
      tpe.connection_id,
      tpe.catalog_entry_id,
      tpe.tool_name,
      tpe.risk_level,
      tpe.conditions
    from relevant_profiles rp
    cross join lateral (
      select
        ${toolProfileEntries.id} as id,
        ${toolProfileEntries.profileId} as profile_id,
        ${toolProfileEntries.selectorType} as selector_type,
        ${toolProfileEntries.effect} as effect,
        ${toolProfileEntries.applicationId} as application_id,
        ${toolProfileEntries.connectionId} as connection_id,
        ${toolProfileEntries.catalogEntryId} as catalog_entry_id,
        ${toolProfileEntries.toolName} as tool_name,
        ${toolProfileEntries.riskLevel} as risk_level,
        ${toolProfileEntries.conditions} as conditions
      from ${toolProfileEntries}
      where ${toolProfileEntries.companyId} = ${companyId}
        and ${toolProfileEntries.profileId} = rp.id
        and (
          ${toolProfileEntries.selectorType} <> 'connection'
          or ${toolProfileEntries.connectionId} is null
          or ${toolProfileEntries.connectionId} = ${connectionId}
        )
      offset 0
    ) as tpe
  `;
}
