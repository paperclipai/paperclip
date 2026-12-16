import { and, eq, gte, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { activityLog, issues, type Db } from "@paperclipai/db";
import { sqlPositiveIntLiteral, textAsUuid } from "../database-id-filter.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import { dashboardActivityCondition, dashboardAuditConversationCondition } from "./responsibility-privacy.js";
import { skillAccessService } from "./skill-access.js";

export const AGENT_ACTIVITY_SUMMARY_DEFAULT_CAP = 200;
export const AGENT_ACTIVITY_SUMMARY_MAX_CAP = 500;

export const agentActivitySummaryQuerySchema = z.object({
  since: z.iso.datetime({ offset: true }),
  cap: z.preprocess(
    (value) => (value === undefined ? undefined : value === "" ? Number.NaN : Number(value)),
    z.number().int().min(1).max(AGENT_ACTIVITY_SUMMARY_MAX_CAP).default(AGENT_ACTIVITY_SUMMARY_DEFAULT_CAP),
  ),
});

export interface AgentActivitySummaryInput {
  companyId: string;
  agentId: string;
  since: Date;
  cap?: number;
  readCondition?: SQL<boolean>;
  skillCondition?: SQL;
  dashboardUserId?: string | null;
}

export interface AgentActivitySummaryResult {
  count: number;
  capped: boolean;
}

export function normalizeAgentActivitySummaryCap(cap: number | undefined): number {
  if (!Number.isFinite(cap)) return AGENT_ACTIVITY_SUMMARY_DEFAULT_CAP;
  return Math.max(1, Math.min(AGENT_ACTIVITY_SUMMARY_MAX_CAP, Math.floor(cap ?? AGENT_ACTIVITY_SUMMARY_DEFAULT_CAP)));
}

/**
 * Count visible activity_log entries for one agent since `since`, bounded at `cap + 1`
 * so callers can render exact counts up to `cap` and `${cap}+` when capped without
 * hydrating full activity rows or JSONB details.
 *
 * Visibility predicates match `activityService(db).list` for company activity reads:
 * company scope, agent filter, skill access, personal dashboard ownership,
 * personal conversation visibility (issues/comments/documents), exclusion of `case`
 * entities, and visible + readable issue checks.
 */
export async function countAgentActivitySince(
  db: Db,
  input: AgentActivitySummaryInput,
): Promise<AgentActivitySummaryResult> {
  const cap = normalizeAgentActivitySummaryCap(input.cap);
  const limitLiteral = sqlPositiveIntLiteral(cap + 1);
  const issueEntityUuid = sql<string | null>`case when ${activityLog.entityType} = 'issue' then ${textAsUuid(activityLog.entityId)} else null end`;
  const skillCondition = input.skillCondition
    ?? await skillAccessService(db).activityCondition(input.companyId);

  const conditions: SQL[] = [
    eq(activityLog.companyId, input.companyId),
    eq(activityLog.agentId, input.agentId),
    gte(activityLog.createdAt, input.since),
    skillCondition,
    dashboardActivityCondition(input.dashboardUserId),
    dashboardAuditConversationCondition(input.dashboardUserId, { joinedIssues: true }),
    sql<boolean>`${activityLog.entityType} <> 'case'`,
    or(
      sql`${activityLog.entityType} != 'issue'`,
      and(visibleIssueCondition(), input.readCondition ?? sql<boolean>`true`),
    )!,
  ];

  const matchedSubquery = sql`(
    select 1
    from ${activityLog}
    left join ${issues}
      on ${activityLog.entityType} = 'issue'
     and ${issues.companyId} = ${activityLog.companyId}
     and ${issues.id} = ${issueEntityUuid}
    where ${and(...conditions)}
    limit ${limitLiteral}
  ) as matched`;

  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(matchedSubquery);

  const rawCount = Number(row?.count ?? 0);
  return {
    count: Math.min(rawCount, cap),
    capped: rawCount > cap,
  };
}
