import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  approvals,
  budgetIncidents,
  decisions,
  heartbeatRuns,
  issueApprovals,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  joinRequests,
} from "@paperclipai/db";
import { isUuidLike, type AttentionSourceKind } from "@paperclipai/shared";
import { inUuidArray, textAsUuid, uuidArrayParam } from "../database-id-filter.js";
import {
  authorizationService,
  issuePrivacyMode,
  issueReadSqlCondition,
  type AuthorizationActor,
  type AuthorizationResource,
} from "./authorization.js";

export type DecisionSourceRef = {
  sourceKind: AttentionSourceKind;
  sourceId: string;
};

type ResolvedDecisionSource = {
  exists: boolean;
  issueId: string | null;
  ownerAgentId?: string | null;
  agentId?: string | null;
};

type IssueResourceRow = Extract<AuthorizationResource, { type: "issue" }>;

type VisibilityQueryRow = {
  row_kind: AttentionSourceKind | "__issue__";
  source_id: string;
  raw_issue_id: string | null;
  owner_agent_id: string | null;
  project_id: string | null;
  parent_id: string | null;
  assignee_agent_id: string | null;
};

const ISSUE_DIRECT_KINDS: readonly AttentionSourceKind[] = [
  "productivity_review",
  "blocker_attention",
  "review",
];

export function decisionSourceKey(sourceKind: AttentionSourceKind, sourceId: string): string {
  return `${sourceKind}:${sourceId}`;
}

function canonicalSourceKey(sourceKind: AttentionSourceKind, lowerId: string): string {
  return `${sourceKind}:${lowerId}`;
}

/**
 * Batch-resolves readable `(sourceKind, sourceId)` pairs for `actor` within
 * `companyId`, collapsing per-item source lookups, issue loads, and read
 * authorization decisions into O(sourceKinds) constant-bind (`= ANY($N::uuid[])`)
 * queries while preserving exact single-source authorization semantics.
 */
