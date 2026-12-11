import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runAdapterExecutionTargetProcess, probeCalls } = vi.hoisted(() => {
  const probeCalls: Array<{ command: string; env: Record<string, string>; configToml: string | null; authJson: string | null }> = [];
  return {
    probeCalls,
    runAdapterExecutionTargetProcess: vi.fn(async (_runId: string, _target: unknown, command: string, _args: string[], options: { env: Record<string, string> }) => {
      const home = options.env.CODEX_HOME;
      probeCalls.push({
        command,
        env: options.env,
        configToml: home ? await fs.readFile(path.join(home, "config.toml"), "utf8").catch(() => null) : null,
        authJson: home ? await fs.readFile(path.join(home, "auth.json"), "utf8").catch(() => null) : null,
      });
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: [
          "{\"type\":\"thread.started\",\"thread_id\":\"thread-1\"}",
          "{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"hello\"}}",
          "{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":1,\"cached_input_tokens\":0,\"output_tokens\":1}}",
        ].join("\n"),
        stderr: "",
        pid: 123,
        startedAt: new Date().toISOString(),
      };
    }),
  };
});

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetDirectory: vi.fn(async () => {}),
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => {}),
    maybeRunSandboxInstallCommand: vi.fn(async () => null),
    runAdapterExecutionTargetProcess,
  };
});

vi.mock("./cli-version.js", async () => {
  const actual = await vi.importActual<typeof import("./cli-version.js")>("./cli-version.js");
  return { ...actual, checkCodexCliVersionForModel: vi.fn(async () => null) };
});

import { testEnvironment } from "./test.js";

/** The environment test must exercise the custom provider a run uses. */
describe("codex environment test with PAPERCLIP_CODEX_PROVIDERS", () => {
  const scratch: string[] = [];

  beforeEach(async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-codex-shared-home-"));
    scratch.push(home);
    await fs.writeFile(path.join(home, "config.toml"), "model = \"gpt-5\"\n");
    vi.stubEnv("CODEX_HOME", home);
    vi.stubEnv("OPENAI_API_KEY", "");
  });

  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    probeCalls.length = 0;
    while (scratch.length > 0) await fs.rm(scratch.pop()!, { recursive: true, force: true }).catch(() => undefined);
  });

  const providers = JSON.stringify({
    providers: { gateway: { name: "Gateway", base_url: "https://llm.example.test/openai/v1", env_key: "GATEWAY_API_KEY", wire_api: "chat" } },
    model_provider: "gateway",
  });

  it("probes the configured base_url without asking for OPENAI_API_KEY", async () => {
    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "codex_local",
      config: { engine: "cli", command: "codex", cwd: os.tmpdir(), model: "some-model",
        env: { PAPERCLIP_CODEX_PROVIDERS: providers, GATEWAY_API_KEY: "gw-key" } },
    });

    const codes = result.checks.map((check) => check.code);
    expect(codes).toContain("codex_custom_provider_configured");
    expect(codes).not.toContain("codex_openai_api_key_missing");
    expect(codes).toContain("codex_hello_probe_passed");
    expect(probeCalls).toHaveLength(1);
    const [probe] = probeCalls;
    expect(probe!.command).toBe("codex");
    expect(probe!.authJson).toBeNull();
    expect(probe!.configToml).toContain("model_provider = \"gateway\"");
    expect(probe!.configToml).toContain("base_url = \"https://llm.example.test/openai/v1\"");
    expect(probe!.configToml).toContain("model = \"gpt-5\"");
    // The temporary home is removed and the shared home is untouched.
    await expect(fs.stat(probe!.env.CODEX_HOME!)).rejects.toThrow();
    expect(await fs.readFile(path.join(process.env.CODEX_HOME!, "config.toml"), "utf8")).toBe("model = \"gpt-5\"\n");
  });

  it("leaves a caller-owned CODEX_HOME as is, like a run does", async () => {
    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "codex_local",
      config: { engine: "cli", command: "codex", cwd: os.tmpdir(),
        env: { CODEX_HOME: process.env.CODEX_HOME!, PAPERCLIP_CODEX_PROVIDERS: providers, GATEWAY_API_KEY: "gw-key" } },
    });
    expect(result.checks.map((check) => check.code)).not.toContain("codex_custom_provider_configured");
    expect(probeCalls.every((call) => call.env.CODEX_HOME === process.env.CODEX_HOME)).toBe(true);
  });

  it("warns when the custom provider's key is not set", async () => {
    vi.stubEnv("GATEWAY_API_KEY", "");
    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "codex_local",
      config: { engine: "cli", command: "codex", cwd: os.tmpdir(), env: { PAPERCLIP_CODEX_PROVIDERS: providers } },
    });
    expect(result.checks.find((check) => check.code === "codex_custom_provider_key_missing")).toMatchObject({ level: "warn" });
    expect(result.checks.map((check) => check.code)).not.toContain("codex_openai_api_key_missing");
  });
});
