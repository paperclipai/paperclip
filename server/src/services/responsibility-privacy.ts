import { sql } from "drizzle-orm";
import { activityLog, issueComments, issueDocuments, issues } from "@paperclipai/db";
import { textAsUuid } from "../database-id-filter.js";
import type { AuthorizationActor } from "./authorization.js";
import { isCloudSupportSession, isSkillTestTaskHiddenFrom } from "./cloud-support-session.js";

const conversationKinds = [
  "responsibility_dashboard",
  "responsibility_bar",
  "responsibility_status_update",
  "automation_conversation",
  "onboarding_chat",
] as const;
export function isPersonalDashboardConversation(kind: string | null) {
  return kind !== null && (conversationKinds as readonly string[]).includes(kind);
}

export type DashboardConversationFields = {
  originKind?: string | null;
  originId?: string | null;
  responsibleUserId?: string | null;
  assigneeAgentId?: string | null;
};

export function dashboardConversationReadable(actor: AuthorizationActor, issue: DashboardConversationFields) {
  if (isSkillTestTaskHiddenFrom(actor, issue)) return false;
  if (!isPersonalDashboardConversation(issue.originKind ?? null)) return true;
  const ownerId = issue.originKind === "responsibility_dashboard" ? issue.originId : issue.responsibleUserId;
  if (!ownerId) return false;
  if (actor.type === "board") return actor.userId === ownerId;
  return actor.type === "agent" && !!issue.assigneeAgentId && actor.agentId === issue.assigneeAgentId
    && (!actor.onBehalfOfUserId || actor.onBehalfOfUserId === ownerId)
    && (!actor.authorizingUserId || actor.authorizingUserId === ownerId);
}

const personalConversationKinds = sql.join(
  conversationKinds.map((kind) => sql.raw(`'${kind.replaceAll("'", "''")}'`)),
  sql`, `,
);

export function dashboardConversationConditionForBoard(
  userId: string | ReturnType<typeof sql.placeholder> | null,
  cloudSupportSession: boolean,
) {
  const owner = sql`case when ${issues.originKind} = 'responsibility_dashboard' then ${issues.originId} else ${issues.responsibleUserId} end`;
  const allowed = sql`${owner} = ${userId}`;
  // Strictly true or false: callers like approvalReadSqlCondition and
  // executionWorkspaceReadSqlCondition negate issueReadSqlCondition.
  const personal = sql<boolean>`coalesce(${issues.originKind} not in (${personalConversationKinds}) or (${owner} is not null and ${allowed}), false)`;
  return cloudSupportSession ? sql<boolean>`(${personal} and ${issues.originKind} is distinct from 'skill_test')` : personal;
}

export function dashboardConversationCondition(actor: AuthorizationActor) {
  if (actor.type === "board") {
    return dashboardConversationConditionForBoard(actor.userId ?? null, isCloudSupportSession(actor));
  }
  const owner = sql`case when ${issues.originKind} = 'responsibility_dashboard' then ${issues.originId} else ${issues.responsibleUserId} end`;
  const allowed = actor.type === "agent" ? sql`${issues.assigneeAgentId} = ${actor.agentId ?? null}
      and ${actor.onBehalfOfUserId ? sql`${owner} = ${actor.onBehalfOfUserId}` : sql`true`}
      and ${actor.authorizingUserId ? sql`${owner} = ${actor.authorizingUserId}` : sql`true`}` : sql`false`;
  // Strictly true or false: callers like approvalReadSqlCondition and
  // executionWorkspaceReadSqlCondition negate issueReadSqlCondition.
  const personal = sql<boolean>`coalesce(${issues.originKind} not in (${personalConversationKinds}) or (${owner} is not null and ${allowed}), false)`;
  return isCloudSupportSession(actor) ? sql<boolean>`(${personal} and ${issues.originKind} is distinct from 'skill_test')` : personal;
}

const entities = ["responsibility", "responsibility_area", "responsibility_dashboard_version"];
export function isDashboardActivity(entityType: unknown) {
  return typeof entityType === "string" && entities.includes(entityType);
}

/** Activity without a current owner stays in the audit store and is invisible in company feeds. */
export function dashboardActivityCondition(userId?: string | null) {
  const ordinary = sql`${activityLog.entityType} not in ('responsibility', 'responsibility_area', 'responsibility_dashboard_version')`;
  if (!userId) return sql<boolean>`${ordinary}`;
  const entityUuid = textAsUuid(activityLog.entityId);
  return sql<boolean>`(${ordinary} or case ${activityLog.entityType}
    when 'responsibility' then exists (select 1 from responsibilities r where r.id = ${entityUuid} and r.company_id = ${activityLog.companyId} and r.owner_user_id = ${userId})
    when 'responsibility_area' then exists (select 1 from responsibility_areas a where a.id = ${entityUuid} and a.company_id = ${activityLog.companyId} and a.owner_user_id = ${userId})
    when 'responsibility_dashboard_version' then exists (select 1 from responsibility_dashboard_versions v where v.id = ${entityUuid} and v.company_id = ${activityLog.companyId} and v.owner_user_id = ${userId})
    else false end)`;
}

/** Audit entries can refer to a conversation directly, through a comment or through a document. */
export function dashboardAuditConversationCondition(
  userId?: string | null,
  options?: { joinedIssues?: boolean },
) {
  const entityUuid = textAsUuid(activityLog.entityId);
  const unownedByViewer = (alias: "i") =>
    userId
      ? sql`(case when ${sql.raw(alias)}.origin_kind = 'responsibility_dashboard' then ${sql.raw(alias)}.origin_id else ${sql.raw(alias)}.responsible_user_id end) is distinct from ${userId}`
      : sql`true`;
  const joinedUnownedByViewer = userId
    ? sql`(case when ${issues.originKind} = 'responsibility_dashboard' then ${issues.originId} else ${issues.responsibleUserId} end) is distinct from ${userId}`
    : sql`true`;

  const issueWhenBranch = options?.joinedIssues
    ? sql`not coalesce(${issues.id} is not null and ${issues.originKind} in (${personalConversationKinds}) and (${joinedUnownedByViewer}), false)`
    : sql`not exists (
        select 1
        from ${issues} i
        where i.company_id = ${activityLog.companyId}
          and i.id = ${entityUuid}
          and i.origin_kind in (${personalConversationKinds})
          and ${unownedByViewer("i")}
      )`;

  return sql<boolean>`case ${activityLog.entityType}
    when 'issue' then ${issueWhenBranch}
    when 'issue_comment' then not exists (
      select 1
      from ${issueComments} c
      inner join ${issues} i
        on i.company_id = ${activityLog.companyId}
       and i.id = c.issue_id
      where c.company_id = ${activityLog.companyId}
        and c.id = ${entityUuid}
        and i.origin_kind in (${personalConversationKinds})
        and ${unownedByViewer("i")}
    )
    when 'issue_document' then not exists (
      select 1
      from (
        select d.issue_id
        from ${issueDocuments} d
        where d.company_id = ${activityLog.companyId}
          and d.id = ${entityUuid}
        union all
        select d.issue_id
        from ${issueDocuments} d
        where d.company_id = ${activityLog.companyId}
          and d.document_id = ${entityUuid}
      ) matched_doc
      inner join ${issues} i
        on i.company_id = ${activityLog.companyId}
       and i.id = matched_doc.issue_id
      where i.origin_kind in (${personalConversationKinds})
        and ${unownedByViewer("i")}
    )
    else true end`;
}
