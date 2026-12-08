import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";

const shellMock = vi.hoisted(() => vi.fn());

vi.mock("@paperclipai/adapter-utils/execution-target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/adapter-utils/execution-target")>()),
  runAdapterExecutionTargetShellCommand: shellMock,
}));

import { createCopilotUsageFile } from "./usage-file.js";

const remoteTarget = {
  kind: "remote",
  transport: "sandbox",
  remoteCwd: "/workspace",
} as unknown as AdapterExecutionTarget;

describe("createCopilotUsageFile (local)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-usage-file-test-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("reads back what the CLI wrote and removes it", async () => {
    const file = createCopilotUsageFile({
      runId: "run-1",
      attempt: 2,
      target: null,
      localDir: dir,
      remoteDir: "/unused",
      remoteCwd: "/unused",
    });
    expect(file.path).toBe(path.join(dir, "usage-2.json"));
    await expect(file.read()).resolves.toBeNull();

    await fs.writeFile(file.path, '{"totalNanoAiu":1}');
    await expect(file.read()).resolves.toBe('{"totalNanoAiu":1}');

    await file.remove();
    await expect(file.read()).resolves.toBeNull();
    await expect(file.remove()).resolves.toBeUndefined();
  });

  it("gives each attempt its own file", () => {
    const base = { runId: "r", target: null, localDir: dir, remoteDir: "/x", remoteCwd: "/x" };
    expect(createCopilotUsageFile({ ...base, attempt: 1 }).path).not.toBe(
      createCopilotUsageFile({ ...base, attempt: 2 }).path,
    );
  });
});

describe("createCopilotUsageFile (remote)", () => {
  beforeEach(() => {
    shellMock.mockReset();
  });

  const input = {
    runId: "run-9",
    attempt: 1,
    target: remoteTarget,
    localDir: "/unused",
    remoteDir: "/runtime/root",
    remoteCwd: "/workspace",
  };

  it("cats the file inside the remote environment", async () => {
    shellMock.mockResolvedValue({ exitCode: 0, timedOut: false, stdout: '{"a":1}', stderr: "" });
    const file = createCopilotUsageFile(input);

    expect(file.path).toBe("/runtime/root/copilot-usage-run-9-1.json");
    await expect(file.read()).resolves.toBe('{"a":1}');
    expect(shellMock).toHaveBeenCalledWith(
      "run-9",
      remoteTarget,
      "cat '/runtime/root/copilot-usage-run-9-1.json'",
      expect.objectContaining({ cwd: "/workspace", env: {} }),
    );
  });

  it.each([
    ["a failed cat", { exitCode: 1, timedOut: false, stdout: "", stderr: "No such file" }],
    ["a timed out cat", { exitCode: null, timedOut: true, stdout: "", stderr: "" }],
    ["an empty file", { exitCode: 0, timedOut: false, stdout: "  \n", stderr: "" }],
  ])("returns null for %s", async (_label, result) => {
    shellMock.mockResolvedValue(result);
    await expect(createCopilotUsageFile(input).read()).resolves.toBeNull();
  });

  it("treats a transport error as no report and never throws on cleanup", async () => {
    shellMock.mockImplementation(async () => {
      throw new Error("ssh down");
    });
    const file = createCopilotUsageFile(input);
    await expect(file.read()).resolves.toBeNull();
    await expect(file.remove()).resolves.toBeUndefined();
  });

  it("removes the file with rm -f", async () => {
    shellMock.mockResolvedValue({ exitCode: 0, timedOut: false, stdout: "", stderr: "" });
    await createCopilotUsageFile(input).remove();
    expect(shellMock.mock.calls[0]?.[2]).toBe("rm -f -- '/runtime/root/copilot-usage-run-9-1.json'");
  });
});
