import { createHash } from "node:crypto";
import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import { controllerInstances, type Db } from "@paperclipai/db";
import { currentControllerBootId } from "./controller-process-identity.js";

/**
 * Sleep-aware PostgreSQL leader election and mutual exclusion for singleton
 * background duties across multi-worker Paperclip deployments.
 *
 * Design invariants:
 * - Zero recurring SQL timers (`setInterval` / recursive `setTimeout`) while idle
 *   or disarmed, so Neon / serverless Postgres can scale to zero.
 * - Zero session-level advisory locks (`pg_advisory_lock`) or long-lived open
 *   connections. Short sweeps use transaction-scoped non-blocking
 *   `pg_try_advisory_xact_lock(hashtextextended('singleton_leader:' || scope, 0))`
 *   combined with a `controller_instances` liveness check, releasing both lock
 *   and connection immediately when the transaction commits or rolls back.
 * - Stateful long-lived duties (such as inbound chat gateways) query
 *   deterministic live leadership (`resolveSingletonLeaderBootId`) over live
 *   `controller_instances` rows (`stopped_at is null and fenced_at is null and
 *   lease_expires_at > now()`) on demand, failing over automatically when the
 *   previous leader stops, is fenced, or expires.
 * - Standalone `N=1` deployments work automatically with zero env flags even
 *   when `controller_instances` has no live rows yet.
 */

export const SINGLETON_LEADER_SCOPES = {
  routinesAndSweeps: "routines_and_sweeps",
  inboundChatGateways: "inbound_chat_gateways",
  pluginScheduledJobs: "plugin_scheduled_jobs",
} as const;

export type KnownSingletonLeaderScope =
  (typeof SINGLETON_LEADER_SCOPES)[keyof typeof SINGLETON_LEADER_SCOPES];

export type SingletonLeaderScope = KnownSingletonLeaderScope | (string & {});

export type SingletonLeaderElectionStrategy = "rendezvous" | "lowest_epoch";

export interface SingletonLeaderCandidate {
  bootId: string;
  epoch: number;
}

export type SingletonLeaderTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type SingletonLeaderDb = Pick<Db, "select" | "transaction">;

export interface SingletonLeadershipContext {
  scope: string;
  bootId: string;
  tx: SingletonLeaderTransaction;
}

export type SingletonLeadershipSkipReason =
  | "disarmed"
  | "boot_stopped"
  | "boot_fenced"
  | "no_live_candidates"
  | "peer_is_leader"
  | "lock_contended";

export type SingletonLeadershipResult<T> =
  | {
      acquired: true;
      reason: "acquired";
      value: T;
      leaderBootId: string;
    }
  | {
      acquired: false;
      reason: SingletonLeadershipSkipReason;
      leaderBootId: string | null;
    };

export interface SingletonLeadershipEvaluation {
  scope: string;
  bootId: string;
  leaderBootId: string | null;
  isLeader: boolean;
  reason:
    | "elected_live_leader"
    | "standalone_no_live_peers"
    | "no_live_candidates"
    | "peer_is_leader"
    | "boot_stopped"
    | "boot_fenced"
    | "disarmed";
  liveCandidateCount: number;
}

export interface ResolveSingletonLeaderOptions {
  strategy?: SingletonLeaderElectionStrategy;
}

export interface WithSingletonLeadershipOptions {
  /**
   * When true, also enforces deterministic live-leader election over active
   * `controller_instances` rows before acquiring the transaction-scoped
   * advisory lock (falling back to standalone execution when no live rows
   * exist unless `allowStandaloneFallback` is false).
   */
  requireElectedLeader?: boolean;
}

export interface CreateSingletonLeaderElectorOptions {
  /** Override this process's boot id (defaults to `currentControllerBootId()`). */
  bootId?: string;
  /** Deterministic leader selection strategy over live `controller_instances`. */
  strategy?: SingletonLeaderElectionStrategy;
  /** Start disarmed so calls short-circuit with zero SQL until `arm()` is called. */
  startDisarmed?: boolean;
  /**
   * Allow standalone `N=1` leadership when `controller_instances` has zero live
   * rows (defaults to `true` so single-process setups work with zero env flags).
   */
  allowStandaloneFallback?: boolean;
  /** Default `requireElectedLeader` posture for `withSingletonLeadership`. */
  requireElectedLeader?: boolean;
}