export async function resolveReadableDecisionSourceKeys(
  db: Db,
  actor: AuthorizationActor,
  companyId: string,
  sources: ReadonlyArray<DecisionSourceRef>,
): Promise<Set<string>> {
  if (sources.length === 0) return new Set();

  const idsByKind = new Map<AttentionSourceKind, Set<string>>();
  for (const source of sources) {
    if (!isUuidLike(source.sourceId)) continue;
    let bucket = idsByKind.get(source.sourceKind);
    if (!bucket) {
      bucket = new Set<string>();
      idsByKind.set(source.sourceKind, bucket);
    }
    bucket.add(source.sourceId.toLowerCase());
  }

  if (idsByKind.size === 0) return new Set();

  const authz = authorizationService(db);
  const useBoardSqlPushdown =
    actor.type === "board" &&
    !actor.authorizingUserId &&
    issuePrivacyMode() !== "shadow";

  if (useBoardSqlPushdown) {
    const companyDecision = await authz.decide({
      actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (!companyDecision.allowed) {
      return new Set();
    }
  }
  const boardIssueCondition = useBoardSqlPushdown
    ? await issueReadSqlCondition(db, actor)
    : null;

  const directIssueSet = new Set<string>();
  for (const kind of ISSUE_DIRECT_KINDS) {
    const ids = idsByKind.get(kind);
    if (!ids) continue;
    for (const id of ids) directIssueSet.add(id);
  }
  const directIssueIds = [...directIssueSet];

  const approvalIds = [...(idsByKind.get("approval") ?? [])];
  const decisionIds = [...(idsByKind.get("decision") ?? [])];
  const interactionIds = [...(idsByKind.get("issue_thread_interaction") ?? [])];
  const recoveryIds = [...(idsByKind.get("recovery_action") ?? [])];
  const failedRunIds = [...(idsByKind.get("failed_run") ?? [])];
  const agentAlertIds = [...(idsByKind.get("agent_error_alert") ?? [])];
  const joinRequestIds = [...(idsByKind.get("join_request") ?? [])];
  const budgetAlertIds = [...(idsByKind.get("budget_alert") ?? [])];

  const sourceArms: SQL[] = [];

  if (approvalIds.length > 0) {
    sourceArms.push(sql`
      select
        'approval'::text as row_kind,
        t.id::text as source_id,
        t.issue_id::text as raw_issue_id,
        t.issue_id as issue_uuid,
        null::text as owner_agent_id
      from (
        select distinct on (${approvals.id})
          ${approvals.id} as id,
          ${issueApprovals.issueId} as issue_id
        from ${approvals}
        left join ${issueApprovals}
          on ${issueApprovals.companyId} = ${companyId}
         and ${issueApprovals.approvalId} = ${approvals.id}
        where ${approvals.companyId} = ${companyId}
          and ${inUuidArray(approvals.id, approvalIds)}
        order by ${approvals.id}, ${issueApprovals.createdAt}, ${issueApprovals.issueId}
      ) t
    `);
  }

  if (decisionIds.length > 0) {
    sourceArms.push(sql`
      select
        'decision'::text as row_kind,
        ${decisions.id}::text as source_id,
        ${decisions.originIssueId}::text as raw_issue_id,
        ${decisions.originIssueId} as issue_uuid,
        null::text as owner_agent_id
      from ${decisions}
      where ${decisions.companyId} = ${companyId}
        and ${inUuidArray(decisions.id, decisionIds)}
    `);
  }

  if (interactionIds.length > 0) {
    sourceArms.push(sql`
      select
        'issue_thread_interaction'::text as row_kind,
        ${issueThreadInteractions.id}::text as source_id,
        ${issueThreadInteractions.issueId}::text as raw_issue_id,
        ${issueThreadInteractions.issueId} as issue_uuid,
        null::text as owner_agent_id
      from ${issueThreadInteractions}
      where ${issueThreadInteractions.companyId} = ${companyId}
        and ${inUuidArray(issueThreadInteractions.id, interactionIds)}
    `);
  }

  if (recoveryIds.length > 0) {
    sourceArms.push(sql`
      select
        'recovery_action'::text as row_kind,
        ${issueRecoveryActions.id}::text as source_id,
        ${issueRecoveryActions.sourceIssueId}::text as raw_issue_id,
        ${issueRecoveryActions.sourceIssueId} as issue_uuid,
        null::text as owner_agent_id
      from ${issueRecoveryActions}
      where ${issueRecoveryActions.companyId} = ${companyId}
        and ${inUuidArray(issueRecoveryActions.id, recoveryIds)}
    `);
  }

  if (failedRunIds.length > 0) {
    sourceArms.push(sql`
      select
        'failed_run'::text as row_kind,
        f.id::text as source_id,
        f.raw_issue_id as raw_issue_id,
        ${textAsUuid(sql`lower(f.raw_issue_id)`)} as issue_uuid,
        f.agent_id::text as owner_agent_id
      from (
        select
          ${heartbeatRuns.id} as id,
          ${heartbeatRuns.agentId} as agent_id,
          case
            when ${heartbeatRuns.contextSnapshot} is null or jsonb_typeof(${heartbeatRuns.contextSnapshot}) <> 'object' then null
            when jsonb_typeof(${heartbeatRuns.contextSnapshot}->'issueId') = 'string' then ${heartbeatRuns.contextSnapshot}->>'issueId'
            when jsonb_typeof(${heartbeatRuns.contextSnapshot}->'taskId') = 'string' then ${heartbeatRuns.contextSnapshot}->>'taskId'
            else null
          end as raw_issue_id
        from ${heartbeatRuns}
        where ${heartbeatRuns.companyId} = ${companyId}
          and ${inUuidArray(heartbeatRuns.id, failedRunIds)}
      ) f
    `);
  }

  if (agentAlertIds.length > 0) {
    sourceArms.push(sql`
      select
        'agent_error_alert'::text as row_kind,
        ${agents.id}::text as source_id,
        null::text as raw_issue_id,
        null::uuid as issue_uuid,
        null::text as owner_agent_id
      from ${agents}
      where ${agents.companyId} = ${companyId}
        and ${inUuidArray(agents.id, agentAlertIds)}
    `);
  }

  if (joinRequestIds.length > 0) {
    sourceArms.push(sql`
      select
        'join_request'::text as row_kind,
        ${joinRequests.id}::text as source_id,
        null::text as raw_issue_id,
        null::uuid as issue_uuid,
        null::text as owner_agent_id
      from ${joinRequests}
      where ${joinRequests.companyId} = ${companyId}
        and ${inUuidArray(joinRequests.id, joinRequestIds)}
    `);
  }

  if (budgetAlertIds.length > 0) {
    sourceArms.push(sql`
      select
        'budget_alert'::text as row_kind,
        ${budgetIncidents.id}::text as source_id,
        null::text as raw_issue_id,
        null::uuid as issue_uuid,
        null::text as owner_agent_id
      from ${budgetIncidents}
      where ${budgetIncidents.companyId} = ${companyId}
        and ${inUuidArray(budgetIncidents.id, budgetAlertIds)}
    `);
  }

  const hasDirectIssueSources = directIssueIds.length > 0;
  const hasIndirectIssueSources =
    approvalIds.length > 0 ||
    decisionIds.length > 0 ||
    interactionIds.length > 0 ||
    recoveryIds.length > 0 ||
    failedRunIds.length > 0;

  if (sourceArms.length === 0 && !hasDirectIssueSources) {
    return new Set();
  }

  const issueExtraFilter = boardIssueCondition ? sql`and ${boardIssueCondition}` : sql``;
  const issueProjection = useBoardSqlPushdown
    ? sql`
        null::uuid as project_id,
        null::uuid as parent_id,
        null::uuid as assignee_agent_id
      `
    : sql`
        ${issues.projectId} as project_id,
        ${issues.parentId} as parent_id,
        ${issues.assigneeAgentId} as assignee_agent_id
      `;

  let combinedQuery: SQL;
  if (sourceArms.length === 0) {
    combinedQuery = sql`
      select
        '__issue__'::text as row_kind,
        ${issues.id}::text as source_id,
        null::text as raw_issue_id,
        null::text as owner_agent_id,
        ${issueProjection}
      from ${issues}
      where ${issues.companyId} = ${companyId}
        and ${issues.hiddenAt} is null
        and ${inUuidArray(issues.id, directIssueIds)}
        ${issueExtraFilter}
    `;
  } else if (!hasDirectIssueSources && !hasIndirectIssueSources) {
    combinedQuery = sql`
      with resolved_sources as (
        ${sql.join(sourceArms, sql` union all `)}
      )
      select
        rs.row_kind,
        rs.source_id,
        rs.raw_issue_id,
        rs.owner_agent_id,
        null::uuid as project_id,
        null::uuid as parent_id,
        null::uuid as assignee_agent_id
      from resolved_sources rs
    `;
  } else {
    const issueIdFilter =
      hasDirectIssueSources && hasIndirectIssueSources
        ? sql`${issues.id} = any(array(
            select unnest(${uuidArrayParam(directIssueIds)})
            union all
            select rs.issue_uuid from resolved_sources rs where rs.issue_uuid is not null
          ))`
        : hasDirectIssueSources
          ? inUuidArray(issues.id, directIssueIds)
          : sql`${issues.id} = any(array(
              select rs.issue_uuid from resolved_sources rs where rs.issue_uuid is not null
            ))`;

    combinedQuery = sql`
      with resolved_sources as (
        ${sql.join(sourceArms, sql` union all `)}
      ),
      visible_issues as (
        select
          ${issues.id} as issue_id,
          ${issueProjection}
        from ${issues}
        where ${issues.companyId} = ${companyId}
          and ${issues.hiddenAt} is null
          and ${issueIdFilter}
          ${issueExtraFilter}
      )
      select
        rs.row_kind,
        rs.source_id,
        rs.raw_issue_id,
        rs.owner_agent_id,
        null::uuid as project_id,
        null::uuid as parent_id,
        null::uuid as assignee_agent_id
      from resolved_sources rs
      union all
      select
        '__issue__'::text as row_kind,
        vi.issue_id::text as source_id,
        null::text as raw_issue_id,
        null::text as owner_agent_id,
        vi.project_id,
        vi.parent_id,
        vi.assignee_agent_id
      from visible_issues vi
    `;
  }

  const queryRows = (await db.execute(combinedQuery)) as unknown as VisibilityQueryRow[];

  const resolvedByCanonicalKey = new Map<string, ResolvedDecisionSource>();
  const visibleIssuesByLowerId = new Map<string, IssueResourceRow>();
  const referencedLowerIssueIds = new Set<string>(directIssueIds);

  for (const row of queryRows) {
    if (row.row_kind === "__issue__") {
      const lowerId = row.source_id.toLowerCase();
      visibleIssuesByLowerId.set(lowerId, {
        type: "issue",
        issueId: row.source_id,
        companyId,
        projectId: row.project_id,
        parentIssueId: row.parent_id,
        assigneeAgentId: row.assignee_agent_id,
      });
      continue;
    }

    const lowerId = row.source_id.toLowerCase();
    resolvedByCanonicalKey.set(canonicalSourceKey(row.row_kind, lowerId), {
      exists: true,
      issueId: row.raw_issue_id ?? null,
      ownerAgentId: row.owner_agent_id ?? null,
      agentId: row.row_kind === "agent_error_alert" ? row.source_id : undefined,
    });
    if (row.raw_issue_id && isUuidLike(row.raw_issue_id)) {
      referencedLowerIssueIds.add(row.raw_issue_id.toLowerCase());
    }
  }

  const issueResourcesByLowerId = new Map<string, IssueResourceRow>();
  for (const lowerId of referencedLowerIssueIds) {
    const resource = visibleIssuesByLowerId.get(lowerId);
    if (resource) {
      issueResourcesByLowerId.set(lowerId, resource);
    }
  }

  for (const kind of ISSUE_DIRECT_KINDS) {
    const ids = idsByKind.get(kind);
    if (!ids) continue;
    for (const lowerId of ids) {
      const resource = issueResourcesByLowerId.get(lowerId);
      if (resource?.issueId) {
        resolvedByCanonicalKey.set(canonicalSourceKey(kind, lowerId), {
          exists: true,
          issueId: resource.issueId,
        });
      }
    }
  }

  if (resolvedByCanonicalKey.size === 0) return new Set();

  if (useBoardSqlPushdown) {
    const readableKeys = new Set<string>();
    for (const input of sources) {
      if (!isUuidLike(input.sourceId)) continue;
      const lowerId = input.sourceId.toLowerCase();
      const source = resolvedByCanonicalKey.get(canonicalSourceKey(input.sourceKind, lowerId));
      if (!source?.exists) continue;
      const allowed = source.issueId
        ? isUuidLike(source.issueId) && issueResourcesByLowerId.has(source.issueId.toLowerCase())
        : true;
      if (allowed) {
        readableKeys.add(decisionSourceKey(input.sourceKind, input.sourceId));
      }
    }
    return readableKeys;
  }

  const uniqueIssueEntries = [...issueResourcesByLowerId.entries()];
  let needsCompanyScopeDecision = false;
  const uniqueAgentAlertsByLowerId = new Map<string, string>();

  for (const [key, source] of resolvedByCanonicalKey.entries()) {
    if (!source.exists) continue;
    if (source.issueId) continue;
    const colonIdx = key.indexOf(":");
    const sourceKind = key.slice(0, colonIdx) as AttentionSourceKind;
    if (sourceKind === "agent_error_alert" && source.agentId) {
      uniqueAgentAlertsByLowerId.set(source.agentId.toLowerCase(), source.agentId);
      continue;
    }
    if (sourceKind === "failed_run" && actor.type === "agent") {
      continue;
    }
    if (actor.type === "board") {
      needsCompanyScopeDecision = true;
    }
  }

  const uniqueAgentEntries = [...uniqueAgentAlertsByLowerId.entries()];
  const batchReadResources: Array<
    Extract<AuthorizationResource, { type: "issue" | "company" | "agent" }>
  > = uniqueIssueEntries.map(([, resource]) => resource);
  if (needsCompanyScopeDecision) {
    batchReadResources.push({ type: "company", companyId });
  }
  for (const [, agentId] of uniqueAgentEntries) {
    batchReadResources.push({ type: "agent", companyId, agentId });
  }

  const batchDecisions =
    batchReadResources.length > 0 ? await authz.decideReads(actor, batchReadResources) : [];

  const issueAllowedByLowerId = new Map<string, boolean>();
  for (let i = 0; i < uniqueIssueEntries.length; i++) {
    issueAllowedByLowerId.set(uniqueIssueEntries[i]![0], batchDecisions[i]?.allowed ?? false);
  }
  const companyDecisionOffset = uniqueIssueEntries.length;
  const companyScopeAllowed = needsCompanyScopeDecision
    ? (batchDecisions[companyDecisionOffset]?.allowed ?? false)
    : false;
  const agentDecisionOffset = companyDecisionOffset + (needsCompanyScopeDecision ? 1 : 0);
  const agentAllowedByLowerId = new Map<string, boolean>();
  for (let i = 0; i < uniqueAgentEntries.length; i++) {
    agentAllowedByLowerId.set(
      uniqueAgentEntries[i]![0],
      batchDecisions[agentDecisionOffset + i]?.allowed ?? false,
    );
  }

  const readableKeys = new Set<string>();
  for (const input of sources) {
    if (!isUuidLike(input.sourceId)) continue;
    const lowerId = input.sourceId.toLowerCase();
    const source = resolvedByCanonicalKey.get(canonicalSourceKey(input.sourceKind, lowerId));
    if (!source?.exists) continue;

    let allowed = false;
    if (source.issueId) {
      allowed = isUuidLike(source.issueId)
        ? (issueAllowedByLowerId.get(source.issueId.toLowerCase()) ?? false)
        : false;
    } else if (input.sourceKind === "agent_error_alert" && source.agentId) {
      allowed = agentAllowedByLowerId.get(source.agentId.toLowerCase()) ?? false;
    } else if (input.sourceKind === "failed_run" && actor.type === "agent") {
      allowed = Boolean(
        source.ownerAgentId &&
          actor.agentId &&
          source.ownerAgentId.toLowerCase() === actor.agentId.toLowerCase(),
      );
    } else if (actor.type === "board") {
      allowed = companyScopeAllowed;
    }

    if (allowed) {
      readableKeys.add(decisionSourceKey(input.sourceKind, input.sourceId));
    }
  }

  return readableKeys;
}

export async function canReadDecisionSource(
  db: Db,
  actor: AuthorizationActor,
  companyId: string,
  sourceKind: AttentionSourceKind,
  sourceId: string,
): Promise<boolean> {
  const readable = await resolveReadableDecisionSourceKeys(db, actor, companyId, [
    { sourceKind, sourceId },
  ]);
  return readable.has(decisionSourceKey(sourceKind, sourceId));
}
