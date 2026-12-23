import { sql, type SQL } from "drizzle-orm";
import { controllerLeaseDb, type Db } from "@paperclipai/db";
import { notifyDatabaseWorkOnCommit } from "@paperclipai/db/work-signals";
import { logger } from "../middleware/logger.js";
import { createAgentDispatchAffinity } from "./agent-dispatch-affinity.js";
import {
  getRegisteredAgentDispatchAffinity,
  getRegisteredAgentDispatchDb,
  registerAgentDispatchAffinity,
  registerAgentDispatchDb,
  type AgentDispatchAffinityResolver,
} from "./agent-start-lock.js";
import {
  currentControllerBootId,
  currentProcessSpaceHash,
  UNKNOWN_PROCESS_SPACE,
} from "./controller-process-identity.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { subscribeTaskDrainChanges, subscribeTaskDrainExpiry } from "./task-admission.js";

/**
 * Hand-over of new run starts during a deploy overlap.
 *
 * A replacement server reports that it starts runs by setting `dispatching_at`
 * and a short `dispatch_lease_expires_at` on its own `controller_instances` row,
 * once its queued-run dispatch is running. An older server that is still
 * serving then leaves NEW run starts (queued-run claims) to it; runs it already
 * started carry on. The lease is renewed only while an older server may still
 * be serving, so a lone server writes once and the database can still sleep.
 * If the replacement stops, drains or dies, its lease is cleared or lapses and
 * the older server starts runs again within seconds: the hand-over never leaves
 * the company without a server that starts runs.
 *
 * Readers outside this module (for example a deployer) can read "a replacement
 * is starting runs" as a row with a higher epoch than the old boot where
 * `dispatching_at is not null and dispatch_lease_expires_at > now()
 *  and stopped_at is null and fenced_at is null`.
 *
 * Database use: every statement of this module (marker writes, reads, and the
 * commit-bound notifications) runs in a small transaction on the dedicated
 * one-connection controller-lease pool with a 1 s statement timeout. It never
 * touches the shared pool and never registers tracked database work, so the
 * worker coordinator has nothing of it to reconcile there. That pool is shared
 * only with legacy controller-lease renewals: a statement here waits at most one
 * legacy batch (10 s statement timeout), inside the 15 s between a renewal and
 * the lease's expiry, and delays a legacy renewal (60 s lease, renewed every
 * 10 s) by at most 1 s. At most one read, one write and one hint are in flight.
 * An unanswered read never keeps this server yielding: a dispatch that cannot
 * get an answer within a second admits, and a yield always ends when the
 * replacement's last seen lease runs out on this server's clock.
 */
export const RUN_START_HANDOVER_RENEW_MS = 5_000;
export const RUN_START_HANDOVER_TTL_MS = 20_000;
/** A replacement renews the hand-over for at most this long after it began starting runs. */
export const RUN_START_HANDOVER_MAX_MS = 30 * 60_000;
/** A yielding server checks this often whether the replacement still starts runs. */
export const RUN_START_YIELD_RECHECK_MS = 3_000;

const DEFAULT_TIMING = {
  renewMs: RUN_START_HANDOVER_RENEW_MS,
  ttlMs: RUN_START_HANDOVER_TTL_MS,
  maxMs: RUN_START_HANDOVER_MAX_MS,
  /** An older boot counts as possibly serving while its lease was live this recently. */
  olderBootWindowMs: RUN_START_HANDOVER_MAX_MS,
  recheckMs: RUN_START_YIELD_RECHECK_MS,
  /** A dispatch pass first waits for a read when the last one is older than this: the bound on a stale answer. */
  staleAwaitMs: 2_000,
  /** A dispatch waits at most this long for that read; the read itself is cancelled by the database. */
  readWaitMs: 1_000,
  readStatementTimeoutMs: 1_000,
  /** Short, so a marker write can delay a legacy lease renewal on the shared lease connection by at most this. */
  writeStatementTimeoutMs: 1_000,
  /** Skipped starts are announced to the replacement at most this often. */
  skipHintMinMs: 1_000,
  /** A clear that failed while this server cannot start runs is retried this often until the lease would lapse. */
  clearRetryMs: 1_000,
};

const interval = (ms: number) => sql`${`${ms} milliseconds`}::interval`;
const COHORT_PROCESS_SPACE_DELIMITER = "|cohort:";

