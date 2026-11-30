import { ISSUE_SUMMARIES_MAX_IDS, isUuidLike, normalizeIssueIdentifier, type IssueSummary } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";

type Waiter = { ref: string; signal?: AbortSignal; resolve: (summary: IssueSummary | null) => void; reject: (error: unknown) => void };

const queues = new Map<string, Waiter[]>();

function matches(summary: IssueSummary, ref: string) {
  return summary.id.toLowerCase() === ref || summary.identifier?.toLowerCase() === ref;
}

function liveWaiters(waiters: Waiter[]) {
  return waiters.filter((waiter) => {
    if (!waiter.signal?.aborted) return true;
    waiter.reject(waiter.signal.reason);
    return false;
  });
}

async function flush(companyId: string) {
  let pending = liveWaiters(queues.get(companyId) ?? []);
  queues.delete(companyId);
  while (pending.length) {
    const chunk = [...new Set(pending.map((waiter) => waiter.ref))].slice(0, ISSUE_SUMMARIES_MAX_IDS);
    const chunkWaiters = pending.filter((waiter) => chunk.includes(waiter.ref));
    const controller = new AbortController();
    const abortIfAbandoned = () => {
      if (chunkWaiters.every((waiter) => waiter.signal?.aborted)) controller.abort();
    };
    for (const waiter of chunkWaiters) waiter.signal?.addEventListener("abort", abortIfAbandoned, { once: true });
    try {
      const summaries = await issuesApi.summaries(companyId, chunk, { signal: controller.signal });
      for (const waiter of chunkWaiters) waiter.resolve(summaries.find((summary) => matches(summary, waiter.ref)) ?? null);
    } catch (error) {
      for (const waiter of chunkWaiters) waiter.reject(error);
    } finally {
      for (const waiter of chunkWaiters) waiter.signal?.removeEventListener("abort", abortIfAbandoned);
    }
    pending = liveWaiters(pending.filter((waiter) => !chunk.includes(waiter.ref)));
  }
}

export function loadIssueLinkSummary(companyId: string, issueRef: string, signal?: AbortSignal) {
  if (!isUuidLike(issueRef) && !normalizeIssueIdentifier(issueRef)) return Promise.resolve(null);
  return new Promise<IssueSummary | null>((resolve, reject) => {
    const queue = queues.get(companyId);
    const waiter = { ref: issueRef.trim().toLowerCase(), signal, resolve, reject };
    if (queue) {
      queue.push(waiter);
      return;
    }
    queues.set(companyId, [waiter]);
    setTimeout(() => void flush(companyId), 0);
  });
}
