import type { Db } from "@paperclipai/db";
import { tooManyRequests } from "../errors.js";

export const MAX_COALESCED_BATCH_SIZE = 64;
export const MAX_PENDING_PER_COMPANY = 1024;

export interface PendingEntry<TItem, TResult> {
  item: TItem;
  resolve: (value: TResult) => void;
  reject: (reason: unknown) => void;
}

export interface AdaptiveBatcherOptions {
  maxBatchSize?: number;
  maxPending?: number;
}

interface CompanyBatchQueue<TItem, TResult> {
  inFlight: boolean;
  pending: Array<PendingEntry<TItem, TResult>>;
}

export function forEachPostCommitSafely<T>(
  items: readonly T[],
  publish: (item: T) => void,
  onError: (item: T, err: unknown) => void,
): void {
  for (const item of items) {
    try {
      publish(item);
    } catch (err) {
      onError(item, err);
    }
  }
}

export function createAdaptiveCompanyBatcher<TItem, TResult>(
  runBatch: (
    db: Db,
    companyId: string,
    entries: Array<PendingEntry<TItem, TResult>>,
    allowFallback: boolean,
  ) => Promise<void>,
  options?: AdaptiveBatcherOptions,
) {
  const maxBatchSize = Math.max(1, options?.maxBatchSize ?? MAX_COALESCED_BATCH_SIZE);
  const maxPending = Math.max(maxBatchSize, options?.maxPending ?? MAX_PENDING_PER_COMPANY);
  const queuesByDb = new WeakMap<
    object,
    Map<string, CompanyBatchQueue<TItem, TResult>>
  >();

  const drain = async (
    db: Db,
    companyId: string,
    companyQueues: Map<string, CompanyBatchQueue<TItem, TResult>>,
    queue: CompanyBatchQueue<TItem, TResult>,
  ): Promise<void> => {
    if (queue.inFlight) return;
    queue.inFlight = true;
    try {
      while (queue.pending.length > 0) {
        const batch = queue.pending.splice(0, maxBatchSize);
        await runBatch(db, companyId, batch, batch.length > 1);
      }
    } finally {
      queue.inFlight = false;
      if (queue.pending.length === 0) {
        companyQueues.delete(companyId);
      } else {
        void drain(db, companyId, companyQueues, queue);
      }
    }
  };

  return (db: Db, companyId: string, item: TItem): Promise<TResult> => {
    let companyQueues = queuesByDb.get(db);
    if (!companyQueues) {
      companyQueues = new Map();
      queuesByDb.set(db, companyQueues);
    }
    let queue = companyQueues.get(companyId);
    if (!queue) {
      queue = { inFlight: false, pending: [] };
      companyQueues.set(companyId, queue);
    }
    if (queue.pending.length >= maxPending) {
      return Promise.reject(
        tooManyRequests(
          "Too many concurrent channel writes queued for this company; retry shortly",
          {
            error: "rate_limited",
            code: "write_queue_full",
          },
        ),
      );
    }
    return new Promise<TResult>((resolve, reject) => {
      queue.pending.push({ item, resolve, reject });
      if (!queue.inFlight) {
        void drain(db, companyId, companyQueues, queue);
      }
    });
  };
}
