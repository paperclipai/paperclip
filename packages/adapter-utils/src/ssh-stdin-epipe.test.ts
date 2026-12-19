import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSshCommandManagedRuntimeRunner, syncDirectoryToSsh, type SshRemoteExecutionSpec } from "./ssh.js";

const DROPPED_SSH = `#!/bin/sh
exec 0<&-
echo "kex_exchange_identification: read: Connection reset by peer" >&2
sleep 1
exit 255
`;

const EXITED_SSH = `#!/bin/sh
echo "kex_exchange_identification: read: Connection reset by peer" >&2
exit 255
`;

const SIGNALLED_SSH = `#!/bin/sh
cat >/dev/null
kill -KILL $$
`;

const SLOW_TAR = `#!/bin/sh
sleep 1
head -c 4194304 /dev/zero
`;

const spec: SshRemoteExecutionSpec = {
  host: "fixture.invalid", username: "fixture", port: 22,
  remoteCwd: "/remote", remoteWorkspacePath: "/remote",
  privateKey: null, knownHosts: null, strictHostKeyChecking: false,
};

let directory: string;
let originalPath: string | undefined;

async function installFake(name: string, script: string) {
  await writeFile(path.join(directory, name), script);
  await chmod(path.join(directory, name), 0o755);
}

async function withoutUncaughtErrors(transfer: () => Promise<unknown>, message: string) {
  const uncaught: unknown[] = [];
  const record = (error: unknown) => uncaught.push(error);
  process.on("uncaughtException", record);
  try {
    await expect(transfer()).rejects.toThrow(message);
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    process.off("uncaughtException", record);
  }
  expect(uncaught).toEqual([]);
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "ssh-stdin-epipe-"));
  await writeFile(path.join(directory, "payload.bin"), Buffer.alloc(4 * 1024 * 1024, 1));
  originalPath = process.env.PATH;
  process.env.PATH = `${directory}${path.delimiter}${originalPath ?? ""}`;
});

afterEach(async () => {
  process.env.PATH = originalPath;
  await rm(directory, { recursive: true, force: true });
});

it.each([
  ["directory sync", () => syncDirectoryToSsh({ spec, localDir: directory, remoteDir: "/remote" })],
  ["archive upload", () => createSshCommandManagedRuntimeRunner({ spec, fileSync: true }).syncIn!([{
    operationId: "upload",
    files: [{ kind: "file", sourcePath: path.join(directory, "payload.bin"), targetPath: "/remote/payload.bin" }],
  }])],
])("rejects the %s with the ssh error when ssh drops its stdin, without an unhandled EPIPE", async (_name, transfer) => {
  await installFake("ssh", DROPPED_SSH);
  await withoutUncaughtErrors(transfer, "Connection reset by peer");
}, 10_000);

it("rejects the directory sync with the ssh error when ssh exits before tar writes", async () => {
  await installFake("ssh", EXITED_SSH);
  await installFake("tar", SLOW_TAR);
  await expect(syncDirectoryToSsh({ spec, localDir: directory, remoteDir: "/remote" }))
    .rejects.toThrow("Connection reset by peer");
}, 10_000);

it("rejects the directory sync when ssh is stopped by a signal", async () => {
  await installFake("ssh", SIGNALLED_SSH);
  await expect(syncDirectoryToSsh({ spec, localDir: directory, remoteDir: "/remote" }))
    .rejects.toThrow("ssh was stopped by SIGKILL");
}, 10_000);
