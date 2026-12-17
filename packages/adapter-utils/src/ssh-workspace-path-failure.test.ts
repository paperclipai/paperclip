import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureSshWorkspaceReady,
  isSshTransportFailure,
  isSshWorkspacePathFailure,
  type SshConnectionConfig,
} from "./ssh.js";

const fixtureDirs: string[] = [];
const originalPath = process.env.PATH;

afterEach(async () => {
  process.env.PATH = originalPath;
  for (const dir of fixtureDirs.splice(0)) {
    await chmod(path.join(dir, "locked"), 0o755).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * A stand-in `ssh` that runs the remote command line (its last argument) in a
 * local shell, so the real workspace probe script runs against a real file
 * system, or prints `stderr` and exits with `code` when given.
 */
async function installFakeSsh(failure?: { stderr: string; code: number }): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-workspace-path-"));
  fixtureDirs.push(dir);
  const script = path.join(dir, "ssh");
  await writeFile(script, failure
    ? `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' ${JSON.stringify(failure.stderr)} >&2\nexit ${failure.code}\n`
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

describe("isSshWorkspacePathFailure", () => {
  it.skipIf(runsAsRoot)("recognizes a workspace path under a directory the SSH user cannot write", async () => {
    const dir = await installFakeSsh();
    const locked = path.join(dir, "locked");
    await mkdir(locked);
    await chmod(locked, 0o555);

    const error = await probe(path.join(locked, "coder", "Paperclip"));

    expect(error).toMatchObject({ code: 1 });
    expect(String((error as { stderr?: unknown }).stderr)).toMatch(/mkdir: .*Permission denied/);
    expect(isSshWorkspacePathFailure(error)).toBe(true);
    expect(isSshTransportFailure(error)).toBe(false);
  });

  it("recognizes a workspace path whose parent is a file", async () => {
    const dir = await installFakeSsh();
    const file = path.join(dir, "not-a-directory");
    await writeFile(file, "");

    const error = await probe(path.join(file, "workspace"));

    expect(error).toMatchObject({ code: 1 });
    expect(isSshWorkspacePathFailure(error)).toBe(true);
  });

  it("still prepares a workspace path the SSH user can create", async () => {
    const dir = await installFakeSsh();
    const workspace = path.join(dir, "home", "workspace");

    await expect(ensureSshWorkspaceReady(config(workspace))).resolves.toEqual({ remoteCwd: workspace });
  });

  it.each([
    // The macOS and zsh spellings of the same refusal.
    "mkdir: /Users/coder: Permission denied",
    "zsh:cd:1: permission denied: /srv/workspace",
    "mkdir: cannot create directory '/srv/workspace': Read-only file system",
  ])("recognizes the remote shell refusal %j", async (stderr) => {
    await installFakeSsh({ stderr, code: 1 });
    expect(isSshWorkspacePathFailure(await probe("/srv/workspace"))).toBe(true);
  });

  it.each([
    // OpenSSH's own authentication refusal is a transport-level failure.
    { stderr: "paperclip@127.0.0.1: Permission denied (publickey).", code: 255 },
    { stderr: "ssh: connect to host 127.0.0.1 port 22: Connection refused", code: 255 },
    // A disk or profile error is not a path the owner chose.
    { stderr: "mkdir: cannot create directory '/srv/workspace': No space left on device", code: 1 },
    { stderr: "/etc/profile: line 3: syntax error", code: 2 },
  ])("does not treat other failures as a workspace path problem: %j", async (failure) => {
    await installFakeSsh(failure);
    expect(isSshWorkspacePathFailure(await probe("/srv/workspace"))).toBe(false);
  });

  it("does not treat a probe stopped at its deadline as a workspace path problem", () => {
    expect(isSshWorkspacePathFailure({ code: 1, killed: true, stderr: "mkdir: /srv: Permission denied" })).toBe(false);
    expect(isSshWorkspacePathFailure(null)).toBe(false);
  });
});
