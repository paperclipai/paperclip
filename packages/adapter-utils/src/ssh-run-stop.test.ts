import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { buildSshRunStopScript, SSH_RUN_STOPPED_MARKER } from "./ssh.js";

function isAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe("SSH run stop script", () => {
  it.skipIf(process.platform !== "linux")(
    "kills every process tagged with the run id, including ones that left the group, and confirms none remain",
    async () => {
      const runId = randomUUID();
      const otherRunId = randomUUID();
      const { PAPERCLIP_RUN_ID: _ignored, ...baseEnv } = process.env;
      const agent = spawn("sh", ["-c", "sleep 300 & echo \"bg:$!\"; setsid sleep 300 & echo \"escaped:$!\"; wait"], {
        env: { ...baseEnv, PAPERCLIP_RUN_ID: runId }, stdio: ["ignore", "pipe", "inherit"],
      });
      const other = spawn("sleep", ["300"], { env: { ...baseEnv, PAPERCLIP_RUN_ID: otherRunId }, stdio: "ignore" });
      try {
        let out = "";
        agent.stdout.on("data", (chunk) => { out += String(chunk); });
        await vi.waitFor(() => expect(out).toMatch(/escaped:\d+/), { timeout: 5_000 });
        const tagged = [agent.pid!, Number(out.match(/bg:(\d+)/)?.[1]), Number(out.match(/escaped:(\d+)/)?.[1])];
        await new Promise((resolve) => setTimeout(resolve, 100));

        const stopped = spawnSync("sh", ["-c", buildSshRunStopScript(runId, 60)], { env: baseEnv, encoding: "utf8" });
        expect(stopped.status).toBe(0);
        expect(stopped.stdout).toBe(`${SSH_RUN_STOPPED_MARKER}\n`);
        await vi.waitFor(() => expect(tagged.filter(isAlive)).toEqual([]), { timeout: 5_000 });
        expect(isAlive(other.pid!)).toBe(true);
        const again = spawnSync("sh", ["-c", buildSshRunStopScript(runId, 60)], { env: baseEnv, encoding: "utf8" });
        expect(again.status).toBe(0);
        expect(again.stdout).toBe(`${SSH_RUN_STOPPED_MARKER}\n`);
      } finally {
        agent.kill("SIGKILL");
        other.kill("SIGKILL");
      }
    },
    20_000,
  );

  function pidsRunning(tag: string) {
    const found = spawnSync("sh", ["-c", `for d in /proc/[0-9]*; do tr "\\000" " " < $d/cmdline 2>/dev/null | grep -qxF "sleep ${tag} " && echo \${d#/proc/}; done`], { encoding: "utf8" });
    return found.stdout.split("\n").filter(Boolean).map(Number);
  }

  it.skipIf(process.platform !== "linux")("kills a child that removed the run id from its environment", async () => {
    const runId = randomUUID();
    const tag = String(300 + Math.floor(Math.random() * 1_000_000));
    const { PAPERCLIP_RUN_ID: _ignored, ...baseEnv } = process.env;
    const agent = spawn("sh", ["-c", `env -u PAPERCLIP_RUN_ID sleep ${tag} & echo "bg:$!"; wait`], {
      env: { ...baseEnv, PAPERCLIP_RUN_ID: runId }, stdio: ["ignore", "pipe", "inherit"],
    });
    try {
      let out = "";
      agent.stdout.on("data", (chunk) => { out += String(chunk); });
      await vi.waitFor(() => expect(pidsRunning(tag)).toHaveLength(1), { timeout: 5_000 });
      const stopped = spawnSync("sh", ["-c", buildSshRunStopScript(runId, 60)], { env: baseEnv, encoding: "utf8" });
      expect(stopped.status).toBe(0);
      expect(stopped.stdout).toBe(`${SSH_RUN_STOPPED_MARKER}\n`);
      await vi.waitFor(() => expect(pidsRunning(tag)).toEqual([]), { timeout: 5_000 });
    } finally {
      agent.kill("SIGKILL");
      for (const pid of pidsRunning(tag)) try { process.kill(pid, "SIGKILL"); } catch { void 0; }
    }
  }, 30_000);

  it.skipIf(process.platform !== "linux")("kills untagged children that a run forks while the stop is scanning", async () => {
    const runId = randomUUID();
    const tag = String(300 + Math.floor(Math.random() * 1_000_000));
    const { PAPERCLIP_RUN_ID: _ignored, ...baseEnv } = process.env;
    const agent = spawn("sh", ["-c", `while :; do env -u PAPERCLIP_RUN_ID sleep ${tag} & sleep 0.02; done`], {
      env: { ...baseEnv, PAPERCLIP_RUN_ID: runId }, stdio: "ignore",
    });
    try {
      await vi.waitFor(() => expect(pidsRunning(tag).length).toBeGreaterThan(3), { timeout: 5_000 });
      const stopped = spawnSync("sh", ["-c", buildSshRunStopScript(runId, 60)], { env: baseEnv, encoding: "utf8" });
      expect(stopped.stdout).toBe(`${SSH_RUN_STOPPED_MARKER}\n`);
      expect(pidsRunning(tag)).toEqual([]);
    } finally {
      agent.kill("SIGKILL");
      for (const pid of pidsRunning(tag)) try { process.kill(pid, "SIGKILL"); } catch { void 0; }
    }
  }, 30_000);

  const hiddenPython = "import ctypes,time; ctypes.CDLL(None).prctl(4,0,0,0,0); print('ready', flush=True); time.sleep(300)";
  const withPython = process.platform === "linux" && spawnSync("python3", ["-c", "pass"]).status === 0;

  async function startHidden(script: string, env: NodeJS.ProcessEnv) {
    const child = spawn("sh", ["-c", script], { env, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += String(chunk); });
    try {
      await vi.waitFor(() => expect(out).toMatch(/py:\d+[\s\S]*ready/), { timeout: 10_000 });
    } catch (error) {
      child.kill("SIGKILL");
      const pid = Number(out.match(/py:(\d+)/)?.[1]);
      if (pid) try { process.kill(pid, "SIGKILL"); } catch { void 0; }
      throw error;
    }
    return { child, pid: Number(out.match(/py:(\d+)/)![1]) };
  }

  it.skipIf(!withPython)("does not confirm a stop while a hidden orphan started during the run is alive", async () => {
    const { PAPERCLIP_RUN_ID: _ignored, ...baseEnv } = process.env;
    const hidden = await startHidden(`python3 -c "${hiddenPython}" & echo "py:$!"`, baseEnv);
    try {
      await vi.waitFor(() => expect(spawnSync("sh", ["-c", `grep -q '^PPid:[[:space:]]*1$' /proc/${hidden.pid}/status`]).status).toBe(0),
        { timeout: 5_000 });
      const blocked = spawnSync("sh", ["-c", buildSshRunStopScript(randomUUID(), 60)], { encoding: "utf8" });
      expect(blocked.status).toBe(5);
      expect(blocked.stdout).toBe("");
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      const older = spawnSync("sh", ["-c", buildSshRunStopScript(randomUUID(), 0)], { encoding: "utf8" });
      expect(older.status).toBe(0);
      expect(older.stdout).toBe(`${SSH_RUN_STOPPED_MARKER}\n`);
    } finally {
      try { process.kill(hidden.pid, "SIGKILL"); } catch { void 0; }
    }
  }, 20_000);

  it.skipIf(!withPython)("kills a hidden child of a tagged process and confirms the stop", async () => {
    const runId = randomUUID();
    const { PAPERCLIP_RUN_ID: _ignored, ...baseEnv } = process.env;
    const hidden = await startHidden(`python3 -c "${hiddenPython}" & echo "py:$!"; wait`, { ...baseEnv, PAPERCLIP_RUN_ID: runId });
    try {
      const stopped = spawnSync("sh", ["-c", buildSshRunStopScript(runId, 60)], { encoding: "utf8" });
      expect(stopped.status).toBe(0);
      expect(stopped.stdout).toBe(`${SSH_RUN_STOPPED_MARKER}\n`);
      await vi.waitFor(() => expect(isAlive(hidden.pid)).toBe(false), { timeout: 5_000 });
    } finally {
      hidden.child.kill("SIGKILL");
      try { process.kill(hidden.pid, "SIGKILL"); } catch { void 0; }
    }
  }, 20_000);

  it.skipIf(!withPython)("ignores a hidden process whose parent is readable and not from the run", async () => {
    const { PAPERCLIP_RUN_ID: _ignored, ...baseEnv } = process.env;
    const hidden = await startHidden(`python3 -c "${hiddenPython}" & echo "py:$!"; wait`, baseEnv);
    try {
      const stopped = spawnSync("sh", ["-c", buildSshRunStopScript(randomUUID(), 60)], { encoding: "utf8" });
      expect(stopped.status).toBe(0);
      expect(stopped.stdout).toBe(`${SSH_RUN_STOPPED_MARKER}\n`);
      expect(isAlive(hidden.pid)).toBe(true);
    } finally {
      hidden.child.kill("SIGKILL");
      try { process.kill(hidden.pid, "SIGKILL"); } catch { void 0; }
    }
  }, 20_000);

  it("does not confirm a stop when it cannot read process environments", () => {
    const script = buildSshRunStopScript(randomUUID(), 60).replaceAll("/proc", "/nonexistent-proc");
    const result = spawnSync("sh", ["-c", script], { encoding: "utf8" });
    expect(result.status).toBe(3);
    expect(result.stdout).toBe("");
  });

  it("accepts an upper-case run id and rejects one that is not a UUID", () => {
    expect(buildSshRunStopScript(randomUUID().toUpperCase(), 60)).toContain("PAPERCLIP_RUN_ID=");
    expect(() => buildSshRunStopScript("x'; rm -rf / #", 60)).toThrow("Invalid run id");
    expect(() => buildSshRunStopScript(`${randomUUID()}x`, 60)).toThrow("Invalid run id");
    expect(() => buildSshRunStopScript(`x${randomUUID()}`, 60)).toThrow("Invalid run id");
    expect(() => buildSshRunStopScript(randomUUID(), -1)).toThrow("Invalid run age");
    expect(() => buildSshRunStopScript(randomUUID(), 1.5)).toThrow("Invalid run age");
  });
});
