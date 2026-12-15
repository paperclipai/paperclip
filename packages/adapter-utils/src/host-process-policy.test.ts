import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureAdapterExecutionTargetDirectory, runAdapterExecutionTargetProcess } from "./execution-target.js";
import { setHostProcessRestriction } from "./host-process-policy.js";
import { runChildProcess } from "./server-utils.js";

const options = { cwd: process.cwd(), env: {}, timeoutSec: 10, graceSec: 1, onLog: async () => {} };
const args = ["-e", "process.stdout.write('ran')"];
let restore = () => {};
afterEach(() => restore());

describe("host process policy", () => {
  it("leaves host processes alone when nothing restricts them", async () => {
    expect((await runChildProcess("run-1", process.execPath, args, options)).stdout).toBe("ran");
  });

  it("fails closed on a cloud-managed env when nothing has installed a policy", async () => {
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "test-server-token");
    try {
      await expect(runChildProcess("run-1", process.execPath, args, options))
        .rejects.toMatchObject({ code: "managed_sandbox_host_process_unavailable" });
    } finally { vi.unstubAllEnvs(); }
  });

  it("refuses configured host commands and folders, whichever helper asked", async () => {
    restore = setHostProcessRestriction(() => true);
    const refused = { code: "managed_sandbox_host_process_unavailable" };
    await expect(runChildProcess("run-1", process.execPath, args, options)).rejects.toMatchObject(refused);
    await expect(runAdapterExecutionTargetProcess("run-1", null, process.execPath, args, options)).rejects.toMatchObject(refused);
    await expect(ensureAdapterExecutionTargetDirectory("run-1", null, process.cwd(), options)).rejects.toMatchObject(refused);
  });

  it("still runs Paperclip's own fixed commands", async () => {
    restore = setHostProcessRestriction(() => true);
    expect((await runChildProcess("run-1", process.execPath, args, { ...options, paperclipOwnedCommand: true })).stdout).toBe("ran");
  });

  it("never consults the policy for a sandbox command", async () => {
    const restricted = vi.fn(() => true);
    restore = setHostProcessRestriction(restricted);
    const execute = vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, stdout: "sandbox", stderr: "", pid: null, startedAt: null }));
    const result = await runAdapterExecutionTargetProcess("run-1", {
      kind: "remote", transport: "sandbox", remoteCwd: "/workspace", runner: { execute },
    } as never, "node", args, options);
    expect(result.stdout).toBe("sandbox");
    expect(execute).toHaveBeenCalled();
    expect(restricted).not.toHaveBeenCalled();
  });
});