export interface SingletonLeaderElector {
  readonly bootId: string;
  isArmed(): boolean;
  arm(): void;
  disarm(): void;
  stop(): void;
  resolveLeader(scope: SingletonLeaderScope): Promise<string | null>;
  evaluateLeadership(scope: SingletonLeaderScope): Promise<SingletonLeadershipEvaluation>;
  isLeader(scope: SingletonLeaderScope): Promise<boolean>;
  withSingletonLeadership<T>(
    scope: SingletonLeaderScope,
    fn: (context: SingletonLeadershipContext) => Promise<T>,
    options?: WithSingletonLeadershipOptions,
  ): Promise<SingletonLeadershipResult<T>>;
}

const ADVISORY_LOCK_KEY_PREFIX = "singleton_leader:";

function normalizeSingletonScope(scope: string): string {
  const normalized = typeof scope === "string" ? scope.trim() : "";
  if (normalized.length === 0) {
    throw new Error("Singleton leader scope must be a non-empty string");
  }
  return normalized;
}

/**
 * Stable PostgreSQL advisory lock key namespace for a singleton scope.
 */
export function singletonLeaderAdvisoryLockKey(scope: SingletonLeaderScope): string {
  return `${ADVISORY_LOCK_KEY_PREFIX}${normalizeSingletonScope(scope)}`;
}

