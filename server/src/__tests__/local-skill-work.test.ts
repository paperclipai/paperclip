import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import chokidar, { FSWatcher } from "chokidar";
import { afterEach, expect, it, vi } from "vitest";
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import { logger } from "../middleware/logger.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../services/delivery-work-notifications.js";
import { registerLocalSkillWork, type LocalSkillSource } from "../services/local-skill-work.js";

type Source = { companyId: string; skillId: string; directory: string | null; watchPaths?: readonly string[] };
const linked = { companyId: "one", skillId: "skill", directory: "/one/skill" };
const other = { companyId: "two", skillId: "other", directory: "/two/other" };

const stop: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of stop.splice(0)) await close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function start(sources: Source[], options: { native?: boolean; seconds?: string } = {}) {
  vi.stubEnv("PAPERCLIP_LOCAL_SKILL_POLL_SECONDS", options.seconds);
  const watchers: FSWatcher[] = [];
  if (!options.native) {
    vi.useFakeTimers();
    vi.spyOn(chokidar, "watch").mockImplementation(() => {
      const watcher = new FSWatcher();
      watchers.push(watcher);
      queueMicrotask(() => watcher.emit("ready"));
      return watcher;
    });
  }
  const db = {
    execute: async () => [{ xid: "1", status: "committed" }],
    transaction: async (callback: (tx: object) => Promise<unknown>) => callback({ ...db }),
  };
  const owner = installDatabaseWorkSignals(db);
  const notify = (id: string) => owner.transaction(tx => notifyDeliveryWork(tx, DELIVERY_QUEUES.localSkills, id));
  const onError = vi.fn();
  let active = true;
  const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => active, canReconcile: () => true, onError });
  stop.push(() => coordinator.stop());
  const refresh = vi.fn(async (_id: string, _skills: readonly string[], _signal: AbortSignal) => {});
  const list = vi.fn(async (id?: string): Promise<LocalSkillSource[]> => sources
    .filter(s => !id || s.companyId === id)
    .map(({ companyId, skillId, ...location }) => ({
      companyId, skillId,
      async refresh(signal, watch) {
        await watch!(location);
        await refresh(companyId, [skillId], signal!);
      },
    })));
  const worker = registerLocalSkillWork(coordinator, { listLocalSkillSources: list });
  return { worker, watchers, notify, list, refresh, onError, next: coordinator.nextWakeAt, setActive: (value: boolean) => { active = value; } };
}

it("is quiet when empty, discovers a company's first import, catches missed events and stops after deletion", async () => {
  const sources: Source[] = [];
  const work = start(sources);
  await work.worker.ready;
  await vi.advanceTimersByTimeAsync(180_000);
  expect(work.list).toHaveBeenCalledTimes(1);
  expect(work.next()).toBeNull();
  sources.push(linked);
  await work.notify("one");
  await vi.advanceTimersByTimeAsync(200);
  expect(work.list).toHaveBeenLastCalledWith("one");
  expect(work.next()).toBe(Date.now() + 60_000);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(work.refresh).toHaveBeenCalledTimes(2);
  sources.pop();
  await work.notify("one");
  await vi.advanceTimersByTimeAsync(200);
  expect(work.watchers[0].closed).toBe(true);
  expect(work.next()).toBeNull();
});

it("coalesces notifications by source, retaining a write during refresh and a wake during drain with polling disabled", async () => {
  const work = start([linked, { ...linked, skillId: "sibling", directory: "/one/sibling" }, other], { seconds: "0" });
  await work.worker.ready;
  expect(work.next()).toBeNull();
  work.refresh.mockClear();
  const change = () => work.watchers[0].emit("all", "change", "/untrusted");
  work.refresh.mockImplementationOnce(async () => { change(); });
  change(); change();
  await vi.advanceTimersByTimeAsync(200);
  expect(work.refresh).toHaveBeenCalledExactlyOnceWith("one", ["skill"], expect.any(AbortSignal));
  work.setActive(false);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(work.list).toHaveBeenCalledTimes(2);
  work.setActive(true);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(work.refresh).toHaveBeenCalledTimes(2);
  expect(work.next()).toBeNull();
  await work.worker.stop();
  expect(work.watchers.every(w => w.closed)).toBe(true);
});

