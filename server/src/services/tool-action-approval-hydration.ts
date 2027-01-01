import { and, eq, inArray } from "drizzle-orm";
import {
  issueApprovals,
  issues,
  toolActionRequests,
  toolApplications,
  toolCatalogEntries,
  toolInvocations,
  type Db,
} from "@paperclipai/db";
import {
  extractToolActionApprovalMetadata,
  isToolGatewayApprovalPayload,
} from "@paperclipai/shared";
import {
  buildHumanizedActionPreview,
  buildToolActionApprovalPayload,
} from "./tool-action-preview.js";

type HydratableApproval = {
  id: string;
  companyId: string;
  type: string;
  payload: Record<string, unknown>;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

function needsActionRequestHydration(payload: Record<string, unknown>): boolean {
  if (typeof payload.appDisplayName !== "string" || !payload.appDisplayName.trim()) return true;
  if (typeof payload.actionDisplayName !== "string" || !payload.actionDisplayName.trim()) return true;
  if (typeof payload.riskTier !== "string" || !payload.riskTier.trim()) return true;
  if (!Array.isArray(payload.parameters)) return true;
  if (typeof payload.previewMarkdown !== "string") return true;
  return false;
}

function needsIssueHydration(payload: Record<string, unknown>): boolean {
  return typeof payload.issueIdentifier !== "string" || !payload.issueIdentifier.trim();
}

/**
 * Hydrate `tool_gateway` board approvals on read so both legacy approvals
 * (which only stored raw slugs + `actionRequestId`) and newly enriched
 * approvals (which may still need linked task `issueIdentifier`/`issueTitle`
 * for Inbox batch grouping) render cleanly with zero raw slugs.
 *
 * Fast path: returns immediately with 0 DB queries when no `tool_gateway`
 * approvals are present.
 */
export async function hydrateToolActionApprovals<T extends HydratableApproval>(
  db: Db,
  approvalRows: T[],
): Promise<T[]> {
  if (approvalRows.length === 0) return approvalRows;

  const toolApprovals = approvalRows.filter(
    (row) => row.type === "request_board_approval" && isToolGatewayApprovalPayload(row.payload),
  );
  if (toolApprovals.length === 0) return approvalRows;

  const companyIds = Array.from(new Set(toolApprovals.map((row) => row.companyId)));
  const actionRequestIdsToFetch = Array.from(
    new Set(
      toolApprovals
        .filter((row) => needsActionRequestHydration(row.payload))
        .map((row) => row.payload.actionRequestId)
        .filter(isUuid)
        .map((id) => id.trim()),
    ),
  );
  const approvalIdsNeedingIssues = Array.from(
    new Set(
      toolApprovals
        .filter((row) => needsIssueHydration(row.payload))
        .map((row) => row.id)
        .filter(isUuid),
    ),
  );

  type ActionRequestHydrationRow = {
    actionRequestId: string;
    companyId: string;
    invocationId: string;
    issueId: string | null;
    canonicalArgumentsHash: string;
    canonicalArgumentsSummary: { summary: string } | null;
    previewMarkdown: string | null;
    toolName: string | null;
    riskLevel: string | null;
    invocationApplicationKey: string | null;
    applicationName: string | null;
    applicationKey: string | null;
    catalogTitle: string | null;
  };

  type IssueLinkRow = {
    approvalId: string;
    companyId: string;
    issueId: string;
    identifier: string | null;
    title: string;
  };

  const [actionRequestRows, issueLinkRows] = await Promise.all([
    actionRequestIdsToFetch.length > 0
      ? db
          .select({
            actionRequestId: toolActionRequests.id,
            companyId: toolActionRequests.companyId,
            invocationId: toolActionRequests.invocationId,
            issueId: toolActionRequests.issueId,
            canonicalArgumentsHash: toolActionRequests.canonicalArgumentsHash,
            canonicalArgumentsSummary: toolActionRequests.canonicalArgumentsSummary,
            previewMarkdown: toolActionRequests.previewMarkdown,
            toolName: toolInvocations.toolName,
            riskLevel: toolInvocations.riskLevel,
            invocationApplicationKey: toolInvocations.applicationKey,
            applicationName: toolApplications.name,
            applicationKey: toolApplications.applicationKey,
            catalogTitle: toolCatalogEntries.title,
          })
          .from(toolActionRequests)
          .leftJoin(toolInvocations, eq(toolActionRequests.invocationId, toolInvocations.id))
          .leftJoin(toolApplications, eq(toolInvocations.applicationId, toolApplications.id))
          .leftJoin(toolCatalogEntries, eq(toolInvocations.catalogEntryId, toolCatalogEntries.id))
          .where(
            and(
              inArray(toolActionRequests.companyId, companyIds),
              inArray(toolActionRequests.id, actionRequestIdsToFetch),
            ),
          )
      : Promise.resolve([] as ActionRequestHydrationRow[]),
    approvalIdsNeedingIssues.length > 0
      ? db
          .select({
            approvalId: issueApprovals.approvalId,
            companyId: issueApprovals.companyId,
            issueId: issues.id,
            identifier: issues.identifier,
            title: issues.title,
          })
          .from(issueApprovals)
          .innerJoin(issues, eq(issueApprovals.issueId, issues.id))
          .where(
            and(
              inArray(issueApprovals.companyId, companyIds),
              inArray(issueApprovals.approvalId, approvalIdsNeedingIssues),
            ),
          )
      : Promise.resolve([] as IssueLinkRow[]),
  ]);

  const actionByKey = new Map<string, ActionRequestHydrationRow>();
  for (const row of actionRequestRows) {
    actionByKey.set(`${row.companyId}:${row.actionRequestId}`, row);
  }

  const issueByKey = new Map<string, IssueLinkRow>();
  for (const row of issueLinkRows) {
    const key = `${row.companyId}:${row.approvalId}`;
    if (!issueByKey.has(key)) {
      issueByKey.set(key, row);
    }
  }

  return approvalRows.map((approval) => {
    if (
      approval.type !== "request_board_approval" ||
      !isToolGatewayApprovalPayload(approval.payload)
    ) {
      return approval;
    }

    const payload = approval.payload;
    const actionRequestId = isUuid(payload.actionRequestId)
      ? payload.actionRequestId.trim()
      : null;
    const actionRow = actionRequestId
      ? actionByKey.get(`${approval.companyId}:${actionRequestId}`) ?? null
      : null;
    const issueRow = issueByKey.get(`${approval.companyId}:${approval.id}`) ?? null;

    if (actionRow && needsActionRequestHydration(payload)) {
      const toolName =
        actionRow.toolName ??
        (typeof payload.tool === "string" ? payload.tool : "tool_action");
      const risk =
        actionRow.riskLevel ??
        (typeof payload.risk === "string" ? payload.risk : "destructive");
      const argumentsSummary = actionRow.canonicalArgumentsSummary ?? { summary: "{}" };
      const previewMarkdown =
        actionRow.previewMarkdown?.trim() ||
        buildHumanizedActionPreview({
          tool: { name: toolName, displayName: actionRow.catalogTitle, risk },
          argumentsSummary,
        });

      const enriched = buildToolActionApprovalPayload({
        tool: {
          name: toolName,
          displayName: actionRow.catalogTitle,
          risk,
          applicationDisplayName: actionRow.applicationName,
          applicationKey: actionRow.applicationKey ?? actionRow.invocationApplicationKey,
        },
        invocationId: actionRow.invocationId,
        actionRequestId: actionRow.actionRequestId,
        argumentsHash: actionRow.canonicalArgumentsHash,
        argumentsSummary,
        previewMarkdown,
        issueId: issueRow?.issueId ?? actionRow.issueId ?? (typeof payload.issueId === "string" ? payload.issueId : null),
        issueIdentifier: issueRow?.identifier ?? (typeof payload.issueIdentifier === "string" ? payload.issueIdentifier : null),
        issueTitle: issueRow?.title ?? (typeof payload.issueTitle === "string" ? payload.issueTitle : null),
      });

      return {
        ...approval,
        payload: {
          ...payload,
          ...enriched,
        },
      };
    }

    // Backfill linked issue metadata or fallback slug humanization when actionRequest wasn't needed or wasn't found.
    const meta = extractToolActionApprovalMetadata({
      ...payload,
      ...(issueRow
        ? {
            issueId: payload.issueId ?? issueRow.issueId,
            issueIdentifier: payload.issueIdentifier ?? issueRow.identifier,
            issueTitle: payload.issueTitle ?? issueRow.title,
          }
        : {}),
    });

    if (!meta) return approval;

    const title = meta.targetLabel
      ? `${meta.actionDisplayName}: ${meta.targetLabel}`
      : `${meta.appDisplayName}: ${meta.actionDisplayName}`;

    return {
      ...approval,
      payload: {
        ...payload,
        title,
        summary: meta.rationale ?? meta.impactSummary,
        appDisplayName: meta.appDisplayName,
        appKey: meta.appKey,
        actionDisplayName: meta.actionDisplayName,
        riskTier: meta.riskTier,
        impactSummary: meta.impactSummary,
        batchKey: meta.batchKey,
        ...(meta.issueId ? { issueId: meta.issueId } : {}),
        ...(meta.issueIdentifier ? { issueIdentifier: meta.issueIdentifier } : {}),
        ...(meta.issueTitle ? { issueTitle: meta.issueTitle } : {}),
      },
    };
  });
}
