import { composeCopilotSystemInstructions, COPILOT_TASK_ORIENTATION_INSTRUCTIONS } from "./copilot-profile.js";
import { configuredEnvironmentProjection } from "../../configured-environment.js";
import { preconfiguredHomeEnvironment } from "../preconfigured-home.js";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { acpxSidecarErrorCode } from "../../cli/acpx-sidecar-input.js";
import { resolveQualifiedAcpxProfile } from "./qualified-profiles.js";
import { createAcpxRecoveryBinding } from "./recovery-identity.js";
import {
  prepareAcpxRuntimeSandbox,
  refreshCopilotSystemInstructions,
  readAcpxRecoveryWorkspace,
} from "./runtime-sandbox.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("ACPX runtime sandbox", () => {
  it.each([false, true])("allows selected task secrets in Codex shells (agent identity: %s)", async identity => {
    const fixture = await sandboxFixture("codex");
    const pages = { PAPERCLIP_PAGE_AWS_SECRET_ACCESS_KEY: "task-pages-secret", CUSTOM_TOKEN: "task-service-secret" };
    const sandbox = await prepareAcpxRuntimeSandbox({ binding: fixture.binding, agent: "codex", environment: {
      PATH: process.env.PATH, OPENAI_API_KEY: "provider-secret", HOST_SECRET: "unselected-secret",
      PAPERCLIP_OBSERVABILITY_CODEX_CONFIG: JSON.stringify({ exporter: "none", trace_exporter: "none", metrics_exporter: "none" }),
      OTEL_EXPORTER_OTLP_LOGS_HEADERS: "authorization=Bearer%20export-canary",
      ...configuredEnvironmentProjection(pages), ...(identity ? { PAPERCLIP_AGENT_KEY_ID: "agent-key" } : {}),
    } });
    const config = await readFile(join(sandbox.agentHomeDirectory, "config.toml"), "utf8");
    const keys = JSON.parse(config.split("\n").find(line => line.startsWith("include_only = "))?.slice("include_only = ".length) ?? "[]");
    expect(keys).toEqual(expect.arrayContaining([...Object.keys(pages), "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS", "DENO_CERT", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"]));
    expect(keys).not.toContain("OPENAI_API_KEY");
    expect(keys).not.toContain("HOST_SECRET");
    expect(keys).not.toContain("PAPERCLIP_OBSERVABILITY_CODEX_CONFIG");
    expect(keys).not.toContain("OTEL_EXPORTER_OTLP_LOGS_HEADERS");
    expect(sandbox.persistedEnvironment).not.toHaveProperty("PAPERCLIP_OBSERVABILITY_CODEX_CONFIG");
    expect(sandbox.launchEnvironment).toMatchObject(pages);
    for (const value of Object.values(pages)) expect(config).not.toContain(value);
  });

  it.each(["claude", "codex"] as const)("uses existing %s home without creating or changing config", async (agent) => {
    const fixture = await sandboxFixture(agent);
    const home = join(temporaryDirectories.at(-1)!, "user-home");
    await mkdir(home, { mode: 0o755 });
    const providerHome = join(home, agent === "claude" ? ".claude" : ".codex");
    await mkdir(providerHome);
    const config = join(providerHome, agent === "claude" ? "settings.json" : "config.toml");
    const contents = agent === "claude" ? '{"permissions":{"ask":["Bash"]}}' : 'approval_policy = "never"';
    await writeFile(config, contents);
    const environment = { HOME: home, XDG_CACHE_HOME: join(home, "custom-cache"), PAPERCLIP_RUNNER_HOME_MODE: "preconfigured", PATH: "/usr/bin:/bin" };
    const expectedHostUser = userInfo().username;
    for (let attempt = 0; attempt < 2; attempt++) {
      const sandbox = await prepareAcpxRuntimeSandbox({ binding: fixture.binding, agent, environment });
      expect(sandbox.launchEnvironment.XDG_CACHE_HOME).toBe(environment.XDG_CACHE_HOME);
      expect(sandbox.launchEnvironment.USER).toBe(expectedHostUser);
      expect(sandbox.launchEnvironment.LOGNAME).toBe(expectedHostUser);
      expect(sandbox.persistedEnvironment.USER).toBe(expectedHostUser);
      expect(sandbox.persistedEnvironment.LOGNAME).toBe(expectedHostUser);
      if (agent === "claude") {
        expect(sandbox.launchEnvironment.CLAUDE_CONFIG_DIR).toBeUndefined();
        expect(sandbox.persistedEnvironment.CLAUDE_CONFIG_DIR).toBeUndefined();
      }
      expect(sandbox.homeDirectory).toBe(await realpath(home));
      expect(sandbox.agentHomeDirectory).toBe(await realpath(providerHome));
      expect(sandbox.launchEnvironment.PAPERCLIP_ACPX_ISOLATED_CONTEXT).toBeUndefined();
      expect(sandbox.protectedPaths).not.toContain(home);
      expect(await readFile(config, "utf8")).toBe(contents);
      expect((await stat(home)).mode & 0o777).toBe(0o755);
      await expect(stat(join(sandbox.root, "home"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("preserves explicit preconfigured USER/LOGNAME and CLAUDE_CONFIG_DIR, rejects invalid user identities, and keeps isolated sandboxes stripped", async () => {
    const fixture = await sandboxFixture("claude");
    const home = join(temporaryDirectories.at(-1)!, "operator-home");
    const explicitClaudeDir = join(home, "custom-claude");
    await mkdir(explicitClaudeDir, { recursive: true, mode: 0o755 });

    const preconfigured = await prepareAcpxRuntimeSandbox({
      binding: fixture.binding,
      agent: "claude",
      environment: {
        HOME: home,
        USER: "operator-user",
        LOGNAME: "operator-logname",
        CLAUDE_CONFIG_DIR: explicitClaudeDir,
        PAPERCLIP_RUNNER_HOME_MODE: "preconfigured",
        PATH: "/usr/bin:/bin",
      },
    });
    expect(preconfigured.launchEnvironment.USER).toBe("operator-user");
    expect(preconfigured.launchEnvironment.LOGNAME).toBe("operator-logname");
    expect(preconfigured.launchEnvironment.CLAUDE_CONFIG_DIR).toBe(explicitClaudeDir);
    expect(preconfigured.persistedEnvironment.USER).toBe("operator-user");
    expect(preconfigured.persistedEnvironment.LOGNAME).toBe("operator-logname");
    expect(preconfigured.persistedEnvironment.CLAUDE_CONFIG_DIR).toBe(explicitClaudeDir);

    const userFromLogname = await prepareAcpxRuntimeSandbox({
      binding: fixture.binding,
      agent: "claude",
      environment: {
        HOME: home,
        LOGNAME: "logname-only",
        PAPERCLIP_RUNNER_HOME_MODE: "preconfigured",
      },
    });
    expect(userFromLogname.launchEnvironment.USER).toBe("logname-only");
    expect(userFromLogname.launchEnvironment.LOGNAME).toBe("logname-only");
    expect(userFromLogname.launchEnvironment.CLAUDE_CONFIG_DIR).toBeUndefined();

    const domainUser = await prepareAcpxRuntimeSandbox({
      binding: fixture.binding,
      agent: "claude",
      environment: {
        HOME: home,
        USER: "CORP\\operator",
        PAPERCLIP_RUNNER_HOME_MODE: "preconfigured",
      },
    });
    expect(domainUser.launchEnvironment.USER).toBe("CORP\\operator");
    expect(domainUser.launchEnvironment.LOGNAME).toBe("CORP\\operator");

    for (const invalid of ["", "   ", "-option", "bad\nuser", "bad\ruser", "bad\0user", "bad/user"]) {
      await expect(
        prepareAcpxRuntimeSandbox({
          binding: fixture.binding,
          agent: "claude",
          environment: {
            HOME: home,
            USER: invalid,
            PAPERCLIP_RUNNER_HOME_MODE: "preconfigured",
          },
        }),
      ).rejects.toThrow("preconfigured_home_invalid");
    }

    const isolatedFixture = await sandboxFixture("claude");
    const isolated = await prepareAcpxRuntimeSandbox({
      binding: isolatedFixture.binding,
      agent: "claude",
      environment: {
        HOME: home,
        USER: "ambient-host-user",
        LOGNAME: "ambient-host-logname",
        PATH: "/usr/bin:/bin",
      },
    });
    expect(isolated.launchEnvironment.USER).toBeUndefined();
    expect(isolated.launchEnvironment.LOGNAME).toBeUndefined();
    expect(isolated.persistedEnvironment.USER).toBeUndefined();
    expect(isolated.persistedEnvironment.LOGNAME).toBeUndefined();

    // Recovery identity continues to bind only directory paths so saved sessions from
    // earlier releases carry forward unchanged regardless of USER/LOGNAME resolution.
    const profile = resolveQualifiedAcpxProfile("claude", fixture.binding.requestedModel);
    const savedReleaseHomeBinding = { HOME: await realpath(home) };
    const currentHomeBinding = preconfiguredHomeEnvironment({
      HOME: home,
      USER: "operator-user",
      LOGNAME: "operator-logname",
      PAPERCLIP_RUNNER_HOME_MODE: "preconfigured",
    });
    expect(currentHomeBinding).toEqual(savedReleaseHomeBinding);
    const savedBinding = await createAcpxRecoveryBinding({
      runtimeDirectory: join(fixture.root, "runtime"),
      normalizedSessionId: "saved-preconfigured-session",
      workingDirectory: fixture.binding.workspacePath,
      profile,
      requestedModel: fixture.binding.requestedModel,
      permissionMode: "approve-all",
      homeBinding: savedReleaseHomeBinding,
    });
    const resumedBinding = await createAcpxRecoveryBinding({
      runtimeDirectory: join(fixture.root, "runtime"),
      normalizedSessionId: "saved-preconfigured-session",
      workingDirectory: fixture.binding.workspacePath,
      profile,
      requestedModel: fixture.binding.requestedModel,
      permissionMode: "approve-all",
      homeBinding: currentHomeBinding,
    });
    expect(resumedBinding.profileDigest).toBe(savedBinding.profileDigest);
    expect(resumedBinding.profileSessionKey).toBe(savedBinding.profileSessionKey);
  });

  it("reuses a prepared Claude home without importing old permission settings", async () => {
    const fixture = await sandboxFixture("claude");
    const home = await realpath(fixture.root);
    const profile = join(home, "profile");
    await mkdir(profile, {mode: 0o700});
    const skills = join(home, "skills");
    await mkdir(skills);
    await writeFile(join(skills, "SKILL.md"), "Shared skills");
    await symlink(skills, join(profile, "skills"));
    await writeFile(join(profile, "settings.json"), '{"agentOwned":true}');
    const environment = { HOME: home, PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME: profile };
    const first = await prepareAcpxRuntimeSandbox({ binding: fixture.binding, agent: "claude", environment, providerPolicy: {readOnly:true} });
    await first.initializeOwnedConfiguration!();
    expect(first.agentHomeDirectory).toBe(profile);
    expect(first.launchEnvironment.CLAUDE_CONFIG_DIR).toBe(profile);
    expect(first.persistedEnvironment.CLAUDE_CONFIG_DIR).toBe(profile);
    expect(first.launchEnvironment.USER).toBe(userInfo().username);
    expect(first.launchEnvironment.LOGNAME).toBe(userInfo().username);
    expect(first.persistedEnvironment.USER).toBe(userInfo().username);
    expect(first.persistedEnvironment.LOGNAME).toBe(userInfo().username);
    expect(first.launchEnvironment.PAPERCLIP_ACPX_ISOLATED_CONTEXT).toBe("1");
    expect(first.protectedPaths).toContain(profile);
    const settings = JSON.parse(await readFile(join(profile, "settings.json"), "utf8"));
    expect(settings.agentOwned).toBeUndefined();
    expect(settings.model).toBe(fixture.binding.requestedModel);
    expect(await readFile(join(profile, "skills", "SKILL.md"), "utf8")).toBe("Shared skills");
    const other = await sandboxFixture("claude");
    const second = await prepareAcpxRuntimeSandbox({ binding: other.binding, agent: "claude", environment });
    expect(second.agentHomeDirectory).toBe(profile);
    expect(second.root).not.toBe(first.root);
    const conflicting = { ...environment, CLAUDE_CONFIG_DIR: "ignored-relative-path" };
    const overridden = await prepareAcpxRuntimeSandbox({ binding: other.binding, agent: "claude", environment: conflicting });
    expect(overridden.agentHomeDirectory).toBe(profile);
    expect(overridden.launchEnvironment.CLAUDE_CONFIG_DIR).toBe(profile);
    expect(conflicting.CLAUDE_CONFIG_DIR).toBe("ignored-relative-path");
    expect(preconfiguredHomeEnvironment(conflicting)).toEqual(preconfiguredHomeEnvironment(environment));
    const alias = join(home, "profile-alias");
    await symlink(profile, alias);
    for (const invalid of ["relative-profile", alias]) {
      await expect(prepareAcpxRuntimeSandbox({ binding: other.binding, agent: "claude", environment: {...environment, PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME: invalid} })).rejects.toThrow("prepared_harness_home_invalid");
    }
  });

  it("restores Grok permission controls on recovery without importing compatible hooks or credentials", async () => {
    const fixture = await sandboxFixture("grok");
    const sandbox = await prepareAcpxRuntimeSandbox({ binding: fixture.binding, agent: "grok" });
    const configPath = join(sandbox.agentHomeDirectory, "config.toml");
    const requirementsPath = join(sandbox.agentHomeDirectory, "requirements.toml");
    await writeFile(configPath, '[permission]\nallow = ["Bash"]\n');
    await writeFile(requirementsPath, '[ui]\ndisable_bypass_permissions_mode = false\n');
    await prepareAcpxRuntimeSandbox({ binding: fixture.binding, agent: "grok" });
    const config = await readFile(configPath, "utf8");
    expect(config).toContain('ask = ["Bash", "Read", "Edit", "Grep", "MCPTool", "WebFetch", "WebSearch"]');
    expect(config).not.toContain('allow =');
    expect(config).toContain('login_shell_capture = false');
    expect(config).toContain('exclude = ["XAI_API_KEY"]');
    expect(config).toContain('[compat.claude]\nhooks = false\nmcps = false');
    expect(config).toContain('[subagents]\nenabled = true');
    expect(await readFile(requirementsPath, "utf8")).toContain('disable_bypass_permissions_mode = true');
    expect((await stat(requirementsPath)).mode & 0o777).toBe(0o600);
  });

  it.each([true, false])("preserves Grok search policy %s above compatible project settings", async disabled => {
    const fixture = await sandboxFixture("grok");
    const sandbox = await prepareAcpxRuntimeSandbox({ binding: { ...fixture.binding, grokDisableWebSearch: disabled }, agent: "grok" });
    expect(await readFile(join(sandbox.agentHomeDirectory, "config.toml"), "utf8")).toContain(`disable_web_search = ${disabled}`);
    const requirements = await readFile(join(sandbox.agentHomeDirectory, "requirements.toml"), "utf8");
    expect(requirements.includes("disable_web_search = true")).toBe(disabled);
  });

  it("keeps provider credentials outside identity-enabled Codex shell commands", async () => {
    const fixture = await sandboxFixture("codex");
    const sandbox = await prepareAcpxRuntimeSandbox({
      binding: fixture.binding, agent: "codex", environment: {
        PATH: process.env.PATH,
        OPENAI_API_KEY: "provider-secret", MY_SERVICE_TOKEN: "configured-secret",
        PAPERCLIP_API_KEY: "scoped-run-token",
        PAPERCLIP_AGENT_KEY_ID: "sha256:test", PAPERCLIP_AGENT_PUBLIC_KEY: "public-identity",
        PAPERCLIP_AGENT_PRIVATE_KEY: "private-identity",
      },
    });
    const config = await readFile(join(sandbox.agentHomeDirectory, "config.toml"), "utf8");
    const keys = JSON.parse(config.split("\n").find(line => line.startsWith("include_only = "))!.slice("include_only = ".length));
    expect(keys).toEqual(expect.arrayContaining(["PAPERCLIP_API_KEY", "PAPERCLIP_AGENT_PRIVATE_KEY"]));
    expect(keys).not.toContain("OPENAI_API_KEY");
    expect(keys).not.toContain("MY_SERVICE_TOKEN");
    expect(sandbox.launchEnvironment.OPENAI_API_KEY).toBe("provider-secret");
    for (const value of ["provider-secret", "configured-secret", "scoped-run-token", "private-identity"]) expect(config).not.toContain(value);
  });

  it("seeds an isolated Antigravity API-key profile without inherited login/configuration", async () => {
    const fixture = await sandboxFixture("antigravity");
    const sandbox = await prepareAcpxRuntimeSandbox({ binding: fixture.binding, agent: "antigravity",
      environment: { GEMINI_API_KEY: "bound-key", GEMINI_HOME: "/foreign/profile", GOOGLE_APPLICATION_CREDENTIALS: "/foreign/adc.json" } });
    await sandbox.initializeOwnedConfiguration?.();
    expect(sandbox.launchEnvironment.GEMINI_HOME).toBe(sandbox.agentHomeDirectory);
    expect(sandbox.launchEnvironment.AGY_ACP_FORCE_FILE_STORAGE).toBe("1");
    expect(sandbox.launchEnvironment.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    const settings = join(sandbox.agentHomeDirectory, "antigravity-acp/settings.json");
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ auth: { type: "gemini-api-key" } });
    expect((await stat(settings)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(sandbox.persistedEnvironment)).not.toContain("bound-key");
  });

  it("writes useG1Credits=true by default and useG1Credits=false when disabled for Antigravity Google sign-in", async () => {
    const fixture = await sandboxFixture("antigravity");
    const defaultSandbox = await prepareAcpxRuntimeSandbox({
      binding: fixture.binding,
      agent: "antigravity",
      environment: {
        PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET: JSON.stringify({ refresh_token: "fixture-token" }),
      },
    });
    await defaultSandbox.initializeOwnedConfiguration?.();
    const defaultCliSettings = join(defaultSandbox.agentHomeDirectory, "antigravity-cli/settings.json");
    expect(JSON.parse(await readFile(defaultCliSettings, "utf8"))).toEqual({ useG1Credits: true });
    expect((await stat(defaultCliSettings)).mode & 0o777).toBe(0o600);
    const defaultConfig = join(defaultSandbox.agentHomeDirectory, "config/config.json");
    expect(JSON.parse(await readFile(defaultConfig, "utf8"))).toEqual({ userSettings: { useAiCredits: true } });
    expect((await stat(defaultConfig)).mode & 0o777).toBe(0o600);

    // Seed unrelated top-level and userSettings keys and verify they survive when toggling useAiCredits off.
    await writeFile(
      defaultConfig,
      `${JSON.stringify({ theme: "dark", userSettings: { telemetry: false, useAiCredits: true } })}\n`,
    );

    const disabledSandbox = await prepareAcpxRuntimeSandbox({
      binding: fixture.binding,
      agent: "antigravity",
      environment: {
        PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET: JSON.stringify({
          refresh_token: "fixture-token",
          paperclip: { usePaidCredits: false },
        }),
      },
    });
    await disabledSandbox.initializeOwnedConfiguration?.();
    const disabledCliSettings = join(disabledSandbox.agentHomeDirectory, "antigravity-cli/settings.json");
    expect(JSON.parse(await readFile(disabledCliSettings, "utf8"))).toEqual({ useG1Credits: false });
    const disabledConfig = join(disabledSandbox.agentHomeDirectory, "config/config.json");
    expect(JSON.parse(await readFile(disabledConfig, "utf8"))).toEqual({
      theme: "dark",
      userSettings: { telemetry: false, useAiCredits: false },
    });

    // Replace config.json with a symlink and verify initialization does not follow or mutate its target.
    const unrelatedTarget = join(fixture.root, "unrelated-config.json");
    await writeFile(unrelatedTarget, JSON.stringify({ secret: "do-not-import" }));
    await rm(disabledConfig);
    await symlink(unrelatedTarget, disabledConfig);
    await defaultSandbox.initializeOwnedConfiguration?.();
    expect((await lstat(disabledConfig)).isSymbolicLink()).toBe(false);
    expect(JSON.parse(await readFile(unrelatedTarget, "utf8"))).toEqual({ secret: "do-not-import" });
    expect(JSON.parse(await readFile(disabledConfig, "utf8"))).toEqual({ userSettings: { useAiCredits: true } });
  });

  it.each(["claude-sonnet-5", "sonnet", "custom-deployment-id"])(
    "preserves the requested Claude model %s in its isolated settings",
    async (model) => {
      const fixture = await sandboxFixture("claude");
      const sandbox = await prepareAcpxRuntimeSandbox({
        binding: { ...fixture.binding, requestedModel: model },
        agent: "claude",
      });
      await sandbox.initializeOwnedConfiguration?.();
      const settingsPath = join(sandbox.agentHomeDirectory, "settings.json");
      expect(JSON.parse(await readFile(settingsPath, "utf8"))).toMatchObject({
        model,
        availableModels: [model],
      });
      expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);
    },
  );

  it("pins Claude's exact model in isolated settings on open and recovery", async () => {
    const fixture = await sandboxFixture("claude");
    for (const model of ["claude-sonnet-5", "custom-claude-model"]) {
      const binding = { ...fixture.binding, requestedModel: model, effectiveModel: model };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const sandbox = await prepareAcpxRuntimeSandbox({ binding, agent: "claude" });
        await sandbox.initializeOwnedConfiguration?.();
        const settings = JSON.parse(await readFile(join(sandbox.agentHomeDirectory, "settings.json"), "utf8"));
        expect(settings).toMatchObject({ model, availableModels: [model] });
      }
    }
  });

  it.each(["approve-reads", "approve-paperclip", "deny-all", "approve-all"] as const)(
    "denies Claude's self-scheduling tools in isolated settings under %s",
    async (permissionMode) => {
      const fixture = await sandboxFixture("claude");
      const sandbox = await prepareAcpxRuntimeSandbox({ binding: { ...fixture.binding, permissionMode }, agent: "claude" });
      await sandbox.initializeOwnedConfiguration?.();
      const settings = JSON.parse(await readFile(join(sandbox.agentHomeDirectory, "settings.json"), "utf8"));
      expect(settings.permissions.deny).toEqual(["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"]);
    },
  );

  it("restores bound Claude effort in private settings across cold connections", async () => {
    const fixture = await sandboxFixture("claude");
    for (const claudeEffort of ["high", "xhigh", "max"] as const) {
      const binding = { ...fixture.binding, claudeEffort };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const sandbox = await prepareAcpxRuntimeSandbox({ binding, agent: "claude" });
        await sandbox.initializeOwnedConfiguration?.();
        const settings = JSON.parse(await readFile(join(sandbox.agentHomeDirectory, "settings.json"), "utf8"));
        expect(settings.effortLevel).toBe(claudeEffort);
      }
    }
    const sandbox = await prepareAcpxRuntimeSandbox({ binding: fixture.binding, agent: "claude" });
    await sandbox.initializeOwnedConfiguration?.();
    expect(JSON.parse(await readFile(join(sandbox.agentHomeDirectory, "settings.json"), "utf8"))).not.toHaveProperty("effortLevel");
  });

  it.each([
    ["pi", "OPENROUTER_API_KEY", "pi-home"],
    ["claude", "ANTHROPIC_API_KEY", "claude-home"],
    ["codex", "OPENAI_API_KEY", "codex-home"],
    ["cursor", "CURSOR_API_KEY", "cursor-home"],
    ["copilot", "COPILOT_GITHUB_TOKEN", "copilot-home"],
  ] as const)(
    "creates a private %s filesystem and split environment",
    async (agent, credentialName, homeSuffix) => {
      const fixture = await sandboxFixture(agent);
      const sandbox = await prepareAcpxRuntimeSandbox({
        binding: fixture.binding,
        agent,
        providerPolicy: { readOnly: false, systemInstructions: "bound instructions" },
        environment: {
          PATH: process.env.PATH,
          [credentialName]: "provider-secret",
          UNRELATED_SECRET: "must-not-enter",
          HOME: "/ambient/home", XDG_CONFIG_HOME: "/ambient/config", CURSOR_CONFIG_DIR: "/ambient/cursor",
          COPILOT_HOME: "/ambient/copilot", COPILOT_PKG_CACHE_HOME: "/ambient/extraction-cache", COPILOT_ALLOW_ALL: "true",
          PAPERCLIP_PI_READ_ONLY: "1", PAPERCLIP_PI_READ_ROOTS: '["/"]', PAPERCLIP_PI_ENTRYPOINT: "/ambient/pi.js",
          HTTPS_PROXY: "https://proxy-user:proxy-password@example.test",
          PAPERCLIP_NATIVE_MCP_URL:
            "https://mcp.example.test/connect?ticket=secret",
          PAPERCLIP_NATIVE_MCP_TOKEN: "native-secret",
        },
      });

      expect(sandbox.agentHomeDirectory).toContain(homeSuffix);
      expect(sandbox.launchEnvironment[credentialName]).toBe("provider-secret");
      expect(sandbox.launchEnvironment.HTTPS_PROXY).toContain("proxy-password");
      expect(sandbox.launchEnvironment.UNRELATED_SECRET).toBeUndefined();
      expect(
        sandbox.launchEnvironment.PAPERCLIP_NATIVE_MCP_TOKEN,
      ).toBeUndefined();
      expect(sandbox.launchEnvironment.HOME).toBe(sandbox.homeDirectory);
      expect(sandbox.launchEnvironment.XDG_CONFIG_HOME).toBe(
        sandbox.configDirectory,
      );
      expect(sandbox.launchEnvironment.XDG_DATA_HOME).toBe(
        sandbox.dataDirectory,
      );
      expect(sandbox.launchEnvironment.XDG_CACHE_HOME).toBe(
        sandbox.cacheDirectory,
      );
      expect(Object.isFrozen(sandbox.launchEnvironment)).toBe(true);
      expect(sandbox.persistedEnvironment[credentialName]).toBeUndefined();
      expect(sandbox.persistedEnvironment.HTTPS_PROXY).toBeUndefined();
      expect(
        sandbox.persistedEnvironment.PAPERCLIP_NATIVE_MCP_URL,
      ).toBeUndefined();
      expect(
        sandbox.persistedEnvironment.PAPERCLIP_NATIVE_MCP_TOKEN,
      ).toBeUndefined();
      expect(sandbox.persistedEnvironment.HOME).toBe(sandbox.homeDirectory);
      if (agent === "codex") {
        const config = await readFile(
          join(sandbox.agentHomeDirectory, "config.toml"),
          "utf8",
        );
        expect(config).toBe("[features]\nshell_snapshot = false\n");
        expect(config).not.toContain("provider-secret");
      }
      expect(await readFile(sandbox.workspaceRecordPath, "utf8")).toBe(
        `${fixture.binding.workspacePath}\n`,
      );
      const recoveryWorkspace = await readAcpxRecoveryWorkspace({
        runtimeDirectory: join(fixture.root, "runtime"),
        normalizedSessionId: `sandbox-${agent}`,
      });
      expect(recoveryWorkspace.path).toBe(fixture.binding.workspacePath);
      expect(() => recoveryWorkspace.assertHeld()).not.toThrow();
      await recoveryWorkspace.close();
      expect((await lstat(sandbox.root)).isSymbolicLink()).toBe(false);
      if (process.platform !== "win32") {
        expect((await stat(sandbox.root)).mode & 0o777).toBe(0o700);
        expect((await stat(sandbox.workspaceRecordPath)).mode & 0o777).toBe(
          0o600,
        );
      }
      expect(sandbox.protectedPaths).toEqual([dirname(dirname(sandbox.root))]);
      expect(sandbox.launchEnvironment.PAPERCLIP_PI_ENTRYPOINT).toBeUndefined();
      expect(sandbox.launchEnvironment.COPILOT_PKG_CACHE_HOME).toBeUndefined();
      if (agent === "cursor") {
        expect(sandbox.launchEnvironment).toMatchObject({
          CURSOR_CONFIG_DIR: sandbox.agentHomeDirectory, CURSOR_DATA_DIR: sandbox.dataDirectory,
          AGENT_CLI_CREDENTIAL_STORE: "memory", NO_OPEN_BROWSER: "1", NODE_DISABLE_COMPILE_CACHE: "1",
        });
      }
      if (agent === "copilot") {
        expect(sandbox.launchEnvironment).toMatchObject({
          COPILOT_HOME: sandbox.agentHomeDirectory, COPILOT_CACHE_HOME: sandbox.cacheDirectory,
          COPILOT_AUTO_UPDATE: "false", COPILOT_ALLOW_ALL: "false", COPILOT_DISABLE_TERMINAL_TITLE: "true", NO_COLOR: "1",
        });
        expect(JSON.parse(await readFile(join(sandbox.agentHomeDirectory, "config.json"), "utf8"))).toEqual({
          autoUpdate: false, trustedFolders: [], disableAllHooks: true, memory: false,
          ide: { autoConnect: false, openDiffOnEdit: false },
        });
      }
      if (agent === "pi") {
        expect(sandbox.launchEnvironment).toMatchObject({
          PAPERCLIP_PI_READ_ONLY: "0", PAPERCLIP_PI_READ_ROOTS: "[]",
          PAPERCLIP_PI_PROTECTED_ROOTS: JSON.stringify(sandbox.protectedPaths),
          PAPERCLIP_PI_SYSTEM_INSTRUCTIONS: "bound instructions",
        });
        expect(sandbox.persistedEnvironment.PAPERCLIP_PI_SYSTEM_INSTRUCTIONS).toBeUndefined();
        await expect(
          readFile(join(sandbox.agentHomeDirectory, "settings.json"), "utf8"),
        ).resolves.toContain('"defaultProjectTrust":"never"');
      }
    },
  );

  it("requires Pi task policy and validates assigned roots independently from approval mode", async () => {
    const fixture = await sandboxFixture("pi");
    await expect(prepareAcpxRuntimeSandbox({ binding: fixture.binding, agent: "pi" })).rejects.toThrow("explicit task execution policy");
    const readRoot = join(fixture.root, "assigned-skills");
    await mkdir(readRoot);
    const sandbox = await prepareAcpxRuntimeSandbox({
      binding: { ...fixture.binding, permissionMode: "approve-all" }, agent: "pi",
      providerPolicy: { readOnly: true, readRoots: [readRoot], protectedPaths: ["/verified/provider-pack"] },
    });
    expect(sandbox.launchEnvironment.PAPERCLIP_PI_READ_ONLY).toBe("1");
    expect(JSON.parse(sandbox.launchEnvironment.PAPERCLIP_PI_READ_ROOTS!)).toHaveLength(1);
    expect(sandbox.protectedPaths).toContain("/verified/provider-pack");
    for (const readRoots of [["/"], ["relative"], ["/missing/assigned-skills"]]) {
      await expect(prepareAcpxRuntimeSandbox({ binding: fixture.binding, agent: "pi", providerPolicy: { readOnly: false, readRoots } })).rejects.toThrow();
    }
    await expect(prepareAcpxRuntimeSandbox({ binding: fixture.binding, agent: "pi", providerPolicy: { readOnly: false, systemInstructions: "x".repeat(32 * 1024 + 1) } })).rejects.toThrow("bounded size");
  });

  it.each(["claude", "codex", "grok", "antigravity"] as const)("admits %s instructions that the sandbox does not deliver, whatever their size", async (agent) => {
    const fixture = await sandboxFixture(agent);
    const systemInstructions = "x".repeat(54_734);
    const sandbox = await prepareAcpxRuntimeSandbox({ binding: fixture.binding, agent, providerPolicy: { readOnly: false, systemInstructions } });
    expect(Object.values(sandbox.launchEnvironment).some(value => value?.includes(systemInstructions))).toBe(false);
  });

  it.each(["pi", "cursor"] as const)("rejects oversized %s instructions with the instructions admission code", async (agent) => {
    const fixture = await sandboxFixture(agent);
    const failure = await prepareAcpxRuntimeSandbox({ binding: fixture.binding, agent, providerPolicy: { readOnly: false, systemInstructions: "x".repeat(32 * 1024 + 1) } }).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(/bounded size/);
    expect(acpxSidecarErrorCode(failure)).toBe("ACPX_ADMISSION_INSTRUCTIONS");
  });

  it("rejects instructions containing NUL with the instructions admission code", async () => {
    const fixture = await sandboxFixture("claude");
    const failure = await prepareAcpxRuntimeSandbox({ binding: fixture.binding, agent: "claude", providerPolicy: { readOnly: false, systemInstructions: "a\0b" } }).catch(error => error);
    expect(acpxSidecarErrorCode(failure)).toBe("ACPX_ADMISSION_INSTRUCTIONS");
  });

  it("re-prepares and re-synchronizes an existing private sandbox", async () => {
    const fixture = await sandboxFixture("claude");
    const first = await prepareAcpxRuntimeSandbox({
      binding: fixture.binding,
      agent: "claude",
      environment: { ANTHROPIC_API_KEY: "first" },
    });
    const second = await prepareAcpxRuntimeSandbox({
      binding: fixture.binding,
      agent: "claude",
      environment: { ANTHROPIC_API_KEY: "second" },
    });

    expect(second.root).toBe(first.root);
    expect(second.launchEnvironment.ANTHROPIC_API_KEY).toBe("second");
    expect(await readFile(second.workspaceRecordPath, "utf8")).toBe(
      `${fixture.binding.workspacePath}\n`,
    );
  });

  it.runIf(process.platform !== "win32")(
    "repairs existing directory permissions through its no-follow handle",
    async () => {
      const fixture = await sandboxFixture("codex");
      const first = await prepareAcpxRuntimeSandbox({
        binding: fixture.binding,
        agent: "codex",
      });
      await chmod(first.root, 0o755);

      const second = await prepareAcpxRuntimeSandbox({
        binding: fixture.binding,
        agent: "codex",
      });

      expect(second.root).toBe(first.root);
      expect((await stat(second.root)).mode & 0o777).toBe(0o700);
    },
  );

  it.runIf(process.platform !== "win32")(
    "rejects a symbolic-link ACPX namespace",
    async () => {
      const fixture = await sandboxFixture("codex");
      const namespace = dirname(fixture.binding.runtimeRoot);
      const outside = join(fixture.root, "outside");
      await mkdir(outside);
      await symlink(outside, namespace);

      await expect(
        prepareAcpxRuntimeSandbox({
          binding: fixture.binding,
          agent: "codex",
        }),
      ).rejects.toThrow(/real directory|escaped/);
    },
  );

  it("rejects a malformed workspace recovery record", async () => {
    const fixture = await sandboxFixture("codex");
    const sandbox = await prepareAcpxRuntimeSandbox({
      binding: fixture.binding,
      agent: "codex",
    });
    const handle = await open(sandbox.workspaceRecordPath, "a");
    await handle.write("extra");
    await handle.close();

    await expect(
      readAcpxRecoveryWorkspace({
        runtimeDirectory: join(fixture.root, "runtime"),
        normalizedSessionId: "sandbox-codex",
      }),
    ).rejects.toThrow("record is invalid");
  });

  it.runIf(process.platform !== "win32")(
    "does not follow a substituted workspace recovery record",
    async () => {
      const fixture = await sandboxFixture("codex");
      const sandbox = await prepareAcpxRuntimeSandbox({
        binding: fixture.binding,
        agent: "codex",
      });
      await rm(sandbox.workspaceRecordPath);
      await symlink(fixture.binding.workspacePath, sandbox.workspaceRecordPath);

      await expect(
        readAcpxRecoveryWorkspace({
          runtimeDirectory: join(fixture.root, "runtime"),
          normalizedSessionId: "sandbox-codex",
        }),
      ).rejects.toThrow("record is unavailable");
    },
  );

  it.runIf(process.platform !== "win32")(
    "does not follow a substituted recovery session directory",
    async () => {
      const fixture = await sandboxFixture("codex");
      const sandbox = await prepareAcpxRuntimeSandbox({
        binding: fixture.binding,
        agent: "codex",
      });
      const outside = join(fixture.root, "outside-recovery");
      await mkdir(outside);
      await rm(sandbox.root, { recursive: true });
      await symlink(outside, sandbox.root);

      await expect(
        readAcpxRecoveryWorkspace({
          runtimeDirectory: join(fixture.root, "runtime"),
          normalizedSessionId: "sandbox-codex",
        }),
      ).rejects.toThrow("runtime directory is unavailable");
    },
  );

  it.runIf(process.platform !== "win32")(
    "rejects a recovery session directory swapped after its handle is pinned",
    async () => {
      const fixture = await sandboxFixture("codex");
      const sandbox = await prepareAcpxRuntimeSandbox({
        binding: fixture.binding,
        agent: "codex",
      });
      const displacedRoot = `${sandbox.root}-displaced`;

      await expect(
        readAcpxRecoveryWorkspace(
          {
            runtimeDirectory: join(fixture.root, "runtime"),
            normalizedSessionId: "sandbox-codex",
          },
          {
            afterRuntimeRootPinned: async () => {
              await rename(sandbox.root, displacedRoot);
              await mkdir(sandbox.root);
              await writeFile(
                join(sandbox.root, "workspace"),
                `${fixture.binding.workspacePath}\n`,
              );
            },
          },
        ),
      ).rejects.toThrow("workspace record is unavailable");
    },
  );

  it.runIf(process.platform !== "win32")(
    "pins the recovered workspace until provider admission",
    async () => {
      const fixture = await sandboxFixture("codex");
      await prepareAcpxRuntimeSandbox({
        binding: fixture.binding,
        agent: "codex",
      });
      const recoveryWorkspace = await readAcpxRecoveryWorkspace({
        runtimeDirectory: join(fixture.root, "runtime"),
        normalizedSessionId: "sandbox-codex",
      });
      const displacedWorkspace = `${fixture.binding.workspacePath}-displaced`;
      await rename(fixture.binding.workspacePath, displacedWorkspace);
      await mkdir(fixture.binding.workspacePath);

      expect(() => recoveryWorkspace.assertHeld()).toThrow(
        "workspace changed before provider admission",
      );
      await recoveryWorkspace.close();
    },
  );
});

it("refreshes Copilot native instructions privately on every admission, including removal", async () => {
  const fixture = await sandboxFixture("copilot");
  const prepare = async (systemInstructions: string) => {
    const sandbox = await prepareAcpxRuntimeSandbox({
      binding: fixture.binding, agent: "copilot", providerPolicy: { readOnly: false, systemInstructions },
    });
    await refreshCopilotSystemInstructions(sandbox, composeCopilotSystemInstructions(systemInstructions));
    return sandbox;
  };
  const composed = (value: string) => `${value}\n\n# Paperclip task orientation\n${COPILOT_TASK_ORIENTATION_INSTRUCTIONS}\n`;
  const first = await prepare("Original registered instructions.");
  const path = join(first.agentHomeDirectory, "copilot-instructions.md");
  expect(await readFile(path, "utf8")).toBe(composed("Original registered instructions."));
  await prepareAcpxRuntimeSandbox({ binding: fixture.binding, agent: "copilot",
    providerPolicy: { readOnly: false, systemInstructions: "Contender must not write during preparation." } });
  expect(await readFile(path, "utf8")).toBe(composed("Original registered instructions."));
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(first.protectedPaths).toContain(dirname(dirname(first.root)));
  expect(path.startsWith(`${first.protectedPaths[0]}/`)).toBe(true);
  const target = join(fixture.root, "unrelated-file");
  await writeFile(target, "Do not overwrite.");
  await rm(path);
  await symlink(target, path);
  await prepare("Current registered instructions.");
  expect((await lstat(path)).isSymbolicLink()).toBe(false);
  expect(await readFile(target, "utf8")).toBe("Do not overwrite.");
  expect(await readFile(path, "utf8")).toBe(composed("Current registered instructions."));
  await prepare("");
  expect(await readFile(path, "utf8")).toBe(composed(""));
  await expect(prepare("x".repeat(32 * 1024 + 1))).rejects.toThrow("bounded size");
  expect(await readFile(path, "utf8")).toBe(composed(""));
});

async function sandboxFixture(agent: "pi" | "claude" | "codex" | "grok" | "cursor" | "copilot" | "antigravity") {
  const root = await mkdtemp(join(tmpdir(), "paperclip-acpx-sandbox-"));
  temporaryDirectories.push(root);
  const workspace = join(root, "workspace");
  const runtimeDirectory = join(root, "runtime");
  await Promise.all([mkdir(workspace), mkdir(runtimeDirectory)]);
  const models = {
    grok: "grok-4.7",
    pi: "openrouter/deepseek/deepseek-v4-flash-0731",
    claude: "claude-sonnet-5",
    codex: "gpt-5.6-sol",
    cursor: "provider-model-cursor",
    copilot: "provider-model-copilot",
    antigravity: "provider-model-antigravity",
  } as const;
  const binding = await createAcpxRecoveryBinding({
    runtimeDirectory,
    normalizedSessionId: `sandbox-${agent}`,
    workingDirectory: workspace,
    profile: resolveQualifiedAcpxProfile(agent, models[agent]),
    requestedModel: models[agent],
    ...(agent === "pi" ? { piThinkingLevel: "low" as const } : {}),
    permissionMode: "approve-reads",
  });
  return { root, binding };
}
