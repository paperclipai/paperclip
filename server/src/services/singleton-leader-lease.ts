import { createHash } from "node:crypto";
import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import {
  controllerInstances,
  dedicatedDbConnectionStats,
  type Db,
} from "@paperclipai/db";
import { currentControllerBootId } from "./controller-process-identity.js";
import { withSingleAdvisoryLock } from "./session-advisory-lock.js";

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
 *   on a dedicated lock connection (preventing main-pool deadlocks even when
 *   `DATABASE_POOL_MAX=1`), combined with a `controller_instances` liveness
 *   check, releasing both lock and transaction immediately on commit/rollback.
 * - Stateful long-lived duties (such as inbound chat gateways) query
 *   deterministic live leadership (`resolveSingletonLeaderBootId`) over live,
 *   singleton-eligible `controller_instances` rows (`stopped_at is null and
 *   fenced_at is null and lease_expires_at > now()`, excluding `process_role = 'web'`)
 *   on demand, failing over automatically when the previous leader stops, is
 *   fenced, or expires.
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

export type SingletonLeaderProcessRole = "all" | "web" | "worker";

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
  | "role_ineligible"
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
    | "role_ineligible"
    | "disarmed";
  liveCandidateCount: number;
}

export interface ResolveSingletonLeaderOptions {
  strategy?: SingletonLeaderElectionStrategy;
  /**
   * Optional allowlist of boot IDs eligible to lead this scope. When provided,
   * live `controller_instances` rows outside this set are ignored.
   */
  eligibleBootIds?: readonly string[];
  /**
   * Optional denylist of boot IDs excluded from leading this scope (for example
   * known `web`-only boots in deployments without a `process_role` column).
   */
  excludeBootIds?: readonly string[];
  /**
   * When true, excludes untagged non-dispatching rows (`process_role is null`
   * and `dispatching_at is null`) unless explicitly listed in `eligibleBootIds`.
   * Defaults to `false` so valid non-dispatching workers on pre-migration
   * schemas still participate in deterministic election.
   */
  requireExplicitWorkerEligibility?: boolean;
}

export interface WithSingletonLeadershipOptions {
  /**
   * When true, also enforces deterministic live-leader election over active,
   * singleton-eligible `controller_instances` rows before acquiring the
   * transaction-scoped advisory lock (falling back to standalone execution when
   * no live eligible rows exist unless `allowStandaloneFallback` is false).
   */
  requireElectedLeader?: boolean;
}

export interface CreateSingletonLeaderElectorOptions {
  /** Override this process's boot id (defaults to `currentControllerBootId()`). */
  bootId?: string;
  /** Deterministic leader selection strategy over live `controller_instances`. */
  strategy?: SingletonLeaderElectionStrategy;
  /**
   * Process role for this instance (`"all" | "web" | "worker"`). When `"web"`,
   * this elector is never eligible to hold singleton leadership and short-circuits
   * with zero SQL statements. Defaults to `PAPERCLIP_PROCESS_ROLE` from `env`
   * (`"all"` when unset).
   */
  processRole?: SingletonLeaderProcessRole;
  /** Environment map used when `processRole` is omitted (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /**
   * When true, excludes untagged non-dispatching rows (`process_role is null`
   * and `dispatching_at is null`) unless listed in `eligibleBootIds`. Defaults
   * to `false` so valid non-dispatching workers on pre-migration schemas still
   * participate in deterministic election.
   */
  requireExplicitWorkerEligibility?: boolean;
  /** Start disarmed so calls short-circuit with zero SQL until `arm()` is called. */
  startDisarmed?: boolean;
  /**
   * Allow standalone `N=1` leadership when `controller_instances` has zero live
   * eligible rows (defaults to `true` so single-process setups work with zero env flags).
   */
  allowStandaloneFallback?: boolean;
  /** Default `requireElectedLeader` posture for `withSingletonLeadership`. */
  requireElectedLeader?: boolean;
  /** Optional dynamic or static allowlist of boot IDs eligible to hold leadership. */
  eligibleBootIds?: readonly string[] | (() => readonly string[] | undefined);
  /** Optional dynamic or static denylist of boot IDs excluded from leadership. */
  excludeBootIds?: readonly string[] | (() => readonly string[] | undefined);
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

/**
 * Excludes `web`-only rows from singleton leader elections whenever
 * `controller_instances.process_role` is present in the schema, while staying
 * schema-compatible when the column does not yet exist (`to_jsonb(...)->>'process_role'`
 * returns `null` and defaults to `'all'`).
 */
const SINGLETON_ELIGIBLE_ROLE_SQL = sql`coalesce(lower(to_jsonb(controller_instances)->>'process_role'), 'all') <> 'web'`;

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

function resolveBootIdFilter(
  value: readonly string[] | (() => readonly string[] | undefined) | undefined,
): readonly string[] | undefined {
  return typeof value === "function" ? value() : value;
}

function filterEligibleCandidates<T extends { bootId: string }>(
  candidates: readonly T[],
  eligibleBootIds?: readonly string[],
  excludeBootIds?: readonly string[],
): T[] {
  const allow = eligibleBootIds ? new Set(eligibleBootIds) : null;
  const deny = excludeBootIds && excludeBootIds.length > 0 ? new Set(excludeBootIds) : null;
  if (!allow && !deny) return [...candidates];
  return candidates.filter((candidate) => {
    if (allow && !allow.has(candidate.bootId)) return false;
    if (deny && deny.has(candidate.bootId)) return false;
    return true;
  });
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
  processRole: string | null;
  dispatching: boolean;
}

const PROCESS_ROLE_TEXT_SQL = sql<string | null>`lower(nullif(trim(to_jsonb(controller_instances)->>'process_role'), ''))`;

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
      processRole: PROCESS_ROLE_TEXT_SQL,
      dispatching: sql<boolean>`${controllerInstances.dispatchingAt} is not null`,
    })
    .from(controllerInstances)
    .where(
      or(
        eq(controllerInstances.bootId, bootId),
        and(
          isNull(controllerInstances.stoppedAt),
          isNull(controllerInstances.fencedAt),
          sql`${controllerInstances.leaseExpiresAt} > now()`,
          SINGLETON_ELIGIBLE_ROLE_SQL,
        ),
      ),
    )
    .orderBy(asc(controllerInstances.epoch), asc(controllerInstances.bootId));
}

