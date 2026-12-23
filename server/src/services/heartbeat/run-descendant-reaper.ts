import fs from "node:fs/promises";
import path from "node:path";
import {
  readProcessStartedAtMs,
  readRunProcessTableAsync,
  RunProcessLineage,
  terminateRunMarkedProcesses,
  type RunDescendantTerminateResult,
} from "@paperclipai/adapter-utils/run-descendants";
import { logger } from "../../middleware/logger.js";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { listLocalServiceRegistryRecords } from "../local-service-supervisor.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";

export const RUN_DESCENDANT_DEFAULT_GRACE_MS = 5_000;
export const RUN_LINEAGE_SAMPLE_INTERVAL_MS = 250;

/**
 * Lineage of live local legacy runs. One worker on the shared delivery
 * scheduler reads the process table while runs are tracked and records each
 * run's processes, so a process that later clears its environment or is
 * reparented stays owned by its run. Each run's lineage is
 * also saved to a small file, so a cancel or recovery after a server restart
 * still knows what the run started.
 */
const trackedRuns = new Map<string, RunProcessLineage>();
let samplingWorker: { wake: () => void } | null = null;
let sampleIntervalMs = RUN_LINEAGE_SAMPLE_INTERVAL_MS;

function lineageDir() {
  return path.resolve(resolvePaperclipInstanceRoot(), "run-lineage");
}

function lineagePath(runId: string) {
  // Run ids are UUIDs; refuse anything that could leave the directory.
  if (!/^[A-Za-z0-9-]{1,128}$/.test(runId)) return null;
  return path.resolve(lineageDir(), `${runId}.json`);
}

// Saves and removals of one run's file run one at a time, in call order, so
// an older snapshot never replaces a newer one and a removal is never undone
// by a save that was still in progress.
const lineageFileOps = new Map<string, Promise<unknown>>();

function queueLineageFileOp<T>(runId: string, op: () => Promise<T>): Promise<T> {
  const previous = lineageFileOps.get(runId) ?? Promise.resolve();
  const next = previous.then(op, op);
  const settled = next.catch(() => undefined);
  lineageFileOps.set(runId, settled);
  void settled.then(() => {
    if (lineageFileOps.get(runId) === settled) lineageFileOps.delete(runId);
  });
  return next;
}

let lineageTmpSeq = 0;
// Runs whose last save failed and was logged; a save that keeps failing is
// retried on every sample but logged once.
const saveFailureLogged = new Set<string>();

/** Writes the lineage's current snapshot. Returns false when the write failed. */
async function writeLineageFile(lineage: RunProcessLineage) {
  const file = lineagePath(lineage.runId);
  if (!file) return true;
  // Each write has its own temporary file, so a rename can only publish a
  // complete snapshot.
  const tmp = `${file}.${process.pid}.${++lineageTmpSeq}.tmp`;
  try {
    await fs.mkdir(lineageDir(), { recursive: true, mode: 0o700 });
    await fs.writeFile(tmp, JSON.stringify(lineage.toSnapshot()), { mode: 0o600 });
    await fs.rename(tmp, file);
    saveFailureLogged.delete(lineage.runId);
    return true;
  } catch (err) {
    if (!saveFailureLogged.has(lineage.runId)) {
      saveFailureLogged.add(lineage.runId);
      logger.warn({ err, runId: lineage.runId }, "failed to save run process lineage");
    }
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    return false;
  }
}

function saveLineage(lineage: RunProcessLineage) {
  return queueLineageFileOp(lineage.runId, () => writeLineageFile(lineage));
}

// Tracked runs whose latest recorded processes are not on disk yet. A run
// stays here until a save succeeds, so a failed save is retried on the next
// sample even when the process set has not changed again.
const unsavedRuns = new Set<string>();

async function persistTrackedLineage(lineage: RunProcessLineage) {
  const { runId } = lineage;
  if (lineage.takeChanged()) unsavedRuns.add(runId);
  if (!unsavedRuns.has(runId)) return;
  await queueLineageFileOp(runId, async () => {
    // Reaped meanwhile: the reap owns the file now.
    if (trackedRuns.get(runId) !== lineage) return;
    // The write takes the snapshot when it runs, so it includes every change
    // recorded before it; a later change sets the changed flag again.
    if (await writeLineageFile(lineage)) unsavedRuns.delete(runId);
    else if (trackedRuns.get(runId) === lineage) unsavedRuns.add(runId);
  });
}

