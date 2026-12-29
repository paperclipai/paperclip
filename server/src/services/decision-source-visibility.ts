import { and, eq, inArray, isNull, sql } from "drizzle-orm";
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
import {
  authorizationService,
  READ_DECISION_CONCURRENCY,
  type AuthorizationActor,
  type AuthorizationResource,
} from "./authorization.js";

const BATCH_CHUNK_SIZE = 500;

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

export function decisionSourceKey(sourceKind: AttentionSourceKind, sourceId: string): string {
  return `${sourceKind}:${sourceId}`;
}

function canonicalSourceKey(sourceKind: AttentionSourceKind, lowerId: string): string {
  return `${sourceKind}:${lowerId}`;
}

function chunked<T>(values: readonly T[], size = BATCH_CHUNK_SIZE): T[][] {
  const out: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) {
    out.push(values.slice(offset, offset + size));
  }
  return out;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (!failed && next < items.length) {
        const index = next++;
        try {
          results[index] = await mapper(items[index]!);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );
  return results;
}

/**
 * Batch-resolves readable `(sourceKind, sourceId)` pairs for `actor` within
 * `companyId`, collapsing per-item source lookups, issue loads, and read
 * authorization decisions into O(sourceKinds) batched queries while preserving
 * exact single-source authorization semantics.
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

  const resolvedByCanonicalKey = new Map<string, ResolvedDecisionSource>();
  const referencedIssueIds = new Set<string>();

  const issueDirectKinds: readonly AttentionSourceKind[] = [
    "productivity_review",
    "blocker_attention",
    "review",
  ];
  for (const kind of issueDirectKinds) {
    const ids = idsByKind.get(kind);
    if (!ids) continue;
    for (const id of ids) referencedIssueIds.add(id);
  }

  const tasks: Array<Promise<void>> = [];

  const approvalIds = [...(idsByKind.get("approval") ?? [])];
  if (approvalIds.length > 0) {
    tasks.push(
      (async () => {
        for (const chunk of chunked(approvalIds)) {
          const rows = await db
            .select({ id: approvals.id, issueId: issueApprovals.issueId })
            .from(approvals)
            .leftJoin(
              issueApprovals,
              and(eq(issueApprovals.companyId, companyId), eq(issueApprovals.approvalId, approvals.id)),
            )
            .where(and(eq(approvals.companyId, companyId), inArray(approvals.id, chunk)))
            .orderBy(approvals.id, issueApprovals.createdAt, issueApprovals.issueId);
          for (const row of rows) {
            const key = canonicalSourceKey("approval", row.id.toLowerCase());
            if (!resolvedByCanonicalKey.has(key)) {
              resolvedByCanonicalKey.set(key, { exists: true, issueId: row.issueId ?? null });
              if (row.issueId) referencedIssueIds.add(row.issueId.toLowerCase());
            }
          }
        }
      })(),
    );
  }

  const decisionIds = [...(idsByKind.get("decision") ?? [])];
  if (decisionIds.length > 0) {
    tasks.push(
      (async () => {
        for (const chunk of chunked(decisionIds)) {
          const rows = await db
            .select({ id: decisions.id, issueId: decisions.originIssueId })
            .from(decisions)
            .where(and(eq(decisions.companyId, companyId), inArray(decisions.id, chunk)));
          for (const row of rows) {
            resolvedByCanonicalKey.set(canonicalSourceKey("decision", row.id.toLowerCase()), {
              exists: true,
              issueId: row.issueId ?? null,
            });
            if (row.issueId) referencedIssueIds.add(row.issueId.toLowerCase());
          }
        }
      })(),
    );
  }

  const interactionIds = [...(idsByKind.get("issue_thread_interaction") ?? [])];
  if (interactionIds.length > 0) {
    tasks.push(
      (async () => {
        for (const chunk of chunked(interactionIds)) {
          const rows = await db
            .select({ id: issueThreadInteractions.id, issueId: issueThreadInteractions.issueId })
            .from(issueThreadInteractions)
            .where(and(eq(issueThreadInteractions.companyId, companyId), inArray(issueThreadInteractions.id, chunk)));
          for (const row of rows) {
            resolvedByCanonicalKey.set(canonicalSourceKey("issue_thread_interaction", row.id.toLowerCase()), {
              exists: true,
              issueId: row.issueId ?? null,
            });
            if (row.issueId) referencedIssueIds.add(row.issueId.toLowerCase());
          }
        }
      })(),
    );
  }

  const recoveryIds = [...(idsByKind.get("recovery_action") ?? [])];
  if (recoveryIds.length > 0) {
    tasks.push(
      (async () => {
        for (const chunk of chunked(recoveryIds)) {
          const rows = await db
            .select({ id: issueRecoveryActions.id, issueId: issueRecoveryActions.sourceIssueId })
            .from(issueRecoveryActions)
            .where(and(eq(issueRecoveryActions.companyId, companyId), inArray(issueRecoveryActions.id, chunk)));
          for (const row of rows) {
            resolvedByCanonicalKey.set(canonicalSourceKey("recovery_action", row.id.toLowerCase()), {
              exists: true,
              issueId: row.issueId ?? null,
            });
            if (row.issueId) referencedIssueIds.add(row.issueId.toLowerCase());
          }
        }
      })(),
    );
  }

  const failedRunIds = [...(idsByKind.get("failed_run") ?? [])];
  if (failedRunIds.length > 0) {
    tasks.push(
      (async () => {
        for (const chunk of chunked(failedRunIds)) {
          // Extract only issueId/taskId strings in SQL instead of transferring
          // large TOASTed context_snapshot blobs over the wire.
          const rows = await db
            .select({
              id: heartbeatRuns.id,
              agentId: heartbeatRuns.agentId,
              issueId: sql<string | null>`case
                when jsonb_typeof(${heartbeatRuns.contextSnapshot}->'issueId') = 'string' then ${heartbeatRuns.contextSnapshot}->>'issueId'
                when jsonb_typeof(${heartbeatRuns.contextSnapshot}->'taskId') = 'string' then ${heartbeatRuns.contextSnapshot}->>'taskId'
                else null
              end`,
            })
            .from(heartbeatRuns)
            .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, chunk)));
          for (const row of rows) {
            resolvedByCanonicalKey.set(canonicalSourceKey("failed_run", row.id.toLowerCase()), {
              exists: true,
              issueId: row.issueId ?? null,
              ownerAgentId: row.agentId ?? null,
            });
            if (row.issueId && isUuidLike(row.issueId)) {
              referencedIssueIds.add(row.issueId.toLowerCase());
            }
          }
        }
      })(),
    );
  }

  const agentAlertIds = [...(idsByKind.get("agent_error_alert") ?? [])];
  if (agentAlertIds.length > 0) {
    tasks.push(
      (async () => {
        for (const chunk of chunked(agentAlertIds)) {
          const rows = await db
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.companyId, companyId), inArray(agents.id, chunk)));
          for (const row of rows) {
            resolvedByCanonicalKey.set(canonicalSourceKey("agent_error_alert", row.id.toLowerCase()), {
              exists: true,
              issueId: null,
              agentId: row.id,
            });
          }
        }
      })(),
    );
  }

  const joinRequestIds = [...(idsByKind.get("join_request") ?? [])];
  if (joinRequestIds.length > 0) {
    tasks.push(
      (async () => {
        for (const chunk of chunked(joinRequestIds)) {
          const rows = await db
            .select({ id: joinRequests.id })
            .from(joinRequests)
            .where(and(eq(joinRequests.companyId, companyId), inArray(joinRequests.id, chunk)));
          for (const row of rows) {
            resolvedByCanonicalKey.set(canonicalSourceKey("join_request", row.id.toLowerCase()), {
              exists: true,
              issueId: null,
            });
          }
        }
      })(),
    );
  }

  const budgetAlertIds = [...(idsByKind.get("budget_alert") ?? [])];
  if (budgetAlertIds.length > 0) {
    tasks.push(
      (async () => {
        for (const chunk of chunked(budgetAlertIds)) {
          const rows = await db
            .select({ id: budgetIncidents.id })
            .from(budgetIncidents)
            .where(and(eq(budgetIncidents.companyId, companyId), inArray(budgetIncidents.id, chunk)));
          for (const row of rows) {
            resolvedByCanonicalKey.set(canonicalSourceKey("budget_alert", row.id.toLowerCase()), {
              exists: true,
              issueId: null,
            });
          }
        }
      })(),
    );
  }

  await Promise.all(tasks);

  const issueResourcesByLowerId = new Map<string, IssueResourceRow>();
  if (referencedIssueIds.size > 0) {
    for (const chunk of chunked([...referencedIssueIds])) {
      const rows = await db
        .select({
          issueId: issues.id,
          companyId: issues.companyId,
          projectId: issues.projectId,
          parentIssueId: issues.parentId,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          originKind: issues.originKind,
          originId: issues.originId,
          status: issues.status,
        })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), inArray(issues.id, chunk), isNull(issues.hiddenAt)));
      for (const row of rows) {
        const lowerId = row.issueId.toLowerCase();
        issueResourcesByLowerId.set(lowerId, { type: "issue", ...row });
      }
    }
  }

  // Populate direct issue source kinds from the single batched issues load.
  for (const kind of issueDirectKinds) {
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

  const authz = authorizationService(db);
  const uniqueIssueEntries = [...issueResourcesByLowerId.entries()];
  let needsCompanyScopeDecision = false;
  const uniqueAgentAlertIds = new Set<string>();

  for (const [key, source] of resolvedByCanonicalKey.entries()) {
    if (!source.exists) continue;
    if (source.issueId) continue;
    const colonIdx = key.indexOf(":");
    const sourceKind = key.slice(0, colonIdx) as AttentionSourceKind;
    if (sourceKind === "agent_error_alert" && source.agentId) {
      uniqueAgentAlertIds.add(source.agentId);
      continue;
    }
    if (sourceKind === "failed_run" && actor.type === "agent") {
      continue;
    }
    if (actor.type === "board") {
      needsCompanyScopeDecision = true;
    }
  }

  const batchReadResources: Array<Extract<AuthorizationResource, { type: "issue" | "company" }>> =
    uniqueIssueEntries.map(([, resource]) => resource);
  if (needsCompanyScopeDecision) {
    batchReadResources.push({ type: "company", companyId });
  }

  const [batchDecisions, agentDecisions] = await Promise.all([
    batchReadResources.length > 0 ? authz.decideReads(actor, batchReadResources) : Promise.resolve([]),
    uniqueAgentAlertIds.size > 0
      ? mapWithConcurrency([...uniqueAgentAlertIds], READ_DECISION_CONCURRENCY, async (agentId) => ({
          lowerId: agentId.toLowerCase(),
          allowed: (
            await authz.decide({
              actor,
              action: "agent:read",
              resource: { type: "agent", companyId, agentId },
            })
          ).allowed,
        }))
      : Promise.resolve([]),
  ]);

  const issueAllowedByLowerId = new Map<string, boolean>();
  for (let i = 0; i < uniqueIssueEntries.length; i++) {
    issueAllowedByLowerId.set(uniqueIssueEntries[i]![0], batchDecisions[i]?.allowed ?? false);
  }
  const companyScopeAllowed = needsCompanyScopeDecision
    ? (batchDecisions[uniqueIssueEntries.length]?.allowed ?? false)
    : false;
  const agentAllowedByLowerId = new Map<string, boolean>(
    agentDecisions.map((entry) => [entry.lowerId, entry.allowed]),
  );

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
