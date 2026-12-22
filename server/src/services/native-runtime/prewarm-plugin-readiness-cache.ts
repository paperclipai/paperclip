import { createHash } from "node:crypto";
import type { PluginEnvironmentTaskResult } from "@paperclipai/plugin-sdk";

export type PrewarmPluginTaskDescription = Extract<PluginEnvironmentTaskResult, { kind: "description" }>;

export const PREWARM_PLUGIN_READINESS_TTL_MS = 45_000;
export const PREWARM_PLUGIN_READINESS_MAX_ENTRIES = 256;

export interface PrewarmPluginReadinessKey {
  companyId: string;
  agentId: string;
  environmentId: string;
  projectId: string | null;
  skillDigest: string;
  providerLeaseId: string;
  workerProcessToken?: symbol | string | null;
}

export interface PrewarmPluginReadinessValue {
  description: PrewarmPluginTaskDescription;
  isWorkerCurrent?: () => boolean;
}

interface PrewarmPluginReadinessEntry {
  key: string;
  companyId: string;
  agentId: string;
  environmentId: string;
  projectId: string | null;
  skillDigest: string;
  providerLeaseId: string;
  workerProcessToken: symbol | string | null;
  description: PrewarmPluginTaskDescription;
  isWorkerCurrent?: () => boolean;
  cachedAtMs: number;
}

export function computePrewarmSkillDigest(skillKeys: readonly string[]): string {
  const normalized = new Set<string>();
  for (const raw of skillKeys) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length > 0) normalized.add(trimmed);
  }
  const canonical = [...normalized].sort().join("\u001f");
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

export function formatPrewarmPluginReadinessKey(key: PrewarmPluginReadinessKey): string {
  return [
    key.companyId,
    key.agentId,
    key.environmentId,
    key.projectId ?? "",
    key.skillDigest,
    key.providerLeaseId,
  ].join("\0");
}

function isEntryWorkerCurrent(
  entry: PrewarmPluginReadinessEntry,
  requestedToken: symbol | string | null | undefined,
): boolean {
  if (requestedToken !== undefined && entry.workerProcessToken !== requestedToken) {
    return false;
  }
  if (entry.isWorkerCurrent) {
    try {
      return entry.isWorkerCurrent() === true;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Bounded, short-TTL, one-shot fail-closed cache bridging POST /api/agents/:id/prewarm
 * to the first brand-new task's plugin task readiness check.
 *
 * Every consume verifies companyId, agentId, environmentId, projectId, skillDigest,
 * providerLeaseId, TTL, and live workerProcessToken so project switches, @-mentioned
 * skill changes, lease rotations, and worker restarts always fail closed.
 */
export class PrewarmPluginReadinessCache {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, PrewarmPluginReadinessEntry>();

  constructor(options: { now?: () => number; ttlMs?: number; maxEntries?: number } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? PREWARM_PLUGIN_READINESS_TTL_MS;
    this.maxEntries = options.maxEntries ?? PREWARM_PLUGIN_READINESS_MAX_ENTRIES;
  }

  get(key: PrewarmPluginReadinessKey): PrewarmPluginTaskDescription | null {
    const formatted = formatPrewarmPluginReadinessKey(key);
    const entry = this.entries.get(formatted);
    if (!entry) return null;
    if (
      this.now() - entry.cachedAtMs > this.ttlMs ||
      !isEntryWorkerCurrent(entry, key.workerProcessToken)
    ) {
      this.entries.delete(formatted);
      return null;
    }
    this.entries.delete(formatted);
    this.entries.set(formatted, entry);
    return structuredClone(entry.description);
  }

  take(key: PrewarmPluginReadinessKey): PrewarmPluginTaskDescription | null {
    const formatted = formatPrewarmPluginReadinessKey(key);
    const entry = this.entries.get(formatted);
    if (!entry) return null;
    this.entries.delete(formatted);
    if (
      this.now() - entry.cachedAtMs > this.ttlMs ||
      !isEntryWorkerCurrent(entry, key.workerProcessToken)
    ) {
      return null;
    }
    return structuredClone(entry.description);
  }

  set(key: PrewarmPluginReadinessKey, value: PrewarmPluginReadinessValue): void {
    const formatted = formatPrewarmPluginReadinessKey(key);
    this.entries.delete(formatted);
    if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(formatted, {
      key: formatted,
      companyId: key.companyId,
      agentId: key.agentId,
      environmentId: key.environmentId,
      projectId: key.projectId,
      skillDigest: key.skillDigest,
      providerLeaseId: key.providerLeaseId,
      workerProcessToken: key.workerProcessToken ?? null,
      description: structuredClone(value.description),
      isWorkerCurrent: value.isWorkerCurrent,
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

  invalidateByAgent(companyId: string, agentId: string): void {
    for (const [key, entry] of this.entries.entries()) {
      if (entry.companyId === companyId && entry.agentId === agentId) {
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

export const defaultPrewarmPluginReadinessCache = new PrewarmPluginReadinessCache();
