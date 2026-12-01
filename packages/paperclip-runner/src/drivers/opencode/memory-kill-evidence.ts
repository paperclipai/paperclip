import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Kernel memory evidence for an `opencode serve` process that died by signal.
 *
 * A SIGKILL alone does not say who sent it. The cgroup v2 `oom_kill` counter
 * does: it counts processes in the cgroup (and its descendants) that any OOM
 * killer stopped. Runner records the counter when OpenCode starts and compares
 * it after the process is gone. Only kernel numbers are reported, never text.
 */
export interface OpenCodeMemoryKillEvidence {
  /** Whether the kernel recorded an OOM kill in OpenCode's cgroup after launch. */
  memoryKill: "observed" | "not_observed";
  /** The nearest memory limit that applies to OpenCode's cgroup, if any. */
  memoryLimitBytes?: number;
  /** Peak memory use of the cgroup that holds that limit, if reported. */
  memoryPeakBytes?: number;
}

export interface OpenCodeMemoryKillProbe {
  evidence(): OpenCodeMemoryKillEvidence | null;
}

export interface OpenCodeMemoryKillProbePaths {
  cgroupRoot: string;
  procRoot: string;
}

const DEFAULT_PATHS: OpenCodeMemoryKillProbePaths = {
  cgroupRoot: "/sys/fs/cgroup",
  procRoot: "/proc",
};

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

function readOomKills(cgroupDirectory: string): number | null {
  const events = readText(join(cgroupDirectory, "memory.events"));
  if (events === null) return null;
  for (const line of events.split("\n")) {
    const match = /^oom_kill (\d+)$/.exec(line.trim());
    if (!match) continue;
    const parsed = Number(match[1]);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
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
): { limitBytes: number; peakBytes: number | null } | null {
  const root = resolve(cgroupRoot);
  for (let current = directory; ; ) {
    const limitBytes = readCount(join(current, "memory.max"));
    if (limitBytes !== null && limitBytes > 0)
      return { limitBytes, peakBytes: readCount(join(current, "memory.peak")) };
    if (current === root) return null;
    const parent = resolve(current, "..");
    if (parent === current || !isInside(root, parent)) return null;
    current = parent;
  }
}

/**
 * Records the OOM kill count of a just-started process's cgroup. Returns null
 * when the platform has no readable cgroup v2 memory controller, so callers
 * report nothing rather than a guess.
 */
export function startOpenCodeMemoryKillProbe(
  pid: number,
  paths: OpenCodeMemoryKillProbePaths = DEFAULT_PATHS,
): OpenCodeMemoryKillProbe | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const directory = cgroupDirectoryOf(pid, paths);
  if (directory === null) return null;
  const baseline = readOomKills(directory);
  if (baseline === null) return null;
  return {
    evidence() {
      const current = readOomKills(directory);
      if (current === null) return null;
      const limit = nearestLimit(directory, paths.cgroupRoot);
      return {
        memoryKill: current > baseline ? "observed" : "not_observed",
        ...(limit ? { memoryLimitBytes: limit.limitBytes } : {}),
        ...(limit && limit.peakBytes !== null ? { memoryPeakBytes: limit.peakBytes } : {}),
      };
    },
  };
}
