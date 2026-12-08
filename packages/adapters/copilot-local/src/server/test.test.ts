import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterEnvironmentTestContext } from "@paperclipai/adapter-utils";

const ensureDirectoryMock = vi.hoisted(() => vi.fn(async () => {}));
const ensureCommandMock = vi.hoisted(() => vi.fn(async () => {}));
const maybeInstallMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]): Promise<unknown> => null));
const runProcessMock = vi.hoisted(() => vi.fn());

vi.mock("@paperclipai/adapter-utils/execution-target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/adapter-utils/execution-target")>()),
  describeAdapterExecutionTarget: () => "sandbox",
  ensureAdapterExecutionTargetCommandResolvable: ensureCommandMock,
  ensureAdapterExecutionTargetDirectory: ensureDirectoryMock,
  maybeRunSandboxInstallCommand: maybeInstallMock,
  resolveAdapterExecutionTargetCwd: (_target: unknown, configuredCwd: string, fallbackCwd: string) =>
    configuredCwd || fallbackCwd,
  runAdapterExecutionTargetProcess: runProcessMock,
}));

import { testEnvironment } from "./test.js";

const processResult = (overrides: Record<string, unknown> = {}) => ({
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: "",
  stderr: "",
  ...overrides,
});
const versionOutput = processResult({ stdout: "GitHub Copilot CLI 1.0.122.\nRun 'copilot update' to check for updates.\n" });
const helloOutput = processResult({
  stdout: [
    JSON.stringify({ type: "assistant.message", data: { content: "Hello." } }),
    JSON.stringify({ type: "result", sessionId: "s-1", exitCode: 0 }),
  ].join("\n"),
});

const context = (config: Record<string, unknown> = {}, extra: Partial<AdapterEnvironmentTestContext> = {}) =>
  ({
    companyId: "company-1",
    adapterType: "copilot_local",
    config: { cwd: "/tmp/project", env: { GH_TOKEN: "test-token" }, ...config },
    ...extra,
  }) satisfies AdapterEnvironmentTestContext;

const codes = (result: { checks: Array<{ code: string }> }) => result.checks.map((check) => check.code);

