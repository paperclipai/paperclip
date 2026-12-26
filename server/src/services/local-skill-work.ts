import { mapWithConcurrency } from "../lib/map-with-concurrency.js";
import { once } from "node:events";
import path from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import { logger } from "../middleware/logger.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";

type Location = { directory: string | null; watchPaths?: readonly string[] };
export type LocalSkillSource = {
  companyId: string;
  skillId: string;
  refresh(signal?: AbortSignal, watch?: (location: Location) => Promise<void>): Promise<void>;
};
type LocalSkills = { listLocalSkillSources(companyId?: string): Promise<LocalSkillSource[]> };
const SOURCE_TIMEOUT_MS = 30_000;
const RETRY_MS = 5_000;

function pollInterval() {
  const seconds = process.env.PAPERCLIP_LOCAL_SKILL_POLL_SECONDS?.trim();
  const ms = Number(seconds) * 1_000;
  return seconds && Number.isSafeInteger(ms) && ms >= 0 ? ms : 60_000;
}

// Only the service determines what this host may watch. Events carry no
// authority: the publisher resolves and checks the source again by ID.
async function watchSource(source: Location, changed: () => void, signal: AbortSignal) {
  const root = path.resolve(source.directory!);
  const watcher = chokidar.watch(root, {
    ignoreInitial: true, followSymlinks: false, atomic: false,
    ignored: watched => {
      const file = path.normalize(watched);
      if (file === root) return false;
      // A disappearing directory must not widen the watch to its parent.
      if (!file.startsWith(root + path.sep) || [".git", "node_modules"].includes(path.basename(file))) return true;
      return source.watchPaths ? !source.watchPaths.some(p => file === p || file.startsWith(p + path.sep)) : false;
    },
  });
  watcher.on("error", () => {
    logger.warn("Local skill watch unavailable. Changes require polling or explicit refresh.");
    void watcher.close();
  });
  try {
    // Read after subscription so even with polling off an edit during the
    // initial walk is either in that read or wakes another pass.
    await once(watcher, "ready", { signal });
    watcher.on("all", (event, file) => {
      if (event === "unlinkDir" && path.normalize(file) === root) void watcher.close();
      changed();
    });
  } catch {
    await watcher.close();
    signal.throwIfAborted();
  }
  return watcher;
}

export function registerLocalSkillWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  skills: LocalSkills,
) {
  const pollMs = pollInterval();
  const watches = new Map<string, { companyId: string; key: string; watcher?: FSWatcher }>();
  // A syscall can outlive its deadline. Do not accumulate more reads on
  // that mount while it is still blocked.
  const running = new Set<string>();
  // A null selection refreshes the company after a topology notification.
  let pending = new Map<string, Set<string> | null>([["*", null]]);
  let pollAt: number | null = null;

  async function refresh(source: LocalSkillSource, parent: AbortSignal) {
    const { skillId, companyId } = source;
    if (parent.aborted || running.has(skillId)) return;
    running.add(skillId);
    if (!watches.has(skillId)) watches.set(skillId, { companyId, key: "" });
    const deadline = new AbortController();
    const signal = AbortSignal.any([parent, deadline.signal]);
    const timeout = setTimeout(() => deadline.abort(), SOURCE_TIMEOUT_MS);
    const work = source.refresh(signal, async location => {
      signal.throwIfAborted();
      const previous = watches.get(skillId);
      const key = JSON.stringify(location);
      if (previous?.key === key && !previous.watcher?.closed) return;
      await previous?.watcher?.close();
      const watcher = location.directory ? await watchSource(location, () => {
        if (!pending.has(companyId)) pending.set(companyId, new Set());
        pending.get(companyId)?.add(skillId);
        worker.wake();
      }, signal) : undefined;
      if (signal.aborted) return watcher?.close();
      watches.set(skillId, { companyId, key, watcher });
    }).finally(() => running.delete(skillId));
    try {
      await Promise.race([work, once(signal, "abort").then(() => signal.throwIfAborted())]);
    } catch {
      if (!parent.aborted) logger.warn("Local skill refresh failed. Waiting for a source event, poll or explicit refresh.");
    } finally {
      clearTimeout(timeout);
    }
  }

  async function discover(companyId: string | undefined, selected: Set<string> | null) {
    const sources = await skills.listLocalSkillSources(companyId);
    const remaining = new Set(sources.map(source => source.skillId));
    for (const [id, entry] of watches) {
      if ((companyId === undefined || companyId === entry.companyId) && !remaining.has(id)) {
        await entry.watcher?.close();
        watches.delete(id);
      }
    }
    return selected ? sources.filter(source => selected.has(source.skillId)) : sources;
  }

  const worker = coordinator.register(DELIVERY_QUEUES.localSkills, {
    coalesceMs: 200,
    retryMs: RETRY_MS,
    pausePassiveMaintenance: true,
    onSettled: hints => { for (const company of hints ?? ["*"]) pending.set(company, null); },
    onStop: () => {
      for (const entry of watches.values()) void entry.watcher?.close();
      watches.clear();
    },
    run: async signal => {
      const batch = pending;
      pending = new Map();
      const all = batch.has("*") || (pollAt !== null && pollAt <= Date.now());
      try {
        const sources = all ? await discover(undefined, null)
          : (await mapWithConcurrency([...batch], 4, ([company, ids]) => discover(company, ids))).flat();
        await mapWithConcurrency(sources, 4, source => refresh(source, signal));
      } catch {
        if (signal.aborted) return;
        pending.set("*", null);
        throw new Error("Local skill reconciliation failed. Retrying from committed sources.");
      }
      // Native notifications have no replay log. Backstop missed events
      // only while this host owns a linked source, never for empty tenants.
      if (!watches.size || !pollMs) pollAt = null;
      else if (all || pollAt === null) pollAt = Date.now() + pollMs;
    },
    hasPending: async allowed => allowed !== false && pending.size > 0,
    nextRunAt: () => pending.size ? Math.min(pollAt ?? Infinity, Date.now() + RETRY_MS) : pollAt,
  });
  return worker;
}