function isRowRoleEligible(row: Pick<ControllerCandidateRow, "processRole">): boolean {
  return row.processRole !== "web";
}

function resolveElectorProcessRole(
  explicitRole?: SingletonLeaderProcessRole,
  env: NodeJS.ProcessEnv = process.env,
): SingletonLeaderProcessRole {
  if (explicitRole) return explicitRole;
  const raw = env.PAPERCLIP_PROCESS_ROLE?.trim().toLowerCase();
  if (raw === "web" || raw === "worker" || raw === "all") return raw;
  return "all";
}

/**
 * Selects singleton-eligible live candidates symmetrically across both election
 * queries (`resolveSingletonLeaderBootId` and `evaluateLeadership`).
 *
 * 1. Any row explicitly tagged `process_role = 'web'` is excluded.
 * 2. Caller-supplied `eligibleBootIds` / `excludeBootIds` filters apply BEFORE
 *    any `dispatching_at` narrowing so an excluded controller cannot remove
 *    valid non-dispatching workers from the candidate set.
 * 3. When `requireExplicitWorkerEligibility` is true (default for split
 *    `role = "worker"` deployments), untagged non-dispatching rows
 *    (`process_role is null` and `dispatching_at is null`) are excluded unless
 *    explicitly allowed via `eligibleBootIds`, ensuring live `web` rows cannot
 *    win leadership even on pre-migration schemas.
 * 4. Otherwise, when `process_role` is absent on all remaining candidates and
 *    at least one remaining candidate is dispatching (`dispatching_at is not null`),
 *    narrow to dispatching candidates.
 */
function selectEligibleLiveCandidates(
  rows: readonly Pick<ControllerCandidateRow, "bootId" | "epoch" | "processRole" | "dispatching">[],
  options: {
    eligibleBootIds?: readonly string[];
    excludeBootIds?: readonly string[];
    requireExplicitWorkerEligibility?: boolean;
  } = {},
): SingletonLeaderCandidate[] {
  const nonWeb = rows.filter((row) => isRowRoleEligible(row));
  const explicitlyAllowed = filterEligibleCandidates(
    nonWeb,
    options.eligibleBootIds,
    options.excludeBootIds,
  );
  if (explicitlyAllowed.length === 0) return [];

  if (options.requireExplicitWorkerEligibility) {
    const explicitAllowSet = options.eligibleBootIds ? new Set(options.eligibleBootIds) : null;
    const provenEligible = explicitlyAllowed.filter(
      (row) =>
        row.processRole !== null
        || row.dispatching
        || (explicitAllowSet !== null && explicitAllowSet.has(row.bootId)),
    );
    return provenEligible.map((row) => ({ bootId: row.bootId, epoch: Number(row.epoch) }));
  }

  const hasExplicitRoles = explicitlyAllowed.some((row) => row.processRole !== null);
  const narrowed =
    !hasExplicitRoles && explicitlyAllowed.some((row) => row.dispatching)
      ? explicitlyAllowed.filter((row) => row.dispatching)
      : explicitlyAllowed;
  return narrowed.map((row) => ({ bootId: row.bootId, epoch: Number(row.epoch) }));
}