async function loadLineage(runId: string) {
  const file = lineagePath(runId);
  if (!file) return null;
  try {
    const lineage = RunProcessLineage.fromSnapshot(JSON.parse(await fs.readFile(file, "utf8")));
    return lineage && lineage.runId === runId ? lineage : null;
  } catch {
    return null;
  }
}

function removeLineage(runId: string) {
  const file = lineagePath(runId);
  if (!file) return Promise.resolve();
  return queueLineageFileOp(runId, async () => {
    try {
      await fs.rm(file, { force: true });
    } catch {
      // Best effort; a stale file only adds identities that are checked again.
    }
  });
}

// All procfs and file work is asynchronous, and a sample never overlaps the
// previous one, so a slow host or slow storage delays the next sample rather
// than the server's other work.
let sampleInFlight: Promise<void> | null = null;

async function sampleTrackedRunsOnce() {
  if (trackedRuns.size === 0) return;
  try {
    const table = await readRunProcessTableAsync();
    for (const lineage of [...trackedRuns.values()]) {
      await lineage.sampleAsync(table);
      if (trackedRuns.get(lineage.runId) === lineage) await persistTrackedLineage(lineage);
    }
  } catch (err) {
    logger.warn({ err }, "failed to sample run process lineage");
  }
}

function sampleTrackedRuns() {
  if (sampleInFlight) return sampleInFlight;
  sampleInFlight = sampleTrackedRunsOnce().finally(() => {
    sampleInFlight = null;
  });
  return sampleInFlight;
}

function ensureSampler() {
  if (trackedRuns.size > 0) samplingWorker?.wake();
}

export function registerRunLineageSampling(
  coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">,
) {
  const worker = coordinator.register(DELIVERY_QUEUES.runLineage, {
    retryMs: 3_000,
    coalesceMs: sampleIntervalMs,
    runDuringDrain: true,
    // A descendant missed between samples stays missed, so sampling must not
    // queue behind slow sweeps. It reads procfs only, not the database pool.
    bypassConcurrencyLimit: true,
    run: () => sampleTrackedRuns(),
    hasPending: async () => false,
    nextRunAt: () => (trackedRuns.size > 0 ? Date.now() + sampleIntervalMs : null),
  });
  samplingWorker = worker;
  return {
    ...worker,
    async stop() {
      if (samplingWorker === worker) samplingWorker = null;
      await worker.stop();
      await sampleInFlight;
    },
  };
}

/** Test seam: sampling interval for runs tracked after this call. */
export function setRunLineageSampleIntervalForTests(ms: number | null) {
  sampleIntervalMs = ms ?? RUN_LINEAGE_SAMPLE_INTERVAL_MS;
}

/**
 * Test seam: drops in-memory lineage without touching the saved files, as a
 * server restart does.
 */
export function forgetTrackedRunLineageForTests() {
  trackedRuns.clear();
  unsavedRuns.clear();
  saveFailureLogged.clear();
}

/**
 * Starts recording a local legacy run's processes. `rootPid` is the CLI the
 * adapter spawned. Safe to call more than once for the same run.
 *
 * `rootPid` is recorded synchronously, before this function's first await,
 * so call it as soon as the CLI is spawned and before awaiting anything else.
 * {@link reapRunDescendants} ends the tracking.
 */
export async function trackRunDescendants(input: { runId: string; rootPid?: number | null }) {
  try {
    let lineage = trackedRuns.get(input.runId);
    const isNew = !lineage;
    if (!lineage) {
      lineage = new RunProcessLineage(input.runId);
      trackedRuns.set(input.runId, lineage);
    }
    // Record the CLI before any await: if it exits first, its start time can
    // no longer be read, and a child left in its session would lose its link
    // to the run.
    if (typeof input.rootPid === "number") lineage.addRoot(input.rootPid);
    if (isNew) {
      const saved = await loadLineage(input.runId);
      // Reaped while the saved file was read: do not track it again.
      if (trackedRuns.get(input.runId) !== lineage) return;
      if (saved) lineage.absorb(saved);
    }
    ensureSampler();
    await lineage.sampleAsync(await readRunProcessTableAsync());
    if (trackedRuns.get(input.runId) === lineage) await persistTrackedLineage(lineage);
  } catch (err) {
    logger.warn({ err, runId: input.runId }, "failed to start run process lineage");
  }
}

