import { createHash } from "node:crypto";
import type { AiConnectionUsage, AiConnectionUsageLimit } from "@paperclipai/shared";
import { HttpError, tooManyRequests } from "../errors.js";
import {
  AntigravityRuntimeUnavailableError,
  AntigravityUsageError,
  readAntigravityUsage,
  type ReadAntigravityUsageOptions,
} from "../vendor/paperclip-runner/index.js";

type Observation = Pick<AiConnectionUsage, "source" | "planType" | "limits" | "overage">;
type ObjectValue = Record<string, unknown>;
type UsageErrorCode = NonNullable<AiConnectionUsage["errorCode"]>;

export const ANTIGRAVITY_USAGE_SUCCESS_TTL_MS = 60_000;
export const ANTIGRAVITY_USAGE_NEGATIVE_TTL_MS = 15_000;
export const ANTIGRAVITY_USAGE_MAX_CACHE_ENTRIES = 256;
export const ANTIGRAVITY_USAGE_ACTOR_WINDOW_MS = 60_000;
export const ANTIGRAVITY_USAGE_MAX_ACTOR_SPAWNS = 4;
export const ANTIGRAVITY_USAGE_MAX_ACTOR_ENTRIES = 512;
export const MAX_CONCURRENT_ANTIGRAVITY_PROBES = 2;

const NEGATIVE_CACHE_ERROR_CODES = new Set<UsageErrorCode>([
  "authentication_required",
  "permission_denied",
]);

export interface AntigravityUsageProbeContext {
  cacheKey?: string;
  actorKey?: string;
}

export interface AntigravityUsageProbeGuardOptions {
  successTtlMs?: number;
  negativeTtlMs?: number;
  maxCacheEntries?: number;
  actorWindowMs?: number;
  maxActorSpawnsPerWindow?: number;
  maxActorEntries?: number;
  maxConcurrentProbes?: number;
  now?: () => number;
}

export interface AntigravityUsageProbeGuard {
  probe(
    credential: string,
    options?: {
      runUsage?: AntigravityUsageRunner;
      probeContext?: AntigravityUsageProbeContext;
    },
  ): Promise<Observation>;
  reset(): void;
}

type CachedProbeEntry =
  | { kind: "ok"; value: Observation; expiresAt: number }
  | { kind: "error"; code: UsageErrorCode; expiresAt: number };

export type AntigravityUsageRunner = (
  credential: string,
  options?: ReadAntigravityUsageOptions,
) => Promise<Record<string, unknown>>;

export class AntigravityUsageProbeError extends Error {
  constructor(readonly code: NonNullable<AiConnectionUsage["errorCode"]>) {
    super(code);
    this.name = "AntigravityUsageProbeError";
  }
}

const asObject = (value: unknown): ObjectValue =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as ObjectValue) : {};

const asString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

const asFraction = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;

const asNonNegativeNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

const roundPercent = (value: number): number => Math.round(value * 1e6) / 1e6;

function parseIsoTimestamp(value: unknown): string | null {
  const raw = asString(value);
  if (!raw) return null;
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function parseWindowCadence(value: unknown): {
  windowDurationSeconds: number | null;
  resetInterval: string | null;
} {
  const raw = asString(value);
  if (!raw) return { windowDurationSeconds: null, resetInterval: null };
  const normalized = raw.toLowerCase();
  if (normalized === "weekly" || normalized === "7d") {
    return { windowDurationSeconds: 604800, resetInterval: "weekly" };
  }
  if (normalized === "daily" || normalized === "1d") {
    return { windowDurationSeconds: 86400, resetInterval: "daily" };
  }
  const hoursMatch = normalized.match(/^(\d+(?:\.\d+)?)h$/);
  if (hoursMatch) {
    const hours = Number(hoursMatch[1]);
    if (Number.isFinite(hours) && hours > 0) {
      return { windowDurationSeconds: Math.round(hours * 3600), resetInterval: null };
    }
  }
  return { windowDurationSeconds: null, resetInterval: raw };
}

function slugPart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "group";
}