it("isolates failures without logging paths or retrying an inaccessible folder until the next poll", async () => {
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  const work = start([{ ...linked, directory: null }, other], { seconds: "10" });
  work.refresh.mockRejectedValueOnce(Object.assign(new Error("private-path"), { code: "EACCES" }));
  await work.worker.ready;
  expect(warn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private-path");
  expect(work.refresh).toHaveBeenLastCalledWith("two", ["other"], expect.any(AbortSignal));
  expect(work.next()).toBe(Date.now() + 10_000);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(work.refresh).toHaveBeenCalledTimes(4);
  expect(work.refresh).toHaveBeenNthCalledWith(3, "one", ["skill"], expect.any(AbortSignal));
  await work.worker.stop();
  expect(work.next()).toBeNull();
});

it("publishes other folders while one mount stalls and keeps later events flowing", async () => {
  vi.spyOn(logger, "warn").mockImplementation(() => {});
  const work = start([linked, other], { seconds: "60" });
  const blocked = Promise.withResolvers<void>();
  let stalled!: AbortSignal;
  work.refresh.mockImplementation(async (companyId, _, signal) => {
    if (companyId === linked.companyId) { stalled = signal; await blocked.promise; }
  });
  await vi.advanceTimersByTimeAsync(1);
  expect(work.refresh).toHaveBeenCalledWith("two", ["other"], expect.any(AbortSignal));
  expect(stalled.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(30_000);
  await work.worker.ready;
  expect(stalled.aborted).toBe(true);
  for (const watcher of work.watchers) watcher.emit("all", "change", "SKILL.md");
  await vi.advanceTimersByTimeAsync(200);
  expect(work.refresh.mock.calls.map(([id]) => id).sort()).toEqual(["one", "two", "two"]);
  blocked.resolve();
});

it("retries discovery through the coordinator even with polling disabled", async () => {
  const work = start([linked], { seconds: "0" });
  work.list.mockRejectedValueOnce(new Error("private-path"));
  await work.worker.ready;
  expect(work.onError).toHaveBeenCalledWith(expect.objectContaining({
    message: "Local skill reconciliation failed. Retrying from committed sources.",
  }), DELIVERY_QUEUES.localSkills);
  expect(work.next()).toBe(Date.now() + 5_000);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(work.refresh).toHaveBeenCalledExactlyOnceWith("one", ["skill"], expect.any(AbortSignal));
  expect(work.next()).toBeNull();
});

it("cancels in-flight refresh and waits for it on shutdown", async () => {
  const work = start([linked]);
  let begin!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  work.refresh.mockImplementationOnce(async (_id, _keys, signal) => {
    begin();
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  });
  await started;
  await work.worker.stop();
  expect(work.watchers[0].closed).toBe(true);
  expect(work.next()).toBeNull();
});

it("retires the watcher when its root disappears and picks up its replacement", async () => {
  const sources: Source[] = [linked];
  const work = start(sources, { seconds: "1" });
  await work.worker.ready;
  sources[0] = { ...linked, directory: null };
  work.watchers[0].emit("all", "unlinkDir", linked.directory);
  await vi.advanceTimersByTimeAsync(200);
  expect(work.watchers[0].closed).toBe(true);
  sources[0] = linked;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(work.watchers).toHaveLength(2);
  expect(work.watchers[1].closed).toBe(false);
  expect(work.refresh).toHaveBeenCalledTimes(3);
});

it("continues polling and restores a failed watcher without a new import", async () => {
  vi.spyOn(logger, "warn").mockImplementation(() => {});
  const work = start([linked], { seconds: "3" });
  await work.worker.ready;
  work.watchers[0].emit("error", new Error("watch limit"));
  expect(work.watchers[0].closed).toBe(true);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(work.watchers).toHaveLength(2);
  expect(work.refresh).toHaveBeenCalledTimes(2);
  work.watchers[1].emit("all", "change", "/ignored");
  await vi.advanceTimersByTimeAsync(200);
  expect(work.refresh).toHaveBeenCalledTimes(3);
});

it("observes an atomic replacement in a nested reference with native notifications alone", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "skill-watch-"));
  const references = path.join(directory, "references");
  try {
    await mkdir(references);
    await mkdir(path.join(directory, "other"));
    const file = path.join(references, "guide.md");
    await writeFile(file, "before");
    const watch = vi.spyOn(chokidar, "watch");
    const work = start([{ ...linked, directory, watchPaths: [references] }], { native: true, seconds: "0" });
    await work.worker.ready;
    const watched = watch.mock.results[0].value.getWatched();
    expect(watched[references]).toEqual(["guide.md"]);
    expect(watched[path.join(directory, "other")]).toBeUndefined();
    await writeFile(path.join(directory, "other", "draft"), "after");
    await rename(path.join(directory, "other", "draft"), file);
    await vi.waitFor(() => expect(work.refresh.mock.calls.length).toBeGreaterThan(1), { timeout: 5_000 });
    expect(work.onError).not.toHaveBeenCalled();
    await work.worker.stop();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
