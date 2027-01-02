import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertValidAdapterLoginCapability } from "@paperclipai/adapter-utils";
import { listServerAdapters, requireServerAdapter } from "./registry.js";
import * as executionTarget from "@paperclipai/adapter-utils/execution-target";
import { BUILTIN_ADAPTER_TYPES } from "./builtin-adapter-types.js";
import { QUALIFIED_ACPX_PROFILES, KIMI_DISTRIBUTION_CLOSURE_SHA256 } from "../vendor/paperclip-runner/index.js";
import { assertHarnessTestPassed } from "../services/agent-harness-verification.js";

const { probeInstallation, probeGrokInstallation, probePiInstallation, probeKimiInstallation, probeKimiModels, probeKimiRemote, verifyApiKey } = vi.hoisted(() => ({
  verifyApiKey: vi.fn(),
  probeInstallation: vi.fn(),
  probeGrokInstallation: vi.fn(),
  probePiInstallation: vi.fn(),
  probeKimiInstallation: vi.fn(),
  probeKimiModels: vi.fn(),
  probeKimiRemote: vi.fn(),
}));
vi.mock("../services/ai-api-key-test.js", () => ({ validateAiApiKey: verifyApiKey }));
vi.mock("../services/kimi-connection-probe.js", () => ({ probeKimiExecutionTarget: probeKimiRemote }));
vi.mock("../vendor/paperclip-runner/live/index.js", () => ({
  probeAcpxClaudeInstallation: probeInstallation,
  probeAcpxGrokInstallation: probeGrokInstallation,
  probeAcpxPiInstallation: probePiInstallation,
  probeAcpxKimiInstallation: probeKimiInstallation,
  probeKimiModels,
  probeAcpxCursorInstallation: vi.fn(async () => undefined),
}));

// The registry registers a login capability for the two built-in interactive
// adapters. The test checks the scalar values and the presence of the required
// callbacks. It also runs the shared validator, so the built-in capabilities
// obey the same fail-closed contract as an external adapter.

describe("built-in adapter login capabilities", () => {
  it("registers the Codex device-login capability", () => {
    const capability = requireServerAdapter("codex_local").loginCapability;
    expect(capability).toBeDefined();
    if (!capability) return;
    expect(capability.panelMode).toBe("displayed_code");
    expect(capability.timeoutPolicy).toBe("caller_bounded");
    expect(capability.completionClaim).toBeUndefined();
    expect(typeof capability.getCommand).toBe("function");
    expect(typeof capability.parsePrompt).toBe("function");
    expect(() => assertValidAdapterLoginCapability(capability, "codex_local")).not.toThrow();
  });

  it("registers the Grok device-login capability", () => {
    const capability = requireServerAdapter("grok_local").loginCapability;
    expect(capability).toBeDefined();
    if (!capability) return;
    expect(capability.panelMode).toBe("displayed_code");
    expect(capability.timeoutPolicy).toBe("caller_bounded");
    expect(capability.completionClaim).toBeUndefined();
    expect(typeof capability.getCommand).toBe("function");
    expect(typeof capability.parsePrompt).toBe("function");
    expect(() => assertValidAdapterLoginCapability(capability, "grok_local")).not.toThrow();
  });

  it("registers the Claude setup-token capability", () => {
    const capability = requireServerAdapter("claude_local").loginCapability;
    expect(capability).toBeDefined();
    if (!capability) return;
    expect(capability.panelMode).toBe("submitted_browser_code");
    expect(capability.timeoutPolicy).toBe("fixed");
    expect(capability.completionClaim).toBe("storedSessionId");
    expect(typeof capability.getCommand).toBe("function");
    expect(typeof capability.parsePrompt).toBe("function");
    expect(typeof capability.captureCredential).toBe("function");
    expect(() => assertValidAdapterLoginCapability(capability, "claude_local")).not.toThrow();
  });
});

