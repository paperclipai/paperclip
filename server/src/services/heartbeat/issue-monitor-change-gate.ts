import {
  PROVIDER_QUOTA_MONITOR_SERVICE_NAME,
  type IssueExecutionMonitorPolicy,
  type IssueExecutionMonitorTarget,
  type MonitorTargetFingerprint,
} from "@paperclipai/shared";

export type MonitorFingerprintSnapshot = Record<string, MonitorTargetFingerprint>;

export type MonitorGateReason =
  | "first_check"
  | "last_attempt"
  | "timeout"
  | "skip_limit"
  | "head_changed"
  | "state_changed"
  | "ci_changed"
  | "reviews_changed"
  | "ci_failing"
  | "base_changed"
  | "targets_closed"
  | "unchanged";

export interface MonitorGateDecision {
  action: "wake" | "skip";
  reason: MonitorGateReason;
}

export interface MonitorFingerprintProvider {
  fingerprint(target: IssueExecutionMonitorTarget, options?: { signal?: AbortSignal }): Promise<MonitorTargetFingerprint>;
}

export type MonitorTargetRead = { ok: true; snapshot: MonitorFingerprintSnapshot } | { ok: false; error: string };

export const MAX_MONITOR_CONSECUTIVE_SKIPS = 24;
export const DEFAULT_MONITOR_RECHECK_INTERVAL_MS = 15 * 60_000;
export const MIN_MONITOR_RECHECK_INTERVAL_MS = 60_000;
export const MAX_MONITOR_BACKOFF_INTERVAL_MS = 60 * 60_000;
export const MONITOR_TARGET_READ_CONCURRENCY = 4;
export const MONITOR_TARGET_READ_STAGE_MS = 30_000;
export const MONITOR_DIRECT_TARGET_READ_MS = 5_000;

export function monitorTargetKey(target: IssueExecutionMonitorTarget): string {
  return `${target.forge}|${target.repo}|${target.pr}`;
}

export function monitorGateTargets(monitor: IssueExecutionMonitorPolicy | null | undefined): IssueExecutionMonitorTarget[] {
  if (!monitor || monitor.serviceName === PROVIDER_QUOTA_MONITOR_SERVICE_NAME) return [];
  return monitor.targets ?? [];
}

export function decideMonitorGate(input: {
  targets: IssueExecutionMonitorTarget[];
  current: MonitorFingerprintSnapshot;
  previous: MonitorFingerprintSnapshot | null | undefined;
  nextAttemptCount: number;
  maxAttempts: number | null | undefined;
  timeoutAt: string | null | undefined;
  skipCount: number | null | undefined;
  now: Date;
}): MonitorGateDecision {
  const keys = input.targets.map(monitorTargetKey);
  if (!input.previous || keys.some((key) => !input.previous![key])) return { action: "wake", reason: "first_check" };
  if (input.maxAttempts != null && input.nextAttemptCount >= input.maxAttempts) {
    return { action: "wake", reason: "last_attempt" };
  }
  if (input.timeoutAt && Date.parse(input.timeoutAt) <= input.now.getTime()) return { action: "wake", reason: "timeout" };
  if ((input.skipCount ?? 0) >= MAX_MONITOR_CONSECUTIVE_SKIPS) return { action: "wake", reason: "skip_limit" };

  for (const key of keys) {
    const previous = input.previous[key]!;
    const current = input.current[key];
    if (!current) return { action: "wake", reason: "first_check" };
    if (current.head !== previous.head) return { action: "wake", reason: "head_changed" };
    if (current.state !== previous.state) return { action: "wake", reason: "state_changed" };
    if (current.ci !== previous.ci) return { action: "wake", reason: "ci_changed" };
    if (current.reviews !== previous.reviews) return { action: "wake", reason: "reviews_changed" };
    if (current.state === "open" && current.ci === "failure") return { action: "wake", reason: "ci_failing" };
    if (current.base !== previous.base && current.ci !== "pending") return { action: "wake", reason: "base_changed" };
  }
  if (keys.every((key) => input.current[key]!.state !== "open")) return { action: "wake", reason: "targets_closed" };
  return { action: "skip", reason: "unchanged" };
}

