import { and, eq, isNull, lt, or } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";

export const STALE_RUN_WATCHDOG_INTERVAL_MS = 12 * 60 * 60 * 1000;
export const STALE_RUN_MAX_AGE_MS = 4 * 60 * 60 * 1000;

export type StaleRunWatchdogDeps = {
  db: Db;
  cancelRun: (runId: string, reason: string, options: { errorCode: string; expectedStatus?: "running" | "scheduled_retry" }) => Promise<unknown>;
  scheduleRetry: (runId: string) => Promise<{ outcome: string }>;
  postDiscord?: (embed: { title: string; description: string; color: number }) => Promise<void>;
  now?: () => Date;
};

export type StaleRunWatchdogSweepResult = {
  scanned: number;
  cancelled: number;
  requeued: number;
};

export function createStaleRunWatchdog(deps: StaleRunWatchdogDeps) {
  const now = deps.now ?? (() => new Date());

  async function findStaleRuns() {
    const cutoff = new Date(now().getTime() - STALE_RUN_MAX_AGE_MS);
    return deps.db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.status, "running"),
          or(
            lt(heartbeatRuns.startedAt, cutoff),
            and(isNull(heartbeatRuns.startedAt), lt(heartbeatRuns.createdAt, cutoff)),
          ),
        ),
      );
  }

  return {
    async sweep(): Promise<StaleRunWatchdogSweepResult> {
      const stale = await findStaleRuns();
      let cancelled = 0;
      let requeued = 0;
      const cancelledIds: string[] = [];
      for (const run of stale) {
        try {
          const wasCancelled = await deps.cancelRun(run.id, "Stale run watchdog: run exceeded 4 hours", {
            errorCode: "stale_run",
            expectedStatus: "running",
          });
          if (!wasCancelled) continue;
          cancelled += 1;
          cancelledIds.push(run.id);
        } catch (err) {
          logger.warn({ err, runId: run.id }, "stale run watchdog: failed to cancel run");
          continue;
        }
        try {
          const result = await deps.scheduleRetry(run.id);
          if (result.outcome === "scheduled") requeued += 1;
        } catch (err) {
          logger.warn({ err, runId: run.id }, "stale run watchdog: failed to requeue run");
        }
      }
      if (stale.length > 0 && deps.postDiscord) {
        const description =
          `Cancelled ${cancelled} stale run(s) older than 4h; requeued ${requeued}.` +
          (cancelledIds.length ? `\nRuns: ${cancelledIds.join(", ")}` : "");
        await deps.postDiscord({ title: "Stale Run Watchdog", description, color: 0x2ECC71 }).catch((err) =>
          logger.warn({ err }, "stale run watchdog: discord post failed"),
        );
      }
      return { scanned: stale.length, cancelled, requeued };
    },
  };
}
