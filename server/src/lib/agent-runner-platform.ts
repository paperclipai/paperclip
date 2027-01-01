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
      probeInFlight = false;
      if (error) {
        logProbeError(error, target);
        failedLinuxProbe = { target, probedAt: Date.now() };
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
    });
  } catch (error) {
    probeInFlight = false;
    logProbeError(error, target);
    failedLinuxProbe = { target, probedAt: Date.now() };
  }
}

startLinuxProbe();

export function localAgentRunnerTarget(): LocalRunnerTarget {
  if (process.platform !== "linux") {
    return { driver: "local", platform: process.platform, architecture: process.arch };
  }
  if (cachedLinuxTarget) {
    return { ...cachedLinuxTarget };
  }
  if (probeInFlight) {
    return failedLinuxProbe ? { ...failedLinuxProbe.target } : unknownLinuxTarget();
  }
  const now = Date.now();
  if (failedLinuxProbe) {
    const elapsed = now - failedLinuxProbe.probedAt;
    if (elapsed >= 0 && elapsed < PROBE_RETRY_INTERVAL_MS) {
      return { ...failedLinuxProbe.target };
    }
  }
  startLinuxProbe();
  if (cachedLinuxTarget) {
    return { ...cachedLinuxTarget };
  }
  return failedLinuxProbe ? { ...failedLinuxProbe.target } : unknownLinuxTarget();
}

export function localPaperclipRunnerSupported(): boolean {
  const target = localAgentRunnerTarget();
  return paperclipRunnerSupportsPlatform("codex_local", target.platform, target.architecture, target.libc, target.glibcVersion);
}