describe("built-in runtime connection tool delivery", () => {
  const expectedStrategies = new Map([
    ["acpx_local", "environment"],
    ["claude_local", "native_mcp"],
    ["codex_local", "native_mcp"],
    ["cursor_cloud", "invocation_context"],
    ["cursor", "environment"],
    ["gemini_local", "environment"],
    ["grok_local", "environment"],
    ["hermes_gateway", "invocation_context"],
    ["hermes_local", "environment"],
    ["kimi_local", "environment"],
    ["openclaw_gateway", "invocation_context"],
    ["opencode_local", "environment"],
    ["paperclip_runner", "environment"],
    ["pi_local", "environment"],
    ["process", "environment"],
    ["http", "invocation_context"],
  ] as const);

  it("requires every built-in adapter to declare its expected delivery strategy", () => {
    const builtIns = listServerAdapters().filter((adapter) => BUILTIN_ADAPTER_TYPES.has(adapter.type));
    expect(new Set(builtIns.map((adapter) => adapter.type))).toEqual(BUILTIN_ADAPTER_TYPES);
    expect(new Map(builtIns.map((adapter) => [adapter.type, adapter.runtimeToolDelivery]))).toEqual(
      expectedStrategies,
    );
  });

  it.each([...expectedStrategies])("delivers %s runtime tools through %s", (type, strategy) => {
    expect(requireServerAdapter(type).runtimeToolDelivery).toBe(strategy);
  });
});


