import { connectPostgres } from "./postgres-connection.js";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { open as openFile, rename as renameFile, statfs as statfsFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import postgres from "postgres";
import { randomUUID } from "node:crypto";

export type BackupRetentionPolicy = {
  dailyDays: number;
  weeklyWeeks: number;
  monthlyMonths: number;
};

export type RunDatabaseBackupOptions = {
  connectionString: string;
  backupDir: string;
  retention: BackupRetentionPolicy;
  filenamePrefix?: string;
  connectTimeoutSeconds?: number;
  /**
   * @deprecated Migration-journal schemas are included with the normal backup
   * scope. This option is kept for compatibility and no longer changes backup
   * engine selection.
   */
  includeMigrationJournal?: boolean;
  excludeTables?: string[];
  nullifyColumns?: Record<string, string[]>;
  backupEngine?: "auto" | "pg_dump" | "javascript";
  // Resource limits. Each one is off unless the option or its environment
  // variable is set, so a backup that succeeds today keeps running. When any
  // limit is on, a guard abort or a full disk during pg_dump does not start
  // the JavaScript fallback.
  /**
   * Refuse to start unless free space is at least this multiple of the live
   * database size (env: PAPERCLIP_BACKUP_FREE_SPACE_MULTIPLIER, e.g. 3).
   * Off by default.
   */
  minFreeSpaceMultiplier?: number;
  /**
   * Absolute free-space floor in bytes: refuse to start below it, and abort a
   * dump that takes free space below it (env: PAPERCLIP_BACKUP_MIN_FREE_BYTES).
   * Off by default. Hosts that share the disk with other workloads can set a
   * host policy value, for example 15 GiB.
   */
  minFreeBytes?: number;
  /**
   * Maximum compressed archive size in bytes. The dump is aborted cleanly when
   * it is exceeded (env: PAPERCLIP_BACKUP_MAX_BYTES, e.g. 8 GiB). Off by default.
   */
  maxOutputBytes?: number;
  /**
   * Maximum wall-clock duration in seconds. The dump is aborted cleanly when it
   * is exceeded (env: PAPERCLIP_BACKUP_MAX_SECONDS, e.g. 3600). Off by default.
   */
  maxDurationSeconds?: number;
  /** Test seam for free-space probes. */
  freeSpaceBytes?: (directory: string) => Promise<number | null>;
  /** Test seam for the guard poll interval. Defaults to 5000 ms. */
  guardCheckIntervalMs?: number;
  /** Optional durability gate. A rejected archive must not prune history. */
  verifyBeforePrune?: (backupFile: string) => Promise<void>;
};

export type RunDatabaseBackupResult = {
  backupFile: string;
  sizeBytes: number;
  prunedCount: number;
};

export type RunDatabaseRestoreOptions = {
  connectionString: string;
  backupFile: string;
  connectTimeoutSeconds?: number;
};

type SequenceDefinition = {
  is_identity: boolean;
  sequence_schema: string;
  sequence_name: string;
  data_type: string;
  start_value: string;
  minimum_value: string;
  maximum_value: string;
  increment: string;
  cycle_option: "YES" | "NO";
  owner_schema: string | null;
  owner_table: string | null;
  owner_column: string | null;
};

type TableDefinition = {
  schema_name: string;
  tablename: string;
};

type ExtensionDefinition = {
  extension_name: string;
  schema_name: string;
};

const DEFAULT_BACKUP_WRITE_BUFFER_BYTES = 1024 * 1024;
const BACKUP_DATA_CURSOR_ROWS = 100;
const BACKUP_CLI_STDERR_BYTES = 64 * 1024;
const BACKUP_BREAKPOINT_DETECT_BYTES = 64 * 1024;
const BACKUP_GUARD_CHECK_INTERVAL_MS = 5_000;
const BACKUP_FORCE_KILL_GRACE_MS = 5_000;
const BACKUP_SIZE_PROBE_INTERVAL_MS = 250;
const ABANDONED_PARTIAL_GRACE_MS = 10 * 60 * 1000;
const LEGACY_PARTIAL_STALE_MS = 24 * 60 * 60 * 1000;
// Each run's partial carries a random run id, and its deadline when it has a
// time limit. Names without a run id come from older builds.
const PARTIAL_DEADLINE_PATTERN = /\.sql\.gz\.(?:[0-9a-f-]{36}\.)?until-(\d+)\.partial$/;
const PARTIAL_NO_DEADLINE_PATTERN = /\.sql\.gz\.(?:[0-9a-f-]{36}\.)?partial$/;
const BACKUP_VERIFY_TAIL_BYTES = 8 * 1024;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const PG_DUMP_COMPLETION_MARKER = "-- PostgreSQL database dump complete";
const PAPERCLIP_COMPLETION_MARKER = "-- Paperclip database backup complete";

/** A guard failure (space, size, or time) must never trigger a retry/fallback. */
export class BackupGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupGuardError";
  }
}

const STATEMENT_BREAKPOINT = "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900";

function sanitizeRestoreErrorMessage(error: unknown): string {
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const firstLine = typeof record.message === "string"
      ? record.message.split(/\r?\n/, 1)[0]?.trim()
      : "";
    const detail = typeof record.detail === "string" ? record.detail.trim() : "";
    const severity = typeof record.severity === "string" ? record.severity.trim() : "";
    const message = firstLine || detail || (error instanceof Error ? error.message : String(error));
    return severity ? `${severity}: ${message}` : message;
  }
  return error instanceof Error ? error.message : String(error);
}

function timestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * ISO week key for grouping backups by calendar week (ISO 8601).
 */
function isoWeekKey(date: Date): string {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function monthlyRetentionCutoff(nowMs: number, monthlyMonths: number): number {
  const months = Math.max(1, monthlyMonths);
  const now = new Date(nowMs);
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1);
}

/**
 * Tiered backup pruning:
 * - Daily tier: keep ALL backups from the last `dailyDays` days
 * - Weekly tier: keep the NEWEST backup per calendar week for `weeklyWeeks` weeks
 * - Monthly tier: keep the NEWEST backup per calendar month for `monthlyMonths` months
 * - Everything else is deleted
 */
function pruneOldBackups(backupDir: string, retention: BackupRetentionPolicy, filenamePrefix: string): number {
  if (!existsSync(backupDir)) return 0;

  const now = Date.now();
  const dailyCutoff = now - Math.max(1, retention.dailyDays) * 24 * 60 * 60 * 1000;
  const weeklyCutoff = now - Math.max(1, retention.weeklyWeeks) * 7 * 24 * 60 * 60 * 1000;
  const monthlyCutoff = monthlyRetentionCutoff(now, retention.monthlyMonths);

  type BackupEntry = { name: string; fullPath: string; mtimeMs: number };
  const entries: BackupEntry[] = [];

  for (const name of readdirSync(backupDir)) {
    if (!name.startsWith(`${filenamePrefix}-`)) continue;
    if (!name.endsWith(".sql") && !name.endsWith(".sql.gz")) continue;
    const fullPath = resolve(backupDir, name);
    const stat = statSync(fullPath);
    entries.push({ name, fullPath, mtimeMs: stat.mtimeMs });
  }

  // Sort newest first so the first entry per week/month bucket is the one we keep
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const keepWeekBuckets = new Set<string>();
  const keepMonthBuckets = new Set<string>();
  const toDelete: string[] = [];

  for (const entry of entries) {
    // Daily tier — keep everything within dailyDays
    if (entry.mtimeMs >= dailyCutoff) continue;

    const date = new Date(entry.mtimeMs);
    const week = isoWeekKey(date);
    const month = monthKey(date);

    // Weekly tier — keep newest per calendar week
    if (entry.mtimeMs >= weeklyCutoff) {
      if (keepWeekBuckets.has(week)) {
        toDelete.push(entry.fullPath);
      } else {
        keepWeekBuckets.add(week);
      }
      continue;
    }

    // Monthly tier — keep newest per calendar month
    if (entry.mtimeMs >= monthlyCutoff) {
      if (keepMonthBuckets.has(month)) {
        toDelete.push(entry.fullPath);
      } else {
        keepMonthBuckets.add(month);
      }
      continue;
    }

    // Beyond all retention tiers — delete
    toDelete.push(entry.fullPath);
  }

  for (const filePath of toDelete) {
    unlinkSync(filePath);
  }

  return toDelete.length;
}

