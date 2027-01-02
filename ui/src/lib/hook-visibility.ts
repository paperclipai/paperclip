export interface HookFilterEntry {
  kind: string;
  family?: string;
  eventType?: string;
  status?: string;
  summary?: string;
  payload?: Record<string, unknown>;
}

const NOTABLE_HOOK_OUTCOMES = new Set(["blocked", "stopped", "failed", "feedback", "context"]);
const NOTABLE_HOOK_STATUSES = new Set(["blocked", "stopped", "failed", "cancelled", "interrupted"]);

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isHookEntry(entry: HookFilterEntry): boolean {
  return entry.kind === "provider_activity" && entry.family === "hook";
}

function isRunningHookEntry(entry: HookFilterEntry, payload: Record<string, unknown>): boolean {
  const entryStatus = trimmed(entry.status);
  const payloadStatus = trimmed(payload.status);
  if (entryStatus === "interrupted" || payloadStatus === "interrupted") return false;
  const eventType = trimmed(entry.eventType);
  const outcome = trimmed(payload.outcome);
  return (
    eventType === "hook.started"
    || outcome === "running"
    || payloadStatus === "running"
    || entryStatus === "running"
  );
}

function isNotableCompletedHookEntry(entry: HookFilterEntry, payload: Record<string, unknown>): boolean {
  const entryStatus = trimmed(entry.status);
  const payloadStatus = trimmed(payload.status);
  const outcome = trimmed(payload.outcome);
  if (
    entryStatus === "failed"
    || entryStatus === "interrupted"
    || NOTABLE_HOOK_OUTCOMES.has(outcome)
    || NOTABLE_HOOK_STATUSES.has(payloadStatus)
  ) {
    return true;
  }
  const message = trimmed(payload.message);
  return message.length > 0 && message !== trimmed(payload.summary);
}

export function filterVisibleHookEntries<T extends HookFilterEntry>(
  entries: readonly T[],
  options: { live: boolean },
): T[] {
  const hidden = new Set<number>();
  const openStartByHookId = new Map<string, number>();

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry || !isHookEntry(entry)) continue;
    const payload = entry.payload ?? {};
    const hookId = trimmed(payload.hookId);

    if (isRunningHookEntry(entry, payload)) {
      if (options.live) {
        hidden.add(index);
      } else if (hookId) {
        const priorStart = openStartByHookId.get(hookId);
        if (priorStart !== undefined) hidden.add(priorStart);
        openStartByHookId.set(hookId, index);
      }
      continue;
    }

    if (hookId && openStartByHookId.has(hookId)) {
      hidden.add(openStartByHookId.get(hookId)!);
      openStartByHookId.delete(hookId);
    }
    if (!isNotableCompletedHookEntry(entry, payload)) {
      hidden.add(index);
    }
  }

  return hidden.size === 0 ? [...entries] : entries.filter((_, index) => !hidden.has(index));
}
