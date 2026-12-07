import { expect, it } from "vitest";
import plugin from "./plugin.js";

it.skipIf(process.env.SANDBOXPLEASE_LIVE_TEST !== "1")("SandboxPlease acquire/exec/stdin/destroy live smoke", async () => {
  if (!process.env.SANDBOXPLEASE_API_KEY) throw new Error("Set SANDBOXPLEASE_API_KEY for the live smoke.");
  const hooks = plugin.definition;
  const params = {
    driverKey: "sandboxplease",
    companyId: "sandboxplease-plugin-smoke",
    environmentId: "sandboxplease-plugin-smoke",
    config: {
      sandbox: process.env.SANDBOXPLEASE_LIVE_SANDBOX ?? "e2b",
      size: "small",
      allowFallbacks: false,
      timeoutMs: 600_000,
    },
  };
  const lease = await hooks.onEnvironmentAcquireLease!({ ...params, runId: "smoke" });
  console.log("acquired", JSON.stringify({ providerLeaseId: lease.providerLeaseId, ...lease.metadata }));
  try {
    const workspace = await hooks.onEnvironmentRealizeWorkspace!({ ...params, lease, workspace: {} });
    const written = await hooks.onEnvironmentExecute!({
      ...params, lease, command: "/bin/sh", args: ["-c", "cat > smoke.txt; printf '%s' \"$SMOKE\" >&2"],
      stdin: "persisted\n", env: { SMOKE: "stderr works" }, cwd: workspace.cwd,
    });
    console.log("write", JSON.stringify(written));
    expect(written).toMatchObject({ exitCode: 0, timedOut: false, stderr: "stderr works" });
    const read = await hooks.onEnvironmentExecute!({ ...params, lease, command: "cat", args: ["smoke.txt"], cwd: workspace.cwd });
    console.log("read", JSON.stringify(read));
    expect(read).toMatchObject({ exitCode: 0, timedOut: false, stdout: "persisted\n" });
    const failed = await hooks.onEnvironmentExecute!({ ...params, lease, command: "sh", args: ["-c", "exit 7"] });
    console.log("exit", JSON.stringify(failed));
    expect(failed).toMatchObject({ exitCode: 7, timedOut: false });
    const slow = await hooks.onEnvironmentExecute!({
      ...params, lease, command: "sh", args: ["-c", "echo started; sleep 20"], timeoutMs: 3000,
    });
    console.log("timeout", JSON.stringify(slow));
    expect(slow).toMatchObject({ exitCode: null, timedOut: true, stdout: "started\n" });
  } finally {
    await hooks.onEnvironmentDestroyLease!({ ...params, providerLeaseId: lease.providerLeaseId, leaseMetadata: lease.metadata });
    const after = await hooks.onEnvironmentExecute!({ ...params, lease, command: "true" });
    console.log("after destroy", JSON.stringify(after));
    expect(after.metadata).toMatchObject({ expired: true });
  }
}, 300_000);

it.skipIf(process.env.SANDBOXPLEASE_LIVE_TEST !== "1")("SandboxPlease pause/resume lease reuse live smoke", async () => {
  const hooks = plugin.definition;
  const params = {
    driverKey: "sandboxplease",
    companyId: "sandboxplease-plugin-smoke",
    environmentId: "sandboxplease-plugin-smoke",
    config: {
      sandbox: process.env.SANDBOXPLEASE_LIVE_SANDBOX ?? "e2b",
      size: "small",
      allowFallbacks: false,
      timeoutMs: 600_000,
      reuseLease: true,
    },
  };
  const lease = await hooks.onEnvironmentAcquireLease!({ ...params, runId: "smoke-reuse" });
  console.log("acquired", JSON.stringify({ providerLeaseId: lease.providerLeaseId, routedProvider: lease.metadata?.routedProvider }));
  try {
    const cwd = String(lease.metadata?.remoteCwd);
    await hooks.onEnvironmentExecute!({ ...params, lease, command: "sh", args: ["-c", "echo kept > reuse.txt"], cwd });
    await hooks.onEnvironmentReleaseLease!({ ...params, providerLeaseId: lease.providerLeaseId, leaseMetadata: lease.metadata });
    const resumed = await hooks.onEnvironmentResumeLease!({ ...params, providerLeaseId: lease.providerLeaseId!, leaseMetadata: lease.metadata });
    console.log("resumed", JSON.stringify({ providerLeaseId: resumed.providerLeaseId, resumedLease: resumed.metadata?.resumedLease }));
    expect(resumed.providerLeaseId).toBe(lease.providerLeaseId);
    const read = await hooks.onEnvironmentExecute!({ ...params, lease: resumed, command: "cat", args: ["reuse.txt"], cwd });
    console.log("read after resume", JSON.stringify(read));
    expect(read).toMatchObject({ exitCode: 0, stdout: "kept\n" });
  } finally {
    await hooks.onEnvironmentDestroyLease!({ ...params, providerLeaseId: lease.providerLeaseId, leaseMetadata: lease.metadata });
  }
}, 300_000);