/**
 * Delete `.partial` archives left by a process that stopped mid-backup.
 * Retention never matches them, so without this they accumulate until the
 * disk fills. A partial whose owner has a time limit carries the owner's
 * deadline in its name, and the owner's watchdog stops it at that deadline.
 * Only the owner's deadline can show that the owner has stopped: a live dump
 * that waits on a lock writes nothing, and its limit can be longer than this
 * caller's limit. A partial without a deadline has an owner with no time
 * limit (or an older build). Its owner touches it on every guard poll, so it
 * is abandoned only after a day without a write or a touch.
 */
function removeAbandonedPartialBackups(backupDir: string, filenamePrefix: string): number {
  if (!existsSync(backupDir)) return 0;
  const now = Date.now();
  let removed = 0;
  for (const name of readdirSync(backupDir)) {
    if (!name.startsWith(`${filenamePrefix}-`)) continue;
    const deadline = PARTIAL_DEADLINE_PATTERN.exec(name);
    // A partial without a deadline comes from a backup without a time limit.
    if (!deadline && !PARTIAL_NO_DEADLINE_PATTERN.test(name)) continue;
    const fullPath = resolve(backupDir, name);
    try {
      const abandoned = deadline
        ? now > Number(deadline[1]) + ABANDONED_PARTIAL_GRACE_MS
        : now - statSync(fullPath).mtimeMs > LEGACY_PARTIAL_STALE_MS;
      if (!abandoned) continue;
      unlinkSync(fullPath);
      removed++;
    } catch {
      // Best effort: another process may have published or removed it.
    }
  }
  return removed;
}

function formatBackupSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes}B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)}K`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)}M`;
}

function formatSqlLiteral(value: string): string {
  const sanitized = value.replace(/\u0000/g, "");
  let tag = "$paperclip$";
  while (sanitized.includes(tag)) {
    tag = `$paperclip_${Math.random().toString(36).slice(2, 8)}$`;
  }
  return `${tag}${sanitized}${tag}`;
}

function normalizeTableNameSet(values: string[] | undefined): Set<string> {
  return new Set(
    (values ?? [])
      .map(normalizeTableSelector)
      .filter((value) => value.length > 0),
  );
}

function normalizeTableSelector(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  return trimmed.includes(".") ? trimmed : tableKey("public", trimmed);
}

function normalizeNullifyColumnMap(values: Record<string, string[]> | undefined): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  if (!values) return out;
  for (const [tableName, columns] of Object.entries(values)) {
    const normalizedTable = normalizeTableSelector(tableName);
    if (normalizedTable.length === 0) continue;
    const normalizedColumns = new Set(
      columns
        .map((column) => column.trim())
        .filter((column) => column.length > 0),
    );
    if (normalizedColumns.size > 0) {
      out.set(normalizedTable, normalizedColumns);
    }
  }
  return out;
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll("\"", "\"\"")}"`;
}

function quoteQualifiedName(schemaName: string, objectName: string): string {
  return `${quoteIdentifier(schemaName)}.${quoteIdentifier(objectName)}`;
}

function tableKey(schemaName: string, tableName: string): string {
  return `${schemaName}.${tableName}`;
}

function nonSystemSchemaPredicate(identifier: string): string {
  // PostgreSQL reserves pg_ prefixes for system schemas, including temp/toast variants.
  return `${identifier} <> 'information_schema'
    AND ${identifier} NOT LIKE 'pg\\_%' ESCAPE '\\'`;
}

function hasBackupTransforms(opts: RunDatabaseBackupOptions): boolean {
  return (opts.excludeTables?.length ?? 0) > 0 ||
    Object.keys(opts.nullifyColumns ?? {}).length > 0;
}

