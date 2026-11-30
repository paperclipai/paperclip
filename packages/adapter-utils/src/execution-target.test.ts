import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as ssh from "./ssh.js";
import * as serverUtils from "./server-utils.js";
import {
  cleanupGitHubOperationLaunchers,
  prepareGitHubOperationLaunchers,
  adapterExecutionTargetUsesManagedHome,
  adapterExecutionTargetSessionIdentity,
  normalizeAdapterExecutionTargetSessionIdentity,
  ensureAdapterExecutionTargetRuntimeCommandInstalled,
  ensureAdapterExecutionTargetDirectory,
  ensureAdapterExecutionTargetLocalWorkspace,
  ensureAdapterExecutionTargetCommandResolvable,
  isAdapterExecutionTargetUnavailableError,
  resolveAdapterExecutionTargetCwd,
  runAdapterExecutionTargetProcess,
  runAdapterExecutionTargetShellCommand,
  type AdapterSshExecutionTarget,
} from "./execution-target.js";

function sshExecutionTarget(): AdapterSshExecutionTarget {
  return {
    kind: "remote",
    transport: "ssh",
    remoteCwd: "/srv/paperclip/workspace",
    spec: {
      host: "ssh.example.test",
      port: 22,
      username: "ssh-user",
      remoteCwd: "/srv/paperclip/workspace",
      remoteWorkspacePath: "/srv/paperclip/workspace",
      privateKey: null,
      knownHosts: null,
      strictHostKeyChecking: true,
    },
  };
}

describe("persisted execution target identities", () => {
  it("retains SSH session guards without persisting connection credentials or socket paths", () => {
    const target = sshExecutionTarget();
    target.spec.useHostAuth = false;
    const identity = adapterExecutionTargetSessionIdentity(target)!;
    expect(normalizeAdapterExecutionTargetSessionIdentity({ ...identity, privateKey: "credential canary", tailscaleSocket: "/private/socket", unexpected: { secret: "canary" } })).toEqual(identity);
    expect(normalizeAdapterExecutionTargetSessionIdentity({ ...identity, port: "22" })).toBeNull();
    expect(normalizeAdapterExecutionTargetSessionIdentity({ ...identity, host: {} })).toBeNull();
  });
  it("retains sandbox lease guards and rejects unknown transports", () => {
    const target = { kind: "remote" as const, transport: "sandbox" as const, remoteCwd: "/workspace", providerKey: "fixture", environmentId: "environment", leaseId: "lease" };
    const identity = adapterExecutionTargetSessionIdentity(target)!;
    expect(normalizeAdapterExecutionTargetSessionIdentity({ ...identity, credential: "canary" })).toEqual(identity);
    expect(normalizeAdapterExecutionTargetSessionIdentity({ ...identity, transport: "unknown" })).toBeNull();
  });
});

