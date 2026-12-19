import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setExpensiveWorkspaceGitExecutor } from "@paperclipai/adapter-utils/git-workspace-sync";
import { findTemporaryRepositoryError } from "./repository-busy-error.js";
import { runWorkspaceGitProcess } from "@paperclipai/adapter-utils/workspace-git-stream";
import { HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { redactSensitiveText } from "../redaction.js";
import {
  currentProcessSpaceHash,
  observedProcessStartedAt,
  processStartsDefinitelyDiffer,
  sameProcessSpace,
} from "./controller-process-identity.js";

export const WORKSPACE_GIT_SCAN_ERROR_CODES = {
  saturated: "workspace_git_scan_saturated",
  timeout: "workspace_git_scan_timeout",
  cancelled: "workspace_git_scan_cancelled",
  outputLimit: "workspace_git_scan_output_limit",
  failed: "workspace_git_scan_failed",
} as const;

export type WorkspaceGitScanErrorCode =
  (typeof WORKSPACE_GIT_SCAN_ERROR_CODES)[keyof typeof WORKSPACE_GIT_SCAN_ERROR_CODES];

export class WorkspaceGitScanError extends HttpError {
  readonly code: WorkspaceGitScanErrorCode;

  constructor(
    code: WorkspaceGitScanErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    const status = code === WORKSPACE_GIT_SCAN_ERROR_CODES.timeout
      ? 504
      : code === WORKSPACE_GIT_SCAN_ERROR_CODES.cancelled
        ? 499
        : 503;
    super(status, message, {
      code,
      retryable: code !== WORKSPACE_GIT_SCAN_ERROR_CODES.cancelled,
      ...details,
    });
    this.name = "WorkspaceGitScanError";
    this.code = code;
  }
}

export function isWorkspaceGitScanError(error: unknown): error is WorkspaceGitScanError {
  return error instanceof WorkspaceGitScanError;
}

export interface WorkspaceGitScanResult {
  stdout: string;
  stderr: string;
  canonicalWorkspacePath: string;
  workspaceHash: string;
  cacheHit: boolean;
  singleFlightJoined: boolean;
}

export interface WorkspaceGitScanInput {
  /** A backpressured, non-cacheable stdout consumer. Streaming jobs never coalesce. */
  onStdout?: (chunk: Buffer) => Promise<void> | void;
  workspacePath: string;
  args: readonly string[];
  operation: string;
  /**
   * Stable, non-secret scheduling dimensions. Jobs sharing any recently-served
   * dimension are deprioritized, so changing issue ids cannot bypass fairness
   * for the same company, actor, or repository.
   */
  fairnessKeys?: readonly string[];
  signal?: AbortSignal;
  cacheTtlMs?: number;
  bypassSingleFlight?: boolean;
  /** Per-operation wall-clock deadline. Defaults to the process-wide setting. */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
}

export interface WorkspaceGitSchedulerSnapshot {
  activeCount: number;
  queuedCount: number;
  inFlightCount: number;
  cacheEntryCount: number;
  cacheBytes: number;
  limits: {
    concurrency: number;
    containerConcurrencyCap: number | null;
    queueCapacity: number;
    maxCacheEntries: number;
    maxCacheBytes: number;
  };
  totals: {
    started: number;
    succeeded: number;
    failed: number;
    timedOut: number;
    cancelled: number;
    saturated: number;
    cacheHits: number;
    singleFlightJoins: number;
  };
}

export interface WorkspaceGitRunnerInput {
  /** A backpressured, non-cacheable stdout consumer. Streaming jobs never coalesce. */
  onStdout?: (chunk: Buffer) => Promise<void> | void;
  canonicalWorkspacePath: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  signal: AbortSignal;
  timeoutMs: number;
  killGraceMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  onProcessGroupId?: (pgid: number) => void;
}

export interface WorkspaceGitRunnerResult {
  stdout: string;
  stderr: string;
}

export type WorkspaceGitRunner = (
  input: WorkspaceGitRunnerInput,
) => Promise<WorkspaceGitRunnerResult>;

export interface WorkspaceGitOperationSchedulerOptions {
  concurrency?: number;
  containerConcurrencyCap?: number;
  containerPermitDir?: string;
  queueCapacity?: number;
  timeoutMs?: number;
  killGraceMs?: number;
  defaultCacheTtlMs?: number;
  maxCacheEntries?: number;
  maxCacheBytes?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  warningIntervalMs?: number;
  gitBinary?: string;
  gitArgsPrefix?: readonly string[];
  runner?: WorkspaceGitRunner;
  now?: () => number;
}

interface Waiter {
  id: symbol;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (result: WorkspaceGitScanResult) => void;
  reject: (error: unknown) => void;
  joined: boolean;
}

interface PendingScan {
  /** A backpressured, non-cacheable stdout consumer. Streaming jobs never coalesce. */
  onStdout?: (chunk: Buffer) => Promise<void> | void;
  key: string;
  operation: string;
  canonicalWorkspacePath: string;
  workspaceHash: string;
  args: readonly string[];
  fairnessKeys: readonly string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  cacheTtlMs: number;
  enqueuedAt: number;
  state: "queued" | "running";
  controller: AbortController;
  waiters: Map<symbol, Waiter>;
  joinCount: number;
}

interface CacheEntry {
  stdout: string;
  stderr: string;
  canonicalWorkspacePath: string;
  workspaceHash: string;
  expiresAt: number;
  bytes: number;
}

interface WarningBucket {
  lastLoggedAt: number;
  suppressed: number;
}

type WorkspaceGitProcessRole = "all" | "web" | "worker";

const DEFAULT_CONCURRENCY = 2;
const DEFAULT_QUEUE_CAPACITY = 32;
const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_KILL_GRACE_MS = 250;
const DEFAULT_CACHE_TTL_MS = 10_000;
const DEFAULT_CACHE_ENTRIES = 64;
const DEFAULT_CACHE_BYTES = 8 * 1024 * 1024;
const DEFAULT_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_WARNING_INTERVAL_MS = 10_000;
const MAX_PROCESS_CONCURRENCY = 16;
const MAX_CONTAINER_CONCURRENCY = 128;
const MAX_CACHE_BYTES = 1024 * 1024 * 1024;
const MAX_WEB_GIT_CONCURRENCY = 2;
const WEB_GIT_CONCURRENCY_SHARE = 0.25;
const WEB_GIT_CACHE_SHARE = 0.2;
const CONTAINER_PERMIT_RETRY_MS = 20;
const CONTAINER_PERMIT_MUTEX_STALE_MS = 5_000;
const CONTAINER_PERMIT_REAP_STALE_MS = 10_000;
const CONTAINER_PERMIT_RELEASE_BACKOFF_MAX_MS = 50;
const WORKSPACE_GIT_FAILURE_LINE_MAX_CHARS = 300;
const HTTP_URL_CREDENTIALS_PATTERN = /(https?:\/\/)[^\s<>/]*@/gi;
const HTTP_URL_PATTERN = /https?:\/\/[^\s"'<>]+/gi;

function redactWorkspaceGitFailureLine(input: string): string {
  const withoutUrlCredentials = input
    .replace(HTTP_URL_CREDENTIALS_PATTERN, "$1")
    .replace(HTTP_URL_PATTERN, (candidate) => {
      try {
        const url = new URL(candidate);
        url.username = "";
        url.password = "";
        return url.toString();
      } catch {
        return candidate;
      }
    });
  return [...redactSensitiveText(withoutUrlCredentials)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim()]
    .slice(0, WORKSPACE_GIT_FAILURE_LINE_MAX_CHARS)
    .join("");
}

function contextualizeWorkspaceGitFailure(
  error: WorkspaceGitScanError,
  operation: string,
): WorkspaceGitScanError {
  if (error.code !== WORKSPACE_GIT_SCAN_ERROR_CODES.failed) return error;
  const currentDetails = error.details && typeof error.details === "object" && !Array.isArray(error.details)
    ? error.details as Record<string, unknown>
    : {};
  error.details = { ...currentDetails, operation };
  try {
    const exit = typeof currentDetails.exitCode === "number" && Number.isInteger(currentDetails.exitCode)
      ? `exit ${currentDetails.exitCode}`
      : typeof currentDetails.signal === "string" && currentDetails.signal.length > 0
        ? `signal ${currentDetails.signal}`
        : null;
    if (!exit || typeof currentDetails.stderr !== "string") return error;
    const lines = currentDetails.stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const errorLine = lines.find((line) => /^(?:fatal|error):/i.test(line)) ?? lines[0];
    if (!errorLine) return error;
    const safeLine = redactWorkspaceGitFailureLine(errorLine);
    if (!safeLine) return error;
    error.message = `Workspace Git scan failed (${operation}, ${exit}): ${safeLine}`;
  } catch {
    return error;
  }
  return error;
}

interface ContainerGitPermitLease {
  slotPath: string;
  token: string;
  expiresAt: number;
}

interface ContainerGitPermitRecord {
  pid: number;
  hostHash: string;
  token: string;
  expiresAt: number;
  childProcessGroupId: number | null;
  childStartedAt: string | null;
  killSignaledAt?: number;
}

interface ContainerPermitMutexRecord {
  pid: number;
  hostHash: string;
  token: string;
  expiresAt: number;
}

function isLocalProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  if (process.platform === "win32") return isLocalProcessAlive(pgid);
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function signalProcessGroup(pgid: number, signal: NodeJS.Signals): "signaled" | "gone" | "eperm" {
  try {
    process.kill(process.platform === "win32" ? pgid : -pgid, signal);
    return "signaled";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ESRCH") return "gone";
    if (code === "EPERM") return "eperm";
    return "gone";
  }
}

async function writeFileAtomic(targetPath: string, payload: string): Promise<void> {
  const tmpPath = `${targetPath}.tmp.${randomUUID()}`;
  await fs.writeFile(tmpPath, payload, { encoding: "utf8" });
  try {
    await fs.rename(tmpPath, targetPath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

function resolveDefaultContainerPermitDir(env: NodeJS.ProcessEnv): string {
  const explicit = env.PAPERCLIP_CONTAINER_GIT_PERMIT_DIR?.trim();
  if (explicit) return explicit;
  const home = env.PAPERCLIP_HOME?.trim();
  if (home) return path.join(home, "locks", "workspace-git-permits");
  const instanceId = env.PAPERCLIP_INSTANCE_ID?.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(
    os.tmpdir(),
    instanceId ? `paperclip-workspace-git-permits-${instanceId}` : "paperclip-workspace-git-permits",
  );
}

function parseContainerPermitRecord(raw: string): ContainerGitPermitRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ContainerGitPermitRecord>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0 &&
      typeof parsed.expiresAt === "number" &&
      Number.isFinite(parsed.expiresAt)
    ) {
      const childProcessGroupId =
        typeof parsed.childProcessGroupId === "number" &&
        Number.isInteger(parsed.childProcessGroupId) &&
        parsed.childProcessGroupId > 0
          ? parsed.childProcessGroupId
          : null;
      return {
        pid: parsed.pid,
        hostHash: typeof parsed.hostHash === "string" ? parsed.hostHash : "",
        token: parsed.token,
        expiresAt: parsed.expiresAt,
        childProcessGroupId,
        childStartedAt: typeof parsed.childStartedAt === "string" ? parsed.childStartedAt : null,
        ...(typeof parsed.killSignaledAt === "number" && Number.isFinite(parsed.killSignaledAt)
          ? { killSignaledAt: parsed.killSignaledAt }
          : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function parseContainerPermitMutexRecord(raw: string): ContainerPermitMutexRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ContainerPermitMutexRecord>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.hostHash === "string" &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0 &&
      typeof parsed.expiresAt === "number" &&
      Number.isFinite(parsed.expiresAt)
    ) {
      return { pid: parsed.pid, hostHash: parsed.hostHash, token: parsed.token, expiresAt: parsed.expiresAt };
    }
    return null;
  } catch {
    return null;
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value!)));
}

function envInteger(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return clampInteger(parsed, fallback, min, max);
}

function parseProcessRole(env: NodeJS.ProcessEnv): WorkspaceGitProcessRole {
  const raw = env.PAPERCLIP_PROCESS_ROLE?.trim().toLowerCase();
  if (raw === "web" || raw === "worker" || raw === "all") return raw;
  return "all";
}

function envOptionalPositiveInteger(
  env: NodeJS.ProcessEnv,
  key: string,
  max: number,
): number | undefined {
  const raw = env[key]?.trim();
  if (!raw || !/^[1-9]\d*$/.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) return undefined;
  return Math.min(max, parsed);
}

function envOptionalNonNegativeInteger(
  env: NodeJS.ProcessEnv,
  key: string,
  max: number,
): number | undefined {
  const raw = env[key]?.trim();
  if (!raw || !/^(?:0|[1-9]\d*)$/.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) return undefined;
  return Math.min(max, parsed);
}

function resolveContainerGitConcurrency(
  role: WorkspaceGitProcessRole,
  webCount: number,
  workerCount: number,
  containerMaxConcurrent: number,
): number {
  if (role === "all") {
    return clampInteger(Math.floor(containerMaxConcurrent / workerCount), 1, 1, MAX_PROCESS_CONCURRENCY);
  }
  const totalProcesses = webCount + workerCount;
  if (containerMaxConcurrent < totalProcesses) return 1;
  const maxWebTotal = containerMaxConcurrent - workerCount;
  const targetWebTotal = Math.min(
    webCount * MAX_WEB_GIT_CONCURRENCY,
    Math.max(webCount, Math.floor(containerMaxConcurrent * WEB_GIT_CONCURRENCY_SHARE)),
  );
  const boundedWebTotal = Math.min(targetWebTotal, maxWebTotal);
  const webPerProcess = clampInteger(Math.floor(boundedWebTotal / webCount), 1, 1, MAX_WEB_GIT_CONCURRENCY);
  if (role === "web") return webPerProcess;
  const remainingForWorkers = containerMaxConcurrent - webPerProcess * webCount;
  return clampInteger(Math.floor(remainingForWorkers / workerCount), 1, 1, MAX_PROCESS_CONCURRENCY);
}

function resolveContainerGitCacheMaxBytes(
  role: WorkspaceGitProcessRole,
  webCount: number,
  workerCount: number,
  containerCacheMaxBytes: number,
): number {
  if (containerCacheMaxBytes <= 0) return 0;
  if (role === "all") {
    return Math.floor(containerCacheMaxBytes / workerCount);
  }
  const webTotalBytes = Math.floor(containerCacheMaxBytes * WEB_GIT_CACHE_SHARE);
  const webPerProcessBytes = Math.floor(webTotalBytes / webCount);
  if (role === "web") return webPerProcessBytes;
  const remainingForWorkers = containerCacheMaxBytes - webPerProcessBytes * webCount;
  return Math.floor(remainingForWorkers / workerCount);
}

export function workspaceGitSchedulerOptionsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Required<Pick<
  WorkspaceGitOperationSchedulerOptions,
  "concurrency" | "queueCapacity" | "timeoutMs" | "defaultCacheTtlMs" | "maxCacheBytes"
>> & Pick<WorkspaceGitOperationSchedulerOptions, "containerConcurrencyCap" | "containerPermitDir"> {
  const role = parseProcessRole(env);
  const workerCount = envOptionalPositiveInteger(env, "PAPERCLIP_WORKER_COUNT", 1_024) ?? 1;
  const webCount = envOptionalPositiveInteger(env, "PAPERCLIP_WEB_COUNT", 1_024) ?? 1;
  const isSplit = role !== "all" || workerCount > 1;
  const containerMaxConcurrent = envOptionalPositiveInteger(
    env,
    "PAPERCLIP_CONTAINER_GIT_MAX_CONCURRENT",
    MAX_CONTAINER_CONCURRENCY,
  );
  const containerCacheMaxBytes = envOptionalNonNegativeInteger(
    env,
    "PAPERCLIP_CONTAINER_GIT_CACHE_MAX_BYTES",
    MAX_CACHE_BYTES,
  );
  const explicitProcessConcurrency = envOptionalPositiveInteger(
    env,
    "PAPERCLIP_WORKSPACE_GIT_SCAN_CONCURRENCY",
    MAX_PROCESS_CONCURRENCY,
  );

  const effectiveContainerMaxConcurrent = containerMaxConcurrent ?? DEFAULT_CONCURRENCY;
  const totalProcesses = role === "all" ? workerCount : webCount + workerCount;
  const needsSharedContainerCap =
    explicitProcessConcurrency === undefined &&
    isSplit &&
    effectiveContainerMaxConcurrent < totalProcesses;

  const concurrency = explicitProcessConcurrency !== undefined
    ? explicitProcessConcurrency
    : isSplit
      ? resolveContainerGitConcurrency(role, webCount, workerCount, effectiveContainerMaxConcurrent)
      : clampInteger(containerMaxConcurrent, DEFAULT_CONCURRENCY, 1, MAX_PROCESS_CONCURRENCY);

  const maxCacheBytes = isSplit
    ? resolveContainerGitCacheMaxBytes(role, webCount, workerCount, containerCacheMaxBytes ?? DEFAULT_CACHE_BYTES)
    : clampInteger(containerCacheMaxBytes, DEFAULT_CACHE_BYTES, 0, MAX_CACHE_BYTES);

  return {
    concurrency,
    queueCapacity: envInteger(env, "PAPERCLIP_WORKSPACE_GIT_SCAN_QUEUE_CAPACITY", DEFAULT_QUEUE_CAPACITY, 0, 1_024),
    timeoutMs: envInteger(env, "PAPERCLIP_WORKSPACE_GIT_SCAN_TIMEOUT_MS", DEFAULT_TIMEOUT_MS, 100, 120_000),
    defaultCacheTtlMs: envInteger(env, "PAPERCLIP_WORKSPACE_GIT_SCAN_CACHE_TTL_MS", DEFAULT_CACHE_TTL_MS, 0, 60_000),
    maxCacheBytes,
    ...(needsSharedContainerCap
      ? {
          containerConcurrencyCap: effectiveContainerMaxConcurrent,
          containerPermitDir: resolveDefaultContainerPermitDir(env),
        }
      : {}),
  };
}

function workspaceIdentity(canonicalWorkspacePath: string): string {
  return createHash("sha256").update(canonicalWorkspacePath).digest("hex").slice(0, 16);
}

function scanKey(input: {
  canonicalWorkspacePath: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
}): string {
  // These variables can change status semantics. Hash values so neither keys nor
  // telemetry expose credentials or private config contents.
  const effectiveEnv = input.env ?? process.env;
  const semanticEnv = [
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
    "GIT_DIR",
    "GIT_INDEX_FILE",
    "GIT_OPTIONAL_LOCKS",
    "GIT_WORK_TREE",
  ].map((key) => [key, effectiveEnv[key] ?? null]);
  return createHash("sha256")
    .update(JSON.stringify({
      workspacePath: input.canonicalWorkspacePath,
      args: input.args,
      semanticEnv,
      timeoutMs: input.timeoutMs,
      maxStdoutBytes: input.maxStdoutBytes,
      maxStderrBytes: input.maxStderrBytes,
    }))
    .digest("hex");
}

function abortError(workspaceHash: string): WorkspaceGitScanError {
  return new WorkspaceGitScanError(
    WORKSPACE_GIT_SCAN_ERROR_CODES.cancelled,
    "Workspace Git scan was cancelled",
    { workspaceHash },
  );
}

function createSpawnRunner(input: { gitBinary: string; gitArgsPrefix: readonly string[] }): WorkspaceGitRunner {
  return async (runInput) => {
    try {
      return await runWorkspaceGitProcess({
        ...runInput,
        ...input,
        cwd: runInput.canonicalWorkspacePath,
        onSpawn: runInput.onProcessGroupId,
      });
    } catch (error) {
      if (findTemporaryRepositoryError(error)) throw error;
      const candidate = error as { code?: WorkspaceGitScanErrorCode; details?: Record<string, unknown> };
      throw new WorkspaceGitScanError(
        candidate.code && Object.values(WORKSPACE_GIT_SCAN_ERROR_CODES).includes(candidate.code)
          ? candidate.code : WORKSPACE_GIT_SCAN_ERROR_CODES.failed,
        error instanceof Error ? error.message : "Workspace Git scan failed",
        { ...candidate.details, workspaceHash: workspaceIdentity(runInput.canonicalWorkspacePath) },
      );
    }
  };
}

export class WorkspaceGitOperationScheduler {
  private readonly concurrency: number;
  private readonly containerConcurrencyCap: number | null;
  private readonly containerPermitDir: string;
  private readonly queueCapacity: number;
  private readonly timeoutMs: number;
  private readonly killGraceMs: number;
  private readonly defaultCacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly maxCacheBytes: number;
  private readonly maxStdoutBytes: number;
  private readonly maxStderrBytes: number;
  private readonly warningIntervalMs: number;
  private readonly runner: WorkspaceGitRunner;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, PendingScan>();
  private readonly queue: PendingScan[] = [];
  private readonly cache = new Map<string, CacheEntry>();
  private readonly lastServedByFairnessKey = new Map<string, number>();
  private readonly warningBuckets = new Map<string, WarningBucket>();
  private cacheBytes = 0;
  private activeCount = 0;
  private serviceSequence = 0;
  private readonly totals = {
    started: 0,
    succeeded: 0,
    failed: 0,
    timedOut: 0,
    cancelled: 0,
    saturated: 0,
    cacheHits: 0,
    singleFlightJoins: 0,
  };

  constructor(options: WorkspaceGitOperationSchedulerOptions = {}) {
    this.containerConcurrencyCap = options.containerConcurrencyCap === undefined
      ? null
      : clampInteger(options.containerConcurrencyCap, 1, 1, MAX_CONTAINER_CONCURRENCY);
    const localConcurrency = clampInteger(options.concurrency, DEFAULT_CONCURRENCY, 1, 16);
    this.concurrency = this.containerConcurrencyCap === null
      ? localConcurrency
      : Math.min(localConcurrency, this.containerConcurrencyCap);
    this.containerPermitDir = options.containerPermitDir?.trim() || resolveDefaultContainerPermitDir(process.env);
    this.queueCapacity = clampInteger(options.queueCapacity, DEFAULT_QUEUE_CAPACITY, 0, 1_024);
    this.timeoutMs = clampInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1, 120_000);
    this.killGraceMs = clampInteger(options.killGraceMs, DEFAULT_KILL_GRACE_MS, 1, 10_000);
    this.defaultCacheTtlMs = clampInteger(options.defaultCacheTtlMs, DEFAULT_CACHE_TTL_MS, 0, 60_000);
    this.maxCacheEntries = clampInteger(options.maxCacheEntries, DEFAULT_CACHE_ENTRIES, 0, 10_000);
    this.maxCacheBytes = clampInteger(options.maxCacheBytes, DEFAULT_CACHE_BYTES, 0, 1024 * 1024 * 1024);
    this.maxStdoutBytes = clampInteger(options.maxStdoutBytes, DEFAULT_OUTPUT_BYTES, 1, 128 * 1024 * 1024);
    this.maxStderrBytes = clampInteger(options.maxStderrBytes, DEFAULT_OUTPUT_BYTES, 1, 128 * 1024 * 1024);
    this.warningIntervalMs = clampInteger(options.warningIntervalMs, DEFAULT_WARNING_INTERVAL_MS, 1, 60 * 60_000);
    this.now = options.now ?? Date.now;
    this.runner = options.runner ?? createSpawnRunner({
      gitBinary: options.gitBinary ?? "git",
      gitArgsPrefix: options.gitArgsPrefix ?? [],
    });
  }

  snapshot(): WorkspaceGitSchedulerSnapshot {
    this.pruneExpiredCache();
    return {
      activeCount: this.activeCount,
      queuedCount: this.queue.length,
      inFlightCount: this.inFlight.size,
      cacheEntryCount: this.cache.size,
      cacheBytes: this.cacheBytes,
      limits: {
        concurrency: this.concurrency,
        containerConcurrencyCap: this.containerConcurrencyCap,
        queueCapacity: this.queueCapacity,
        maxCacheEntries: this.maxCacheEntries,
        maxCacheBytes: this.maxCacheBytes,
      },
      totals: { ...this.totals },
    };
  }

  async run(input: WorkspaceGitScanInput): Promise<WorkspaceGitScanResult> {
    if (input.signal?.aborted) throw abortError("unresolved");
    let canonicalWorkspacePath: string;
    try {
      canonicalWorkspacePath = await fs.realpath(input.workspacePath);
    } catch (error) {
      throw new WorkspaceGitScanError(
        WORKSPACE_GIT_SCAN_ERROR_CODES.failed,
        "Workspace Git scan path is unavailable",
        { cause: error instanceof Error ? error.message : String(error) },
      );
    }
    if (input.signal?.aborted) throw abortError(workspaceIdentity(canonicalWorkspacePath));

    const workspaceHash = workspaceIdentity(canonicalWorkspacePath);
    const timeoutMs = clampInteger(input.timeoutMs, this.timeoutMs, 1, input.onStdout ? 86_400_000 : 120_000);
    const maxStdoutBytes = clampInteger(input.maxStdoutBytes, this.maxStdoutBytes, 1, 128 * 1024 * 1024);
    const maxStderrBytes = clampInteger(input.maxStderrBytes, this.maxStderrBytes, 1, 128 * 1024 * 1024);
    const key = input.onStdout ? `stream:${randomUUID()}` : scanKey({
      canonicalWorkspacePath,
      args: input.args,
      env: input.env,
      timeoutMs,
      maxStdoutBytes,
      maxStderrBytes,
    });
    const inFlightKey = input.bypassSingleFlight ? `${key}#fresh:${randomUUID()}` : key;
    const cacheTtlMs = input.onStdout || input.bypassSingleFlight
      ? 0
      : clampInteger(input.cacheTtlMs, this.defaultCacheTtlMs, 0, 60_000);
    // A correctness-sensitive caller that explicitly disables caching must not
    // consume a result populated earlier by the file browser.
    const cached = cacheTtlMs > 0 ? this.readCache(key) : null;
    if (cached) {
      this.totals.cacheHits += 1;
      logger.debug({
        event: "workspace_git_scan",
        operation: input.operation,
        workspaceHash,
        cacheHit: true,
        singleFlightJoined: false,
        activeCount: this.activeCount,
        queuedCount: this.queue.length,
        cacheHitCount: this.totals.cacheHits,
      }, "workspace Git scan cache hit");
      return {
        stdout: cached.stdout,
        stderr: cached.stderr,
        canonicalWorkspacePath,
        workspaceHash,
        cacheHit: true,
        singleFlightJoined: false,
      };
    }

    const existing = this.inFlight.get(inFlightKey);
    if (existing) {
      existing.joinCount += 1;
      this.totals.singleFlightJoins += 1;
      return this.addWaiter(existing, input.signal, true);
    }

    if (this.activeCount >= this.concurrency && this.queue.length >= this.queueCapacity) {
      this.totals.saturated += 1;
      this.warnRateLimited("saturated", {
        event: "workspace_git_scan",
        operation: input.operation,
        workspaceHash,
        outcome: "saturated",
        activeCount: this.activeCount,
        queuedCount: this.queue.length,
        saturationCount: this.totals.saturated,
      }, "workspace Git scan queue saturated");
      throw new WorkspaceGitScanError(
        WORKSPACE_GIT_SCAN_ERROR_CODES.saturated,
        "Changed files are temporarily unavailable because the Git scan queue is full",
        {
          workspaceHash,
          activeCount: this.activeCount,
          queuedCount: this.queue.length,
          retryAfterSeconds: 1,
        },
      );
    }

    const fairnessKeys = Array.from(new Set([
      `repository:${workspaceHash}`,
      ...(input.fairnessKeys ?? []).filter(Boolean),
    ])).sort();
    const scan: PendingScan = {
      key: inFlightKey,
      operation: input.operation,
      canonicalWorkspacePath,
      workspaceHash,
      args: [...input.args],
      fairnessKeys,
      env: input.env,
      onStdout: input.onStdout,
      timeoutMs,
      maxStdoutBytes,
      maxStderrBytes,
      cacheTtlMs,
      enqueuedAt: this.now(),
      state: "queued",
      controller: new AbortController(),
      waiters: new Map(),
      joinCount: 0,
    };
    this.inFlight.set(inFlightKey, scan);
    this.queue.push(scan);
    const promise = this.addWaiter(scan, input.signal, false);
    this.drain();
    return promise;
  }

  private addWaiter(
    scan: PendingScan,
    signal: AbortSignal | undefined,
    joined: boolean,
  ): Promise<WorkspaceGitScanResult> {
    if (signal?.aborted) return Promise.reject(abortError(scan.workspaceHash));
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        id: Symbol("workspace-git-waiter"),
        signal,
        resolve,
        reject,
        joined,
      };
      if (signal) {
        waiter.onAbort = () => {
          if (scan.onStdout && scan.state === "running") {
            // The caller owns the sink storage. Do not release it until the
            // child and its last pending write settle.
            scan.controller.abort();
          } else {
            this.removeWaiter(scan, waiter);
            reject(abortError(scan.workspaceHash));
          }
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      scan.waiters.set(waiter.id, waiter);
    });
  }

  private removeWaiter(scan: PendingScan, waiter: Waiter): void {
    if (!scan.waiters.delete(waiter.id)) return;
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
    if (scan.waiters.size > 0) return;

    if (scan.state === "queued") {
      const index = this.queue.indexOf(scan);
      if (index >= 0) this.queue.splice(index, 1);
      this.inFlight.delete(scan.key);
      this.totals.cancelled += 1;
      logger.debug({
        event: "workspace_git_scan",
        operation: scan.operation,
        workspaceHash: scan.workspaceHash,
        outcome: "cancelled_before_start",
        activeCount: this.activeCount,
        queuedCount: this.queue.length,
      }, "queued workspace Git scan cancelled");
      this.drain();
      this.pruneFairnessState();
      return;
    }
    // Detach the doomed single-flight entry immediately. A new caller arriving
    // while the child is terminating may enqueue a fresh scan instead of
    // joining an already-aborted promise; the active slot remains occupied
    // until the child actually closes.
    if (this.inFlight.get(scan.key) === scan) this.inFlight.delete(scan.key);
    scan.controller.abort();
  }

  private drain(): void {
    while (this.activeCount < this.concurrency && this.queue.length > 0) {
      const index = this.nextFairQueueIndex();
      const scan = this.queue.splice(index, 1)[0]!;
      if (scan.waiters.size === 0) {
        this.inFlight.delete(scan.key);
        continue;
      }
      this.start(scan);
    }
  }

  private nextFairQueueIndex(): number {
    let selectedIndex = 0;
    let selectedScore = Number.POSITIVE_INFINITY;
    let selectedEnqueuedAt = Number.POSITIVE_INFINITY;
    for (let index = 0; index < this.queue.length; index += 1) {
      const scan = this.queue[index]!;
      // Average recency across every dimension so a common repository/company
      // key cannot mask a fresh actor or issue. Repeatedly changing only one
      // dimension therefore cannot jump ahead of a wholly unserved group.
      const score = scan.fairnessKeys.reduce(
        (total, key) => total + (this.lastServedByFairnessKey.get(key) ?? 0),
        0,
      ) / scan.fairnessKeys.length;
      if (score < selectedScore || (score === selectedScore && scan.enqueuedAt < selectedEnqueuedAt)) {
        selectedIndex = index;
        selectedScore = score;
        selectedEnqueuedAt = scan.enqueuedAt;
      }
    }
    return selectedIndex;
  }

  private start(scan: PendingScan): void {
    scan.state = "running";
    this.activeCount += 1;
    this.totals.started += 1;
    this.serviceSequence += 1;
    for (const key of scan.fairnessKeys) this.lastServedByFairnessKey.set(key, this.serviceSequence);
    const startedAt = this.now();
    const queueWaitMs = Math.max(0, startedAt - scan.enqueuedAt);

    void this.executeWithContainerPermit(scan, startedAt).then(
      (result) => this.finishSuccess(scan, result, queueWaitMs, startedAt),
      (error) => this.finishFailure(scan, error, queueWaitMs, startedAt),
    );
  }

  private async executeWithContainerPermit(
    scan: PendingScan,
    startedAt: number,
  ): Promise<WorkspaceGitRunnerResult> {
    const runWithTimeout = (timeoutMs: number, onProcessGroupId?: (pgid: number) => void) => this.runner({
      canonicalWorkspacePath: scan.canonicalWorkspacePath,
      args: scan.args,
      env: scan.env,
      onStdout: scan.onStdout,
      signal: scan.controller.signal,
      timeoutMs,
      killGraceMs: this.killGraceMs,
      maxStdoutBytes: scan.maxStdoutBytes,
      maxStderrBytes: scan.maxStderrBytes,
      onProcessGroupId,
    });
    if (this.containerConcurrencyCap === null) {
      return runWithTimeout(scan.timeoutMs);
    }
    const deadline = startedAt + scan.timeoutMs;
    const permitTtlMs = Math.max(scan.timeoutMs + this.killGraceMs + 10_000, 30_000);
    let lease: ContainerGitPermitLease | null = null;
    while (!lease) {
      if (scan.controller.signal.aborted) throw abortError(scan.workspaceHash);
      lease = await this.tryAcquireContainerPermit(permitTtlMs);
      if (lease) break;
      const remainingMs = deadline - this.now();
      if (remainingMs <= 0) {
        throw new WorkspaceGitScanError(
          WORKSPACE_GIT_SCAN_ERROR_CODES.timeout,
          "Workspace Git scan timed out waiting for a container concurrency permit",
          { workspaceHash: scan.workspaceHash, containerConcurrencyCap: this.containerConcurrencyCap },
        );
      }
      await sleepAbortable(Math.min(CONTAINER_PERMIT_RETRY_MS, remainingMs), scan.controller.signal);
    }
    let leaseReleased = false;
    const isLeaseReleased = () => leaseReleased;
    let pendingChildUpdate: Promise<void> = Promise.resolve();
    const onProcessGroupId = (pgid: number) => {
      pendingChildUpdate = pendingChildUpdate.then(async () => {
        if (leaseReleased) return;
        await this.updateContainerPermitChild(lease!, pgid, null, isLeaseReleased);
        if (leaseReleased) return;
        const startedAtMs = await observedProcessStartedAt(pgid);
        if (leaseReleased || startedAtMs === null) return;
        await this.updateContainerPermitChild(lease!, pgid, new Date(startedAtMs).toISOString(), isLeaseReleased);
      }).catch(() => {});
    };
    try {
      if (scan.controller.signal.aborted) throw abortError(scan.workspaceHash);
      const remainingTimeoutMs = deadline - this.now();
      if (remainingTimeoutMs <= 0) {
        throw new WorkspaceGitScanError(
          WORKSPACE_GIT_SCAN_ERROR_CODES.timeout,
          "Workspace Git scan timed out waiting for a container concurrency permit",
          { workspaceHash: scan.workspaceHash, containerConcurrencyCap: this.containerConcurrencyCap },
        );
      }
      return await runWithTimeout(remainingTimeoutMs, onProcessGroupId);
    } finally {
      leaseReleased = true;
      await pendingChildUpdate;
      await this.releaseContainerPermit(lease);
    }
  }

  private async tryAcquireContainerPermit(ttlMs: number): Promise<ContainerGitPermitLease | null> {
    const cap = this.containerConcurrencyCap;
    if (cap === null) return null;
    await fs.mkdir(this.containerPermitDir, { recursive: true });
    const token = randomUUID();
    const record: ContainerGitPermitRecord = {
      pid: process.pid,
      hostHash: currentProcessSpaceHash(),
      token,
      expiresAt: this.now() + ttlMs,
      childProcessGroupId: null,
      childStartedAt: null,
    };
    const payload = JSON.stringify(record);
    const startOffset = Math.floor(Math.random() * cap);
    for (let i = 0; i < cap; i += 1) {
      const slotPath = path.join(this.containerPermitDir, `slot-${(startOffset + i) % cap}.lock`);
      const outcome = await this.withSlotMutex(slotPath, async () => {
        const existing = await this.readPermitRecord(slotPath);
        if (existing === "missing" || await this.canReclaimPermitRecord(slotPath, existing)) {
          await writeFileAtomic(slotPath, payload);
          return true;
        }
        return false;
      });
      if (outcome.acquired && outcome.value) {
        return { slotPath, token, expiresAt: record.expiresAt };
      }
    }
    return null;
  }

  private async updateContainerPermitChild(
    lease: ContainerGitPermitLease,
    childProcessGroupId: number,
    childStartedAt: string | null,
    isReleased: () => boolean,
  ): Promise<void> {
    let delayMs = 10;
    while (!isReleased()) {
      const outcome = await this.withSlotMutex(lease.slotPath, async () => {
        if (isReleased()) return;
        const existing = await this.readPermitRecord(lease.slotPath);
        if (existing === "missing" || !existing || existing.token !== lease.token) return;
        const updated: ContainerGitPermitRecord = {
          ...existing,
          childProcessGroupId,
          childStartedAt: childStartedAt ?? existing.childStartedAt,
        };
        await writeFileAtomic(lease.slotPath, JSON.stringify(updated));
      });
      if (outcome.acquired || this.now() > lease.expiresAt) return;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(CONTAINER_PERMIT_RELEASE_BACKOFF_MAX_MS, delayMs + 10);
    }
  }

  private async releaseContainerPermit(lease: ContainerGitPermitLease): Promise<void> {
    let delayMs = 10;
    while (true) {
      const outcome = await this.withSlotMutex(lease.slotPath, async () => {
        const existing = await this.readPermitRecord(lease.slotPath);
        if (existing === "missing" || !existing || existing.token !== lease.token) return;
        await fs.unlink(lease.slotPath).catch(() => {});
      });
      if (outcome.acquired) return;
      const existing = await this.readPermitRecord(lease.slotPath);
      if (existing === "missing" || (existing && existing.token !== lease.token)) return;
      if (this.now() > lease.expiresAt) return;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(CONTAINER_PERMIT_RELEASE_BACKOFF_MAX_MS, delayMs + 10);
    }
  }

  private async readPermitRecord(slotPath: string): Promise<ContainerGitPermitRecord | "missing" | null> {
    try {
      const raw = await fs.readFile(slotPath, "utf8");
      return parseContainerPermitRecord(raw);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : null;
    }
  }

  private async canReclaimPermitRecord(
    slotPath: string,
    record: ContainerGitPermitRecord | null,
  ): Promise<boolean> {
    if (!record) {
      // Corrupt permit file written outside atomic rename; reclaim only after stale threshold.
      const stat = await fs.stat(slotPath).catch(() => null);
      return !stat || Date.now() - stat.mtimeMs > CONTAINER_PERMIT_MUTEX_STALE_MS;
    }
    if (!sameProcessSpace(record.hostHash)) {
      return this.now() > record.expiresAt;
    }
    const ownerAlive = isLocalProcessAlive(record.pid);
    if (ownerAlive) {
      if (this.now() <= record.expiresAt) return false;
      if (record.childProcessGroupId !== null && isProcessGroupAlive(record.childProcessGroupId)) {
        return false;
      }
      return true;
    }
    // Owner Node process is dead in this PID namespace. Before reclaiming,
    // prove any detached Git child process group is also gone (terminating
    // verified orphaned groups cleanly without ever signaling a recycled PID).
    const pgid = record.childProcessGroupId;
    if (pgid === null) return true;
    if (!isProcessGroupAlive(pgid)) return true;

    const leaderAlive = isLocalProcessAlive(pgid);
    let safeToSignal = !leaderAlive;
    if (leaderAlive) {
      const observedStartMs = await observedProcessStartedAt(pgid);
      if (
        record.childStartedAt !== null &&
        observedStartMs !== null &&
        processStartsDefinitelyDiffer(record.childStartedAt, new Date(observedStartMs))
      ) {
        // The PID was recycled by an unrelated process; never signal it.
        return true;
      }
      safeToSignal = record.childStartedAt !== null && observedStartMs !== null;
    }
    if (!safeToSignal) {
      // Cannot prove PID ownership; fail closed until permit expiry.
      return this.now() > record.expiresAt;
    }
    const now = this.now();
    if (record.killSignaledAt === undefined) {
      const sigResult = signalProcessGroup(pgid, "SIGTERM");
      if (sigResult === "gone") return true;
      if (sigResult === "eperm") return now > record.expiresAt;
      await writeFileAtomic(slotPath, JSON.stringify({ ...record, killSignaledAt: now }));
      return false;
    }
    if (now - record.killSignaledAt >= this.killGraceMs) {
      const sigResult = signalProcessGroup(pgid, "SIGKILL");
      if (sigResult === "gone") return true;
      if (sigResult === "eperm") return now > record.expiresAt;
    }
    return false;
  }

  private async withSlotMutex<T>(
    slotPath: string,
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const muPath = `${slotPath}.mu`;
    const muToken = randomUUID();
    const muPayload = JSON.stringify({
      pid: process.pid,
      hostHash: currentProcessSpaceHash(),
      token: muToken,
      expiresAt: Date.now() + CONTAINER_PERMIT_MUTEX_STALE_MS,
    });
    if (!(await this.tryCreateFileExclusive(muPath, muPayload))) {
      await this.reapAbandonedMutex(muPath);
      if (!(await this.tryCreateFileExclusive(muPath, muPayload))) {
        return { acquired: false };
      }
    }
    try {
      return { acquired: true, value: await fn() };
    } finally {
      await this.releaseOwnedMutexFile(muPath, muToken);
    }
  }

  private async tryCreateFileExclusive(filePath: string, payload: string): Promise<boolean> {
    try {
      await fs.writeFile(filePath, payload, { flag: "wx", encoding: "utf8" });
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      if (code === "ENOENT") {
        await fs.mkdir(this.containerPermitDir, { recursive: true });
        try {
          await fs.writeFile(filePath, payload, { flag: "wx", encoding: "utf8" });
          return true;
        } catch (retryError) {
          if ((retryError as NodeJS.ErrnoException).code === "EEXIST") return false;
          throw retryError;
        }
      }
      throw error;
    }
  }

  private async releaseOwnedMutexFile(muPath: string, token: string): Promise<void> {
    try {
      const raw = await fs.readFile(muPath, "utf8");
      const record = parseContainerPermitMutexRecord(raw);
      if (!record || record.token !== token) return;
      await fs.unlink(muPath);
    } catch {
      // Mutex already removed.
    }
  }

  private async reapAbandonedMutex(muPath: string): Promise<void> {
    const candidate = await this.inspectMutexForReap(muPath);
    if (!candidate) return;
    const reapPath = `${muPath}.reap`;
    try {
      await fs.writeFile(reapPath, String(process.pid), { flag: "wx", encoding: "utf8" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        const stat = await fs.stat(reapPath).catch(() => null);
        if (stat && Date.now() - stat.mtimeMs > CONTAINER_PERMIT_REAP_STALE_MS) {
          await fs.unlink(reapPath).catch(() => {});
        }
      }
      return;
    }
    try {
      const current = await this.inspectMutexForReap(muPath);
      if (current && current.token === candidate.token) {
        await fs.unlink(muPath).catch(() => {});
      }
    } finally {
      await fs.unlink(reapPath).catch(() => {});
    }
  }

  private async inspectMutexForReap(muPath: string): Promise<{ token: string | null } | null> {
    let raw: string;
    try {
      raw = await fs.readFile(muPath, "utf8");
    } catch {
      return null;
    }
    const stat = await fs.stat(muPath).catch(() => null);
    if (!stat) return null;
    const record = parseContainerPermitMutexRecord(raw);
    if (record) {
      const ownerDead = sameProcessSpace(record.hostHash) && !isLocalProcessAlive(record.pid);
      if (ownerDead || Date.now() > record.expiresAt) {
        return { token: record.token };
      }
      return null;
    }
    return Date.now() - stat.mtimeMs > CONTAINER_PERMIT_MUTEX_STALE_MS ? { token: null } : null;
  }

  private finishSuccess(
    scan: PendingScan,
    result: WorkspaceGitRunnerResult,
    queueWaitMs: number,
    startedAt: number,
  ): void {
    this.totals.succeeded += 1;
    if (scan.cacheTtlMs > 0) this.writeCache(scan.key, scan, result);
    const responseBase = {
      stdout: result.stdout,
      stderr: result.stderr,
      canonicalWorkspacePath: scan.canonicalWorkspacePath,
      workspaceHash: scan.workspaceHash,
      cacheHit: false,
    };
    for (const waiter of scan.waiters.values()) {
      this.detachWaiter(waiter);
      waiter.resolve({ ...responseBase, singleFlightJoined: waiter.joined });
    }
    logger.info({
      event: "workspace_git_scan",
      operation: scan.operation,
      workspaceHash: scan.workspaceHash,
      outcome: "success",
      queueWaitMs,
      executionMs: Math.max(0, this.now() - startedAt),
      activeCount: this.activeCount,
      queuedCount: this.queue.length,
      cacheHit: false,
      singleFlightJoinCount: scan.joinCount,
      exitOutcome: "zero",
    }, "workspace Git scan completed");
    this.release(scan);
  }

  private finishFailure(
    scan: PendingScan,
    error: unknown,
    queueWaitMs: number,
    startedAt: number,
  ): void {
    const normalized = isWorkspaceGitScanError(error)
      ? error
      : new WorkspaceGitScanError(
          WORKSPACE_GIT_SCAN_ERROR_CODES.failed,
          "Workspace Git scan failed",
          { cause: error instanceof Error ? error.message : String(error), workspaceHash: scan.workspaceHash },
        );
    contextualizeWorkspaceGitFailure(normalized, scan.operation);
    if (normalized.code === WORKSPACE_GIT_SCAN_ERROR_CODES.timeout) {
      this.totals.timedOut += 1;
      this.warnRateLimited("timeout", {
        event: "workspace_git_scan",
        operation: scan.operation,
        workspaceHash: scan.workspaceHash,
        outcome: "timeout",
        queueWaitMs,
        executionMs: Math.max(0, this.now() - startedAt),
        activeCount: this.activeCount,
        queuedCount: this.queue.length,
        timeoutCount: this.totals.timedOut,
      }, "workspace Git scan timed out");
    } else if (normalized.code === WORKSPACE_GIT_SCAN_ERROR_CODES.cancelled) {
      this.totals.cancelled += 1;
    } else {
      this.totals.failed += 1;
    }
    for (const waiter of scan.waiters.values()) {
      this.detachWaiter(waiter);
      waiter.reject(findTemporaryRepositoryError(error) ? error : normalized);
    }
    logger.info({
      event: "workspace_git_scan",
      operation: scan.operation,
      workspaceHash: scan.workspaceHash,
      outcome: normalized.code,
      queueWaitMs,
      executionMs: Math.max(0, this.now() - startedAt),
      activeCount: this.activeCount,
      queuedCount: this.queue.length,
      cacheHit: false,
      singleFlightJoinCount: scan.joinCount,
      exitOutcome: normalized.code,
    }, "workspace Git scan finished without a result");
    this.release(scan);
  }

  private detachWaiter(waiter: Waiter): void {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
  }

  private release(scan: PendingScan): void {
    scan.waiters.clear();
    if (this.inFlight.get(scan.key) === scan) this.inFlight.delete(scan.key);
    this.activeCount = Math.max(0, this.activeCount - 1);
    this.drain();
    this.pruneFairnessState();
  }

  private pruneFairnessState(): void {
    if (this.lastServedByFairnessKey.size === 0) return;
    const liveKeys = new Set<string>();
    for (const scan of this.inFlight.values()) {
      for (const key of scan.fairnessKeys) liveKeys.add(key);
    }
    for (const key of this.lastServedByFairnessKey.keys()) {
      if (!liveKeys.has(key)) this.lastServedByFairnessKey.delete(key);
    }
  }

  private readCache(key: string): CacheEntry | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.deleteCacheEntry(key, entry);
      return null;
    }
    // LRU touch.
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  private writeCache(key: string, scan: PendingScan, result: WorkspaceGitRunnerResult): void {
    if (this.maxCacheEntries === 0 || this.maxCacheBytes === 0) return;
    const bytes = Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr);
    if (bytes > this.maxCacheBytes) return;
    const existing = this.cache.get(key);
    if (existing) this.deleteCacheEntry(key, existing);
    const entry: CacheEntry = {
      ...result,
      canonicalWorkspacePath: scan.canonicalWorkspacePath,
      workspaceHash: scan.workspaceHash,
      expiresAt: this.now() + scan.cacheTtlMs,
      bytes,
    };
    this.cache.set(key, entry);
    this.cacheBytes += bytes;
    while (this.cache.size > this.maxCacheEntries || this.cacheBytes > this.maxCacheBytes) {
      const oldest = this.cache.entries().next().value as [string, CacheEntry] | undefined;
      if (!oldest) break;
      this.deleteCacheEntry(oldest[0], oldest[1]);
    }
  }

  private deleteCacheEntry(key: string, entry: CacheEntry): void {
    if (!this.cache.delete(key)) return;
    this.cacheBytes = Math.max(0, this.cacheBytes - entry.bytes);
  }

  private pruneExpiredCache(): void {
    const now = this.now();
    for (const [key, entry] of this.cache) {
      if (entry.expiresAt <= now) this.deleteCacheEntry(key, entry);
    }
  }

  private warnRateLimited(
    key: string,
    fields: Record<string, unknown>,
    message: string,
  ): void {
    const now = this.now();
    const bucket = this.warningBuckets.get(key);
    if (bucket && now - bucket.lastLoggedAt < this.warningIntervalMs) {
      bucket.suppressed += 1;
      return;
    }
    const suppressedSinceLastWarning = bucket?.suppressed ?? 0;
    this.warningBuckets.set(key, { lastLoggedAt: now, suppressed: 0 });
    logger.warn({ ...fields, suppressedSinceLastWarning }, message);
  }
}

