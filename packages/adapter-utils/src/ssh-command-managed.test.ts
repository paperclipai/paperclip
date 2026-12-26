import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: vi.fn((file: string, args: string[], options: object, callback: Parameters<typeof actual.execFile>[3]) => {
      if (file !== "ssh") throw new Error(`Unexpected subprocess ${file}`);
      return actual.execFile("sh", ["-c", args.at(-1)!], options, callback);
    }),
    spawn: vi.fn((file: string, args: string[], options: Parameters<typeof actual.spawn>[2]) => {
      if (file === "tar") return actual.spawn(file, args, options);
      if (file !== "ssh") throw new Error(`Unexpected subprocess ${file}`);
      return actual.spawn("sh", ["-c", args.at(-1)!], options);
    }),
  };
});

import { createSshCommandManagedRuntimeRunner, runSshCommand, streamDirectoryToSsh, streamFileToSsh } from "./ssh.js";

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function runner(fileSync = false) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "ssh-managed-argv-"));
  roots.push(cwd);
  return createSshCommandManagedRuntimeRunner({
    fileSync,
    spec: {
      host: "fixture.invalid", username: "fixture", port: 22,
      remoteCwd: cwd, remoteWorkspacePath: cwd,
      privateKey: null, knownHosts: null, strictHostKeyChecking: true,
    },
  });
}

