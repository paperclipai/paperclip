import type { Db } from "@paperclipai/db";

export const AUTOMATIC_FOLLOW_UPS_PER_MINUTE = 10;
const WINDOW_MS = 60_000;

export type AutomaticFollowUpPacing = ReturnType<typeof createAutomaticFollowUpPacing>;

export function createAutomaticFollowUpPacing() {
  const starts: Array<{ at: number }> = [];

  function heldUntil(at: Date): Date | null {
    const windowStart = at.getTime() - WINDOW_MS;
    while (starts.length && starts[0]!.at <= windowStart) starts.shift();
    return starts.length >= AUTOMATIC_FOLLOW_UPS_PER_MINUTE
      ? new Date(starts[0]!.at + WINDOW_MS + Math.floor(Math.random() * 5_000)) : null;
  }

  function record(at: Date) {
    starts.push({ at: at.getTime() });
  }

  function reserve(at: Date): { heldUntil: Date } | { heldUntil: null; release: () => void } {
    const until = heldUntil(at);
    if (until) return { heldUntil: until };
    const start = { at: at.getTime() };
    starts.push(start);
    return { heldUntil: null, release: () => {
      const index = starts.indexOf(start);
      if (index >= 0) starts.splice(index, 1);
    } };
  }

  return { heldUntil, record, reserve, clear: () => { starts.length = 0; } };
}

const processPacing = new WeakMap<object, AutomaticFollowUpPacing>();

export function automaticFollowUpPacing(db: Db): AutomaticFollowUpPacing {
  let pacing = processPacing.get(db);
  if (!pacing) {
    pacing = createAutomaticFollowUpPacing();
    processPacing.set(db, pacing);
  }
  return pacing;
}
