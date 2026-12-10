import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Db } from "@paperclipai/db";
import {
  DEFAULT_COMPUTER_FILE_UPLOAD_MAX_BYTES,
  type CommitComputerFileUploadResponse,
  type ComputerFileUploadContentEncoding,
  type ComputerFileUploadTarget,
  type CreateComputerFileUploadSessionInput,
  type CreateComputerFileUploadSessionResponse,
  type Environment,
} from "@paperclipai/shared";
import {
  badRequest,
  conflict,
  forbidden,
  HttpError,
  notFound,
  payloadTooLarge,
  tooManyRequests,
  unprocessable,
} from "../errors.js";
import { logger } from "../middleware/logger.js";
import type { StorageService } from "../storage/types.js";
import { environmentService } from "./environments.js";
import type { EnvironmentRuntimeService } from "./environment-runtime.js";
import { instanceSettingsService } from "./instance-settings.js";
import { pluginForAgentEnvironment } from "./plugin-environment-driver.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

const DEFAULT_SESSION_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ACTIVE_SESSIONS_PER_COMPANY = 16;
const PRESIGNED_GET_TTL_SECONDS = 10 * 60;
const COMPUTER_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const DOWNLOAD_GRANT_TTL_MS = 10 * 60 * 1000;
const STAGING_OBJECT_FILENAME = "payload.bin";
const REQUIRED_COMPUTER_WORKER_METHODS = [
  "environmentAcquireLease",
  "environmentExecute",
  "environmentReleaseLease",
] as const;

export function resolveComputerUploadMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PAPERCLIP_COMPUTER_UPLOAD_MAX_BYTES?.trim();
  if (!raw) return DEFAULT_COMPUTER_FILE_UPLOAD_MAX_BYTES;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return DEFAULT_COMPUTER_FILE_UPLOAD_MAX_BYTES;
  }
  return parsed;
}

/**
 * Strictly normalize a target remote path relative to the agent computer's `$HOME`.
 * Accepts `relative/path`, `./relative/path`, or `~/relative/path`.
 * Rejects absolute paths, `..` traversal, `~user/...`, backslashes, control chars,
 * URL schemes, and empty / home-root paths.
 */
