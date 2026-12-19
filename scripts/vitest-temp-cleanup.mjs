import { chmodSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

export function findRetainedPostgresDir(directory) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  if (entries.some((entry) => entry.isFile() && entry.name === "postmaster.pid")) return directory;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = findRetainedPostgresDir(path.join(directory, entry.name));
    if (found) return found;
  }
  return null;
}

export function removeTestRoot(testRoot) {
  const retained = findRetainedPostgresDir(testRoot);
  if (retained) {
    console.warn(`[test:run] keeping ${testRoot}: it contains a retained PostgreSQL data directory at ${retained}`);
    return;
  }
  const makeWritable = (directory) => {
    chmodSync(directory, 0o700);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) makeWritable(path.join(directory, entry.name));
    }
  };
  try {
    makeWritable(testRoot);
    rmSync(testRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    if (error?.code !== "ENOENT") console.warn(`[test:run] could not remove ${testRoot}: ${error.message}`);
  }
}

export function trackRunRoots(proc = process) {
  const tracker = { stopSignal: null, activeRuns: new Set() };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    proc.once(signal, () => {
      tracker.stopSignal = signal;
      const children = [...tracker.activeRuns].filter((run) => run.child);
      if (children.length > 0) {
        for (const run of children) run.child.kill(signal);
        return;
      }
      for (const run of tracker.activeRuns) removeTestRoot(run.testRoot);
      if (proc.listenerCount(signal) > 0) return;
      proc.kill(proc.pid, signal);
    });
  }
  return tracker;
}
