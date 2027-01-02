import { execFile } from "node:child_process";
import { paperclipRunnerSupportsPlatform } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";

type LocalRunnerTarget = {
  driver: "local";
  platform: NodeJS.Platform;
  architecture: string;
  libc?: "glibc" | "unknown";
  glibcVersion?: string;
};

const PROBE_TIMEOUT_MS = 1_000;
const PROBE_MAX_BUFFER_BYTES = 1_024;
const PROBE_RETRY_INTERVAL_MS = 60_000;
const GLIBC_VERSION_PATTERN = /^glibc\s+(\d+\.\d+(?:\.\d+)?)$/;

let cachedLinuxTarget: LocalRunnerTarget | null = null;
let failedLinuxProbe: { target: LocalRunnerTarget; probedAt: number } | null = null;
let probeInFlight = false;
let probeWaiters: Array<() => void> = [];

function unknownLinuxTarget(): LocalRunnerTarget {
  return {
    driver: "local",
    platform: process.platform,
    architecture: process.arch,
    libc: "unknown",
  };
}

function logProbeError(error: unknown, target: LocalRunnerTarget): void {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
  const status = error && typeof error === "object" && "status" in error && typeof error.status === "number"
    ? error.status
    : undefined;
  const signal = error && typeof error === "object" && "signal" in error && typeof error.signal === "string"
    ? error.signal
    : undefined;
  logger.warn(
    { code, status, signal, platform: target.platform, architecture: target.architecture },
    "Linux glibc probe failed; Paperclip Runner stays unavailable until a later probe succeeds",
  );
}

function finishProbe(): void {
  probeInFlight = false;
  const waiters = probeWaiters;
  probeWaiters = [];
  for (const resolve of waiters) {
    resolve();
  }
}

function startLinuxProbe(): void {
  if (probeInFlight || cachedLinuxTarget || process.platform !== "linux") {
    return;
  }
  const target = unknownLinuxTarget();
  probeInFlight = true;
  try {
    execFile("getconf", ["GNU_LIBC_VERSION"], {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: PROBE_MAX_BUFFER_BYTES,
    }, (error, stdout) => {
      if (error) {
        logProbeError(error, target);
        failedLinuxProbe = { target, probedAt: Date.now() };
        finishProbe();
        return;
      }
      const trimmed = typeof stdout === "string" ? stdout.trim() : "";
      const version = GLIBC_VERSION_PATTERN.exec(trimmed)?.[1];
      if (version) {
        cachedLinuxTarget = { ...target, libc: "glibc", glibcVersion: version };
        failedLinuxProbe = null;
      } else {
        logger.warn(
          { platform: target.platform, architecture: target.architecture, emptyOutput: trimmed.length === 0 },
          "Linux glibc probe returned unrecognized output; Paperclip Runner stays unavailable until a later probe succeeds",
        );
        failedLinuxProbe = { target, probedAt: Date.now() };
      }
      finishProbe();
    });
  } catch (error) {
    logProbeError(error, target);
    failedLinuxProbe = { target, probedAt: Date.now() };
    finishProbe();
  }
}

function shouldRetryFailedProbe(): boolean {
  if (!failedLinuxProbe) {
    return true;
  }
  const elapsed = Date.now() - failedLinuxProbe.probedAt;
  return elapsed < 0 || elapsed >= PROBE_RETRY_INTERVAL_MS;
}

function readCachedLinuxTarget(): LocalRunnerTarget | null {
  return cachedLinuxTarget ? { ...cachedLinuxTarget } : null;
}

startLinuxProbe();

export function localAgentRunnerTarget(): LocalRunnerTarget {
  if (process.platform !== "linux") {
    return { driver: "local", platform: process.platform, architecture: process.arch };
  }
  const existing = readCachedLinuxTarget();
  if (existing) {
    return existing;
  }
  if (probeInFlight) {
    return failedLinuxProbe ? { ...failedLinuxProbe.target } : unknownLinuxTarget();
  }
  if (!shouldRetryFailedProbe()) {
    return { ...failedLinuxProbe!.target };
  }
  startLinuxProbe();
  const resolved = readCachedLinuxTarget();
  if (resolved) {
    return resolved;
  }
  return failedLinuxProbe ? { ...failedLinuxProbe.target } : unknownLinuxTarget();
}

export async function ensureLocalAgentRunnerTarget(): Promise<LocalRunnerTarget> {
  if (process.platform !== "linux") {
    return { driver: "local", platform: process.platform, architecture: process.arch };
  }
  const existing = readCachedLinuxTarget();
  if (existing) {
    return existing;
  }
  if (!probeInFlight && !shouldRetryFailedProbe()) {
    return { ...failedLinuxProbe!.target };
  }
  if (!probeInFlight) {
    startLinuxProbe();
  }
  if (probeInFlight) {
    await new Promise<void>((resolve) => {
      probeWaiters.push(resolve);
    });
  }
  const resolved = readCachedLinuxTarget();
  if (resolved) {
    return resolved;
  }
  return failedLinuxProbe ? { ...failedLinuxProbe.target } : unknownLinuxTarget();
}

export function localPaperclipRunnerSupported(): boolean {
  const target = localAgentRunnerTarget();
  return paperclipRunnerSupportsPlatform("codex_local", target.platform, target.architecture, target.libc, target.glibcVersion);
}