export function createWorkspaceGitOperationScheduler(
  options: WorkspaceGitOperationSchedulerOptions = {},
): WorkspaceGitOperationScheduler {
  return new WorkspaceGitOperationScheduler(options);
}

const envOptions = workspaceGitSchedulerOptionsFromEnv();
export const workspaceGitOperationScheduler = createWorkspaceGitOperationScheduler(envOptions);

setExpensiveWorkspaceGitExecutor(async (input) => {
  const result = await workspaceGitOperationScheduler.run({
    workspacePath: input.localDir,
    args: input.args,
    operation: input.operation,
    cacheTtlMs: 0,
    timeoutMs: input.timeout,
    maxStdoutBytes: input.maxBuffer,
    maxStderrBytes: input.maxBuffer,
    // Absent for the anchor workspace's own reads (they inherit the process
    // environment, a directory this process already controls). A
    // referenced-project scan sets this to its hardened environment, so the
    // hardening survives the hop through this shared scheduler.
    env: input.env,
    onStdout: input.onStdout,
    signal: input.signal,
  });
  return { stdout: result.stdout, stderr: result.stderr };
});

export function getWorkspaceGitOperationSchedulerSnapshot(): WorkspaceGitSchedulerSnapshot {
  return workspaceGitOperationScheduler.snapshot();
}