export type RunStartHandoverCohort = {
  /** Explicit generic deployment/cluster cohort id (`PAPERCLIP_CONTROLLER_COHORT_ID`), or null. */
  cohortId: string | null;
  /** When true (and no explicit cohort id is set), boots sharing a readable `process_space` are siblings. */
  sameHostMultiWorker: boolean;
};

/**
 * Resolves sibling cohort settings for run-start hand-over from generic Core configuration.
 *
 * - Default single-worker mode returns `{ cohortId: null, sameHostMultiWorker: false }`,
 *   matching legacy behavior where any higher-epoch boot triggers hand-over.
 * - Explicit `cohortId` (`PAPERCLIP_CONTROLLER_COHORT_ID` or `input.cohortId`) treats boots
 *   sharing that cohort ID as siblings that never yield to each other, while any different
 *   cohort ID (or pre-cohort row) still triggers rolling-deploy hand-over. Deployment layers
 *   may map platform deployment IDs into `PAPERCLIP_CONTROLLER_COHORT_ID`.
 * - `sameHostMultiWorker` (`PAPERCLIP_MULTI_WORKER_SAME_HOST=1|true`) treats boots sharing the
 *   same readable `process_space` (and no explicit cohort ID) as siblings.
 */
export function resolveRunStartHandoverCohort(options: {
  cohortId?: string | null;
  sameHostMultiWorker?: boolean;
  env?: NodeJS.ProcessEnv;
} = {}): RunStartHandoverCohort {
  const env = options.env ?? process.env;
  const rawCohortId = options.cohortId !== undefined
    ? options.cohortId
    : (env.PAPERCLIP_CONTROLLER_COHORT_ID ?? null);
  const cohortId = typeof rawCohortId === "string" && rawCohortId.trim().length > 0
    ? rawCohortId.trim()
    : null;
  const envSameHost = env.PAPERCLIP_MULTI_WORKER_SAME_HOST?.trim().toLowerCase();
  const sameHostMultiWorker = options.sameHostMultiWorker !== undefined
    ? options.sameHostMultiWorker
    : (envSameHost === "1" || envSameHost === "true");
  return { cohortId, sameHostMultiWorker };
}

function stripCohortSuffix(processSpace: string): string {
  const index = processSpace.indexOf(COHORT_PROCESS_SPACE_DELIMITER);
  return index >= 0 ? processSpace.slice(0, index) : processSpace;
}

export type RunStartHandover = ReturnType<typeof createRunStartHandover>;

