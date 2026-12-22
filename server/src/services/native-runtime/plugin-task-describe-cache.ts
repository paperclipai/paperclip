import type { PluginEnvironmentTaskResult } from "@paperclipai/plugin-sdk";

export const PLUGIN_TASK_DESCRIBE_CACHE_TTL_MS = 45_000;
export const PLUGIN_TASK_DESCRIBE_CACHE_MAX_ENTRIES = 256;

export interface PluginTaskDescribeCacheKey {
  companyId: string;
  agentId: string;
  environmentId: string;
  providerLeaseId: string;
  workerProcessToken?: symbol | string | null;
}

interface PluginTaskDescribeCacheEntry {
  key: string;
  companyId: string;
  environmentId: string;
  providerLeaseId: string;
  workerProcessToken: symbol | string | null;
  result: PluginEnvironmentTaskResult;
  cachedAtMs: number;
}

export function formatPluginTaskDescribeCacheKey(key: PluginTaskDescribeCacheKey): string {
  return [key.companyId, key.agentId, key.environmentId, key.providerLeaseId].join("\0");
}

export class PluginTaskDescribeCache {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, PluginTaskDescribeCacheEntry>();

  constructor(options: { now?: () => number; ttlMs?: number; maxEntries?: number } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? PLUGIN_TASK_DESCRIBE_CACHE_TTL_MS;
    this.maxEntries = options.maxEntries ?? PLUGIN_TASK_DESCRIBE_CACHE_MAX_ENTRIES;
  }

  get(key: PluginTaskDescribeCacheKey): PluginEnvironmentTaskResult | null {
    const formatted = formatPluginTaskDescribeCacheKey(key);
    const entry = this.entries.get(formatted);
    if (!entry) return null;
    if (
      this.now() - entry.cachedAtMs > this.ttlMs ||
      entry.workerProcessToken !== (key.workerProcessToken ?? null)
    ) {
      this.entries.delete(formatted);
      return null;
    }
    this.entries.delete(formatted);
    this.entries.set(formatted, entry);
    return structuredClone(entry.result);
  }

  /** One-shot consume for a prewarmed describe entry so stale state never leaks across turns. */
  take(key: PluginTaskDescribeCacheKey): PluginEnvironmentTaskResult | null {
    const formatted = formatPluginTaskDescribeCacheKey(key);
    const entry = this.entries.get(formatted);
    if (!entry) return null;
    this.entries.delete(formatted);
    if (
      this.now() - entry.cachedAtMs > this.ttlMs ||
      entry.workerProcessToken !== (key.workerProcessToken ?? null)
    ) {
      return null;
    }
    return structuredClone(entry.result);
  }

  set(key: PluginTaskDescribeCacheKey, result: PluginEnvironmentTaskResult): void {
    const formatted = formatPluginTaskDescribeCacheKey(key);
    this.entries.delete(formatted);
    if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(formatted, {
      key: formatted,
      companyId: key.companyId,
      environmentId: key.environmentId,
      providerLeaseId: key.providerLeaseId,
      workerProcessToken: key.workerProcessToken ?? null,
      result: structuredClone(result),
      cachedAtMs: this.now(),
    });
  }

  invalidateByLease(companyId: string, providerLeaseId: string): void {
    for (const [key, entry] of this.entries.entries()) {
      if (entry.companyId === companyId && entry.providerLeaseId === providerLeaseId) {
        this.entries.delete(key);
      }
    }
  }

  invalidateByEnvironment(companyId: string, environmentId: string): void {
    for (const [key, entry] of this.entries.entries()) {
      if (entry.companyId === companyId && entry.environmentId === environmentId) {
        this.entries.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export const defaultPluginTaskDescribeCache = new PluginTaskDescribeCache();