function buildBucketLabel(groupName: string | null, bucketName: string | null, windowLabel: string | null, fallbackId: string): string {
  if (groupName && bucketName) {
    return bucketName.toLowerCase().includes(groupName.toLowerCase()) ? bucketName : `${groupName} · ${bucketName}`;
  }
  if (groupName && windowLabel) return `${groupName} · ${windowLabel}`;
  return bucketName ?? groupName ?? fallbackId;
}

export function parseAntigravityUsageReport(body: unknown): Observation {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new AntigravityUsageProbeError("invalid_response");
  }
  const root = body as ObjectValue;
  const status = asString(root.status);
  if (status && status.toUpperCase() !== "SUCCESS") {
    throw new AntigravityUsageProbeError("invalid_response");
  }
  const command = asObject(root.command);
  const commandName = asString(command.name);
  if (commandName && commandName.toLowerCase() !== "usage") {
    throw new AntigravityUsageProbeError("invalid_response");
  }
  const data = asObject(command.data);
  if (!Array.isArray(data.groups)) {
    throw new AntigravityUsageProbeError("invalid_response");
  }

  const limits: AiConnectionUsageLimit[] = [];
  const seenIds = new Set<string>();

  data.groups.forEach((rawGroup, groupIndex) => {
    const group = asObject(rawGroup);
    const groupName = asString(group.name);
    if (!Array.isArray(group.buckets) || group.buckets.length === 0) return;

    group.buckets.forEach((rawBucket, bucketIndex) => {
      const bucket = asObject(rawBucket);
      const hasRawFraction = bucket.remaining_fraction !== undefined && bucket.remaining_fraction !== null;
      const remainingFraction = asFraction(bucket.remaining_fraction);
      if (hasRawFraction && remainingFraction === null) {
        throw new AntigravityUsageProbeError("invalid_response");
      }
      const hasRawAmount = bucket.remaining_amount !== undefined && bucket.remaining_amount !== null;
      const remainingAmount = asNonNegativeNumber(bucket.remaining_amount);
      if (hasRawAmount && remainingAmount === null) {
        throw new AntigravityUsageProbeError("invalid_response");
      }
      const resetsAt = parseIsoTimestamp(bucket.reset_time);
      if (remainingFraction === null && remainingAmount === null && resetsAt === null) return;

      const windowLabel = asString(bucket.window);
      const { windowDurationSeconds, resetInterval } = parseWindowCadence(windowLabel);
      const baseId =
        asString(bucket.id) ??
        `${groupName ? slugPart(groupName) : `group_${groupIndex}`}.${windowLabel ? slugPart(windowLabel) : `bucket_${bucketIndex}`}`;
      let id = baseId;
      let suffix = 1;
      while (seenIds.has(id)) {
        id = `${baseId}.${suffix}`;
        suffix += 1;
      }
      seenIds.add(id);

      const usedPercent = remainingFraction === null ? null : roundPercent((1 - remainingFraction) * 100);
      const remainingPercent = remainingFraction === null ? null : roundPercent(remainingFraction * 100);
      const unit =
        remainingAmount !== null
          ? asString(bucket.unit)
          : remainingFraction !== null
            ? "percent"
            : null;
      const limitReached =
        remainingFraction !== null
          ? remainingFraction <= 0
          : remainingAmount !== null
            ? remainingAmount <= 0
            : null;

      limits.push({
        id,
        label: buildBucketLabel(groupName, asString(bucket.name), windowLabel, id),
        scope: groupName,
        windowDurationSeconds,
        ...(resetInterval ? { resetInterval } : {}),
        resetsAt,
        usedPercent,
        remainingPercent,
        used: null,
        limit: null,
        remaining: remainingAmount,
        unit,
        limitReached,
        allowed: null,
      });
    });
  });

  if (!limits.some(entry => entry.usedPercent !== null || entry.remaining !== null || entry.limitReached !== null)) {
    throw new AntigravityUsageProbeError("invalid_response");
  }

  return {
    source: "antigravity_cli_usage",
    planType: asString(data.plan_type) ?? asString(data.plan) ?? asString(data.tier),
    limits,
    overage: null,
  };
}

