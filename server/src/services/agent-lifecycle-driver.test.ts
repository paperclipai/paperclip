import type { Db } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { unprocessable } from "../errors.js";
import type { LifecycleAgent } from "../modules/agent-lifecycle/index.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

const verify = vi.hoisted(() => vi.fn());
vi.mock("./agent-harness-verification.js", () => ({ agentHarnessVerificationService: () => ({ verify }) }));
vi.mock("./heartbeat.js", () => ({ heartbeatService: () => ({}) }));
const { createLifecycleDriver } = await import("./agent-lifecycle-driver.js");

const agent = (pendingPasses?: number): LifecycleAgent => ({ id: "agent", companyId: "company", lifecycleState: "verifying", lifecycleVersion: 1,
  lifecycleRequiredPluginIds: [], lifecycleError: null,
  lifecycleOperation: { id: "operation", hostComplete: false, completedPluginIds: [], attempts: 1, ...(pendingPasses === undefined ? {} : { pendingPasses }) } });

describe("agent verification whose test has not shut down yet", () => {
  const driver = createLifecycleDriver({} as Db, {} as PluginWorkerManager);
  const unconfirmed = unprocessable("still cleaning up", { code: "native_probe_cleanup_pending" });
  beforeEach(() => { verify.mockReset(); });

  it("keeps setting up instead of reporting a failure", async () => {
    verify.mockRejectedValue(unconfirmed);
    expect(await driver.runHost(agent())).toEqual({ pending: "native_probe_cleanup_pending" });
    expect(await driver.runHost(agent(5))).toEqual({ pending: "native_probe_cleanup_pending" });
  });

  it("tells the user once the quiet retries are used up", async () => {
    verify.mockRejectedValue(unconfirmed);
    await expect(driver.runHost(agent(6))).rejects.toMatchObject({ code: "test_environment_starting" });
  });

  it("still reports every other failure at once", async () => {
    const failure = Object.assign(new Error("failed"), { code: "harness_auth_failed" });
    verify.mockRejectedValue(failure);
    await expect(driver.runHost(agent())).rejects.toBe(failure);
  });
});
