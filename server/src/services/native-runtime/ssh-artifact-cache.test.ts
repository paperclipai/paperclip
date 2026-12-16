import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { access, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";
import {
  cachedDirectoryTreeSha256,
  cachedFileSha256,
  clearCachedFileSha256,
  sha256DirectoryTreeStreamed,
} from "./off-loop-file-work.js";
import {
  SSH_PROVIDER_PACK_CACHE_DISCOVER_SCRIPT,
  discoverCachedSshRunner,
  installCachedSshProviderPack,
  installCachedSshRunner,
  normalizeSha256Hex,
  populateCachedSshProviderPack,
  populateCachedSshRunner,
} from "./ssh-artifact-cache.js";
import { createRemoteNativeArtifactPreparation } from "./native-session-executor.js";

function createLocalHomeRunner(homeDir: string): CommandManagedRuntimeRunner {
  const execute: CommandManagedRuntimeRunner["execute"] = vi.fn(async (request): Promise<RunProcessResult> => {
    return await new Promise<RunProcessResult>((resolve) => {
      const child = spawn(request.command, request.args ?? [], {
        cwd: request.cwd,
        env: { ...process.env, HOME: homeDir, ...(request.env ?? {}) },
        stdio: [request.stdin != null ? "pipe" : "ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = request.timeoutMs && request.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, request.timeoutMs)
        : null;
      child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
      if (child.stdin) {
        child.stdin.on("error", () => undefined);
        child.stdin.end(request.stdin);
      }
      child.on("close", (code, signal) => {
        if (timer) clearTimeout(timer);
        resolve({
          exitCode: code,
          signal,
          timedOut,
          stdout,
          stderr,
          pid: null,
          startedAt: null,
        });
      });
    });
  });
  return { execute };
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

describe("cachedDirectoryTreeSha256", () => {
  it("reuses the cached tree digest without re-reading unchanged files and clears with clearCachedFileSha256", async () => {
    clearCachedFileSha256();
    const root = await mkdtemp(join(tmpdir(), "paperclip-tree-cache-"));
    const readSpy = vi.spyOn(fs, "createReadStream");
    try {
      await mkdir(join(root, "nested"), { recursive: true });
      await writeFile(join(root, "a.txt"), "alpha");
      await writeFile(join(root, "nested", "b.txt"), "beta");
      const unsupported = (rel: string) => new Error(`unsupported ${rel}`);
      const expectedFirst = await sha256DirectoryTreeStreamed(root, unsupported);
      readSpy.mockClear();

      const first = await cachedDirectoryTreeSha256(root, unsupported);
      expect(first).toBe(expectedFirst);
      expect(readSpy).toHaveBeenCalledTimes(2);

      const second = await cachedDirectoryTreeSha256(root, unsupported);
      expect(second).toBe(first);
      expect(readSpy).toHaveBeenCalledTimes(2);

      await writeFile(join(root, "nested", "b.txt"), "beta-updated");
      const updated = await cachedDirectoryTreeSha256(root, unsupported);
      expect(readSpy).toHaveBeenCalledTimes(4);
      expect(updated).not.toBe(first);
      expect(updated).toBe(await sha256DirectoryTreeStreamed(root, unsupported));

      readSpy.mockClear();
      await writeFile(join(root, "c.txt"), "gamma");
      const added = await cachedDirectoryTreeSha256(root, unsupported);
      expect(readSpy).toHaveBeenCalledTimes(3);
      expect(added).not.toBe(updated);
      expect(added).toBe(await sha256DirectoryTreeStreamed(root, unsupported));

      readSpy.mockClear();
      const fileDigest = await cachedFileSha256(join(root, "a.txt"));
      expect(fileDigest).toBe(`sha256:${sha256Hex("alpha")}`);
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(await cachedFileSha256(join(root, "a.txt"))).toBe(fileDigest);
      expect(readSpy).toHaveBeenCalledTimes(1);

      clearCachedFileSha256();
      readSpy.mockClear();
      expect(await cachedDirectoryTreeSha256(root, unsupported)).toBe(added);
      expect(readSpy).toHaveBeenCalledTimes(3);
    } finally {
      readSpy.mockRestore();
      clearCachedFileSha256();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("SSH artifact host cache", () => {
  it("normalizes valid sha256 digests and rejects malformed inputs", () => {
    const hex = sha256Hex("ok");
    expect(normalizeSha256Hex(hex)).toBe(hex);
    expect(normalizeSha256Hex(`sha256:${hex}`)).toBe(hex);
    expect(normalizeSha256Hex("not-a-digest")).toBeNull();
    expect(normalizeSha256Hex(hex.toUpperCase())).toBeNull();
  });

  it("populates, discovers, installs without symlinks, rejects tampering/symlinks, and prunes old runnerd entries", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-ssh-runner-cache-"));
    const home = join(root, "home");
    const ws1 = join(root, "ws1");
    const ws2 = join(root, "ws2");
    await mkdir(home, { recursive: true });
    await mkdir(ws1, { recursive: true });
    await mkdir(ws2, { recursive: true });
    const runner = createLocalHomeRunner(home);
    try {
      const payload1 = "#!/bin/sh\necho runner-v1\n";
      const digest1 = sha256Hex(payload1);
      const src1 = join(ws1, "paperclip-runnerd");
      await writeFile(src1, payload1, { mode: 0o700 });

      expect(await discoverCachedSshRunner({ runner, cwd: ws1, digest: digest1 })).toBeNull();

      await populateCachedSshRunner({
        runner,
        cwd: ws1,
        sourceBinary: src1,
        digest: `sha256:${digest1}`,
        maxEntries: 2,
        minAgeMs: 0,
      });

      const cachedPath = await discoverCachedSshRunner({ runner, cwd: ws2, digest: `sha256:${digest1}` });
      expect(cachedPath).toBe(join(home, ".local", "share", "paperclip-runner", "cache", "runnerd", digest1, "paperclip-runnerd"));

      const ws2Target = join(ws2, ".paperclip-runtime", "paperclip-runner", "bin", "paperclip-runnerd");
      await installCachedSshRunner({ runner, cwd: ws2, cachedPath: cachedPath!, targetPath: ws2Target });
      const targetStat = await lstat(ws2Target);
      expect(targetStat.isFile()).toBe(true);
      expect(targetStat.isSymbolicLink()).toBe(false);
      expect(await readFile(ws2Target, "utf8")).toBe(payload1);

      await writeFile(cachedPath!, "#!/bin/sh\necho tampered\n", { mode: 0o700 });
      expect(await discoverCachedSshRunner({ runner, cwd: ws2, digest: digest1 })).toBeNull();
      await writeFile(cachedPath!, payload1, { mode: 0o700 });

      const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
      await utimes(join(home, ".local", "share", "paperclip-runner", "cache", "runnerd", digest1), oldTime, oldTime);

      for (const version of ["v2", "v3"]) {
        const body = `#!/bin/sh\necho runner-${version}\n`;
        const hex = sha256Hex(body);
        const bin = join(ws1, `runner-${version}`);
        await writeFile(bin, body, { mode: 0o700 });
        await populateCachedSshRunner({
          runner,
          cwd: ws1,
          sourceBinary: bin,
          digest: hex,
          maxEntries: 2,
          minAgeMs: 24 * 60 * 60 * 1000,
        });
      }

      const remaining = await readdir(join(home, ".local", "share", "paperclip-runner", "cache", "runnerd"));
      expect(remaining).not.toContain(digest1);
      expect(remaining).toHaveLength(2);
      expect(await readFile(ws2Target, "utf8")).toBe(payload1);

      const symlinkedHome = join(root, "symlink-home");
      await mkdir(join(symlinkedHome, ".local", "share"), { recursive: true });
      const decoy = join(root, "decoy");
      await mkdir(decoy, { recursive: true });
      await symlink(decoy, join(symlinkedHome, ".local", "share", "paperclip-runner"));
      const symlinkRunner = createLocalHomeRunner(symlinkedHome);
      await populateCachedSshRunner({ runner: symlinkRunner, cwd: ws1, sourceBinary: src1, digest: digest1 });
      expect(await discoverCachedSshRunner({ runner: symlinkRunner, cwd: ws1, digest: digest1 })).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("populates, discovers, avoids nested duplicates on re-populate, refuses symlinks, and prunes old provider-pack entries", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-ssh-pack-cache-"));
    const home = join(root, "home");
    const ws1 = join(root, "ws1");
    const packSrc = join(ws1, "provider-pack");
    await mkdir(home, { recursive: true });
    await mkdir(join(packSrc, "dist"), { recursive: true });
    await writeFile(join(packSrc, "provider-pack.json"), '{"digest":"ok"}\n');
    await writeFile(join(packSrc, "dist", "index.js"), "console.log('ok');\n");
    const runner = createLocalHomeRunner(home);
    try {
      const digest1 = sha256Hex("pack-v1");
      await populateCachedSshProviderPack({
        runner,
        cwd: ws1,
        sourcePackDir: packSrc,
        digest: `sha256:${digest1}`,
        maxEntries: 2,
        minAgeMs: 0,
      });
      await populateCachedSshProviderPack({
        runner,
        cwd: ws1,
        sourcePackDir: packSrc,
        digest: digest1,
        maxEntries: 2,
        minAgeMs: 0,
      });

      const cacheRoot = join(home, ".local", "share", "paperclip-runner", "cache", "provider-pack");
      const entry1 = join(cacheRoot, digest1);
      const entryContents = await readdir(entry1);
      expect(entryContents.sort()).toEqual(["dist", "provider-pack.json"]);
      expect((await readdir(cacheRoot)).filter((name) => name.startsWith(".tmp."))).toEqual([]);

      const discovered = await runner.execute({
        command: "sh",
        args: ["-c", SSH_PROVIDER_PACK_CACHE_DISCOVER_SCRIPT, "discover", digest1],
        cwd: ws1,
        bypassSession: true,
        timeoutMs: 10_000,
      });
      expect(discovered.exitCode).toBe(0);
      expect(discovered.stdout.trim().split(/\r?\n/)[0]).toBe(entry1);

      const ws2PackTarget = join(root, "ws2", ".paperclip-runtime", "paperclip-runner", "provider-pack");
      expect(
        await installCachedSshProviderPack({
          runner,
          cwd: ws1,
          cachedPackDir: entry1,
          targetPath: ws2PackTarget,
        }),
      ).toBe(true);
      const ws2PackStat = await lstat(ws2PackTarget);
      expect(ws2PackStat.isDirectory()).toBe(true);
      expect(ws2PackStat.isSymbolicLink()).toBe(false);
      expect(await readFile(join(ws2PackTarget, "dist", "index.js"), "utf8")).toBe("console.log('ok');\n");

      await writeFile(join(entry1, "dist", "index.js"), "corrupted();\n");
      await populateCachedSshProviderPack({
        runner,
        cwd: ws1,
        sourcePackDir: packSrc,
        digest: digest1,
        replaceExisting: true,
        maxEntries: 2,
        minAgeMs: 0,
      });
      expect(await readFile(join(entry1, "dist", "index.js"), "utf8")).toBe("console.log('ok');\n");
      expect((await readdir(cacheRoot)).filter((name) => name.startsWith(".stale.") || name.startsWith(".tmp."))).toEqual([]);

      const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
      await utimes(entry1, oldTime, oldTime);

      const digest2 = sha256Hex("pack-v2");
      const digest3 = sha256Hex("pack-v3");
      await populateCachedSshProviderPack({
        runner,
        cwd: ws1,
        sourcePackDir: packSrc,
        digest: digest2,
        maxEntries: 2,
        minAgeMs: 24 * 60 * 60 * 1000,
      });
      await populateCachedSshProviderPack({
        runner,
        cwd: ws1,
        sourcePackDir: packSrc,
        digest: digest3,
        maxEntries: 2,
        minAgeMs: 24 * 60 * 60 * 1000,
      });

      await expect(access(entry1)).rejects.toThrow();
      const remaining = (await readdir(cacheRoot)).sort();
      expect(remaining).toEqual([digest2, digest3].sort());
      expect(await readFile(join(ws2PackTarget, "dist", "index.js"), "utf8")).toBe("console.log('ok');\n");

      const symlinkedEntry = join(cacheRoot, sha256Hex("pack-symlink"));
      await symlink(packSrc, symlinkedEntry);
      const rejected = await runner.execute({
        command: "sh",
        args: ["-c", SSH_PROVIDER_PACK_CACHE_DISCOVER_SCRIPT, "discover", sha256Hex("pack-symlink")],
        cwd: ws1,
        bypassSession: true,
        timeoutMs: 10_000,
      });
      expect(rejected.stdout.trim().split(/\r?\n/).filter(Boolean)).not.toContain(symlinkedEntry);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("populates and reuses cached SSH runnerd across workspaces without touching sandbox targets", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-ssh-prep-cache-"));
    const home = join(root, "home");
    const ws1 = join(root, "ws1");
    const ws2 = join(root, "ws2");
    const sandboxWs = join(root, "sandbox-ws");
    const controllerBin = join(root, "controller-runnerd");
    await mkdir(home, { recursive: true });
    await mkdir(ws1, { recursive: true });
    await mkdir(ws2, { recursive: true });
    await mkdir(sandboxWs, { recursive: true });
    const metadata = JSON.stringify({
      schema: "paperclip-runner/runnerd-build-metadata/v1",
      binaryName: "paperclip-runnerd",
      packageName: "@paperclipai/paperclip-runner",
      binaryContractVersion: 2,
      durableSessionCapabilities: ["unlimited_runtime", "connection_lease_renewal"],
      prpTransportModes: ["dial_ws_loopback", "dial_wss", "listen_ws", "listen_ws_loopback"],
    });
    const fakeRunner = `#!/bin/sh\nif [ "$1" = "--build-metadata" ]; then printf '%s\\n' '${metadata}'; exit 0; fi\nexit 0\n`;
    await writeFile(controllerBin, fakeRunner, { mode: 0o755 });
    const runner = createLocalHomeRunner(home);
    const executeSpy = runner.execute as ReturnType<typeof vi.fn>;
    const logs: string[] = [];
    const sshSpec = {
      host: "remote-host.example",
      port: 22,
      username: "runner",
      remoteWorkspacePath: ws1,
      remoteCwd: ws1,
      privateKey: null,
      knownHosts: null,
      strictHostKeyChecking: true,
    };
    try {
      const ws1Bin = join(ws1, ".paperclip-runtime", "paperclip-runner", "bin", "paperclip-runnerd");
      const prep1 = createRemoteNativeArtifactPreparation({
        target: { kind: "remote", transport: "ssh", remoteCwd: ws1, spec: sshSpec },
        runner,
        remoteBinary: ws1Bin,
        controllerRunnerBinary: controllerBin,
        runnerRemoteBinaryPath: controllerBin,
        targetPlatformArtifactVerified: true,
        remoteRuntimeRoot: join(ws1, ".paperclip-runtime", "paperclip-runner"),
        onLog: async (_stream, chunk) => { logs.push(chunk); },
      });
      await prep1.prepare("listen_ws_loopback");
      expect(await readFile(ws1Bin, "utf8")).toBe(fakeRunner);

      executeSpy.mockClear();
      logs.length = 0;

      const ws2Bin = join(ws2, ".paperclip-runtime", "paperclip-runner", "bin", "paperclip-runnerd");
      const prep2 = createRemoteNativeArtifactPreparation({
        target: { kind: "remote", transport: "ssh", remoteCwd: ws2, spec: { ...sshSpec, remoteWorkspacePath: ws2, remoteCwd: ws2 } },
        runner,
        remoteBinary: ws2Bin,
        controllerRunnerBinary: controllerBin,
        runnerRemoteBinaryPath: controllerBin,
        targetPlatformArtifactVerified: true,
        remoteRuntimeRoot: join(ws2, ".paperclip-runtime", "paperclip-runner"),
        onLog: async (_stream, chunk) => { logs.push(chunk); },
      });
      await prep2.prepare("listen_ws_loopback");
      expect(await readFile(ws2Bin, "utf8")).toBe(fakeRunner);
      expect((await lstat(ws2Bin)).isSymbolicLink()).toBe(false);
      expect(logs).toContain("[paperclip-runner] reusing cached runnerd from the SSH host\n");
      expect(executeSpy.mock.calls.some(([req]) => typeof req.stdin === "string" && req.stdin.length > 0)).toBe(false);

      executeSpy.mockClear();
      const sandboxBin = join(sandboxWs, ".paperclip-runtime", "paperclip-runner", "bin", "paperclip-runnerd");
      const prepSandbox = createRemoteNativeArtifactPreparation({
        target: { kind: "remote", transport: "sandbox", remoteCwd: sandboxWs, runner },
        runner,
        remoteBinary: sandboxBin,
        controllerRunnerBinary: controllerBin,
        runnerRemoteBinaryPath: controllerBin,
        targetPlatformArtifactVerified: true,
        remoteRuntimeRoot: join(sandboxWs, ".paperclip-runtime", "paperclip-runner"),
      });
      await prepSandbox.prepare("listen_ws_loopback");
      expect(executeSpy.mock.calls.some(([req]) => req.args?.[2] === "paperclip-ssh-runnerd-cache-lookup")).toBe(false);
      expect(executeSpy.mock.calls.some(([req]) => req.args?.[2] === "paperclip-ssh-runnerd-cache-install")).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
