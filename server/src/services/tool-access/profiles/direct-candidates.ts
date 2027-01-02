import type { Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";

export type DirectToolCandidate = {
  connectionId: string;
  catalogEntryId: string;
  toolName: string;
};

export async function readDirectToolCandidates(
  db: Db,
  { companyId, agentId, limit }: { companyId: string; agentId: string; limit: number },
): Promise<DirectToolCandidate[]> {
  if (!Number.isSafeInteger(limit) || limit <= 0) return [];
  const rows = await db.execute<DirectToolCandidate>(sql`
    with installs as (
      select i.connection_id, i.created_at
      from tool_connection_installs i
      where i.company_id = ${companyId}
        and i.target_type = 'agent' and i.target_id = ${agentId}
    ), selectors as (
      select e.profile_id, e.company_id, e.selector_type, e.catalog_entry_id, e.tool_name
      from tool_profile_bindings b
      join tool_profiles p on p.company_id = b.company_id and p.id = b.profile_id
      join tool_profile_entries e on e.company_id = b.company_id and e.profile_id = b.profile_id
      where b.company_id = ${companyId}
        and b.target_type = 'agent' and b.target_id = ${agentId}
        and p.status = 'active' and e.effect = 'include'
        and coalesce(p.metadata->>'source', '') not in ('app_gallery_finish', 'tool_connection_install')
        and e.selector_type in ('catalog_entry', 'tool_name')
    ), exact_grants as (
      select distinct t.id
      from selectors e
      join tool_catalog_entries t on t.company_id = e.company_id and t.status = 'active' and (
        (e.selector_type = 'catalog_entry' and t.id = e.catalog_entry_id)
        or (e.selector_type = 'tool_name' and t.tool_name = e.tool_name)
      )
      where not exists (
          select 1 from tool_profile_entries x
          where x.company_id = e.company_id and x.profile_id = e.profile_id and x.effect = 'exclude'
            and case x.selector_type
              when 'catalog_entry' then x.catalog_entry_id = t.id
              when 'tool_name' then x.tool_name = t.tool_name
              when 'connection' then x.connection_id = t.connection_id
              when 'application' then x.application_id is not distinct from t.application_id
              when 'risk_level' then x.risk_level = t.risk_level
              else false
            end
        )
    ), candidates as (
      select t.id, i.created_at, false as exact
      from installs i
      join tool_catalog_entries t on t.connection_id = i.connection_id
      where t.company_id = ${companyId} and t.status = 'active' and t.entry_kind = 'tool'
      union all
      select id, null, true from exact_grants
    )
    select t.connection_id as "connectionId", t.id as "catalogEntryId", t.tool_name as "toolName"
    from (
      select id, max(created_at) as installed_at, bool_or(exact) as exact
      from candidates group by id
    ) ranked
    join tool_catalog_entries t on t.id = ranked.id
    join tool_connections c on c.id = t.connection_id and c.company_id = t.company_id
    where t.company_id = ${companyId} and t.status = 'active' and t.entry_kind = 'tool'
      and (exists (select 1 from installs) or exists (select 1 from selectors))
      and c.enabled and c.status = 'active'
      and exists (select 1 from agents a where a.id = ${agentId} and a.company_id = t.company_id)
    order by ranked.exact desc, ranked.installed_at desc nulls last,
      t.connection_id, t.tool_name collate "C", t.id
    limit ${limit}
  `);
  return Array.from(rows);
}
