import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";

describe("offline migration module initialization", () => {
  it("loads the maintenance dependency graph in a fresh process", async () => {
    await expect(promisify(execFile)(process.execPath, [
      "--import", createRequire(import.meta.url).resolve("tsx"),
      fileURLToPath(new URL("./fixtures/ephemeral-migration-load.ts", import.meta.url)),
    ], { timeout: 25_000 })).resolves.toBeDefined();
  }, 30_000);

  it("initializes recovery's retry reason without preloading other services", async () => {
    vi.resetModules();
    const recovery = await import("../services/execution-recovery-attempt.js");
    expect(recovery.AGENT_DIRECTORY_WAIT_RETRY_REASON).toBe("agent_directory_busy");
  });

  it("initializes directory deferral's retry reason without preloading other services", async () => {
    vi.resetModules();
    const directory = await import("../services/heartbeat/agent-directory-busy.js");
    expect(directory.AGENT_DIRECTORY_BUSY_RETRY_REASON).toBe("agent_directory_busy");
  });
});