function formatPostgresArrayElement(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (Array.isArray(value)) return formatPostgresArrayLiteral(value);
  const raw = value instanceof Date
    ? value.toISOString()
    : typeof value === "object"
      ? JSON.stringify(value)
      : String(value);
  if (raw.length === 0 || /^null$/i.test(raw) || /[{}\s,"\\]/.test(raw)) {
    return `"${raw.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  }
  return raw;
}

function formatPostgresArrayLiteral(value: unknown[]): string {
  return `{${value.map(formatPostgresArrayElement).join(",")}}`;
}

function formatSqlValue(
  rawValue: unknown,
  columnName: string | undefined,
  nullifiedColumns: Set<string>,
  dataType?: string,
): string {
  const val = columnName && nullifiedColumns.has(columnName) ? null : rawValue;
  if (val === null || val === undefined) return "NULL";
  if (dataType === "json" || dataType === "jsonb") {
    return formatSqlLiteral(JSON.stringify(val));
  }
  if (dataType === "bytea" && val instanceof Uint8Array) {
    return `decode('${Buffer.from(val).toString("hex")}', 'hex')`;
  }
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "number") return String(val);
  if (val instanceof Date) return formatSqlLiteral(val.toISOString());
  if (Array.isArray(val)) return formatSqlLiteral(formatPostgresArrayLiteral(val));
  if (typeof val === "object") return formatSqlLiteral(JSON.stringify(val));
  return formatSqlLiteral(String(val));
}

function appendCapturedStderr(previous: string, chunk: Buffer | string): string {
  const next = previous + (Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk);
  if (Buffer.byteLength(next, "utf8") <= BACKUP_CLI_STDERR_BYTES) return next;
  return Buffer.from(next, "utf8").subarray(-BACKUP_CLI_STDERR_BYTES).toString("utf8");
}

async function waitForChildExit(child: ReturnType<typeof spawn>, label: string): Promise<void> {
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr = appendCapturedStderr(stderr, chunk);
  });

  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  if (result.signal) {
    throw new Error(`${label} exited via ${result.signal}${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
  }
  if (result.code !== 0) {
    throw new Error(`${label} failed with exit code ${result.code ?? "unknown"}${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
  }
}

function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown";
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}GiB`;
}

/** An unset, empty, zero or invalid value leaves the limit off. */
function readLimitEnv(name: string): number | null {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

async function defaultFreeSpaceBytes(directory: string): Promise<number | null> {
  try {
    const stat = await statfsFile(directory, { bigint: true });
    return Number(stat.bavail * stat.bsize);
  } catch {
    return null;
  }
}

/** `null` means the limit is off. */
type BackupGuardConfig = {
  minFreeSpaceMultiplier: number | null;
  minFreeBytes: number | null;
  maxOutputBytes: number | null;
  maxDurationSeconds: number | null;
  guardCheckIntervalMs: number;
  freeSpaceBytes: (directory: string) => Promise<number | null>;
};

function resolveBackupGuardConfig(opts: RunDatabaseBackupOptions): BackupGuardConfig {
  return {
    minFreeSpaceMultiplier: opts.minFreeSpaceMultiplier ?? readLimitEnv("PAPERCLIP_BACKUP_FREE_SPACE_MULTIPLIER"),
    minFreeBytes: opts.minFreeBytes ?? readLimitEnv("PAPERCLIP_BACKUP_MIN_FREE_BYTES"),
    maxOutputBytes: opts.maxOutputBytes ?? readLimitEnv("PAPERCLIP_BACKUP_MAX_BYTES"),
    maxDurationSeconds: opts.maxDurationSeconds ?? readLimitEnv("PAPERCLIP_BACKUP_MAX_SECONDS"),
    guardCheckIntervalMs: Math.max(1, Math.trunc(opts.guardCheckIntervalMs ?? BACKUP_GUARD_CHECK_INTERVAL_MS)),
    freeSpaceBytes: opts.freeSpaceBytes ?? defaultFreeSpaceBytes,
  };
}

function anyBackupLimitEnabled(guard: BackupGuardConfig): boolean {
  return guard.minFreeSpaceMultiplier !== null
    || guard.minFreeBytes !== null
    || guard.maxOutputBytes !== null
    || guard.maxDurationSeconds !== null;
}

function backupDeadlineMs(startedAtMs: number, guard: BackupGuardConfig): number | null {
  return guard.maxDurationSeconds === null ? null : startedAtMs + guard.maxDurationSeconds * 1000;
}

async function assertBackupHasFreeSpace(
  sql: ReturnType<typeof postgres>,
  backupDir: string,
  guard: BackupGuardConfig,
): Promise<void> {
  const { minFreeSpaceMultiplier, minFreeBytes } = guard;
  if (minFreeSpaceMultiplier === null && minFreeBytes === null) return;
  let databaseBytes: number | null = null;
  if (minFreeSpaceMultiplier !== null) {
    const rows = await sql<{ bytes: number }[]>`
      SELECT pg_database_size(current_database())::float8 AS bytes
    `;
    databaseBytes = Math.max(0, Math.trunc(Number(rows[0]?.bytes ?? 0)));
  }
  const freeBytes = await guard.freeSpaceBytes(backupDir);
  if (freeBytes === null) {
    throw new BackupGuardError(
      `Refusing to start backup: cannot determine free space in ${backupDir}. `,
    );
  }
  const requiredBytes = Math.max(
    databaseBytes === null || minFreeSpaceMultiplier === null ? 0 : Math.ceil(databaseBytes * minFreeSpaceMultiplier),
    minFreeBytes ?? 0,
  );
  if (freeBytes < requiredBytes) {
    const reasons: string[] = [];
    if (databaseBytes !== null) {
      reasons.push(`${minFreeSpaceMultiplier}x database size ${formatByteCount(databaseBytes)}`);
    }
    if (minFreeBytes !== null) reasons.push(`floor ${formatByteCount(minFreeBytes)}`);
    throw new BackupGuardError(
      `Refusing to start backup: ${formatByteCount(freeBytes)} free in ${backupDir} is below the required `
        + `${formatByteCount(requiredBytes)} (${reasons.join(", ")}). Free disk space before you retry.`,
    );
  }
}

function isDiskSpaceError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as Record<string, unknown>;
  if (record.code === "ENOSPC") return true;
  return /ENOSPC|no space left on device/i.test(typeof record.message === "string" ? record.message : "");
}

function backupTimeoutError(startedAtMs: number, guard: BackupGuardConfig): BackupGuardError {
  const elapsedSeconds = (Date.now() - startedAtMs) / 1000;
  return new BackupGuardError(
    `Database backup aborted after ${Math.round(elapsedSeconds)}s `
      + `(limit ${guard.maxDurationSeconds}s).`,
  );
}

type BackupWatchdog = {
  check(): void;
  /** Measure the closed archive and free space before it is published. */
  finalCheck(): Promise<void>;
  stop(): void;
};

/**
 * One bounded watchdog for both engines. It aborts the dump when the archive
 * grows past its limit, when the wall-clock budget runs out, or when the host
 * runs out of free space; each check runs only when its limit is on. The dump
 * is published only after a clean stop. Without a time limit the partial name
 * carries no deadline, so each poll touches the partial to show its owner is
 * alive (see removeAbandonedPartialBackups).
 * The budget starts at `startedAtMs`, the start of the whole backup, so a
 * JavaScript fallback after pg_dump does not get a second budget and the
 * deadline in the partial file name stays true.
 */
function createBackupWatchdog(opts: {
  partialFile: string;
  guard: BackupGuardConfig;
  startedAtMs: number;
  onAbort: (reason: BackupGuardError) => void;
}): BackupWatchdog {
  const { startedAtMs } = opts;
  const { maxOutputBytes, minFreeBytes, maxDurationSeconds } = opts.guard;
  let abortReason: BackupGuardError | null = null;
  let inspection: Promise<void> | null = null;
  let lastSizeProbeAtMs = Number.NEGATIVE_INFINITY;

  const abort = (reason: BackupGuardError) => {
    if (abortReason) return;
    abortReason = reason;
    try {
      opts.onAbort(reason);
    } catch {
      // The caller still observes the abort reason through check().
    }
  };

  const sizeError = (archiveBytes: number, limit: number) => new BackupGuardError(
    `Database backup aborted: archive reached ${formatByteCount(archiveBytes)} `
      + `(limit ${formatByteCount(limit)}).`,
  );

  const freeSpaceError = (freeBytes: number, floor: number) => new BackupGuardError(
    `Database backup aborted: only ${formatByteCount(freeBytes)} free `
      + `(floor ${formatByteCount(floor)}).`,
  );

  const inspectSynchronousBounds = (forceSizeProbe: boolean) => {
    const nowMs = Date.now();
    if (maxDurationSeconds !== null && (nowMs - startedAtMs) / 1000 > maxDurationSeconds) {
      const reason = backupTimeoutError(startedAtMs, opts.guard);
      abort(reason);
      throw reason;
    }
    if (maxOutputBytes === null) return;
    // The JavaScript engine calls check() for every emitted line. statSync is
    // a synchronous disk call, so the hot path probes the size at most once
    // per interval. Polls and the final check always probe.
    if (!forceSizeProbe && nowMs - lastSizeProbeAtMs < BACKUP_SIZE_PROBE_INTERVAL_MS) return;
    lastSizeProbeAtMs = nowMs;
    let archiveBytes = 0;
    try {
      archiveBytes = statSync(opts.partialFile).size;
    } catch {
      // The archive does not exist yet.
    }
    if (archiveBytes > maxOutputBytes) {
      const reason = sizeError(archiveBytes, maxOutputBytes);
      abort(reason);
      throw reason;
    }
  };

  const probeFreeSpace = async (): Promise<number | null> => {
    if (minFreeBytes === null) return null;
    try {
      return await opts.guard.freeSpaceBytes(dirname(opts.partialFile));
    } catch {
      // An unknown free-space reading never stops a backup.
      return null;
    }
  };

  const touchPartial = () => {
    if (maxDurationSeconds !== null) return;
    try {
      const nowSeconds = Date.now() / 1000;
      utimesSync(opts.partialFile, nowSeconds, nowSeconds);
    } catch {
      // The archive does not exist yet, or was already published.
    }
  };

  const inspect = async () => {
    if (abortReason || inspection) return;
    inspection = (async () => {
      try {
        touchPartial();
        inspectSynchronousBounds(true);
        const freeBytes = await probeFreeSpace();
        if (freeBytes !== null && minFreeBytes !== null && freeBytes < minFreeBytes) {
          abort(freeSpaceError(freeBytes, minFreeBytes));
        }
      } catch {
        // A synchronous bound already recorded the abort reason.
      }
    })().finally(() => {
      inspection = null;
    });
    await inspection;
  };

  const timer = setInterval(() => {
    void inspect();
  }, opts.guard.guardCheckIntervalMs);
  timer.unref?.();

  return {
    check() {
      if (abortReason) throw abortReason;
      inspectSynchronousBounds(false);
    },
    async finalCheck() {
      // A poll that still waits on its free-space probe can record an abort.
      await inspection;
      if (abortReason) throw abortReason;
      // A dump that finishes between two polls was never measured at its
      // final size, and its last writes can take free space below the floor.
      inspectSynchronousBounds(true);
      const freeBytes = await probeFreeSpace();
      if (freeBytes !== null && minFreeBytes !== null && freeBytes < minFreeBytes) {
        const reason = freeSpaceError(freeBytes, minFreeBytes);
        abort(reason);
        throw reason;
      }
    },
    stop() {
      clearInterval(timer);
    },
  };
}

/**
 * Verify the compressed archive end to end: gzip must decompress without an
 * error (this also validates the CRC) and the final SQL must carry a completion
 * trailer. A killed or truncated dump never reaches the published filename.
 * When a time limit is on, the read stops when it runs out, including a read
 * that stalls and never yields another chunk.
 */
async function verifyBackupArchive(
  partialFile: string,
  startedAtMs: number,
  guard: BackupGuardConfig,
): Promise<void> {
  const deadlineMs = backupDeadlineMs(startedAtMs, guard);
  const pastDeadline = () => deadlineMs !== null && Date.now() > deadlineMs;
  if (pastDeadline()) throw backupTimeoutError(startedAtMs, guard);
  const raw = createReadStream(partialFile);
  const gunzip = createGunzip();
  // `pipe` does not forward source errors. An open or read failure (EACCES,
  // EIO, EMFILE) would otherwise be an uncaught exception that stops the server.
  raw.once("error", (error) => gunzip.destroy(error));
  // setTimeout fires at once for a delay above 2^31-1 ms, so a very long limit
  // only arms the timer for that long and the per-chunk check still applies.
  const expiry = deadlineMs === null ? null : setTimeout(() => {
    if (pastDeadline()) gunzip.destroy(backupTimeoutError(startedAtMs, guard));
  }, Math.min(MAX_TIMER_DELAY_MS, deadlineMs - Date.now() + 1));
  expiry?.unref?.();
  let tail = "";
  try {
    for await (const chunk of raw.pipe(gunzip)) {
      if (pastDeadline()) throw backupTimeoutError(startedAtMs, guard);
      tail += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (tail.length > BACKUP_VERIFY_TAIL_BYTES) {
        tail = tail.slice(-BACKUP_VERIFY_TAIL_BYTES);
      }
    }
  } catch (error) {
    if (error instanceof BackupGuardError) throw error;
    throw new Error(
      `Backup archive verification failed for ${basename(partialFile)}: `
        + `${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    if (expiry) clearTimeout(expiry);
    raw.destroy();
    gunzip.destroy();
  }
  if (!tail.includes(PG_DUMP_COMPLETION_MARKER) && !tail.includes(PAPERCLIP_COMPLETION_MARKER)) {
    throw new Error(
      `Backup archive verification failed for ${basename(partialFile)}: completion trailer is missing`,
    );
  }
}

/**
 * Cancel the dump's in-flight statements from a side connection. Closing the
 * client socket rejects the JavaScript await, but a backend that is waiting on
 * a table lock does not notice the socket until the lock is granted.
 */
async function cancelBackendQueries(
  connectionString: string,
  connectTimeout: number,
  backendPids: number[],
): Promise<void> {
  if (backendPids.length === 0) return;
  const canceller = connectPostgres(connectionString, { max: 1, connect_timeout: connectTimeout, onnotice: () => {} });
  try {
    for (const pid of backendPids) {
      await canceller`SELECT pg_cancel_backend(${pid})`;
    }
  } catch {
    // Best effort: the guard error is what the caller must see.
  } finally {
    await canceller.end({ timeout: 0 }).catch(() => {});
  }
}

/**
 * Verify and publish inside the backup's time limit, when one is on. The
 * deadline in the partial file name tells other backups when this partial is
 * abandoned, so a verification that runs past it must not publish.
 */
async function publishBackupArchive(
  partialFile: string,
  backupFile: string,
  startedAtMs: number,
  guard: BackupGuardConfig,
): Promise<void> {
  await verifyBackupArchive(partialFile, startedAtMs, guard);
  const deadlineMs = backupDeadlineMs(startedAtMs, guard);
  if (deadlineMs !== null && Date.now() > deadlineMs) {
    throw backupTimeoutError(startedAtMs, guard);
  }
  await renameFile(partialFile, backupFile);
}

async function runPgDumpBackup(opts: {
  connectionString: string;
  partialFile: string;
  connectTimeout: number;
  guard: BackupGuardConfig;
  startedAtMs: number;
}): Promise<void> {
  const pgDumpBin = process.env.PAPERCLIP_PG_DUMP_PATH || "pg_dump";
  const child = spawn(
    pgDumpBin,
    [
      `--dbname=${opts.connectionString}`,
      "--format=plain",
      "--clean",
      "--if-exists",
      "--no-owner",
      "--no-privileges",
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PGCONNECT_TIMEOUT: String(opts.connectTimeout),
      },
    },
  );

  if (!child.stdout) {
    throw new Error("pg_dump did not expose stdout");
  }

  // `child.killed` turns true as soon as a signal is sent, not when the child
  // exits, so it cannot decide whether a SIGTERM was ignored.
  let childExited = false;
  child.once("exit", () => {
    childExited = true;
  });

  let guardError: BackupGuardError | null = null;
  const watchdog = createBackupWatchdog({
    partialFile: opts.partialFile,
    guard: opts.guard,
    startedAtMs: opts.startedAtMs,
    onAbort: (reason) => {
      guardError = reason;
      if (childExited) return;
      child.kill("SIGTERM");
      const forceKill = setTimeout(() => {
        if (!childExited) child.kill("SIGKILL");
      }, BACKUP_FORCE_KILL_GRACE_MS);
      forceKill.unref?.();
    },
  });

  const archiveWrite = pipeline(
    child.stdout,
    createGzip(),
    createWriteStream(opts.partialFile),
  );
  // Observe the rejection immediately: an abort destroys the stream pair and
  // the rejection must not surface as an unhandled rejection.
  archiveWrite.catch(() => {});

  try {
    await Promise.all([archiveWrite, waitForChildExit(child, pgDumpBin)]);
    // Check the closed archive and free space before the caller publishes it.
    await watchdog.finalCheck();
  } catch (error) {
    if (!childExited) child.kill("SIGKILL");
    await archiveWrite.catch(() => {});
    throw guardError ?? error;
  } finally {
    watchdog.stop();
  }

  if (guardError) throw guardError;
}

async function restoreWithPsql(opts: RunDatabaseRestoreOptions, connectTimeout: number): Promise<void> {
  const psqlBin = process.env.PAPERCLIP_PSQL_PATH || "psql";
  const child = spawn(
    psqlBin,
    [
      `--dbname=${opts.connectionString}`,
      "--set=ON_ERROR_STOP=1",
      "--quiet",
      "--no-psqlrc",
    ],
    {
      stdio: ["pipe", "ignore", "pipe"],
      env: {
        ...process.env,
        PGCONNECT_TIMEOUT: String(connectTimeout),
      },
    },
  );

  if (!child.stdin) {
    throw new Error("psql did not expose stdin");
  }

  const input = opts.backupFile.endsWith(".gz")
    ? createReadStream(opts.backupFile).pipe(createGunzip())
    : createReadStream(opts.backupFile);

  await Promise.all([
    pipeline(input, child.stdin),
    waitForChildExit(child, psqlBin),
  ]);
}

async function hasStatementBreakpoints(backupFile: string): Promise<boolean> {
  const raw = createReadStream(backupFile);
  const stream = backupFile.endsWith(".gz") ? raw.pipe(createGunzip()) : raw;
  let text = "";

  try {
    for await (const chunk of stream) {
      text += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (text.includes(STATEMENT_BREAKPOINT)) return true;
      if (Buffer.byteLength(text, "utf8") >= BACKUP_BREAKPOINT_DETECT_BYTES) return false;
    }
    return text.includes(STATEMENT_BREAKPOINT);
  } finally {
    stream.destroy();
    raw.destroy();
  }
}

async function* readRestoreStatements(backupFile: string): AsyncGenerator<string> {
  const raw = createReadStream(backupFile);
  const stream = backupFile.endsWith(".gz") ? raw.pipe(createGunzip()) : raw;
  stream.setEncoding("utf8");
  const reader = createInterface({
    input: stream,
    crlfDelay: Infinity,
  });
  let statementLines: string[] = [];

  const flushStatement = () => {
    const statement = statementLines.join("\n").trim();
    statementLines = [];
    return statement;
  };

  try {
    for await (const line of reader) {
      if (line === STATEMENT_BREAKPOINT) {
        const statement = flushStatement();
        if (statement.length > 0) {
          yield statement;
        }
        continue;
      }
      statementLines.push(line);
    }

    const trailingStatement = flushStatement();
    if (trailingStatement.length > 0) {
      yield trailingStatement;
    }
  } finally {
    reader.close();
    stream.destroy();
    raw.destroy();
  }
}

type BufferedTextWriter = {
  emit(line: string): void;
  drain(): Promise<void>;
  writeRaw(chunk: string | Buffer): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
};

function createBufferedTextWriter(opts: {
  writeChunk: (chunk: string | Buffer) => Promise<void>;
  finish: () => Promise<void>;
  abort: () => Promise<void>;
  label: string;
  maxBufferedBytes?: number;
}): BufferedTextWriter {
  const flushThreshold = Math.max(1, Math.trunc(opts.maxBufferedBytes ?? DEFAULT_BACKUP_WRITE_BUFFER_BYTES));
  let bufferedLines: string[] = [];
  let bufferedBytes = 0;
  let firstChunk = true;
  let closed = false;
  let pendingWrite = Promise.resolve();

  const flushBufferedLines = () => {
    if (bufferedLines.length === 0) return;
    const linesToWrite = bufferedLines;
    bufferedLines = [];
    bufferedBytes = 0;
    const chunkBody = linesToWrite.join("\n");
    const chunk = firstChunk ? chunkBody : `\n${chunkBody}`;
    firstChunk = false;
    pendingWrite = pendingWrite.then(() => opts.writeChunk(chunk));
  };

  return {
    emit(line: string) {
      if (closed) {
        throw new Error(`Cannot write to closed backup output: ${opts.label}`);
      }
      bufferedLines.push(line);
      bufferedBytes += Buffer.byteLength(line, "utf8") + 1;
      if (bufferedBytes >= flushThreshold) {
        flushBufferedLines();
      }
    },
    async drain() {
      if (closed) {
        throw new Error(`Cannot drain closed backup output: ${opts.label}`);
      }
      flushBufferedLines();
      await pendingWrite;
    },
    async writeRaw(chunk: string | Buffer) {
      if (closed) {
        throw new Error(`Cannot write to closed backup output: ${opts.label}`);
      }
      flushBufferedLines();
      firstChunk = false;
      pendingWrite = pendingWrite.then(() => opts.writeChunk(chunk));
      await pendingWrite;
    },
    async close() {
      if (closed) return;
      closed = true;
      flushBufferedLines();
      await pendingWrite;
      await opts.finish();
    },
    async abort() {
      if (closed) return;
      closed = true;
      bufferedLines = [];
      bufferedBytes = 0;
      await pendingWrite.catch(() => {});
      await opts.abort().catch(() => {});
    },
  };
}

/** File-backed writer used by tests and by callers that need a plain SQL file. */
export function createBufferedTextFileWriter(filePath: string, maxBufferedBytes = DEFAULT_BACKUP_WRITE_BUFFER_BYTES) {
  const filePromise = openFile(filePath, "w");
  return createBufferedTextWriter({
    label: filePath,
    maxBufferedBytes,
    writeChunk: async (chunk) => {
      const file = await filePromise;
      if (typeof chunk === "string") {
        await file.write(chunk, null, "utf8");
      } else {
        await file.write(chunk);
      }
    },
    finish: async () => {
      const file = await filePromise;
      await file.close();
    },
    abort: async () => {
      await filePromise.then((file) => file.close()).catch(() => {});
      if (existsSync(filePath)) {
        try {
          unlinkSync(filePath);
        } catch {
          // Preserve the original backup failure if temporary file cleanup also fails.
        }
      }
    },
  });
}

/** Streaming writer: SQL is gzipped as it is produced; no plain .sql file exists. */
function createBufferedGzipWriter(
  gzipStream: ReturnType<typeof createGzip>,
  label: string,
  maxBufferedBytes = DEFAULT_BACKUP_WRITE_BUFFER_BYTES,
): BufferedTextWriter {
  return createBufferedTextWriter({
    label,
    maxBufferedBytes,
    writeChunk: (chunk) => new Promise<void>((resolve, reject) => {
      gzipStream.write(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk, (error) => {
        if (error) reject(error);
        else resolve();
      });
    }),
    finish: () => new Promise<void>((resolve, reject) => {
      gzipStream.once("error", reject);
      gzipStream.end(() => {
        gzipStream.off("error", reject);
        resolve();
      });
    }),
    abort: async () => {
      gzipStream.destroy();
    },
  });
}

export async function runDatabaseBackup(opts: RunDatabaseBackupOptions): Promise<RunDatabaseBackupResult> {
  const filenamePrefix = opts.filenamePrefix ?? "paperclip";
  const retention = opts.retention;
  const connectTimeout = Math.max(1, Math.trunc(opts.connectTimeoutSeconds ?? 5));
  const backupEngine = opts.backupEngine ?? "auto";
  let effectiveBackupEngine = backupEngine;
  const canUsePgDump = !hasBackupTransforms(opts);
  const excludedTableNames = normalizeTableNameSet(opts.excludeTables);
  const nullifiedColumnsByTable = normalizeNullifyColumnMap(opts.nullifyColumns);
  // The watchdog cancels the dump's statements by backend PID, so each dump
  // connection must keep one backend for the whole backup. postgres.js
  // otherwise replaces a connection after 30-60 minutes (max_lifetime), which
  // can be inside a configured time limit, and the cancel would reach a stale PID.
  const dumpConnectionOptions = { max: 1, connect_timeout: connectTimeout, max_lifetime: 0 };
  let sql: ReturnType<typeof postgres> = connectPostgres(opts.connectionString, dumpConnectionOptions);
  let sqlClosed = false;
  const closeSql = async () => {
    if (sqlClosed) return;
    sqlClosed = true;
    await sql.end();
  };
  mkdirSync(opts.backupDir, { recursive: true });
  // Initial and final sleep checks can run within the same second. A failed
  // second checkpoint must never overwrite the first verified recovery point.
  const checkpointSuffix = opts.verifyBeforePrune ? `-${randomUUID()}` : "";
  const backupFile = resolve(opts.backupDir, `${filenamePrefix}-${timestamp()}${checkpointSuffix}.sql.gz`);
  const guard = resolveBackupGuardConfig(opts);
  const startedAtMs = Date.now();
  // Never write directly to the published filename. A killed dump leaves only
  // a .partial file, which retention can identify without inspecting contents.
  // A random run id keeps backups that start in the same second (a CLI run
  // and a server run, say) from writing to one file. With a time limit, the
  // name also carries this backup's deadline, so another backup can tell when
  // the partial has no owner (see removeAbandonedPartialBackups).
  const deadlineMs = backupDeadlineMs(startedAtMs, guard);
  const partialFile = deadlineMs === null
    ? `${backupFile}.${randomUUID()}.partial`
    : `${backupFile}.${randomUUID()}.until-${deadlineMs}.partial`;
  let writer: BufferedTextWriter | null = null;
  let gzipPipeline: Promise<void> | null = null;
  let watchdog: BackupWatchdog | null = null;
  let jsAbortReason: BackupGuardError | null = null;
  let jsQueryCancel: Promise<void> | null = null;

  try {
    await sql`SELECT 1`;
    removeAbandonedPartialBackups(opts.backupDir, filenamePrefix);
    await assertBackupHasFreeSpace(sql, opts.backupDir, guard);

    if (backupEngine === "pg_dump" || (backupEngine === "auto" && canUsePgDump)) {
      let dumped = false;
      try {
        await closeSql();
        await runPgDumpBackup({
          connectionString: opts.connectionString,
          partialFile,
          connectTimeout,
          guard,
          startedAtMs,
        });
        dumped = true;
      } catch (error) {
        if (existsSync(partialFile)) {
          try { unlinkSync(partialFile); } catch { /* ignore */ }
        }
        // When the operator turned a limit on, a guard abort or a full disk
        // must never trigger the slower JavaScript retry: the correct action
        // is to stop and keep the host responsive. Without limits, the
        // fallback keeps its old behavior.
        if (error instanceof BackupGuardError || (anyBackupLimitEnabled(guard) && isDiskSpaceError(error))) {
          throw error;
        }
        if (backupEngine === "pg_dump") {
          throw error;
        }
        effectiveBackupEngine = "javascript";
        sql = connectPostgres(opts.connectionString, dumpConnectionOptions);
        sqlClosed = false;
      }
      if (dumped) {
        // Publish outside the fallback catch: pg_dump already exported the
        // database, so a verify or rename failure must surface as itself
        // instead of starting a second full export through JavaScript.
        await publishBackupArchive(partialFile, backupFile, startedAtMs, guard);
        const sizeBytes = statSync(backupFile).size;
        await opts.verifyBeforePrune?.(backupFile);
        const prunedCount = pruneOldBackups(opts.backupDir, retention, filenamePrefix);
        return { backupFile, sizeBytes, prunedCount };
      }
    }

    await sql`SELECT 1`;
    // Backends serving this dump. The watchdog cancels their statements on
    // abort, so a query queued behind a table lock cannot outlast a limit.
    const dumpBackendPids = new Set<number>();
    const [mainBackend] = await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    if (mainBackend) dumpBackendPids.add(mainBackend.pid);
    let activeCopySql: ReturnType<typeof postgres> | null = null;

    // JavaScript fallback: compress while producing SQL. The old path wrote a
    // full plain .sql file first, which is what consumed 16.6 GB in 3 minutes.
    const gzipStream = createGzip();
    gzipPipeline = pipeline(gzipStream, createWriteStream(partialFile));
    // Observe the rejection immediately so an abort does not surface as an
    // unhandled rejection before the backup catch block awaits it.
    gzipPipeline.catch(() => {});
    const jsWriter = createBufferedGzipWriter(gzipStream, partialFile);
    writer = jsWriter;
    const jsWatchdog = createBackupWatchdog({
      partialFile,
      guard,
      startedAtMs,
      onAbort: (reason) => {
        jsAbortReason = reason;
        gzipStream.destroy();
        const pids = [...dumpBackendPids];
        // Closing the clients rejects the pending await now; the cancel stops
        // the server-side statement now instead of when its lock is granted.
        void sql.end({ timeout: 0 }).catch(() => {});
        void activeCopySql?.end({ timeout: 0 }).catch(() => {});
        jsQueryCancel = cancelBackendQueries(opts.connectionString, connectTimeout, pids);
      },
    });
    watchdog = jsWatchdog;
    const checkGuard = () => jsWatchdog.check();

    const emit = (line: string) => {
      checkGuard();
      jsWriter.emit(line);
    };
    const emitStatement = (statement: string) => {
      emit(statement);
      emit(STATEMENT_BREAKPOINT);
    };
    const emitStatementBoundary = () => {
      emit(STATEMENT_BREAKPOINT);
    };

    emit("-- Paperclip database backup");
    emit(`-- Created: ${new Date().toISOString()}`);
    emit("");
    emitStatement("BEGIN;");
    emitStatement("SET LOCAL session_replication_role = replica;");
    emitStatement("SET LOCAL client_min_messages = warning;");
    emitStatement("SET LOCAL check_function_bodies = false;");
    emit("");

    const allTables = await sql<TableDefinition[]>`
      SELECT table_schema AS schema_name, table_name AS tablename
      FROM information_schema.tables
      WHERE table_type = 'BASE TABLE'
        AND ${sql.unsafe(nonSystemSchemaPredicate("table_schema"))}
      ORDER BY table_schema, table_name
    `;
    const tables = allTables;
    const includedTableNames = new Set(tables.map(({ schema_name, tablename }) => tableKey(schema_name, tablename)));
    const includedSchemas = new Set(tables.map(({ schema_name }) => schema_name));

    // Get all enums
    const enums = await sql<{ schema_name: string; typname: string; labels: string[] }[]>`
      SELECT n.nspname AS schema_name, t.typname, array_agg(e.enumlabel ORDER BY e.enumsortorder) AS labels
      FROM pg_type t
      JOIN pg_enum e ON t.oid = e.enumtypid
      JOIN pg_namespace n ON t.typnamespace = n.oid
      WHERE ${sql.unsafe(nonSystemSchemaPredicate("n.nspname"))}
      GROUP BY n.nspname, t.typname
      ORDER BY n.nspname, t.typname
    `;
    for (const e of enums) includedSchemas.add(e.schema_name);

    const allSequences = await sql<SequenceDefinition[]>`
      SELECT
        false AS is_identity,
        s.sequence_schema,
        s.sequence_name,
        s.data_type,
        s.start_value,
        s.minimum_value,
        s.maximum_value,
        s.increment,
        s.cycle_option,
        tblns.nspname AS owner_schema,
        tbl.relname AS owner_table,
        attr.attname AS owner_column
      FROM information_schema.sequences s
      JOIN pg_class seq ON seq.relname = s.sequence_name
      JOIN pg_namespace n ON n.oid = seq.relnamespace AND n.nspname = s.sequence_schema
      LEFT JOIN pg_depend dep ON dep.objid = seq.oid AND dep.deptype = 'a'
      LEFT JOIN pg_class tbl ON tbl.oid = dep.refobjid
      LEFT JOIN pg_namespace tblns ON tblns.oid = tbl.relnamespace
      LEFT JOIN pg_attribute attr ON attr.attrelid = tbl.oid AND attr.attnum = dep.refobjsubid
      WHERE ${sql.unsafe(nonSystemSchemaPredicate("s.sequence_schema"))}
      ORDER BY s.sequence_schema, s.sequence_name
    `;
    const identitySequences = await sql<SequenceDefinition[]>`
      SELECT true AS is_identity, n.nspname AS sequence_schema, seq.relname AS sequence_name,
             format_type(options.seqtypid, NULL) AS data_type,
             options.seqstart::text AS start_value, options.seqmin::text AS minimum_value,
             options.seqmax::text AS maximum_value, options.seqincrement::text AS increment,
             CASE WHEN options.seqcycle THEN 'YES' ELSE 'NO' END AS cycle_option,
             owner_namespace.nspname AS owner_schema, owner.relname AS owner_table,
             attribute.attname AS owner_column
      FROM pg_sequence options
      JOIN pg_class seq ON seq.oid = options.seqrelid
      JOIN pg_namespace n ON n.oid = seq.relnamespace
      JOIN pg_depend dependency ON dependency.objid = seq.oid AND dependency.deptype = 'i'
        AND dependency.classid = 'pg_class'::regclass AND dependency.refclassid = 'pg_class'::regclass
      JOIN pg_class owner ON owner.oid = dependency.refobjid
      JOIN pg_namespace owner_namespace ON owner_namespace.oid = owner.relnamespace
      JOIN pg_attribute attribute ON attribute.attrelid = owner.oid AND attribute.attnum = dependency.refobjsubid
      WHERE ${sql.unsafe(nonSystemSchemaPredicate("n.nspname"))}
      ORDER BY n.nspname, seq.relname
    `;
    const sequences = [...allSequences, ...identitySequences].filter(
      (seq) => !seq.owner_table || includedTableNames.has(tableKey(seq.owner_schema ?? "public", seq.owner_table)),
    );

    const schemas = new Set<string>(includedSchemas);
    for (const seq of sequences) schemas.add(seq.sequence_schema);
    const extraSchemas = [...schemas].filter((schemaName) => schemaName !== "public");
    if (extraSchemas.length > 0) {
      emit("-- Schemas");
      for (const schemaName of extraSchemas) {
        emitStatement(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schemaName)};`);
      }
      emit("");
    }

    for (const e of enums) {
      const labels = e.labels.map((l) => `'${l.replace(/'/g, "''")}'`).join(", ");
      emitStatement(`CREATE TYPE ${quoteQualifiedName(e.schema_name, e.typname)} AS ENUM (${labels});`);
    }
    if (enums.length > 0) emit("");

    const extensions = await sql<ExtensionDefinition[]>`
      SELECT
        e.extname AS extension_name,
        n.nspname AS schema_name
      FROM pg_extension e
      JOIN pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname <> 'plpgsql'
      ORDER BY e.extname
    `;
    if (extensions.length > 0) {
      emit("-- Extensions");
      for (const extension of extensions) {
        emitStatement(
          `CREATE EXTENSION IF NOT EXISTS ${quoteIdentifier(extension.extension_name)} WITH SCHEMA ${quoteIdentifier(extension.schema_name)};`,
        );
      }
      emit("");
    }

    if (sequences.length > 0) {
      emit("-- Sequences");
      for (const seq of sequences.filter(seq => !seq.is_identity)) {
        const qualifiedSequenceName = quoteQualifiedName(seq.sequence_schema, seq.sequence_name);
        emitStatement(`DROP SEQUENCE IF EXISTS ${qualifiedSequenceName} CASCADE;`);
        emitStatement(
          `CREATE SEQUENCE ${qualifiedSequenceName} AS ${seq.data_type} INCREMENT BY ${seq.increment} MINVALUE ${seq.minimum_value} MAXVALUE ${seq.maximum_value} START WITH ${seq.start_value}${seq.cycle_option === "YES" ? " CYCLE" : " NO CYCLE"};`,
        );
      }
      emit("");
    }

    // Get full CREATE TABLE DDL via column info
    for (const { schema_name, tablename } of tables) {
      const qualifiedTableName = quoteQualifiedName(schema_name, tablename);
      const columns = await sql<{
        column_name: string;
        data_type: string;
        udt_schema: string;
        udt_name: string;
        is_nullable: string;
        column_default: string | null;
        is_identity: string;
        identity_generation: "ALWAYS" | "BY DEFAULT" | null;
        character_maximum_length: number | null;
        numeric_precision: number | null;
        numeric_scale: number | null;
      }[]>`
        SELECT column_name, data_type, udt_schema, udt_name, is_nullable, column_default, is_identity, identity_generation,
               character_maximum_length, numeric_precision, numeric_scale
        FROM information_schema.columns
        WHERE table_schema = ${schema_name} AND table_name = ${tablename}
        ORDER BY ordinal_position
      `;

      emit(`-- Table: ${schema_name}.${tablename}`);
      emitStatement(`DROP TABLE IF EXISTS ${qualifiedTableName} CASCADE;`);

      const colDefs: string[] = [];
      for (const col of columns) {
        let typeStr: string;
        if (col.data_type === "USER-DEFINED") {
          typeStr = quoteQualifiedName(col.udt_schema, col.udt_name);
        } else if (col.data_type === "ARRAY") {
          const elementType = col.udt_name.replace(/^_/, "");
          typeStr = col.udt_schema === "pg_catalog"
            ? `${elementType}[]`
            : `${quoteQualifiedName(col.udt_schema, elementType)}[]`;
        } else if (col.data_type === "character varying") {
          typeStr = col.character_maximum_length
            ? `varchar(${col.character_maximum_length})`
            : "varchar";
        } else if (col.data_type === "numeric" && col.numeric_precision != null) {
          typeStr =
            col.numeric_scale != null
              ? `numeric(${col.numeric_precision}, ${col.numeric_scale})`
              : `numeric(${col.numeric_precision})`;
        } else {
          typeStr = col.data_type;
        }

        let def = `  "${col.column_name}" ${typeStr}`;
        if (col.is_identity === "YES") {
          const sequence = sequences.find(seq => seq.is_identity && seq.owner_schema === schema_name
            && seq.owner_table === tablename && seq.owner_column === col.column_name);
          if (!sequence || !col.identity_generation) throw new Error(`Missing identity sequence for ${schema_name}.${tablename}.${col.column_name}`);
          def += ` GENERATED ${col.identity_generation} AS IDENTITY (SEQUENCE NAME ${quoteQualifiedName(sequence.sequence_schema, sequence.sequence_name)} START WITH ${sequence.start_value} INCREMENT BY ${sequence.increment} MINVALUE ${sequence.minimum_value} MAXVALUE ${sequence.maximum_value} ${sequence.cycle_option === "YES" ? "CYCLE" : "NO CYCLE"})`;
        } else if (col.column_default != null) def += ` DEFAULT ${col.column_default}`;
        if (col.is_nullable === "NO") def += " NOT NULL";
        colDefs.push(def);
      }

      // Primary key
      const pk = await sql<{ constraint_name: string; column_names: string[] }[]>`
        SELECT c.conname AS constraint_name,
               array_agg(a.attname ORDER BY array_position(c.conkey, a.attnum)) AS column_names
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
        WHERE n.nspname = ${schema_name} AND t.relname = ${tablename} AND c.contype = 'p'
        GROUP BY c.conname
      `;
      for (const p of pk) {
        const cols = p.column_names.map((c) => `"${c}"`).join(", ");
        colDefs.push(`  CONSTRAINT "${p.constraint_name}" PRIMARY KEY (${cols})`);
      }

      emit(`CREATE TABLE ${qualifiedTableName} (`);
      emit(colDefs.join(",\n"));
      emit(");");
      emitStatementBoundary();
      emit("");
    }

    const ownedSequences = sequences.filter((seq) => !seq.is_identity && seq.owner_table && seq.owner_column);
    if (ownedSequences.length > 0) {
      emit("-- Sequence ownership");
      for (const seq of ownedSequences) {
        emitStatement(
          `ALTER SEQUENCE ${quoteQualifiedName(seq.sequence_schema, seq.sequence_name)} OWNED BY ${quoteQualifiedName(seq.owner_schema ?? "public", seq.owner_table!)}.${quoteIdentifier(seq.owner_column!)};`,
        );
      }
      emit("");
    }

    // Unique constraints must exist before foreign keys that reference them.
    const allUniqueConstraints = await sql<{
      constraint_name: string;
      schema_name: string;
      tablename: string;
      column_names: string[];
    }[]>`
      SELECT c.conname AS constraint_name,
             n.nspname AS schema_name,
             t.relname AS tablename,
             array_agg(a.attname ORDER BY array_position(c.conkey, a.attnum)) AS column_names
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
      WHERE c.contype = 'u'
        AND ${sql.unsafe(nonSystemSchemaPredicate("n.nspname"))}
      GROUP BY c.conname, n.nspname, t.relname
      ORDER BY n.nspname, t.relname, c.conname
    `;
    const uniques = allUniqueConstraints.filter((entry) => includedTableNames.has(tableKey(entry.schema_name, entry.tablename)));

    if (uniques.length > 0) {
      emit("-- Unique constraints");
      for (const u of uniques) {
        const cols = u.column_names.map((c) => `"${c}"`).join(", ");
        emitStatement(`ALTER TABLE ${quoteQualifiedName(u.schema_name, u.tablename)} ADD CONSTRAINT "${u.constraint_name}" UNIQUE (${cols});`);
      }
      emit("");
    }

    // Collect foreign keys now. Emit them after routines and standalone indexes
    // because PostgreSQL permits a non-constraint unique index to be the target
    // of a foreign key.
    const allForeignKeys = await sql<{
      constraint_name: string;
      source_schema: string;
      source_table: string;
      source_columns: string[];
      target_schema: string;
      target_table: string;
      target_columns: string[];
      update_rule: string;
      delete_rule: string;
    }[]>`
      SELECT
        c.conname AS constraint_name,
        srcn.nspname AS source_schema,
        src.relname AS source_table,
        array_agg(sa.attname ORDER BY key_columns.ordinal_position) AS source_columns,
        tgtn.nspname AS target_schema,
        tgt.relname AS target_table,
        array_agg(ta.attname ORDER BY key_columns.ordinal_position) AS target_columns,
        CASE c.confupdtype WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT' WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' END AS update_rule,
        CASE c.confdeltype WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT' WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' END AS delete_rule
      FROM pg_constraint c
      JOIN pg_class src ON src.oid = c.conrelid
      JOIN pg_namespace srcn ON srcn.oid = src.relnamespace
      JOIN pg_class tgt ON tgt.oid = c.confrelid
      JOIN pg_namespace tgtn ON tgtn.oid = tgt.relnamespace
      JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS key_columns(source_attnum, target_attnum, ordinal_position) ON true
      JOIN pg_attribute sa ON sa.attrelid = src.oid AND sa.attnum = key_columns.source_attnum
      JOIN pg_attribute ta ON ta.attrelid = tgt.oid AND ta.attnum = key_columns.target_attnum
      WHERE c.contype = 'f'
        AND ${sql.unsafe(nonSystemSchemaPredicate("srcn.nspname"))}
      GROUP BY c.conname, srcn.nspname, src.relname, tgtn.nspname, tgt.relname, c.confupdtype, c.confdeltype
      ORDER BY srcn.nspname, src.relname, c.conname
    `;
    const fks = allForeignKeys.filter(
      (fk) => includedTableNames.has(tableKey(fk.source_schema, fk.source_table))
        && includedTableNames.has(tableKey(fk.target_schema, fk.target_table)),
    );

    // JavaScript backups are used when a worktree seed filters or transforms
    // table data. Preserve user-defined routines before indexes because an
    // expression index may depend on a user-defined function.
    const routines = await sql<{ definition: string }[]>`
      SELECT pg_get_functiondef(p.oid) AS definition
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE ${sql.unsafe(nonSystemSchemaPredicate("n.nspname"))}
        AND p.prokind IN ('f', 'p')
        AND NOT EXISTS (
          SELECT 1
          FROM pg_depend d
          WHERE d.classid = 'pg_proc'::regclass
            AND d.objid = p.oid
            AND d.deptype = 'e'
        )
      ORDER BY n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)
    `;
    if (routines.length > 0) {
      emit("-- Functions and procedures");
      for (const routine of routines) {
        const definition = routine.definition.trimEnd();
        emitStatement(definition.endsWith(";") ? definition : `${definition};`);
      }
      emit("");
    }

    // Indexes (non-primary, non-unique-constraint)
    const allIndexes = await sql<{ schema_name: string; tablename: string; indexdef: string }[]>`
      SELECT schemaname AS schema_name, tablename, indexdef
      FROM pg_indexes
      WHERE ${sql.unsafe(nonSystemSchemaPredicate("schemaname"))}
        AND indexname NOT IN (
          SELECT conname FROM pg_constraint c
          JOIN pg_namespace n ON n.oid = c.connamespace
          WHERE n.nspname = pg_indexes.schemaname
        )
      ORDER BY schemaname, tablename, indexname
    `;
    const indexes = allIndexes.filter((entry) => includedTableNames.has(tableKey(entry.schema_name, entry.tablename)));

    if (indexes.length > 0) {
      emit("-- Indexes");
      for (const idx of indexes) {
        emitStatement(`${idx.indexdef};`);
      }
      emit("");
    }

    if (fks.length > 0) {
      emit("-- Foreign keys");
      for (const fk of fks) {
        const srcCols = fk.source_columns.map((c) => `"${c}"`).join(", ");
        const tgtCols = fk.target_columns.map((c) => `"${c}"`).join(", ");
        emitStatement(
          `ALTER TABLE ${quoteQualifiedName(fk.source_schema, fk.source_table)} ADD CONSTRAINT "${fk.constraint_name}" FOREIGN KEY (${srcCols}) REFERENCES ${quoteQualifiedName(fk.target_schema, fk.target_table)} (${tgtCols}) ON UPDATE ${fk.update_rule} ON DELETE ${fk.delete_rule};`,
        );
      }
      emit("");
    }

    // Dump data for each table
    for (const { schema_name, tablename } of tables) {
      const currentTableKey = tableKey(schema_name, tablename);
      const qualifiedTableName = quoteQualifiedName(schema_name, tablename);
      const overrideIdentity = identitySequences.some(seq => seq.owner_schema === schema_name && seq.owner_table === tablename);
      const count = await sql.unsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${qualifiedTableName}`);
      if (excludedTableNames.has(currentTableKey) || (count[0]?.n ?? 0) === 0) continue;

      // Get column info for this table
      const cols = await sql<{ column_name: string; data_type: string; udt_schema: string; udt_name: string }[]>`
        SELECT column_name, data_type, udt_schema, udt_name
        FROM information_schema.columns
        WHERE table_schema = ${schema_name} AND table_name = ${tablename}
        ORDER BY ordinal_position
      `;
      const colNames = cols.map((c) => `"${c.column_name}"`).join(", ");

      emit(`-- Data for: ${schema_name}.${tablename} (${count[0]!.n} rows)`);
      checkGuard();

      const nullifiedColumns = nullifiedColumnsByTable.get(currentTableKey) ?? new Set<string>();
      if (effectiveBackupEngine !== "javascript" && nullifiedColumns.size === 0) {
        emit(`COPY ${qualifiedTableName} (${colNames}) FROM stdin;`);
        await jsWriter.writeRaw("\n");
        const copySql = connectPostgres(opts.connectionString, dumpConnectionOptions);
        activeCopySql = copySql;
        let copyBackendPid: number | null = null;
        try {
          const [copyBackend] = await copySql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          if (copyBackend) {
            copyBackendPid = copyBackend.pid;
            dumpBackendPids.add(copyBackendPid);
          }
          checkGuard();
          const copyStream = await copySql
            .unsafe(`COPY ${qualifiedTableName} (${colNames}) TO STDOUT`)
            .readable();
          for await (const chunk of copyStream) {
            checkGuard();
            await jsWriter.writeRaw(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          }
        } finally {
          activeCopySql = null;
          if (copyBackendPid !== null) dumpBackendPids.delete(copyBackendPid);
          await copySql.end();
        }
        await jsWriter.writeRaw("\\.\n");
        emitStatementBoundary();
        emit("");
        continue;
      }

      const binaryArray = (column: (typeof cols)[number]) => column.data_type === "ARRAY"
        && column.udt_schema === "pg_catalog" && column.udt_name === "_bytea";
      const projection = cols.some(binaryArray) ? cols.map(column => binaryArray(column)
        ? `${quoteIdentifier(column.column_name)}::text AS ${quoteIdentifier(column.column_name)}`
        : quoteIdentifier(column.column_name)).join(", ") : "*";
      const rowCursor = sql
        .unsafe(`SELECT ${projection} FROM ${qualifiedTableName}`)
        .values()
        .cursor(BACKUP_DATA_CURSOR_ROWS) as AsyncIterable<unknown[][]>;
      for await (const rows of rowCursor) {
        checkGuard();
        for (const row of rows) {
          const values = row.map((rawValue, index) =>
            formatSqlValue(rawValue, cols[index]?.column_name, nullifiedColumns, cols[index]?.data_type),
          );
          emitStatement(`INSERT INTO ${qualifiedTableName} (${colNames})${overrideIdentity ? " OVERRIDING SYSTEM VALUE" : ""} VALUES (${values.join(", ")});`);
        }
        await jsWriter.drain();
      }
      emit("");
    }

    const allTriggers = await sql<{
      schema_name: string;
      tablename: string;
      definition: string;
    }[]>`
      SELECT
        n.nspname AS schema_name,
        c.relname AS tablename,
        pg_get_triggerdef(t.oid, true) AS definition
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal
        AND ${sql.unsafe(nonSystemSchemaPredicate("n.nspname"))}
      ORDER BY n.nspname, c.relname, t.tgname
    `;
    const triggers = allTriggers.filter((entry) => (
      includedTableNames.has(tableKey(entry.schema_name, entry.tablename))
    ));
    if (triggers.length > 0) {
      emit("-- Triggers");
      for (const trigger of triggers) {
        emitStatement(`${trigger.definition};`);
      }
      emit("");
    }

    // Sequence values
    if (sequences.length > 0) {
      emit("-- Sequence values");
      for (const seq of sequences) {
        const qualifiedSequenceName = quoteQualifiedName(seq.sequence_schema, seq.sequence_name);
        const val = await sql.unsafe<{ last_value: string; is_called: boolean }[]>(
          `SELECT last_value::text, is_called FROM ${qualifiedSequenceName}`,
        );
        const skipSequenceValue =
          seq.owner_table !== null
            && excludedTableNames.has(seq.owner_table);
        if (val[0] && !skipSequenceValue) {
          emitStatement(`SELECT setval('${qualifiedSequenceName.replaceAll("'", "''")}', ${val[0].last_value}, ${val[0].is_called ? "true" : "false"});`);
        }
      }
      emit("");
    }

    emitStatement("COMMIT;");
    emit("");
    emit(PAPERCLIP_COMPLETION_MARKER);

    await jsWriter.close();
    await gzipPipeline;
    // gzip writes its last block and trailer on close, after the final
    // in-stream check. Measure the finished archive and free space before it
    // is published.
    await jsWatchdog.finalCheck();
    jsWatchdog.stop();
    await publishBackupArchive(partialFile, backupFile, startedAtMs, guard);

    const sizeBytes = statSync(backupFile).size;
    await opts.verifyBeforePrune?.(backupFile);
    const prunedCount = pruneOldBackups(opts.backupDir, retention, filenamePrefix);

    return {
      backupFile,
      sizeBytes,
      prunedCount,
    };
  } catch (error) {
    await writer?.abort();
    if (gzipPipeline) {
      await gzipPipeline.catch(() => {});
    }
    watchdog?.stop();
    await jsQueryCancel;
    if (existsSync(partialFile)) {
      try { unlinkSync(partialFile); } catch { /* ignore */ }
    }
    if (existsSync(backupFile)) {
      try { unlinkSync(backupFile); } catch { /* ignore */ }
    }
    // A watchdog abort closes the dump's connections, so the pending query
    // rejects with a connection error. Report the limit that fired instead.
    throw jsAbortReason ?? error;
  } finally {
    await closeSql();
  }
}

export async function runDatabaseRestore(opts: RunDatabaseRestoreOptions): Promise<void> {
  const connectTimeout = Math.max(1, Math.trunc(opts.connectTimeoutSeconds ?? 5));
  let psqlRestoreError: unknown = null;
  try {
    await restoreWithPsql(opts, connectTimeout);
    return;
  } catch (error) {
    psqlRestoreError = error;
    if (!(await hasStatementBreakpoints(opts.backupFile))) {
      throw new Error(
        `Failed to restore ${basename(opts.backupFile)} with psql: ${sanitizeRestoreErrorMessage(error)}`,
      );
    }
  }

  const sql = connectPostgres(opts.connectionString, { max: 1, connect_timeout: connectTimeout });

  try {
    await sql`SELECT 1`;
    for await (const statement of readRestoreStatements(opts.backupFile)) {
      await sql.unsafe(statement).execute();
    }
  } catch (error) {
    const statementPreview = typeof error === "object" && error !== null && typeof (error as Record<string, unknown>).query === "string"
      ? String((error as Record<string, unknown>).query)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0 && !line.startsWith("--"))
      : null;
    const psqlMessage = psqlRestoreError === null ? "" : `; psql error: ${sanitizeRestoreErrorMessage(psqlRestoreError)}`;
    throw new Error(
      `Failed to restore ${basename(opts.backupFile)}: ${sanitizeRestoreErrorMessage(error)}${statementPreview ? ` [statement: ${statementPreview.slice(0, 120)}]` : ""}${psqlMessage}`,
    );
  } finally {
    await sql.end();
  }
}

export function formatDatabaseBackupResult(result: RunDatabaseBackupResult): string {
  const size = formatBackupSize(result.sizeBytes);
  const pruned = result.prunedCount > 0 ? `; pruned ${result.prunedCount} old backup(s)` : "";
  return `${result.backupFile} (${size}${pruned})`;
}
