import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isSshTransportFailure, runSshCommand, type SshConnectionConfig } from "./ssh.js";

const config = (port: number): SshConnectionConfig => ({
  host: "127.0.0.1",
  port,
  username: "paperclip",
  remoteWorkspacePath: "/srv/paperclip/workspace",
  privateKey: null,
  knownHosts: null,
  strictHostKeyChecking: false,
});

async function closedLocalPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port")));
    });
  });
}

const fixtureDirs: string[] = [];
const originalPath = process.env.PATH;

afterEach(async () => {
  process.env.PATH = originalPath;
  await Promise.all(fixtureDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Run the probe through a stand-in `ssh` that prints `stderr` and exits with `code`. */
async function failWithFakeSsh(stderr: string, code: number): Promise<unknown> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-transport-"));
  fixtureDirs.push(dir);
  const script = path.join(dir, "ssh");
  await writeFile(script, `#!/bin/sh\ncat >/dev/null\n${stderr ? `printf '%s\\n' ${JSON.stringify(stderr)} >&2\n` : ""}exit ${code}\n`);
  await chmod(script, 0o755);
  process.env.PATH = `${dir}${path.delimiter}${originalPath ?? ""}`;
  return await runSshCommand(config(22), "pwd").then(() => null, (error: unknown) => error);
}

describe("isSshTransportFailure", () => {
  it("recognizes a host that refuses the real ssh client's connection", async () => {
    const error = await runSshCommand(config(await closedLocalPort()), "pwd").then(() => null, (err: unknown) => err);
    expect(error).toMatchObject({ code: 255 });
    expect(isSshTransportFailure(error)).toBe(true);
  });

  it("recognizes an ssh client that exits 255 without any output", async () => {
    // Staging recorded only "Process exited with code 255" for this failure.
    const error = await failWithFakeSsh("", 255);
    expect(error).toMatchObject({ code: 255, message: "Process exited with code 255" });
    expect(isSshTransportFailure(error)).toBe(true);
  });

  it.each([
    "Connection closed by UNKNOWN port 65535",
    "ssh: connect to host mac-mini port 22: Operation timed out",
    "kex_exchange_identification: read: Connection reset by peer",
    "ssh: connect to host mac-mini port 22: No route to host",
  ])("recognizes the connection-level client message %j", async (stderr) => {
    expect(isSshTransportFailure(await failWithFakeSsh(stderr, 255))).toBe(true);
  });

  it.each([
    "paperclip@mac-mini: Permission denied (publickey).",
    "Host key verification failed.",
    "ssh: Could not resolve hostname mac-mini: Name or service not known",
    "command-line line 0: Bad configuration option: bogus",
    "Unexpected ssh failure",
  ])("does not treat %j as a transport failure", async (stderr) => {
    expect(isSshTransportFailure(await failWithFakeSsh(stderr, 255))).toBe(false);
  });

  it("does not treat a remote command's own failure as a transport failure", async () => {
    expect(isSshTransportFailure(await failWithFakeSsh("", 1))).toBe(false);
  });

  it("does not treat a command stopped at its deadline as a transport failure", () => {
    expect(isSshTransportFailure(Object.assign(new Error("Process exited with code 255"),
      { code: 255, killed: true, stdout: "", stderr: "" }))).toBe(false);
    expect(isSshTransportFailure(new Error("Process exited with code 255"))).toBe(false);
    expect(isSshTransportFailure(null)).toBe(false);
  });
});
