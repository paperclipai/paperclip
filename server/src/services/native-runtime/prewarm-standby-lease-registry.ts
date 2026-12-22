import { createHash } from "node:crypto";
import { trace } from "@opentelemetry/api";
import type { PluginEnvironmentLease } from "@paperclipai/plugin-sdk";
import { trackIdleWork } from "../task-admission.js";

export const PREWARM_STANDBY_LEASE_TTL_MS = 90_000;
export const PREWARM_STANDBY_LEASE_MIN_TTL_MS = 15_000;
export const PREWARM_STANDBY_LEASE_MAX_TTL_MS = 300_000;
export const PREWARM_STANDBY_LEASE_MIN_REMAINING_MS = 10_000;
export const PREWARM_STANDBY_LEASE_MIN_EXECUTION_REMAINING_MS = 10 * 60_000;
export const PREWARM_STANDBY_LEASE_MAX_PER_USER = 2;
export const PREWARM_STANDBY_LEASE_MAX_TOTAL = 128;

const PREWARM_STANDBY_STATS_MAX_COMPANIES = 1024;
const PREWARM_OTEL_TRACER_NAME = "paperclip.prewarm";

export type PrewarmStandbyLeaseReleaseReason =
  | "expired"
  | "cancelled"
  | "evicted"
  | "shutdown"
  | "persist_failed"
  | "replaced";

export interface PrewarmStandbyLeaseStats {
  companyId: string;
  activeStandbyCount: number;
  processActiveStandbyCount?: number;
  standbyAcquired: number;
  standbyClaimed: number;
  standbyExpired: number;
  standbyCancelled: number;
  standbyEvicted: number;
  standbyPersistFailed: number;
  standbyReplaced: number;
  standbyShutdown: number;
  hitRate: number;
  claimedStandbySeconds: number;
  wastedStandbySeconds: number;
  totalStandbySeconds: number;
  config: {
    standbyEnabled: boolean;
    standbyTtlMs: number;
    maxPerUser: number;
    maxTotal: number;
  };
}

interface CompanyStandbyCounters {
  standbyAcquired: number;
  standbyClaimed: number;
  standbyExpired: number;
  standbyCancelled: number;
  standbyEvicted: number;
  standbyPersistFailed: number;
  standbyReplaced: number;
  standbyShutdown: number;
  claimedStandbyMs: number;
  wastedStandbyMs: number;
}

export function isPrewarmStandbyLeasesEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED?.trim().toLowerCase();
  if (!raw) return true;
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

export function resolvePrewarmStandbyLeaseTtlMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.PAPERCLIP_PREWARM_STANDBY_TTL_MS?.trim();
  if (!raw) return PREWARM_STANDBY_LEASE_TTL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return PREWARM_STANDBY_LEASE_TTL_MS;
  return Math.min(
    PREWARM_STANDBY_LEASE_MAX_TTL_MS,
    Math.max(PREWARM_STANDBY_LEASE_MIN_TTL_MS, Math.trunc(parsed)),
  );
}

function emitPrewarmStandbySpan(
  name: "prewarm.standby.acquired" | "prewarm.standby.claimed" | "prewarm.standby.released",
  attributes: Record<string, string | number | boolean>,
): void {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) return;
  try {
    const span = trace.getTracer(PREWARM_OTEL_TRACER_NAME).startSpan(name, { attributes });
    span.end();
  } catch {
  }
}

export interface PrewarmStandbyLeaseKey {
  companyId: string;
  agentId: string;
  environmentId: string;
  pluginId: string;
  driverKey: string;
  configDigest: string;
  lifecycleMode: "warm" | "per_turn";
  workerProcessToken: symbol | string | null;
}

export interface PrewarmStandbyLeaseRecord {
  key: PrewarmStandbyLeaseKey;
  userId: string;
  standbyRunId: string;
  source: string;
  providerLease: PluginEnvironmentLease;
  acquiredAtMs: number;
  expiresAtMs: number;
  providerExpiresAtMs: number | null;
  claimedDurationMs?: number;
}

export type PrewarmStandbyLeaseReleaseFn = (
  record: PrewarmStandbyLeaseRecord,
) => Promise<void> | void;

