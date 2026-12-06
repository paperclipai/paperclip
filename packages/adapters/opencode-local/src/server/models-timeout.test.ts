import { afterEach, describe, expect, it, vi } from "vitest";
import * as serverUtils from "@paperclipai/adapter-utils/server-utils";
import {
  discoverOpenCodeModels,
  ensureOpenCodeModelConfiguredAndAvailable,
  listOpenCodeModels,
  resetOpenCodeModelsCacheForTests,
} from "./models.js";

describe("OpenCode model discovery timeout", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetOpenCodeModelsCacheForTests();
  });

  it("returns the full catalog for slow discovery with a process timeout override", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PAPERCLIP_OPENCODE_MODELS_DISCOVERY_TIMEOUT_MS", "60000");
    vi.spyOn(serverUtils, "runChildProcess").mockImplementation(async (_id, _command, _args, options) => ({
      exitCode: options.timeoutSec >= 30 ? 0 : null,
      signal: null,
      timedOut: options.timeoutSec < 30,
      stdout: options.timeoutSec >= 30 ? "xai/grok-4.3\nopenai/gpt-5\n" : "",
      stderr: "",
      pid: 1,
      startedAt: new Date().toISOString(),
    }));

    const models = listOpenCodeModels();
    await vi.runAllTimersAsync();
    await expect(models).resolves.toEqual([
      { id: "openai/gpt-5", label: "openai/gpt-5" },
      { id: "xai/grok-4.3", label: "xai/grok-4.3" },
    ]);
  });

  it("uses the run env override for discovery, refresh, and post-refresh enumeration", async () => {
    vi.stubEnv("PAPERCLIP_OPENCODE_MODELS_DISCOVERY_TIMEOUT_MS", "45000");
    let calls = 0;
    const spy = vi.spyOn(serverUtils, "runChildProcess").mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: ++calls === 1 ? "openai/gpt-5\n" : "xai/grok-4.3\n",
      stderr: "",
      pid: 1,
      startedAt: new Date().toISOString(),
    }));

    await expect(ensureOpenCodeModelConfiguredAndAvailable({
      model: "xai/grok-4.3",
      env: { PAPERCLIP_OPENCODE_MODELS_DISCOVERY_TIMEOUT_MS: "60000" },
    })).resolves.toEqual([{ id: "xai/grok-4.3", label: "xai/grok-4.3" }]);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy.mock.calls.map((call) => call[3].timeoutSec)).toEqual([60, 60, 60]);
  });

  it.each([undefined, "", " ", "0", "-1", "invalid", "Infinity", "NaN", "2147483648", "1e10"])(
    "retains the default timeout for %s",
    async (value) => {
      vi.stubEnv("PAPERCLIP_OPENCODE_MODELS_DISCOVERY_TIMEOUT_MS", value);
      const spy = vi.spyOn(serverUtils, "runChildProcess").mockResolvedValue({
        exitCode: 0, signal: null, timedOut: false, stdout: "xai/grok-4.3\n",
        stderr: "", pid: 1, startedAt: new Date().toISOString(),
      });
      await discoverOpenCodeModels();
      expect(spy.mock.calls[0]?.[3].timeoutSec).toBe(20);
    },
  );

  it("accepts the largest timeout Node can schedule", async () => {
    vi.stubEnv("PAPERCLIP_OPENCODE_MODELS_DISCOVERY_TIMEOUT_MS", "2147483647");
    const spy = vi.spyOn(serverUtils, "runChildProcess").mockResolvedValue({
      exitCode: 0, signal: null, timedOut: false, stdout: "xai/grok-4.3\n",
      stderr: "", pid: 1, startedAt: new Date().toISOString(),
    });
    await discoverOpenCodeModels();
    expect(spy.mock.calls[0]?.[3].timeoutSec).toBe(2147483.647);
  });

  it("keeps slow discovery results cached from when discovery completes", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PAPERCLIP_OPENCODE_MODELS_DISCOVERY_TIMEOUT_MS", "120000");
    const spy = vi.spyOn(serverUtils, "runChildProcess").mockImplementation(async () => {
      vi.advanceTimersByTime(90_000);
      return {
        exitCode: 0, signal: null, timedOut: false, stdout: "xai/grok-4.3\n",
        stderr: "", pid: 1, startedAt: new Date().toISOString(),
      };
    });

    await listOpenCodeModels();
    vi.advanceTimersByTime(30_000);
    await expect(listOpenCodeModels()).resolves.toEqual([
      { id: "xai/grok-4.3", label: "xai/grok-4.3" },
    ]);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("reports the resolved timeout after all attempts time out", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PAPERCLIP_OPENCODE_MODELS_DISCOVERY_TIMEOUT_MS", "30500");
    const spy = vi.spyOn(serverUtils, "runChildProcess").mockResolvedValue({
      exitCode: null, signal: null, timedOut: true, stdout: "",
      stderr: "", pid: 1, startedAt: new Date().toISOString(),
    });
    const assertion = expect(discoverOpenCodeModels()).rejects.toThrow(
      "`opencode models` timed out after 30.5s.",
    );
    await vi.runAllTimersAsync();
    await assertion;
    expect(spy.mock.calls.map((call) => call[3].timeoutSec)).toEqual([30.5, 30.5, 30.5]);
  });
});