function evaluateRows(
  rows: readonly ControllerCandidateRow[],
  bootId: string,
  normalizedScope: string,
  strategy: SingletonLeaderElectionStrategy,
  allowStandaloneFallback: boolean,
  eligibleBootIds?: readonly string[],
  excludeBootIds?: readonly string[],
  requireExplicitWorkerEligibility = false,
): SingletonLeadershipEvaluation {
  const ownRow = rows.find((row) => row.bootId === bootId);
  const liveRows = rows.filter((row) => !row.stopped && !row.fenced && row.live);
  const liveCandidates = selectEligibleLiveCandidates(liveRows, {
    eligibleBootIds,
    excludeBootIds,
    requireExplicitWorkerEligibility,
  });
  const elected = selectSingletonLeaderBootId(liveCandidates, normalizedScope, strategy);

  const ownFilteredOut =
    (ownRow !== undefined && !isRowRoleEligible(ownRow))
    || (eligibleBootIds !== undefined && !eligibleBootIds.includes(bootId))
    || (excludeBootIds !== undefined && excludeBootIds.includes(bootId));

  if (ownFilteredOut) {
    return {
      scope: normalizedScope,
      bootId,
      leaderBootId: elected,
      isLeader: false,
      reason: "role_ineligible",
      liveCandidateCount: liveCandidates.length,
    };
  }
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
    // Distinguish a genuinely empty standalone deployment (or one where the
    // only other live rows are explicitly `process_role = 'web'`) from live
    // non-web peers removed by eligibility filters: never grant standalone
    // leadership when other live non-web peers exist, preventing split-brain.
    const hasFilteredNonWebPeers = liveRows.some(
      (row) => isRowRoleEligible(row) && row.bootId !== bootId,
    );
    if (allowStandaloneFallback && !hasFilteredNonWebPeers) {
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
 * Deterministic live-leader query over live, singleton-eligible
 * `controller_instances` rows (`stopped_at is null and fenced_at is null and
 * lease_expires_at > now()`, excluding `process_role = 'web'` and, when
 * `process_role` is absent and dispatching workers exist, excluding
 * non-dispatching rows).
 *
 * Returns the elected `bootId` or `null` when no live eligible controller
 * instances exist. Issues a single read query on demand with zero background
 * timers or open sockets.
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
      processRole: PROCESS_ROLE_TEXT_SQL,
      dispatching: sql<boolean>`${controllerInstances.dispatchingAt} is not null`,
    })
    .from(controllerInstances)
    .where(
      and(
        isNull(controllerInstances.stoppedAt),
        isNull(controllerInstances.fencedAt),
        sql`${controllerInstances.leaseExpiresAt} > now()`,
        SINGLETON_ELIGIBLE_ROLE_SQL,
      ),
    )
    .orderBy(asc(controllerInstances.epoch), asc(controllerInstances.bootId));

  const requireExplicitWorkerEligibility =
    options.requireExplicitWorkerEligibility ?? false;
  const eligible = selectEligibleLiveCandidates(rows, {
    eligibleBootIds: options.eligibleBootIds,
    excludeBootIds: options.excludeBootIds,
    requireExplicitWorkerEligibility,
  });
  return selectSingletonLeaderBootId(
    eligible,
    normalizedScope,
    options.strategy ?? "rendezvous",
  );
}

/**
 * Creates a sleep-aware singleton leader elector bound to a database client.
 *
 * Never registers timers or persistent Postgres connections. When idle,
 * disarmed, or configured with `processRole: "web"`, it performs zero SQL
 * statements.
 */
