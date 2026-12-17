import type { Db } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { unprocessable } from "../errors.js";
import type { LifecycleAgent } from "../modules/agent-lifecycle/index.js";
import { NativeEnvironmentProbeCleanupError } from "../vendor/paperclip-runner/index.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

const verify = vi.hoisted(() => vi.fn());
vi.mock("./agent-harness-verification.js", () => ({ agentHarnessVerificationService: () => ({ verify }) }));
vi.mock("./heartbeat.js", () => ({ heartbeatService: () => ({}) }));
const { createLifecycleDriver } = await import("./agent-lifecycle-driver.js");

const agent: LifecycleAgent = { id: "agent", companyId: "company", lifecycleState: "verifying", lifecycleVersion: 1,
  lifecycleRequiredPluginIds: [], lifecycleError: null,
  lifecycleOperation: { id: "operation", hostComplete: false, completedPluginIds: [], attempts: 1 } };

describe("agent verification whose test has not shut down yet", () => {
  const driver = createLifecycleDriver({} as Db, {} as PluginWorkerManager);
  beforeEach(() => { verify.mockReset(); });

  it.each([
    ["a managed AI connection", unprocessable("still cleaning up", { code: "native_probe_cleanup_pending" })],
    ["the host's own account", new NativeEnvironmentProbeCleanupError(new Promise<void>(() => {}), undefined, [new Error("timed out")])],
  ])("keeps setting up instead of reporting a failure (%s)", async (_account, error) => {
    verify.mockRejectedValue(error);
    expect(await driver.runHost(agent)).toEqual({ pending: "native_probe_cleanup_pending" });
  });

  it("keeps setting up when the test's Runner ended early", async () => {
    verify.mockRejectedValue(Object.assign(new Error("failed"), { code: "runner_hello_probe_interrupted" }));
    expect(await driver.runHost(agent)).toEqual({ pending: "runner_hello_probe_interrupted" });
    const after = (pendingPasses: number) => driver.runHost({ ...agent, lifecycleOperation: { ...agent.lifecycleOperation!, pendingPasses } as never });
    expect(await after(1)).toEqual({ pending: "runner_hello_probe_interrupted" });
    expect(await after(2)).toEqual({ pending: "runner_hello_probe_interrupted", problem: "harness_test_interrupted" });
  });

  it("still reports every other failure at once", async () => {
    const failure = Object.assign(new Error("failed"), { code: "harness_auth_failed" });
    verify.mockRejectedValue(failure);
    await expect(driver.runHost(agent)).rejects.toBe(failure);
  });
});
