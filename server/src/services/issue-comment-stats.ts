import { sql, type SQL } from "drizzle-orm";
import { issueComments, issueReadStates, issues } from "@paperclipai/db";
import { directHumanCommentCondition } from "./issue-participation.js";

/**
 * Cap concurrent chunked DB queries per batch helper so unbounded callers
 * (such as large blocked-inbox lists) cannot saturate the connection pool,
 * while ordinary <= 1,000-row pages still execute all chunks in parallel.
 */
export const ISSUE_BATCH_CHUNK_CONCURRENCY = 4;

export function toArray<T>(rows: unknown): T[] {
  return (Array.isArray(rows) ? rows : Array.from(rows as Iterable<unknown>)) as T[];
}

export function parseSqlTimestamp(value: unknown): Date | null {
  if (value == null) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        results[index] = await fn(items[index]!, index);
      }
    }),
  );
  return results;
}

export type IssueUserCommentStat = {
  issueId: string;
  myLastCommentAt: Date | null;
  lastExternalCommentAt: Date | null;
  myLastReadAt: Date | null;
  isUnreadForMe: boolean;
};

export type BuildUnreadForUserCondition = (
  facts: {
    lastCommentAt: SQL;
    lastReadAt: SQL;
    lastExternalCommentAt: SQL;
  },
  options: {
    scopedIssueIds: string[];
    alreadyTouched?: boolean;
  },
) => SQL<boolean>;

/**
 * Computes per-issue viewer comment timestamps and unread status in one
 * chunked CTE pass per chunk: aggregates `issue_comments` once per chunk,
 * joins the real `issues` table and `issue_read_states`, and evaluates the
 * shared `unreadForUserCondition` directly against those precomputed facts.
 */
export async function readUserCommentStatsForIssues(
  dbOrTx: any,
  companyId: string,
  userId: string,
  issueIds: readonly string[],
  chunkSize: number,
  buildUnreadCondition: BuildUnreadForUserCondition,
  options?: { alreadyTouched?: boolean },
): Promise<IssueUserCommentStat[]> {
  if (issueIds.length === 0) return [];
  const chunks: string[][] = [];
  for (let i = 0; i < issueIds.length; i += chunkSize) {
    chunks.push(issueIds.slice(i, i + chunkSize));
  }
  const chunkResults = await mapWithConcurrency(
    chunks,
    ISSUE_BATCH_CHUNK_CONCURRENCY,
    async (issueIdChunk) => {
      const unread = buildUnreadCondition(
        {
          lastCommentAt: sql`mc.last_comment_at`,
          lastReadAt: sql`rs.last_read_at`,
          lastExternalCommentAt: sql`ext_c.last_external_comment_at`,
        },
        {
          scopedIssueIds: issueIdChunk,
          alreadyTouched: options?.alreadyTouched,
        },
      );
      const rawRows = await dbOrTx.execute(sql<{
        issueId: string;
        myLastCommentAt: Date | string | null;
        lastExternalCommentAt: Date | string | null;
        myLastReadAt: Date | string | null;
        isUnreadForMe: boolean;
      }>`
        WITH my_direct_comments AS MATERIALIZED (
          SELECT
            ${issueComments.issueId} AS id,
            MAX(${issueComments.createdAt}) AS last_comment_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${companyId}
            AND ${issueComments.authorUserId} = ${userId}
            AND ${issueComments.issueId} = ANY(${sql.param(issueIdChunk)}::uuid[])
            AND ${directHumanCommentCondition({ scopedIssueIds: issueIdChunk })}
          GROUP BY ${issueComments.issueId}
        )
        SELECT
          ${issues.id}::text AS "issueId",
          mc.last_comment_at AS "myLastCommentAt",
          ext_c.last_external_comment_at AS "lastExternalCommentAt",
          rs.last_read_at AS "myLastReadAt",
          COALESCE(${unread}, false) AS "isUnreadForMe"
        FROM ${issues}
        LEFT JOIN my_direct_comments mc ON mc.id = ${issues.id}
        LEFT JOIN LATERAL (
          SELECT ${issueComments.createdAt} AS last_external_comment_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${companyId}
            AND ${issueComments.issueId} = ${issues.id}
            AND ${issueComments.deletedAt} IS NULL
            AND (${issueComments.authorUserId} IS NULL OR ${issueComments.authorUserId} <> ${userId})
          ORDER BY ${issueComments.createdAt} DESC
          LIMIT 1
        ) ext_c ON TRUE
        LEFT JOIN ${issueReadStates} rs
          ON rs.company_id = ${companyId}
          AND rs.issue_id = ${issues.id}
          AND rs.issue_id = ANY(${sql.param(issueIdChunk)}::uuid[])
          AND rs.user_id = ${userId}
        WHERE ${issues.companyId} = ${companyId}
          AND ${issues.id} = ANY(${sql.param(issueIdChunk)}::uuid[])
      `);
      const rows = (
        Array.isArray(rawRows) ? rawRows : Array.from(rawRows as Iterable<unknown>)
      ) as Array<{
        issueId: string;
        myLastCommentAt: Date | string | null;
        lastExternalCommentAt: Date | string | null;
        myLastReadAt: Date | string | null;
        isUnreadForMe: boolean;
      }>;
      const byIssueId = new Map(rows.map((row) => [row.issueId, row]));
      return issueIdChunk.map((issueId) => {
        const row = byIssueId.get(issueId);
        return {
          issueId,
          myLastCommentAt: parseSqlTimestamp(row?.myLastCommentAt ?? null),
          lastExternalCommentAt: parseSqlTimestamp(row?.lastExternalCommentAt ?? null),
          myLastReadAt: parseSqlTimestamp(row?.myLastReadAt ?? null),
          isUnreadForMe: row?.isUnreadForMe === true,
        };
      });
    },
  );
  return chunkResults.flat();
}
