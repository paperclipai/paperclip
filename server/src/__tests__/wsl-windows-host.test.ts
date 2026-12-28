import type { ChildProcess, ExecFileOptions, SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { createWindowsHostQuery } from "../middleware/wsl-windows-host.js";

const children = vi.hoisted(() => [] as ChildProcess[]);

// Substitute the two platform commands. Keep the OS child, pipes, timers,
// signals and close events real on every platform that runs the suite.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const fixture = `
    const lines = require("node:readline").createInterface({ input: process.stdin });
    lines.on("line", line => {
      const [tag, port] = line.split("|");
      process.stdout.write(tag + "|");
      if (port === "3102") {
        // Keep running after EOF. Only terminating the process can unblock it.
        setInterval(() => {}, 1000);
        return;
      }
      setImmediate(() => process.stdout.write("54321:" + port + "\\r\\n"));
    });
  `;
  return {
    ...actual,
    execFile(file: string, args: string[], options: ExecFileOptions, done: Parameters<typeof actual.execFile>[3]) {
      if (file === "/usr/bin/wslinfo") args = ["-e", "console.log('mirrored')"];
      return actual.execFile(file === "/usr/bin/wslinfo" ? process.execPath : file, args, options, done);
    },
    spawn(file: string, args: string[], options: SpawnOptions) {
      if (!file.endsWith("/powershell.exe")) return actual.spawn(file, args, options);
      const worker = actual.spawn(process.execPath, ["-e", fixture], options);
      children.push(worker);
      return worker;
    },
  };
});

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

it("reuses a real child for successive snapshots and reaps it after a blocked reply", async () => {
  const query = createWindowsHostQuery("1234:133701234567890123")!;
  expect(await query([3100], performance.now() + 5000)).toEqual(new Set(["54321:3100"]));
  expect(await query([3101], performance.now() + 5000)).toEqual(new Set(["54321:3101"]));
  expect(children).toHaveLength(1);

  const child = children[0]!;
  const closed = once(child, "close");
  const partial = once(child.stdout!, "data");
  const blocked = query([3102], performance.now() + 500);
  const [prefix] = await partial;
  expect(prefix.toString()).toBe("3|");
  expect(await blocked).toBeNull();
  await closed;
  expect(child.killed).toBe(true);
  expect(child.stdin!.destroyed).toBe(true);
  expect(child.stdout!.destroyed).toBe(true);
}, 15_000);
