import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import {
  currentControllerBootId,
  currentProcessSpaceHash,
  processExists,
  UNKNOWN_PROCESS_SPACE,
} from "./controller-process-identity.js";

export const AGENT_DISPATCH_AFFINITY_CACHE_TTL_MS = 2_000;
export const AGENT_DISPATCH_UNRESPONSIVE_COOLDOWN_MS = 60_000;
/** Minimum consecutive misses required before lazily demoting an unleased remote cohort peer. */
export const AGENT_DISPATCH_UNRESPONSIVE_MISS_THRESHOLD = 3;
/** Minimum elapsed span (exceeding the 1 s notification coalescing window) before demoting a peer. */
export const AGENT_DISPATCH_UNRESPONSIVE_MISS_WINDOW_MS = 2_000;
const UNRESPONSIVE_MISS_STALE_MS = 15_000;
const MAX_UNRESPONSIVE_PEERS = 256;
const AFFINITY_HASH_DOMAIN = "paperclip:agent-dispatch-affinity:v1\0";
const COHORT_PROCESS_SPACE_DELIMITER = "|cohort:";

export type AgentDispatchAffinityDecision = {
  agentId: string;
  localBootId: string;
  preferredBootId: string;
  isLocal: boolean;
  liveBootIds: readonly string[];
  /** True when only local boot (or 0 live boots / DB read fallback) applied. */
  singleWorkerFastPath: boolean;
  /** True when the preferred boot has an active DB lease (or proven-live local PID / local boot). */
  preferredLeaseActive: boolean;
};

export type ListLiveDispatchingBootIdsOptions = {
  /** Optional explicit cohort filter; idle non-stopped/non-fenced siblings in this cohort stay eligible. */
  cohortId?: string | null;
  /** Optional raw process-space filter (strips any fallback cohort suffix). */
  processSpace?: string | null;
  excludeBootIds?: readonly string[];
  /** Local process-space override for tests (defaults to `currentProcessSpaceHash()`). */
  localProcessSpace?: string;
  /** OS PID liveness probe for same-host sibling checks (defaults to `processExists`). */
  isProcessAlive?: (pid: number) => boolean;
};

export type ResolveAgentDispatchAffinityOptions = ListLiveDispatchingBootIdsOptions & {
  bootId?: string;
};

export type AgentDispatchAffinityOptions = {
  db: Db;
  bootId?: string;
  cohortId?: string | null;
  processSpace?: string | null;
  localProcessSpace?: string;
  isProcessAlive?: (pid: number) => boolean;
  cacheTtlMs?: number;
  /** Lazy cooldown for remote idle peers confirmed unresponsive across multiple dispatches (default 60 s). */
  unresponsiveCooldownMs?: number;
  /** Minimum misses required before demoting an unleased remote peer (default 3). */
  unresponsiveMissThreshold?: number;
  /** Minimum time span across misses before demoting (default 2000 ms, > 1 s coalescing window). */
  unresponsiveMissWindowMs?: number;
  now?: () => number;
};

function normalizeBootIds(liveBootIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of liveBootIds) {
    const bootId = raw.trim();
    if (!bootId || seen.has(bootId)) continue;
    seen.add(bootId);
    normalized.push(bootId);
  }
  return normalized;
}

function stripCohortSuffix(processSpace: string): string {
  const index = processSpace.indexOf(COHORT_PROCESS_SPACE_DELIMITER);
  return index >= 0 ? processSpace.slice(0, index) : processSpace;
}