describe("execution target validation failures", () => {
  afterEach(() => vi.restoreAllMocks());
  const result = { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", pid: null, startedAt: "" };

  it.each(["directory", "command"] as const)("preserves temporary %s probe failures", async check => {
    for (const failure of ["timeout", "transport", "interrupted"] as const) {
      const target = { kind: "remote" as const, transport: "sandbox" as const, remoteCwd: "/workspace", runner: {
        execute: vi.fn(async () => {
          if (failure === "transport") throw Object.assign(new Error("private transport detail"), { code: "ECONNRESET" });
          return { ...result, exitCode: null, timedOut: failure === "timeout", signal: failure === "interrupted" ? "SIGTERM" : null };
        }),
      } };
      const work = check === "directory"
        ? ensureAdapterExecutionTargetDirectory("test", target, "/workspace", { cwd: "/workspace", env: {} })
        : ensureAdapterExecutionTargetCommandResolvable("opencode", target, "/workspace", {});
      const error = await work.catch(error => error);
      expect(isAdapterExecutionTargetUnavailableError(error)).toBe(true);
    }
  });

  it("preserves SSH disconnections instead of reporting a missing directory", async () => {
    vi.spyOn(ssh, "runSshCommand").mockRejectedValue(Object.assign(new Error("private SSH detail"), { code: 255 }));
    const error = await ensureAdapterExecutionTargetDirectory("test", sshExecutionTarget(), "/workspace", {
      cwd: "/workspace", env: {},
    }).catch(error => error);
    expect(isAdapterExecutionTargetUnavailableError(error)).toBe(true);
  });

  it.each(["directory", "command"] as const)("retains a confirmed missing %s as a configuration failure", async check => {
    const target = { kind: "remote" as const, transport: "sandbox" as const, remoteCwd: "/workspace", runner: {
      execute: vi.fn(async () => ({ ...result, exitCode: 1 })),
    } };
    const error = await (check === "directory"
      ? ensureAdapterExecutionTargetDirectory("test", target, "/workspace", { cwd: "/workspace", env: {} })
      : ensureAdapterExecutionTargetCommandResolvable("opencode", target, "/workspace", {})).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(isAdapterExecutionTargetUnavailableError(error)).toBe(false);
  });

  it("does not turn an installation timeout into a permanent missing command", async () => {
    const execute = vi.fn().mockResolvedValueOnce({ ...result, exitCode: 1 })
      .mockResolvedValueOnce({ ...result, exitCode: null, timedOut: true })
      .mockResolvedValueOnce({ ...result, exitCode: 1 });
    const target = { kind: "remote" as const, transport: "sandbox" as const, remoteCwd: "/workspace", runner: { execute } };
    const error = await ensureAdapterExecutionTargetCommandResolvable("opencode", target, "/workspace", {}, {
      installCommand: "install-fixture",
    }).catch(error => error);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(isAdapterExecutionTargetUnavailableError(error)).toBe(true);
  });
});

describe("runAdapterExecutionTargetShellCommand", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("quotes remote shell commands with the shared SSH quoting helper", async () => {
    const runSshCommandSpy = vi.spyOn(ssh, "runSshCommand").mockResolvedValue({
      stdout: "",
      stderr: "",
    });

    await runAdapterExecutionTargetShellCommand(
      "run-1",
      sshExecutionTarget(),
      `printf '%s\\n' "$HOME" && echo "it's ok"`,
      {
        cwd: "/tmp/local",
        env: {},
      },
    );

    // runSshCommand owns profile sourcing and the outer shell wrapper —
    // the caller passes the raw command string. Wrapping it here would
    // double-nest the login shell and re-source profiles after the explicit
    // env override, silently undoing identity-var preservation.
    expect(runSshCommandSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "ssh.example.test",
        username: "ssh-user",
      }),
      `printf '%s\\n' "$HOME" && echo "it's ok"`,
      expect.any(Object),
    );
  });

  it("sanitizes inherited host env before SSH shell execution", async () => {
    vi.stubEnv("PATH", "/host/bin:/usr/bin");
    vi.stubEnv("HOME", "/Users/local");

    const runSshCommandSpy = vi.spyOn(ssh, "runSshCommand").mockResolvedValue({
      stdout: "",
      stderr: "",
    });

    await runAdapterExecutionTargetShellCommand(
      "run-1b",
      sshExecutionTarget(),
      "env",
      {
        cwd: "/tmp/local",
        env: {
          PATH: "/host/bin:/usr/bin",
          HOME: "/Users/local",
          SAFE_VALUE: "visible",
        },
      },
    );

    expect(runSshCommandSpy).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(String),
      expect.objectContaining({
        env: {
          SAFE_VALUE: "visible",
        },
      }),
    );
  });

  it("returns a timedOut result when the SSH shell command times out", async () => {
    vi.spyOn(ssh, "runSshCommand").mockRejectedValue(Object.assign(new Error("timed out"), {
      code: "ETIMEDOUT",
      stdout: "partial stdout",
      stderr: "partial stderr",
      signal: "SIGTERM",
    }));
    const onLog = vi.fn(async () => {});

    const result = await runAdapterExecutionTargetShellCommand(
      "run-2",
      sshExecutionTarget(),
      "sleep 10",
      {
        cwd: "/tmp/local",
        env: {},
        onLog,
      },
    );

    expect(result).toMatchObject({
      exitCode: null,
      signal: "SIGTERM",
      timedOut: true,
      stdout: "partial stdout",
      stderr: "partial stderr",
    });
    expect(onLog).toHaveBeenCalledWith("stdout", "partial stdout");
    expect(onLog).toHaveBeenCalledWith("stderr", "partial stderr");
  });

  it("returns a timedOut result for the rejection runSshCommand gives when its timeout kills ssh", async () => {
    vi.spyOn(ssh, "runSshCommand").mockRejectedValue(Object.assign(new Error("Process exited with code -1"), {
      code: null,
      signal: "SIGTERM",
      killed: true,
      stdout: "",
      stderr: "",
    }));

    const result = await runAdapterExecutionTargetShellCommand("run-2b", sshExecutionTarget(), "sleep 10", { cwd: "/tmp/local", env: {} });

    expect(result).toMatchObject({ exitCode: null, signal: "SIGTERM", timedOut: true });
  });

  it("returns the SSH process exit code for non-zero remote command failures", async () => {
    vi.spyOn(ssh, "runSshCommand").mockRejectedValue(Object.assign(new Error("non-zero exit"), {
      code: 17,
      stdout: "partial stdout",
      stderr: "partial stderr",
      signal: null,
    }));
    const onLog = vi.fn(async () => {});

    const result = await runAdapterExecutionTargetShellCommand(
      "run-3",
      sshExecutionTarget(),
      "false",
      {
        cwd: "/tmp/local",
        env: {},
        onLog,
      },
    );

    expect(result).toMatchObject({
      exitCode: 17,
      signal: null,
      timedOut: false,
      stdout: "partial stdout",
      stderr: "partial stderr",
    });
    expect(onLog).toHaveBeenCalledWith("stdout", "partial stdout");
    expect(onLog).toHaveBeenCalledWith("stderr", "partial stderr");
  });

  it("keeps managed homes disabled for both local and SSH targets", () => {
    expect(adapterExecutionTargetUsesManagedHome(null)).toBe(false);
    expect(adapterExecutionTargetUsesManagedHome({
      kind: "remote",
      transport: "ssh",
      remoteCwd: "/srv/paperclip/workspace",
      spec: {
        host: "ssh.example.test",
        port: 22,
        username: "ssh-user",
        remoteCwd: "/srv/paperclip/workspace",
        remoteWorkspacePath: "/srv/paperclip/workspace",
        privateKey: null,
        knownHosts: null,
        strictHostKeyChecking: true,
      },
    })).toBe(false);
  });

  it("uses a managed home on SSH when the agent has a configured AI connection", () => {
    const target = sshExecutionTarget();
    expect(adapterExecutionTargetUsesManagedHome(target, true)).toBe(false);
    expect(adapterExecutionTargetUsesManagedHome({ ...target, spec: { ...target.spec, useHostAuth: false } }, true)).toBe(true);
    expect(adapterExecutionTargetUsesManagedHome({ ...target, spec: { ...target.spec, useHostAuth: true } }, true)).toBe(false);
    expect(adapterExecutionTargetUsesManagedHome(null, true)).toBe(false);
  });
});