export function normalizeComputerRemotePath(rawPath: string): string {
  if (typeof rawPath !== "string") {
    throw badRequest("remotePath must be a string", { code: "invalid_remote_path" });
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 4096) {
    throw badRequest("remotePath must be between 1 and 4096 characters", {
      code: "invalid_remote_path",
    });
  }
  if (/[\\\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw badRequest("remotePath contains disallowed characters", {
      code: "invalid_remote_path",
    });
  }
  if (/^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) {
    throw badRequest("remotePath must not be a URI", { code: "invalid_remote_path" });
  }
  if (trimmed.startsWith("/")) {
    throw badRequest("remotePath must be relative to $HOME; absolute paths are not allowed", {
      code: "invalid_remote_path",
    });
  }
  if (trimmed === "~" || (trimmed.startsWith("~") && !trimmed.startsWith("~/"))) {
    throw badRequest("remotePath must target a file inside $HOME", {
      code: "invalid_remote_path",
    });
  }

  let relative = trimmed.startsWith("~/") ? trimmed.slice(2) : trimmed;
  while (relative.startsWith("./")) {
    relative = relative.slice(2);
  }
  if (!relative || relative.endsWith("/")) {
    throw badRequest("remotePath must target a file inside $HOME", {
      code: "invalid_remote_path",
    });
  }

  const segments = relative.split("/");
  if (
    segments.length === 0 ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw badRequest("remotePath must not contain path traversal or empty segments", {
      code: "invalid_remote_path",
    });
  }

  return segments.join("/");
}

/**
 * Self-contained Node.js script executed inside the agent's Paperclip Computer.
 * Reads its JSON payload from stdin so short-lived presigned URLs or download
 * bearer tokens never appear in process arguments (`ps` / `/proc/pid/cmdline`).
 */
export const COMPUTER_FILE_INSTALL_SCRIPT = String.raw`
const fs = require("node:fs/promises");
const { createWriteStream } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const zlib = require("node:zlib");

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isWithin(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function ensureConfinedParentDirs(homeReal, segments) {
  let current = homeReal;
  for (const segment of segments) {
    const next = path.join(current, segment);
    let stat = null;
    try {
      stat = await fs.lstat(next);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        await fs.mkdir(next);
        stat = await fs.lstat(next);
      } else {
        throw err;
      }
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw makeError("PATH_TRAVERSAL", "Parent path component is not a real directory inside $HOME");
    }
    const nextReal = await fs.realpath(next);
    if (!isWithin(homeReal, nextReal)) {
      throw makeError("PATH_TRAVERSAL", "Parent directory resolves outside $HOME");
    }
    current = nextReal;
  }
  return current;
}

(async () => {
  const raw = await readStdin();
  const input = JSON.parse(raw);
  const homeReal = await fs.realpath(os.homedir());

  if (
    typeof input.remotePath !== "string" ||
    !input.remotePath ||
    input.remotePath.startsWith("/") ||
    /[\\\u0000-\u001f\u007f]/u.test(input.remotePath)
  ) {
    throw makeError("INVALID_PATH", "Invalid remotePath");
  }
  const segments = input.remotePath.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) {
    throw makeError("PATH_TRAVERSAL", "Path traversal is not allowed");
  }

  const parentSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1];
  const parentReal = await ensureConfinedParentDirs(homeReal, parentSegments);
  const targetPath = path.join(parentReal, fileName);
  if (!isWithin(homeReal, targetPath)) {
    throw makeError("PATH_TRAVERSAL", "Target path resolves outside $HOME");
  }

  let existing = null;
  try {
    existing = await fs.lstat(targetPath);
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  if (existing) {
    if (existing.isDirectory()) {
      throw makeError("TARGET_IS_DIRECTORY", "Target remotePath is a directory");
    }
    if (!input.overwrite) {
      throw makeError("TARGET_EXISTS", "Target file already exists and overwrite is false");
    }
  }

  const response = await fetch(input.downloadUrl, {
    method: "GET",
    headers: input.downloadHeaders || {},
  });
  if (!response.ok || !response.body) {
    throw makeError("DOWNLOAD_FAILED", "Failed to download staged object (HTTP " + response.status + ")");
  }

  const tempPath = path.join(parentReal, ".paperclip-upload-" + randomUUID() + ".tmp");
  const hash = createHash("sha256");
  let actualBytes = 0;
  const maxBytes = Number(input.maxBytes);
  const expectedSizeBytes = Number(input.expectedSizeBytes);

  const counterAndHasher = new Transform({
    transform(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      actualBytes += buf.length;
      if (actualBytes > maxBytes) {
        callback(makeError("SIZE_LIMIT_EXCEEDED", "File exceeds maximum allowed size"));
        return;
      }
      if (actualBytes > expectedSizeBytes) {
        callback(makeError("SIZE_MISMATCH", "File size exceeds declared sizeBytes"));
        return;
      }
      hash.update(buf);
      callback(null, buf);
    },
  });

  try {
    const sourceStream = Readable.fromWeb(response.body);
    const writeStream = createWriteStream(tempPath, { flags: "wx", mode: 0o600 });

    if (input.contentEncoding === "gzip") {
      try {
        await pipeline(sourceStream, zlib.createGunzip(), counterAndHasher, writeStream);
      } catch (err) {
        if (err && (err.code === "SIZE_LIMIT_EXCEEDED" || err.code === "SIZE_MISMATCH")) {
          throw err;
        }
        if (err && typeof err.code === "string" && err.code.startsWith("Z_")) {
          throw makeError("DECOMPRESS_FAILED", "Failed to decompress gzip stream: " + err.message);
        }
        throw err;
      }
    } else {
      await pipeline(sourceStream, counterAndHasher, writeStream);
    }

    if (actualBytes !== expectedSizeBytes) {
      throw makeError(
        "SIZE_MISMATCH",
        "Expected " + expectedSizeBytes + " bytes but received " + actualBytes + " bytes",
      );
    }
    const actualSha256 = hash.digest("hex");
    if (actualSha256 !== String(input.expectedSha256).toLowerCase()) {
      throw makeError(
        "CHECKSUM_MISMATCH",
        "SHA-256 mismatch: expected " + input.expectedSha256 + " but got " + actualSha256,
      );
    }

    if (!input.overwrite) {
      try {
        await fs.link(tempPath, targetPath);
        await fs.unlink(tempPath);
      } catch (err) {
        if (err && err.code === "EEXIST") {
          throw makeError("TARGET_EXISTS", "Target file already exists and overwrite is false");
        }
        if (err && (err.code === "EXDEV" || err.code === "EPERM" || err.code === "ENOTSUP")) {
          try {
            await fs.lstat(targetPath);
            throw makeError("TARGET_EXISTS", "Target file already exists and overwrite is false");
          } catch (statErr) {
            if (!statErr || statErr.code !== "ENOENT") throw statErr;
          }
          await fs.rename(tempPath, targetPath);
        } else {
          throw err;
        }
      }
    } else {
      await fs.rename(tempPath, targetPath);
    }

    process.stdout.write(
      JSON.stringify({
        ok: true,
        remotePath: input.remotePath,
        sizeBytes: actualBytes,
        sha256: actualSha256,
      }),
    );
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
})().catch((err) => {
  const code = err && typeof err.code === "string" ? err.code : "INSTALL_FAILED";
  const message = err && err.message ? String(err.message) : String(err);
  process.stderr.write(JSON.stringify({ ok: false, code, message }));
  process.exit(1);
});
`;

export interface ComputerUploadDeliveryInput {
  companyId: string;
  agentId: string;
  environment: Environment;
  transferId: string;
  downloadUrl: string;
  downloadHeaders: Record<string, string>;
  remotePath: string;
  sizeBytes: number;
  maxBytes: number;
  sha256: string;
  contentEncoding: ComputerFileUploadContentEncoding;
  overwrite: boolean;
}

export interface ComputerUploadDeliveryResult {
  remotePath: string;
  sizeBytes: number;
  sha256: string;
}

export type ComputerUploadDeliveryFn = (
  input: ComputerUploadDeliveryInput,
) => Promise<ComputerUploadDeliveryResult>;

interface TransferSessionRecord {
  transferId: string;
  companyId: string;
  agentId: string;
  environmentId: string;
  objectKey: string;
  remotePath: string;
  sizeBytes: number;
  transferSizeBytes: number;
  sha256: string;
  contentEncoding: ComputerFileUploadContentEncoding;
  overwrite: boolean;
  uploadTarget: ComputerFileUploadTarget;
  createdByUserId: string | null;
  expiresAtMs: number;
  status: "pending" | "committing" | "committed" | "failed";
  committedResult: CommitComputerFileUploadResponse | null;
}

interface PendingCleanupEntry {
  companyId: string;
  objectKey: string;
  transferId?: string;
  inFlight: Promise<void> | null;
  attempts: number;
  nextRetryAtMs: number;
}

interface DownloadGrantClaims {
  transferId: string;
  companyId: string;
  objectKey: string;
  expiresAtMs: number;
}

export interface ComputerFileUploadServiceDeps {
  db: Db;
  storageService: StorageService;
  environmentRuntime: Pick<
    EnvironmentRuntimeService,
    "acquireRunLease" | "execute" | "getDriver"
  >;
  pluginWorkerManager?: PluginWorkerManager;
  maxBytes?: number;
  maxActiveSessionsPerCompany?: number;
  maxActiveBytesPerCompany?: number;
  sessionTtlMs?: number;
  downloadGrantSecret?: string;
  now?: () => number;
  deliverToComputer?: ComputerUploadDeliveryFn;
}

function mapInstallScriptError(code: string, message: string): HttpError {
  switch (code) {
    case "CHECKSUM_MISMATCH":
      return unprocessable(message, { code: "checksum_mismatch" });
    case "SIZE_MISMATCH":
      return unprocessable(message, { code: "size_mismatch" });
    case "SIZE_LIMIT_EXCEEDED":
      return payloadTooLarge(message, { code: "file_too_large" });
    case "TARGET_EXISTS":
      return conflict(message, { code: "remote_path_exists" });
    case "TARGET_IS_DIRECTORY":
      return conflict(message, { code: "remote_path_is_directory" });
    case "PATH_TRAVERSAL":
    case "INVALID_PATH":
      return badRequest(message, { code: "invalid_remote_path" });
    case "DECOMPRESS_FAILED":
      return unprocessable(message, { code: "invalid_gzip_stream" });
    case "DOWNLOAD_FAILED":
      return new HttpError(502, message, { code: "staging_download_failed" });
    default:
      return new HttpError(502, message || "Failed to deliver file to agent computer", {
        code: "computer_delivery_failed",
      });
  }
}

function parseJsonLine(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function createComputerFileUploadService(deps: ComputerFileUploadServiceDeps) {
  const sessions = new Map<string, TransferSessionRecord>();
  const pendingCleanups = new Map<string, PendingCleanupEntry>();
  const deadlineListeners = new Set<() => void>();
  let shuttingDown = false;
  const now = deps.now ?? (() => Date.now());
  const maxBytes = deps.maxBytes ?? resolveComputerUploadMaxBytes();
  const maxActiveSessionsPerCompany =
    deps.maxActiveSessionsPerCompany ?? DEFAULT_MAX_ACTIVE_SESSIONS_PER_COMPANY;
  const maxActiveBytesPerCompany = deps.maxActiveBytesPerCompany ?? maxBytes * 2;
  const sessionTtlMs = deps.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const grantSecret =
    deps.downloadGrantSecret?.trim() ||
    process.env.PAPERCLIP_AGENT_JWT_SECRET?.trim() ||
    process.env.BETTER_AUTH_SECRET?.trim() ||
    randomBytes(32).toString("hex");

  function signGrantBody(body: Buffer): Buffer {
    return createHmac("sha256", grantSecret)
      .update("paperclip.computer.transfer.v1\0")
      .update(body)
      .digest();
  }

  function createDownloadGrant(claims: DownloadGrantClaims): string {
    const body = Buffer.from(JSON.stringify(claims), "utf8");
    return Buffer.concat([signGrantBody(body), body]).toString("base64url");
  }

  function verifyLocalDownloadGrant(transferId: string, token: string): DownloadGrantClaims | null {
    if (!/^[A-Za-z0-9_-]{44,2048}$/.test(token)) return null;
    const bytes = Buffer.from(token, "base64url");
    if (bytes.length <= 32 || bytes.toString("base64url") !== token) return null;
    const signature = bytes.subarray(0, 32);
    const body = bytes.subarray(32);
    if (!timingSafeEqual(signature, signGrantBody(body))) return null;
    try {
      const parsed = JSON.parse(body.toString("utf8")) as Partial<DownloadGrantClaims>;
      if (
        parsed.transferId !== transferId ||
        typeof parsed.companyId !== "string" ||
        typeof parsed.objectKey !== "string" ||
        typeof parsed.expiresAtMs !== "number" ||
        parsed.expiresAtMs <= now()
      ) {
        return null;
      }
      return {
        transferId: parsed.transferId,
        companyId: parsed.companyId,
        objectKey: parsed.objectKey,
        expiresAtMs: parsed.expiresAtMs,
      };
    } catch {
      return null;
    }
  }

  function notifyDeadlineChange() {
    if (shuttingDown) return;
    for (const listener of deadlineListeners) {
      try {
        listener();
      } catch {
        // Ignore listener errors so request paths are never disrupted.
      }
    }
  }

  function startCleanupAttempt(entry: PendingCleanupEntry, signal?: AbortSignal): Promise<void> {
    if (entry.inFlight) return entry.inFlight;
    if (shuttingDown || signal?.aborted) return Promise.resolve();
    const attempt = (async () => {
      try {
        await deps.storageService.deleteObject(entry.companyId, entry.objectKey, {
          allVersions: true,
          ...(signal ? { signal } : {}),
        });
        pendingCleanups.delete(entry.objectKey);
      } catch (cleanupErr) {
        entry.attempts += 1;
        const backoffMs = Math.min(60_000, 1_000 * 2 ** Math.min(entry.attempts - 1, 6));
        entry.nextRetryAtMs = now() + backoffMs;
        logger.warn(
          {
            err: cleanupErr,
            companyId: entry.companyId,
            transferId: entry.transferId,
            objectKey: entry.objectKey,
            attempts: entry.attempts,
            nextRetryInMs: backoffMs,
          },
          "Failed to delete staged computer upload object during cleanup",
        );
      } finally {
        entry.inFlight = null;
        notifyDeadlineChange();
      }
    })();
    entry.inFlight = attempt;
    return attempt;
  }

  function enqueueStagedObjectDeletion(
    companyId: string,
    objectKey: string,
    transferId?: string,
  ): PendingCleanupEntry {
    const existing = pendingCleanups.get(objectKey);
    if (existing) return existing;
    const entry: PendingCleanupEntry = {
      companyId,
      objectKey,
      transferId,
      inFlight: null,
      attempts: 0,
      nextRetryAtMs: now(),
    };
    pendingCleanups.set(objectKey, entry);
    notifyDeadlineChange();
    return entry;
  }

  async function deleteStagedObject(
    companyId: string,
    objectKey: string,
    transferId?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const entry = enqueueStagedObjectDeletion(companyId, objectKey, transferId);
    await startCleanupAttempt(entry, signal);
  }

  function expireSession(session: TransferSessionRecord) {
    sessions.delete(session.transferId);
    if (session.status !== "committed") {
      const entry = enqueueStagedObjectDeletion(
        session.companyId,
        session.objectKey,
        session.transferId,
      );
      if (!shuttingDown && !entry.inFlight && now() >= entry.nextRetryAtMs) {
        void startCleanupAttempt(entry);
      }
    }
  }

  function evictExpiredSessions() {
    const current = now();
    for (const session of Array.from(sessions.values())) {
      // Keep committed sessions for a short idempotency window (until expiresAtMs)
      if (session.status !== "committing" && current > session.expiresAtMs) {
        expireSession(session);
      }
    }
    if (!shuttingDown) {
      for (const entry of pendingCleanups.values()) {
        if (!entry.inFlight && current >= entry.nextRetryAtMs) {
          void startCleanupAttempt(entry);
        }
      }
    }
  }

  function nextDeadlineAt(): number | null {
    if (shuttingDown) return null;
    let earliest: number | null = null;
    for (const session of sessions.values()) {
      if (session.status === "committing") continue;
      if (earliest === null || session.expiresAtMs < earliest) {
        earliest = session.expiresAtMs;
      }
    }
    for (const entry of pendingCleanups.values()) {
      if (entry.inFlight) continue;
      if (earliest === null || entry.nextRetryAtMs < earliest) {
        earliest = entry.nextRetryAtMs;
      }
    }
    return earliest;
  }

  function hasPendingCleanup(): boolean {
    if (shuttingDown) return false;
    const current = now();
    for (const session of sessions.values()) {
      if (session.status !== "committing" && current >= session.expiresAtMs) {
        return true;
      }
    }
    for (const entry of pendingCleanups.values()) {
      if (!entry.inFlight && current >= entry.nextRetryAtMs) {
        return true;
      }
    }
    return false;
  }

  async function runMaintenance(signal?: AbortSignal): Promise<void> {
    if (shuttingDown || signal?.aborted) return;
    const current = now();
    for (const session of Array.from(sessions.values())) {
      if (signal?.aborted || shuttingDown) return;
      if (session.status !== "committing" && current >= session.expiresAtMs) {
        sessions.delete(session.transferId);
        if (session.status !== "committed") {
          enqueueStagedObjectDeletion(session.companyId, session.objectKey, session.transferId);
        }
      }
    }
    const due: Promise<void>[] = [];
    for (const entry of Array.from(pendingCleanups.values())) {
      if (signal?.aborted || shuttingDown) break;
      if (!entry.inFlight && current >= entry.nextRetryAtMs) {
        due.push(startCleanupAttempt(entry, signal));
      }
    }
    if (due.length > 0) {
      await Promise.allSettled(due);
    }
  }

  async function shutdown(): Promise<void> {
    shuttingDown = true;
    deadlineListeners.clear();
    const inFlight = Array.from(pendingCleanups.values())
      .map((entry) => entry.inFlight)
      .filter((p): p is Promise<void> => p !== null);
    if (inFlight.length > 0) {
      await Promise.allSettled(inFlight);
    }
  }

  async function resolveAgentComputerEnvironment(input: {
    companyId: string;
    agent: { id: string; companyId: string; defaultEnvironmentId: string | null };
  }): Promise<Environment> {
    const environmentId =
      input.agent.defaultEnvironmentId ??
      (await instanceSettingsService(deps.db).get()).defaultEnvironmentId;
    if (!environmentId) {
      throw unprocessable("Agent does not have a Paperclip Computer environment configured.", {
        code: "computer_environment_required",
      });
    }

    const envSvc = environmentService(deps.db);
    const environment = await envSvc.getById(environmentId);
    if (!environment || environment.status !== "active") {
      throw unprocessable("Agent's Paperclip Computer environment is not active.", {
        code: "computer_environment_unavailable",
      });
    }

    const boundCompanies = await envSvc.listBoundCompanyIds(environment.id);
    if (boundCompanies.length > 0 && !boundCompanies.includes(input.companyId)) {
      throw forbidden("The agent's computer environment belongs to another company.", {
        code: "environment_company_mismatch",
      });
    }

    const plugin = await pluginForAgentEnvironment(deps.db, environment);
    if (!plugin) {
      throw unprocessable(
        "Large-file computer uploads require a Paperclip Computer (persistent agent) environment.",
        { code: "computer_environment_unsupported" },
      );
    }

    if (!deps.deliverToComputer) {
      if (plugin.status !== "ready" || !deps.pluginWorkerManager?.isRunning(plugin.id)) {
        throw unprocessable(
          "The Paperclip Computer plugin worker is not currently running.",
          { code: "computer_worker_unavailable" },
        );
      }
      const methods = deps.pluginWorkerManager.getWorker(plugin.id)?.supportedMethods ?? [];
      const missing = REQUIRED_COMPUTER_WORKER_METHODS.filter((m) => !methods.includes(m));
      if (missing.length > 0) {
        throw unprocessable(
          `The Paperclip Computer environment driver does not support file delivery (missing: ${missing.join(", ")}).`,
          { code: "computer_driver_unsupported" },
        );
      }
    }

    return environment;
  }

  async function defaultDeliverToComputer(
    input: ComputerUploadDeliveryInput,
  ): Promise<ComputerUploadDeliveryResult> {
    const leaseRecord = await deps.environmentRuntime.acquireRunLease({
      companyId: input.companyId,
      environment: input.environment,
      agentId: input.agentId,
      heartbeatRunId: null,
      issueId: null,
      persistedExecutionWorkspace: null,
      requestedExpiresAt: new Date(now() + COMPUTER_INSTALL_TIMEOUT_MS + 60_000),
    });

    try {
      const execResult = await deps.environmentRuntime.execute({
        environment: input.environment,
        lease: leaseRecord.lease,
        command: "node",
        args: ["-e", COMPUTER_FILE_INSTALL_SCRIPT],
        stdin: JSON.stringify({
          downloadUrl: input.downloadUrl,
          downloadHeaders: input.downloadHeaders,
          remotePath: input.remotePath,
          expectedSizeBytes: input.sizeBytes,
          maxBytes: input.maxBytes,
          expectedSha256: input.sha256,
          contentEncoding: input.contentEncoding,
          overwrite: input.overwrite,
        }),
        timeoutMs: COMPUTER_INSTALL_TIMEOUT_MS,
      });

      if (execResult.timedOut) {
        throw new HttpError(504, "Timed out delivering file to agent computer", {
          code: "computer_delivery_timeout",
        });
      }

      if (execResult.exitCode !== 0) {
        const errPayload = parseJsonLine(execResult.stderr);
        const code =
          typeof errPayload?.code === "string" ? errPayload.code : "INSTALL_FAILED";
        const message =
          typeof errPayload?.message === "string"
            ? errPayload.message
            : execResult.stderr.trim() || `Computer file install exited with code ${execResult.exitCode}`;
        throw mapInstallScriptError(code, message);
      }

      const okPayload = parseJsonLine(execResult.stdout);
      if (
        !okPayload ||
        okPayload.ok !== true ||
        typeof okPayload.remotePath !== "string" ||
        typeof okPayload.sizeBytes !== "number" ||
        typeof okPayload.sha256 !== "string"
      ) {
        throw new HttpError(502, "Invalid delivery confirmation from agent computer", {
          code: "computer_delivery_invalid_response",
        });
      }

      return {
        remotePath: okPayload.remotePath,
        sizeBytes: okPayload.sizeBytes,
        sha256: okPayload.sha256,
      };
    } finally {
      const driver = deps.environmentRuntime.getDriver(input.environment.driver);
      if (driver) {
        await driver
          .releaseRunLease({
            environment: input.environment,
            lease: leaseRecord.lease,
            status: "released",
          })
          .catch((err: unknown) => {
            logger.warn(
              { err, agentId: input.agentId, transferId: input.transferId, leaseId: leaseRecord.lease.id },
              "Failed to release computer upload lease",
            );
          });
      }
    }
  }

  const deliverToComputer = deps.deliverToComputer ?? defaultDeliverToComputer;

  return {
    getSession(transferId: string): TransferSessionRecord | null {
      evictExpiredSessions();
      return sessions.get(transferId) ?? null;
    },

    onDeadlineChange(listener: () => void): () => void {
      deadlineListeners.add(listener);
      return () => {
        deadlineListeners.delete(listener);
      };
    },

    nextDeadlineAt,
    hasPendingCleanup,
    runMaintenance,
    shutdown,

    verifyLocalDownloadGrant,

    async createSession(input: {
      companyId: string;
      agent: { id: string; companyId: string; defaultEnvironmentId: string | null };
      createdByUserId: string | null;
      body: CreateComputerFileUploadSessionInput;
    }): Promise<CreateComputerFileUploadSessionResponse> {
      evictExpiredSessions();
      const environment = await resolveAgentComputerEnvironment({
        companyId: input.companyId,
        agent: input.agent,
      });

      const remotePath = normalizeComputerRemotePath(input.body.remotePath);
      if (input.body.sizeBytes > maxBytes) {
        throw payloadTooLarge(
          `File size ${input.body.sizeBytes} bytes exceeds maximum allowed size of ${maxBytes} bytes`,
          { code: "file_too_large", maxBytes },
        );
      }
      const transferSizeBytes = input.body.transferSizeBytes ?? input.body.sizeBytes;
      if (transferSizeBytes > maxBytes) {
        throw payloadTooLarge(
          `Transfer size ${transferSizeBytes} bytes exceeds maximum allowed size of ${maxBytes} bytes`,
          { code: "file_too_large", maxBytes },
        );
      }

      // Enforce per-company active staging session and byte quotas so abandoned uploads
      // cannot exhaust shared storage.
      let activeCompanySessions = 0;
      let activeCompanyBytes = 0;
      for (const existing of sessions.values()) {
        if (
          existing.companyId === input.companyId &&
          (existing.status === "pending" || existing.status === "committing")
        ) {
          activeCompanySessions += 1;
          activeCompanyBytes += existing.transferSizeBytes;
        }
      }
      if (activeCompanySessions >= maxActiveSessionsPerCompany) {
        throw tooManyRequests(
          `Company already has ${activeCompanySessions} active computer upload sessions (limit ${maxActiveSessionsPerCompany})`,
          { code: "upload_session_quota_exceeded", maxActiveSessionsPerCompany },
        );
      }
      if (activeCompanyBytes + transferSizeBytes > maxActiveBytesPerCompany) {
        throw tooManyRequests(
          `Company active computer upload byte quota exceeded (limit ${maxActiveBytesPerCompany} bytes)`,
          { code: "upload_byte_quota_exceeded", maxActiveBytesPerCompany },
        );
      }

      const transferId = randomUUID();
      const objectKey = `${input.companyId}/computer-uploads/${transferId}/${STAGING_OBJECT_FILENAME}`;
      const expiresAtMs = now() + sessionTtlMs;
      const expiresInSeconds = Math.max(1, Math.ceil(sessionTtlMs / 1000));

      const uploadTarget: ComputerFileUploadTarget = deps.storageService.presignPutObject
        ? "s3_presigned"
        : "local_stream";

      // Reserve the company's session and byte quota synchronously before awaiting
      // S3 credential/presign work so concurrent requests cannot exceed the quota.
      const record: TransferSessionRecord = {
        transferId,
        companyId: input.companyId,
        agentId: input.agent.id,
        environmentId: environment.id,
        objectKey,
        remotePath,
        sizeBytes: input.body.sizeBytes,
        transferSizeBytes,
        sha256: input.body.sha256,
        contentEncoding: input.body.contentEncoding,
        overwrite: input.body.overwrite,
        uploadTarget,
        createdByUserId: input.createdByUserId,
        expiresAtMs,
        status: "pending",
        committedResult: null,
      };
      sessions.set(transferId, record);

      let uploadUrl: string;
      let uploadHeaders: Record<string, string>;
      let expiresAtIso: string;

      if (deps.storageService.presignPutObject) {
        try {
          const presigned = await deps.storageService.presignPutObject(input.companyId, objectKey, {
            expiresInSeconds,
            contentType: "application/octet-stream",
            contentLength: transferSizeBytes,
          });
          uploadUrl = presigned.url;
          uploadHeaders = presigned.headers;
          expiresAtIso = presigned.expiresAt.toISOString();
          record.expiresAtMs = presigned.expiresAt.getTime();
        } catch (err) {
          sessions.delete(transferId);
          throw err;
        }
      } else {
        uploadUrl = `/api/computer-transfers/${encodeURIComponent(transferId)}/content`;
        uploadHeaders = { "content-type": "application/octet-stream" };
        expiresAtIso = new Date(expiresAtMs).toISOString();
      }

      notifyDeadlineChange();

      return {
        transferId,
        uploadUrl,
        uploadMethod: "PUT",
        uploadHeaders,
        uploadTarget,
        remotePath,
        sizeBytes: input.body.sizeBytes,
        sha256: input.body.sha256,
        contentEncoding: input.body.contentEncoding,
        overwrite: input.body.overwrite,
        expiresAt: expiresAtIso,
      };
    },

    async receiveLocalContent(input: {
      transferId: string;
      companyId: string;
      stream: Readable;
    }): Promise<{ transferId: string; byteSize: number }> {
      evictExpiredSessions();
      const session = sessions.get(input.transferId);
      if (!session) {
        throw notFound("Upload transfer session not found");
      }
      if (session.companyId !== input.companyId) {
        throw forbidden("Upload transfer session belongs to another company");
      }
      if (session.uploadTarget !== "local_stream") {
        throw badRequest("This upload session expects direct S3 upload, not local streaming");
      }
      if (now() > session.expiresAtMs) {
        expireSession(session);
        throw new HttpError(410, "Upload session has expired", { code: "transfer_expired" });
      }
      if (session.status !== "pending") {
        throw conflict("Upload session is no longer accepting content");
      }

      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-computer-upload-"));
      const tempFile = path.join(tempDir, "payload.bin");
      const hash = createHash("sha256");
      let byteSize = 0;
      const maxTransferBytes = Math.min(maxBytes, session.transferSizeBytes);

      const limiter = new Transform({
        transform(chunk, _encoding, callback) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          byteSize += buf.length;
          if (byteSize > maxTransferBytes) {
            callback(
              payloadTooLarge(
                `Uploaded content exceeds maximum allowed size of ${maxTransferBytes} bytes`,
                { code: "file_too_large", maxBytes: maxTransferBytes },
              ),
            );
            return;
          }
          hash.update(buf);
          callback(null, buf);
        },
      });

      try {
        await pipeline(input.stream, limiter, createWriteStream(tempFile, { flags: "wx", mode: 0o600 }));
        if (byteSize <= 0) {
          throw unprocessable("Uploaded file is empty", { code: "empty_upload" });
        }
        const wireSha256 = hash.digest("hex");
        await deps.storageService.putFile({
          companyId: session.companyId,
          namespace: "computer-uploads",
          objectKey: session.objectKey,
          originalFilename: path.posix.basename(session.remotePath),
          contentType: "application/octet-stream",
          body: createReadStream(tempFile),
          byteSize,
          sha256: wireSha256,
          sourceFile: tempFile,
        });
        return { transferId: session.transferId, byteSize };
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    },

    async commitSession(input: {
      companyId: string;
      agent: { id: string; companyId: string; defaultEnvironmentId: string | null };
      transferId: string;
      localTransferBaseUrl: string;
    }): Promise<{ result: CommitComputerFileUploadResponse; alreadyCommitted: boolean }> {
      evictExpiredSessions();
      const session = sessions.get(input.transferId);
      if (!session) {
        throw notFound("Upload transfer session not found");
      }
      if (session.companyId !== input.companyId || session.agentId !== input.agent.id) {
        throw forbidden("Upload transfer session does not belong to this agent or company");
      }
      if (session.status === "committed" && session.committedResult) {
        return { result: session.committedResult, alreadyCommitted: true };
      }
      if (session.status === "committing") {
        throw conflict("Upload transfer is already committing", {
          code: "transfer_already_committing",
        });
      }
      if (session.status === "failed") {
        throw conflict("Upload transfer previously failed; create a new upload session", {
          code: "transfer_failed",
        });
      }
      if (now() > session.expiresAtMs) {
        sessions.delete(input.transferId);
        await deleteStagedObject(session.companyId, session.objectKey, session.transferId);
        throw new HttpError(410, "Upload session has expired", { code: "transfer_expired" });
      }

      // Claim the session synchronously before the first await so concurrent commits
      // cannot race through headObject and run delivery twice.
      session.status = "committing";
      let shouldDeleteStaged = false;
      try {
        const head = await deps.storageService.headObject(session.companyId, session.objectKey);
        if (!head.exists) {
          session.status = "pending";
          throw badRequest("Staged upload object not found; upload content before committing", {
            code: "staged_object_missing",
          });
        }
        shouldDeleteStaged = true;

        if (head.contentLength !== undefined && head.contentLength > maxBytes) {
          throw payloadTooLarge(
            `Staged object size ${head.contentLength} bytes exceeds maximum allowed size of ${maxBytes} bytes`,
            { code: "file_too_large", maxBytes },
          );
        }

        const environment = await resolveAgentComputerEnvironment({
          companyId: input.companyId,
          agent: input.agent,
        });

        let downloadUrl: string;
        let downloadHeaders: Record<string, string>;

        if (deps.storageService.presignGetObject) {
          const presigned = await deps.storageService.presignGetObject(
            session.companyId,
            session.objectKey,
            { expiresInSeconds: PRESIGNED_GET_TTL_SECONDS },
          );
          downloadUrl = presigned.url;
          downloadHeaders = presigned.headers;
        } else {
          const grant = createDownloadGrant({
            transferId: session.transferId,
            companyId: session.companyId,
            objectKey: session.objectKey,
            expiresAtMs: now() + DOWNLOAD_GRANT_TTL_MS,
          });
          const base = input.localTransferBaseUrl.replace(/\/+$/, "");
          downloadUrl = `${base}/api/computer-transfers/${encodeURIComponent(session.transferId)}/content`;
          downloadHeaders = { authorization: `Bearer ${grant}` };
        }

        const delivered = await deliverToComputer({
          companyId: session.companyId,
          agentId: session.agentId,
          environment,
          transferId: session.transferId,
          downloadUrl,
          downloadHeaders,
          remotePath: session.remotePath,
          sizeBytes: session.sizeBytes,
          maxBytes,
          sha256: session.sha256,
          contentEncoding: session.contentEncoding,
          overwrite: session.overwrite,
        });

        const result: CommitComputerFileUploadResponse = {
          status: "committed",
          transferId: session.transferId,
          remotePath: delivered.remotePath,
          sizeBytes: delivered.sizeBytes,
          sha256: delivered.sha256,
        };
        session.status = "committed";
        session.committedResult = result;
        return { result, alreadyCommitted: false };
      } catch (err) {
        if (session.status === "committing") {
          session.status = "failed";
        }
        throw err;
      } finally {
        if (shouldDeleteStaged) {
          await deleteStagedObject(session.companyId, session.objectKey, session.transferId);
        }
      }
    },
  };
}

export type ComputerFileUploadService = ReturnType<typeof createComputerFileUploadService>;
