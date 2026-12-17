import type { StorageProvider } from "../storage/types.js";
import type { ObjectJournalWriter } from "./object-byte-journal.js";

export const OBJECT_JOURNAL_CLOSED_HEAD_CACHE_MAX_ENTRIES = 512;

export interface ClosedHeadCache {
  get(key: string): ObjectJournalWriter | undefined;
  set(key: string, writer: ObjectJournalWriter): void;
  delete(key: string): void;
  clear(): void;
}

function cloneWriter(writer: ObjectJournalWriter): ObjectJournalWriter {
  return {
    etag: writer.etag,
    head: {
      ...writer.head,
      root: writer.head.root ? { ...writer.head.root } : null,
      ...(writer.head.roots ? { roots: writer.head.roots.map((root) => ({ ...root })) } : {}),
    },
  };
}

export function createClosedHeadCache(
  maxEntries = OBJECT_JOURNAL_CLOSED_HEAD_CACHE_MAX_ENTRIES,
): ClosedHeadCache {
  const entries = new Map<string, ObjectJournalWriter>();
  return {
    get(key) {
      const hit = entries.get(key);
      if (!hit) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return cloneWriter(hit);
    },
    set(key, writer) {
      if (!writer.head.closed || writer.head.deleted) {
        entries.delete(key);
        return;
      }
      if (entries.has(key)) entries.delete(key);
      entries.set(key, cloneWriter(writer));
      while (entries.size > maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
    },
    delete(key) {
      entries.delete(key);
    },
    clear() {
      entries.clear();
    },
  };
}

const providerHeadCaches = new WeakMap<StorageProvider, { epoch: number; cache: ClosedHeadCache }>();
let headCacheEpoch = 0;

export function getClosedHeadCache(provider: StorageProvider): ClosedHeadCache {
  let entry = providerHeadCaches.get(provider);
  if (!entry) {
    entry = { epoch: headCacheEpoch, cache: createClosedHeadCache() };
    providerHeadCaches.set(provider, entry);
  }
  return {
    get(key) {
      if (entry.epoch !== headCacheEpoch) {
        entry.cache.clear();
        entry.epoch = headCacheEpoch;
        return undefined;
      }
      return entry.cache.get(key);
    },
    set(key, writer) {
      if (entry.epoch !== headCacheEpoch) {
        entry.cache.clear();
        entry.epoch = headCacheEpoch;
      }
      entry.cache.set(key, writer);
    },
    delete(key) {
      if (entry.epoch !== headCacheEpoch) {
        entry.cache.clear();
        entry.epoch = headCacheEpoch;
        return;
      }
      entry.cache.delete(key);
    },
    clear() {
      entry.cache.clear();
      entry.epoch = headCacheEpoch;
    },
  };
}

export function clearClosedHeadCaches(): void { headCacheEpoch++; }
