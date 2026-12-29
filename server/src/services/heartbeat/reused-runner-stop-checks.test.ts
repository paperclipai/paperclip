import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createReusedRunnerStopChecks } from "./reused-runner-stop-checks.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const run = (id: string) => ({ id, processPid: 4242, processStartedAt: new Date(1_000), runnerProfileJson: null });
const runs = (count: number) => Array.from({ length: count }, (_, index) => run(`run-${index}`));

it("reports a runner that is proven stopped in the same sweep", async () => {
  const sweep = createReusedRunnerStopChecks(async () => true);
  expect(await sweep([run("run")])).toEqual({ stopped: new Set(["run"]), recheckAt: new Map() });
});

it("waits at most one second in total for slow checks and uses their result later", async () => {
  const finish: Array<(stopped: boolean) => void> = [];
  const prove = vi.fn(() => new Promise<boolean>(resolve => finish.push(resolve)));
  const sweep = createReusedRunnerStopChecks(prove);
  const started = Date.now();
  const first = sweep(runs(20));
  await vi.advanceTimersByTimeAsync(1_000);
  const result = await first;
  expect(Date.now() - started).toBe(1_000);
  expect(result.stopped.size).toBe(0);
  expect(result.recheckAt.size).toBe(20);
  expect(prove).toHaveBeenCalledTimes(4);
  finish.forEach(resolve => resolve(true));
  await vi.advanceTimersByTimeAsync(0);
  const second = sweep(runs(4));
  expect((await second).stopped.size).toBe(4);
  expect(prove).toHaveBeenCalledTimes(4);
});

it("repeats a refused or failed check only after 30 seconds", async () => {
  const prove = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue(true);
  const sweep = createReusedRunnerStopChecks(prove);
  const refusedAt = Date.now();
  expect((await sweep([run("run")])).recheckAt.get("run")).toBe(refusedAt + 30_000);
  await vi.advanceTimersByTimeAsync(10_000);
  expect((await sweep([run("run")])).stopped.size).toBe(0);
  expect(prove).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(20_000);
  expect((await sweep([run("run")])).stopped).toEqual(new Set(["run"]));
});
