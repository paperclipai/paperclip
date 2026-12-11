import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues } from "@paperclipai/db";
import type { IssueActivityDay, LowTrustBoundary } from "@paperclipai/shared";
import { executionIssueCondition } from "./issue-visibility.js";
import { lowTrustBoundaryIssueCondition, participatedByAgentCondition } from "./issues.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";

export const ISSUE_ACTIVITY_WINDOW_DAYS = 14;

/**
 * RAM-3348: the dashboard and agent-detail "last 14 days" charts need a
 * complete count for the window, not a capped recent-issues page re-bucketed
 * by `createdAt`. This groups directly in SQL, bounded by `createdAt` rather
 * than by row count, so it stays correct no matter how many issues the
 * window holds.
 */
export function issueActivityService(db: Db) {
  return {
    last14Days: async (
      companyId: string,
      /**
       * `readCondition` is required, not optional: without it this aggregate
       * leaks the creation dates, statuses, priorities, and counts of
       * private tasks the caller cannot open (RAM-3348). Callers must pass
       * `issueReadSqlCondition(db, actor)`.
       */
      filters: {
        participantAgentId?: string;
        readCondition: SQL<boolean>;
        /**
         * Present only for a low-trust agent whose company-scope read was
         * refused: the aggregate must then be confined to the same
         * containment boundary the sibling list/count reads apply
         * (RAM-3348), or it would leak company-wide activity the agent may
         * not see. A caller with company-scope read omits it.
         */
        lowTrustBoundary?: (LowTrustBoundary & { companyId: string }) | null;
      },
    ): Promise<IssueActivityDay[]> => {
      const windowStart = new Date();
      windowStart.setUTCDate(windowStart.getUTCDate() - (ISSUE_ACTIVITY_WINDOW_DAYS - 1));
      windowStart.setUTCHours(0, 0, 0, 0);

      const participantCondition = filters.participantAgentId
        ? sql`AND ${participatedByAgentCondition(companyId, filters.participantAgentId)}`
        : sql``;
      const boundaryCondition = filters.lowTrustBoundary
        ? lowTrustBoundaryIssueCondition(companyId, filters.lowTrustBoundary)
        : null;

      const rows = (await retryIdempotentDatabaseOperation(() => db.execute(sql`
        SELECT
          to_char(${issues.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
          ${issues.status} AS status,
          ${issues.priority} AS priority,
          count(*)::double precision AS count
        FROM ${issues}
        WHERE ${issues.companyId} = ${companyId}
          AND ${executionIssueCondition()}
          AND ${filters.readCondition}
          ${boundaryCondition ? sql`AND ${boundaryCondition}` : sql``}
          AND ${issues.createdAt} >= ${windowStart.toISOString()}::timestamptz
          ${participantCondition}
        GROUP BY date, status, priority
      `))) as unknown as Array<{
        date: string;
        status: string;
        priority: string;
        count: number | string;
      }>;

      return rows.map((row) => ({
        date: row.date,
        status: row.status,
        priority: row.priority,
        count: Number(row.count),
      }));
    },
  };
}
