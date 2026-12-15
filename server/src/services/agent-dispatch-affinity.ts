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
 *      can transition idle-to-busy without starvation; stops, drains, and fences exclude them).
 *   3. Its handover or controller lease is currently active (`dispatch_lease_expires_at > now()
 *      or lease_expires_at > now()`), expiring out unscoped foreign rows automatically.
 */
export async function listLiveDispatchingBootIds(
  db: Db,
  options: ListLiveDispatchingBootIdsOptions = {},
): Promise<string[]> {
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
  const result: string[] = [];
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
      result.push(row.bootId);
      continue;
    }

    if (cohortFilter) {
      // Same explicit cohort in another container: healthy idle siblings stay selectable
      // until stopped, fenced, or drained (dispatch_lease_expires_at cleared).
      result.push(row.bootId);
      continue;
    }

    if (row.leaseActive) {
      result.push(row.bootId);
    }
  }
  return result;
}

function decideAffinity(
  agentId: string,
  localBootId: string,
  liveBootIds: readonly string[],
): AgentDispatchAffinityDecision {
  const normalized = normalizeBootIds(liveBootIds);
  if (normalized.length === 0 || (normalized.length === 1 && normalized[0] === localBootId)) {
    return {
      agentId,
      localBootId,
      preferredBootId: localBootId,
      isLocal: true,
      liveBootIds: normalized.length ? normalized : [localBootId],
      singleWorkerFastPath: true,
    };
  }
  const preferredBootId = selectPreferredDispatchBootId(agentId, normalized) ?? localBootId;
  return {
    agentId,
    localBootId,
    preferredBootId,
    isLocal: preferredBootId === localBootId,
    liveBootIds: normalized,
    singleWorkerFastPath: false,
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
  const liveBootIds = await listLiveDispatchingBootIds(db, options);
  return decideAffinity(agentId, localBootId, liveBootIds);
}

/**
 * Creates a sleep-safe, lazy-cached soft affinity resolver for a worker process.
 *
 * Issues zero background timers and zero SQL while idle. Concurrent callers
 * share a single in-flight read, and transient DB read failures fail open to
 * `localBootId` so dispatch never stalls.
 */
export function createAgentDispatchAffinity(options: AgentDispatchAffinityOptions) {
  const { db } = options;
  const localBootId = options.bootId ?? currentControllerBootId();
  const cohortId = options.cohortId ?? null;
  const processSpace = options.processSpace ?? null;
  const localProcessSpace = options.localProcessSpace;
  const isProcessAlive = options.isProcessAlive;
  const cacheTtlMs = Math.max(0, options.cacheTtlMs ?? AGENT_DISPATCH_AFFINITY_CACHE_TTL_MS);
  const now = options.now ?? (() => Date.now());

  let cachedBootIds: string[] | null = null;
  let cachedAt = Number.NEGATIVE_INFINITY;
  let cacheGeneration = 0;
  let inFlight: { generation: number; promise: Promise<string[]> } | null = null;

  async function listLiveBootIds(readOptions: { forceRefresh?: boolean } = {}): Promise<string[]> {
    const force = readOptions.forceRefresh === true;
    if (!force && cachedBootIds !== null && now() - cachedAt < cacheTtlMs) {
      return cachedBootIds;
    }
    if (!force && inFlight && inFlight.generation === cacheGeneration) {
      return inFlight.promise;
    }
    const generation = cacheGeneration;
    const promise = listLiveDispatchingBootIds(db, {
      cohortId,
      processSpace,
      localProcessSpace,
      isProcessAlive,
    }).then(
      (bootIds) => {
        if (generation === cacheGeneration) {
          cachedBootIds = bootIds;
          cachedAt = now();
        }
        return bootIds;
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

  return {
    localBootId,
    listLiveBootIds,
    invalidate(): void {
      cacheGeneration += 1;
      cachedBootIds = null;
      cachedAt = Number.NEGATIVE_INFINITY;
      inFlight = null;
    },
    async resolve(agentId: string): Promise<AgentDispatchAffinityDecision> {
      try {
        const liveBootIds = await listLiveBootIds();
        return decideAffinity(agentId, localBootId, liveBootIds);
      } catch (err) {
        logger.warn({ err, agentId, localBootId }, "agent dispatch affinity read failed; falling back to local boot");
        return {
          agentId,
          localBootId,
          preferredBootId: localBootId,
          isLocal: true,
          liveBootIds: [localBootId],
          singleWorkerFastPath: true,
        };
      }
    },
    async isPreferred(agentId: string): Promise<boolean> {
      return (await this.resolve(agentId)).isLocal;
    },
  };
}
