import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  REMOTE_RUNNER_CHILD_LAUNCH_SCRIPT, REMOTE_RUNNER_LAUNCH_SCRIPT, REMOTE_RUNNER_PROCESS_STDERR_FILE,
  REMOTE_RUNNER_PROCESS_STDERR_MAX_BYTES, REMOTE_RUNNER_PROCESS_STDERR_TRIM_BYTES,
} from "./native-session-executor.js";

/** Runs the launch writer as the remote launcher does, with a Node child standing in for runnerd. */
async function launch(root: string, childSource: string, script = REMOTE_RUNNER_CHILD_LAUNCH_SCRIPT) {
  const child = spawn("/bin/sh", ["-c", script, "paperclip-runner-child", join(root, "state", "identity"), "nonce", "runner-id",
    join(root, "diagnostics"), process.execPath, "-e", childSource, "--", "--runner-id", "runner-id"],
  { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  const code = await new Promise<number | null>(resolve => child.once("exit", resolve));
  return { code, stderr, pid: child.pid! };
}

describe("remote runnerd stderr evidence", () => {
  it("keeps runnerd's stderr in its private diagnostics directory and still writes the identity marker", async () => {
    const root = await mkdtemp(join(tmpdir(), "runner-launch-stderr-"));
    try {
      await mkdir(join(root, "state"));
      const result = await launch(root, 'process.stderr.write("paperclip-runnerd: lease expired\\n"); process.exit(3)');
      expect(result.code).toBe(3);
      // Nothing reaches the launcher's own stderr; the reason stays in the sandbox file.
      expect(result.stderr).toBe("");
      const file = join(root, "diagnostics", REMOTE_RUNNER_PROCESS_STDERR_FILE);
      expect(await readFile(file, "utf8")).toBe("paperclip-runnerd: lease expired\n");
      expect((await stat(file)).mode & 0o077).toBe(0);
      expect((await readFile(join(root, "state", "identity"), "utf8")).split("\n")[1]).toBe(String(result.pid));
      // A second launch appends: the earlier exit reason survives the relaunch.
      await launch(root, 'process.stderr.write("second\\n")');
      expect(await readFile(file, "utf8")).toBe("paperclip-runnerd: lease expired\nsecond\n");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rotates an oversized file at launch and trims it while runnerd runs", async () => {
    const root = await mkdtemp(join(tmpdir(), "runner-launch-rotate-"));
    try {
      await mkdir(join(root, "state"));
      await mkdir(join(root, "diagnostics"), { mode: 0o700 });
      const file = join(root, "diagnostics", REMOTE_RUNNER_PROCESS_STDERR_FILE);
      await writeFile(file, "o".repeat(REMOTE_RUNNER_PROCESS_STDERR_MAX_BYTES + 1));
      await launch(root, 'process.stderr.write("fresh\\n")');
      expect((await stat(`${file}.1`)).size).toBe(REMOTE_RUNNER_PROCESS_STDERR_MAX_BYTES + 1);
      // The trimmer checks every 15 s in production; check it quickly here.
      const fast = REMOTE_RUNNER_CHILD_LAUNCH_SCRIPT.replace("sleep 15", "sleep 0.2");
      expect(fast).not.toBe(REMOTE_RUNNER_CHILD_LAUNCH_SCRIPT);
      await launch(root, `process.stderr.write("z".repeat(${REMOTE_RUNNER_PROCESS_STDERR_TRIM_BYTES + 4096}) + "\\nend\\n"); setTimeout(() => {}, 1500)`, fast);
      const size = (await stat(file)).size;
      // Past the 8 MiB backstop the trimmer keeps the last 1 MiB, the most recent lines included.
      expect(size).toBeLessThanOrEqual(REMOTE_RUNNER_PROCESS_STDERR_MAX_BYTES + 4096);
      expect((await readFile(file, "utf8")).endsWith("end\n")).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("never writes through a symlink at the stderr path", async () => {
    const root = await mkdtemp(join(tmpdir(), "runner-launch-symlink-"));
    try {
      await mkdir(join(root, "state"));
      await mkdir(join(root, "diagnostics"), { mode: 0o700 });
      await writeFile(join(root, "target"), "");
      await symlink(join(root, "target"), join(root, "diagnostics", REMOTE_RUNNER_PROCESS_STDERR_FILE));
      const result = await launch(root, 'process.stderr.write("must not land\\n")');
      expect(result.code).toBe(0);
      expect(await readFile(join(root, "target"), "utf8")).toBe("");
      expect((await lstat(join(root, "diagnostics", REMOTE_RUNNER_PROCESS_STDERR_FILE))).isSymbolicLink()).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each([
    { callerUmask: "022", expectedFileMode: 0o644 },
    { callerUmask: "027", expectedFileMode: 0o640 },
  ])("restores caller umask ($callerUmask) before exec while keeping private launch files 0600/0700", async ({ callerUmask, expectedFileMode }) => {
    const root = await mkdtemp(join(tmpdir(), "runner-launch-umask-"));
    try {
      await mkdir(join(root, "state"));
      const workspaceFile = join(root, "workspace-file.txt");
      const child = spawn(
        "/bin/sh",
        [
          "-c",
          `umask ${callerUmask}; exec /bin/sh -c "$1" paperclip-runner-child "$2" "$3" "$4" "$5" "$6" -e "$7" -- --runner-id "$4"`,
          "umask-wrapper",
          REMOTE_RUNNER_CHILD_LAUNCH_SCRIPT,
          join(root, "state", "identity"),
          "nonce",
          "runner-id",
          join(root, "diagnostics"),
          process.execPath,
          `require("node:fs").writeFileSync(${JSON.stringify(workspaceFile)}, "hello\\n"); process.stderr.write("diag\\n");`,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      const code = await new Promise<number | null>(resolve => child.once("exit", resolve));
      expect(code).toBe(0);
      expect((await stat(workspaceFile)).mode & 0o777).toBe(expectedFileMode);
      expect((await stat(join(root, "diagnostics"))).mode & 0o777).toBe(0o700);
      expect((await stat(join(root, "diagnostics", REMOTE_RUNNER_PROCESS_STDERR_FILE))).mode & 0o077).toBe(0);
      expect((await stat(join(root, "state", "identity"))).mode & 0o077).toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each([
    { callerUmask: "022", expectedFileMode: 0o644 },
    { callerUmask: "027", expectedFileMode: 0o640 },
  ])("restores caller umask ($callerUmask) across the outer and child launch scripts end to end", async ({ callerUmask, expectedFileMode }) => {
    const root = await mkdtemp(join(tmpdir(), "runner-launch-chain-umask-"));
    try {
      const stateDir = join(root, "state");
      const identityPath = join(stateDir, "identity");
      const diagnosticsDir = join(root, "diagnostics");
      const workspaceFile = join(root, "workspace-file.txt");
      const doneFile = join(root, "done");
      const launcher = spawn(
        "/bin/sh",
        [
          "-c",
          `umask ${callerUmask}; exec /bin/sh -c "$1" paperclip-runner-launch "$2" "$3" "$4" "$5" "$6" "$7" -e "$8" -- --runner-id "$4"`,
          "outer-umask-wrapper",
          REMOTE_RUNNER_LAUNCH_SCRIPT,
          identityPath,
          "nonce",
          "runner-id",
          REMOTE_RUNNER_CHILD_LAUNCH_SCRIPT,
          diagnosticsDir,
          process.execPath,
          `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(workspaceFile)}, "hello\\n"); process.stderr.write("diag\\n"); fs.writeFileSync(${JSON.stringify(doneFile)}, "ok");`,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      const code = await new Promise<number | null>(resolve => launcher.once("exit", resolve));
      expect(code).toBe(0);
      await vi.waitFor(async () => {
        expect(await readFile(doneFile, "utf8")).toBe("ok");
      }, { timeout: 5_000 });
      expect((await stat(workspaceFile)).mode & 0o777).toBe(expectedFileMode);
      expect((await stat(stateDir)).mode & 0o777).toBe(0o700);
      expect((await stat(diagnosticsDir)).mode & 0o777).toBe(0o700);
      expect((await stat(join(diagnosticsDir, REMOTE_RUNNER_PROCESS_STDERR_FILE))).mode & 0o077).toBe(0);
      expect((await stat(identityPath)).mode & 0o077).toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