describe("native Cursor Cloud environment checks", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  const context = { companyId: "company-test", adapterType: "paperclip_runner",
    config: { provider: "cursor_cloud", model: "caller-model", repoUrl: "https://github.com/acme/repo", env: { CURSOR_API_KEY: "bound-cloud-key" } } };

  it("checks account access without a prompt and makes unavailable model attestation explicit", async () => {
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "https://callback.example.test");
    const fetch = vi.fn(async (url: unknown) => String(url).startsWith("https://callback.example.test/") ? new Response(null, { status: 401 }) : new Response(JSON.stringify({ items: [{ id: "caller-model", displayName: "Caller model" }] }), { headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!(context);
    expect(result.status).toBe("warn");
    expect(result.checks.map(check => check.code)).toEqual(["cursor_cloud_account_ready", "cursor_cloud_model_listed", "cursor_cloud_model_identity_unverified"]);
    expect(fetch).toHaveBeenCalledWith("https://api.cursor.com/v1/models", expect.objectContaining({ method: "GET", headers: expect.objectContaining({ Authorization: "Bearer bound-cloud-key" }) }));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result)).not.toContain("bound-cloud-key");
  });

  it.each([undefined, "http://localhost:3100", "https://callback.example.test/path"])("rejects missing or invalid public callback origin %s before provider reads", async origin => {
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", origin);
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!(context);
    expect(result.status).toBe("fail");
    expect(result.checks[0]?.code).toBe("cursor_cloud_public_relay_unavailable");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports an unreachable callback before checking provider credentials", async () => {
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "https://callback.example.test");
    const fetch = vi.fn(async () => { throw new Error("network unavailable"); }); vi.stubGlobal("fetch", fetch);
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!(context);
    expect(result.checks[0]?.code).toBe("cursor_cloud_public_relay_unavailable");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects remote controllers and missing credentials before provider reads", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const remote = await requireServerAdapter("paperclip_runner").testEnvironment!({ ...context, executionTarget: { kind: "remote", transport: "ssh", remoteCwd: "/workspace", ssh: {} } as never });
    expect(remote.checks[0]?.code).toBe("cursor_cloud_local_controller_required");
    const missing = await requireServerAdapter("paperclip_runner").testEnvironment!({ ...context, config: { ...context.config, env: {} } });
    expect(missing.checks[0]?.code).toBe("cursor_cloud_api_key_missing");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("native ACPX environment checks", () => {
  beforeEach(() => {
    verifyApiKey.mockReset().mockResolvedValue(undefined);
    probeInstallation.mockReset().mockResolvedValue(undefined);
    probeGrokInstallation.mockReset().mockResolvedValue(undefined);
    probePiInstallation.mockReset().mockResolvedValue(undefined);
    probeKimiInstallation.mockReset().mockResolvedValue(undefined);
    probeKimiModels.mockReset().mockResolvedValue(undefined);
    probeKimiRemote.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  const context = {
    companyId: "company-test",
    adapterType: "paperclip_runner",
    config: { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-5" },
  };

  it("requires an explicit Kimi credential and probes its own installed runtime during qualification", async () => {
    const model = "explicit-kimi-model";
    authorizeKimi(model);
    const config = { provider: "acpx", acpxAgent: "kimi", model };
    const missing = await requireServerAdapter("paperclip_runner").testEnvironment!({ ...context, config });
    expect(missing.status).toBe("fail");
    expect(missing.checks[0].code).toBe("KIMI_AUTH_REQUIRED");
    expect(probeKimiInstallation).not.toHaveBeenCalled();

    const ready = await requireServerAdapter("paperclip_runner").testEnvironment!({ ...context, config: { ...config, env: { KIMI_API_KEY: "fixture-key" } } });
    expect(ready.status).toBe("pass");
    expect(probeKimiRemote).toHaveBeenCalledExactlyOnceWith("fixture-key", undefined, model, { companyId: context.companyId });
    expect(probeKimiInstallation).not.toHaveBeenCalled();
    expect(probeKimiModels).not.toHaveBeenCalled();
    expect(probeInstallation).not.toHaveBeenCalled();
    expect(verifyApiKey).not.toHaveBeenCalled();
    expect(ready.checks[0]).toMatchObject({ code: "kimi_metadata_verified", message: expect.stringContaining("No model prompt was sent") });
  });

  it("keeps a rejected Kimi catalog credential out of the ready lifecycle", async () => {
    const model = "explicit-kimi-model";
    authorizeKimi(model);
    probeKimiRemote.mockRejectedValue(Object.assign(new Error("The Kimi Code credential was rejected by the model catalog."), { code: "KIMI_AUTH_REQUIRED" }));
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!({ ...context,
      config: { provider: "acpx", acpxAgent: "kimi", model, env: { KIMI_API_KEY: "fixture-key" } },
    });
    expect(result.status).toBe("fail");
    expect(result.checks[0].message).toContain("credential was rejected");
  });

  it("requires the selected remote Kimi runtime and authenticated catalog instead of a host installation", async () => {
    const model = "explicit-kimi-model";
    authorizeKimi(model);
    const runner = { execute: vi.fn() };
    const target = { kind: "remote" as const, transport: "sandbox" as const, remoteCwd: "/workspace", providerKey: "test", runner };
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!({ ...context,
      config: { provider: "acpx", acpxAgent: "kimi", model, env: { KIMI_API_KEY: "fixture-key" } },
      executionTarget: target,
    });
    expect(result.status).toBe("pass");
    expect(result.checks[0]).toMatchObject({ code: "kimi_metadata_verified" });
    expect(probeKimiRemote).toHaveBeenCalledExactlyOnceWith("fixture-key", target, model, { companyId: context.companyId });
    expect(runner.execute).not.toHaveBeenCalled();
    expect(probeKimiInstallation).not.toHaveBeenCalled();
    expect(probeKimiModels).not.toHaveBeenCalled();
  });

  it("verifies a native Claude key without the global CLI or a model prompt", async () => {
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!({ ...context,
      config: { ...context.config, env: { ANTHROPIC_API_KEY: "test-key" } },
    });
    expect(result.status).toBe("pass");
    expect(verifyApiKey).toHaveBeenCalledExactlyOnceWith("anthropic", "test-key");
    expect(result.checks.map(check => check.code)).toEqual(["acpx_runtime_ready", "ai_connection_api_key_reverified"]);
  });

  it.each(["verified", "rejected", "unavailable", "missing", "managed"])("keeps remote Grok adoption tied to account verification: %s", async state => {
    if (state === "rejected") verifyApiKey.mockRejectedValue({ details: { code: "ai_connection_api_key_rejected" } });
    if (state === "unavailable") verifyApiKey.mockRejectedValue(new Error("Provider unavailable"));
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!({ ...context,
      config: { provider: "acpx", acpxAgent: "grok", model: "grok-4.7",
        env: state === "missing" ? {} : { XAI_API_KEY: "fixture-xai-key" },
        ...(state === "managed" ? { managedAiConnection: { method: "api_key" } } : {}) },
      executionTarget: { kind: "remote", transport: "sandbox", remoteCwd: "/workspace", providerKey: "test",
        runner: { execute: vi.fn().mockResolvedValue({ exitCode: 0, timedOut: false, stdout: "Linux\nx86_64\n" }) } },
    });
    if (["missing", "managed"].includes(state)) expect(verifyApiKey).not.toHaveBeenCalled();
    else expect(verifyApiKey).toHaveBeenCalledExactlyOnceWith("xai", "fixture-xai-key");
    expect(result.checks[0]).toMatchObject({ code: "acpx_remote_runtime_unverified", level: "warn" });
    if (state === "verified") expect(() => assertHarnessTestPassed(result)).not.toThrow();
    else expect(() => assertHarnessTestPassed(result)).toThrow("The harness test failed");
    expect(probeGrokInstallation).not.toHaveBeenCalled();
  });

  it.each(["ai_connection_api_key_rejected", "ai_connection_verification_failed"])("fails setup on %s", async code => {
    verifyApiKey.mockRejectedValue({ details: { code } });
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!({ ...context,
      config: { ...context.config, env: { ANTHROPIC_API_KEY: "test-key" } },
    });
    expect(result.status).toBe("fail");
    expect(result.checks.at(-1)).toMatchObject({ code, level: "error" });
  });

  it.each(["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"])("preserves the supplementary probe for custom routing via %s", async name => {
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!({ ...context,
      config: { ...context.config, env: { ANTHROPIC_API_KEY: "test-key", [name]: "configured" } },
    });
    expect(verifyApiKey).not.toHaveBeenCalled();
    expect(result.checks.some(check => check.code === "ai_connection_api_key_reverified")).toBe(false);
  });

  it("reports unsupported local platforms before a successful CLI login can mask them", async () => {
    probeInstallation.mockRejectedValue(new Error("ACPX Claude requires a supported runtime platform"));
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!(context);
    expect(result.status).toBe("fail");
    expect(result.checks).toEqual([expect.objectContaining({
      code: "acpx_runtime_unavailable",
      level: "error",
    })]);
  });

  it.each([
    ["claude", "claude-opus-5-5", "aarch64", "warn"],
    ["claude", "claude-opus-5-5", "arm64", "warn"],
    ["claude", "claude-opus-5-5", "armv7l", "fail"],
    ["grok", "grok-4.7", "aarch64", "fail"],
    ["pi", "openrouter/deepseek/deepseek-v4-flash-0731", "aarch64", "fail"],
  ])("checks the selected remote %s architecture %s without widening other providers", async (agent, model, architecture, status) => {
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!({ ...context,
      config: { provider: "acpx", acpxAgent: agent, model },
      executionTarget: { kind: "remote", transport: "sandbox", remoteCwd: "/workspace", providerKey: "test",
        runner: { execute: vi.fn().mockResolvedValue({ exitCode: 0, timedOut: false, stdout: `Linux\n${architecture}\n` }) } },
    });
    expect(result.status).toBe(status);
    expect(result.checks[0].code).toBe(status === "warn" ? "acpx_remote_runtime_unverified" : "acpx_runtime_unavailable");
    expect(probeInstallation).not.toHaveBeenCalled();
  });

  it("identifies an incomplete installation and gives the operator a repair", async () => {
    probeInstallation.mockRejectedValue(Object.assign(new Error("The Claude ACP runtime package is missing. Reinstall or rebuild Paperclip."), { code: "ACPX_RUNTIME_PACKAGE_MISSING" }));
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!(context);
    expect(result.status).toBe("fail");
    expect(result.checks[0]).toMatchObject({ code: "acpx_runtime_package_missing", message: expect.stringContaining("Reinstall or rebuild") });
  });

  it("requires a successful installed runtime probe", async () => {
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!(context);
    expect(result.status).toBe("pass");
    expect(probeInstallation).toHaveBeenCalledWith(context.config.model);
  });

  it.each([true, false])("checks Grok's own installation readiness (%s)", async (ready) => {
    if (!ready) probeGrokInstallation.mockRejectedValueOnce(new Error("Grok executable digest mismatch"));
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!({
      ...context,
      config: { provider: "acpx", acpxAgent: "grok", model: "grok-4.7" },
    });
    expect(result.status).toBe(ready ? "pass" : "fail");
    expect(probeGrokInstallation).toHaveBeenCalledWith("grok-4.7");
    expect(probeInstallation).not.toHaveBeenCalled();
  });

  it.each([true, false])("checks qualified Pi's own installation readiness (%s)", async (ready) => {
    if (!ready) probePiInstallation.mockRejectedValueOnce(new Error("Pi installation integrity mismatch"));
    const model = "openrouter/deepseek/deepseek-v4-flash-0731";
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!({
      ...context,
      config: { provider: "acpx", acpxAgent: "pi", model },
    });
    expect(result.status).toBe(ready ? "pass" : "fail");
    expect(probePiInstallation).toHaveBeenCalledWith(model);
    expect(probeInstallation).not.toHaveBeenCalled();
    expect(probeGrokInstallation).not.toHaveBeenCalled();
  });

  it("does not use the host platform to reject a remote environment", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!({
      ...context,
      executionTarget: {
        kind: "remote", transport: "sandbox", remoteCwd: "/workspace", providerKey: "test",
        runner: { execute: vi.fn().mockResolvedValue({ exitCode: 0, timedOut: false, stdout: "Linux\nx86_64\n" }) },
      },
    });
    expect(result.status).toBe("warn");
    expect(result.checks[0].code).toBe("acpx_remote_runtime_unverified");
    expect(probeInstallation).not.toHaveBeenCalled();
  });

  const sshTarget = {
    kind: "remote" as const, transport: "ssh" as const, remoteCwd: "/workspace",
    spec: {
      host: "example.test", port: 22, username: "tester", remoteCwd: "/workspace",
      remoteWorkspacePath: "/workspace", privateKey: null, knownHosts: null, strictHostKeyChecking: true,
    },
  };

  describe("remote Claude sign-in without a managed connection", () => {
    const gateway = { ANTHROPIC_BASE_URL: "http://127.0.0.1:9999", ANTHROPIC_AUTH_TOKEN: "fixture-token" };
    const test = (config: Record<string, unknown>, probe: "passed" | "auth_required") => {
      const hello = vi.spyOn(requireServerAdapter("claude_local"), "testEnvironment").mockResolvedValue({
        adapterType: "claude_local", status: probe === "passed" ? "pass" : "warn", testedAt: new Date().toISOString(),
        checks: [{ code: `claude_hello_probe_${probe}`, level: probe === "passed" ? "info" : "warn", message: "fixture" }],
      });
      const result = requireServerAdapter("paperclip_runner").testEnvironment!({ ...context,
        config: { provider: "acpx", acpxAgent: "claude", model: "vendor/model:free", ...config },
        executionTarget: { kind: "remote", transport: "sandbox", remoteCwd: "/workspace", providerKey: "test",
          runner: { execute: vi.fn().mockResolvedValue({ exitCode: 0, timedOut: false, stdout: "Linux\nx86_64\n" }) } },
      });
      return { hello, result };
    };

    it.each([["a gateway token", { env: gateway }], ["the account's own login", { homeMode: "preconfigured" }]])("verifies %s with a hello", async (_name, config) => {
      const { hello, result } = test(config, "passed");
      const checked = await result;
      expect(() => assertHarnessTestPassed(checked)).not.toThrow();
      expect(hello).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ adapterType: "claude_local",
        config: expect.objectContaining({ ...config, engine: "cli", model: "vendor/model:free" }) }));
    });

    it("reports a refused sign-in", async () => {
      const checked = await test({ env: gateway }, "auth_required").result;
      expect(() => assertHarnessTestPassed(checked)).toThrow(expect.objectContaining({ code: "harness_auth_failed" }));
    });

    it.each([["accepts", true], ["refuses", false]])("%s the login the Runner will use when the saved home paths select another one", async (_name, accountSignedIn) => {
      const root = await mkdtemp(join(tmpdir(), "remote-claude-sign-in-"));
      try {
        const [bin, account, other] = ["bin", "account", "other"].map(name => join(root, name));
        await Promise.all([bin, join(account, ".claude"), join(other, ".claude")].map(dir => mkdir(dir, { recursive: true })));
        await writeFile(join(accountSignedIn ? account : other, ".claude", "login"), "");
        await writeFile(join(account, ".profile"), `export PATH='${bin}':"$PATH"\n`);
        // Only the network hop is replaced: the command runs here as the remote account.
        await writeFile(join(bin, "ssh"), `#!/bin/sh\nfor command; do :; done\nexec env -i HOME='${account}' PATH="$PATH" sh -c "$command"\n`, { mode: 0o755 });
        await writeFile(join(bin, "claude"), `#!/bin/sh
cat >/dev/null
if [ -f "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/login" ]; then
  echo '{"type":"result","subtype":"success","is_error":false,"result":"hello","session_id":"fixture"}'
else
  echo '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Please run \`claude login\` to authenticate.","session_id":"fixture"}'
  exit 1
fi
`, { mode: 0o755 });
        vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
        vi.spyOn(executionTarget, "runAdapterExecutionTargetShellCommand").mockResolvedValue({ exitCode: 0, signal: null, timedOut: false, stdout: "Linux\nx86_64\n", stderr: "", pid: null, startedAt: new Date().toISOString() });
        const checked = await requireServerAdapter("paperclip_runner").testEnvironment!({ ...context,
          config: { provider: "acpx", acpxAgent: "claude", model: "vendor/model:free", homeMode: "preconfigured", env: { HOME: other, CLAUDE_CONFIG_DIR: join(other, ".claude") } },
          executionTarget: { ...sshTarget, remoteCwd: root, spec: { ...sshTarget.spec, remoteCwd: root, remoteWorkspacePath: root } },
        });
        expect(checked.checks.map(check => check.code)).toContain(`claude_hello_probe_${accountSignedIn ? "passed" : "auth_required"}`);
      } finally {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
      }
    });

    it("does not let the remote account's login vouch for an isolated home", async () => {
      const { hello, result } = test({}, "passed");
      const checked = await result;
      expect(hello).not.toHaveBeenCalled();
      expect(() => assertHarnessTestPassed(checked)).toThrow("The harness test failed");
    });
  });

  it.each([
    ["Linux\nx86_64\n", "warn"],
    ["Darwin\nx86_64\n", "warn"],
    ["Darwin\narm64\n", "warn"],
    ["Linux\naarch64\n", "warn"],
    ["Linux\narm64\n", "warn"],
    ["Linux\narmv7l\n", "fail"],
    ["", "fail"],
  ])("qualifies the SSH platform from its own uname output %j", async (stdout, status) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.spyOn(process, "arch", "get").mockReturnValue("x64");
    const probe = vi.spyOn(executionTarget, "runAdapterExecutionTargetShellCommand").mockResolvedValue({
      exitCode: 0, timedOut: false, stdout, stderr: "", signal: null, pid: null, startedAt: new Date(0).toISOString(),
    });
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!({ ...context, executionTarget: sshTarget });
    expect(result.status).toBe(status);
    expect(probe).toHaveBeenCalledWith(expect.any(String), sshTarget, "uname -s && uname -m", {
      cwd: "/workspace", env: {}, timeoutSec: 15,
    });
  });

  it.each(["timeout", "exit", "exception"])("does not qualify an SSH target after a probe %s", async (failure) => {
    const probe = vi.spyOn(executionTarget, "runAdapterExecutionTargetShellCommand");
    if (failure === "exception") probe.mockRejectedValue(new Error("connection unavailable"));
    else probe.mockResolvedValue({
      exitCode: failure === "exit" ? 1 : 0, timedOut: failure === "timeout",
      stdout: "Linux\nx86_64\n", stderr: "", signal: null, pid: null, startedAt: new Date(0).toISOString(),
    });
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!({ ...context, executionTarget: sshTarget });
    expect(result.status).toBe("fail");
    expect(result.checks[0].code).toBe("acpx_runtime_unavailable");
  });
});