describe("SSH command-managed argv", () => {
  it.each([
    { stdoutText: "中é", stderrText: "🙂!", maxBuffer: 5 },
    { stdoutText: "中é!", stderrText: "🙂!", maxBuffer: 5 },
    { stdoutText: "中é", stderrText: "🙂!!", maxBuffer: 5 },
  ])("decodes split UTF-8 and caps each stream at $maxBuffer bytes: $stdoutText / $stderrText", async ({
    stdoutText, stderrText, maxBuffer,
  }) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout, stderr });
    const kill = vi.spyOn(child, "kill").mockReturnValue(true);
    vi.mocked(spawn).mockImplementationOnce(() => {
      queueMicrotask(() => {
        for (const [stream, bytes] of [[stdout, Buffer.from(stdoutText)], [stderr, Buffer.from(stderrText)]] as const) {
          for (const byte of bytes) stream.write(Buffer.of(byte));
          stream.end();
        }
        child.emit("close", 0, null);
      });
      return child;
    });

    const result = runSshCommand({
      host: "fixture.invalid", port: 22, username: "fixture", remoteWorkspacePath: "/tmp",
      privateKey: null, knownHosts: null, strictHostKeyChecking: true,
    }, "true", { maxBuffer });
    if (Buffer.byteLength(stdoutText) > maxBuffer || Buffer.byteLength(stderrText) > maxBuffer) {
      await expect(result).rejects.toThrow(`Process output exceeded maxBuffer of ${maxBuffer} bytes.`);
      expect(kill).toHaveBeenCalledWith("SIGTERM");
    } else {
      await expect(result).resolves.toEqual({ stdout: stdoutText, stderr: stderrText });
      expect(kill).not.toHaveBeenCalled();
    }
  });

  it("opts into bounded streaming archive transfer without changing ordinary SSH runners", async () => {
    const plain = await runner();
    expect(plain.syncIn).toBeUndefined();
    expect(plain.syncOut).toBeUndefined();
    const syncing = await runner(true);
    const directory = await mkdtemp(path.join(os.tmpdir(), "ssh-archive-transfer-"));
    roots.push(directory);
    const source = path.join(directory, "source.pcws"), remote = path.join(directory, "quote's remote.pcws"), received = path.join(directory, "received.pcws");
    const contents = Buffer.alloc(20 * 1024 * 1024, 0xa5);
    const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    await writeFile(source, contents);
    await expect(syncing.syncIn!([{ operationId: "upload", files: [{ kind: "file", sourcePath: source, targetPath: remote }] }]))
      .resolves.toMatchObject({ operations: [{ filesTransferred: 1, bytesTransferred: contents.length }] });
    await expect(syncing.syncOut!([{ operationId: "download", files: [{ kind: "file", sourcePath: remote, targetPath: received }] }]))
      .resolves.toMatchObject({ operations: [{ filesTransferred: 1, bytesTransferred: contents.length }] });
    expect(digest(await readFile(received))).toBe(digest(contents));
    expect((await readdir(directory)).some(name => name.includes(".upload-"))).toBe(false);
    await expect(syncing.syncOut!([{ operationId: "overwrite", files: [{ kind: "file", sourcePath: remote, targetPath: received }] }]))
      .rejects.toThrow();
    expect(digest(await readFile(received))).toBe(digest(contents));
  });

  it("refuses unsupported directory and post-upload operations before transfer", async () => {
    const syncing = await runner(true);
    const files = [{ kind: "directory" as const, sourcePath: "/source", targetPath: "/target" }];
    const calls = vi.mocked(spawn).mock.calls.length;
    await expect(syncing.syncIn!([{ operationId: "directory", files }])).rejects.toThrow("archive files only");
    expect(vi.mocked(spawn).mock.calls).toHaveLength(calls);
    await expect(syncing.syncOut!([], { minimumTimeoutMs: Infinity })).rejects.toThrow("Invalid SSH transfer timeout");
  });

  it("terminates a stalled archive upload at its bounded deadline", async () => {
    const syncing = await runner(true);
    const source = path.join(roots.at(-1)!, "source.pcws");
    await writeFile(source, "archive fixture");
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let child: ReturnType<typeof actual.spawn> | undefined;
    vi.mocked(spawn).mockImplementationOnce((_file, _args, options) => {
      child = actual.spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], options);
      started();
      return child;
    });
    vi.useFakeTimers();
    const transfer = syncing.syncIn!([{ operationId: "stall", files: [{ kind: "file", sourcePath: source, targetPath: source + ".remote" }] }]);
    const rejected = expect(transfer).rejects.toThrow("SSH archive upload timed out");
    await ready;
    await vi.advanceTimersByTimeAsync(300_000);
    await rejected;
    expect(child?.killed).toBe(true);
  });

  it.each(["spawn", "command"])("decodes with BSD-compatible flags and preserves stdin through %s", async mode => {
    const bin = await mkdtemp(path.join(os.tmpdir(), "ssh-bsd-base64-"));
    roots.push(bin);
    await writeFile(path.join(bin, "base64"), `#!${process.execPath}\nif (process.argv.length !== 3 || process.argv[2] !== '-d') process.exit(2);\nlet text='';process.stdin.on('data', b => text+=b);process.stdin.on('end', () => process.stdout.write(Buffer.from(text,'base64')));\n`, { mode: 0o700 });
    vi.stubEnv("PATH", bin + path.delimiter + process.env.PATH);
    const invocation = { command: "sh", args: ["-c", 'printf "%s\\n" "$SENTINEL_TEXT"; cat'], env: { SENTINEL_TEXT: "fixture-credential" }, stdin: "provider input\n", timeoutMs: 5000 };
    const result = mode === "spawn" ? await (await runner()).execute(invocation) : await runSshCommand({ host: "fixture.invalid", port: 22, username: "fixture", remoteWorkspacePath: "/tmp", privateKey: null, knownHosts: null, strictHostKeyChecking: true }, 'printf "%s\\n" "$SENTINEL_TEXT"; cat', invocation);
    expect(result.stdout).toBe("fixture-credential\nprovider input\n");
  });
  it("delivers configured credentials without placing them in SSH process arguments and preserves provider stdin", async () => {
    const token = "selected-agent-subscription-canary";
    const result = await (await runner()).execute({ command: "sh", args: ["-c", 'printf "%s\\n" "$CLAUDE_CODE_OAUTH_TOKEN"; cat'],
      env: { CLAUDE_CODE_OAUTH_TOKEN: token }, stdin: "provider input\n", timeoutMs: 5000 });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(token + "\nprovider input\n");
    expect(vi.mocked(spawn).mock.calls.at(-1)?.[1]?.join(" ")).not.toContain(token);
  });
  it("rejects environment keys that could be interpreted as env options", async () => {
    await expect((await runner()).execute({ command: "true", env: { "-u": "PATH" } }))
      .rejects.toThrow("Invalid SSH environment variable key");
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])(
    "preserves shell positional arguments with environment=%s and stdin=%s",
    async (withEnvironment, withStdin) => {
      const value = "literal 'quote' $(printf unsafe) `printf unsafe`";
      const result = await (await runner()).execute({
        command: "sh",
        args: ["-c", 'set -eu; printf "%s\\n" "$0" "$1" "$2" "${SENTINEL_TEXT-unset}"', "named-probe", "two words", value],
        ...(withEnvironment ? { env: { SENTINEL_TEXT: value } } : {}),
        ...(withStdin ? { stdin: "" } : {}),
        timeoutMs: 5000,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(["named-probe", "two words", value, withEnvironment ? value : "unset"].join("\n") + "\n");
    },
  );

  it("applies environment to a non-shell command", async () => {
    const result = await (await runner()).execute({
      command: "printenv", args: ["SENTINEL_TEXT"],
      env: { SENTINEL_TEXT: "two words" }, timeoutMs: 5000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("two words\n");
  });

  it("streams a directory tree over SSH with permissions, exclusions, and symlink refusal", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "ssh-dir-stream-"));
    roots.push(workspace);
    const sourceDir = path.join(workspace, "source");
    const targetDir = path.join(workspace, "quote's target", "provider-pack");
    await mkdir(path.join(sourceDir, "nested"), { recursive: true });
    await writeFile(path.join(sourceDir, "nested", "manifest.json"), '{"ok":true}', { mode: 0o644 });
    await writeFile(path.join(sourceDir, "skip.txt"), "excluded");
    const spec = {
      host: "fixture.invalid", username: "fixture", port: 22,
      remoteWorkspacePath: workspace, privateKey: null, knownHosts: null, strictHostKeyChecking: true,
    };

    await streamDirectoryToSsh({
      spec,
      sourceDir,
      targetDir,
      mode: 0o700,
      excludeArgs: ["--exclude=./skip.txt"],
    });
    expect(await readFile(path.join(targetDir, "nested", "manifest.json"), "utf8")).toBe('{"ok":true}');
    expect((await lstat(targetDir)).mode & 0o777).toBe(0o700);
    await expect(lstat(path.join(targetDir, "skip.txt"))).rejects.toThrow();

    const outside = path.join(workspace, "outside");
    await mkdir(outside);
    const linkedTarget = path.join(workspace, "linked-target");
    await symlink(outside, linkedTarget);
    await expect(streamDirectoryToSsh({
      spec,
      sourceDir,
      targetDir: linkedTarget,
      mode: 0o700,
    })).rejects.toThrow();

    const aborted = new AbortController();
    aborted.abort(new Error("cancelled-upload"));
    await expect(streamDirectoryToSsh({
      spec,
      sourceDir,
      targetDir,
      mode: 0o700,
      signal: aborted.signal,
    })).rejects.toThrow("cancelled-upload");

    await expect(streamDirectoryToSsh({
      spec,
      sourceDir,
      targetDir,
      mode: 0o700,
      excludeArgs: ["--checkpoint-action=exec=id"],
    })).rejects.toThrow("Invalid SSH directory exclusion argument");
  });

  it("streams a gzip-compressed file over SSH with atomic replacement, permissions, and directory refusal", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "ssh-file-stream-"));
    roots.push(workspace);
    const sourcePath = path.join(workspace, "runnerd");
    const targetPath = path.join(workspace, "quote's dir", "paperclip-runnerd");
    const payload = Buffer.from("paperclip-runnerd-binary-".repeat(2048));
    await writeFile(sourcePath, payload, { mode: 0o644 });
    const spec = {
      host: "fixture.invalid", username: "fixture", port: 22,
      remoteWorkspacePath: workspace, privateKey: null, knownHosts: null, strictHostKeyChecking: true,
    };

    await streamFileToSsh({ spec, sourcePath, targetPath, mode: 0o700 });
    expect(await readFile(targetPath)).toEqual(payload);
    expect((await lstat(targetPath)).mode & 0o777).toBe(0o700);
    expect(await readdir(path.dirname(targetPath))).toEqual(["paperclip-runnerd"]);

    for (const kind of ["symlink", "hardlink"] as const) {
      const outside = path.join(workspace, `outside-${kind}`);
      const linked = path.join(workspace, `linked-${kind}`);
      await writeFile(outside, "untouched");
      if (kind === "symlink") await symlink(outside, linked);
      else await link(outside, linked);
      await streamFileToSsh({ spec, sourcePath, targetPath: linked, mode: 0o600 });
      expect(await readFile(outside, "utf8")).toBe("untouched");
      expect(await readFile(linked)).toEqual(payload);
      expect((await lstat(linked)).isSymbolicLink()).toBe(false);
      expect((await lstat(linked)).nlink).toBe(1);
      expect((await lstat(linked)).mode & 0o777).toBe(0o600);
    }

    const dirTarget = path.join(workspace, "existing-dir");
    await mkdir(dirTarget);
    await expect(streamFileToSsh({ spec, sourcePath, targetPath: dirTarget, mode: 0o700 })).rejects.toThrow();
    expect((await readdir(workspace)).filter((name) => name.startsWith(".paperclip-runner-file."))).toEqual([]);

    const aborted = new AbortController();
    aborted.abort(new Error("cancelled-file-upload"));
    await expect(streamFileToSsh({
      spec,
      sourcePath,
      targetPath,
      mode: 0o700,
      signal: aborted.signal,
    })).rejects.toThrow("cancelled-file-upload");

    await expect(streamFileToSsh({
      spec,
      sourcePath: dirTarget,
      targetPath,
      mode: 0o700,
    })).rejects.toThrow("SSH file source must be a regular file");
  });

  it("terminates active streamFileToSsh uploads on timeout and mid-transfer abort while preserving the prior destination", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "ssh-file-stream-cancel-"));
    roots.push(workspace);
    const sourcePath = path.join(workspace, "runnerd");
    const targetPath = path.join(workspace, "paperclip-runnerd");
    await writeFile(sourcePath, Buffer.alloc(64 * 1024, 0x42));
    await writeFile(targetPath, "prior-binary");
    const spec = {
      host: "fixture.invalid", username: "fixture", port: 22,
      remoteWorkspacePath: workspace, privateKey: null, knownHosts: null, strictHostKeyChecking: true,
    };
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");

    const spawnStalled = () => {
      let markReady!: () => void;
      let markClosed!: () => void;
      const ready = new Promise<void>((resolve) => { markReady = resolve; });
      const closed = new Promise<void>((resolve) => { markClosed = resolve; });
      let child: ReturnType<typeof actual.spawn> | undefined;
      vi.mocked(spawn).mockImplementationOnce((_file, _args, options) => {
        child = actual.spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], options);
        child.once("close", () => markClosed());
        markReady();
        return child;
      });
      return { ready, closed, getChild: () => child };
    };

    const timedOut = spawnStalled();
    const timeoutUpload = streamFileToSsh({ spec, sourcePath, targetPath, mode: 0o700, timeoutMs: 150 });
    const timeoutRejection = expect(timeoutUpload).rejects.toThrow("SSH file upload timed out");
    await timedOut.ready;
    await timeoutRejection;
    await timedOut.closed;
    expect(timedOut.getChild()?.killed).toBe(true);
    expect(await readFile(targetPath, "utf8")).toBe("prior-binary");
    expect((await readdir(workspace)).filter((name) => name.startsWith(".paperclip-runner-file."))).toEqual([]);

    const cancelled = spawnStalled();
    const controller = new AbortController();
    const abortUpload = streamFileToSsh({ spec, sourcePath, targetPath, mode: 0o700, signal: controller.signal });
    const abortRejection = expect(abortUpload).rejects.toThrow("mid-transfer-cancel");
    await cancelled.ready;
    controller.abort(new Error("mid-transfer-cancel"));
    await abortRejection;
    await cancelled.closed;
    expect(cancelled.getChild()?.killed).toBe(true);
    expect(await readFile(targetPath, "utf8")).toBe("prior-binary");
    expect((await readdir(workspace)).filter((name) => name.startsWith(".paperclip-runner-file."))).toEqual([]);
  });
});
