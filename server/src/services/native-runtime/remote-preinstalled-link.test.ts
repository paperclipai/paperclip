import { describe, expect, it } from "vitest";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import {
  buildRemoteCodexLauncherScript,
  createRemoteNativeArtifactPreparation,
} from "./native-session-executor.js";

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

function makePreparation(handler: (request: Request) => Response | Promise<Response>) {
  const requests: Request[] = [];
  const logs: string[] = [];
  const runner: CommandManagedRuntimeRunner = {
    allowConcurrentSyncOperations: false,
    async execute(request) {
      requests.push(request);
      return await handler(request);
    },
  };
  const remoteCwd = "/workspace";
  const remoteBinary = "/workspace/.paperclip-runtime/bin/paperclip-runnerd";
  const remoteCodexBinary = "/workspace/.paperclip-runtime/bin/codex";
  const preinstalledRunner = "/opt/paperclip-runner/bin/paperclip-runnerd";
  const preinstalledCodex = "/opt/paperclip-runner/bin/codex";
  const preparation = createRemoteNativeArtifactPreparation({
    target: { kind: "remote", transport: "sandbox", providerKey: "daytona", remoteCwd, runner },
    runner,
    remoteBinary,
    controllerRunnerBinary: "/nonexistent/paperclip-runnerd",
    remoteRuntimeRoot: "/workspace/.paperclip-runtime",
    remoteCodexBinary,
    targetPlatformArtifactVerified: true,
    onLog: async (_stream, chunk) => {
      logs.push(chunk);
    },
  });
  return {
    preparation,
    requests,
    logs,
    remoteBinary,
    remoteCodexBinary,
    preinstalledRunner,
    preinstalledCodex,
  };
}

function handleBaseCommand(
  request: Request,
  paths: { preinstalledRunner: string; preinstalledCodex: string; remoteBinary: string; remoteCodexBinary: string },
): Response | null {
  const script = request.command === "sh" ? request.args?.[1] ?? "" : "";
  if (script.includes("for candidate in") && script.includes("paperclip-runnerd")) {
    return ok(`${paths.preinstalledRunner}\n`);
  }
  if (script.includes("for candidate in") && script.includes("codex")) {
    return ok(`${paths.preinstalledCodex}\n`);
  }
  if (request.args?.[0] === "--build-metadata") {
    return ok(`${JSON.stringify(metadata)}\n`);
  }
  if (request.args?.[0] === "--version") {
    return ok("codex-cli 0.160.0\n");
  }
  return null;
}

describe("remote preinstalled link timeout recovery and diagnostics", () => {
  it("accepts a completed Codex launcher when the write command reports timedOut", async () => {
    const f = makePreparation((request) => {
      const base = handleBaseCommand(request, f);
      if (base) return base;
      const script = request.args?.[1] ?? "";
      if (script.includes("ln -sfn")) return ok();
      if (script.includes("paperclip_codex_launcher_tmp")) {
        return {
          exitCode: null,
          signal: "SIGKILL",
          pid: 124,
          startedAt: new Date().toISOString(),
          timedOut: true,
          stdout: "",
          stderr: "",
        };
      }
      if (request.args?.[2] === "paperclip-codex-launcher-verify") {
        return ok(buildRemoteCodexLauncherScript(f.preinstalledCodex));
      }
      throw new Error(`Unexpected command: ${JSON.stringify(request)}`);
    });

    await f.preparation.prepare("listen_ws");
    expect(
      f.requests.some((r) => r.args?.[2] === "paperclip-codex-launcher-verify"),
    ).toBe(true);
    expect(
      f.requests.some((r) => r.command === f.remoteCodexBinary && r.args?.[0] === "--version"),
    ).toBe(true);
    expect(f.logs.join("")).toContain("using preinstalled Codex from the sandbox image");
  });

  it("accepts a completed runner symlink when ln -sfn reports timedOut", async () => {
    const f = makePreparation((request) => {
      const base = handleBaseCommand(request, f);
      if (base) return base;
      const script = request.args?.[1] ?? "";
      if (script.includes("ln -sfn")) {
        return {
          exitCode: null,
          signal: "SIGKILL",
          pid: 125,
          startedAt: new Date().toISOString(),
          timedOut: true,
          stdout: "",
          stderr: "",
        };
      }
      if (request.args?.[2] === "paperclip-runner-link-verify") {
        return ok(`${f.preinstalledRunner}\n`);
      }
      if (script.includes("paperclip_codex_launcher_tmp")) return ok();
      throw new Error(`Unexpected command: ${JSON.stringify(request)}`);
    });

    await f.preparation.prepare("listen_ws");
    expect(
      f.requests.some((r) => r.args?.[2] === "paperclip-runner-link-verify"),
    ).toBe(true);
    expect(
      f.requests.some((r) => r.command === f.remoteBinary && r.args?.[0] === "--build-metadata"),
    ).toBe(true);
    expect(f.logs.join("")).toContain("using preinstalled runnerd from the sandbox image");
  });

  it("rejects with redacted diagnostics when a timed-out Codex launcher does not match", async () => {
    const secret = "sk-proj-1234567890abcdefghijklmnop";
    const f = makePreparation((request) => {
      const base = handleBaseCommand(request, f);
      if (base) return base;
      const script = request.args?.[1] ?? "";
      if (script.includes("ln -sfn")) return ok();
      if (script.includes("paperclip_codex_launcher_tmp")) {
        return {
          exitCode: null,
          signal: "SIGKILL",
          pid: 126,
          startedAt: new Date().toISOString(),
          timedOut: true,
          stdout: "",
          stderr: `timeout while linking with Bearer ${secret}`,
        };
      }
      if (request.args?.[2] === "paperclip-codex-launcher-verify") {
        return ok("#!/bin/sh\nexec '/wrong/path' \"$@\"\n");
      }
      throw new Error(`Unexpected command: ${JSON.stringify(request)}`);
    });

    const err = await f.preparation.prepare("listen_ws").catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("runner_remote_preinstalled_link_failed: exit=null timedOut=true");
    expect((err as Error).message).not.toContain(secret);
  });

  it("skips timeout readback and preserves redacted stderr on nonzero exit", async () => {
    const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz";
    const padding = "x".repeat(700);
    const f = makePreparation((request) => {
      const base = handleBaseCommand(request, f);
      if (base) return base;
      const script = request.args?.[1] ?? "";
      if (script.includes("ln -sfn")) return ok();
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
      throw new Error(`Unexpected command: ${JSON.stringify(request)}`);
    });

    const err = await f.preparation.prepare("listen_ws").catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(
      f.requests.some((r) => r.args?.[2] === "paperclip-codex-launcher-verify"),
    ).toBe(false);
    expect((err as Error).message).toContain("runner_remote_preinstalled_link_failed: exit=1 timedOut=false");
    expect((err as Error).message).toContain("permission denied");
    expect((err as Error).message).not.toContain(secret);
    expect((err as Error).message.length).toBeLessThan(650);
  });
});
