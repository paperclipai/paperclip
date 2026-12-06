import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { open } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { SSH_RUN_STOP, SSH_RUN_SUPERVISOR } from "./ssh-run-stop.js";

const supported = process.platform === "linux" && spawnSync("python3", ["-c",
  "import os,signal; assert hasattr(os,'pidfd_open') and hasattr(signal,'pidfd_send_signal')"], { env: { PATH: "/usr/bin:/bin" } }).status === 0;
const test = supported ? it : it.skip;
const exec = promisify(execFile);
const children: ChildProcess[] = [];
const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp" };
const identity = () => ({ runId: randomUUID(), companyId: randomUUID(), agentId: randomUUID(), username: process.env.USER || "node" });
async function user() { return (await exec("id", ["-un"], { env })).stdout.trim(); }
function start(code: string, id: ReturnType<typeof identity>, controlled = false) {
  const child = spawn("python3", ["-c", SSH_RUN_SUPERVISOR, "python3", "-c", code], {
    env: { ...env, PAPERCLIP_RUN_ID: id.runId, PAPERCLIP_COMPANY_ID: id.companyId,
      PAPERCLIP_AGENT_ID: id.agentId, PAPERCLIP_SSH_RUN_SUPERVISOR: id.runId },
    stdio: [controlled ? "pipe" : "ignore", "pipe", "pipe"],
  });
  children.push(child);
  return child;
}
async function output(child: ChildProcess) {
  return await new Promise<string>((resolve, reject) => {
    child.stdout!.once("data", data => resolve(String(data).trim()));
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`fixture exited ${code}`)));
  });
}
async function stop(id: ReturnType<typeof identity>) {
  return JSON.parse((await exec("python3", ["-c", SSH_RUN_STOP, JSON.stringify(id)], { env })).stdout);
}
async function closeFixture(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) {
    expect({ code: child.exitCode, signal: child.signalCode }).toEqual({ code: 0, signal: null });
    return;
  }
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", reject);
  });
  child.stdin!.end();
  expect(await exited).toEqual({ code: 0, signal: null });
}
afterEach(() => { for (const child of children.splice(0)) { child.stdin?.end(); child.kill("SIGKILL"); } });

test("stops a supervised run and detached environment-cleared descendants, preserving a bystander", async () => {
  const id = { ...identity(), username: await user() };
  const bystander = spawn("sleep", ["60"], { env, stdio: "ignore" }); children.push(bystander);
  const run = start(`import subprocess, time, json, os
child = subprocess.Popen(['python3','-c','import time; time.sleep(60)'], env={}, start_new_session=True)
print(child.pid, flush=True)
time.sleep(60)`, id);
  const descendant = Number(await output(run));
  expect(descendant).toBeGreaterThan(0);
  const receipt = await stop(id);
  expect(receipt).toMatchObject({ schema: "paperclip.ssh-stop.v1", ...id, state: "stopped" });
  // A zombie is already stopped; kill(0) alone cannot distinguish that case.
  const status = await exec("python3", ["-c", `import os
p='/proc/${descendant}/stat'
print('absent' if not os.path.exists(p) else open(p).read().rsplit(')',1)[1].split()[0])`], { env });
  expect(["absent", "Z", "X"]).toContain(status.stdout.trim());
  expect(() => process.kill(bystander.pid!, 0)).not.toThrow();
}, 15000);

test("refuses a foreign identity without terminating the real run", async () => {
  const id = { ...identity(), username: await user() };
  const run = start("import os, sys; print(os.getpid(), flush=True); sys.stdin.read()", id, true);
  const targetPid = Number(await output(run));
  expect(targetPid).toBeGreaterThan(0);
  try {
    await expect(stop({ ...id, companyId: randomUUID() })).rejects.toThrow();
    expect(() => process.kill(run.pid!, 0)).not.toThrow();
    expect(() => process.kill(targetPid, 0)).not.toThrow();
  } finally {
    // Fixture cleanup is not another account-wide attribution assertion.
    // Only this test owns the input pipe; the supervisor reaps the target.
    await closeFixture(run);
  }
  expect(() => process.kill(targetPid, 0)).toThrow();
}, 15000);

test("refuses a different remote login identity", async () => {
  const target = { ...identity(), username: "definitely-not-this-login" };
  await expect(exec("python3", ["-c", SSH_RUN_STOP, JSON.stringify(target)], {
    env: { ...env, PRIVATE_FIXTURE: "must-not-appear-in-diagnostic" },
  })).rejects.toMatchObject({
    stdout: "",
    stderr: "SSH run stop could not be verified; phase=preflight; probe=preflight\n",
  });
});

