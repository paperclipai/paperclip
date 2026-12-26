import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import {
  buildRemoteCodexLauncherScript,
  createRemoteNativeArtifactPreparation,
} from "./native-session-executor.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

type Request = Parameters<CommandManagedRuntimeRunner["execute"]>[0];
type Response = Awaited<ReturnType<CommandManagedRuntimeRunner["execute"]>>;

const metadata = {
  schema: "paperclip-runner/runnerd-build-metadata/v1",
  binaryName: "paperclip-runnerd",
  packageName: "@paperclipai/paperclip-runner",
  binaryContractVersion: 2,
  durableSessionCapabilities: ["unlimited_runtime", "connection_lease_renewal"],
  prpTransportModes: ["dial_ws_loopback", "dial_wss", "listen_ws"],
};

const ok = (stdout = "", stderr = ""): Response => ({
  exitCode: 0,
  signal: null,
  pid: 123,
  startedAt: new Date().toISOString(),
  timedOut: false,
  stdout,
  stderr,
});

async function runRealCommand(request: Request): Promise<Response> {
  const startedAt = new Date().toISOString();
  try {
    const { stdout, stderr } = await execFileAsync(request.command, request.args ?? [], {
      cwd: request.cwd,
      maxBuffer: 4 * 1024 * 1024,
    });
    return {
      exitCode: 0,
      signal: null,
      pid: 123,
      startedAt,
      timedOut: false,
      stdout,
      stderr,
    };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      signal: null,
      pid: 123,
      startedAt,
      timedOut: false,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? String(error),
    };
  }
}

interface RealShellFixturePaths {
  root: string;
  remoteCwd: string;
  remoteRuntimeRoot: string;
  remoteBinary: string;
  remoteCodexBinary: string;
  preinstalledRunner: string;
  preinstalledCodex: string;
  otherRunner: string;
  otherCodex: string;
}

async function makeRealShellPreparation(options: {
  intercept?: (
    request: Request,
    paths: RealShellFixturePaths,
    execReal: () => Promise<Response>,
  ) => Promise<Response | null>;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "paperclip-preinstalled-link-"));
  tempDirs.push(root);
  const remoteCwd = join(root, "workspace");
  const remoteRuntimeRoot = join(remoteCwd, ".paperclip-runtime");
  const remoteBinary = join(remoteRuntimeRoot, "bin", "paperclip-runnerd");
  const remoteCodexBinary = join(remoteRuntimeRoot, "bin", "codex");
  const preinstalledDir = join(root, "opt", "bin");
  const preinstalledRunner = join(preinstalledDir, "paperclip-runnerd");
  const preinstalledCodex = join(preinstalledDir, "codex");
  const otherRunner = join(preinstalledDir, "other-runnerd");
  const otherCodex = join(preinstalledDir, "other-codex");

  await mkdir(remoteCwd, { recursive: true });
  await mkdir(preinstalledDir, { recursive: true });
  const runnerStub = `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(metadata)}'\n`;
  const codexStub = "#!/bin/sh\nprintf 'codex-cli 0.160.0\\n'\n";
  await writeFile(preinstalledRunner, runnerStub, { mode: 0o755 });
  await writeFile(preinstalledCodex, codexStub, { mode: 0o755 });
  await writeFile(otherRunner, runnerStub, { mode: 0o755 });
  await writeFile(otherCodex, codexStub, { mode: 0o755 });

  const paths: RealShellFixturePaths = {
    root,
    remoteCwd,
    remoteRuntimeRoot,
    remoteBinary,
    remoteCodexBinary,
    preinstalledRunner,
    preinstalledCodex,
    otherRunner,
    otherCodex,
  };

  const requests: Request[] = [];
  const logs: string[] = [];
  const runner: CommandManagedRuntimeRunner = {
    allowConcurrentSyncOperations: false,
    async execute(request) {
      requests.push(request);
      const script = request.command === "sh" ? request.args?.[1] ?? "" : "";
      if (script.includes("for candidate in") && script.includes("paperclip-runnerd")) {
        return ok(`${paths.preinstalledRunner}\n`);
      }
      if (script.includes("for candidate in") && script.includes("codex")) {
        return ok(`${paths.preinstalledCodex}\n`);
      }
      const execReal = () => runRealCommand(request);
      if (options.intercept) {
        const override = await options.intercept(request, paths, execReal);
        if (override) return override;
      }
      return await execReal();
    },
  };

  const preparation = createRemoteNativeArtifactPreparation({
    target: { kind: "remote", transport: "sandbox", providerKey: "daytona", remoteCwd, runner },
    runner,
    remoteBinary,
    controllerRunnerBinary: join(root, "nonexistent-paperclip-runnerd"),
    remoteRuntimeRoot,
    remoteCodexBinary,
    targetPlatformArtifactVerified: true,
    onLog: async (_stream, chunk) => {
      logs.push(chunk);
    },
  });

  return { preparation, requests, logs, paths };
}

