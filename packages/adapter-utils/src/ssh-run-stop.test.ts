import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { SSH_RUN_STOP, SSH_RUN_SUPERVISOR } from "./ssh-run-stop.js";
const exec = promisify(execFile);
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
it.skipIf(process.platform !== "linux")("stops detached environment-cleared descendants and preserves unrelated processes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ssh-containment-"));
  const target = { runId: randomUUID(), companyId: randomUUID(), agentId: randomUUID(), username: os.userInfo().username };
  const file = path.join(root, "child.pid");
  const code = 'import os,sys,time; open(sys.argv[1],"w").write(str(os.getpid())); time.sleep(30)';
  const parent = 'import subprocess,sys; subprocess.Popen([sys.executable,"-c",sys.argv[1],sys.argv[2]],env={},start_new_session=True)';
  const supervisor = spawn("python3", ["-c", SSH_RUN_SUPERVISOR, "python3", "-c", parent, code, file], {
    env: { ...env, PAPERCLIP_RUN_ID: target.runId, PAPERCLIP_COMPANY_ID: target.companyId,
      PAPERCLIP_AGENT_ID: target.agentId, PAPERCLIP_SSH_RUN_SUPERVISOR: target.runId }, stdio: "ignore" });
  const unrelated = spawn("python3", ["-c", "import time; time.sleep(30)"], { env, stdio: "ignore" });
  let pid: number | undefined;
  try {
    const deadline = Date.now() + 5000;
    while (!pid) {
      try { pid = Number(await readFile(file, "utf8")); } catch { /* not ready */ }
      if (Date.now() > deadline) throw new Error("supervised child did not start");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(supervisor.exitCode).toBeNull();
    const result = await exec("python3", ["-c", SSH_RUN_STOP, JSON.stringify(target)], { env, timeout: 12000 });
    const proof = JSON.parse(result.stdout);
    expect(proof).toMatchObject({ ...target, state: "stopped", method: "subreaper" });
    expect(proof.processes.some((entry: { pid: number }) => entry.pid === pid)).toBe(true);
    expect(proof.processes.some((entry: { pid: number }) => entry.pid === unrelated.pid)).toBe(false);
    expect(unrelated.exitCode).toBeNull();
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain("PAPERCLIP_");
  } finally {
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    supervisor.kill("SIGKILL"); unrelated.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
}, 20000);
it("fails closed on a mismatched login without exposing target data", async () => {
  const target = { username: "missing-login-fixture", runId: "private-fixture", companyId: "company-fixture", agentId: "agent-fixture" };
  await expect(exec("python3", ["-c", SSH_RUN_STOP, JSON.stringify(target)], { env }))
    .rejects.toMatchObject({ code: 1, stdout: "", stderr: "SSH run stop could not be verified; phase=preflight; probe=preflight\n" });
});
it.skipIf(process.platform !== "linux")("returns the direct child exit status", async () => {
  await expect(exec("python3", ["-c", SSH_RUN_SUPERVISOR, "python3", "-c", "import sys; sys.exit(7)"], { env })).rejects.toMatchObject({ code: 7 });
});
