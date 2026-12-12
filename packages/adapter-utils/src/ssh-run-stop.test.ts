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

        const stopped = spawnSync("sh", ["-c", buildSshRunStopScript(runId)], { env: baseEnv, encoding: "utf8" });
        expect(stopped.status).toBe(0);
        expect(stopped.stdout).toBe(`${SSH_RUN_STOPPED_MARKER}\n`);
        await vi.waitFor(() => expect(tagged.filter(isAlive)).toEqual([]), { timeout: 5_000 });
        expect(isAlive(other.pid!)).toBe(true);
        const again = spawnSync("sh", ["-c", buildSshRunStopScript(runId)], { env: baseEnv, encoding: "utf8" });
        expect(again.status).toBe(0);
        expect(again.stdout).toBe(`${SSH_RUN_STOPPED_MARKER}\n`);
      } finally {
        agent.kill("SIGKILL");
        other.kill("SIGKILL");
      }
    },
  );

  it("does not confirm a stop when it cannot read process environments", () => {
    const script = buildSshRunStopScript(randomUUID()).replaceAll("/proc", "/nonexistent-proc");
    const result = spawnSync("sh", ["-c", script], { encoding: "utf8" });
    expect(result.status).toBe(3);
    expect(result.stdout).toBe("");
  });

  it("accepts an upper-case run id and rejects one that is not a UUID", () => {
    expect(buildSshRunStopScript(randomUUID().toUpperCase())).toContain("PAPERCLIP_RUN_ID=");
    expect(() => buildSshRunStopScript("x'; rm -rf / #")).toThrow("Invalid run id");
    expect(() => buildSshRunStopScript(`${randomUUID()}x`)).toThrow("Invalid run id");
    expect(() => buildSshRunStopScript(`x${randomUUID()}`)).toThrow("Invalid run id");
  });
});
