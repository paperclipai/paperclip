import type { Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { externalInboxService } from "./service.js";

const DEFAULT_INTERVAL_MS = 5 * 60_000;
const FIRST_RUN_DELAY_MS = 30_000;

/**
 * Pulls every switched-on outside account into the inbox on a timer. Accounts
 * start switched off, so this does nothing until the user turns one on.
 */
export function startExternalInboxSync(db: Db, options: { isPaused?: () => boolean; intervalMs?: number } = {}) {
  if (process.env.PAPERCLIP_EXTERNAL_INBOX_SYNC === "off") return () => {};
  const fromEnv = Number(process.env.PAPERCLIP_EXTERNAL_INBOX_SYNC_MS);
  const intervalMs = options.intervalMs ?? (Number.isFinite(fromEnv) && fromEnv >= 60_000 ? fromEnv : DEFAULT_INTERVAL_MS);
  const svc = externalInboxService(db);
  let running = false;
  let stopped = false;

  const tick = async () => {
    if (running || stopped || options.isPaused?.()) return;
    running = true;
    try {
      await svc.syncEnabled();
    } catch (err) {
      logger.warn({ err }, "external inbox sync failed");
    } finally {
      running = false;
    }
  };

  const first = setTimeout(() => void tick(), FIRST_RUN_DELAY_MS);
  const timer = setInterval(() => void tick(), intervalMs);
  first.unref?.();
  timer.unref?.();
  return () => {
    stopped = true;
    clearTimeout(first);
    clearInterval(timer);
  };
}
