import { sql, type SQL } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";

export type AgentReportingChainRow = Pick<typeof agents.$inferSelect, "id" | "companyId" | "name" | "reportsTo" | "status">;

export function agentReportingChainCteSql(companyIdExpr: SQL, reportsToExpr: SQL): SQL {
  return sql`
    with recursive chain(id, company_id, name, reports_to, status, depth, path) as (
      select
        m.id,
        m.company_id,
        m.name,
        m.reports_to,
        m.status,
        1,
        array[m.id]
      from (values (1)) as _seed
      inner join ${agents} m
        on m.company_id = ${companyIdExpr}
       and m.id = ${reportsToExpr}
      union all
      select
        m.id,
        m.company_id,
        m.name,
        m.reports_to,
        m.status,
        c.depth + 1,
        c.path || m.id
      from chain c
      inner join ${agents} m
        on m.company_id = c.company_id
       and m.id = c.reports_to
       and not (m.id = any(c.path))
    )`;
}

export function agentReportingChainJsonbSubquery(
  companyIdExpr: SQL,
  reportsToExpr: SQL,
): SQL<AgentReportingChainRow[] | string> {
  return sql<AgentReportingChainRow[] | string>`(
    ${agentReportingChainCteSql(companyIdExpr, reportsToExpr)}
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', chain.id::text,
          'companyId', chain.company_id::text,
          'name', chain.name,
          'reportsTo', chain.reports_to::text,
          'status', chain.status
        )
        order by chain.depth
      ),
      '[]'::jsonb
    )
    from chain
  )`;
}

export async function readAgentReportingChain(
  db: Pick<Db, "execute">,
  agent: { companyId: string; reportsTo: string | null },
): Promise<AgentReportingChainRow[]> {
  if (!agent.reportsTo) return [];
  const rows = await db.execute<{ id: string; company_id: string; name: string; reports_to: string | null; status: string }>(sql`
    ${agentReportingChainCteSql(sql`${agent.companyId}::uuid`, sql`${agent.reportsTo}::uuid`)}
    select id::text, company_id::text, name, reports_to::text, status
    from chain
    order by depth`);
  return rows.map(row => ({ id: row.id, companyId: row.company_id, name: row.name, reportsTo: row.reports_to,
    status: row.status as AgentReportingChainRow["status"] }));
}
