import type { Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { linearBridgeService } from "./service.js";

const DEFAULT_INTERVAL_MS = 3 * 60_000;
const MIN_INTERVAL_MS = 2 * 60_000;
const MAX_INTERVAL_MS = 5 * 60_000;
const FIRST_RUN_DELAY_MS = 45_000;

export function linearBridgeIntervalMs(raw: string | undefined): number {
  const fromEnv = Number(raw);
  if (!raw || !Number.isFinite(fromEnv)) return DEFAULT_INTERVAL_MS;
  return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, fromEnv));
}

/**
 * Polls every linked project (every 3 minutes by default; PAPERCLIP_LINEAR_BRIDGE_SYNC_MS
 * is clamped to 2–5 minutes). Does nothing until a project is linked by hand.
 * PAPERCLIP_LINEAR_BRIDGE_SYNC=off turns the poller off; Sync now still works.
 */
export function startLinearBridgeSync(db: Db, options: {
  isPaused?: () => boolean;
  service?: Pick<ReturnType<typeof linearBridgeService>, "syncAll">;
} = {}) {
  if (process.env.PAPERCLIP_LINEAR_BRIDGE_SYNC === "off") return () => {};
  const intervalMs = linearBridgeIntervalMs(process.env.PAPERCLIP_LINEAR_BRIDGE_SYNC_MS);
  const svc = options.service ?? linearBridgeService(db);
  let running = false;
  let stopped = false;

  const tick = async () => {
    if (running || stopped || options.isPaused?.()) return;
    running = true;
    try {
      await svc.syncAll(() => stopped || Boolean(options.isPaused?.()));
    } catch (err) {
      logger.warn({ err }, "linear bridge sync failed");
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