interface StoredStandbyLeaseEntry {
  id: string;
  record: PrewarmStandbyLeaseRecord;
  timer: ReturnType<typeof setTimeout>;
  onRelease: PrewarmStandbyLeaseReleaseFn;
  released: boolean;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

export function computePluginStandbyConfigDigest(input: {
  driverConfig: Record<string, unknown>;
  runnerIdleTimeoutMs?: number | null;
  lifecycleMode?: "warm" | "per_turn";
}): string {
  const normalizedIdleTimeoutMs =
    input.lifecycleMode === "per_turn"
      ? null
      : (input.runnerIdleTimeoutMs ?? 300_000);
  const canonical = stableJson({
    driverConfig: input.driverConfig,
    runnerIdleTimeoutMs: normalizedIdleTimeoutMs,
  });
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

export function buildPrewarmStandbyLeaseKey(input: {
  companyId: string;
  agentId: string;
  environmentId: string;
  pluginId: string;
  driverKey: string;
  driverConfig: Record<string, unknown>;
  runnerIdleTimeoutMs?: number | null;
  lifecycleMode: "warm" | "per_turn";
  workerProcessToken: symbol | string | null;
}): PrewarmStandbyLeaseKey {
  return {
    companyId: input.companyId,
    agentId: input.agentId,
    environmentId: input.environmentId,
    pluginId: input.pluginId,
    driverKey: input.driverKey,
    configDigest: computePluginStandbyConfigDigest({
      driverConfig: input.driverConfig,
      runnerIdleTimeoutMs: input.runnerIdleTimeoutMs,
      lifecycleMode: input.lifecycleMode,
    }),
    lifecycleMode: input.lifecycleMode,
    workerProcessToken: input.workerProcessToken,
  };
}

function keyMatches(a: PrewarmStandbyLeaseKey, b: PrewarmStandbyLeaseKey): boolean {
  return (
    a.companyId === b.companyId &&
    a.agentId === b.agentId &&
    a.environmentId === b.environmentId &&
    a.pluginId === b.pluginId &&
    a.driverKey === b.driverKey &&
    a.configDigest === b.configDigest &&
    a.lifecycleMode === b.lifecycleMode &&
    a.workerProcessToken === b.workerProcessToken
  );
}

export class PrewarmStandbyLeaseRegistry {
  private readonly now: () => number;
  private readonly maxPerUser: number;
  private readonly maxTotal: number;
  private readonly minRemainingMs: number;
  private readonly entries = new Map<string, StoredStandbyLeaseEntry>();
  private readonly pendingBackgroundWork = new Set<Promise<unknown>>();
  private readonly inFlightByUser = new Map<string, number>();
  private readonly statsByCompany = new Map<string, CompanyStandbyCounters>();
  private inFlightTotal = 0;
  private nextId = 1;

  private getOrCreateCompanyCounters(companyId: string): CompanyStandbyCounters {
    const existing = this.statsByCompany.get(companyId);
    if (existing) return existing;
    while (this.statsByCompany.size >= PREWARM_STANDBY_STATS_MAX_COMPANIES) {
      const oldestKey = this.statsByCompany.keys().next().value;
      if (!oldestKey) break;
      this.statsByCompany.delete(oldestKey);
    }
    const created: CompanyStandbyCounters = {
      standbyAcquired: 0,
      standbyClaimed: 0,
      standbyExpired: 0,
      standbyCancelled: 0,
      standbyEvicted: 0,
      standbyPersistFailed: 0,
      standbyReplaced: 0,
      standbyShutdown: 0,
      claimedStandbyMs: 0,
      wastedStandbyMs: 0,
    };
    this.statsByCompany.set(companyId, created);
    return created;
  }

  constructor(options: {
    now?: () => number;
    maxPerUser?: number;
    maxTotal?: number;
    minRemainingMs?: number;
  } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxPerUser = options.maxPerUser ?? PREWARM_STANDBY_LEASE_MAX_PER_USER;
    this.maxTotal = options.maxTotal ?? PREWARM_STANDBY_LEASE_MAX_TOTAL;
    this.minRemainingMs = options.minRemainingMs ?? PREWARM_STANDBY_LEASE_MIN_REMAINING_MS;
  }

  tryAcquireInFlightSlot(companyId: string, userId: string): (() => void) | null {
    const userKey = `${companyId}:${userId}`;
    const currentUserCount = this.inFlightByUser.get(userKey) ?? 0;
    if (currentUserCount >= this.maxPerUser || this.inFlightTotal >= this.maxTotal) {
      return null;
    }
    this.inFlightByUser.set(userKey, currentUserCount + 1);
    this.inFlightTotal += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlightTotal = Math.max(0, this.inFlightTotal - 1);
      const nextCount = (this.inFlightByUser.get(userKey) ?? 1) - 1;
      if (nextCount <= 0) {
        this.inFlightByUser.delete(userKey);
      } else {
        this.inFlightByUser.set(userKey, nextCount);
      }
    };
  }

  trackBackgroundWork<T>(work: Promise<T>): Promise<T> {
    const tracked = trackIdleWork(work);
    const settled = tracked.then(
      () => undefined,
      () => undefined,
    );
    this.pendingBackgroundWork.add(settled);
    void settled.finally(() => {
      this.pendingBackgroundWork.delete(settled);
    });
    return tracked;
  }

  private hasUsableRemainingLifetime(entry: StoredStandbyLeaseEntry, nowMs: number): boolean {
    if (entry.record.expiresAtMs - nowMs < this.minRemainingMs) {
      return false;
    }
    if (
      entry.record.providerExpiresAtMs !== null &&
      entry.record.providerExpiresAtMs - nowMs < PREWARM_STANDBY_LEASE_MIN_EXECUTION_REMAINING_MS
    ) {
      return false;
    }
    return true;
  }

  private releaseEntry(
    entry: StoredStandbyLeaseEntry,
    reason: PrewarmStandbyLeaseReleaseReason,
  ): Promise<void> {
    clearTimeout(entry.timer);
    this.entries.delete(entry.id);
    if (entry.released) return Promise.resolve();
    entry.released = true;
    const durationMs = Math.max(0, this.now() - entry.record.acquiredAtMs);
    const counters = this.getOrCreateCompanyCounters(entry.record.key.companyId);
    counters.wastedStandbyMs += durationMs;
    if (reason === "expired") counters.standbyExpired += 1;
    else if (reason === "cancelled") counters.standbyCancelled += 1;
    else if (reason === "evicted") counters.standbyEvicted += 1;
    else if (reason === "replaced") counters.standbyReplaced += 1;
    else if (reason === "shutdown") counters.standbyShutdown += 1;
    else if (reason === "persist_failed") counters.standbyPersistFailed += 1;
    emitPrewarmStandbySpan("prewarm.standby.released", {
      reason,
      companyId: entry.record.key.companyId,
      agentId: entry.record.key.agentId,
      environmentId: entry.record.key.environmentId,
      driverKey: entry.record.key.driverKey,
      source: entry.record.source,
      durationMs,
      wasted: true,
    });
    return this.trackBackgroundWork(
      Promise.resolve()
        .then(() => entry.onRelease(entry.record))
        .catch(() => undefined),
    );
  }

  private pruneExpired(nowMs: number): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.record.expiresAtMs <= nowMs) {
        void this.releaseEntry(entry, "expired");
      }
    }
  }

  hasFresh(key: PrewarmStandbyLeaseKey, userId?: string): boolean {
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    for (const entry of [...this.entries.values()]) {
      if (userId !== undefined && entry.record.userId !== userId) continue;
      if (!keyMatches(entry.record.key, key)) continue;
      if (!this.hasUsableRemainingLifetime(entry, nowMs)) {
        void this.releaseEntry(entry, "expired");
        continue;
      }
      return true;
    }
    return false;
  }

  register(input: {
    key: PrewarmStandbyLeaseKey;
    userId: string;
    standbyRunId: string;
    source?: string;
    providerLease: PluginEnvironmentLease;
    ttlMs?: number;
    onRelease: PrewarmStandbyLeaseReleaseFn;
  }): () => Promise<void> {
    const nowMs = this.now();
    this.pruneExpired(nowMs);

    for (const existing of [...this.entries.values()]) {
      if (
        existing.record.key.companyId === input.key.companyId &&
        existing.record.userId === input.userId &&
        existing.record.key.agentId === input.key.agentId
      ) {
        void this.releaseEntry(existing, "replaced");
      }
    }

    const userEntries = [...this.entries.values()].filter(
      (entry) =>
        entry.record.key.companyId === input.key.companyId &&
        entry.record.userId === input.userId,
    );
    while (userEntries.length >= this.maxPerUser) {
      const oldest = userEntries.shift();
      if (oldest) void this.releaseEntry(oldest, "evicted");
    }

    while (this.entries.size >= this.maxTotal) {
      const oldestKey = this.entries.keys().next().value;
      const oldest = oldestKey ? this.entries.get(oldestKey) : undefined;
      if (!oldest) break;
      void this.releaseEntry(oldest, "evicted");
    }

    const ttlMs = Math.max(1_000, input.ttlMs ?? resolvePrewarmStandbyLeaseTtlMs());
    const parsedProviderExpiryMs = input.providerLease.expiresAt
      ? Date.parse(input.providerLease.expiresAt)
      : Number.NaN;
    const providerExpiresAtMs = Number.isFinite(parsedProviderExpiryMs)
      ? parsedProviderExpiryMs
      : null;
    const expiresAtMs = providerExpiresAtMs !== null
      ? Math.min(nowMs + ttlMs, providerExpiresAtMs)
      : nowMs + ttlMs;

    const id = `standby-${this.nextId++}`;
    const source = input.source?.trim() || "unknown";
    const record: PrewarmStandbyLeaseRecord = {
      key: { ...input.key },
      userId: input.userId,
      standbyRunId: input.standbyRunId,
      source,
      providerLease: structuredClone(input.providerLease),
      acquiredAtMs: nowMs,
      expiresAtMs,
      providerExpiresAtMs,
    };

    const delayMs = Math.max(1, expiresAtMs - nowMs);
    const entry: StoredStandbyLeaseEntry = {
      id,
      record,
      timer: setTimeout(() => {
        if (this.entries.get(id) === entry) {
          void this.releaseEntry(entry, "expired");
        }
      }, delayMs),
      onRelease: input.onRelease,
      released: false,
    };
    entry.timer.unref?.();
    this.entries.set(id, entry);
    const counters = this.getOrCreateCompanyCounters(input.key.companyId);
    counters.standbyAcquired += 1;
    emitPrewarmStandbySpan("prewarm.standby.acquired", {
      companyId: input.key.companyId,
      agentId: input.key.agentId,
      environmentId: input.key.environmentId,
      driverKey: input.key.driverKey,
      source,
      ttlMs,
      wasted: false,
    });

    return () => {
      if (this.entries.get(id) === entry) {
        return this.releaseEntry(entry, "cancelled");
      }
      return Promise.resolve();
    };
  }

  claim(
    key: PrewarmStandbyLeaseKey,
    options: { actingUserId: string | null | undefined },
  ): PrewarmStandbyLeaseRecord | null {
    const actingUserId = options.actingUserId?.trim();
    if (!actingUserId) return null;
    const nowMs = this.now();
    this.pruneExpired(nowMs);

    for (const entry of [...this.entries.values()]) {
      if (entry.record.userId !== actingUserId) {
        continue;
      }
      if (!keyMatches(entry.record.key, key)) continue;
      if (!this.hasUsableRemainingLifetime(entry, nowMs)) {
        void this.releaseEntry(entry, "expired");
        continue;
      }
      clearTimeout(entry.timer);
      this.entries.delete(entry.id);
      entry.released = true;
      const durationMs = Math.max(0, nowMs - entry.record.acquiredAtMs);
      const counters = this.getOrCreateCompanyCounters(entry.record.key.companyId);
      counters.standbyClaimed += 1;
      counters.claimedStandbyMs += durationMs;
      emitPrewarmStandbySpan("prewarm.standby.claimed", {
        companyId: entry.record.key.companyId,
        agentId: entry.record.key.agentId,
        environmentId: entry.record.key.environmentId,
        driverKey: entry.record.key.driverKey,
        source: entry.record.source,
        durationMs,
        wasted: false,
      });
      return {
        ...entry.record,
        claimedDurationMs: durationMs,
        providerLease: structuredClone(entry.record.providerLease),
      };
    }
    return null;
  }

  recordPersistFailed(record: PrewarmStandbyLeaseRecord): void {
    const nowMs = this.now();
    const totalDurationMs = Math.max(0, nowMs - record.acquiredAtMs);
    const counters = this.getOrCreateCompanyCounters(record.key.companyId);
    if (counters.standbyClaimed > 0) counters.standbyClaimed -= 1;
    if (typeof record.claimedDurationMs === "number") {
      counters.claimedStandbyMs = Math.max(0, counters.claimedStandbyMs - record.claimedDurationMs);
    }
    counters.standbyPersistFailed += 1;
    counters.wastedStandbyMs += totalDurationMs;
    emitPrewarmStandbySpan("prewarm.standby.released", {
      reason: "persist_failed",
      companyId: record.key.companyId,
      agentId: record.key.agentId,
      environmentId: record.key.environmentId,
      driverKey: record.key.driverKey,
      source: record.source,
      durationMs: totalDurationMs,
      wasted: true,
    });
  }

  getStatsForCompany(
    companyId: string,
    options?: { includeProcessActiveCount?: boolean },
  ): PrewarmStandbyLeaseStats {
    this.pruneExpired(this.now());
    let activeStandbyCount = 0;
    for (const entry of this.entries.values()) {
      if (entry.record.key.companyId === companyId) activeStandbyCount += 1;
    }
    const counters = this.statsByCompany.get(companyId);
    const standbyAcquired = counters?.standbyAcquired ?? 0;
    const standbyClaimed = counters?.standbyClaimed ?? 0;
    const standbyExpired = counters?.standbyExpired ?? 0;
    const standbyCancelled = counters?.standbyCancelled ?? 0;
    const standbyEvicted = counters?.standbyEvicted ?? 0;
    const standbyPersistFailed = counters?.standbyPersistFailed ?? 0;
    const standbyReplaced = counters?.standbyReplaced ?? 0;
    const standbyShutdown = counters?.standbyShutdown ?? 0;
    const claimedStandbyMs = counters?.claimedStandbyMs ?? 0;
    const wastedStandbyMs = counters?.wastedStandbyMs ?? 0;
    const resolvedTotal =
      standbyClaimed +
      standbyExpired +
      standbyCancelled +
      standbyEvicted +
      standbyPersistFailed +
      standbyReplaced +
      standbyShutdown;
    return {
      companyId,
      activeStandbyCount,
      ...(options?.includeProcessActiveCount ? { processActiveStandbyCount: this.entries.size } : {}),
      standbyAcquired,
      standbyClaimed,
      standbyExpired,
      standbyCancelled,
      standbyEvicted,
      standbyPersistFailed,
      standbyReplaced,
      standbyShutdown,
      hitRate: resolvedTotal > 0 ? Number((standbyClaimed / resolvedTotal).toFixed(4)) : 0,
      claimedStandbySeconds: Number((claimedStandbyMs / 1000).toFixed(2)),
      wastedStandbySeconds: Number((wastedStandbyMs / 1000).toFixed(2)),
      totalStandbySeconds: Number(((claimedStandbyMs + wastedStandbyMs) / 1000).toFixed(2)),
      config: {
        standbyEnabled: isPrewarmStandbyLeasesEnabled(),
        standbyTtlMs: resolvePrewarmStandbyLeaseTtlMs(),
        maxPerUser: this.maxPerUser,
        maxTotal: this.maxTotal,
      },
    };
  }

  async cancelForUserAgent(
    companyId: string,
    userId: string,
    agentId: string,
    reason: PrewarmStandbyLeaseReleaseReason = "cancelled",
  ): Promise<number> {
    const matching = [...this.entries.values()].filter(
      (entry) =>
        entry.record.key.companyId === companyId &&
        entry.record.userId === userId &&
        entry.record.key.agentId === agentId,
    );
    await Promise.allSettled(matching.map((entry) => this.releaseEntry(entry, reason)));
    return matching.length;
  }

  async invalidateByEnvironment(companyId: string, environmentId: string): Promise<number> {
    const matching = [...this.entries.values()].filter(
      (entry) =>
        entry.record.key.companyId === companyId &&
        entry.record.key.environmentId === environmentId,
    );
    await Promise.allSettled(matching.map((entry) => this.releaseEntry(entry, "cancelled")));
    return matching.length;
  }

  async invalidateByAgent(companyId: string, agentId: string): Promise<number> {
    const matching = [...this.entries.values()].filter(
      (entry) =>
        entry.record.key.companyId === companyId &&
        entry.record.key.agentId === agentId,
    );
    await Promise.allSettled(matching.map((entry) => this.releaseEntry(entry, "cancelled")));
    return matching.length;
  }

  async shutdown(graceMs = 5_000): Promise<void> {
    const all = [...this.entries.values()];
    await Promise.allSettled(all.map((entry) => this.releaseEntry(entry, "shutdown")));
    if (this.pendingBackgroundWork.size === 0) return;
    const deadlineMs = Date.now() + Math.max(0, graceMs);
    while (this.pendingBackgroundWork.size > 0) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) break;
      const pending = [...this.pendingBackgroundWork];
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remainingMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}

export const defaultPrewarmStandbyLeaseRegistry = new PrewarmStandbyLeaseRegistry();