describe("runAdapterExecutionTargetProcess", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([true, false, undefined])("preserves the sandbox session choice %s and command outcome", async (useSession) => {
    const stopped = vi.fn();
    const onLog = vi.fn(async (_stream: "stdout" | "stderr", _chunk: string) => {});
    const completed = {
      exitCode: 7, signal: null, timedOut: false, stdout: "partial output",
      stderr: "fixture failure", pid: null, startedAt: "2020-01-01T00:00:00.000Z",
    };
    const execute = vi.fn(async (input: { onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void> }) => {
      await input.onLog?.("stdout", completed.stdout);
      return completed;
    });
    const result = await runAdapterExecutionTargetProcess("run-fixture", {
      kind: "remote", transport: "sandbox", remoteCwd: "/workspace", runner: { execute },
    }, "opencode", ["run"], {
      cwd: "/local", env: {}, timeoutSec: 14400, graceSec: 20,
      onLog, onProcessStopped: stopped, ...(useSession === undefined ? {} : { useSession }),
    });
    const call = execute.mock.calls[0]![0];
    expect(call).toMatchObject({ command: "opencode", args: ["run"], cwd: "/workspace", timeoutMs: 14400000 });
    if (useSession === undefined) expect(call).not.toHaveProperty("useSession");
    else expect(call).toHaveProperty("useSession", useSession);
    if (useSession === true) expect(call).toHaveProperty("commandTimeoutMs", 14400000);
    else expect(call).not.toHaveProperty("commandTimeoutMs");
    expect(result).toEqual(completed);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(onLog.mock.calls).toEqual([["stdout", "partial output"]]);
    expect(stopped).toHaveBeenCalledTimes(1);
  });

  it.each([
    { target: { kind: "local" } as const, label: "a local target" },
    { target: null, label: "no target" },
  ])("threads the inherited env profile into the local child for $label", async ({ target }) => {
    // Fixture values only; the child prints key names, never values.
    vi.stubEnv("DATABASE_URL", "fake-db");
    vi.stubEnv("OPENROUTER_API_KEY", "fake-openrouter");
    try {
      const childEnvKeys = async (inheritedEnvProfile?: string) => {
        const result = await runAdapterExecutionTargetProcess(randomUUID(), target, process.execPath, [
          "-e", "process.stdout.write(JSON.stringify(Object.keys(process.env)))",
        ], {
          cwd: process.cwd(), env: { EXPLICIT_VALUE: "visible" }, timeoutSec: 15, graceSec: 1,
          onLog: async () => {}, ...(inheritedEnvProfile ? { inheritedEnvProfile } : {}),
        });
        expect(result.exitCode).toBe(0);
        return JSON.parse(result.stdout) as string[];
      };

      const withProfile = await childEnvKeys("opencode");
      expect(withProfile).toContain("OPENROUTER_API_KEY");
      expect(withProfile).toContain("EXPLICIT_VALUE");
      expect(withProfile).not.toContain("DATABASE_URL");

      const withoutProfile = await childEnvKeys();
      expect(withoutProfile).not.toContain("OPENROUTER_API_KEY");
      expect(withoutProfile).toContain("EXPLICIT_VALUE");
      expect(withoutProfile).not.toContain("DATABASE_URL");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    "claude", "codex", "opencode", "pi", "gemini", "kimi", "grok", "cursor", "hermes",
    undefined, null, "unknown", "__proto__", "constructor", "toString", "hasOwnProperty",
    "CLAUDE", "OpenCode", "Pi",
  ])("never passes a server-only secret to a local child, but passes configured env (profile=%s)", async (profile) => {
    // Fixture values only; the child prints key names, never values.
    const serverOnly = {
      DATABASE_URL: "fake-db",
      database_url: "fake-db-lower",
      BETTER_AUTH_SECRET: "fake-auth-secret",
      Better_Auth_Secret: "fake-auth-secret-mixed",
      GH_TOKEN: "fake-gh",
      GITHUB_TOKEN: "fake-github",
      PAPERCLIP_AGENT_JWT_SECRET: "fake-jwt-secret",
      paperclip_agent_jwt_secret: "fake-jwt-secret-lower",
    };
    for (const [key, value] of Object.entries(serverOnly)) vi.stubEnv(key, value);
    try {
      const result = await runAdapterExecutionTargetProcess(randomUUID(), { kind: "local" }, process.execPath, [
        "-e", "process.stdout.write(JSON.stringify(Object.keys(process.env)))",
      ], {
        cwd: process.cwd(), env: { GATEWAY_API_KEY: "fake-gateway-key" }, timeoutSec: 15, graceSec: 1,
        onLog: async () => {}, inheritedEnvProfile: profile,
      });
      expect(result.exitCode).toBe(0);
      const keys = JSON.parse(result.stdout) as string[];
      for (const key of Object.keys(serverOnly)) expect(keys).not.toContain(key);
      expect(keys).toContain("GATEWAY_API_KEY");
      expect(keys).toContain("PATH");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the sanitized server env for the local SSH client and sends only the explicit env to the remote side", async () => {
    const binDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-fake-ssh-"));
    const capturePath = path.join(binDir, "capture.json");
    // A fake `ssh` that records its own env key names and decodes the remote
    // script that the SSH transport sends on stdin. It records names and
    // markers only, never values.
    await writeFile(path.join(binDir, "ssh"), [
      `#!${process.execPath}`,
      "const fs = require(\"node:fs\");",
      "let input = \"\";",
      "process.stdin.on(\"data\", (chunk) => { input += chunk; });",
      "process.stdin.on(\"end\", () => {",
      "  const script = Buffer.from(input.split(\"\\n\")[0] ?? \"\", \"base64\").toString(\"utf8\");",
      "  fs.writeFileSync(" + JSON.stringify(capturePath) + ", JSON.stringify({",
      "    clientKeys: Object.keys(process.env),",
      "    remoteHasExplicit: script.includes(\"EXPLICIT_VALUE=\"),",
      "    remoteHasServerKey: [\"DATABASE_URL\", \"SSH_AUTH_SOCK\", \"OPENROUTER_API_KEY\"].filter((key) => script.includes(key)),",
      "  }));",
      "});",
      "",
    ].join("\n"), { mode: 0o755 });
    // Fixture values only.
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    vi.stubEnv("DATABASE_URL", "fake-db");
    vi.stubEnv("SSH_AUTH_SOCK", "/tmp/fake-ssh-agent.sock");
    vi.stubEnv("OPENROUTER_API_KEY", "fake-openrouter");
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "fake-jwt-secret");
    try {
      const result = await runAdapterExecutionTargetProcess(randomUUID(), sshExecutionTarget(), "agent-cli", ["--json"], {
        cwd: process.cwd(), env: { EXPLICIT_VALUE: "visible" }, timeoutSec: 15, graceSec: 1,
        onLog: async () => {}, inheritedEnvProfile: "opencode",
      });
      expect(result.exitCode).toBe(0);
      const capture = JSON.parse(await readFile(capturePath, "utf8")) as {
        clientKeys: string[]; remoteHasExplicit: boolean; remoteHasServerKey: string[];
      };
      // The local SSH client keeps the sanitized server env, as before.
      expect(capture.clientKeys).toContain("SSH_AUTH_SOCK");
      expect(capture.clientKeys).toContain("DATABASE_URL");
      expect(capture.clientKeys).not.toContain("PAPERCLIP_AGENT_JWT_SECRET");
      // The remote command receives only the explicit env.
      expect(capture.remoteHasExplicit).toBe(true);
      expect(capture.remoteHasServerKey).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await rm(binDir, { recursive: true, force: true });
    }
  });

  it("sanitizes inherited host env before SSH process execution", async () => {
    vi.stubEnv("PATH", "/host/bin:/usr/bin");
    vi.stubEnv("HOME", "/Users/local");

    const runChildProcessSpy = vi.spyOn(serverUtils, "runChildProcess").mockResolvedValue({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      pid: null,
      startedAt: new Date().toISOString(),
    });

    await runAdapterExecutionTargetProcess(
      "run-ssh-process",
      sshExecutionTarget(),
      "agent-cli",
      ["--json"],
      {
        cwd: "/tmp/local",
        env: {
          PATH: "/host/bin:/usr/bin",
          HOME: "/Users/local",
          SAFE_VALUE: "visible",
        },
        timeoutSec: 5,
        graceSec: 1,
        useSession: true,
        onLog: async () => {},
      },
    );

    expect(runChildProcessSpy).toHaveBeenCalledWith(
      "run-ssh-process",
      "agent-cli",
      ["--json"],
      expect.objectContaining({
        env: {
          SAFE_VALUE: "visible",
        },
      }),
    );
    expect(runChildProcessSpy.mock.calls[0]![3]).not.toHaveProperty("useSession");
  });
});