function decodeCohortSuffix(processSpace: string): string | null {
  const index = processSpace.indexOf(COHORT_PROCESS_SPACE_DELIMITER);
  if (index < 0) return null;
  const encoded = processSpace.slice(index + COHORT_PROCESS_SPACE_DELIMITER.length);
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

/**
 * Computes the deterministic 64-bit Rendezvous / Highest Random Weight (HRW)
 * score for an `(agentId, bootId)` pair.
 */
export function scoreAgentDispatchAffinity(agentId: string, bootId: string): bigint {
  return createHash("sha256")
    .update(AFFINITY_HASH_DOMAIN)
    .update(agentId)
    .update("\0")
    .update(bootId)
    .digest()
    .readBigUInt64BE(0);
}

/**
 * Ranks candidate live worker boot IDs in descending Rendezvous / HRW weight
 * order for `agentId` with deterministic lexicographical tie-breaking.
 */
export function rankDispatchBootIds(agentId: string, liveBootIds: readonly string[]): string[] {
  const candidates = normalizeBootIds(liveBootIds);
  if (candidates.length <= 1) return candidates;
  const scored = candidates.map((bootId) => ({
    bootId,
    score: scoreAgentDispatchAffinity(agentId, bootId),
  }));
  scored.sort((a, b) => {
    if (a.score !== b.score) return a.score > b.score ? -1 : 1;
    return a.bootId < b.bootId ? -1 : a.bootId > b.bootId ? 1 : 0;
  });
  return scored.map((entry) => entry.bootId);
}

/**
 * Selects the single highest-weight Rendezvous / HRW worker `bootId` for
 * `agentId` across `liveBootIds`. Avoids hashing when `liveBootIds.length <= 1`.
 */
export function selectPreferredDispatchBootId(agentId: string, liveBootIds: readonly string[]): string | null {
  const candidates = normalizeBootIds(liveBootIds);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;
  let bestBootId = candidates[0]!;
  let bestScore = scoreAgentDispatchAffinity(agentId, bestBootId);
  for (let i = 1; i < candidates.length; i += 1) {
    const bootId = candidates[i]!;
    const score = scoreAgentDispatchAffinity(agentId, bootId);
    if (score > bestScore || (score === bestScore && bootId < bestBootId)) {
      bestBootId = bootId;
      bestScore = score;
    }
  }
  return bestBootId;
}

type LiveDispatchCandidateRow = {
  bootId: string;
  processSpace: string;
  pid: number;
  leaseActive: boolean;
  nativeCohortId: string | null;
};

type LiveDispatchCandidate = {
  bootId: string;
  /** True when proven live by an active lease or live local OS PID (false for idle remote cohort peers). */
  provenLive: boolean;
};

async function listLiveDispatchingCandidates(
  db: Db,
  options: ListLiveDispatchingBootIdsOptions = {},
): Promise<LiveDispatchCandidate[]> {
  const cohortFilter = options.cohortId?.trim() || null;
  const processSpaceFilter = options.processSpace?.trim() ? stripCohortSuffix(options.processSpace.trim()) : null;
  const localSpace = options.localProcessSpace ?? currentProcessSpaceHash();
  const isAlive = options.isProcessAlive ?? processExists;

  const rows = await db.execute<LiveDispatchCandidateRow>(sql`
    select
      boot_id as "bootId",
      process_space as "processSpace",
      pid,
      (dispatch_lease_expires_at > now() or lease_expires_at > now()) as "leaseActive",
      nullif(to_jsonb(controller_instances)->>'cohort_id', '') as "nativeCohortId"
    from controller_instances
    where stopped_at is null
      and fenced_at is null
      and dispatching_at is not null
      and dispatch_lease_expires_at is not null
    order by epoch asc, boot_id asc`,
  ) as unknown as LiveDispatchCandidateRow[];

  const excluded = options.excludeBootIds?.length ? new Set(options.excludeBootIds) : null;
  const result: LiveDispatchCandidate[] = [];
  for (const row of rows) {
    if (!row?.bootId) continue;
    if (excluded?.has(row.bootId)) continue;

    const rawSpace = stripCohortSuffix(row.processSpace ?? "");
    const rowCohort = row.nativeCohortId?.trim() || decodeCohortSuffix(row.processSpace ?? "");

    if (cohortFilter && rowCohort !== cohortFilter) continue;
    if (processSpaceFilter && rawSpace !== processSpaceFilter) continue;

    const isSameLocalSpace =
      localSpace !== UNKNOWN_PROCESS_SPACE && rawSpace.length > 0 && rawSpace === localSpace;
    if (isSameLocalSpace) {
      if (!Number.isInteger(row.pid) || row.pid <= 0 || !isAlive(row.pid)) continue;
      result.push({ bootId: row.bootId, provenLive: true });
      continue;
    }

    if (cohortFilter) {
      // Same explicit cohort in another container: healthy idle siblings stay selectable
      // until stopped, fenced, or drained (dispatch_lease_expires_at cleared), while
      // `provenLive: row.leaseActive` lets soft-affinity takeover demote crashed silent peers.
      result.push({ bootId: row.bootId, provenLive: Boolean(row.leaseActive) });
      continue;
    }

    if (row.leaseActive) {
      result.push({ bootId: row.bootId, provenLive: true });
    }
  }
  return result;
}

/**
 * Queries live, non-fenced, non-stopped dispatching `controller_instances` rows.
 *
 * A dispatching worker is considered eligible while:
 * - `stopped_at is null and fenced_at is null`
 * - `dispatching_at is not null` (excludes non-dispatching `web`-only rows)
 * - `dispatch_lease_expires_at is not null` (draining/released workers clear it to NULL)
 * - And one of:
 *   1. It shares this worker's readable local `process_space` and its OS PID is still alive
 *      (keeps healthy idle same-host siblings eligible after leases lapse during DB sleep,
 *      while immediately excluding crashed local PIDs).
 *   2. An explicit `cohortId` filter is active and the row belongs to that cohort
 *      (keeps healthy idle same-cohort remote siblings eligible across idle sleep so they
 *      can transition idle-to-busy without starvation; stops, drains, fences, and
 *      unresponsive-peer demotion exclude dead peers).
 *   3. Its handover or controller lease is currently active (`dispatch_lease_expires_at > now()
 *      or lease_expires_at > now()`), expiring out unscoped foreign rows automatically.
 */
export async function listLiveDispatchingBootIds(
  db: Db,
  options: ListLiveDispatchingBootIdsOptions = {},
): Promise<string[]> {
  return (await listLiveDispatchingCandidates(db, options)).map((candidate) => candidate.bootId);
}

function decideAffinity(
  agentId: string,
  localBootId: string,
  candidates: readonly LiveDispatchCandidate[],
): AgentDispatchAffinityDecision {
  const provenByBootId = new Map<string, boolean>();
  const rawBootIds: string[] = [];
  for (const candidate of candidates) {
    const bootId = candidate.bootId.trim();
    if (!bootId) continue;
    rawBootIds.push(bootId);
    provenByBootId.set(bootId, (provenByBootId.get(bootId) ?? false) || candidate.provenLive);
  }
  const normalized = normalizeBootIds(rawBootIds);
  if (normalized.length === 0 || (normalized.length === 1 && normalized[0] === localBootId)) {
    return {
      agentId,
      localBootId,
      preferredBootId: localBootId,
      isLocal: true,
      liveBootIds: normalized.length ? normalized : [localBootId],
      singleWorkerFastPath: true,
      preferredLeaseActive: true,
    };
  }
  const preferredBootId = selectPreferredDispatchBootId(agentId, normalized) ?? localBootId;
  const isLocal = preferredBootId === localBootId;
  return {
    agentId,
    localBootId,
    preferredBootId,
    isLocal,
    liveBootIds: normalized,
    singleWorkerFastPath: false,
    preferredLeaseActive: isLocal || (provenByBootId.get(preferredBootId) ?? true),
  };
}

/**
 * Resolves soft consistent-hash dispatch affinity for `agentId` against the
 * current live dispatching `controller_instances` rows.
 */
export async function resolveAgentDispatchAffinity(
  db: Db,
  agentId: string,
  options: ResolveAgentDispatchAffinityOptions = {},
): Promise<AgentDispatchAffinityDecision> {
  const localBootId = options.bootId ?? currentControllerBootId();
  const candidates = await listLiveDispatchingCandidates(db, options);
  return decideAffinity(agentId, localBootId, candidates);
}

/**
 * Creates a sleep-safe, lazy-cached soft affinity resolver for a worker process.
 *
 * Issues zero background timers and zero SQL while idle. Concurrent callers
 * share a single in-flight read, and transient DB read failures fail open to
 * `localBootId` so dispatch never stalls. Remote idle cohort peers that fail
 * to claim their preferred agent can be lazily demoted via `reportPeerUnresponsive`
 * until they renew an active lease or the cooldown expires.
 */
export function createAgentDispatchAffinity(options: AgentDispatchAffinityOptions) {
  const { db } = options;
  const localBootId = options.bootId ?? currentControllerBootId();
  const cohortId = options.cohortId ?? null;
  const processSpace = options.processSpace ?? null;
  const localProcessSpace = options.localProcessSpace;
  const isProcessAlive = options.isProcessAlive;
  const cacheTtlMs = Math.max(0, options.cacheTtlMs ?? AGENT_DISPATCH_AFFINITY_CACHE_TTL_MS);
  const unresponsiveCooldownMs = Math.max(
    0,
    options.unresponsiveCooldownMs ?? AGENT_DISPATCH_UNRESPONSIVE_COOLDOWN_MS,
  );
  const unresponsiveMissThreshold = Math.max(
    1,
    options.unresponsiveMissThreshold ?? AGENT_DISPATCH_UNRESPONSIVE_MISS_THRESHOLD,
  );
  const unresponsiveMissWindowMs = Math.max(
    0,
    options.unresponsiveMissWindowMs ?? AGENT_DISPATCH_UNRESPONSIVE_MISS_WINDOW_MS,
  );
  const now = options.now ?? (() => Date.now());

  let cachedCandidates: LiveDispatchCandidate[] | null = null;
  let cachedAt = Number.NEGATIVE_INFINITY;
  let cacheGeneration = 0;
  let inFlight: { generation: number; promise: Promise<LiveDispatchCandidate[]> } | null = null;
  const unresponsiveUntil = new Map<string, number>();
  const unresponsiveMisses = new Map<string, { count: number; firstAt: number; lastAt: number }>();

  function pruneUnresponsive(currentMs: number): void {
    for (const [bootId, expiresAt] of unresponsiveUntil) {
      if (expiresAt <= currentMs) unresponsiveUntil.delete(bootId);
    }
    for (const [bootId, state] of unresponsiveMisses) {
      if (currentMs - state.lastAt > UNRESPONSIVE_MISS_STALE_MS) {
        unresponsiveMisses.delete(bootId);
      }
    }
  }

  function clearPeerFailureState(bootId: string): void {
    unresponsiveUntil.delete(bootId);
    unresponsiveMisses.delete(bootId);
  }

  function filterResponsiveCandidates(candidates: readonly LiveDispatchCandidate[]): LiveDispatchCandidate[] {
    if (unresponsiveUntil.size === 0) return [...candidates];
    const currentMs = now();
    pruneUnresponsive(currentMs);
    if (unresponsiveUntil.size === 0) return [...candidates];
    return candidates.filter((candidate) => {
      if (candidate.bootId === localBootId) return true;
      if (candidate.provenLive) {
        clearPeerFailureState(candidate.bootId);
        return true;
      }
      const expiresAt = unresponsiveUntil.get(candidate.bootId);
      return expiresAt === undefined || expiresAt <= currentMs;
    });
  }

  async function loadCandidates(readOptions: { forceRefresh?: boolean } = {}): Promise<LiveDispatchCandidate[]> {
    const force = readOptions.forceRefresh === true;
    if (!force && cachedCandidates !== null && now() - cachedAt < cacheTtlMs) {
      return cachedCandidates;
    }
    if (!force && inFlight && inFlight.generation === cacheGeneration) {
      return inFlight.promise;
    }
    const generation = cacheGeneration;
    const promise = listLiveDispatchingCandidates(db, {
      cohortId,
      processSpace,
      localProcessSpace,
      isProcessAlive,
    }).then(
      (candidates) => {
        for (const candidate of candidates) {
          if (candidate.provenLive) clearPeerFailureState(candidate.bootId);
        }
        if (generation === cacheGeneration) {
          cachedCandidates = candidates;
          cachedAt = now();
        }
        return candidates;
      },
      (err) => {
        throw err;
      },
    ).finally(() => {
      if (inFlight?.promise === promise) inFlight = null;
    });
    inFlight = { generation, promise };
    return promise;
  }

  async function listLiveBootIds(readOptions: { forceRefresh?: boolean } = {}): Promise<string[]> {
    const candidates = await loadCandidates(readOptions);
    return filterResponsiveCandidates(candidates).map((candidate) => candidate.bootId);
  }

  return {
    localBootId,
    listLiveBootIds,
    reportPeerUnresponsive(peerBootId: string): void {
      const normalized = peerBootId.trim();
      if (!normalized || normalized === localBootId || unresponsiveCooldownMs <= 0) return;
      const currentMs = now();
      pruneUnresponsive(currentMs);

      const prev = unresponsiveMisses.get(normalized);
      const next = prev && currentMs - prev.lastAt <= UNRESPONSIVE_MISS_STALE_MS
        ? { count: prev.count + 1, firstAt: prev.firstAt, lastAt: currentMs }
        : { count: 1, firstAt: currentMs, lastAt: currentMs };
      if (unresponsiveMisses.size >= MAX_UNRESPONSIVE_PEERS && !unresponsiveMisses.has(normalized)) {
        const oldest = unresponsiveMisses.keys().next().value;
        if (oldest !== undefined) unresponsiveMisses.delete(oldest);
      }
      unresponsiveMisses.set(normalized, next);

      if (next.count < unresponsiveMissThreshold || currentMs - next.firstAt < unresponsiveMissWindowMs) {
        return;
      }
      unresponsiveMisses.delete(normalized);
      if (unresponsiveUntil.size >= MAX_UNRESPONSIVE_PEERS && !unresponsiveUntil.has(normalized)) {
        const oldest = unresponsiveUntil.keys().next().value;
        if (oldest !== undefined) unresponsiveUntil.delete(oldest);
      }
      unresponsiveUntil.set(normalized, currentMs + unresponsiveCooldownMs);
    },
    invalidate(): void {
      cacheGeneration += 1;
      cachedCandidates = null;
      cachedAt = Number.NEGATIVE_INFINITY;
      inFlight = null;
    },
    async resolve(agentId: string): Promise<AgentDispatchAffinityDecision> {
      try {
        const candidates = filterResponsiveCandidates(await loadCandidates());
        return decideAffinity(agentId, localBootId, candidates);
      } catch (err) {
        logger.warn({ err, agentId, localBootId }, "agent dispatch affinity read failed; falling back to local boot");
        return {
          agentId,
          localBootId,
          preferredBootId: localBootId,
          isLocal: true,
          liveBootIds: [localBootId],
          singleWorkerFastPath: true,
          preferredLeaseActive: true,
        };
      }
    },
    async isPreferred(agentId: string): Promise<boolean> {
      return (await this.resolve(agentId)).isLocal;
    },
  };
}
