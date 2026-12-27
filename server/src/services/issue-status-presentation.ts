import { and, eq, inArray } from "drizzle-orm";
import { issues, type Db } from "@paperclipai/db";
import type { IssueBlockerAttention } from "@paperclipai/shared";
import { issueService } from "./issues.js";

/**
 * Blocker state for task status glyphs on bounded summary surfaces (recent
 * tasks, search results, case work). Every view resolves the same glyph from
 * it (covered → "in queue"), so a blocked task never looks different in a
 * sidebar than in its detail pane.
 *
 * The blocker walk is company-scoped, so the result carries only what the
 * glyph needs: state, reason and counts. Blocker titles and IDs never leave
 * this helper. A sampled blocker identifier is kept only when the caller
 * confirms that the actor can read that blocker.
 */
type StatusBlockerNodeRow = {
  id: string;
  status: string;
  companyId?: string;
  parentId?: string | null;
  identifier?: string | null;
  title?: string;
  executionRunId?: string | null;
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
};

function hasFullBlockerNodeFields(row: StatusBlockerNodeRow, companyId: string): row is {
  id: string;
  companyId: string;
  parentId: string | null;
  identifier: string | null;
  title: string;
  status: string;
  executionRunId: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
} {
  return (
    row.companyId === companyId &&
    row.parentId !== undefined &&
    row.identifier !== undefined &&
    row.title !== undefined &&
    row.executionRunId !== undefined &&
    row.assigneeAgentId !== undefined &&
    row.assigneeUserId !== undefined
  );
}

export async function listIssueStatusBlockerAttention(
  db: Db,
  companyId: string,
  rows: ReadonlyArray<StatusBlockerNodeRow>,
  readableIssueIds?: (ids: string[]) => Promise<ReadonlySet<string>>,
): Promise<Map<string, IssueBlockerAttention>> {
  const blockedById = new Map<string, StatusBlockerNodeRow>();
  for (const row of rows) {
    if (row.status === "blocked" && !blockedById.has(row.id)) {
      blockedById.set(row.id, row);
    }
  }
  const blockedIds = [...blockedById.keys()];
  if (blockedIds.length === 0) return new Map();
  const providedNodes = [...blockedById.values()];
  const nodes = providedNodes.every((row) => hasFullBlockerNodeFields(row, companyId))
    ? providedNodes
    : await db.select({
        id: issues.id,
        companyId: issues.companyId,
        parentId: issues.parentId,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        executionRunId: issues.executionRunId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
      }).from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, blockedIds)));
  if (nodes.length === 0) return new Map();

  const attention = await issueService(db).listBlockerAttention(companyId, nodes);
  const sampledIds = [
    ...new Set(
      [...attention.values()].flatMap((item) =>
        item.terminalBlocker &&
        (item.sampleBlockerIdentifier !== null || item.sampleStalledBlockerIdentifier !== null)
          ? [item.terminalBlocker.id]
          : [],
      ),
    ),
  ];
  const readable = readableIssueIds && sampledIds.length > 0 ? await readableIssueIds(sampledIds) : new Set<string>();

  const result = new Map<string, IssueBlockerAttention>();
  for (const [issueId, item] of attention) {
    const sample = item.terminalBlocker;
    const readableSample = sample && readable.has(sample.id) ? (sample.identifier ?? sample.id) : null;
    result.set(issueId, {
      state: item.state,
      reason: item.reason,
      unresolvedBlockerCount: item.unresolvedBlockerCount,
      coveredBlockerCount: item.coveredBlockerCount,
      stalledBlockerCount: item.stalledBlockerCount,
      attentionBlockerCount: item.attentionBlockerCount,
      sampleBlockerIdentifier: readableSample && item.sampleBlockerIdentifier === readableSample ? readableSample : null,
      sampleStalledBlockerIdentifier: readableSample && item.sampleStalledBlockerIdentifier === readableSample ? readableSample : null,
    });
  }
  return result;
}