function compareAscii(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function rendezvousWeight(scope: string, bootId: string): Buffer {
  return createHash("sha256").update(`${scope}\0${bootId}`).digest();
}

/**
 * Deterministically picks one leader `bootId` from live `controller_instances`
 * candidates for a given `scope`.
 *
 * - `"rendezvous"` (default): Highest Random Weight (HRW) SHA-256 over
 *   `${scope}\0${bootId}`, spreading independent scopes across workers while
 *   minimizing churn when a worker joins or leaves.
 * - `"lowest_epoch"`: picks the oldest live worker (`epoch` ascending,
 *   tie-broken by `bootId` ascending).
 */
export function selectSingletonLeaderBootId(
  candidates: readonly SingletonLeaderCandidate[],
  scope: SingletonLeaderScope,
  strategy: SingletonLeaderElectionStrategy = "rendezvous",
): string | null {
  const normalizedScope = normalizeSingletonScope(scope);
  if (candidates.length === 0) return null;

  // Deduplicate by bootId, keeping the lowest epoch deterministically.
  const deduped = new Map<string, SingletonLeaderCandidate>();
  for (const candidate of candidates) {
    const existing = deduped.get(candidate.bootId);
    if (!existing || candidate.epoch < existing.epoch) {
      deduped.set(candidate.bootId, {
        bootId: candidate.bootId,
        epoch: Number(candidate.epoch),
      });
    }
  }
  const unique = [...deduped.values()];
  if (unique.length === 1) return unique[0]!.bootId;

  if (strategy === "lowest_epoch") {
    let best = unique[0]!;
    for (let i = 1; i < unique.length; i += 1) {
      const candidate = unique[i]!;
      if (
        candidate.epoch < best.epoch
        || (candidate.epoch === best.epoch && compareAscii(candidate.bootId, best.bootId) < 0)
      ) {
        best = candidate;
      }
    }
    return best.bootId;
  }

  let best = unique[0]!;
  let bestWeight = rendezvousWeight(normalizedScope, best.bootId);
  for (let i = 1; i < unique.length; i += 1) {
    const candidate = unique[i]!;
    const weight = rendezvousWeight(normalizedScope, candidate.bootId);
    const cmp = Buffer.compare(weight, bestWeight);
    if (
      cmp > 0
      || (cmp === 0
        && (candidate.epoch < best.epoch
          || (candidate.epoch === best.epoch && compareAscii(candidate.bootId, best.bootId) < 0)))
    ) {
      best = candidate;
      bestWeight = weight;
    }
  }
  return best.bootId;
}

function readExecutedRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (
    result
    && typeof result === "object"
    && "rows" in result
    && Array.isArray((result as { rows: unknown }).rows)
  ) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

interface ControllerCandidateRow {
  bootId: string;
  epoch: number;
  stopped: boolean;
  fenced: boolean;
  live: boolean;
}

async function queryOwnAndLiveCandidates(
  db: Pick<Db, "select">,
  bootId: string,
): Promise<ControllerCandidateRow[]> {
  return db
    .select({
      bootId: controllerInstances.bootId,
      epoch: controllerInstances.epoch,
      stopped: sql<boolean>`${controllerInstances.stoppedAt} is not null`,
      fenced: sql<boolean>`${controllerInstances.fencedAt} is not null`,
      live: sql<boolean>`${controllerInstances.leaseExpiresAt} > now()`,
    })
    .from(controllerInstances)
    .where(
      or(
        eq(controllerInstances.bootId, bootId),
        and(
          isNull(controllerInstances.stoppedAt),
          isNull(controllerInstances.fencedAt),
          sql`${controllerInstances.leaseExpiresAt} > now()`,
        ),
      ),
    )
    .orderBy(asc(controllerInstances.epoch), asc(controllerInstances.bootId));
}

function evaluateRows(
  rows: readonly ControllerCandidateRow[],
  bootId: string,
  normalizedScope: string,
  strategy: SingletonLeaderElectionStrategy,
  allowStandaloneFallback: boolean,
): SingletonLeadershipEvaluation {
  const ownRow = rows.find((row) => row.bootId === bootId);
  const liveCandidates: SingletonLeaderCandidate[] = rows
    .filter((row) => !row.stopped && !row.fenced && row.live)
    .map((row) => ({ bootId: row.bootId, epoch: Number(row.epoch) }));
  const elected = selectSingletonLeaderBootId(liveCandidates, normalizedScope, strategy);

  if (ownRow?.stopped) {
    return {
      scope: normalizedScope,
      bootId,
      leaderBootId: elected,
      isLeader: false,
      reason: "boot_stopped",
      liveCandidateCount: liveCandidates.length,
    };
  }
  if (ownRow?.fenced) {
    return {
      scope: normalizedScope,
      bootId,
      leaderBootId: elected,
      isLeader: false,
      reason: "boot_fenced",
      liveCandidateCount: liveCandidates.length,
    };
  }
  if (liveCandidates.length === 0) {
    if (allowStandaloneFallback) {
      return {
        scope: normalizedScope,
        bootId,
        leaderBootId: bootId,
        isLeader: true,
        reason: "standalone_no_live_peers",
        liveCandidateCount: 0,
      };
    }
    return {
      scope: normalizedScope,
      bootId,
      leaderBootId: null,
      isLeader: false,
      reason: "no_live_candidates",
      liveCandidateCount: 0,
    };
  }
  if (elected === bootId) {
    return {
      scope: normalizedScope,
      bootId,
      leaderBootId: elected,
      isLeader: true,
      reason: "elected_live_leader",
      liveCandidateCount: liveCandidates.length,
    };
  }
  return {
    scope: normalizedScope,
    bootId,
    leaderBootId: elected,
    isLeader: false,
    reason: "peer_is_leader",
    liveCandidateCount: liveCandidates.length,
  };
}

/**
 * Deterministic live-leader query over live `controller_instances` rows
 * (`stopped_at is null and fenced_at is null and lease_expires_at > now()`).
 *
 * Returns the elected `bootId` or `null` when no live controller instances exist.
 * Issues a single read query on demand with zero background timers or open sockets.
 */
export async function resolveSingletonLeaderBootId(
  db: Pick<Db, "select">,
  scope: SingletonLeaderScope,
  options: ResolveSingletonLeaderOptions = {},
): Promise<string | null> {
  const normalizedScope = normalizeSingletonScope(scope);
  const rows = await db
    .select({
      bootId: controllerInstances.bootId,
      epoch: controllerInstances.epoch,
    })
    .from(controllerInstances)
    .where(
      and(
        isNull(controllerInstances.stoppedAt),
        isNull(controllerInstances.fencedAt),
        sql`${controllerInstances.leaseExpiresAt} > now()`,
      ),
    )
    .orderBy(asc(controllerInstances.epoch), asc(controllerInstances.bootId));

  return selectSingletonLeaderBootId(
    rows.map((row) => ({ bootId: row.bootId, epoch: Number(row.epoch) })),
    normalizedScope,
    options.strategy ?? "rendezvous",
  );
}

/**
 * Creates a sleep-aware singleton leader elector bound to a database client.
 *
 * Never registers timers or persistent Postgres connections. When idle or
 * disarmed, it performs zero SQL statements.
 */
export function createSingletonLeaderElector(
  db: SingletonLeaderDb,
  options: CreateSingletonLeaderElectorOptions = {},
): SingletonLeaderElector {
  const bootId = options.bootId?.trim() || currentControllerBootId();
  const strategy: SingletonLeaderElectionStrategy = options.strategy ?? "rendezvous";
  const allowStandaloneFallback = options.allowStandaloneFallback ?? true;
  const defaultRequireElectedLeader = options.requireElectedLeader ?? false;
  let armed = !(options.startDisarmed ?? false);

  async function evaluateLeadership(
    scope: SingletonLeaderScope,
  ): Promise<SingletonLeadershipEvaluation> {
    const normalizedScope = normalizeSingletonScope(scope);
    if (!armed) {
      return {
        scope: normalizedScope,
        bootId,
        leaderBootId: null,
        isLeader: false,
        reason: "disarmed",
        liveCandidateCount: 0,
      };
    }
    const rows = await queryOwnAndLiveCandidates(db, bootId);
    return evaluateRows(rows, bootId, normalizedScope, strategy, allowStandaloneFallback);
  }

  return {
    bootId,
    isArmed: () => armed,
    arm: () => {
      armed = true;
    },
    disarm: () => {
      armed = false;
    },
    stop: () => {
      armed = false;
    },
    async resolveLeader(scope: SingletonLeaderScope): Promise<string | null> {
      const normalizedScope = normalizeSingletonScope(scope);
      if (!armed) return null;
      return resolveSingletonLeaderBootId(db, normalizedScope, { strategy });
    },
    evaluateLeadership,
    async isLeader(scope: SingletonLeaderScope): Promise<boolean> {
      const evaluation = await evaluateLeadership(scope);
      return evaluation.isLeader;
    },
    async withSingletonLeadership<T>(
      scope: SingletonLeaderScope,
      fn: (context: SingletonLeadershipContext) => Promise<T>,
      callOptions: WithSingletonLeadershipOptions = {},
    ): Promise<SingletonLeadershipResult<T>> {
      const normalizedScope = normalizeSingletonScope(scope);
      if (!armed) {
        return { acquired: false, reason: "disarmed", leaderBootId: null };
      }

      const requireElected = callOptions.requireElectedLeader ?? defaultRequireElectedLeader;
      const lockKey = singletonLeaderAdvisoryLockKey(normalizedScope);

      return db.transaction(async (tx): Promise<SingletonLeadershipResult<T>> => {
        if (requireElected) {
          const rows = await queryOwnAndLiveCandidates(tx, bootId);
          const evaluation = evaluateRows(
            rows,
            bootId,
            normalizedScope,
            strategy,
            allowStandaloneFallback,
          );
          if (!evaluation.isLeader) {
            const skipReason: SingletonLeadershipSkipReason =
              evaluation.reason === "boot_stopped"
                ? "boot_stopped"
                : evaluation.reason === "boot_fenced"
                  ? "boot_fenced"
                  : evaluation.reason === "no_live_candidates"
                    ? "no_live_candidates"
                    : "peer_is_leader";
            return {
              acquired: false,
              reason: skipReason,
              leaderBootId:
                skipReason === "boot_stopped" || skipReason === "boot_fenced"
                  ? null
                  : evaluation.leaderBootId,
            };
          }

          const lockRows = readExecutedRows<{ acquired: boolean }>(
            await tx.execute(
              sql`select pg_try_advisory_xact_lock(hashtextextended(${lockKey}, 0)) as "acquired"`,
            ),
          );
          if (!lockRows[0]?.acquired) {
            return {
              acquired: false,
              reason: "lock_contended",
              leaderBootId: evaluation.leaderBootId,
            };
          }
          const value = await fn({ scope: normalizedScope, bootId, tx });
          return {
            acquired: true,
            reason: "acquired",
            value,
            leaderBootId: bootId,
          };
        }

        // Fast single-round-trip path for short/periodic sweeps: verify this boot is
        // neither stopped nor fenced in `controller_instances` before attempting the
        // non-blocking transaction-scoped advisory lock.
        const gateRows = readExecutedRows<{
          bootStopped: boolean;
          bootFenced: boolean;
          acquired: boolean;
        }>(
          await tx.execute(sql`
            with own as (
              select stopped_at, fenced_at
              from controller_instances
              where boot_id = ${bootId}
            )
            select
              coalesce((select stopped_at is not null from own limit 1), false) as "bootStopped",
              coalesce((select fenced_at is not null from own limit 1), false) as "bootFenced",
              case
                when coalesce((select stopped_at is not null or fenced_at is not null from own limit 1), false)
                  then false
                else pg_try_advisory_xact_lock(hashtextextended(${lockKey}, 0))
              end as "acquired"
          `),
        );
        const gate = gateRows[0];
        if (gate?.bootStopped) {
          return { acquired: false, reason: "boot_stopped", leaderBootId: null };
        }
        if (gate?.bootFenced) {
          return { acquired: false, reason: "boot_fenced", leaderBootId: null };
        }
        if (!gate?.acquired) {
          return { acquired: false, reason: "lock_contended", leaderBootId: null };
        }

        const value = await fn({ scope: normalizedScope, bootId, tx });
        return {
          acquired: true,
          reason: "acquired",
          value,
          leaderBootId: bootId,
        };
      });
    },
  };
}