export function nextUnchangedMonitorCheckAt(input: {
  now: Date;
  nextCheckAt: Date;
  scheduledAt: Date | null;
  lastTriggeredAt: Date | null;
  timeoutAt: Date | null;
}): Date {
  const anchor = input.scheduledAt ?? input.lastTriggeredAt;
  const armedInterval = anchor ? input.nextCheckAt.getTime() - anchor.getTime() : 0;
  const currentInterval = armedInterval > 0
    ? Math.max(armedInterval, MIN_MONITOR_RECHECK_INTERVAL_MS)
    : DEFAULT_MONITOR_RECHECK_INTERVAL_MS;
  const intervalMs = Math.min(currentInterval * 2, Math.max(currentInterval, MAX_MONITOR_BACKOFF_INTERVAL_MS));
  const next = new Date(input.now.getTime() + intervalMs);
  if (input.timeoutAt && input.timeoutAt > input.now && input.timeoutAt < next) return input.timeoutAt;
  return next;
}

export async function fingerprintMonitorTargets(
  provider: MonitorFingerprintProvider,
  targets: IssueExecutionMonitorTarget[],
  signal?: AbortSignal,
): Promise<MonitorTargetRead> {
  try {
    const unique = [...new Map(targets.map((target) => [monitorTargetKey(target), target])).values()];
    const reads = Promise.all(unique.map((target) => provider.fingerprint(target, { signal })));
    reads.catch(() => undefined);
    const fingerprints = signal
      ? await Promise.race([
        reads,
        new Promise<never>((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      ])
      : await reads;
    const snapshot: MonitorFingerprintSnapshot = {};
    unique.forEach((target, index) => {
      snapshot[monitorTargetKey(target)] = fingerprints[index]!;
    });
    return { ok: true, snapshot };
  } catch (error) {
    if (signal?.aborted) return { ok: false, error: "forge read did not finish within the monitor read stage" };
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export interface PrefetchedMonitorTargetRead {
  targetKeys: string;
  read: Promise<MonitorTargetRead>;
}

export function monitorTargetKeys(targets: IssueExecutionMonitorTarget[]): string {
  return targets.map(monitorTargetKey).join("\n");
}

export function prefetchMonitorTargetReads(
  provider: MonitorFingerprintProvider,
  rows: Array<{ id: string; targets: IssueExecutionMonitorTarget[] }>,
  options: { concurrency?: number; stageMs?: number } = {},
): Map<string, PrefetchedMonitorTargetRead> {
  const concurrency = Math.max(1, options.concurrency ?? MONITOR_TARGET_READ_CONCURRENCY);
  const stage = new AbortController();
  const stageTimer = setTimeout(() => stage.abort(), options.stageMs ?? MONITOR_TARGET_READ_STAGE_MS);
  stageTimer.unref?.();
  const pending = rows.filter((row) => row.targets.length > 0);
  const reads = new Map<string, PrefetchedMonitorTargetRead>();
  const targetReads = new Map<string, Promise<MonitorTargetFingerprint>>();
  const sharedProvider: MonitorFingerprintProvider = {
    fingerprint(target, readOptions) {
      const key = monitorTargetKey(target);
      let read = targetReads.get(key);
      if (!read) {
        read = provider.fingerprint(target, readOptions);
        read.catch(() => undefined);
        targetReads.set(key, read);
      }
      return read;
    },
  };
  const starts: Array<() => void> = [];
  let active = 0;

  function startNext() {
    while (active < concurrency && starts.length > 0) {
      active += 1;
      starts.shift()!();
    }
    if (active === 0 && starts.length === 0) clearTimeout(stageTimer);
  }

  for (const row of pending) {
    const read = new Promise<MonitorTargetRead>((resolve) => {
      starts.push(() => {
        const settle = (result: MonitorTargetRead) => {
          active -= 1;
          resolve(result);
          startNext();
        };
        if (stage.signal.aborted) {
          settle({ ok: false, error: "forge read did not start within the monitor read stage" });
          return;
        }
        void fingerprintMonitorTargets(sharedProvider, row.targets, stage.signal).then(settle);
      });
    });
    reads.set(row.id, { targetKeys: monitorTargetKeys(row.targets), read });
  }
  startNext();
  return reads;
}