export function createRunStartHandover(input: {
  db: Db;
  /** The server's shared worker coordinator: renewals and rechecks are its deadlines. */
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>;
  /** This server may start runs now (not stopping, draining, or in standby). */
  canDispatch: () => boolean;
  /** Called when a yielding server starts runs again. */
  onResume?: () => void;
  bootId?: string;
  processSpace?: string;
  pid?: number;
  /** Explicit cohort id override; defaults to PAPERCLIP_CONTROLLER_COHORT_ID. */
  cohortId?: string | null;
  /** Treat boots sharing a readable `process_space` as siblings when no explicit cohort id is set. */
  sameHostMultiWorker?: boolean;
  timing?: Partial<typeof DEFAULT_TIMING>;
}) {
  const { db } = input;
  const t = { ...DEFAULT_TIMING, ...input.timing };
  const bootId = input.bootId ?? currentControllerBootId();
  const rawProcessSpace = stripCohortSuffix(input.processSpace ?? currentProcessSpaceHash());
  const cohort = resolveRunStartHandoverCohort({
    cohortId: input.cohortId,
    sameHostMultiWorker: input.sameHostMultiWorker,
  });
  const cohortActive = cohort.cohortId !== null || cohort.sameHostMultiWorker;
  const encodedCohort = cohort.cohortId !== null ? encodeURIComponent(cohort.cohortId) : null;
  const dispatchAffinity = cohortActive
    ? createAgentDispatchAffinity({
      db,
      bootId,
      cohortId: cohort.cohortId,
      processSpace: cohort.sameHostMultiWorker && !cohort.cohortId ? rawProcessSpace : null,
      localProcessSpace: rawProcessSpace,
    })
    : null;
  let cohortColumnSupported: boolean | null = null;
  let cohortColumnCheck: Promise<boolean> | null = null;
  let stopped = false;
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of listeners) { try { listener(); } catch { /* never blocks */ } } };

  // Replacement side. Every marker write runs in this one chain, so a release
  // always lands after a renewal that was already in flight.
  let intendedAt: number | null = null;
  let released = false;
  let olderMayServe = true;
  let leaseHeld = false;
  /** A marker was written and no clear has succeeded since: a release must (re)try the clear. */
  let markerMayBeLive = false;
  let lastWriteAt = Number.NEGATIVE_INFINITY;
  let lastClearAttemptAt = Number.NEGATIVE_INFINITY;
  let writes: Promise<void> = Promise.resolve();
  const handingOver = () => intendedAt !== null && !released && olderMayServe && Date.now() - intendedAt < t.maxMs;
  let reportedHandingOver = false;
  const reportHandingOver = () => {
    const now = handingOver();
    if (now !== reportedHandingOver) { reportedHandingOver = now; changed(); }
  };

  // Older-server side: the in-memory flag every run start reads.
  let yieldingTo: string | null = null;
  /** Local-clock end of the replacement's last seen lease: a yield is never kept past it, read or no read. */
  let yieldUntil = Number.NEGATIVE_INFINITY;
  let lastReadAt = Number.NEGATIVE_INFINITY;
  let reading: Promise<void> | null = null;
  let readRequested = false;
  let lastSkipHintAt = Number.NEGATIVE_INFINITY;
  let hinting: Promise<void> | null = null;

  /**
   * One statement under a statement timeout, so a slow database cancels it instead of holding a pool connection.
   * With `announce`, the marker-change notification is part of the same transaction on the same connection: it is
   * delivered on commit, and nothing in the write path waits on another pool.
   */
  function bounded<T>(statement: SQL, timeoutMs: number, announce = false): Promise<T[]> {
    // Every statement of this module runs here: never on the shared pool, whose stalls must not move run starts.
    return controllerLeaseDb(db).transaction(async tx => {
      await tx.execute(sql`select set_config('statement_timeout', ${String(timeoutMs)}, true)`);
      // Commit-bound and untracked: a failed write leaves no uncertain transaction for the coordinator to
      // reconcile on the shared pool before the next renewal.
      if (announce) await notifyDatabaseWorkOnCommit(tx, DELIVERY_QUEUES.runStartHandover);
      return await tx.execute(statement) as unknown as T[];
    });
  }

  const serialize = (work: () => Promise<void>) => {
    const next = writes.then(work);
    writes = next.catch(error => { logger.warn({ err: error }, "run start hand-over write failed; its lease lapses unless a later write succeeds"); });
    return writes;
  };

  /**
   * Detects once per handover instance whether `controller_instances.cohort_id`
   * exists in the database schema. Never runs in default single-worker mode and
   * issues zero recurring queries once resolved.
   */
  async function supportsCohortIdColumn(): Promise<boolean> {
    if (!cohortActive) return false;
    if (cohortColumnSupported !== null) return cohortColumnSupported;
    cohortColumnCheck ??= bounded<{ hasCohortId: boolean }>(sql`
      select exists (
        select 1 from information_schema.columns
        where table_schema = current_schema()
          and table_name = 'controller_instances'
          and column_name = 'cohort_id'
      ) as "hasCohortId"`, t.readStatementTimeoutMs).then(
      ([row]) => {
        cohortColumnSupported = Boolean(row?.hasCohortId);
        return cohortColumnSupported;
      },
    ).finally(() => {
      cohortColumnCheck = null;
    });
    return cohortColumnCheck;
  }

  /**
   * SQL predicate returning TRUE when `otherAlias` belongs to a DIFFERENT cohort
   * than this boot (i.e. is eligible for rolling-deploy hand-over). Uses
   * `not coalesce(..., false)` so NULL cohort values from legacy rows are never
   * misclassified as same-cohort siblings under SQL three-valued logic.
   */
  function notSameCohortSql(otherAlias: "older" | "newer", selfAlias: "controller_instances" | "me", hasCohortCol: boolean): SQL {
    const other = sql.raw(otherAlias);
    const self = sql.raw(selfAlias);
    if (cohort.cohortId !== null && encodedCohort !== null) {
      if (hasCohortCol) {
        return sql`not coalesce(
          ${other}.cohort_id = ${cohort.cohortId}
          or (${other}.cohort_id is null and split_part(${other}.process_space, ${COHORT_PROCESS_SPACE_DELIMITER}, 2) = ${encodedCohort}),
          false
        )`;
      }
      return sql`split_part(${other}.process_space, ${COHORT_PROCESS_SPACE_DELIMITER}, 2) <> ${encodedCohort}`;
    }
    if (cohort.sameHostMultiWorker) {
      if (hasCohortCol) {
        return sql`not coalesce(
          ${other}.cohort_id is null
          and split_part(${other}.process_space, ${COHORT_PROCESS_SPACE_DELIMITER}, 2) = ''
          and split_part(${self}.process_space, ${COHORT_PROCESS_SPACE_DELIMITER}, 1) <> ${UNKNOWN_PROCESS_SPACE}
          and split_part(${other}.process_space, ${COHORT_PROCESS_SPACE_DELIMITER}, 1)
            = split_part(${self}.process_space, ${COHORT_PROCESS_SPACE_DELIMITER}, 1),
          false
        )`;
      }
      return sql`not coalesce(
        split_part(${other}.process_space, ${COHORT_PROCESS_SPACE_DELIMITER}, 2) = ''
        and split_part(${self}.process_space, ${COHORT_PROCESS_SPACE_DELIMITER}, 1) <> ${UNKNOWN_PROCESS_SPACE}
        and split_part(${other}.process_space, ${COHORT_PROCESS_SPACE_DELIMITER}, 1)
          = split_part(${self}.process_space, ${COHORT_PROCESS_SPACE_DELIMITER}, 1),
        false
      )`;
    }
    return sql`true`;
  }

  async function writeLease(announce: boolean) {
    if (!cohortActive) {
      const [row] = await bounded<{ olderMayServe: boolean }>(sql`
        insert into controller_instances (boot_id, process_space, pid, lease_expires_at, dispatching_at, dispatch_lease_expires_at)
        values (${bootId}, ${rawProcessSpace}, ${input.pid ?? process.pid}, now(), now(),
          now() + ${interval(t.ttlMs)})
        on conflict (boot_id) do update set
          dispatching_at = coalesce(controller_instances.dispatching_at, now()),
          dispatch_lease_expires_at = now() + ${interval(t.ttlMs)}
        where controller_instances.fenced_at is null and controller_instances.stopped_at is null
        returning exists (select 1 from controller_instances older
          where older.epoch < controller_instances.epoch and older.boot_id <> ${bootId}
            and older.stopped_at is null and older.fenced_at is null
            and older.lease_expires_at > now() - ${interval(t.olderBootWindowMs)}) as "olderMayServe"`, t.writeStatementTimeoutMs,
        announce);
      return row ?? null;
    }

    const hasCohortCol = await supportsCohortIdColumn();
    const olderFilter = notSameCohortSql("older", "controller_instances", hasCohortCol);

    if (hasCohortCol) {
      const [row] = await bounded<{ olderMayServe: boolean }>(sql`
        insert into controller_instances (boot_id, process_space, pid, lease_expires_at, dispatching_at, dispatch_lease_expires_at, cohort_id)
        values (${bootId}, ${rawProcessSpace}, ${input.pid ?? process.pid}, now(), now(),
          now() + ${interval(t.ttlMs)}, ${cohort.cohortId})
        on conflict (boot_id) do update set
          dispatching_at = coalesce(controller_instances.dispatching_at, now()),
          dispatch_lease_expires_at = now() + ${interval(t.ttlMs)},
          cohort_id = coalesce(${cohort.cohortId}, controller_instances.cohort_id)
        where controller_instances.fenced_at is null and controller_instances.stopped_at is null
        returning exists (select 1 from controller_instances older
          where older.epoch < controller_instances.epoch and older.boot_id <> ${bootId}
            and older.stopped_at is null and older.fenced_at is null
            and older.lease_expires_at > now() - ${interval(t.olderBootWindowMs)}
            and ${olderFilter}) as "olderMayServe"`, t.writeStatementTimeoutMs,
        announce);
      return row ?? null;
    }

    const storedProcessSpace = encodedCohort !== null
      ? `${rawProcessSpace}${COHORT_PROCESS_SPACE_DELIMITER}${encodedCohort}`
      : rawProcessSpace;
    const processSpaceUpdate = encodedCohort !== null
      ? sql`, process_space = split_part(controller_instances.process_space, ${COHORT_PROCESS_SPACE_DELIMITER}, 1) || ${COHORT_PROCESS_SPACE_DELIMITER} || ${encodedCohort}`
      : sql``;
    const [row] = await bounded<{ olderMayServe: boolean }>(sql`
      insert into controller_instances (boot_id, process_space, pid, lease_expires_at, dispatching_at, dispatch_lease_expires_at)
      values (${bootId}, ${storedProcessSpace}, ${input.pid ?? process.pid}, now(), now(),
        now() + ${interval(t.ttlMs)})
      on conflict (boot_id) do update set
        dispatching_at = coalesce(controller_instances.dispatching_at, now()),
        dispatch_lease_expires_at = now() + ${interval(t.ttlMs)}${processSpaceUpdate}
      where controller_instances.fenced_at is null and controller_instances.stopped_at is null
      returning exists (select 1 from controller_instances older
        where older.epoch < controller_instances.epoch and older.boot_id <> ${bootId}
          and older.stopped_at is null and older.fenced_at is null
          and older.lease_expires_at > now() - ${interval(t.olderBootWindowMs)}
          and ${olderFilter}) as "olderMayServe"`, t.writeStatementTimeoutMs,
      announce);
    return row ?? null;
  }

  async function clearLease() {
    await bounded(sql`update controller_instances set dispatch_lease_expires_at = null
      where boot_id = ${bootId} and dispatch_lease_expires_at is not null`, t.writeStatementTimeoutMs, true);
    // Only a clear that succeeded ends the marker; a failed one is retried by the next release or renewal.
    leaseHeld = false;
    markerMayBeLive = false;
  }

  /** Set, renew, or clear the marker to match whether this server can start runs now. */
  function maintainLease(): Promise<void> {
    return serialize(async () => {
      if (intendedAt === null || released || !handingOver() && leaseHeld) return;
      if (!input.canDispatch()) {
        // Draining, standby or admission closed: the older server takes run starts back now.
        if (markerMayBeLive) {
          lastClearAttemptAt = Date.now();
          await clearLease();
        }
        return;
      }
      if (Date.now() - lastWriteAt < t.renewMs / 2) return;
      // Counted from the attempt, so a failing database is retried on the renewal cadence, not in a loop.
      lastWriteAt = Date.now();
      markerMayBeLive = true;
      let row: Awaited<ReturnType<typeof writeLease>>;
      // A first or regained marker tells the older server in the same transaction.
      try { row = await writeLease(!leaseHeld); }
      catch (error) {
        // Unconfirmed: the next successful write counts as regained and tells the older server again.
        leaseHeld = false;
        throw error;
      }
      const regained = row !== null && !leaseHeld;
      leaseHeld = row !== null;
      // No older server left to hand over from: the lease lapses without further writes.
      olderMayServe = row?.olderMayServe ?? false;
      if (regained) {
        if (olderMayServe) logger.info("this server now starts runs; an older server still serving leaves new run starts to it");
      }
    }).finally(reportHandingOver);
  }

  /** Read whether a newer boot starts runs now. A failed or cancelled read resumes run starts here. */
  async function read(): Promise<void> {
    let next: string | null = null;
    let until = Number.NEGATIVE_INFINITY;
    const askedAt = Date.now();
    try {
      const hasCohortCol = cohortActive ? await supportsCohortIdColumn() : false;
      const newerFilter = cohortActive ? sql` and ${notSameCohortSql("newer", "me", hasCohortCol)}` : sql``;
      const [row] = await bounded<{ bootId: string; remainingMs: number }>(sql`
        select newer.boot_id as "bootId",
          extract(epoch from newer.dispatch_lease_expires_at - now()) * 1000 as "remainingMs"
        from controller_instances me
        join controller_instances newer on newer.epoch > me.epoch and newer.boot_id <> me.boot_id${newerFilter}
        where me.boot_id = ${bootId} and newer.dispatching_at is not null
          and newer.dispatch_lease_expires_at > now()
          and newer.stopped_at is null and newer.fenced_at is null
        order by newer.epoch desc limit 1`, t.readStatementTimeoutMs);
      next = row?.bootId ?? null;
      // Counted from when the read was asked, so time spent waiting for the answer only shortens the yield.
      if (row) until = askedAt + Number(row.remainingMs);
    } catch (error) {
      logger.warn({ err: error }, "run start hand-over read failed; this server keeps starting runs");
    }
    lastReadAt = Date.now();
    if (stopped) return;
    const previous = yieldingTo;
    yieldingTo = next && until > Date.now() ? next : null;
    yieldUntil = until;
    next = yieldingTo;
    if (next && !previous) {
      logger.info({ replacementBootId: next }, "a newer server is starting runs; this server leaves new run starts to it");
      skipHint(true);
      changed();
      worker.wake();
    } else if (!next && previous) {
      logger.info({ replacementBootId: previous }, "the newer server stopped starting runs; this server starts runs again");
      changed();
      input.onResume?.();
    }
    // Schedule the next recheck from this answer.
    if (yieldingTo) worker.wake();
  }

  /** The replacement's lease ran out on this server's clock: start runs again even if no read has answered. */
  function expireYield() {
    if (!yieldingTo || Date.now() < yieldUntil) return;
    logger.warn({ replacementBootId: yieldingTo }, "the newer server's run start lease ran out; this server starts runs again");
    yieldingTo = null;
    changed();
    queueMicrotask(() => input.onResume?.());
  }

  /** Single flight: a slow read stays tracked until it settles, so reads never pile up on the pool. */
  function refresh(): Promise<void> {
    reading ??= read().finally(() => { reading = null; });
    return reading;
  }

  /** Runs this server skips stay queued; wake the replacement's dispatch so they do not wait for a sweep. */
  function skipHint(force = false) {
    const now = Date.now();
    // Best effort and single flight: a busy pool delays one hint, never a queue of them (the replacement's own
    // queued-run redrive still covers a lost hint).
    if (hinting || (!force && now - lastSkipHintAt < t.skipHintMinMs)) return;
    lastSkipHintAt = now;
    hinting = controllerLeaseDb(db).transaction(async tx => {
      await tx.execute(sql`select set_config('statement_timeout', ${String(t.writeStatementTimeoutMs)}, true)`);
      await notifyDatabaseWorkOnCommit(tx, DELIVERY_QUEUES.queuedRunDispatch);
    })
      .catch(error => logger.warn({ err: error }, "queued run dispatch hint for the newer server failed"))
      .finally(() => { hinting = null; });
  }

  function nextDeadline(): number | null {
    const deadlines: number[] = [];
    // A clear that has not succeeded yet, while this server cannot start runs: retry until the lease would lapse.
    if (handingOver() && !input.canDispatch() && markerMayBeLive && Date.now() < lastWriteAt + t.ttlMs) {
      deadlines.push(lastClearAttemptAt + t.clearRetryMs);
    }
    // Renew while handing over and able to start runs; a drain change wakes the worker otherwise.
    if (handingOver() && input.canDispatch()) deadlines.push(lastWriteAt + t.renewMs);
    if (yieldingTo) deadlines.push(reading ? yieldUntil : Math.min(lastReadAt + t.recheckMs, yieldUntil));
    return deadlines.length ? Math.max(Date.now(), Math.min(...deadlines)) : null;
  }

  const worker = input.coordinator.register(DELIVERY_QUEUES.runStartHandover, {
    retryMs: t.renewMs,
    // Clearing the marker while this server drains is what lets the older one resume.
    runDuringDrain: true,
    bypassConcurrencyLimit: true,
    // Another server's marker changed.
    onSettled: () => {
      readRequested = true;
      dispatchAffinity?.invalidate();
    },
    run: async () => {
      if (stopped) return;
      expireYield();
      if (handingOver()) await maintainLease();
      if (readRequested || (yieldingTo && !reading && Date.now() - lastReadAt >= t.recheckMs)) {
        readRequested = false;
        // Not awaited: a read stuck behind the pool must not hold the worker, whose lease-expiry deadline still fires.
        void refresh();
      }
    },
    hasPending: async () => false,
    nextRunAt: nextDeadline,
  });
  const stopDrainChanges = subscribeTaskDrainChanges(worker.wake);
  const stopDrainExpiry = subscribeTaskDrainExpiry(worker.wake);

  const handover = {
    ready: worker.ready,
    /** Multi-worker cohort config active on this handover instance. */
    cohort,
    /** DB handle and soft-affinity resolver wired automatically by `registerRunStartHandover` when cohort mode is active. */
    dispatchGuards: cohortActive && dispatchAffinity ? { db, affinity: dispatchAffinity } : null,
    /** Replacement side: this boot starts runs now. Older boots leave new starts to it. A drain defers it. */
    async begin(): Promise<void> {
      if (stopped || released || intendedAt !== null) return;
      intendedAt = Date.now();
      await maintainLease();
      dispatchAffinity?.invalidate();
      worker.wake();
    },
    /** Replacement side, final (shutdown): stop claiming run starts. Older boots resume at once. */
    async release(): Promise<void> {
      released = true;
      reportHandingOver();
      // Runs after any write already in flight, so nothing restores the marker afterwards.
      await serialize(async () => { if (markerMayBeLive) await clearLease(); });
      dispatchAffinity?.invalidate();
    },
    /** The hot-path flag: a newer server starts runs, so this one starts none. Never queries inline. */
    isYielding(): boolean {
      expireYield();
      if (yieldingTo) skipHint();
      return yieldingTo !== null;
    },
    /** Before a dispatch pass: when the last read is older than staleAwaitMs, wait (briefly) for a fresh one. */
    refreshIfStale(): Promise<void> | null {
      if (stopped || Date.now() - lastReadAt < t.staleAwaitMs) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = refresh();
      // The read keeps running (and stays the single flight) if this caller stops waiting. Until it
      // answers, an unconfirmed yield is not trusted: this server admits rather than risk a pause.
      const waited = new Promise<void>(resolve => {
        timer = setTimeout(() => {
          if (reading === read && yieldingTo) {
            logger.warn({ replacementBootId: yieldingTo }, "run start hand-over read is slow; this server starts runs until it answers");
            yieldingTo = null;
            changed();
          }
          resolve();
        }, t.readWaitMs);
      });
      return Promise.race([read, waited]).finally(() => clearTimeout(timer));
    },
    refresh,
    /** This server holds a hand-over an older server may be reading. */
    isHandingOver: () => handingOver(),
    isLeavingRunStarts: () => yieldingTo !== null,
    /** A hand-over involves this server (either side). Pure read, no refresh. */
    isActive: () => handingOver() || yieldingTo !== null,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async stop(): Promise<void> {
      if (current === handover) releaseRegisteredDispatchGuards();
      await this.release();
      stopped = true;
      stopDrainChanges();
      stopDrainExpiry();
      yieldingTo = null;
      await worker.stop();
      // A pending read or best-effort hint is not awaited: on the shared pool it could wait behind slow work,
      // and it settles (or fails) when the pool answers or closes. Neither can change the marker.
    },
  };
  return handover;
}

