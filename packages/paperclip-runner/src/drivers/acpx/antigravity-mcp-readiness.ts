import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

export const DEFAULT_ANTIGRAVITY_MCP_READINESS_TIMEOUT_MS = 5_000;
export const DEFAULT_ANTIGRAVITY_MCP_READINESS_INITIAL_POLL_MS = 50;
export const DEFAULT_ANTIGRAVITY_MCP_READINESS_MAX_POLL_MS = 250;

const CLI_LOG_FILE = "cli.log";
const CLI_LOG_TAIL_BYTES = 512 * 1024;
const DAEMON_JSON_MAX_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const PER_REQUEST_TIMEOUT_MS = 1_500;
const HTTP_PORT_LINE_PATTERN = /Language server listening on (?:random|fixed) port at (\d{1,5}) for HTTP\r?$/gm;
const GET_MCP_SERVER_STATES_PATH = "/exa.language_server_pb.LanguageServerService/GetMcpServerStates";

type Json = Record<string, unknown>;

const asRecord = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};

export type ContainedFileReadResult =
  | { kind: "ok"; content: string }
  | { kind: "missing" }
  | { kind: "rejected"; reason: string };

export type AntigravityCsrfReadResult =
  | { kind: "present"; csrfToken: string }
  | { kind: "absent" }
  | { kind: "invalid" }
  | { kind: "rejected"; reason: string };

export type NormalizedMcpServerStatus = "ready" | "pending" | "error" | "disabled";

export type AntigravityMcpStatesEvaluation =
  | {
      settled: true;
      outcome: "ready" | "degraded";
      readyServers: string[];
      failedServers: string[];
      pendingServers: string[];
    }
  | {
      settled: false;
      outcome: "pending";
      readyServers: string[];
      failedServers: string[];
      pendingServers: string[];
    };

export interface AntigravityMcpReadinessResult {
  outcome: "skipped" | "ready" | "degraded" | "timeout" | "unavailable" | "aborted" | "rejected";
  reason?: string;
  httpPort?: number;
  usedCsrfToken?: boolean;
  attempts: number;
  readyServers: string[];
  failedServers: string[];
  pendingServers: string[];
}

export interface AntigravityMcpReadinessOptions {
  stateDirectory: string;
  expectedServerNames: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
  initialPollMs?: number;
  maxPollMs?: number;
  fetchImpl?: typeof fetch;
}

function isErrorCode(error: unknown, codes: readonly string[]): boolean {
  const code = typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
  return codes.includes(code);
}

function isSafeSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("\0")
  );
}

function isInsideRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function readContainedFile(
  rootDirectory: string,
  segments: readonly string[],
  maxBytes: number,
  options: { tailOnly?: boolean } = {},
): Promise<ContainedFileReadResult> {
  if (!isAbsolute(rootDirectory) || segments.length === 0 || !segments.every(isSafeSegment)) {
    return { kind: "rejected", reason: "invalid_path" };
  }
  let rootStat;
  try {
    rootStat = await lstat(rootDirectory);
  } catch (error) {
    if (isErrorCode(error, ["ENOENT"])) return { kind: "missing" };
    return { kind: "rejected", reason: "root_unreadable" };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { kind: "rejected", reason: "root_not_real_directory" };
  }
  let realRoot: string;
  try {
    realRoot = await realpath(rootDirectory);
  } catch {
    return { kind: "rejected", reason: "root_unresolvable" };
  }

  let current = rootDirectory;
  for (let i = 0; i < segments.length - 1; i++) {
    current = join(current, segments[i]!);
    let dirStat;
    try {
      dirStat = await lstat(current);
    } catch (error) {
      if (isErrorCode(error, ["ENOENT"])) return { kind: "missing" };
      return { kind: "rejected", reason: "directory_unreadable" };
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { kind: "rejected", reason: "directory_symlink_or_non_dir" };
    }
    let realDir: string;
    try {
      realDir = await realpath(current);
    } catch {
      return { kind: "rejected", reason: "directory_unresolvable" };
    }
    if (!isInsideRoot(realRoot, realDir)) {
      return { kind: "rejected", reason: "directory_escaped_root" };
    }
  }

  const targetPath = join(current, segments[segments.length - 1]!);
  let targetStat;
  try {
    targetStat = await lstat(targetPath);
  } catch (error) {
    if (isErrorCode(error, ["ENOENT"])) return { kind: "missing" };
    return { kind: "rejected", reason: "file_unreadable" };
  }
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    return { kind: "rejected", reason: "file_symlink_or_non_file" };
  }

  const expectedRealPath = join(realRoot, ...segments);
  let resolvedTarget: string;
  try {
    resolvedTarget = await realpath(targetPath);
  } catch (error) {
    if (isErrorCode(error, ["ENOENT"])) return { kind: "missing" };
    return { kind: "rejected", reason: "file_unresolvable" };
  }
  if (resolvedTarget !== expectedRealPath || !isInsideRoot(realRoot, resolvedTarget)) {
    return { kind: "rejected", reason: "file_escaped_root" };
  }

  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle;
  try {
    handle = await open(targetPath, flags);
  } catch (error) {
    if (isErrorCode(error, ["ENOENT"])) return { kind: "missing" };
    if (isErrorCode(error, ["ELOOP", "EMLINK"])) return { kind: "rejected", reason: "file_symlink_nofollow" };
    return { kind: "rejected", reason: "file_open_failed" };
  }

  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      return { kind: "rejected", reason: "fd_not_regular_file" };
    }
    if (!options.tailOnly) {
      if (info.size > maxBytes) {
        return { kind: "rejected", reason: "file_too_large" };
      }
      const buffer = Buffer.alloc(maxBytes + 1);
      let totalRead = 0;
      while (totalRead < buffer.length) {
        const { bytesRead } = await handle.read(buffer, totalRead, buffer.length - totalRead, totalRead);
        if (bytesRead === 0) break;
        totalRead += bytesRead;
      }
      if (totalRead > maxBytes) {
        return { kind: "rejected", reason: "file_too_large" };
      }
      return { kind: "ok", content: buffer.subarray(0, totalRead).toString("utf8") };
    }

    const length = Math.min(info.size, maxBytes);
    const offset = Math.max(0, info.size - length);
    const buffer = Buffer.alloc(length);
    let totalRead = 0;
    while (totalRead < length) {
      const { bytesRead } = await handle.read(buffer, totalRead, length - totalRead, offset + totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    return { kind: "ok", content: buffer.subarray(0, totalRead).toString("utf8") };
  } catch {
    return { kind: "rejected", reason: "file_read_failed" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export function parseAntigravityHttpPort(logContent: string): number | null {
  let matchedPort: number | null = null;
  HTTP_PORT_LINE_PATTERN.lastIndex = 0;
  for (let match = HTTP_PORT_LINE_PATTERN.exec(logContent); match !== null; match = HTTP_PORT_LINE_PATTERN.exec(logContent)) {
    const parsed = Number.parseInt(match[1] ?? "", 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535) {
      matchedPort = parsed;
    }
  }
  return matchedPort;
}

export async function readAntigravityCliLog(stateDirectory: string): Promise<ContainedFileReadResult> {
  return readContainedFile(stateDirectory, [CLI_LOG_FILE], CLI_LOG_TAIL_BYTES, { tailOnly: true });
}

export async function readAntigravityDaemonCsrfToken(
  stateDirectory: string,
  httpPort: number,
): Promise<AntigravityCsrfReadResult> {
  if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65_535) {
    return { kind: "rejected", reason: "invalid_port" };
  }
  const read = await readContainedFile(
    stateDirectory,
    ["antigravity-cli", "daemon", `cli_${httpPort}.json`],
    DAEMON_JSON_MAX_BYTES,
  );
  if (read.kind === "missing") return { kind: "absent" };
  if (read.kind === "rejected") return { kind: "rejected", reason: read.reason };
  let parsed: Json;
  try {
    parsed = asRecord(JSON.parse(read.content));
  } catch {
    return { kind: "invalid" };
  }
  if (parsed.httpPort !== undefined && parsed.httpPort !== httpPort) {
    return { kind: "invalid" };
  }
  const csrfToken = typeof parsed.csrfToken === "string" ? parsed.csrfToken.trim() : "";
  if (!csrfToken) return { kind: "invalid" };
  return { kind: "present", csrfToken };
}

function normalizeMcpServerStatus(value: unknown): NormalizedMcpServerStatus {
  if (value === 2) return "ready";
  if (value === 3) return "error";
  if (value === 4) return "disabled";
  if (typeof value === "string") {
    const upper = value.trim().toUpperCase();
    if (upper === "MCP_SERVER_STATUS_READY" || upper === "READY") return "ready";
    if (upper === "MCP_SERVER_STATUS_ERROR" || upper === "ERROR" || upper === "FAILED") return "error";
    if (upper === "MCP_SERVER_STATUS_DISABLED_BY_ADMIN" || upper === "DISABLED") return "disabled";
  }
  return "pending";
}

function extractMcpServerName(entry: Json): string | null {
  const spec = asRecord(entry.spec);
  const candidates = [spec.serverName, spec.server_name, spec.name, entry.serverName, entry.name];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

export function evaluateAntigravityMcpStates(
  payload: unknown,
  expectedServerNames: readonly string[],
): AntigravityMcpStatesEvaluation {
  const expected = [...new Set(expectedServerNames.map(name => name.trim()).filter(Boolean))];
  if (expected.length === 0) {
    return { settled: true, outcome: "ready", readyServers: [], failedServers: [], pendingServers: [] };
  }
  const root = asRecord(payload);
  const states = Array.isArray(root.states) ? root.states : [];
  const byName = new Map<string, NormalizedMcpServerStatus>();
  for (const item of states) {
    const entry = asRecord(item);
    const name = extractMcpServerName(entry);
    if (!name) continue;
    byName.set(name, normalizeMcpServerStatus(entry.status));
  }

  const readyServers: string[] = [];
  const failedServers: string[] = [];
  const pendingServers: string[] = [];
  for (const name of expected) {
    const status = byName.get(name);
    if (status === "ready") {
      readyServers.push(name);
    } else if (status === "error" || status === "disabled") {
      failedServers.push(name);
    } else {
      pendingServers.push(name);
    }
  }

  if (pendingServers.length === 0) {
    return {
      settled: true,
      outcome: failedServers.length === 0 ? "ready" : "degraded",
      readyServers,
      failedServers,
      pendingServers,
    };
  }
  return {
    settled: false,
    outcome: "pending",
    readyServers,
    failedServers,
    pendingServers,
  };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createRequestSignal(timeoutMs: number, outerSignal?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (outerSignal?.aborted) {
    controller.abort();
  } else {
    outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  timer.unref?.();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
    },
  };
}

type BoundedResponseReadResult =
  | { kind: "ok"; text: string }
  | { kind: "too_large" }
  | { kind: "invalid_utf8" };

async function readBoundedUtf8Response(
  response: Response,
  maxBytes: number,
): Promise<BoundedResponseReadResult> {
  const reader = response.body?.getReader();
  if (!reader) {
    if (typeof response.arrayBuffer === "function") {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > maxBytes) {
        return { kind: "too_large" };
      }
      try {
        return { kind: "ok", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
      } catch {
        return { kind: "invalid_utf8" };
      }
    }
    const rawText = await response.text();
    if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
      return { kind: "too_large" };
    }
    return { kind: "ok", text: rawText };
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { kind: "too_large" };
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }

  try {
    return {
      kind: "ok",
      text: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, totalBytes)),
    };
  } catch {
    return { kind: "invalid_utf8" };
  }
}

