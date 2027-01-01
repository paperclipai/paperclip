import { types as utilTypes } from "node:util";
import {
  agents,
  agentTaskSessions,
  budgetIncidents,
  budgetPolicies,
  companies,
  companyMemberships,
  dotAgentBindings,
  environmentLeases,
  instanceUserRoles,
  issueRelations,
  issueRequirementLinks,
  issues,
  issueTreeHolds,
  projects,
  type Db,
} from "@paperclipai/db";
import {
  and,
  eq,
  getTableColumns,
  is,
  isNotNull,
  SQL,
  sql,
} from "drizzle-orm";
import { type AnyPgTable, PgTransaction } from "drizzle-orm/pg-core";
import {
  agentReportingChainJsonbSubquery,
  type AgentReportingChainRow,
} from "../../lib/agent-reporting-chain.js";

export function isLockNotAvailableError(error: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { code?: unknown; cause?: unknown };
    if (candidate.code === "55P03") return true;
    current = candidate.cause;
  }
  return false;
}

export function canUseSingleStatementWarmChatIntake(db: Db): boolean {
  const txFn = (db as { transaction?: unknown }).transaction;
  const hasMockTx = typeof txFn === "function" && "mock" in txFn;
  return (
    !is(db, PgTransaction) &&
    !hasMockTx &&
    !utilTypes.isProxy(db) &&
    typeof (db as { execute?: unknown })?.execute === "function"
  );
}

export function decodePrefixedTableRow<T>(
  entries: ReadonlyArray<
    readonly [string, { name: string; mapFromDriverValue: (v: unknown) => unknown }]
  >,
  raw: Record<string, unknown>,
  prefix: string,
): T {
  const decoded: Record<string, unknown> = {};
  for (const [propKey, col] of entries) {
    const value = raw[`${prefix}${col.name}`];
    decoded[propKey] =
      value === null || value === undefined
        ? null
        : value instanceof Date
          ? value
          : col.mapFromDriverValue(value);
  }
  return decoded as T;
}

export function buildGuardedInsertFromCteSql(
  table: AnyPgTable,
  values: Record<string, unknown>,
  guardCteName: string,
): SQL {
  const columns = getTableColumns(table);
  const colSqls: SQL[] = [];
  const valSqls: SQL[] = [];
  for (const [propKey, col] of Object.entries(columns)) {
    const rawVal = values[propKey];
    if (rawVal === undefined) continue;
    colSqls.push(sql.raw(`"${col.name}"`));
    if (is(rawVal, SQL)) {
      valSqls.push(rawVal);
    } else {
      const sqlType = col.getSQLType();
      if (rawVal === null) {
        valSqls.push(sql`null::${sql.raw(sqlType)}`);
      } else {
        const mapped = col.mapToDriverValue(rawVal);
        if (sqlType === "jsonb") {
          const jsonText = typeof mapped === "string" ? mapped : JSON.stringify(mapped);
          valSqls.push(sql`${jsonText}::jsonb`);
        } else {
          valSqls.push(sql`${mapped}::${sql.raw(sqlType)}`);
        }
      }
    }
  }
  return sql`INSERT INTO ${table} (${sql.join(colSqls, sql`, `)}) SELECT ${sql.join(valSqls, sql`, `)} FROM ${sql.raw(guardCteName)}`;
}

