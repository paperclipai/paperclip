import { notifyApprovalWork } from "./approval-work-notifications.js";
import { RECOVERY_ORIGIN_KINDS, parseIssueGraphLivenessIncidentKey } from "./recovery/origins.js";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { AttentionSourceKind } from "@paperclipai/shared";
import { isCanonicalUuid } from "../database-id-filter.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";

export const ATTENTION_RETENTION_MAX_ISSUE_IDS = 100;
const UUID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
export type AttentionRetentionScope = { companyId?: string; sourceKind?: AttentionSourceKind;
  issueId?: string; issueIds?: string[]; sourceId?: string };

export async function notifyAttentionRetentionWork(transaction: object, scope: AttentionRetentionScope = {}) {
  const issueIds = [...new Set([...(scope.issueIds ?? []), ...(scope.issueId ? [scope.issueId] : [])])].sort();
  await notifyDeliveryWork(transaction, DELIVERY_QUEUES.attentionRetention, JSON.stringify({
    companyId: scope.companyId, sourceKind: scope.sourceKind, sourceId: scope.sourceId,
    issueId: issueIds.length === 1 ? issueIds[0] : undefined,
    issueIds: issueIds.length > 1 && issueIds.length <= ATTENTION_RETENTION_MAX_ISSUE_IDS ? issueIds : undefined,
  }));
}

function readIssueAttentionRetentionGraph(database: Db, companyId: string, seedIds: string[]) {
  return database.execute<{ issueId: string; isSeed: boolean; originKind: string | null; originId: string | null }>(sql`
    with recursive seed as (
      select id, origin_kind, origin_id from issues
      where company_id = ${companyId}::uuid and id = any(${sql.param(seedIds)}::uuid[])
    ), affected(id) as (
      select id from seed
      union
      select parent.id from affected current cross join lateral (
        (select related_issue_id as id from issue_relations where company_id = ${companyId}::uuid
          and issue_id = current.id and type = 'blocks' limit ${ATTENTION_RETENTION_MAX_ISSUE_IDS + 1})
        union all select parent_id from issues where company_id = ${companyId}::uuid
          and id = current.id and parent_id is not null
      ) parent
    )
    select bounded.id::text as "issueId", seed.id is not null as "isSeed",
      seed.origin_kind as "originKind", seed.origin_id as "originId"
    from (select id from affected limit ${ATTENTION_RETENTION_MAX_ISSUE_IDS + 1}) bounded
    left join seed on seed.id = bounded.id
  `);
}

export async function notifyIssueAttentionRetentionWork(transaction: object,
  scope: { companyId: string; parentId?: string | null; originKind?: string | null; originId?: string | null } & (
    { issueId?: string; issueIds?: readonly string[]; runId?: string; newIssueId?: never }
    | { newIssueId: string; issueId?: never; issueIds?: never; runId?: never }
  )) {
  const database = transaction as Db;
  const seeds = [...new Set([
    scope.issueId,
    scope.parentId,
    ...(scope.issueIds ?? []),
  ].filter((id): id is string => Boolean(id)))];
  if (!seeds.length && scope.runId) {
    const rows = await database.execute(sql`select issue_id::text as id from heartbeat_runs
      where company_id = ${scope.companyId}::uuid and id = ${scope.runId}::uuid and issue_id is not null
      union select native_issue_id::text from heartbeat_runs
      where company_id = ${scope.companyId}::uuid and id = ${scope.runId}::uuid and native_issue_id is not null
      union select issue.id::text from heartbeat_runs run
        cross join lateral (select coalesce(run.context_snapshot->>'issueId', run.context_snapshot->>'taskId') as saved) context
        inner join issues issue on issue.company_id = run.company_id
          and issue.id = case when context.saved ~* ${UUID_PATTERN} then context.saved::uuid end
      where run.company_id = ${scope.companyId}::uuid and run.id = ${scope.runId}::uuid`);
    for (const row of rows) seeds.push(row.id as string);
  }
  if (!seeds.length && !scope.newIssueId) return notifyAttentionRetentionWork(transaction, { companyId: scope.companyId });
  const affected = seeds.length > 0 ? await readIssueAttentionRetentionGraph(database, scope.companyId, seeds) : [];
  if (affected.length > ATTENTION_RETENTION_MAX_ISSUE_IDS) {
    return notifyAttentionRetentionWork(transaction, { companyId: scope.companyId });
  }
  const seedOrigins = new Map(affected.filter(row => row.isSeed).map(row => [row.issueId, row]));
  if (seeds.some(id => !seedOrigins.has(id.toLowerCase()))) {
    return notifyAttentionRetentionWork(transaction, { companyId: scope.companyId });
  }
  const current = scope.issueId ? seedOrigins.get(scope.issueId.toLowerCase()) : undefined;
  const origins = [...seedOrigins.values(), { originKind: scope.originKind ?? current?.originKind, originId: scope.originId ?? current?.originId }];
  const references: string[] = [];
  for (const source of origins) {
    if (source.originKind === RECOVERY_ORIGIN_KINDS.strandedIssueRecovery && typeof source.originId === "string") {
      references.push(source.originId);
    }
    const incident = source.originKind === RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation
      ? parseIssueGraphLivenessIncidentKey(source.originId) : null;
    if (incident?.companyId === scope.companyId) references.push(incident.issueId, incident.leafIssueId);
  }
  const ids = new Set(affected.map(row => row.issueId));
  if (scope.newIssueId) ids.add(scope.newIssueId);
  const newReferences = references.filter(id => isCanonicalUuid(id) && !ids.has(id));
  if (newReferences.length > 0) {
    const recovery = await readIssueAttentionRetentionGraph(database, scope.companyId, newReferences);
    for (const row of recovery) ids.add(row.issueId);
  }
  await notifyAttentionRetentionWork(transaction, { companyId: scope.companyId,
    issueIds: ids.size <= ATTENTION_RETENTION_MAX_ISSUE_IDS ? [...ids] : undefined,
  });
}

export async function notifyRetentionWork(transaction: object, kind: AttentionSourceKind, scope: { companyId?: string; sourceId?: string } = {}) {
  if (kind === "approval") await notifyDeliveryWork(transaction, DELIVERY_QUEUES.approvalRetention);
  if (kind === "join_request") await notifyDeliveryWork(transaction, DELIVERY_QUEUES.joinRequestRetention);
  if (kind !== "approval" && kind !== "join_request") await notifyAttentionRetentionWork(transaction, { ...scope, sourceKind: kind,
    sourceId: kind === "blocker_attention" ? undefined : scope.sourceId });
}

export async function notifyCompanyRetentionWork(transaction: object, companyId: string) {
  await notifyAttentionRetentionWork(transaction, { companyId });
  await notifyApprovalWork(transaction, companyId);
  await notifyRetentionWork(transaction, "join_request");
}

export function writeJoinRequestChange<T>(db: Db, write: (transaction: Db) => Promise<T>): Promise<T> {
  return db.transaction(async tx => {
    await notifyRetentionWork(tx, "join_request");
    return write(tx as unknown as Db);
  });
}
