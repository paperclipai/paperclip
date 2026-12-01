import type { Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { FINANCE_SYNC_INTERVAL_MS, financeService } from "./service.js";

const CHECK_EVERY_MS = 15 * 60_000;
const FIRST_RUN_DELAY_MS = 60_000;
const MIN_INTERVAL_MS = 60 * 60_000;

/**
 * Syncs connected Finance sources (and credit score emails) every 6 hours by
 * default (PAPERCLIP_FINANCE_SYNC_MS, at least an hour; "off" via
 * PAPERCLIP_FINANCE_SYNC=off). It checks every 15 minutes which connections
 * are due, so a restart does not cause an extra provider call.
 */
export function startFinanceSync(db: Db, options: { isPaused?: () => boolean } = {}) {
  if (process.env.PAPERCLIP_FINANCE_SYNC === "off") return () => {};
  const fromEnv = Number(process.env.PAPERCLIP_FINANCE_SYNC_MS);
  const intervalMs = Number.isFinite(fromEnv) && fromEnv >= MIN_INTERVAL_MS ? fromEnv : FINANCE_SYNC_INTERVAL_MS;
  const svc = financeService(db);
  let running = false;
  let stopped = false;

  const tick = async () => {
    if (running || stopped || options.isPaused?.()) return;
    running = true;
    try {
      await svc.syncDue(intervalMs);
    } catch (err) {
      // Error text only: never the connection rows, which hold encrypted credentials.
      logger.warn({ error: err instanceof Error ? err.message : "unknown" }, "finance sync failed");
    } finally {
      running = false;
    }
  };

  const first = setTimeout(() => void tick(), FIRST_RUN_DELAY_MS);
  const timer = setInterval(() => void tick(), CHECK_EVERY_MS);
  first.unref?.();
  timer.unref?.();
  return () => {
    stopped = true;
    clearTimeout(first);
    clearInterval(timer);
  };
}
