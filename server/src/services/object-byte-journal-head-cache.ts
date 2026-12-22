import type { StorageProvider } from "../storage/types.js";
import type { ObjectJournalWriter } from "./object-byte-journal.js";

export const OBJECT_JOURNAL_CLOSED_HEAD_CACHE_MAX_ENTRIES = 512;

export interface ClosedHeadFetchToken {
  readonly key: string;
  readonly epoch: number;
  invalidated: boolean;
  release(): void;
}

export interface ClosedHeadCache {
  beginFetch(key: string): ClosedHeadFetchToken;
  get(key: string): ObjectJournalWriter | undefined;
  set(key: string, writer: ObjectJournalWriter, token?: ClosedHeadFetchToken): void;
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
  const inFlight = new Map<string, Set<ClosedHeadFetchToken>>();
  let clearEpoch = 0;

  return {
    beginFetch(key) {
      let bucket = inFlight.get(key);
      if (!bucket) {
        bucket = new Set();
        inFlight.set(key, bucket);
      }
      let released = false;
      const token: ClosedHeadFetchToken = {
        key,
        epoch: clearEpoch,
        invalidated: false,
        release() {
          if (released) return;
          released = true;
          bucket.delete(token);
          if (bucket.size === 0) inFlight.delete(key);
        },
      };
      bucket.add(token);
      return token;
    },
    get(key) {
      const hit = entries.get(key);
      if (!hit) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return cloneWriter(hit);
    },
    set(key, writer, token) {
      if (token && (token.invalidated || token.epoch !== clearEpoch || token.key !== key)) return;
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
      const bucket = inFlight.get(key);
      if (bucket) for (const token of bucket) token.invalidated = true;
    },
    clear() {
      clearEpoch++;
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
  const syncEpoch = () => {
    if (entry.epoch !== headCacheEpoch) {
      entry.cache.clear();
      entry.epoch = headCacheEpoch;
    }
  };
  return {
    beginFetch: (key) => { syncEpoch(); return entry.cache.beginFetch(key); },
    get: (key) => { syncEpoch(); return entry.cache.get(key); },
    set: (key, writer, token) => { syncEpoch(); entry.cache.set(key, writer, token); },
    delete: (key) => { syncEpoch(); entry.cache.delete(key); },
    clear: () => { entry.cache.clear(); entry.epoch = headCacheEpoch; },
  };
}

export function clearClosedHeadCaches(): void { headCacheEpoch++; }
