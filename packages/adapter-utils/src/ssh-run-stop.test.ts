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
  );

  it.skipIf(process.platform !== "linux" || spawnSync("python3", ["-c", "pass"]).status !== 0)(
    "does not confirm a stop while a process started during the run hides its environment",
    async () => {
      const hidden = spawn("python3", ["-c",
        "import ctypes,sys,time; ctypes.CDLL(None).prctl(4,0,0,0,0); print('ready', flush=True); time.sleep(300)"],
      { stdio: ["ignore", "pipe", "inherit"] });
      try {
        let out = "";
        hidden.stdout.on("data", (chunk) => { out += String(chunk); });
        await vi.waitFor(() => expect(out).toContain("ready"), { timeout: 5_000 });
        const blocked = spawnSync("sh", ["-c", buildSshRunStopScript(randomUUID(), 60)], { encoding: "utf8" });
        expect(blocked.status).toBe(5);
        expect(blocked.stdout).toBe("");
        await new Promise((resolve) => setTimeout(resolve, 2_100));
        const older = spawnSync("sh", ["-c", buildSshRunStopScript(randomUUID(), 0)], { encoding: "utf8" });
        expect(older.status).toBe(0);
        expect(older.stdout).toBe(`${SSH_RUN_STOPPED_MARKER}\n`);
      } finally {
        hidden.kill("SIGKILL");
      }
    },
    20_000,
  );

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