// A registered service's process started before (or, for a new spawn,
// just before) its record was written. Allow for clock-tick precision and the
// time between spawn and the record write.
const REGISTRY_START_TOLERANCE_MS = 5_000;

/**
 * PIDs and process groups that a registered local service still owns. A
 * record is honoured only while its PID (or group leader) is the process it
 * described: a process that started after the record was written has reused
 * the PID, so it is not excluded. A group whose leader is gone keeps its
 * exclusion, because Linux does not reuse a group id while members remain.
 */
export function registeredServiceExclusions(
  records: Array<{ pid: number; processGroupId: number | null; startedAt: string }>,
  readStartedAtMs: (pid: number) => number | null = (pid) => readProcessStartedAtMs(pid),
) {
  const pids: number[] = [];
  const processGroupIds: number[] = [];
  for (const record of records) {
    const recordedAtMs = Date.parse(record.startedAt);
    const isRecordedProcess = (pid: number) => {
      const startedAtMs = readStartedAtMs(pid);
      if (startedAtMs === null) return null;
      return Number.isFinite(recordedAtMs) && startedAtMs <= recordedAtMs + REGISTRY_START_TOLERANCE_MS;
    };
    if (Number.isInteger(record.pid) && record.pid > 0 && isRecordedProcess(record.pid) === true) {
      pids.push(record.pid);
    }
    const pgid = record.processGroupId;
    if (typeof pgid === "number" && Number.isInteger(pgid) && pgid > 0 && isRecordedProcess(pgid) !== false) {
      processGroupIds.push(pgid);
    }
  }
  return { pids, processGroupIds };
}

/**
 * Stops processes a local legacy run left behind after its CLI process group
 * was handled. It uses the run's recorded lineage (in memory, or the saved
 * file after a restart) and the run id marker, so it also works for a cancel
 * after a server restart. Processes that a registered local service owns are
 * excluded, so a server-managed runtime service is never stopped here.
 * Failures are logged and never thrown: teardown must not block run settlement.
 */
export async function reapRunDescendants(input: {
  runId: string;
  graceMs?: number;
  reason: string;
}): Promise<RunDescendantTerminateResult | null> {
  const tracked = trackedRuns.get(input.runId);
  trackedRuns.delete(input.runId);
  unsavedRuns.delete(input.runId);
  saveFailureLogged.delete(input.runId);
  try {
    // Read the saved file only after any save still in progress has finished.
    const lineage =
      tracked ??
      (await queueLineageFileOp(input.runId, () => loadLineage(input.runId))) ??
      new RunProcessLineage(input.runId);
    const exclusions = registeredServiceExclusions(await listLocalServiceRegistryRecords());
    const result = await terminateRunMarkedProcesses(input.runId, {
      lineage,
      graceMs: input.graceMs ?? RUN_DESCENDANT_DEFAULT_GRACE_MS,
      excludePids: exclusions.pids,
      excludeProcessGroupIds: exclusions.processGroupIds,
    });
    if (result.survivors.length === 0) await removeLineage(input.runId);
    else await saveLineage(lineage);
    if (result.found.length > 0) {
      const log = result.survivors.length > 0 ? logger.warn.bind(logger) : logger.info.bind(logger);
      log(
        {
          runId: input.runId,
          reason: input.reason,
          found: result.found.map((entry) => entry.pid),
          forceKilled: result.forceKilled.map((entry) => entry.pid),
          survivors: result.survivors.map((entry) => entry.pid),
        },
        result.survivors.length > 0
          ? "run descendant processes survived SIGKILL"
          : "stopped run descendant processes left after the run",
      );
    }
    return result;
  } catch (err) {
    logger.warn({ err, runId: input.runId, reason: input.reason }, "failed to reap run descendant processes");
    return null;
  }
}