function cloneObservation(observation: Observation): Observation {
  return {
    source: observation.source,
    planType: observation.planType,
    limits: observation.limits.map(entry => ({ ...entry })),
    overage: observation.overage ? { ...observation.overage } : null,
  };
}

function resolveCacheKey(credential: string, probeContext?: AntigravityUsageProbeContext): string {
  const customKey = asString(probeContext?.cacheKey);
  if (customKey) return customKey;
  return createHash("sha256").update(credential).digest("hex");
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : fallback;
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

export function createAntigravityUsageProbeGuard(
  options: AntigravityUsageProbeGuardOptions = {},
): AntigravityUsageProbeGuard {
  const successTtlMs = normalizeNonNegativeInt(options.successTtlMs, ANTIGRAVITY_USAGE_SUCCESS_TTL_MS);
  const negativeTtlMs = normalizeNonNegativeInt(options.negativeTtlMs, ANTIGRAVITY_USAGE_NEGATIVE_TTL_MS);
  const maxCacheEntries = normalizePositiveInt(options.maxCacheEntries, ANTIGRAVITY_USAGE_MAX_CACHE_ENTRIES);
  const actorWindowMs = normalizePositiveInt(options.actorWindowMs, ANTIGRAVITY_USAGE_ACTOR_WINDOW_MS);
  const maxActorSpawnsPerWindow = normalizePositiveInt(
    options.maxActorSpawnsPerWindow,
    ANTIGRAVITY_USAGE_MAX_ACTOR_SPAWNS,
  );
  const maxActorEntries = normalizePositiveInt(options.maxActorEntries, ANTIGRAVITY_USAGE_MAX_ACTOR_ENTRIES);
  const maxConcurrentProbes = normalizePositiveInt(
    options.maxConcurrentProbes,
    MAX_CONCURRENT_ANTIGRAVITY_PROBES,
  );
  const nowFn = options.now ?? Date.now;

  const cache = new Map<string, CachedProbeEntry>();
  const inFlight = new Map<string, Promise<Observation>>();
  const actorSpawns = new Map<string, number[]>();
  let activeProbes = 0;
  let generation = 0;

  function setCacheEntry(key: string, entry: CachedProbeEntry): void {
    cache.delete(key);
    if (cache.size >= maxCacheEntries) {
      const current = nowFn();
      for (const [candidateKey, candidate] of cache) {
        if (candidate.expiresAt <= current) cache.delete(candidateKey);
      }
    }
    while (cache.size >= maxCacheEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
    cache.set(key, entry);
  }

  function pruneStaleActors(cutoff: number): void {
    for (const [key, timestamps] of actorSpawns) {
      const recent = timestamps.filter(ts => ts > cutoff);
      if (recent.length === 0) {
        actorSpawns.delete(key);
      } else if (recent.length !== timestamps.length) {
        actorSpawns.set(key, recent);
      }
    }
  }

  async function probe(
    credential: string,
    probeOptions: {
      runUsage?: AntigravityUsageRunner;
      probeContext?: AntigravityUsageProbeContext;
    } = {},
  ): Promise<Observation> {
    const now = nowFn();
    const cacheKey = resolveCacheKey(credential, probeOptions.probeContext);
    const cached = cache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > now) {
        cache.delete(cacheKey);
        cache.set(cacheKey, cached);
        if (cached.kind === "ok") return cloneObservation(cached.value);
        throw new AntigravityUsageProbeError(cached.code);
      }
      cache.delete(cacheKey);
    }

    const existing = inFlight.get(cacheKey);
    if (existing) {
      return cloneObservation(await existing);
    }

    const actorKey = asString(probeOptions.probeContext?.actorKey);
    let actorRecent: number[] = [];
    if (actorKey) {
      const cutoff = now - actorWindowMs;
      if (actorSpawns.size >= maxActorEntries) {
        pruneStaleActors(cutoff);
      }
      actorRecent = (actorSpawns.get(actorKey) ?? []).filter(ts => ts > cutoff);
      if (actorRecent.length === 0) {
        actorSpawns.delete(actorKey);
      } else {
        actorSpawns.delete(actorKey);
        actorSpawns.set(actorKey, actorRecent);
      }
      if (actorRecent.length >= maxActorSpawnsPerWindow) {
        throw tooManyRequests("Too many Antigravity usage checks. Try again later.");
      }
    }

    if (activeProbes >= maxConcurrentProbes) {
      throw tooManyRequests("Too many concurrent Antigravity usage checks. Try again later.");
    }

    if (actorKey) {
      if (!actorSpawns.has(actorKey) && actorSpawns.size >= maxActorEntries) {
        const oldestActor = actorSpawns.keys().next().value;
        if (oldestActor !== undefined) actorSpawns.delete(oldestActor);
      }
      actorSpawns.set(actorKey, [...actorRecent, now]);
    }

    activeProbes += 1;
    const runGeneration = generation;
    const runner = probeOptions.runUsage ?? readAntigravityUsage;

    let settled = false;
    let probePromise: Promise<Observation> | undefined;
    probePromise = (async (): Promise<Observation> => {
      try {
        let report: unknown;
        try {
          report = await runner(credential);
        } catch (error) {
          if (error instanceof HttpError) throw error;
          if (error instanceof AntigravityUsageProbeError) throw error;
          if (error instanceof AntigravityUsageError) throw new AntigravityUsageProbeError(error.code);
          if (error instanceof AntigravityRuntimeUnavailableError) {
            throw new AntigravityUsageProbeError("provider_unavailable");
          }
          throw new AntigravityUsageProbeError("provider_unavailable");
        }
        const observation = parseAntigravityUsageReport(report);
        if (generation === runGeneration && successTtlMs > 0) {
          const completedAt = nowFn();
          const futureResets = observation.limits
            .map(limit => (limit.resetsAt ? Date.parse(limit.resetsAt) : Number.NaN))
            .filter(ts => Number.isFinite(ts) && ts > completedAt);
          const expiresAt = Math.min(completedAt + successTtlMs, ...futureResets);
          if (expiresAt > completedAt) {
            setCacheEntry(cacheKey, {
              kind: "ok",
              value: cloneObservation(observation),
              expiresAt,
            });
          }
        }
        return observation;
      } catch (error) {
        if (
          generation === runGeneration &&
          negativeTtlMs > 0 &&
          error instanceof AntigravityUsageProbeError &&
          NEGATIVE_CACHE_ERROR_CODES.has(error.code)
        ) {
          setCacheEntry(cacheKey, {
            kind: "error",
            code: error.code,
            expiresAt: nowFn() + negativeTtlMs,
          });
        }
        throw error;
      } finally {
        settled = true;
        if (generation === runGeneration) {
          if (probePromise && inFlight.get(cacheKey) === probePromise) {
            inFlight.delete(cacheKey);
          }
          activeProbes = Math.max(0, activeProbes - 1);
        }
      }
    })();

    if (!settled && generation === runGeneration) {
      inFlight.set(cacheKey, probePromise);
    }
    return cloneObservation(await probePromise);
  }

  function reset(): void {
    generation += 1;
    cache.clear();
    inFlight.clear();
    actorSpawns.clear();
    activeProbes = 0;
  }

  return { probe, reset };
}

const defaultAntigravityUsageProbeGuard = createAntigravityUsageProbeGuard();

export function resetAntigravityUsageProbeGuard(): void {
  defaultAntigravityUsageProbeGuard.reset();
}

export async function probeAntigravityConnectionUsage(
  credential: string,
  options: {
    runUsage?: AntigravityUsageRunner;
    probeContext?: AntigravityUsageProbeContext;
    guard?: AntigravityUsageProbeGuard;
  } = {},
): Promise<Observation> {
  const guard = options.guard ?? defaultAntigravityUsageProbeGuard;
  return guard.probe(credential, {
    runUsage: options.runUsage,
    probeContext: options.probeContext,
  });
}