describe("ensureAdapterExecutionTargetRuntimeCommandInstalled", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("runs install commands for sandbox targets", async () => {
    const runner = {
      execute: vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        pid: null,
        startedAt: new Date().toISOString(),
      })),
    };

    await ensureAdapterExecutionTargetRuntimeCommandInstalled({
      runId: "run-install",
      target: {
        kind: "remote",
        transport: "sandbox",
        providerKey: "e2b",
        remoteCwd: "/remote/workspace",
        runner,
      },
      installCommand: "npm install -g @google/gemini-cli",
      cwd: "/local/workspace",
      env: { PATH: "/usr/bin" },
      timeoutSec: 30,
    });

    expect(runner.execute).toHaveBeenCalledWith(expect.objectContaining({
      command: "sh",
      args: ["-c", "npm install -g @google/gemini-cli"],
      cwd: "/remote/workspace",
      env: { PATH: "/usr/bin" },
      timeoutMs: 30_000,
    }));
  });

  it("skips install commands for SSH targets", async () => {
    const runSshCommandSpy = vi.spyOn(ssh, "runSshCommand").mockResolvedValue({
      stdout: "",
      stderr: "",
    });

    await ensureAdapterExecutionTargetRuntimeCommandInstalled({
      runId: "run-skip",
      target: sshExecutionTarget(),
      installCommand: "npm install -g @google/gemini-cli",
      cwd: "/tmp/local",
      env: {},
    });

    expect(runSshCommandSpy).not.toHaveBeenCalled();
  });
});

