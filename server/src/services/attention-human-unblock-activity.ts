import { and, eq, gte, ne, sql } from "drizzle-orm";
import { activityLog, type Db } from "@paperclipai/db";
import type { BlockedAttentionIssue } from "./attention-source-lanes.js";
import { canonicalIssueActivityLogFilter } from "./issue-participation-candidates.js";
import { isProspectiveBlockedTransition } from "./routable-blocked.js";

const HUMAN_UNBLOCK_ACTIVITY_BATCH_SIZE = 200;

export type HumanUnblockAsk = {
  issueId: string;
  blockedTransitionAt: Date;
  ownerUserId: string | null;
};

export function humanUnblockAskOf(issue: BlockedAttentionIssue, viewerUserId: string | null | undefined): HumanUnblockAsk | null {
  if (!isProspectiveBlockedTransition(issue)) return null;
  const owner = issue.unblockDescriptor?.owner;
  if (owner === "board") {
    return { issueId: issue.id, blockedTransitionAt: issue.blockedTransitionAt, ownerUserId: null };
  }
  if (owner && "userId" in owner && owner.userId === viewerUserId) {
    return { issueId: issue.id, blockedTransitionAt: issue.blockedTransitionAt, ownerUserId: owner.userId };
  }
  return null;
}

export async function loadHumanUnblockActivityAt(
  db: Db,
  companyId: string,
  asks: readonly HumanUnblockAsk[],
): Promise<Map<string, Date>> {
  const activityAtByIssueId = new Map<string, Date>();
  const batches: HumanUnblockAsk[][] = [];
  for (let start = 0; start < asks.length; start += HUMAN_UNBLOCK_ACTIVITY_BATCH_SIZE) {
    batches.push(asks.slice(start, start + HUMAN_UNBLOCK_ACTIVITY_BATCH_SIZE));
  }
  await Promise.all(batches.map(async (batch) => {
    const episodeStart = new Date(Math.min(...batch.map((ask) => ask.blockedTransitionAt.getTime())));
    const rows = await db
      .select({
        entityId: activityLog.entityId,
        actorId: activityLog.actorId,
        latestAt: sql<Date | null>`max(${activityLog.createdAt})`,
      })
      .from(activityLog)
      .where(and(
        canonicalIssueActivityLogFilter(companyId),
        sql`${activityLog.entityId} = any(${sql.param(batch.map((ask) => ask.issueId))}::text[])`,
        eq(activityLog.actorType, "user"),
        ne(activityLog.action, "issue.tree_control_previewed"),
        gte(activityLog.createdAt, episodeStart),
      ))
      .groupBy(activityLog.entityId, activityLog.actorId);

    const rowsByIssueId = new Map<string, typeof rows>();
    for (const row of rows) {
      rowsByIssueId.set(row.entityId, [...(rowsByIssueId.get(row.entityId) ?? []), row]);
    }

    for (const ask of batch) {
      const episodeStartMs = ask.blockedTransitionAt.getTime();
      let latestMs: number | null = null;
      for (const row of rowsByIssueId.get(ask.issueId) ?? []) {
        if (row.latestAt == null) continue;
        if (ask.ownerUserId !== null && row.actorId !== ask.ownerUserId) continue;
        const atMs = new Date(row.latestAt).getTime();
        if (atMs < episodeStartMs) continue;
        if (latestMs === null || atMs > latestMs) latestMs = atMs;
      }
      if (latestMs !== null) activityAtByIssueId.set(ask.issueId, new Date(latestMs));
    }
  }));
  return activityAtByIssueId;
}
