import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues, userRecentTasks } from "@paperclipai/db";
import { RECENT_TASKS_MAX_ENTRIES, type RecentTaskList, type RecentTaskRecord } from "@paperclipai/shared";

type RecentTaskRow = { issueId: string; recordedAt: Date };

function toRecord(row: RecentTaskRow): RecentTaskRecord {
  return { issueId: row.issueId, recordedAt: row.recordedAt.toISOString() };
}

/**
 * A person's sidebar Recents for one company. The server keeps the list so
 * every client shows the same tasks in the same order. Eligibility (whether a
 * row is shown) is judged by navigation summaries, not here.
 */
export function recentTaskService(db: Db) {
  const scope = (companyId: string, userId: string) => and(
    eq(userRecentTasks.companyId, companyId),
    eq(userRecentTasks.userId, userId),
  );

  async function trim(companyId: string, userId: string) {
    const keep = db
      .select({ id: userRecentTasks.id })
      .from(userRecentTasks)
      .where(scope(companyId, userId))
      .orderBy(desc(userRecentTasks.recordedAt), desc(userRecentTasks.id))
      .limit(RECENT_TASKS_MAX_ENTRIES);
    await db.delete(userRecentTasks).where(and(
      scope(companyId, userId),
      sql`${userRecentTasks.id} NOT IN (${keep})`,
    ));
  }

  async function belowOldest(companyId: string, userId: string, now: Date): Promise<number> {
    const [oldest] = await db
      .select({ recordedAt: sql<Date | null>`MIN(${userRecentTasks.recordedAt})` })
      .from(userRecentTasks)
      .where(scope(companyId, userId));
    const oldestAt = oldest?.recordedAt ? new Date(oldest.recordedAt).getTime() : NaN;
    return Number.isFinite(oldestAt) ? Math.min(now.getTime(), oldestAt - 1) : now.getTime();
  }

  return {
    async list(companyId: string, userId: string): Promise<RecentTaskList> {
      const rows = await db
        .select({ issueId: userRecentTasks.issueId, recordedAt: userRecentTasks.recordedAt })
        .from(userRecentTasks)
        .where(scope(companyId, userId))
        .orderBy(desc(userRecentTasks.recordedAt), desc(userRecentTasks.id))
        .limit(RECENT_TASKS_MAX_ENTRIES);
      return { entries: rows.map(toRecord) };
    },

    /**
     * Reads up to `RECENT_TASKS_MAX_ENTRIES` recent entries and filters them
     * against the caller's SQL task-read condition in one database round-trip,
     * preserving the cap-before-filter semantics of `list`.
     */
    async listReadable(
      companyId: string,
      userId: string,
      readCondition: SQL<boolean>,
    ): Promise<RecentTaskList> {
      const recent = db
        .select({
          id: userRecentTasks.id,
          companyId: userRecentTasks.companyId,
          issueId: userRecentTasks.issueId,
          recordedAt: userRecentTasks.recordedAt,
        })
        .from(userRecentTasks)
        .where(scope(companyId, userId))
        .orderBy(desc(userRecentTasks.recordedAt), desc(userRecentTasks.id))
        .limit(RECENT_TASKS_MAX_ENTRIES)
        .as("recent");
      const rows = await db
        .select({ issueId: recent.issueId, recordedAt: recent.recordedAt })
        .from(recent)
        .innerJoin(
          issues,
          and(eq(issues.id, recent.issueId), eq(issues.companyId, recent.companyId)),
        )
        .where(readCondition)
        .orderBy(desc(recent.recordedAt), desc(recent.id));
      return { entries: rows.map(toRecord) };
    },

    /**
     * Records a task. `touch` moves it to the top; otherwise a missing task is
     * placed by the task's last update (or below all history when that is
     * unknown) and an existing task does not move.
     * Returns null when nothing changed.
     */
    async record(companyId: string, userId: string, issueId: string, touch: boolean): Promise<RecentTaskRecord | null> {
      const now = new Date();
      if (touch) {
        const [row] = await db
          .insert(userRecentTasks)
          .values({ companyId, userId, issueId, recordedAt: now, updatedAt: now })
          .onConflictDoUpdate({
            target: [userRecentTasks.companyId, userRecentTasks.userId, userRecentTasks.issueId],
            set: { recordedAt: now, updatedAt: now },
          })
          .returning({ issueId: userRecentTasks.issueId, recordedAt: userRecentTasks.recordedAt });
        await trim(companyId, userId);
        return row ? toRecord(row) : null;
      }
      // A passive seed never jumps to the top: it goes where the task's own
      // last update puts it, so opening an unseen task does not re-sort Recents.
      const [issue] = await db
        .select({ updatedAt: issues.updatedAt })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
      const activityAt = issue?.updatedAt ? new Date(issue.updatedAt).getTime() : NaN;
      const recordedAt = new Date(Number.isFinite(activityAt) && activityAt > 0
        ? Math.min(now.getTime(), activityAt)
        : await belowOldest(companyId, userId, now));
      const [row] = await db
        .insert(userRecentTasks)
        .values({ companyId, userId, issueId, recordedAt, updatedAt: now })
        .onConflictDoNothing({
          target: [userRecentTasks.companyId, userRecentTasks.userId, userRecentTasks.issueId],
        })
        .returning({ issueId: userRecentTasks.issueId, recordedAt: userRecentTasks.recordedAt });
      if (row) await trim(companyId, userId);
      return row ? toRecord(row) : null;
    },

    /**
     * Imports a list that a browser kept before Recents moved to the server.
     * Tasks outside the company are ignored. An existing row keeps the later
     * of the two times, so an import never moves a task down.
     */
    async importEntries(
      companyId: string,
      userId: string,
      entries: ReadonlyArray<{ issueId: string; recordedAt: string }>,
    ): Promise<number> {
      const latest = new Map<string, Date>();
      const now = Date.now();
      for (const entry of entries) {
        const at = new Date(Math.min(new Date(entry.recordedAt).getTime(), now));
        if (!Number.isFinite(at.getTime())) continue;
        const current = latest.get(entry.issueId);
        if (!current || current < at) latest.set(entry.issueId, at);
      }
      if (latest.size === 0) return 0;
      const known = await db
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), inArray(issues.id, [...latest.keys()])));
      if (known.length === 0) return 0;
      const updatedAt = new Date();
      await db
        .insert(userRecentTasks)
        .values(known.map(({ id }) => ({ companyId, userId, issueId: id, recordedAt: latest.get(id)!, updatedAt })))
        .onConflictDoUpdate({
          target: [userRecentTasks.companyId, userRecentTasks.userId, userRecentTasks.issueId],
          set: {
            recordedAt: sql`GREATEST(${userRecentTasks.recordedAt}, excluded.recorded_at)`,
            updatedAt,
          },
        });
      await trim(companyId, userId);
      return known.length;
    },

    async remove(companyId: string, userId: string, issueId: string): Promise<boolean> {
      const rows = await db
        .delete(userRecentTasks)
        .where(and(scope(companyId, userId), eq(userRecentTasks.issueId, issueId)))
        .returning({ id: userRecentTasks.id });
      return rows.length > 0;
    },
  };
}
