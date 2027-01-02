import type { ExecutionProjection } from "@paperclipai/shared";

const offerOrder = new Map<string | null, number>([
  [null, 0],
  ["muse_receiver_wait", 0],
  ["muse_offer_presented", 1],
  ["muse_offer_expiring", 2],
  ["muse_claimed", 3],
  ["muse_offer_held", 4],
]);

export function musePickupPauseReason(cause: ExecutionProjection["cause"] | undefined) {
  if (cause === "muse_offer_held") return "held";
  if (cause === "muse_offer_presented") return "presented";
  return null;
}

export function preferMuseExecution(
  active: ExecutionProjection | null | undefined,
  live: ExecutionProjection | null | undefined,
) {
  if (active?.cause === "muse_stopping") return true;
  if (active?.phase !== "waiting_for_provider" || live?.phase !== "waiting_for_provider"
    || !active.lastConfirmedActivityAt || active.lastConfirmedActivityAt !== live.lastConfirmedActivityAt) return false;
  const current = offerOrder.get(active.cause);
  const other = offerOrder.get(live.cause);
  return current !== undefined && other !== undefined && current > other;
}