describe("copilot_local testEnvironment", () => {
  let emptyCopilotHome: string;

  beforeEach(async () => {
    ensureDirectoryMock.mockReset();
    ensureCommandMock.mockReset();
    maybeInstallMock.mockReset();
    maybeInstallMock.mockResolvedValue(null);
    runProcessMock.mockReset();
    emptyCopilotHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-copilot-envtest-"));
    vi.stubEnv("COPILOT_HOME", emptyCopilotHome);
    for (const key of ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "COPILOT_PROVIDER_BASE_URL"]) {
      vi.stubEnv(key, "");
    }
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(emptyCopilotHome, { recursive: true, force: true });
  });

  it("reports a healthy host with a working version and hello probe", async () => {
    runProcessMock.mockResolvedValueOnce(versionOutput).mockResolvedValueOnce(helloOutput);

    const result = await testEnvironment(context());

    expect(result.status).toBe("pass");
    expect(result.adapterType).toBe("copilot_local");
    expect(codes(result)).toEqual([
      "copilot_cwd_valid",
      "copilot_command_resolvable",
      "copilot_version_detected",
      "copilot_auth_detected",
      "copilot_hello_probe_passed",
    ]);
    expect(result.checks.find((check) => check.code === "copilot_version_detected")?.message).toContain("1.0.122");
    expect(JSON.stringify(result)).not.toContain("test-token");
    expect(runProcessMock).toHaveBeenNthCalledWith(1, expect.any(String), null, "copilot", ["--version"], expect.any(Object));
  });

  it("probes with the headless flags and prompt a real run uses, plus the configured model and effort", async () => {
    runProcessMock.mockResolvedValueOnce(versionOutput).mockResolvedValueOnce(helloOutput);

    await testEnvironment(
      context({ model: "claude-sonnet-5.5", effort: "high", extraArgs: ["--deny-tool", "shell(rm)", "--resume", "x"] }),
    );

    const [, , command, args, options] = runProcessMock.mock.calls[1]!;
    expect(command).toBe("copilot");
    expect(args).toEqual([
      "--output-format",
      "json",
      "--stream",
      "off",
      "--allow-all",
      "--no-ask-user",
      "--model",
      "claude-sonnet-5.5",
      "--reasoning-effort",
      "high",
      "--deny-tool",
      "shell(rm)",
    ]);
    expect(options).toMatchObject({
      cwd: "/tmp/project",
      stdin: "Respond with hello.",
      env: { GH_TOKEN: "test-token", NO_COLOR: "1", COPILOT_AUTO_UPDATE: "false" },
    });
  });

  it("probes without --allow-all when the agent does not skip permissions", async () => {
    runProcessMock.mockResolvedValueOnce(versionOutput).mockResolvedValueOnce(helloOutput);

    await testEnvironment(context({ dangerouslySkipPermissions: false }));

    const args = runProcessMock.mock.calls[1]![3] as string[];
    expect(args).toContain("--no-ask-user");
    expect(args).not.toContain("--allow-all");
  });

  it("downgrades missing credentials and a login-required probe to warnings", async () => {
    runProcessMock.mockResolvedValueOnce(versionOutput).mockResolvedValueOnce(
      processResult({ exitCode: 1, stderr: "Error: Authentication required. Run `copilot login`." }),
    );

    const result = await testEnvironment(context({ env: {} }));

    expect(result.status).toBe("warn");
    expect(codes(result)).toEqual(
      expect.arrayContaining(["copilot_auth_missing", "copilot_hello_probe_auth_required"]),
    );
    expect(result.checks.find((check) => check.code === "copilot_auth_missing")?.hint).toContain("copilot login");
  });

  it("fails with a specific code when the configured model is not available to the account", async () => {
    runProcessMock.mockResolvedValueOnce(versionOutput).mockResolvedValueOnce(
      processResult({
        exitCode: 1,
        stdout: JSON.stringify({ type: "session.error", data: { message: 'Execution failed: Model "gpt-9" is not available.' } }),
      }),
    );

    const result = await testEnvironment(context({ model: "gpt-9" }));

    expect(result.status).toBe("fail");
    const check = result.checks.find((entry) => entry.code === "copilot_hello_probe_model_unavailable");
    expect(check?.level).toBe("error");
    expect(check?.detail).toContain('Model "gpt-9" is not available');
  });

  it.each([
    ["times out", processResult({ exitCode: null, signal: "SIGTERM", timedOut: true }), "copilot_hello_probe_timed_out", "warn"],
    [
      "answers something else",
      processResult({ stdout: JSON.stringify({ type: "assistant.message", data: { content: "I cannot do that." } }) }),
      "copilot_hello_probe_unexpected_output",
      "warn",
    ],
    ["fails for another reason", processResult({ exitCode: 2, stderr: "error: unknown option '--stream'" }), "copilot_hello_probe_failed", "error"],
  ])("when the hello probe %s", async (_label, probeResult, code, level) => {
    runProcessMock.mockResolvedValueOnce(versionOutput).mockResolvedValueOnce(probeResult);

    const result = await testEnvironment(context());

    const check = result.checks.find((entry) => entry.code === code);
    expect(check?.level).toBe(level);
  });

  it("warns, rather than fails, when the version probe does not exit cleanly", async () => {
    runProcessMock
      .mockResolvedValueOnce(processResult({ exitCode: 1, stderr: "boom" }))
      .mockResolvedValueOnce(helloOutput);

    const result = await testEnvironment(context());

    expect(result.checks.find((check) => check.code === "copilot_version_probe_failed")?.detail).toBe("boom");
    expect(result.status).toBe("warn");
  });

  it("stops at the first blocking problem without launching the CLI", async () => {
    ensureDirectoryMock.mockRejectedValueOnce(new Error("Cannot create /nope"));
    ensureCommandMock.mockRejectedValueOnce(new Error("Command not found in PATH: copilot"));

    const result = await testEnvironment(context({ cwd: "/nope" }));

    expect(result.status).toBe("fail");
    expect(codes(result)).toEqual(["copilot_cwd_invalid", "copilot_command_unresolvable", "copilot_auth_detected"]);
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it("skips the version and hello probes for a custom command", async () => {
    const result = await testEnvironment(context({ command: "/opt/wrappers/run-copilot.sh" }));

    expect(codes(result)).toContain("copilot_hello_probe_skipped_custom_command");
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it("recognises an absolute path to the copilot binary", async () => {
    runProcessMock.mockResolvedValueOnce(versionOutput).mockResolvedValueOnce(helloOutput);

    const result = await testEnvironment(context({ command: "/opt/homebrew/bin/copilot" }));

    expect(result.status).toBe("pass");
  });

  it("probes inside a remote environment, installs the CLI there and only trusts credentials set in the adapter env", async () => {
    await fs.writeFile(
      path.join(emptyCopilotHome, "config.json"),
      JSON.stringify({ loggedInUsers: [{ host: "https://github.com", login: "host-user" }] }),
    );
    maybeInstallMock.mockResolvedValueOnce({
      code: "copilot_install_command_run",
      level: "info",
      message: "Installed the Copilot CLI.",
    });
    runProcessMock.mockResolvedValueOnce(versionOutput).mockResolvedValueOnce(helloOutput);

    const result = await testEnvironment(
      context(
        { env: {} },
        {
          executionTarget: { kind: "remote", transport: "sandbox", remoteCwd: "/workspace" } as never,
          environmentName: "Staging sandbox",
        },
      ),
    );

    expect(codes(result).slice(0, 4)).toEqual([
      "copilot_environment_target",
      "copilot_cwd_valid",
      "copilot_install_command_run",
      "copilot_command_resolvable",
    ]);
    expect(result.checks[0]!.message).toContain("Staging sandbox");
    expect(codes(result)).toContain("copilot_auth_missing");
    expect(maybeInstallMock).toHaveBeenCalledWith(
      expect.objectContaining({ adapterKey: "copilot", detectCommand: "copilot", installCommand: expect.stringContaining("@github/copilot") }),
    );
  });
});