export async function waitForAntigravityMcpReadiness(
  options: AntigravityMcpReadinessOptions,
): Promise<AntigravityMcpReadinessResult> {
  const expected = [...new Set(options.expectedServerNames.map(name => name.trim()).filter(Boolean))];
  if (expected.length === 0) {
    return { outcome: "skipped", attempts: 0, readyServers: [], failedServers: [], pendingServers: [] };
  }
  if (options.signal?.aborted) {
    return { outcome: "aborted", attempts: 0, readyServers: [], failedServers: [], pendingServers: expected };
  }

  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_ANTIGRAVITY_MCP_READINESS_TIMEOUT_MS);
  const initialPollMs = Math.max(1, options.initialPollMs ?? DEFAULT_ANTIGRAVITY_MCP_READINESS_INITIAL_POLL_MS);
  const maxPollMs = Math.max(initialPollMs, options.maxPollMs ?? DEFAULT_ANTIGRAVITY_MCP_READINESS_MAX_POLL_MS);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const deadline = Date.now() + timeoutMs;

  let attempts = 0;
  let pollDelayMs = initialPollMs;
  let lastHttpPort: number | undefined;
  let lastUsedCsrf = false;
  let lastReason: string | undefined;
  let lastReady: string[] = [];
  let lastFailed: string[] = [];
  let lastPending: string[] = [...expected];

  for (;;) {
    if (options.signal?.aborted) {
      return {
        outcome: "aborted",
        ...(lastHttpPort !== undefined ? { httpPort: lastHttpPort } : {}),
        usedCsrfToken: lastUsedCsrf,
        attempts,
        readyServers: lastReady,
        failedServers: lastFailed,
        pendingServers: lastPending,
      };
    }

    const logRead = await readAntigravityCliLog(options.stateDirectory);
    if (options.signal?.aborted) {
      return {
        outcome: "aborted",
        attempts,
        readyServers: lastReady,
        failedServers: lastFailed,
        pendingServers: lastPending,
      };
    }
    if (logRead.kind === "missing") {
      return {
        outcome: "unavailable",
        reason: "log_missing",
        attempts,
        readyServers: lastReady,
        failedServers: lastFailed,
        pendingServers: lastPending,
      };
    }
    if (logRead.kind === "rejected") {
      return {
        outcome: "rejected",
        reason: `log_${logRead.reason}`,
        attempts,
        readyServers: lastReady,
        failedServers: lastFailed,
        pendingServers: lastPending,
      };
    }

    const httpPort = parseAntigravityHttpPort(logRead.content);
    if (httpPort === null) {
      lastReason = "http_port_not_found";
    } else {
      lastHttpPort = httpPort;
      const csrfRead = await readAntigravityDaemonCsrfToken(options.stateDirectory, httpPort);
      if (options.signal?.aborted) {
        return {
          outcome: "aborted",
          httpPort,
          attempts,
          readyServers: lastReady,
          failedServers: lastFailed,
          pendingServers: lastPending,
        };
      }
      if (csrfRead.kind === "rejected") {
        return {
          outcome: "rejected",
          reason: `csrf_${csrfRead.reason}`,
          httpPort,
          attempts,
          readyServers: lastReady,
          failedServers: lastFailed,
          pendingServers: lastPending,
        };
      }

      const csrfToken = csrfRead.kind === "present" ? csrfRead.csrfToken : null;
      lastUsedCsrf = csrfToken !== null;
      attempts += 1;

      const remainingForRequest = Math.max(1, Math.min(PER_REQUEST_TIMEOUT_MS, deadline - Date.now()));
      const req = createRequestSignal(remainingForRequest, options.signal);
      try {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          ...(csrfToken !== null ? { "x-codeium-csrf-token": csrfToken } : {}),
        };
        const response = await fetchFn(`http://127.0.0.1:${httpPort}${GET_MCP_SERVER_STATES_PATH}`, {
          method: "POST",
          headers,
          body: "{}",
          signal: req.signal,
        });
        if (response.status === 404 || response.status === 405 || response.status === 501) {
          await response.body?.cancel().catch(() => undefined);
          return {
            outcome: "unavailable",
            reason: `http_${response.status}`,
            httpPort,
            usedCsrfToken: lastUsedCsrf,
            attempts,
            readyServers: lastReady,
            failedServers: lastFailed,
            pendingServers: lastPending,
          };
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          lastReason = `http_${response.status}`;
        } else {
          const contentLength = Number.parseInt(response.headers.get("content-length") ?? "", 10);
          if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
            await response.body?.cancel().catch(() => undefined);
            lastReason = "response_too_large";
          } else {
            const bodyRead = await readBoundedUtf8Response(response, MAX_RESPONSE_BYTES);
            if (bodyRead.kind === "too_large") {
              lastReason = "response_too_large";
            } else if (bodyRead.kind === "invalid_utf8") {
              lastReason = "invalid_json";
            } else {
              let parsed: unknown;
              try {
                parsed = JSON.parse(bodyRead.text);
              } catch {
                parsed = null;
                lastReason = "invalid_json";
              }
              if (parsed !== null) {
                const evaluation = evaluateAntigravityMcpStates(parsed, expected);
                lastReady = evaluation.readyServers;
                lastFailed = evaluation.failedServers;
                lastPending = evaluation.pendingServers;
                if (evaluation.settled) {
                  return {
                    outcome: evaluation.outcome,
                    httpPort,
                    usedCsrfToken: lastUsedCsrf,
                    attempts,
                    readyServers: evaluation.readyServers,
                    failedServers: evaluation.failedServers,
                    pendingServers: evaluation.pendingServers,
                  };
                }
                lastReason = "servers_pending";
              }
            }
          }
        }
      } catch {
        if (options.signal?.aborted) {
          return {
            outcome: "aborted",
            httpPort,
            usedCsrfToken: lastUsedCsrf,
            attempts,
            readyServers: lastReady,
            failedServers: lastFailed,
            pendingServers: lastPending,
          };
        }
        lastReason = "request_failed";
      } finally {
        req.cleanup();
      }
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return {
        outcome: "timeout",
        ...(lastReason ? { reason: lastReason } : {}),
        ...(lastHttpPort !== undefined ? { httpPort: lastHttpPort } : {}),
        usedCsrfToken: lastUsedCsrf,
        attempts,
        readyServers: lastReady,
        failedServers: lastFailed,
        pendingServers: lastPending,
      };
    }

    const slept = await abortableSleep(Math.min(pollDelayMs, remainingMs), options.signal);
    if (!slept) {
      return {
        outcome: "aborted",
        ...(lastHttpPort !== undefined ? { httpPort: lastHttpPort } : {}),
        usedCsrfToken: lastUsedCsrf,
        attempts,
        readyServers: lastReady,
        failedServers: lastFailed,
        pendingServers: lastPending,
      };
    }
    pollDelayMs = Math.min(maxPollMs, pollDelayMs * 2);
  }
}
