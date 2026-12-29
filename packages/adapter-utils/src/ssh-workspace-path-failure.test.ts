import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSshWorkspaceProbeCommand,
  ensureSshWorkspaceReady,
  isSshTransportFailure,
  readSshWorkspacePathRefusal,
  type SshConnectionConfig,
} from "./ssh.js";

const fixtureDirs: string[] = [];
const originalPath = process.env.PATH;

afterEach(async () => {
  process.env.PATH = originalPath;
  for (const dir of fixtureDirs.splice(0)) {
    for (const name of ["locked", "closed"]) await chmod(path.join(dir, name), 0o755).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * A stand-in `ssh` that runs the remote command line (its last argument) in a
 * local shell, so the real workspace probe script runs against a real file
 * system, or prints `stderr` and exits with `code` when given.
 */
async function installFakeSsh(options: { failure?: { stderr: string; code: number } } = {}): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-workspace-path-"));
  fixtureDirs.push(dir);
  const script = path.join(dir, "ssh");
  await writeFile(script, options.failure
    ? `#!/bin/sh\ncat >/dev/null\n${options.failure.stderr.split("\n")
      .map((line) => `printf '%s\\n' ${JSON.stringify(line)} >&2\n`).join("")}exit ${options.failure.code}\n`
    : "#!/bin/sh\nfor last; do :; done\nexec sh -c \"$last\"\n");
  await chmod(script, 0o755);
  process.env.PATH = `${dir}${path.delimiter}${originalPath ?? ""}`;
  return dir;
}

const config = (remoteWorkspacePath: string): SshConnectionConfig => ({
  host: "127.0.0.1",
  port: 22,
  username: "paperclip",
  remoteWorkspacePath,
  privateKey: null,
  knownHosts: null,
  strictHostKeyChecking: false,
});

const probe = (remoteWorkspacePath: string) =>
  ensureSshWorkspaceReady(config(remoteWorkspacePath)).then(() => null, (error: unknown) => error);

const runsAsRoot = typeof process.getuid === "function" && process.getuid() === 0;

describe("readSshWorkspacePathRefusal", () => {
  it.skipIf(runsAsRoot)("recognizes a workspace path under a directory the SSH user cannot write", async () => {
    const dir = await installFakeSsh();
    const locked = path.join(dir, "locked");
    await mkdir(locked);
    await chmod(locked, 0o555);

    const error = await probe(path.join(locked, "coder", "Paperclip"));

    const refusal = readSshWorkspacePathRefusal(error);
    expect(refusal).toMatch(/^mkdir: .*Permission denied$/);
    expect(refusal).not.toContain("paperclip:");
    expect(isSshTransportFailure(error)).toBe(false);
  });

  it.skipIf(runsAsRoot)("recognizes an existing workspace folder the SSH user cannot enter", async () => {
    const dir = await installFakeSsh();
    const closed = path.join(dir, "closed");
    await mkdir(closed);
    await chmod(closed, 0o000);

    // `mkdir -p` accepts the existing folder; the shell's `cd` refuses it,
    // which dash reports as "cd: can't cd to <path>".
    expect(readSshWorkspacePathRefusal(await probe(closed))).toMatch(/cd/);
  });

  it("recognizes a workspace path whose parent is a file", async () => {
    const dir = await installFakeSsh();
    const file = path.join(dir, "not-a-directory");
    await writeFile(file, "");

    expect(readSshWorkspacePathRefusal(await probe(path.join(file, "workspace")))).toMatch(/mkdir/);
  });

  /**
   * Run the real probe script in a local shell whose `mkdir` is a stand-in
   * that prints `stderr` and fails, as a host with that file system error would.
   */
  async function probeWithFailingMkdir(stderr: string) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-workspace-mkdir-"));
    fixtureDirs.push(dir);
    await writeFile(path.join(dir, "mkdir"), `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(stderr)} >&2\nexit 1\n`);
    await chmod(path.join(dir, "mkdir"), 0o755);
    const result = spawnSync("sh", ["-c", buildSshWorkspaceProbeCommand("/srv/paperclip/workspace")], {
      encoding: "utf8", env: { ...process.env, PATH: `${dir}${path.delimiter}${originalPath ?? ""}` },
    });
    return { code: result.status, stderr: result.stderr, stdout: result.stdout, killed: false };
  }

  it.each([
    "mkdir: /srv/paperclip: Permission denied",
    "mkdir: /srv/paperclip/workspace: Read-only file system",
    // A protected macOS folder or an immutable Linux folder refuses with EPERM.
    "mkdir: /Users/coder/Documents/workspace: Operation not permitted",
    "mkdir: cannot create directory '/srv/paperclip/workspace': Operation not permitted",
  ])("recognizes a permission or read-only refusal in BSD, macOS or GNU spelling: %j", async (stderr) => {
    expect(readSshWorkspacePathRefusal(await probeWithFailingMkdir(stderr))).toBe(stderr);
  });

  it.each([
    "mkdir: cannot create directory '/srv/paperclip/workspace': Input/output error",
    "mkdir: cannot create directory '/srv/paperclip/workspace': Stale file handle",
    "mkdir: cannot create directory '/srv/paperclip/workspace': No space left on device",
    "mkdir: /srv/paperclip/workspace: Disk quota exceeded",
  ])("keeps a host file system error an unexpected failure: %j", async (stderr) => {
    const failure = await probeWithFailingMkdir(stderr);
    expect(failure).toMatchObject({ code: 1 });
    expect(failure.stderr).toContain(stderr);
    expect(readSshWorkspacePathRefusal(failure)).toBeNull();
  });

  it("still prepares a workspace path the SSH user can create", async () => {
    const dir = await installFakeSsh();
    const workspace = path.join(dir, "home", "workspace");

    await expect(ensureSshWorkspaceReady(config(workspace))).resolves.toEqual({ remoteCwd: workspace });
  });

  it.each([
    // OpenSSH's own authentication refusal is a transport-level failure.
    { stderr: "paperclip@127.0.0.1: Permission denied (publickey).", code: 255 },
    { stderr: "ssh: connect to host 127.0.0.1 port 22: Connection refused", code: 255 },
    // Only the probe's own marker counts, not a matching status or message.
    { stderr: "mkdir: cannot create directory '/srv/workspace': Permission denied", code: 1 },
    { stderr: "something else", code: 73 },
    { stderr: "/etc/profile: line 3: syntax error", code: 2 },
  ])("does not treat other failures as a workspace path problem: %j", async (failure) => {
    await installFakeSsh({ failure });
    expect(readSshWorkspacePathRefusal(await probe("/srv/workspace"))).toBeNull();
  });

  it("does not treat a probe stopped at its deadline as a workspace path problem", () => {
    expect(readSshWorkspacePathRefusal({
      code: 73, killed: true, stderr: "mkdir: /srv: Permission denied\npaperclip:ssh-workspace-path-unavailable\n",
    })).toBeNull();
    expect(readSshWorkspacePathRefusal(null)).toBeNull();
  });
});
