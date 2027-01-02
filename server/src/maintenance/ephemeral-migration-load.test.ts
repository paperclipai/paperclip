import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";

beforeEach(() => { vi.resetModules(); });

it("loads the offline migration graph in native ESM", () => {
  const child = spawnSync(process.execPath, [
    "--import", fileURLToPath(import.meta.resolve("tsx")),
    fileURLToPath(new URL("./fixtures/ephemeral-migration-load.ts", import.meta.url)),
  ], { encoding: "utf8", timeout: 25_000 });
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
});

it("loads offline migration data without preloading heartbeat", async () => {
  const migration = await import("./ephemeral-migration-data.js");
  expect(migration.migrateEphemeralServerData).toBeTypeOf("function");
});

it("initializes execution recovery's agent directory retry reason independently", async () => {
  const recovery = await import("../services/execution-recovery-attempt.js");
  expect(recovery.AGENT_DIRECTORY_WAIT_RETRY_REASON).toBe("agent_directory_busy");
});

it("initializes heartbeat's agent directory retry reason independently", async () => {
  const directory = await import("../services/heartbeat/agent-directory-busy.js");
  expect(directory.AGENT_DIRECTORY_BUSY_RETRY_REASON).toBe("agent_directory_busy");
});

it("initializes run dispatch's agent directory retry reason independently", async () => {
  const dispatch = await import("../modules/run-dispatch/index.js");
  expect(dispatch.AGENT_DIRECTORY_BUSY_RETRY_REASON).toBe("agent_directory_busy");
});
