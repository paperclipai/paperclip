import { spawn } from "node:child_process";
import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { pluginProcessTitleExecArgv } from "../services/plugin-worker-manager.js";

describe("pluginProcessTitleExecArgv", () => {
  it.skipIf(process.platform !== "linux")("names the worker process after its plugin", async () => {
    const child = spawn(process.execPath, [
      ...pluginProcessTitleExecArgv("paperclip.github-issues"),
      "-e",
      "setTimeout(() => {}, 10_000)",
    ]);
    try {
      await vi.waitFor(
        () => expect(fs.readFileSync(`/proc/${child.pid}/comm`, "utf8").trim()).toBe("ppc-github"),
        { timeout: 5_000 },
      );
    } finally {
      child.kill();
    }
  });
});