// The process's hand-over, when this deployment can hand over (cloud overlap).
let current: RunStartHandover | null = null;
const processListeners = new Set<() => void>();
let unsubscribeCurrent: () => void = () => {};
let registeredGuardDb: Db | null = null;
let registeredGuardAffinity: AgentDispatchAffinityResolver | null = null;

function releaseRegisteredDispatchGuards(): void {
  if (registeredGuardDb && getRegisteredAgentDispatchDb() === registeredGuardDb) {
    registerAgentDispatchDb(null);
  }
  if (registeredGuardAffinity && getRegisteredAgentDispatchAffinity() === registeredGuardAffinity) {
    registerAgentDispatchAffinity(null);
  }
  registeredGuardDb = null;
  registeredGuardAffinity = null;
}

export function registerRunStartHandover(handover: RunStartHandover | null): void {
  unsubscribeCurrent();
  releaseRegisteredDispatchGuards();
  current = handover;
  const guards = handover?.dispatchGuards ?? null;
  if (guards) {
    registeredGuardDb = guards.db;
    registeredGuardAffinity = guards.affinity;
    registerAgentDispatchDb(guards.db);
    registerAgentDispatchAffinity(guards.affinity);
  }
  unsubscribeCurrent = handover?.subscribe(() => { for (const listener of processListeners) listener(); }) ?? (() => {});
}

/** True while a newer server starts this server's new runs. No query on this path. */
export function isYieldingRunStarts(): boolean {
  return current?.isYielding() ?? false;
}

/** Null (nothing to await) unless this server has not read the hand-over recently. */
export function refreshRunStartYieldIfStale(): Promise<void> | null {
  return current?.refreshIfStale() ?? null;
}

export function isLeavingRunStartsToReplacement(): boolean {
  return current?.isLeavingRunStarts() ?? false;
}

/** Either side of a hand-over is in progress here; a pure read for listeners. */
export function isRunStartHandoverActive(): boolean {
  return current?.isActive() ?? false;
}

export function subscribeRunStartHandoverChanges(listener: () => void): () => void {
  processListeners.add(listener);
  return () => { processListeners.delete(listener); };
}
