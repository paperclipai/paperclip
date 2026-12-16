import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentControllerBootId } from "./controller-process-identity.js";
import { confirmedWindowsAdapterExit, localAdapterProcessSpace } from "./windows-adapter-exit.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const ended = () => ({
  controllerBootId: currentControllerBootId(), processPid: 12345, processGroupId: null,
  processHostHash: localAdapterProcessSpace(), processStartedAt: new Date(1000),
  finishedAt: new Date(2000), status: "failed", exitCode: 1, runtimeMode: "legacy",
});

it.runIf(process.platform === "win32")("confirms an actual Windows child exit without signalling a live process", async () => {
  const child = spawn(process.execPath, ["-e", "process.exit(1)"], { windowsHide: true, stdio: "ignore" });
  const [exitCode] = await once(child, "close");
  expect(exitCode).toBe(1);
  expect(confirmedWindowsAdapterExit({ ...ended(), processPid: child.pid!, exitCode })).toBe(true);
  expect(confirmedWindowsAdapterExit({ ...ended(), processPid: process.pid })).toBe(false);
});

describe("Windows continuation after a local adapter exit", () => {
  beforeEach(() => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error(), { code: "ESRCH" }); });
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    vi.restoreAllMocks();
  });
  it("only accepts a confirmed missing PID from this controller's completed adapter", () => {
    expect(confirmedWindowsAdapterExit(ended())).toBe(true);
    expect(process.kill).toHaveBeenCalledExactlyOnceWith(12345, 0);
    vi.mocked(process.kill).mockReturnValue(true);
    expect(confirmedWindowsAdapterExit(ended())).toBe(false);
    vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(new Error(), { code: "EPERM" }); });
    expect(confirmedWindowsAdapterExit(ended())).toBe(false);
  });
  it("does not probe remote, previous, incomplete, or grouped runs", () => {
    for (const change of [
      { processHostHash: "unknown" }, { processHostHash: "remote" }, { processHostHash: null },
      { processHostHash: "win32:old" }, { controllerBootId: "other" }, { processGroupId: 12345 },
      { processPid: null }, { processPid: -1 }, { processStartedAt: null }, { status: "running" },
      { finishedAt: null }, { finishedAt: new Date(500) }, { exitCode: null }, { runtimeMode: "native" },
    ]) expect(confirmedWindowsAdapterExit({ ...ended(), ...change })).toBe(false);
    expect(process.kill).not.toHaveBeenCalled();
  });
});