function authorizeKimi(model: string) {
  vi.stubEnv("PAPERCLIP_ACPX_CANDIDATE_ADMISSION", JSON.stringify({ schema: "paperclip.acpx-candidate-admission.v1",
    companyId: "company-test", agent: "kimi", model, profileDigest: QUALIFIED_ACPX_PROFILES.kimi.commandDigest,
    platform: "linux", architecture: "x64", nativeClosureDigest: `sha256:${KIMI_DISTRIBUTION_CLOSURE_SHA256["linux-x64"]}`,
    expiresAt: Date.now() + 60_000 }));
}

describe("plugin Runner-task environment checks", () => {
  it.each([
    { provider: "codex", model: "gpt-6.1-sol" },
    { provider: "acpx", acpxAgent: "claude", model: "claude-opus-5-5" },
    { provider: "acpx", acpxAgent: "cursor", model: "claude-4.5-sonnet" },
    { provider: "acpx", acpxAgent: "kimi", model: "kimi-k2.5" },
  ])("requires a managed AI connection (or bound env credential for cursor/kimi/pi) before any task operation: %j", async config => {
    const runnerTask = vi.fn();
    const result = await requireServerAdapter("paperclip_runner").testEnvironment!({ companyId: "company-test", adapterType: "paperclip_runner", config,
      executionTarget: { kind: "remote", transport: "sandbox", remoteCwd: ".", leaseId: "probe-lease",
        runnerTaskProbe: { runId: "probe-run", sessionId: "probe-session" }, runnerTask } as never });
    expect(result).toMatchObject({ adapterType: "paperclip_runner", status: "fail",
      checks: [{ code: "ai_connection_required", level: "error", message: expect.stringContaining("requires a managed AI connection") }] });
    expect(runnerTask).not.toHaveBeenCalled();
    expect(() => assertHarnessTestPassed(result)).toThrow(expect.objectContaining({ code: "ai_connection_required" }));
  });

  it.each([
    { provider: "acpx", acpxAgent: "cursor", model: "claude-4.5-sonnet", env: { CURSOR_API_KEY: "cursor-key" } },
    { provider: "acpx", acpxAgent: "kimi", model: "kimi-k2.5", env: { KIMI_API_KEY: "kimi-key" } },
    { provider: "acpx", acpxAgent: "pi", model: "openrouter/anthropic/claude-sonnet-4.6", env: { OPENROUTER_API_KEY: "pi-key" } },
  ])("delegates env-bound $acpxAgent on a plugin Runner-task target to probePluginRunnerEnvironment", async config => {
    const runnerTask = vi.fn(async () => ({
      kind: "description",
      launchPreparationVersion: 1,
      projectAuthCheckVersion: 1,
      taskId: "probe-task",
      runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
    }));
    const runnerRuntime = await import("../vendor/paperclip-runner/index.js");
    const probeSpy = vi.spyOn(runnerRuntime, "probeNativeRunnerEnvironment").mockImplementation(async input => {
      await input.onCleanupConfirmed?.();
      return { provider: "acpx", providerDriver: "acpx_runtime", effectiveModel: config.model, helloProbePassed: true };
    });
    try {
      const result = await requireServerAdapter("paperclip_runner").testEnvironment!({
        companyId: "company-test",
        adapterType: "paperclip_runner",
        config,
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          remoteCwd: ".",
          leaseId: "probe-lease",
          runnerTaskProbe: { runId: "probe-run", sessionId: "probe-session" },
          runnerTask,
        } as never,
      });
      expect(result.status).toBe("pass");
      expect(runnerTask).toHaveBeenCalledWith({ kind: "describe" });
      expect(probeSpy).toHaveBeenCalledOnce();
    } finally {
      probeSpy.mockRestore();
    }
  });
});