describe("resolveAdapterExecutionTargetCwd", () => {
  const sshTarget = sshExecutionTarget();

  it("falls back to the remote cwd when no adapter cwd is configured", () => {
    expect(resolveAdapterExecutionTargetCwd(sshTarget, "", "/Users/host/repo/server")).toBe(
      "/srv/paperclip/workspace",
    );
    expect(resolveAdapterExecutionTargetCwd(sshTarget, "   ", "/Users/host/repo/server")).toBe(
      "/srv/paperclip/workspace",
    );
    expect(resolveAdapterExecutionTargetCwd(sshTarget, null, "/Users/host/repo/server")).toBe(
      "/srv/paperclip/workspace",
    );
  });

  it("preserves an explicit adapter cwd when one is configured", () => {
    expect(
      resolveAdapterExecutionTargetCwd(
        sshTarget,
        "/srv/paperclip/custom-agent-dir",
        "/Users/host/repo/server",
      ),
    ).toBe("/srv/paperclip/custom-agent-dir");
  });

  it("keeps the local fallback cwd for local targets", () => {
    expect(resolveAdapterExecutionTargetCwd(null, "", "/Users/host/repo/server")).toBe(
      "/Users/host/repo/server",
    );
  });
});


describe("GitHub launcher lifecycle", () => {
  it("removes only the completed run's launchers and leaves concurrent runs usable", async () => {
    const first = { runId: randomUUID(), target: null };
    const second = { runId: randomUUID(), target: null };
    try {
      const a = await prepareGitHubOperationLaunchers({ ...first, cwd: "/tmp", env: {} });
      const b = await prepareGitHubOperationLaunchers({ ...second, cwd: "/tmp", env: {} });
      await cleanupGitHubOperationLaunchers(first);
      await expect(access(a.PAPERCLIP_GITHUB_LAUNCHER_DIR)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(`${b.PAPERCLIP_GITHUB_LAUNCHER_DIR}/git`, "utf8")).toContain("PAPERCLIP_GITHUB_BROKER_URL");
      await cleanupGitHubOperationLaunchers(first); // teardown replay is harmless
    } finally {
      await cleanupGitHubOperationLaunchers(first);
      await cleanupGitHubOperationLaunchers(second);
    }
  });

  it("bounds remote cleanup to one run and rejects traversal", async () => {
    const runner = { execute: vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false,
      stdout: "", stderr: "", pid: null, startedAt: new Date().toISOString() })) };
    const target = { kind: "remote" as const, transport: "sandbox" as const,
      providerKey: "e2b", remoteCwd: "/remote/workspace", runner };
    await cleanupGitHubOperationLaunchers({ runId: "finished-run", target });
    expect(runner.execute).toHaveBeenCalledWith({ command: "sh",
      args: ["-c", "rm -rf -- '/remote/workspace/.paperclip-runtime/paperclip-runner/github/finished-run'"],
      cwd: "/remote/workspace", timeoutMs: 5_000 });
    await expect(cleanupGitHubOperationLaunchers({ runId: "../other", target })).rejects.toThrow("Invalid GitHub launcher run ID");
    expect(runner.execute).toHaveBeenCalledTimes(1);
  });
});


describe("controller workspace preparation", () => {
  it.each(["local", "copy", "in_place"] as const)("keeps %s workspace access on its owning filesystem", async mode => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-remote-path-"));
    try {
      const mount = path.join(root, "remote-filesystem");
      await writeFile(mount, "Not a controller directory");
      const cwd = path.join(mount, "workspace");
      const target = mode === "local" ? null : { ...sshExecutionTarget(), remoteCwd: cwd,
        workspaceRealization: { mode, authoritativeRoot: cwd, pathAliases: [], outboundRestorePaths: [] } };
      const prepare = ensureAdapterExecutionTargetLocalWorkspace(target, cwd);
      if (mode === "in_place") await expect(prepare).resolves.toBeUndefined();
      else await expect(prepare).rejects.toMatchObject({ code: "ENOTDIR" });
      expect(await readFile(mount, "utf8")).toBe("Not a controller directory");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
