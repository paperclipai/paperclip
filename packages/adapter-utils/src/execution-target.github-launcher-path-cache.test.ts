import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearSandboxGitHubExecutionEnvironmentCacheForTests,
  prepareGitHubExecutionEnvironment,
  prepareGitHubOperationLaunchers,
} from "./execution-target.js";

describe("sandbox GitHub launcher remote PATH caching", () => {
  afterEach(() => {
    clearSandboxGitHubExecutionEnvironmentCacheForTests();
  });

  function makeSandboxTarget(providerLeaseId: string, commands: string[], remotePath = "/opt/nvm/bin:/usr/local/bin:/usr/bin:/bin") {
    return {
      kind: "remote" as const,
      transport: "sandbox" as const,
      environmentId: "env-gh-path-cache",
      leaseId: `lease-${providerLeaseId}`,
      remoteCwd: "/workspace/repo",
      sandboxLeaseAcquisition: { outcome: "created" as const, providerLeaseId },
      runner: {
        execute: vi.fn(async (req: { command: string; args?: string[]; stdin?: string }) => {
          const script = req.args?.join(" ") ?? "";
          commands.push(script);
          if (script.includes("PAPERCLIP_GIT_CONTEXT_V1")) {
            return {
              exitCode: 0,
              stdout: `\0PAPERCLIP_GIT_CONTEXT_V1\0PAPERCLIP_INTERNAL_REMOTE_PATH\0${remotePath}\0\0PAPERCLIP_GIT_CONTEXT_END\0`,
              stderr: "",
              timedOut: false,
            };
          }
          if (script.includes('printf \'\\000%s\\000\' "$PATH"')) {
            return {
              exitCode: 0,
              stdout: `\0${remotePath}\0`,
              stderr: "",
              timedOut: false,
            };
          }
          const uploadCount = req.stdin?.match(/<<'/g)?.length ?? 0;
          const stdout = uploadCount > 0
            ? `${Array.from({ length: uploadCount }, () => JSON.stringify({ uploaded: true })).join("\n")}\n`
            : "";
          return { exitCode: 0, stdout, stderr: "", timedOut: false };
        }),
      },
    };
  }

  it("reuses remote PATH captured by prepareGitHubExecutionEnvironment without leaking internal env keys or re-probing PATH", async () => {
    const commands: string[] = [];
    const remotePath = "/opt/custom/bin:/usr/bin:/bin";
    const target = makeSandboxTarget("sandbox-a", commands, remotePath);

    const ghEnv = await prepareGitHubExecutionEnvironment({
      target: target as never,
      cwd: "/local/cwd",
      env: {},
      hostCredentials: false,
      networkAccess: true,
    });

    expect(ghEnv).not.toHaveProperty("PAPERCLIP_INTERNAL_REMOTE_PATH");
    expect(commands).toHaveLength(1);

    const launcherEnv = await prepareGitHubOperationLaunchers({
      runId: "run-path-cache-1",
      target: target as never,
      cwd: "/local/cwd",
      env: ghEnv,
      broker: { url: "http://127.0.0.1:1234", token: "tok" },
    });

    const pathProbes = commands.filter((cmd) => cmd.includes('printf \'\\000%s\\000\' "$PATH"'));
    expect(pathProbes).toHaveLength(0);
    expect(launcherEnv.PATH).toContain(remotePath);
  });

  it("misses cache on a different sandbox lease and probes PATH cleanly", async () => {
    const commandsA: string[] = [];
    const targetA = makeSandboxTarget("sandbox-a", commandsA, "/path-a/bin:/usr/bin");
    await prepareGitHubExecutionEnvironment({
      target: targetA as never,
      cwd: "/local/cwd",
      env: {},
      hostCredentials: false,
      networkAccess: true,
    });

    const commandsB: string[] = [];
    const targetB = makeSandboxTarget("sandbox-b", commandsB, "/path-b/bin:/usr/bin");
    const launcherEnvB = await prepareGitHubOperationLaunchers({
      runId: "run-path-cache-2",
      target: targetB as never,
      cwd: "/local/cwd",
      env: {},
      broker: { url: "http://127.0.0.1:1234", token: "tok" },
    });

    const pathProbesB = commandsB.filter((cmd) => cmd.includes('printf \'\\000%s\\000\' "$PATH"'));
    expect(pathProbesB).toHaveLength(1);
    expect(launcherEnvB.PATH).toContain("/path-b/bin:/usr/bin");
  });
});
