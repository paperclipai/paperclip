import { configuredEnvironmentProjection, CONFIGURED_ENVIRONMENT_KEYS } from "../../configured-environment.js";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllEnvs());

import { ACPX_CREDENTIAL_BINDING_ENV, CLAUDE_CRON_DISABLE_ENV, CLAUDE_TODO_TOOLS_ENV, createAcpxCredentialBinding, createAcpxSidecarHostEnvironment, createSanitizedAcpxSpawnInput } from "./environment.js";

const claudeLauncherEnv = { [CLAUDE_TODO_TOOLS_ENV]: "1", [CLAUDE_CRON_DISABLE_ENV]: "1" };

describe("ACPX launch environment", () => {
  it("enables Claude's task-list tools for the native plan and only for Claude", () => {
    const host = { PATH: "/bin", [CLAUDE_TODO_TOOLS_ENV]: "0" };
    expect(createSanitizedAcpxSpawnInput(host, "claude").env[CLAUDE_TODO_TOOLS_ENV]).toBe("1");
    expect(createSanitizedAcpxSpawnInput({ PATH: "/bin" }, "claude").env[CLAUDE_TODO_TOOLS_ENV]).toBe("1");
    expect(createSanitizedAcpxSpawnInput(host, "codex").env[CLAUDE_TODO_TOOLS_ENV]).toBeUndefined();
  });

  it("disables Claude's own cron scheduler for every Claude launch and only for Claude", () => {
    const host = { PATH: "/bin", [CLAUDE_CRON_DISABLE_ENV]: "0" };
    expect(createSanitizedAcpxSpawnInput(host, "claude").env[CLAUDE_CRON_DISABLE_ENV]).toBe("1");
    expect(createSanitizedAcpxSpawnInput({ PATH: "/bin", PAPERCLIP_RUNNER_HOME_MODE: "preconfigured" }, "claude").env[CLAUDE_CRON_DISABLE_ENV]).toBe("1");
    expect(createSanitizedAcpxSpawnInput(host, "codex").env[CLAUDE_CRON_DISABLE_ENV]).toBeUndefined();
  });

  it("rejects task shell selectors without a controller-owned helper projection", () => {
    const selectors = { BASH_ENV: "/workspace/hook.sh", ZDOTDIR: "/workspace", GH_CONFIG_DIR: "/workspace/gh" };
    expect(createSanitizedAcpxSpawnInput(selectors, "claude").env).toEqual(claudeLauncherEnv);
    for (const [key, value] of Object.entries(selectors)) {
      expect(configuredEnvironmentProjection({[key]: value})).not.toHaveProperty(key);
      expect(() => createSanitizedAcpxSpawnInput({[key]:value, [CONFIGURED_ENVIRONMENT_KEYS]:JSON.stringify([key])}, "claude")).toThrow("configured environment");
    }
  });
  it("keeps explicit Claude managed-command transport without forwarding GitHub credentials", () => {
    const helpers = { PATH: "/managed:/usr/bin", BASH_ENV: "/managed/.bashrc", ZDOTDIR: "/managed",
      GH_CONFIG_DIR: "/managed", PAPERCLIP_GITHUB_LAUNCHER_DIR: "/managed",
      PAPERCLIP_GITHUB_BROKER_URL: "http://127.0.0.1:3210", PAPERCLIP_GITHUB_BROKER_TOKEN: "session-capability",
      PAPERCLIP_GITHUB_BRIDGE_TOKEN: "bridge-capability" };
    const source = { ...helpers, GH_TOKEN: "host-secret", GITHUB_TOKEN: "host-secret",
      PAPERCLIP_GIT_TOKEN: "host-secret", NODE_OPTIONS: "--require=untrusted" };
    expect(createSanitizedAcpxSpawnInput(source, "claude").env).toEqual({ ...helpers, ...claudeLauncherEnv });
    for (const [key, value] of Object.entries(helpers)) vi.stubEnv(key, value);
    const ambient = createSanitizedAcpxSpawnInput(undefined, "claude").env;
    const sibling = createSanitizedAcpxSpawnInput(source, "cursor").env;
    for (const key of Object.keys(helpers).filter(key => key !== "PATH")) {
      expect(ambient).not.toHaveProperty(key);
      expect(sibling).not.toHaveProperty(key);
    }
    const { PAPERCLIP_GITHUB_LAUNCHER_DIR: _launcher, ...withoutLauncher } = source;
    expect(createSanitizedAcpxSpawnInput(withoutLauncher, "claude").env).toEqual({ PATH: helpers.PATH, ...claudeLauncherEnv });
    for (const [key, value] of Object.entries(helpers).filter(([key]) => key.startsWith("PAPERCLIP_GITHUB_"))) {
      expect(configuredEnvironmentProjection({ [key]: value })).not.toHaveProperty(key);
      expect(() => createSanitizedAcpxSpawnInput({ [key]: value, [CONFIGURED_ENVIRONMENT_KEYS]: JSON.stringify([key]) }, "claude")).toThrow("configured environment");
    }
  });
  it("keeps explicit Antigravity managed-command transport without forwarding GitHub credentials", () => {
    const helpers = { PATH: "/managed:/usr/bin", BASH_ENV: "/managed/.bashrc", ZDOTDIR: "/managed",
      GH_CONFIG_DIR: "/managed", PAPERCLIP_GITHUB_LAUNCHER_DIR: "/managed",
      PAPERCLIP_GITHUB_BROKER_URL: "http://127.0.0.1:3210", PAPERCLIP_GITHUB_BROKER_TOKEN: "session-capability",
      PAPERCLIP_GITHUB_BRIDGE_TOKEN: "bridge-capability" };
    const source = { ...helpers, GH_TOKEN: "raw-github-token", GITHUB_TOKEN: "raw-github-token",
      PAPERCLIP_GIT_TOKEN: "raw-git-token", ANTHROPIC_BASE_URL: "https://claude-only.example" };
    expect(createSanitizedAcpxSpawnInput(source, "antigravity").env).toEqual(helpers);
    const { PAPERCLIP_GITHUB_LAUNCHER_DIR: _launcher, ...withoutLauncher } = source;
    expect(createSanitizedAcpxSpawnInput(withoutLauncher, "antigravity").env).toEqual({ PATH: helpers.PATH });
    expect(createSanitizedAcpxSpawnInput({ ...source, PAPERCLIP_GITHUB_LAUNCHER_DIR: "  " }, "antigravity").env)
      .toEqual({ PATH: helpers.PATH });
    for (const [key, value] of Object.entries(helpers)) vi.stubEnv(key, value);
    const ambient = createSanitizedAcpxSpawnInput(undefined, "antigravity").env;
    for (const key of Object.keys(helpers).filter(key => key !== "PATH")) {
      expect(ambient).not.toHaveProperty(key);
    }
  });
  it("does not inherit ambient prepared storage", () => {
    vi.stubEnv("PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME", "/ambient/claude");
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/ambient/claude");
    vi.stubEnv("PAPERCLIP_RUNNER_HOME_MODE", undefined);
    vi.stubEnv("USER", "ambient-user");
    vi.stubEnv("LOGNAME", "ambient-logname");
    const launch = createSanitizedAcpxSpawnInput(undefined, "claude").env;
    expect(launch.PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME).toBeUndefined();
    expect(launch.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(launch.USER).toBeUndefined();
    expect(launch.LOGNAME).toBeUndefined();
  });
  it.each([undefined, "/ignored/claude"])("derives Claude's config directory from prepared storage over %s", configured => {
    const environment = { PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME: "/prepared/claude", USER: "prepared-user", LOGNAME: "prepared-logname", ...(configured ? {CLAUDE_CONFIG_DIR: configured} : {}) };
    const launch = createSanitizedAcpxSpawnInput(environment, "claude").env;
    expect(launch.CLAUDE_CONFIG_DIR).toBe("/prepared/claude");
    expect(launch.USER).toBe("prepared-user");
    expect(launch.LOGNAME).toBe("prepared-logname");
    expect(launch.PAPERCLIP_RUNNER_HOME_MODE).toBeUndefined();
    expect(launch.ACPX_CLAUDE_INCLUDE_USER_SETTINGS).toBeUndefined();
    expect(environment.CLAUDE_CONFIG_DIR).toBe(configured);
  });
  it("forwards USER and LOGNAME for preconfigured homes without synthesizing CLAUDE_CONFIG_DIR or leaking into isolated launches", () => {
    const preconfigured = createSanitizedAcpxSpawnInput({
      PATH: "/bin",
      HOME: "/Users/operator",
      USER: "operator",
      LOGNAME: "operator-login",
      PAPERCLIP_RUNNER_HOME_MODE: "preconfigured",
    }, "claude").env;
    expect(preconfigured.HOME).toBe("/Users/operator");
    expect(preconfigured.USER).toBe("operator");
    expect(preconfigured.LOGNAME).toBe("operator-login");
    expect(preconfigured.CLAUDE_CONFIG_DIR).toBeUndefined();

    const isolated = createSanitizedAcpxSpawnInput({
      PATH: "/bin",
      HOME: "/Users/operator",
      USER: "operator",
      LOGNAME: "operator-login",
      ...configuredEnvironmentProjection({ USER: "task-user", LOGNAME: "task-logname", TASK_FLAG: "kept" }),
    }, "claude").env;
    expect(isolated.USER).toBeUndefined();
    expect(isolated.LOGNAME).toBeUndefined();
    expect(isolated.TASK_FLAG).toBe("kept");
    expect(isolated.CLAUDE_CONFIG_DIR).toBeUndefined();
    for (const key of ["USER", "LOGNAME"]) {
      expect(configuredEnvironmentProjection({ [key]: "task-override" })).not.toHaveProperty(key);
      expect(() => createSanitizedAcpxSpawnInput({ [key]: "task-override", [CONFIGURED_ENVIRONMENT_KEYS]: JSON.stringify([key]) }, "claude")).toThrow("configured environment");
    }
    expect(() => createSanitizedAcpxSpawnInput({
      PATH: "/bin",
      HOME: "/Users/operator",
      USER: "-option",
      PAPERCLIP_RUNNER_HOME_MODE: "preconfigured",
    }, "claude")).toThrow("preconfigured_home_invalid");
  });
  it.each(["claude", "kimi"] as const)("retains %s Runner notification discovery while denying task-supplied overrides", agent => {
    for (const key of ["PAPERCLIP_RUNTIME_NOTIFICATION_CONTEXT", "PAPERCLIP_RUNTIME_NOTIFICATION_HELPER"]) {
      expect(createSanitizedAcpxSpawnInput({ [key]: "/private/runner/context" }, agent).env[key]).toBe("/private/runner/context");
      expect(configuredEnvironmentProjection({ [key]: "/caller/override" })).not.toHaveProperty(key);
    }
  });
  it("retains an explicit Claude MCP timeout without inheriting an ambient or sibling setting", () => {
    vi.stubEnv("MCP_TOOL_TIMEOUT", "999999");
    expect(createSanitizedAcpxSpawnInput(undefined, "claude").env).not.toHaveProperty("MCP_TOOL_TIMEOUT");
    expect(createSanitizedAcpxSpawnInput({ MCP_TOOL_TIMEOUT: "120000" }, "claude").env.MCP_TOOL_TIMEOUT).toBe("120000");
    expect(createSanitizedAcpxSpawnInput({ MCP_TOOL_TIMEOUT: "120000" }, "codex").env).not.toHaveProperty("MCP_TOOL_TIMEOUT");
  });

  it("excludes general IAM from the Pi sidecar and launch, including selected task values", () => {
    const iam = { AWS_ACCESS_KEY_ID: "general-key", AWS_SECRET_ACCESS_KEY: "general-secret", AWS_SESSION_TOKEN: "general-session" };
    const source = { ...iam, ...configuredEnvironmentProjection({ ...iam, CUSTOM_SETTING: "allowed" }), AWS_BEARER_TOKEN_BEDROCK: "provider-key" };
    const binding = createAcpxCredentialBinding(source, "pi", "session-1")!;
    expect(JSON.parse(binding).names).toEqual(["AWS_BEARER_TOKEN_BEDROCK"]);
    const sidecar = createAcpxSidecarHostEnvironment({ ...source, [ACPX_CREDENTIAL_BINDING_ENV]: binding }, "pi", "session-1");
    for (const env of [sidecar, createSanitizedAcpxSpawnInput(source, "pi").env, createSanitizedAcpxSpawnInput(sidecar, "pi").env]) {
      for (const name of Object.keys(iam)) expect(env).not.toHaveProperty(name);
      expect(env.AWS_BEARER_TOKEN_BEDROCK).toBe("provider-key");
      expect(env.CUSTOM_SETTING).toBe("allowed");
      expect(JSON.parse(env[CONFIGURED_ENVIRONMENT_KEYS]!)).toEqual(["CUSTOM_SETTING"]);
    }
    for (const name of Object.keys(iam)) {
      expect(() => createAcpxSidecarHostEnvironment({ ...source, [ACPX_CREDENTIAL_BINDING_ENV]: JSON.stringify({ ...JSON.parse(binding), names: [name] }) }, "pi", "session-1")).toThrow("explicit matching session binding");
    }
  });
  it("keeps gateway and Bedrock settings confined to the selected harness", () => {
    const source = {
      ANTHROPIC_BASE_URL: "https://gateway.example",
      ANTHROPIC_AUTH_TOKEN: "selected-key",
      CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1",
      AWS_BEARER_TOKEN_BEDROCK: "bedrock-key",
      AWS_ACCESS_KEY_ID: "general-aws-key", AWS_SECRET_ACCESS_KEY: "general-aws-secret", AWS_SESSION_TOKEN: "general-aws-session",
      PAPERCLIP_AI_PROVIDER_KEY: "codex-key", UNRELATED_SECRET: "private",
    };
    expect(createSanitizedAcpxSpawnInput(source, "claude").env).toEqual({
      ANTHROPIC_BASE_URL: source.ANTHROPIC_BASE_URL,
      ANTHROPIC_AUTH_TOKEN: "selected-key", CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "us-east-1", AWS_BEARER_TOKEN_BEDROCK: "bedrock-key",
      ...claudeLauncherEnv,
    });
    expect(createSanitizedAcpxSpawnInput(source, "codex").env).toEqual({ PAPERCLIP_AI_PROVIDER_KEY: "codex-key" });
    expect(createSanitizedAcpxSpawnInput(source, "cursor").env).toEqual({});
  });

  it("projects only the selected agent's credentials and runtime allowlist", () => {
    const source = {
      PATH: "/bin",
      LC_ALL: "C.UTF-8",
      HTTPS_PROXY: "https://proxy.example",
      OPENAI_API_KEY: "openai-secret",
      ANTHROPIC_API_KEY: "anthropic-secret",
      OPENROUTER_API_KEY: "openrouter-secret",
      PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET:
        '{"tokens":{"access_token":"managed-secret"}}',
      PAPERCLIP_RUNNER_BOOTSTRAP_TICKET: "transport-secret",
      PAPERCLIP_NATIVE_MCP_TOKEN: "bridge-secret",
      UNRELATED_SECRET: "not-visible",
    };

    const codex = createSanitizedAcpxSpawnInput(source, "codex");
    expect(codex.env).toEqual({
      PATH: "/bin",
      LC_ALL: "C.UTF-8",
      HTTPS_PROXY: "https://proxy.example",
      OPENAI_API_KEY: "openai-secret",
    });
    expect(createSanitizedAcpxSpawnInput(source, "claude").env).toEqual({
      PATH: "/bin",
      LC_ALL: "C.UTF-8",
      HTTPS_PROXY: "https://proxy.example",
      ANTHROPIC_API_KEY: "anthropic-secret",
      ...claudeLauncherEnv,
    });
    expect(createSanitizedAcpxSpawnInput(source, "pi").env).toEqual({
      PATH: "/bin",
      LC_ALL: "C.UTF-8",
      HTTPS_PROXY: "https://proxy.example",
      OPENROUTER_API_KEY: "openrouter-secret",
      OPENAI_API_KEY: "openai-secret",
      ANTHROPIC_API_KEY: "anthropic-secret",
    });
    expect(codex.env).not.toHaveProperty("PAPERCLIP_NATIVE_MCP_TOKEN");
    expect(codex.env).not.toHaveProperty(
      "PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET",
    );
    expect(Object.isFrozen(codex)).toBe(true);
    expect(Object.isFrozen(codex.env)).toBe(true);
  });

  it.each([
    ["pi", "OPENROUTER_API_KEY"], ["cursor", "CURSOR_API_KEY"],
    ["cursor", "CURSOR_AUTH_TOKEN"], ["copilot", "COPILOT_GITHUB_TOKEN"],
    ["kimi", "KIMI_API_KEY"],
    ["antigravity", "GEMINI_API_KEY"],
  ] as const)("requires an explicit %s credential binding for %s", (agent, name) => {
    vi.stubEnv(name, "ambient-secret");
    expect(createSanitizedAcpxSpawnInput(undefined, agent).env[name]).toBeUndefined();
    expect(createSanitizedAcpxSpawnInput({ [name]: "bound-secret" }, agent).env[name]).toBe("bound-secret");
  });

  it("drops alternate credentials, provider injection and configuration overrides", () => {
    const source = {
      CURSOR_API_KEY: "cursor-key", CURSOR_AUTH_TOKEN: "cursor-token", COPILOT_GITHUB_TOKEN: "copilot-key",
      GH_TOKEN: "gh-key", GITHUB_TOKEN: "github-key", COPILOT_PROVIDER_BASE_URL: "https://unapproved.invalid",
      COPILOT_MODEL: "ambient-model", CURSOR_CONFIG_DIR: "/ambient/cursor", PI_CODING_AGENT_DIR: "/ambient/pi",
      PAPERCLIP_PI_ENTRYPOINT: "/unverified/pi.js", NODE_OPTIONS: "--import=/unverified/hook.js",
      COPILOT_PKG_CACHE_HOME: "/unverified/cache", COPILOT_ALLOW_ALL: "true",
    };
    expect(createSanitizedAcpxSpawnInput(source, "cursor").env).toEqual({ CURSOR_API_KEY: "cursor-key", CURSOR_AUTH_TOKEN: "cursor-token" });
    expect(createSanitizedAcpxSpawnInput(source, "copilot").env).toEqual({ COPILOT_GITHUB_TOKEN: "copilot-key" });
    expect(createSanitizedAcpxSpawnInput(source, "pi").env).toEqual({ COPILOT_GITHUB_TOKEN: "copilot-key" });
  });

  it("strips configured Kimi model redirects, home overrides and retired gateway values while retaining selected task values", () => {
    const overrides = {
      KIMI_MODEL_NAME: "__kimi_env_model__", KIMI_MODEL_API_KEY: "unselected-model-key",
      KIMI_MODEL_BASE_URL: "https://unselected.invalid/v1", KIMI_MODEL_PROVIDER_TYPE: "openai_legacy",
      KIMI_MODEL_FUTURE_OVERRIDE: "cannot-bypass-the-prefix-check", KIMI_SECONDARY_MODEL: "other-model",
      KIMI_CODE_HOME: "/unselected/home",
    };
    const source = { ...configuredEnvironmentProjection({ ...overrides, CUSTOM_SETTING: "allowed" }),
      KIMI_API_KEY: "selected-code-key", PAPERCLIP_NATIVE_MCP_NAME: "assigned",
      PAPERCLIP_NATIVE_MCP_URL: "https://assigned.example/mcp", PAPERCLIP_NATIVE_MCP_TOKEN: "controller-only" };
    const binding = createAcpxCredentialBinding(source, "kimi", "session-1")!;
    const sidecar = createAcpxSidecarHostEnvironment({ ...source, [ACPX_CREDENTIAL_BINDING_ENV]: binding }, "kimi", "session-1");
    for (const environment of [sidecar, createSanitizedAcpxSpawnInput(source, "kimi").env,
      createSanitizedAcpxSpawnInput(sidecar, "kimi").env]) {
      for (const name of Object.keys(overrides)) expect(environment).not.toHaveProperty(name);
      expect(environment).toMatchObject({ KIMI_API_KEY: "selected-code-key", CUSTOM_SETTING: "allowed" });
      if (environment !== sidecar) for (const name of ["PAPERCLIP_NATIVE_MCP_NAME", "PAPERCLIP_NATIVE_MCP_URL", "PAPERCLIP_NATIVE_MCP_TOKEN"]) expect(environment).not.toHaveProperty(name);
      expect(JSON.parse(environment[CONFIGURED_ENVIRONMENT_KEYS]!)).toEqual(["CUSTOM_SETTING"]);
    }
    expect(createSanitizedAcpxSpawnInput(source, "kimi").env).not.toHaveProperty("PAPERCLIP_NATIVE_MCP_TOKEN");
  });

  it.each([
    ["pi", "OPENROUTER_API_KEY"], ["cursor", "CURSOR_API_KEY"],
    ["cursor", "CURSOR_AUTH_TOKEN"], ["copilot", "COPILOT_GITHUB_TOKEN"],
    ["kimi", "KIMI_API_KEY"],
    ["antigravity", "GEMINI_API_KEY"],
  ] as const)("admits only session-bound %s sidecar credentials for %s", (agent, name) => {
    const source = { [name]: "task-secret" };
    const binding = createAcpxCredentialBinding(source, agent, "session-1");
    expect(binding).not.toContain("task-secret");
    const explicit = createAcpxSidecarHostEnvironment({ ...source, [ACPX_CREDENTIAL_BINDING_ENV]: binding }, agent, "session-1");
    expect(createSanitizedAcpxSpawnInput(explicit, agent).env).toEqual(source);
    expect(explicit[ACPX_CREDENTIAL_BINDING_ENV]).toBeUndefined();
    expect(() => createAcpxSidecarHostEnvironment(source, agent, "session-1")).toThrow("explicit matching session binding");
    expect(() => createAcpxSidecarHostEnvironment({ ...source, [ACPX_CREDENTIAL_BINDING_ENV]: binding }, agent, "stale-session")).toThrow("explicit matching session binding");
  });

  it("rejects malformed, wrong-provider, duplicate and missing sidecar credential bindings", () => {
    const source = { CURSOR_API_KEY: "do-not-include-in-errors" };
    const valid = JSON.parse(createAcpxCredentialBinding(source, "cursor", "session-1")!);
    for (const binding of ["invalid-json", JSON.stringify({ ...valid, agent: "copilot" }),
      JSON.stringify({ ...valid, names: ["COPILOT_GITHUB_TOKEN"] }),
      JSON.stringify({ ...valid, names: ["CURSOR_API_KEY", "CURSOR_API_KEY"] }),
      JSON.stringify({ ...valid, names: [] }), JSON.stringify({ ...valid, extra: true })]) {
      expect(() => createAcpxSidecarHostEnvironment({ ...source, [ACPX_CREDENTIAL_BINDING_ENV]: binding }, "cursor", "session-1"))
        .toThrow(/^Candidate ACPX credentials require an explicit matching session binding$/);
    }
    expect(() => createAcpxSidecarHostEnvironment({ [ACPX_CREDENTIAL_BINDING_ENV]: JSON.stringify(valid) }, "cursor", "session-1")).toThrow("explicit matching session binding");
    expect(() => createAcpxSidecarHostEnvironment({ ...source, CURSOR_AUTH_TOKEN: "unbound", [ACPX_CREDENTIAL_BINDING_ENV]: JSON.stringify(valid) }, "cursor", "session-1")).toThrow("explicit matching session binding");
  });

  it("does not reinterpret legacy profile credential environments", () => {
    const source = { ANTHROPIC_API_KEY: "legacy", OPENAI_API_KEY: "legacy", [ACPX_CREDENTIAL_BINDING_ENV]: "irrelevant" };
    for (const agent of ["claude", "codex"] as const) {
      expect(createAcpxCredentialBinding(source, agent, "session-1")).toBeUndefined();
      expect(createAcpxSidecarHostEnvironment(source, agent, "session-1")).toBe(source);
    }
  });

  it("forwards CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT only for Claude launches", () => {
    const source = {
      PATH: "/bin",
      ANTHROPIC_BASE_URL: "https://api.inference.boundless.network",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
    };
    expect(createSanitizedAcpxSpawnInput(source, "claude").env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://api.inference.boundless.network",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
    });
    expect(createSanitizedAcpxSpawnInput(source, "codex").env).not.toHaveProperty(
      "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT",
    );
  });

  it("rejects unsafe or unbounded retained values", () => {
    expect(() =>
      createSanitizedAcpxSpawnInput({ PATH: "bad\0path" }, "codex"),
    ).toThrow("null byte");
    expect(() =>
      createSanitizedAcpxSpawnInput(
        {
          OPENAI_API_KEY: "x".repeat(64 * 1024),
        },
        "codex",
      ),
    ).toThrow("bounded launch size");
  });
});
