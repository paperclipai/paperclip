import { ISSUE_SUMMARIES_MAX_IDS, type IssueSummary } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";

type Waiter = { ref: string; signal?: AbortSignal; resolve: (summary: IssueSummary | null) => void; reject: (error: unknown) => void };

const queues = new Map<string, Waiter[]>();

function matches(summary: IssueSummary, ref: string) {
  return summary.id.toLowerCase() === ref || summary.identifier?.toLowerCase() === ref;
}

async function flush(companyId: string) {
  const waiters = (queues.get(companyId) ?? []).filter((waiter) => {
    if (!waiter.signal?.aborted) return true;
    waiter.reject(waiter.signal.reason);
    return false;
  });
  queues.delete(companyId);
  const refs = [...new Set(waiters.map((waiter) => waiter.ref))];
  for (let start = 0; start < refs.length; start += ISSUE_SUMMARIES_MAX_IDS) {
    const chunk = refs.slice(start, start + ISSUE_SUMMARIES_MAX_IDS);
    const chunkWaiters = waiters.filter((waiter) => chunk.includes(waiter.ref));
    try {
      const summaries = await issuesApi.summaries(companyId, chunk);
      for (const waiter of chunkWaiters) waiter.resolve(summaries.find((summary) => matches(summary, waiter.ref)) ?? null);
    } catch (error) {
      for (const waiter of chunkWaiters) waiter.reject(error);
    }
  }
}

/**
 * The status summary for one issue mention. Mentions that load in the same
 * task share one `issues/summaries` request (up to 50 per request) instead of
 * one full issue read each. Resolves `null` when the issue is missing or not
 * readable, as the endpoint omits those.
 */
export function loadIssueLinkSummary(companyId: string, issueRef: string, signal?: AbortSignal) {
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