function makeTimeoutResponse(stderr = ""): Response {
  return {
    exitCode: null,
    signal: "SIGKILL",
    pid: 124,
    startedAt: new Date().toISOString(),
    timedOut: true,
    stdout: "",
    stderr,
  };
}

describe("remote preinstalled link timeout recovery and diagnostics", () => {
  it("accepts a real completed Codex launcher when the write command reports timedOut", async () => {
    const f = await makeRealShellPreparation({
      intercept: async (request, _paths, execReal) => {
        const script = request.args?.[1] ?? "";
        if (script.includes("paperclip_codex_launcher_tmp")) {
          const completed = await execReal();
          expect(completed.exitCode).toBe(0);
          return makeTimeoutResponse();
        }
        return null;
      },
    });

    await f.preparation.prepare("listen_ws");
    expect(
      f.requests.some((r) => r.args?.[2] === "paperclip-codex-launcher-verify"),
    ).toBe(true);
    expect(
      f.requests.some(
        (r) => r.command === f.paths.remoteCodexBinary && r.args?.[0] === "--version",
      ),
    ).toBe(true);
    expect(f.logs.join("")).toContain("using preinstalled Codex from the sandbox image");
  });

  it("accepts a real completed runner symlink when ln -sfn reports timedOut", async () => {
    const f = await makeRealShellPreparation({
      intercept: async (request, _paths, execReal) => {
        const script = request.args?.[1] ?? "";
        if (script.includes("ln -sfn")) {
          const completed = await execReal();
          expect(completed.exitCode).toBe(0);
          return makeTimeoutResponse();
        }
        return null;
      },
    });

    await f.preparation.prepare("listen_ws");
    expect(
      f.requests.some((r) => r.args?.[2] === "paperclip-runner-link-verify"),
    ).toBe(true);
    expect(
      f.requests.some(
        (r) => r.command === f.paths.remoteBinary && r.args?.[0] === "--build-metadata",
      ),
    ).toBe(true);
    expect(f.logs.join("")).toContain("using preinstalled runnerd from the sandbox image");
  });

  it("refuses a Codex symlink during real timeout readback verification", async () => {
    const secret = "sk-proj-1234567890abcdefghijklmnop";
    const f = await makeRealShellPreparation({
      intercept: async (request, paths, execReal) => {
        const script = request.args?.[1] ?? "";
        if (script.includes("paperclip_codex_launcher_tmp")) {
          await execReal();
          await unlink(paths.remoteCodexBinary);
          await symlink(paths.preinstalledCodex, paths.remoteCodexBinary);
          return makeTimeoutResponse(`timeout while linking with Bearer ${secret}`);
        }
        return null;
      },
    });

    const err = await f.preparation.prepare("listen_ws").catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(
      f.requests.some((r) => r.args?.[2] === "paperclip-codex-launcher-verify"),
    ).toBe(true);
    expect((err as Error).message).toContain(
      "runner_remote_preinstalled_link_failed: exit=null timedOut=true",
    );
    expect((err as Error).message).not.toContain(secret);
  });

  it("refuses a non-executable Codex launcher during real timeout readback verification", async () => {
    const f = await makeRealShellPreparation({
      intercept: async (request, paths, execReal) => {
        const script = request.args?.[1] ?? "";
        if (script.includes("paperclip_codex_launcher_tmp")) {
          await execReal();
          await chmod(paths.remoteCodexBinary, 0o644);
          return makeTimeoutResponse();
        }
        return null;
      },
    });

    const err = await f.preparation.prepare("listen_ws").catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(
      f.requests.some((r) => r.args?.[2] === "paperclip-codex-launcher-verify"),
    ).toBe(true);
    expect((err as Error).message).toContain(
      "runner_remote_preinstalled_link_failed: exit=null timedOut=true",
    );
  });

  it("refuses a Codex launcher pointing to the wrong binary during real timeout readback", async () => {
    const f = await makeRealShellPreparation({
      intercept: async (request, paths, execReal) => {
        const script = request.args?.[1] ?? "";
        if (script.includes("paperclip_codex_launcher_tmp")) {
          await execReal();
          await writeFile(
            paths.remoteCodexBinary,
            buildRemoteCodexLauncherScript(paths.otherCodex),
            { mode: 0o755 },
          );
          return makeTimeoutResponse();
        }
        return null;
      },
    });

    const err = await f.preparation.prepare("listen_ws").catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(
      f.requests.some((r) => r.args?.[2] === "paperclip-codex-launcher-verify"),
    ).toBe(true);
    expect((err as Error).message).toContain(
      "runner_remote_preinstalled_link_failed: exit=null timedOut=true",
    );
  });

  it("refuses a runner symlink pointing to the wrong target during real timeout readback", async () => {
    const f = await makeRealShellPreparation({
      intercept: async (request, paths, execReal) => {
        const script = request.args?.[1] ?? "";
        if (script.includes("ln -sfn")) {
          await execReal();
          await unlink(paths.remoteBinary);
          await symlink(paths.otherRunner, paths.remoteBinary);
          return makeTimeoutResponse();
        }
        return null;
      },
    });

    const err = await f.preparation.prepare("listen_ws").catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(
      f.requests.some((r) => r.args?.[2] === "paperclip-runner-link-verify"),
    ).toBe(true);
    expect(
      f.requests.some(
        (r) => r.command === f.paths.remoteBinary && r.args?.[0] === "--build-metadata",
      ),
    ).toBe(false);
    expect(f.logs.join("")).not.toContain("using preinstalled runnerd from the sandbox image");
    expect((err as Error).message).toContain("runner_remote_artifact_unavailable");
  });

  it("refuses a regular runner file instead of a symlink during real timeout readback", async () => {
    const f = await makeRealShellPreparation({
      intercept: async (request, paths, execReal) => {
        const script = request.args?.[1] ?? "";
        if (script.includes("ln -sfn")) {
          await execReal();
          await unlink(paths.remoteBinary);
          await writeFile(paths.remoteBinary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
          return makeTimeoutResponse();
        }
        return null;
      },
    });

    const err = await f.preparation.prepare("listen_ws").catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(
      f.requests.some((r) => r.args?.[2] === "paperclip-runner-link-verify"),
    ).toBe(true);
    expect(
      f.requests.some(
        (r) => r.command === f.paths.remoteBinary && r.args?.[0] === "--build-metadata",
      ),
    ).toBe(false);
    expect(f.logs.join("")).not.toContain("using preinstalled runnerd from the sandbox image");
    expect((err as Error).message).toContain("runner_remote_artifact_unavailable");
  });

  it("skips timeout readback and preserves redacted stderr on nonzero exit", async () => {
    const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz";
    const padding = "x".repeat(700);
    const f = await makeRealShellPreparation({
      intercept: async (request) => {
        const script = request.args?.[1] ?? "";
        if (script.includes("paperclip_codex_launcher_tmp")) {
          return {
            exitCode: 1,
            signal: null,
            pid: 127,
            startedAt: new Date().toISOString(),
            timedOut: false,
            stdout: "",
            stderr: `${padding} permission denied for api_key=${secret}`,
          };
        }
        return null;
      },
    });

    const err = await f.preparation.prepare("listen_ws").catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(
      f.requests.some((r) => r.args?.[2] === "paperclip-codex-launcher-verify"),
    ).toBe(false);
    expect((err as Error).message).toContain(
      "runner_remote_preinstalled_link_failed: exit=1 timedOut=false",
    );
    expect((err as Error).message).toContain("permission denied");
    expect((err as Error).message).not.toContain(secret);
    expect((err as Error).message.length).toBeLessThan(650);
  });
});
