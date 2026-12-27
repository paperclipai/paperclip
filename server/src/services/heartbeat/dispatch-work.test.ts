import { afterEach, describe, expect, it, vi } from "vitest";
import type { registerDeadlineWork } from "../deadline-work.js";
import type { RunDispatchScope } from "../run-dispatch-notifications.js";
import type { WakeRow } from "../recovery/agent-outage/serving-admission.js";

const harness = vi.hoisted(() => ({ task: null as unknown as Parameters<typeof registerDeadlineWork>[2] }));
vi.mock("../deadline-work.js", () => ({
  registerDeadlineWork: (_coordinator: unknown, _queue: unknown, task: typeof harness.task) => {
    harness.task = task;
    return { wake: vi.fn(), reconciliationSnapshot: () => ({ reconciled: true }) };
  },
}));
vi.mock("../task-admission.js", () => ({
  subscribeTaskDrainChanges: () => () => {}, subscribeTaskDrainExpiry: () => () => {},
}));
vi.mock("../recovery/automatic-run-brake.js", async importOriginal => ({
  ...await importOriginal<typeof import("../recovery/automatic-run-brake.js")>(),
  nextAutomaticRunWakeAt: () => null,
  takeDueAutomaticRunWakes: () => ({ all: false, companyIds: [] }),
}));
import { registerQueuedRunDispatchWork } from "./dispatch-work.js";

afterEach(() => { vi.useRealTimers(); });

function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const rows: WakeRow[] = [];
  let globalDeadline: number | null = 10_000;
  const deadlines = new Map<string, number | null>();
  const owner = {
    resumeQueuedRunsAfterDrain: vi.fn(async (_scope?: RunDispatchScope) => {}),
    schedulingSuppressed: async () => false,
    automaticRetryWakes: {
      due: vi.fn(async (scope?: RunDispatchScope) => rows.filter(row => !scope || row.companyId === scope.companyId)),
      next: vi.fn(async (scope?: RunDispatchScope) => scope ? deadlines.get(scope.companyId) ?? null : globalDeadline),
      acknowledge: vi.fn(async (_rows: WakeRow[]) => {}),
    },
  };
  registerQueuedRunDispatchWork({} as never, owner, () => true);
  const task = harness.task;
  const pass = async () => { await task.run(new AbortController().signal); return task.next(); };
  const notify = (companyId: string) => task.onSettled?.(new Set([JSON.stringify({ companyId })]));
  const clear = () => { for (const mock of [owner.resumeQueuedRunsAfterDrain, ...Object.values(owner.automaticRetryWakes)]) mock.mockClear(); };
  return { owner, task, rows, deadlines, pass, notify, clear,
    setGlobalDeadline: (deadline: number | null) => { globalDeadline = deadline; } };
}

