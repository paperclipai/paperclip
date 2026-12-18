import { readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Kernel memory evidence for an `opencode serve` process that died by signal.
 *
 * A SIGKILL alone does not say who sent it. The cgroup v2 `oom_kill` counter
 * does: it counts processes in the cgroup (and its descendants) that any OOM
 * killer stopped. Runner records the counter when OpenCode starts and compares
 * it after the process is gone. Only kernel numbers are reported, never text.
 *
 * Under a memory limit, Runner also samples which memory filled the cgroup:
 * OpenCode's own resident set, the limited cgroup's anonymous, shared and file
 * memory, and the largest other process. The last sample before a death says
 * whether OpenCode itself, another process, or shared memory used the limit.
 */
export interface OpenCodeMemoryKillEvidence {
  /** Whether the kernel recorded an OOM kill in OpenCode's cgroup after launch. */
  memoryKill: "observed" | "not_observed";
  /** The nearest memory limit that applies to OpenCode's cgroup, if any. */
  memoryLimitBytes?: number;
  /** Peak memory use of the cgroup that holds that limit, if reported. */
  memoryPeakBytes?: number;
  /** OpenCode's resident set at the last sample, and its kernel high-water mark. */
  opencodeRssBytes?: number;
  opencodePeakRssBytes?: number;
  /** The limited cgroup's anonymous, shared (tmpfs, shm) and file memory at the last sample. */
  cgroupAnonBytes?: number;
  cgroupShmemBytes?: number;
  cgroupFileBytes?: number;
  /** The largest other process at the last sample: its kernel name and resident set. */
  largestProcessName?: string;
  largestProcessRssBytes?: number;
  /** How old the last sample was when the evidence was read. */
  memorySampleAgeMs?: number;
}

export interface OpenCodeMemoryKillProbe {
  evidence(): OpenCodeMemoryKillEvidence | null;
  /** Takes one memory sample now. The probe also samples on its own timer. */
  sample(): void;
  /** Stops the sampling timer. Evidence keeps the last sample. */
  stop(): void;
}

export interface OpenCodeMemoryKillProbePaths {
  cgroupRoot: string;
  procRoot: string;
}

export interface OpenCodeMemoryKillProbeOptions {
  /** Milliseconds between memory samples; 0 disables the timer. */
  sampleIntervalMs?: number;
  now?: () => number;
}

const DEFAULT_PATHS: OpenCodeMemoryKillProbePaths = {
  cgroupRoot: "/sys/fs/cgroup",
  procRoot: "/proc",
};
const DEFAULT_SAMPLE_INTERVAL_MS = 1_000;
/**
 * Bounds one sample. A sandbox runs a few dozen processes; at these limits one
 * sample reads at most 64 `cgroup.procs` files and 256 `status` files.
 */
const MAX_SCANNED_CGROUPS = 64;
const MAX_SCANNED_PROCESSES = 256;
/** Kernel task names are at most 15 bytes. Anything else is reported as `other`. */
const PROCESS_NAME = /^[A-Za-z0-9._+:-]{1,15}$/;

interface MemorySample {
  at: number;
  opencodeRssBytes: number | null;
  opencodePeakRssBytes: number | null;
  cgroupAnonBytes: number | null;
  cgroupShmemBytes: number | null;
  cgroupFileBytes: number | null;
  largestProcess: { name: string; rssBytes: number } | null;
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function readCount(path: string): number | null {
  const value = readText(path)?.trim();
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** The numeric value of `key value` lines, as in `memory.events` and `memory.stat`. */
function keyedCount(text: string, key: string): number | null {
  for (const line of text.split("\n")) {
    const [name, value, extra] = line.trim().split(/\s+/);
    if (name !== key || extra !== undefined || !value || !/^\d+$/.test(value)) continue;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function readOomKills(cgroupDirectory: string): number | null {
  const events = readText(join(cgroupDirectory, "memory.events"));
  return events === null ? null : keyedCount(events, "oom_kill");
}

/** The unified (v2) cgroup directory of a process, kept inside the cgroup root. */
function cgroupDirectoryOf(pid: number, paths: OpenCodeMemoryKillProbePaths): string | null {
  const membership = readText(join(paths.procRoot, String(pid), "cgroup"));
  if (membership === null) return null;
  const unified = membership.split("\n").find((line) => line.startsWith("0::"));
  if (!unified) return null;
  const root = resolve(paths.cgroupRoot);
  const directory = resolve(root, `.${unified.slice(3).trim()}`);
  return isInside(root, directory) ? directory : null;
}

function isInside(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/** Walks up to the cgroup root and returns the first numeric memory limit. */
function nearestLimit(
  directory: string,
  cgroupRoot: string,
): { directory: string; limitBytes: number; peakBytes: number | null } | null {
  const root = resolve(cgroupRoot);
  for (let current = directory; ; ) {
    const limitBytes = readCount(join(current, "memory.max"));
    if (limitBytes !== null && limitBytes > 0)
      return { directory: current, limitBytes, peakBytes: readCount(join(current, "memory.peak")) };
    if (current === root) return null;
    const parent = resolve(current, "..");
    if (parent === current || !isInside(root, parent)) return null;
    current = parent;
  }
}

/** `VmRSS` and `VmHWM` from `/proc/<pid>/status`, converted from kB to bytes. */
function processMemory(procRoot: string, pid: string): { name: string | null; rssBytes: number | null; peakRssBytes: number | null } | null {
  const status = readText(join(procRoot, pid, "status"));
  if (status === null) return null;
  const kilobytes = (key: string) => {
    const match = new RegExp(`^${key}:\\s+(\\d+) kB$`, "m").exec(status);
    const value = match ? Number(match[1]) * 1024 : null;
    return value !== null && Number.isSafeInteger(value) ? value : null;
  };
  const name = /^Name:\s+(.*)$/m.exec(status)?.[1]?.trim() ?? null;
  return { name, rssBytes: kilobytes("VmRSS"), peakRssBytes: kilobytes("VmHWM") };
}

/**
 * Processes charged to the limited cgroup: the `cgroup.procs` of that cgroup
 * and its descendants. Processes in other cgroups do not use this limit.
 */
function limitedProcesses(limitDirectory: string): string[] {
  const pids: string[] = [];
  const pending = [limitDirectory];
  for (let scannedCgroups = 0; pending.length > 0 && scannedCgroups < MAX_SCANNED_CGROUPS; scannedCgroups++) {
    const directory = pending.shift()!;
    for (const pid of readText(join(directory, "cgroup.procs"))?.split("\n") ?? []) {
      if (!/^\d+$/.test(pid)) continue;
      pids.push(pid);
      if (pids.length >= MAX_SCANNED_PROCESSES) return pids;
    }
    try {
      for (const entry of readdirSync(directory, { withFileTypes: true }))
        if (entry.isDirectory()) pending.push(join(directory, entry.name));
    } catch {
      // An unreadable cgroup has no visible children.
    }
  }
  return pids;
}

/** The process charged to the limit with the largest resident set, other than OpenCode. */
function largestOtherProcess(
  procRoot: string,
  limitDirectory: string,
  opencodePid: string,
): { name: string; rssBytes: number } | null {
  let largest: { name: string; rssBytes: number } | null = null;
  for (const entry of limitedProcesses(limitDirectory)) {
    if (entry === opencodePid) continue;
    const memory = processMemory(procRoot, entry);
    if (!memory || memory.rssBytes === null) continue;
    if (largest && memory.rssBytes <= largest.rssBytes) continue;
    const name = memory.name !== null && PROCESS_NAME.test(memory.name) ? memory.name : "other";
    largest = { name, rssBytes: memory.rssBytes };
  }
  return largest;
}

function sampleFields(sample: MemorySample | null, now: number): Omit<OpenCodeMemoryKillEvidence, "memoryKill" | "memoryLimitBytes" | "memoryPeakBytes"> {
  if (!sample) return {};
  return {
    ...(sample.opencodeRssBytes !== null ? { opencodeRssBytes: sample.opencodeRssBytes } : {}),
    ...(sample.opencodePeakRssBytes !== null ? { opencodePeakRssBytes: sample.opencodePeakRssBytes } : {}),
    ...(sample.cgroupAnonBytes !== null ? { cgroupAnonBytes: sample.cgroupAnonBytes } : {}),
    ...(sample.cgroupShmemBytes !== null ? { cgroupShmemBytes: sample.cgroupShmemBytes } : {}),
    ...(sample.cgroupFileBytes !== null ? { cgroupFileBytes: sample.cgroupFileBytes } : {}),
    ...(sample.largestProcess
      ? { largestProcessName: sample.largestProcess.name, largestProcessRssBytes: sample.largestProcess.rssBytes }
      : {}),
    memorySampleAgeMs: Math.max(0, Math.round(now - sample.at)),
  };
}

/**
 * Records the OOM kill count of a just-started process's cgroup. Returns null
 * when the platform has no readable cgroup v2 memory controller, so callers
 * report nothing rather than a guess. Samples memory only under a numeric
 * memory limit, where an OOM kill can happen.
 */
export function startOpenCodeMemoryKillProbe(
  pid: number,
  paths: OpenCodeMemoryKillProbePaths = DEFAULT_PATHS,
  options: OpenCodeMemoryKillProbeOptions = {},
): OpenCodeMemoryKillProbe | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const directory = cgroupDirectoryOf(pid, paths);
  if (directory === null) return null;
  const baseline = readOomKills(directory);
  if (baseline === null) return null;
  const now = options.now ?? Date.now;
  const limitDirectory = nearestLimit(directory, paths.cgroupRoot)?.directory ?? null;
  const opencodePid = String(pid);
  let lastSample: MemorySample | null = null;
  let stopped = false;

  const sample = () => {
    if (stopped || limitDirectory === null) return;
    const opencode = processMemory(paths.procRoot, opencodePid);
    // OpenCode is gone, or is a zombie whose status has no resident set: keep
    // the sample taken while it was alive, not post-kill totals.
    if (!opencode || opencode.rssBytes === null) return;
    const stat = readText(join(limitDirectory, "memory.stat"));
    lastSample = {
      at: now(),
      opencodeRssBytes: opencode.rssBytes,
      opencodePeakRssBytes: opencode.peakRssBytes,
      cgroupAnonBytes: stat === null ? null : keyedCount(stat, "anon"),
      cgroupShmemBytes: stat === null ? null : keyedCount(stat, "shmem"),
      cgroupFileBytes: stat === null ? null : keyedCount(stat, "file"),
      largestProcess: largestOtherProcess(paths.procRoot, limitDirectory, opencodePid),
    };
  };
  const interval = options.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS;
  const timer = limitDirectory !== null && interval > 0 ? setInterval(sample, interval) : null;
  timer?.unref();
  const stop = () => {
    stopped = true;
    if (timer) clearInterval(timer);
  };

  return {
    sample,
    stop,
    evidence() {
      const current = readOomKills(directory);
      if (current === null) return null;
      const limit = nearestLimit(directory, paths.cgroupRoot);
      return {
        memoryKill: current > baseline ? "observed" : "not_observed",
        ...(limit ? { memoryLimitBytes: limit.limitBytes } : {}),
        ...(limit && limit.peakBytes !== null ? { memoryPeakBytes: limit.peakBytes } : {}),
        ...sampleFields(lastSample, now()),
      };
    },
  };
}
