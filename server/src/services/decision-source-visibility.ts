import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  approvals,
  budgetIncidents,
  decisions,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  joinRequests,
} from "@paperclipai/db";
import { extractUserMentionIds, isUuidLike, type AttentionSourceKind } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import {
  authorizationService,
  type AuthorizationActor,
  type AuthorizationResource,
} from "./authorization.js";
import { attentionIssueCondition } from "./issue-visibility.js";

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

export function parseMentionSourceId(sourceId: string): { commentId: string; userId: string } | null {
  const separator = sourceId.lastIndexOf(":");
  if (separator <= 0 || separator === sourceId.length - 1) return null;
  return { commentId: sourceId.slice(0, separator), userId: sourceId.slice(separator + 1) };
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

  // Mention sources carry a composite `commentId:userId` id, not a UUID. Only the
  // mentioned board user may read one, and only when the comment belongs to a
  // visible issue and still mentions that recipient.
  const mentionSources: Array<{ commentId: string; userId: string }> = [];
  for (const source of sources) {
    if (source.sourceKind !== "mention") continue;
    const parsed = parseMentionSourceId(source.sourceId);
    if (!parsed || actor.type !== "board" || actor.userId !== parsed.userId) continue;
    if (!isUuidLike(parsed.commentId)) continue;
    mentionSources.push({ commentId: parsed.commentId.toLowerCase(), userId: parsed.userId });
  }

  if (idsByKind.size === 0 && mentionSources.length === 0) return new Set();

  const resolvedByCanonicalKey = new Map<string, ResolvedDecisionSource>();
  const referencedIssueIds = new Set<string>();
  const mentionRowsByCommentId = new Map<string, { issueId: string; body: string }>();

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
        const rows = await db
          .select({ id: approvals.id, issueId: issueApprovals.issueId })
          .from(approvals)
          .leftJoin(
            issueApprovals,
            and(eq(issueApprovals.companyId, companyId), eq(issueApprovals.approvalId, approvals.id)),
          )
          .where(and(eq(approvals.companyId, companyId), inUuidArray(approvals.id, approvalIds)))
          .orderBy(approvals.id, issueApprovals.createdAt, issueApprovals.issueId);
        for (const row of rows) {
          const key = canonicalSourceKey("approval", row.id.toLowerCase());
          if (!resolvedByCanonicalKey.has(key)) {
            resolvedByCanonicalKey.set(key, { exists: true, issueId: row.issueId ?? null });
            if (row.issueId) referencedIssueIds.add(row.issueId.toLowerCase());
          }
        }
      })(),
    );
  }

  const decisionIds = [...(idsByKind.get("decision") ?? [])];
  if (decisionIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .select({ id: decisions.id, issueId: decisions.originIssueId })
          .from(decisions)
          .where(and(eq(decisions.companyId, companyId), inUuidArray(decisions.id, decisionIds)));
        for (const row of rows) {
          resolvedByCanonicalKey.set(canonicalSourceKey("decision", row.id.toLowerCase()), {
            exists: true,
            issueId: row.issueId ?? null,
          });
          if (row.issueId) referencedIssueIds.add(row.issueId.toLowerCase());
        }
      })(),
    );
  }

  const interactionIds = [...(idsByKind.get("issue_thread_interaction") ?? [])];
  if (interactionIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .select({ id: issueThreadInteractions.id, issueId: issueThreadInteractions.issueId })
          .from(issueThreadInteractions)
          .where(
            and(
              eq(issueThreadInteractions.companyId, companyId),
              inUuidArray(issueThreadInteractions.id, interactionIds),
            ),
          );
        for (const row of rows) {
          resolvedByCanonicalKey.set(canonicalSourceKey("issue_thread_interaction", row.id.toLowerCase()), {
            exists: true,
            issueId: row.issueId ?? null,
          });
          if (row.issueId) referencedIssueIds.add(row.issueId.toLowerCase());
        }
      })(),
    );
  }

  const recoveryIds = [...(idsByKind.get("recovery_action") ?? [])];
  if (recoveryIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .select({ id: issueRecoveryActions.id, issueId: issueRecoveryActions.sourceIssueId })
          .from(issueRecoveryActions)
          .where(and(eq(issueRecoveryActions.companyId, companyId), inUuidArray(issueRecoveryActions.id, recoveryIds)));
        for (const row of rows) {
          resolvedByCanonicalKey.set(canonicalSourceKey("recovery_action", row.id.toLowerCase()), {
            exists: true,
            issueId: row.issueId ?? null,
          });
          if (row.issueId) referencedIssueIds.add(row.issueId.toLowerCase());
        }
      })(),
    );
  }

  const failedRunIds = [...(idsByKind.get("failed_run") ?? [])];
  if (failedRunIds.length > 0) {
    tasks.push(
      (async () => {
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
          .where(and(eq(heartbeatRuns.companyId, companyId), inUuidArray(heartbeatRuns.id, failedRunIds)));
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
      })(),
    );
  }

  const agentAlertIds = [...(idsByKind.get("agent_error_alert") ?? [])];
  if (agentAlertIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), inUuidArray(agents.id, agentAlertIds)));
        for (const row of rows) {
          resolvedByCanonicalKey.set(canonicalSourceKey("agent_error_alert", row.id.toLowerCase()), {
            exists: true,
            issueId: null,
            agentId: row.id,
          });
        }
      })(),
    );
  }

  const joinRequestIds = [...(idsByKind.get("join_request") ?? [])];
  if (joinRequestIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .select({ id: joinRequests.id })
          .from(joinRequests)
          .where(and(eq(joinRequests.companyId, companyId), inUuidArray(joinRequests.id, joinRequestIds)));
        for (const row of rows) {
          resolvedByCanonicalKey.set(canonicalSourceKey("join_request", row.id.toLowerCase()), {
            exists: true,
            issueId: null,
          });
        }
      })(),
    );
  }

  const budgetAlertIds = [...(idsByKind.get("budget_alert") ?? [])];
  if (budgetAlertIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .select({ id: budgetIncidents.id })
          .from(budgetIncidents)
          .where(and(eq(budgetIncidents.companyId, companyId), inUuidArray(budgetIncidents.id, budgetAlertIds)));
        for (const row of rows) {
          resolvedByCanonicalKey.set(canonicalSourceKey("budget_alert", row.id.toLowerCase()), {
            exists: true,
            issueId: null,
          });
        }
      })(),
    );
  }

  const mentionCommentIds = [...new Set(mentionSources.map((mention) => mention.commentId))];
  if (mentionCommentIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .select({ id: issueComments.id, issueId: issueComments.issueId, body: issueComments.body })
          .from(issueComments)
          .innerJoin(
            issues,
            and(
              eq(issues.id, issueComments.issueId),
              eq(issues.companyId, companyId),
              attentionIssueCondition(),
            ),
          )
          .where(
            and(
              eq(issueComments.companyId, companyId),
              inUuidArray(issueComments.id, mentionCommentIds),
              isNull(issueComments.deletedAt),
            ),
          );
        for (const row of rows) {
          mentionRowsByCommentId.set(row.id.toLowerCase(), { issueId: row.issueId, body: row.body });
          if (isUuidLike(row.issueId)) referencedIssueIds.add(row.issueId.toLowerCase());
        }
      })(),
    );
  }

  await Promise.all(tasks);

  const issueResourcesByLowerId = new Map<string, IssueResourceRow>();
  if (referencedIssueIds.size > 0) {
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
      .where(
        and(
          eq(issues.companyId, companyId),
          inUuidArray(issues.id, [...referencedIssueIds]),
          isNull(issues.hiddenAt),
        ),
      );
    for (const row of rows) {
      const lowerId = row.issueId.toLowerCase();
      issueResourcesByLowerId.set(lowerId, { type: "issue", ...row });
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

  if (resolvedByCanonicalKey.size === 0 && mentionRowsByCommentId.size === 0) return new Set();

  const authz = authorizationService(db);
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
    if (input.sourceKind === "mention") {
      const parsed = parseMentionSourceId(input.sourceId);
      if (!parsed || actor.type !== "board" || actor.userId !== parsed.userId) continue;
      const row = mentionRowsByCommentId.get(parsed.commentId.toLowerCase());
      if (!row || !extractUserMentionIds(row.body).includes(parsed.userId)) continue;
      const issueAllowed = isUuidLike(row.issueId)
        ? (issueAllowedByLowerId.get(row.issueId.toLowerCase()) ?? false)
        : false;
      if (issueAllowed) readableKeys.add(decisionSourceKey(input.sourceKind, input.sourceId));
      continue;
    }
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