export function readWarmBoardChatPreflight(
  db: Db,
  input: {
    issueId: string;
    userId: string;
    checkInstanceAdmin: boolean;
  },
) {
  if (!canUseSingleStatementWarmChatIntake(db)) {
    return Promise.resolve(null);
  }
  const { issueId, userId, checkInstanceAdmin } = input;
  return db
    .select({
      agent: agents,
      companyStatus: companies.status,
      companyPausedAt: companies.pausedAt,
      projectFound: sql<boolean>`(${projects.id} is not null)`,
      projectPausedAt: projects.pausedAt,
      hasActiveMembership: sql<boolean>`exists (
        select 1 from ${companyMemberships} cm
        where cm.company_id = ${issues.companyId}
          and cm.principal_type = 'user'
          and cm.principal_id = ${userId}
          and cm.status = 'active'
      )`,
      isInstanceAdmin: checkInstanceAdmin
        ? sql<boolean>`exists (
            select 1 from ${instanceUserRoles} iur
            where iur.user_id = ${userId}
              and iur.role = 'instance_admin'
          )`
        : sql<boolean>`false`,
      hasActivePauseHoldInCompany: sql<boolean>`exists (
        select 1 from ${issueTreeHolds} hold
        where hold.company_id = ${issues.companyId}
          and hold.status = 'active'
          and hold.mode = 'pause'
      )`,
      hasAnyApplicableBudgetPolicy: sql<boolean>`(
        exists (
          select 1 from ${budgetPolicies} bp
          where bp.company_id = ${issues.companyId}
            and (
              (bp.scope_type = 'company' and bp.scope_id = ${issues.companyId})
              or (bp.scope_type = 'agent' and bp.scope_id = ${issues.conversationAgentId})
              or (${issues.projectId} is not null and bp.scope_type = 'project' and bp.scope_id = ${issues.projectId})
              or bp.scope_type = 'team'
            )
        )
        or exists (
          select 1 from ${budgetIncidents} bi
          where bi.company_id = ${issues.companyId}
            and bi.scope_type = 'team'
            and bi.threshold_type = 'hard'
            and bi.status = 'open'
        )
      )`,
      hasAnyDependencyCandidate: sql<boolean>`(
        exists (
          select 1 from ${issueRelations} ir
          where ir.company_id = ${issues.companyId}
            and ir.type = 'blocks'
            and (ir.related_issue_id = ${issues.id} or ir.issue_id = ${issues.id})
        )
        or exists (
          select 1 from ${issueRequirementLinks} irl
          where irl.company_id = ${issues.companyId}
            and irl.role = 'blocked_by'
            and irl.issue_id = ${issues.id}
        )
      )`,
      hasPendingPluginCleanup: sql<boolean>`exists (
        select 1 from ${environmentLeases} el
        where el.company_id = ${issues.companyId}
          and el.issue_id = ${issues.id}
          and el.status = 'pending_cleanup'
      )`,
      reportingChain: sql<AgentReportingChainRow[] | string>`case
        when ${agents.reportsTo} is not null
        then ${agentReportingChainJsonbSubquery(sql`${issues.companyId}`, sql`${agents.reportsTo}`)}
        else '[]'::jsonb
      end`,
      taskSession: sql<{
        id: string;
        updatedAtMicros: string;
        sessionDisplayId: string | null;
        sessionParamsJson: Record<string, unknown> | null;
      } | null>`(
        select jsonb_build_object(
          'id', ats.id,
          'updatedAtMicros', (extract(epoch from ats.updated_at) * 1000000)::bigint::text,
          'sessionDisplayId', ats.session_display_id,
          'sessionParamsJson', ats.session_params_json
        )
        from ${agentTaskSessions} ats
        where ats.company_id = ${issues.companyId}
          and ats.agent_id = ${issues.conversationAgentId}
          and ats.adapter_type = ${agents.adapterType}
          and ats.task_key = ${issueId}
        limit 1
      )`,
    })
    .from(issues)
    .innerJoin(companies, eq(companies.id, issues.companyId))
    .innerJoin(
      agents,
      and(
        eq(agents.id, issues.conversationAgentId),
        eq(agents.companyId, issues.companyId),
      ),
    )
    .leftJoin(
      projects,
      and(
        eq(projects.id, issues.projectId),
        eq(projects.companyId, issues.companyId),
      ),
    )
    .where(
      and(
        eq(issues.id, issueId),
        eq(issues.conversationUserId, userId),
        isNotNull(issues.conversationAgentId),
        sql`not exists (
          select 1 from ${dotAgentBindings} dab
          where dab.company_id = ${issues.companyId}
            and dab.agent_id = ${issues.conversationAgentId}
            and dab.revoked_at is null
            and dab.provider_kind in ('grok_bot', 'openai_dot', 'claude_duet')
        )`,
      ),
    )
    .limit(1)
    .then((rows) => (rows[0] as (typeof rows)[number] | undefined) ?? null);
}

export type WarmBoardChatPreflightResult = NonNullable<
  Awaited<ReturnType<typeof readWarmBoardChatPreflight>>
>;