export function createSingletonLeaderElector(
  db: SingletonLeaderDb,
  options: CreateSingletonLeaderElectorOptions = {},
): SingletonLeaderElector {
  const bootId = options.bootId?.trim() || currentControllerBootId();
  const strategy: SingletonLeaderElectionStrategy = options.strategy ?? "rendezvous";
  const processRole: SingletonLeaderProcessRole = resolveElectorProcessRole(
    options.processRole,
    options.env,
  );
  const requireExplicitWorkerEligibility =
    options.requireExplicitWorkerEligibility ?? false;
  const allowStandaloneFallback = options.allowStandaloneFallback ?? true;
  const defaultRequireElectedLeader = options.requireElectedLeader ?? false;
  let armed = !(options.startDisarmed ?? false);

  function runLockTransaction<T>(
    action: (tx: SingletonLeaderTransaction) => Promise<T>,
  ): Promise<T> {
    return db.transaction(action);
  }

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
    if (processRole === "web") {
      return {
        scope: normalizedScope,
        bootId,
        leaderBootId: null,
        isLeader: false,
        reason: "role_ineligible",
        liveCandidateCount: 0,
      };
    }
    const rows = await queryOwnAndLiveCandidates(db, bootId);
    return evaluateRows(
      rows,
      bootId,
      normalizedScope,
      strategy,
      allowStandaloneFallback,
      resolveBootIdFilter(options.eligibleBootIds),
      resolveBootIdFilter(options.excludeBootIds),
      requireExplicitWorkerEligibility,
    );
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
      return resolveSingletonLeaderBootId(db, normalizedScope, {
        strategy,
        eligibleBootIds: resolveBootIdFilter(options.eligibleBootIds),
        excludeBootIds: resolveBootIdFilter(options.excludeBootIds),
        requireExplicitWorkerEligibility,
      });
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
      if (processRole === "web") {
        return { acquired: false, reason: "role_ineligible", leaderBootId: null };
      }

      const requireElected = callOptions.requireElectedLeader ?? defaultRequireElectedLeader;
      const lockKey = singletonLeaderAdvisoryLockKey(normalizedScope);
      const eligibleBootIds = resolveBootIdFilter(options.eligibleBootIds);
      const excludeBootIds = resolveBootIdFilter(options.excludeBootIds);

      if (dedicatedDbConnectionStats(db as Db) !== null) {
        const fullDb = db as Db;
        if (requireElected) {
          const checkElected = async (queryDb: SingletonLeaderDb): Promise<
            | { ok: true; leaderBootId: string | null }
            | { ok: false; result: SingletonLeadershipResult<T> }
          > => {
            const rows = await queryOwnAndLiveCandidates(queryDb, bootId);
            const evaluation = evaluateRows(
              rows,
              bootId,
              normalizedScope,
              strategy,
              allowStandaloneFallback,
              eligibleBootIds,
              excludeBootIds,
              requireExplicitWorkerEligibility,
            );
            if (!evaluation.isLeader) {
              const skipReason: SingletonLeadershipSkipReason =
                evaluation.reason === "role_ineligible"
                  ? "role_ineligible"
                  : evaluation.reason === "boot_stopped"
                    ? "boot_stopped"
                    : evaluation.reason === "boot_fenced"
                      ? "boot_fenced"
                      : evaluation.reason === "no_live_candidates"
                        ? "no_live_candidates"
                        : "peer_is_leader";
              return {
                ok: false,
                result: {
                  acquired: false,
                  reason: skipReason,
                  leaderBootId:
                    skipReason === "boot_stopped"
                    || skipReason === "boot_fenced"
                    || skipReason === "role_ineligible"
                      ? null
                      : evaluation.leaderBootId,
                },
              };
            }
            return { ok: true, leaderBootId: evaluation.leaderBootId };
          };

          return withSingleAdvisoryLock<SingletonLeadershipResult<T>>(
            fullDb,
            lockKey,
            {
              tryOnly: true,
              onBusy: async (lock) => {
                const check = await checkElected(lock);
                if (!check.ok) return check.result;
                return {
                  acquired: false,
                  reason: "lock_contended",
                  leaderBootId: check.leaderBootId,
                };
              },
            },
            async ({ lock }) => {
              const check = await checkElected(lock);
              if (!check.ok) return check.result;
              const value = await fn({
                scope: normalizedScope,
                bootId,
                tx: lock as unknown as SingletonLeaderTransaction,
              });
              return {
                acquired: true,
                reason: "acquired",
                value,
                leaderBootId: bootId,
              };
            },
          );
        }

        if (
          (eligibleBootIds !== undefined && !eligibleBootIds.includes(bootId))
          || (excludeBootIds !== undefined && excludeBootIds.includes(bootId))
        ) {
          return { acquired: false, reason: "role_ineligible", leaderBootId: null };
        }

        const checkOwnGate = async (queryDb: Db): Promise<SingletonLeadershipResult<T> | null> => {
          const gateRows = readExecutedRows<{
            bootStopped: boolean;
            bootFenced: boolean;
            roleIneligible: boolean;
          }>(
            await queryDb.execute(sql`
              with own as (
                select
                  stopped_at,
                  fenced_at,
                  not (${SINGLETON_ELIGIBLE_ROLE_SQL}) as role_ineligible
                from controller_instances
                where boot_id = ${bootId}
              )
              select
                coalesce((select stopped_at is not null from own limit 1), false) as "bootStopped",
                coalesce((select fenced_at is not null from own limit 1), false) as "bootFenced",
                coalesce((select role_ineligible from own limit 1), false) as "roleIneligible"
            `),
          );
          const gate = gateRows[0];
          if (gate?.roleIneligible) {
            return { acquired: false, reason: "role_ineligible", leaderBootId: null };
          }
          if (gate?.bootStopped) {
            return { acquired: false, reason: "boot_stopped", leaderBootId: null };
          }
          if (gate?.bootFenced) {
            return { acquired: false, reason: "boot_fenced", leaderBootId: null };
          }
          return null;
        };

        return withSingleAdvisoryLock<SingletonLeadershipResult<T>>(
          fullDb,
          lockKey,
          {
            tryOnly: true,
            onBusy: async (lock) => {
              const blocked = await checkOwnGate(lock);
              if (blocked) return blocked;
              return {
                acquired: false,
                reason: "lock_contended",
                leaderBootId: null,
              };
            },
          },
          async ({ lock }) => {
            const blocked = await checkOwnGate(lock);
            if (blocked) return blocked;
            const value = await fn({
              scope: normalizedScope,
              bootId,
              tx: lock as unknown as SingletonLeaderTransaction,
            });
            return {
              acquired: true,
              reason: "acquired",
              value,
              leaderBootId: bootId,
            };
          },
        );
      }

      return runLockTransaction(async (tx): Promise<SingletonLeadershipResult<T>> => {
        if (requireElected) {
          const rows = await queryOwnAndLiveCandidates(tx, bootId);
          const evaluation = evaluateRows(
            rows,
            bootId,
            normalizedScope,
            strategy,
            allowStandaloneFallback,
            eligibleBootIds,
            excludeBootIds,
            requireExplicitWorkerEligibility,
          );
          if (!evaluation.isLeader) {
            const skipReason: SingletonLeadershipSkipReason =
              evaluation.reason === "role_ineligible"
                ? "role_ineligible"
                : evaluation.reason === "boot_stopped"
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
                skipReason === "boot_stopped"
                || skipReason === "boot_fenced"
                || skipReason === "role_ineligible"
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

        if (
          (eligibleBootIds !== undefined && !eligibleBootIds.includes(bootId))
          || (excludeBootIds !== undefined && excludeBootIds.includes(bootId))
        ) {
          return { acquired: false, reason: "role_ineligible", leaderBootId: null };
        }

        // Fast single-round-trip path for short/periodic sweeps: verify this boot is
        // singleton-eligible and neither stopped nor fenced in `controller_instances`
        // before attempting the non-blocking transaction-scoped advisory lock.
        const gateRows = readExecutedRows<{
          bootStopped: boolean;
          bootFenced: boolean;
          roleIneligible: boolean;
          acquired: boolean;
        }>(
          await tx.execute(sql`
            with own as (
              select
                stopped_at,
                fenced_at,
                not (${SINGLETON_ELIGIBLE_ROLE_SQL}) as role_ineligible
              from controller_instances
              where boot_id = ${bootId}
            )
            select
              coalesce((select stopped_at is not null from own limit 1), false) as "bootStopped",
              coalesce((select fenced_at is not null from own limit 1), false) as "bootFenced",
              coalesce((select role_ineligible from own limit 1), false) as "roleIneligible",
              case
                when coalesce(
                  (select stopped_at is not null or fenced_at is not null or role_ineligible from own limit 1),
                  false
                )
                  then false
                else pg_try_advisory_xact_lock(hashtextextended(${lockKey}, 0))
              end as "acquired"
          `),
        );
        const gate = gateRows[0];
        if (gate?.roleIneligible) {
          return { acquired: false, reason: "role_ineligible", leaderBootId: null };
        }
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