describe("durable automatic retry dispatch scopes", () => {
  it("caches a company deadline notified while another company's due read is pending", async () => {
    const f = setup();
    await f.pass(); f.clear();
    let release!: (rows: WakeRow[]) => void;
    f.owner.automaticRetryWakes.due.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    f.notify("a");
    const running = f.pass();
    f.deadlines.set("b", 5_000); f.notify("b");
    release([]);
    expect(await running).toBe(5_000);
    expect(f.owner.resumeQueuedRunsAfterDrain.mock.calls).toEqual([[{ companyId: "a" }], [{ companyId: "b" }]]);
    f.clear();
    expect(await f.pass()).toBe(5_000);
    vi.setSystemTime(5_000); f.setGlobalDeadline(null);
    f.rows.push({ companyId: "b", agentId: "agent-b", wakeAt: 5_000, wakeVersion: "b-wake" });
    await f.pass();
    expect(f.owner.automaticRetryWakes.acknowledge).toHaveBeenLastCalledWith(f.rows);
  });

  it("retries a consumed company's deadline after a next read failure", async () => {
    const f = setup();
    await f.pass(); f.clear();
    f.deadlines.set("tenant", 5_000); f.notify("tenant");
    f.owner.automaticRetryWakes.next.mockRejectedValueOnce(new Error("deadline read failed"));
    await expect(f.pass()).rejects.toThrow("deadline read failed");
    f.clear();
    expect(await f.pass()).toBe(5_000);
    expect(f.owner.automaticRetryWakes.next.mock.calls).toEqual([[{ companyId: "tenant" }]]);
  });

  it("retries global deadline discovery after a startup next read failure", async () => {
    const f = setup();
    f.owner.automaticRetryWakes.next.mockRejectedValueOnce(new Error("deadline read failed"));
    await expect(f.pass()).rejects.toThrow("deadline read failed");
    f.clear();
    expect(await f.pass()).toBe(10_000);
    expect(f.owner.automaticRetryWakes.next.mock.calls).toEqual([[]]);
  });

  it("keeps a tenant notification within that company and reuses the cached global deadline", async () => {
    const f = setup();
    await f.pass(); f.clear();
    f.rows.push({ companyId: "other", agentId: "b", wakeAt: 500, wakeVersion: "other-wake" });
    f.deadlines.set("tenant", 20_000);
    f.notify("tenant");
    expect(await f.pass()).toBe(10_000);
    expect(f.owner.automaticRetryWakes.due.mock.calls).toEqual([[{ companyId: "tenant" }]]);
    expect(f.owner.automaticRetryWakes.next.mock.calls).toEqual([[{ companyId: "tenant" }]]);
    expect(f.owner.resumeQueuedRunsAfterDrain.mock.calls).toEqual([[{ companyId: "tenant" }]]);
    expect(f.owner.automaticRetryWakes.acknowledge).toHaveBeenCalledWith([]);
  });

  it("recovers other tenants at the cached deadline after a tenant clears its own wake", async () => {
    const f = setup();
    await f.pass(); f.clear();
    f.notify("tenant");
    expect(await f.pass()).toBe(10_000);
    f.clear(); vi.setSystemTime(10_000);
    f.rows.push({ companyId: "other", agentId: "b", wakeAt: 10_000, wakeVersion: "exact-wake" });
    f.setGlobalDeadline(30_000);
    expect(await f.pass()).toBe(30_000);
    expect(f.owner.automaticRetryWakes.due.mock.calls).toEqual([[]]);
    expect(f.owner.automaticRetryWakes.next.mock.calls).toEqual([[]]);
    expect(f.owner.resumeQueuedRunsAfterDrain.mock.calls).toEqual([[{ companyId: "other" }]]);
    expect(f.owner.automaticRetryWakes.acknowledge).toHaveBeenCalledWith(f.rows);
  });

  it("moves the cached deadline earlier when a tenant adds a new hold", async () => {
    const f = setup();
    await f.pass(); f.clear();
    f.deadlines.set("tenant", 5_000); f.notify("tenant");
    expect(await f.pass()).toBe(5_000);
    f.clear(); vi.setSystemTime(5_000); f.setGlobalDeadline(null);
    expect(await f.pass()).toBeNull();
    expect(f.owner.automaticRetryWakes.due.mock.calls).toEqual([[]]);
  });

  it("does no durable database reads for an empty pass before the deadline", async () => {
    const f = setup();
    await f.pass(); f.clear();
    expect(await f.pass()).toBe(10_000);
    expect(f.owner.automaticRetryWakes.due).not.toHaveBeenCalled();
    expect(f.owner.automaticRetryWakes.next).not.toHaveBeenCalled();
  });

  it("retains tenant hints and durable wakes when dispatch fails", async () => {
    const f = setup();
    await f.pass(); f.clear(); f.notify("tenant");
    f.rows.push({ companyId: "tenant", agentId: "a", wakeAt: 500, wakeVersion: "exact-wake" });
    f.owner.resumeQueuedRunsAfterDrain.mockRejectedValueOnce(new Error("dispatch failed"));
    await expect(f.pass()).rejects.toThrow("dispatch failed");
    expect(f.owner.automaticRetryWakes.acknowledge).not.toHaveBeenCalled();
    f.clear(); await f.pass();
    expect(f.owner.automaticRetryWakes.due.mock.calls).toEqual([[{ companyId: "tenant" }]]);
    expect(f.owner.automaticRetryWakes.acknowledge).toHaveBeenCalledWith(f.rows);
  });
});
