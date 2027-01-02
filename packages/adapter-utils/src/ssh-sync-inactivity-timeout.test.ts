import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SSH_DIRECTORY_SYNC_INACTIVITY_TIMEOUT_MS,
  syncDirectoryFromSsh,
  syncDirectoryToSsh,
  type SshRemoteExecutionSpec,
} from "./ssh.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: vi.fn(),
}));

const spec: SshRemoteExecutionSpec = {
  host: "stalled-host.invalid",
  port: 22,
  username: "paperclip",
  remoteCwd: "/srv/work",
  remoteWorkspacePath: "/srv/work",
  privateKey: null,
  knownHosts: null,
  strictHostKeyChecking: false,
};

type FakeChild = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
};

function createFakeChild(autoCloseOnTerm = true): FakeChild {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const kill = vi.fn((signal?: string) => {
    if (autoCloseOnTerm && signal === "SIGTERM") {
      setImmediate(() => emitter.emit("close", null));
    }
    return true;
  });
  return Object.assign(emitter, { stdin, stdout, stderr, kill });
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.resetAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("SSH directory sync keepalives and inactivity timeout", () => {
  it("exports a 5-minute default inactivity timeout", () => {
    expect(SSH_DIRECTORY_SYNC_INACTIVITY_TIMEOUT_MS).toBe(300_000);
  });

  it("terminates stalled syncDirectoryToSsh children and passes SSH keepalive options", async () => {
    const localDir = await makeTempDir("paperclip-ssh-upload-stall-");
    const tarChild = createFakeChild();
    const sshChild = createFakeChild();
    const spawned: Array<{ cmd: string; args: string[] }> = [];

    vi.mocked(spawn).mockImplementation(((command: string, args?: readonly string[]) => {
      spawned.push({ cmd: command, args: [...(args ?? [])] });
      return (command === "tar" ? tarChild : sshChild) as unknown as ReturnType<typeof spawn>;
    }) as typeof spawn);

    await expect(
      syncDirectoryToSsh({
        spec,
        localDir,
        remoteDir: "/srv/work",
        inactivityTimeoutMs: 50,
      }),
    ).rejects.toThrow("SSH directory upload to stalled-host.invalid stalled with no data activity for 50ms.");

    const sshCall = spawned.find((entry) => entry.cmd === "ssh");
    expect(sshCall?.args).toEqual(
      expect.arrayContaining(["ServerAliveInterval=15", "ServerAliveCountMax=3"]),
    );
    expect(tarChild.kill).toHaveBeenCalledWith("SIGTERM");
    expect(sshChild.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("terminates stalled syncDirectoryFromSsh children and preserves existing local files", async () => {
    const localDir = await makeTempDir("paperclip-ssh-restore-stall-");
    const markerFile = path.join(localDir, "keep.txt");
    await writeFile(markerFile, "preserved", "utf8");

    const sshChild = createFakeChild();
    const tarChild = createFakeChild();
    const spawned: Array<{ cmd: string; args: string[] }> = [];

    vi.mocked(spawn).mockImplementation(((command: string, args?: readonly string[]) => {
      spawned.push({ cmd: command, args: [...(args ?? [])] });
      return (command === "ssh" ? sshChild : tarChild) as unknown as ReturnType<typeof spawn>;
    }) as typeof spawn);

    sshChild.stdout.write(Buffer.from("partial-tar-header"));

    await expect(
      syncDirectoryFromSsh({
        spec,
        remoteDir: "/srv/work",
        localDir,
        inactivityTimeoutMs: 50,
      }),
    ).rejects.toThrow("SSH directory restore from stalled-host.invalid stalled with no data activity for 50ms.");

    const sshCall = spawned.find((entry) => entry.cmd === "ssh");
    expect(sshCall?.args).toEqual(
      expect.arrayContaining(["ServerAliveInterval=15", "ServerAliveCountMax=3"]),
    );
    expect(sshChild.kill).toHaveBeenCalledWith("SIGTERM");
    expect(tarChild.kill).toHaveBeenCalledWith("SIGTERM");
    expect(await readFile(markerFile, "utf8")).toBe("preserved");
  });

  it("keeps resetting the inactivity deadline while chunks continue flowing beyond one timeout window", async () => {
    const localDir = await makeTempDir("paperclip-ssh-upload-active-");
    const tarChild = createFakeChild();
    const sshChild = createFakeChild();
    const received: Buffer[] = [];
    sshChild.stdin.on("data", (chunk: Buffer) => received.push(Buffer.from(chunk)));
    sshChild.stdin.on("finish", () => {
      setImmediate(() => sshChild.emit("close", 0));
    });

    vi.mocked(spawn).mockImplementation(((command: string) => {
      if (command === "tar") {
        let count = 0;
        const pump = () => {
          count += 1;
          tarChild.stdout.write(Buffer.from(`chunk-${count};`));
          if (count < 4) {
            setTimeout(pump, 25);
          } else {
            tarChild.stdout.end();
            setImmediate(() => tarChild.emit("close", 0));
          }
        };
        setTimeout(pump, 15);
        return tarChild as unknown as ReturnType<typeof spawn>;
      }
      return sshChild as unknown as ReturnType<typeof spawn>;
    }) as typeof spawn);

    await expect(
      syncDirectoryToSsh({
        spec,
        localDir,
        remoteDir: "/srv/work",
        inactivityTimeoutMs: 60,
      }),
    ).resolves.toBeUndefined();

    expect(Buffer.concat(received).toString("utf8")).toBe("chunk-1;chunk-2;chunk-3;chunk-4;");
    expect(tarChild.kill).not.toHaveBeenCalled();
    expect(sshChild.kill).not.toHaveBeenCalled();
  });

  it("escalates to SIGKILL after the grace window only for surviving children that ignore SIGTERM", async () => {
    const localDir = await makeTempDir("paperclip-ssh-sigkill-surviving-");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const tarChild = createFakeChild(true);
    const sshChild = createFakeChild(false);
    vi.mocked(spawn).mockImplementation(((command: string) => {
      return (command === "tar" ? tarChild : sshChild) as unknown as ReturnType<typeof spawn>;
    }) as typeof spawn);

    const outcomePromise = syncDirectoryToSsh({
      spec,
      localDir,
      remoteDir: "/srv/work",
      inactivityTimeoutMs: 50,
    }).then(
      () => null,
      (err: unknown) => err,
    );

    await vi.advanceTimersByTimeAsync(50);
    const error = await outcomePromise;
    expect(error).toBeInstanceOf(Error);
    expect(tarChild.kill).toHaveBeenCalledWith("SIGTERM");
    expect(sshChild.kill).toHaveBeenCalledWith("SIGTERM");
    expect(sshChild.kill).not.toHaveBeenCalledWith("SIGKILL");

    await vi.advanceTimersByTimeAsync(5_000);
    expect(sshChild.kill).toHaveBeenCalledWith("SIGKILL");
    expect(tarChild.kill).not.toHaveBeenCalledWith("SIGKILL");
  });

  it("cancels SIGKILL escalation once both children exit during the grace window", async () => {
    const localDir = await makeTempDir("paperclip-ssh-sigkill-cancelled-");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const sshChild = createFakeChild(false);
    const tarChild = createFakeChild(false);
    let resolveSpawned!: () => void;
    const bothSpawned = new Promise<void>((resolve) => {
      resolveSpawned = resolve;
    });
    let spawnCalls = 0;
    vi.mocked(spawn).mockImplementation(((command: string) => {
      spawnCalls += 1;
      if (spawnCalls === 2) {
        resolveSpawned();
      }
      return (command === "ssh" ? sshChild : tarChild) as unknown as ReturnType<typeof spawn>;
    }) as typeof spawn);

    const outcomePromise = syncDirectoryFromSsh({
      spec,
      remoteDir: "/srv/work",
      localDir,
      inactivityTimeoutMs: 50,
    }).then(
      () => null,
      (err: unknown) => err,
    );

    await bothSpawned;
    await vi.advanceTimersByTimeAsync(50);
    expect(await outcomePromise).toBeInstanceOf(Error);
    expect(sshChild.kill).toHaveBeenCalledWith("SIGTERM");
    expect(tarChild.kill).toHaveBeenCalledWith("SIGTERM");

    await vi.advanceTimersByTimeAsync(1_000);
    sshChild.emit("close", null);
    tarChild.emit("close", null);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(sshChild.kill).not.toHaveBeenCalledWith("SIGKILL");
    expect(tarChild.kill).not.toHaveBeenCalledWith("SIGKILL");
  });
});
