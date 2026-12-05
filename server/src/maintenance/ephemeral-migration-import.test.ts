import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";

describe("offline migration module loading", () => {
  it("loads the maintenance dependency graph in native ESM", async () => {
    await expect(promisify(execFile)(process.execPath, [
      "--import", createRequire(import.meta.url).resolve("tsx"),
      fileURLToPath(new URL("./__tests__/fixtures/ephemeral-migration-import.ts", import.meta.url)),
    ], { timeout: 25_000 })).resolves.toBeDefined();
  });

  it("loads the data migration without preloading heartbeat", async () => {
    vi.resetModules();
    const migration = await import("./ephemeral-migration-data.js");
    expect(migration.migrateEphemeralServerData).toBeTypeOf("function");
  });

  it("loads retry accounting independently", async () => {
    vi.resetModules();
    const recovery = await import("../services/execution-recovery-attempt.js");
    expect(recovery.AGENT_DIRECTORY_WAIT_RETRY_REASON).toBe("agent_directory_busy");
  });

  it("loads agent directory deferral independently", async () => {
    vi.resetModules();
    const deferral = await import("../services/heartbeat/agent-directory-busy.js");
    expect(deferral.AGENT_DIRECTORY_BUSY_RETRY_REASON).toBe("agent_directory_busy");
  });
});
