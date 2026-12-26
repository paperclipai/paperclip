import { CERTIFICATE_ENVIRONMENT_KEYS, CONFIGURED_ENVIRONMENT_KEYS, SECRET_ENVIRONMENT_KEYS, configuredEnvironment, configuredEnvironmentProjection, configuredSecretEnvironment } from './configured-environment.js';
import { describe, expect, it, vi } from 'vitest';
import { resolveOpenCodeProviderRoute } from './drivers/opencode/provider-proxy.js';
import { createSanitizedCodexEnvironment } from './drivers/codex/app-server-transport.js';
import { createIsolatedCodexAppServerArgs } from './drivers/codex/codex-security-config.js';
import { createCapabilityRunnerdProviderEnvironment } from './live/runnerd-codex-transport.js';
import { spawnRunner } from './control-plane/durable-prp-control-plane.js';

const pages = {
  PAPERCLIP_PAGE_AWS_ACCESS_KEY_ID: 'fake-page-access-key',
  PAPERCLIP_PAGE_AWS_SECRET_ACCESS_KEY: 'fake-page-secret',
  PAPERCLIP_PAGE_BUCKET: 'pages.example.test',
};
const source = { ...configuredEnvironmentProjection(pages), PATH: '/bin', ...pages, DATABASE_URL: 'host-secret-must-not-cross', NODE_OPTIONS: '--require=/untrusted/bootstrap.js', PAPERCLIP_API_KEY: 'controller-api-key-must-not-cross' };
const identity = { runnerInstanceId: 'runner-proof', environmentLeaseId: 'lease-proof', runId: 'run-proof', normalizedSessionId: 'session-proof', turnId: 'turn-proof', itemId: 'item-proof' };
function shellKeys() {
  const args = createIsolatedCodexAppServerArgs(source);
  const setting = args.find(value => value.startsWith('shell_environment_policy.include_only='))!;
  return { keys: JSON.parse(setting.slice(setting.indexOf('=') + 1)) as string[], serialized: args.join('\n') };
}

describe('controller-configured environment across native runner boundaries', () => {
  it('retains configured Pages values at the native Codex provider sanitizer', () => {
    expect(createSanitizedCodexEnvironment(source)).toMatchObject(pages);
  });
  it('retains configured Pages values when preparing a fresh runnerd process', () => {
    expect(createCapabilityRunnerdProviderEnvironment({ provider: 'codex', options: { environment: source }, identity, codexHome: '/isolated/codex-home', runtimeContextPath: '/isolated/runtime-context.json', hasRuntimeContext: false })).toMatchObject(pages);
  });
  it('passes configured Pages values through the runner spawn boundary', () => {
    let launched: NodeJS.ProcessEnv | undefined;
    spawnRunner({ connection: { mode: 'connect', connectUrl: 'ws://127.0.0.1:43127' }, stateDirectory: '/tmp/runner-env-proof', identity, ticket: 'fake-ticket', maxOutboxBytes: 262144, p0ReserveBytes: 65536, runnerVersion: '0.3.0', runnerDigest: `sha256:${'a'.repeat(64)}`, environment: { ...source, OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'authorization=Bearer%20export-canary', OTEL_LOGS_EXPORTER: 'otlp' },
      processLauncher: spec => { launched = spec.environment; return { child: { pid: 42, exitCode: null, signalCode: null, kill: () => true }, completion: Promise.resolve({ code: 0, signal: null, stdout: '', stderr: '' }) }; },
    });
    expect(launched).toMatchObject({ ...pages, OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'authorization=Bearer%20export-canary', OTEL_LOGS_EXPORTER: 'otlp' });
    expect(launched!.PAPERCLIP_CONFIGURED_ENV_KEYS).not.toContain('OTEL_');
    expect(launched!.DATABASE_URL).toBeUndefined();
    expect(launched!.NODE_OPTIONS).toBeUndefined();
    expect(launched!.PAPERCLIP_API_KEY).toBeUndefined();
  });
  it('allows configured Pages values into model-issued shell commands without serializing secrets into argv', () => {
    const { keys, serialized } = shellKeys();
    expect(keys).toEqual(expect.arrayContaining(Object.keys(pages)));
    expect(keys).not.toContain('DATABASE_URL');
    expect(keys).not.toContain('NODE_OPTIONS');
    expect(keys).not.toContain('PAPERCLIP_API_KEY');
    for (const value of Object.values(pages)) expect(serialized).not.toContain(value);
  });
  it('continues to exclude unbound ambient Pages credentials and host secrets', () => {
    vi.stubEnv('PAPERCLIP_PAGE_AWS_SECRET_ACCESS_KEY', 'ambient-page-secret');
    try {
      expect(createSanitizedCodexEnvironment().PAPERCLIP_PAGE_AWS_SECRET_ACCESS_KEY).toBeUndefined();
      const sanitized = createSanitizedCodexEnvironment(source);
      expect(sanitized.DATABASE_URL).toBeUndefined();
      expect(sanitized.NODE_OPTIONS).toBeUndefined();
      expect(sanitized.PAPERCLIP_API_KEY).toBeUndefined();
    } finally { vi.unstubAllEnvs(); }
  });
});


describe("configured environment authority", () => {
  it("keeps selected bootstrap values in the environment rather than argv", () => {
    const environment = { PATH: "/bin", ...configuredEnvironmentProjection({ LANG: "configured-language-value" }) };
    const args = createIsolatedCodexAppServerArgs(environment);
    expect(args.join("\n")).not.toContain("configured-language-value");
    expect(args.find(arg => arg.startsWith("shell_environment_policy.include_only="))).toContain("LANG");
  });

  it("projects ordinary task credentials only when explicitly selected", () => {
    const projected = configuredEnvironmentProjection({ DATABASE_URL: "task-db", CUSTOM_FLAG: "on", NODE_OPTIONS: "unsafe", PAPERCLIP_API_KEY: "controller" });
    expect(createSanitizedCodexEnvironment(projected)).toMatchObject({ DATABASE_URL: "task-db", CUSTOM_FLAG: "on" });
    expect(projected.NODE_OPTIONS).toBeUndefined();
    expect(projected.PAPERCLIP_API_KEY).toBeUndefined();
  });

  it("reserves Kimi credentials for the selected provider instead of the generic task projection", async () => {
    const { createSanitizedAcpxSpawnInput } = await import("./drivers/acpx/environment.js");
    const projected = configuredEnvironmentProjection({ KIMI_API_KEY: "selected-kimi-secret", CUSTOM_FLAG: "allowed" });
    expect(projected.KIMI_API_KEY).toBeUndefined();
    expect(JSON.parse(projected[CONFIGURED_ENVIRONMENT_KEYS]!)).toEqual(["CUSTOM_FLAG"]);
    expect(() => configuredEnvironment({ [CONFIGURED_ENVIRONMENT_KEYS]: '["KIMI_API_KEY"]', KIMI_API_KEY: "selected-kimi-secret" }))
      .toThrow("Invalid configured environment projection");
    const selected = { ...projected, KIMI_API_KEY: "selected-kimi-secret" };
    expect(createSanitizedCodexEnvironment(selected).KIMI_API_KEY).toBeUndefined();
    for (const agent of ["claude", "codex", "grok", "cursor", "copilot"] as const) {
      expect(createSanitizedAcpxSpawnInput(selected, agent).env.KIMI_API_KEY).toBeUndefined();
    }
    expect(createSanitizedAcpxSpawnInput(selected, "kimi").env).toMatchObject({ KIMI_API_KEY: "selected-kimi-secret", CUSTOM_FLAG: "allowed" });
    // Pi already supports this credential through its explicit SDK allowlist.
    expect(createSanitizedAcpxSpawnInput(selected, "pi").env.KIMI_API_KEY).toBe("selected-kimi-secret");
  });

  it("reserves Google and Grok provider credentials from generic task projections", () => {
    const projected = configuredEnvironmentProjection({
      GEMINI_API_KEY: "selected-gemini-secret",
      GOOGLE_API_KEY: "selected-google-secret",
      GOOGLE_GENERATIVE_AI_API_KEY: "selected-google-genai-secret",
      GROK_API_KEY: "selected-grok-secret",
      CUSTOM_FLAG: "allowed",
    });
    expect(projected.GEMINI_API_KEY).toBeUndefined();
    expect(projected.GOOGLE_API_KEY).toBeUndefined();
    expect(projected.GOOGLE_GENERATIVE_AI_API_KEY).toBeUndefined();
    expect(projected.GROK_API_KEY).toBeUndefined();
    expect(JSON.parse(projected[CONFIGURED_ENVIRONMENT_KEYS]!)).toEqual(["CUSTOM_FLAG"]);
  });

  it("does not accept an ambient projection in the provider or shell policy", () => {
    vi.stubEnv(CONFIGURED_ENVIRONMENT_KEYS, JSON.stringify(["PAPERCLIP_PAGE_AWS_SECRET_ACCESS_KEY"]));
    vi.stubEnv("PAPERCLIP_PAGE_AWS_SECRET_ACCESS_KEY", "ambient-secret");
    try {
      expect(createSanitizedCodexEnvironment().PAPERCLIP_PAGE_AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(createIsolatedCodexAppServerArgs().join("\n")).not.toContain("PAPERCLIP_PAGE_AWS_SECRET_ACCESS_KEY");
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["not-json", "[1]", '["NODE_OPTIONS"]', '["PAPERCLIP_API_KEY"]', '["PAPERCLIP_RUNNER_BOOTSTRAP_TICKET"]', '["OPENAI_API_KEY"]', '["GOOGLE_API_KEY"]', '["GROK_API_KEY"]', '["KIMI_API_KEY"]', '["PAPERCLIP_NATIVE_MCP_NAME"]', '["PAPERCLIP_NATIVE_MCP_URL"]', '["PAPERCLIP_NATIVE_MCP_TOKEN"]', '["LD_PRELOAD"]', '["bad=name"]', '["CUSTOM","CUSTOM"]', '["MISSING"]'])
    ("rejects malformed or reserved projection %s", raw => {
      expect(() => configuredEnvironment({ [CONFIGURED_ENVIRONMENT_KEYS]: raw })).toThrow("Invalid configured environment");
    });

  it("rejects oversized and null-containing values without reporting their contents", () => {
    for (const value of ["x".repeat(65_536), "secret\0suffix"]) {
      expect(() => configuredEnvironmentProjection({ CUSTOM: value })).toThrow(/configured environment|Configured environment/);
    }
  });

  it("preserves configured values through ACPX and OpenCode preparation", async () => {
    const { createSanitizedAcpxSpawnInput } = await import("./drivers/acpx/environment.js");
    expect(createSanitizedAcpxSpawnInput(source, "codex").env).toMatchObject(pages);
    expect(createCapabilityRunnerdProviderEnvironment({ provider: "opencode", options: { environment: source }, identity, codexHome: "/isolated/home", runtimeContextPath: "/isolated/context", hasRuntimeContext: false })).toMatchObject(pages);
  });

  it("does not inherit an ambient GitHub broker into OpenCode", () => {
    vi.stubEnv("PAPERCLIP_GITHUB_BROKER_TOKEN", "ambient-capability");
    vi.stubEnv("PAPERCLIP_GITHUB_BROKER_URL", "http://ambient.invalid");
    vi.stubEnv("GH_TOKEN", "ambient-github-token");
    try {
      for (const environment of [undefined, {}]) {
        const prepared = createCapabilityRunnerdProviderEnvironment({
          provider: "opencode", options: { environment }, identity,
          codexHome: "/isolated/home", runtimeContextPath: "/isolated/context", hasRuntimeContext: false,
        });
        expect(prepared.PAPERCLIP_GITHUB_BROKER_TOKEN).toBeUndefined();
        expect(prepared.PAPERCLIP_GITHUB_BROKER_URL).toBeUndefined();
        expect(prepared.GH_TOKEN).toBeUndefined();
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it("forwards explicit OpenRouter starter proxy credentials through runner spawn and OpenCode without ambient bleed", () => {
    const proxyEnv = {
      PAPERCLIP_AI_PROXY_BASE_URL: "http://127.0.0.1:3100/api/internal/cloud-inference/v1",
      PAPERCLIP_AI_PROXY_TOKEN: "pctrial_generic_token_value",
      PAPERCLIP_OPENROUTER_PROXY_URL: "http://127.0.0.1:3100/api/internal/cloud-inference/v1",
      PAPERCLIP_OPENROUTER_PROXY_TOKEN: "pctrial_test_token_value",
    };
    const projected = configuredEnvironmentProjection({ ...proxyEnv, CUSTOM_FLAG: "ok" });
    expect(projected.PAPERCLIP_AI_PROXY_BASE_URL).toBeUndefined();
    expect(projected.PAPERCLIP_AI_PROXY_TOKEN).toBeUndefined();
    expect(projected.PAPERCLIP_OPENROUTER_PROXY_URL).toBeUndefined();
    expect(projected.PAPERCLIP_OPENROUTER_PROXY_TOKEN).toBeUndefined();
    expect(JSON.parse(projected[CONFIGURED_ENVIRONMENT_KEYS]!)).toEqual(["CUSTOM_FLAG"]);

    let launched: NodeJS.ProcessEnv | undefined;
    spawnRunner({
      connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
      stateDirectory: "/tmp/runner-env-proof",
      identity,
      ticket: "fake-ticket",
      maxOutboxBytes: 262144,
      p0ReserveBytes: 65536,
      runnerVersion: "0.3.0",
      runnerDigest: `sha256:${"a".repeat(64)}`,
      environment: { ...projected, ...proxyEnv, PATH: "/bin" },
      processLauncher: (spec) => {
        launched = spec.environment;
        return {
          child: { pid: 42, exitCode: null, signalCode: null, kill: () => true },
          completion: Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" }),
        };
      },
    });
    expect(launched).toMatchObject(proxyEnv);

    const prepared = createCapabilityRunnerdProviderEnvironment({
      provider: "opencode",
      options: { environment: { ...projected, ...proxyEnv, PATH: "/bin" } },
      identity,
      codexHome: "/isolated/home",
      runtimeContextPath: "/isolated/context",
      hasRuntimeContext: false,
    });
    expect(prepared).toMatchObject(proxyEnv);

    vi.stubEnv("PAPERCLIP_AI_PROXY_BASE_URL", "http://ambient-generic.invalid");
    vi.stubEnv("PAPERCLIP_AI_PROXY_TOKEN", "pctrial_ambient_generic");
    vi.stubEnv("PAPERCLIP_OPENROUTER_PROXY_URL", "http://ambient.invalid");
    vi.stubEnv("PAPERCLIP_OPENROUTER_PROXY_TOKEN", "pctrial_ambient");
    try {
      const ambientPrepared = createCapabilityRunnerdProviderEnvironment({
        provider: "opencode",
        options: { environment: {} },
        identity,
        codexHome: "/isolated/home",
        runtimeContextPath: "/isolated/context",
        hasRuntimeContext: false,
      });
      expect(ambientPrepared.PAPERCLIP_AI_PROXY_BASE_URL).toBeUndefined();
      expect(ambientPrepared.PAPERCLIP_AI_PROXY_TOKEN).toBeUndefined();
      expect(ambientPrepared.PAPERCLIP_OPENROUTER_PROXY_URL).toBeUndefined();
      expect(ambientPrepared.PAPERCLIP_OPENROUTER_PROXY_TOKEN).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("prefers vendor-neutral PAPERCLIP_AI_PROXY_* over legacy PAPERCLIP_OPENROUTER_PROXY_* in OpenCode provider routing", () => {
    const genericPreferred = resolveOpenCodeProviderRoute("openrouter", undefined, {
      PAPERCLIP_AI_PROXY_BASE_URL: "https://generic-proxy.example.test/v1",
      PAPERCLIP_AI_PROXY_TOKEN: "pctrial_generic",
      PAPERCLIP_OPENROUTER_PROXY_URL: "https://legacy-proxy.example.test/v1",
      PAPERCLIP_OPENROUTER_PROXY_TOKEN: "pctrial_legacy",
    });
    expect(genericPreferred).toMatchObject({
      protocol: "openai_compatible_gateway",
      baseUrl: "https://generic-proxy.example.test/v1",
      key: "pctrial_generic",
    });

    const genericOnly = resolveOpenCodeProviderRoute("openrouter", undefined, {
      PAPERCLIP_AI_PROXY_BASE_URL: "https://generic-only.example.test/v1",
      PAPERCLIP_AI_PROXY_TOKEN: "pctrial_only",
    });
    expect(genericOnly).toMatchObject({
      protocol: "openai_compatible_gateway",
      baseUrl: "https://generic-only.example.test/v1",
      key: "pctrial_only",
    });

    const legacyFallback = resolveOpenCodeProviderRoute("openrouter", undefined, {
      PAPERCLIP_OPENROUTER_PROXY_URL: "https://legacy-only.example.test/v1",
      PAPERCLIP_OPENROUTER_PROXY_TOKEN: "pctrial_legacy_only",
    });
    expect(legacyFallback).toMatchObject({
      protocol: "openai_compatible_gateway",
      baseUrl: "https://legacy-only.example.test/v1",
      key: "pctrial_legacy_only",
    });
  });
});

describe("configured secret names", () => {
  const secretSource: NodeJS.ProcessEnv = { ...configuredEnvironmentProjection({ PUBLISHING_API_KEY: "delivered-secret-value", PLAIN_SETTING: "plain-value" }, ["PUBLISHING_API_KEY", "NOT_CONFIGURED"]), PATH: "/bin" };

  it("marks only configured entries resolved from secrets, by name", () => {
    expect(JSON.parse(secretSource[SECRET_ENVIRONMENT_KEYS]!)).toEqual(["PUBLISHING_API_KEY"]);
    expect(secretSource[SECRET_ENVIRONMENT_KEYS]).not.toContain("delivered-secret-value");
    expect(configuredSecretEnvironment(secretSource)).toEqual([{ name: "PUBLISHING_API_KEY", value: "delivered-secret-value" }]);
    expect(configuredEnvironmentProjection({ PLAIN_SETTING: "plain-value" })[SECRET_ENVIRONMENT_KEYS]).toBeUndefined();
  });

  it("reads a projection from a controller that predates the marker as having no secrets", () => {
    const legacy = { ...secretSource };
    delete legacy[SECRET_ENVIRONMENT_KEYS];
    expect(configuredSecretEnvironment(legacy)).toEqual([]);
  });

  it.each(["not-json", '["bad=name"]', '["PAPERCLIP_API_KEY"]'])("refuses a malformed secret marker %s", raw => {
    expect(() => configuredSecretEnvironment({ ...secretSource, [SECRET_ENVIRONMENT_KEYS]: raw })).toThrow("Invalid secret environment projection");
  });

  it("carries the secret names across the runner spawn and OpenCode runner boundaries", () => {
    let launched: NodeJS.ProcessEnv | undefined;
    spawnRunner({ connection: { mode: 'connect', connectUrl: 'ws://127.0.0.1:43127' }, stateDirectory: '/tmp/runner-env-proof', identity, ticket: 'fake-ticket', maxOutboxBytes: 262144, p0ReserveBytes: 65536, runnerVersion: '0.3.0', runnerDigest: `sha256:${'a'.repeat(64)}`, environment: secretSource,
      processLauncher: spec => { launched = spec.environment; return { child: { pid: 42, exitCode: null, signalCode: null, kill: () => true }, completion: Promise.resolve({ code: 0, signal: null, stdout: '', stderr: '' }) }; },
    });
    expect(configuredSecretEnvironment(launched)).toEqual([{ name: "PUBLISHING_API_KEY", value: "delivered-secret-value" }]);
    const opencode = createCapabilityRunnerdProviderEnvironment({ provider: "opencode", options: { environment: secretSource }, identity, codexHome: "/isolated/home", runtimeContextPath: "/isolated/context", hasRuntimeContext: false });
    expect(configuredSecretEnvironment(opencode)).toEqual([{ name: "PUBLISHING_API_KEY", value: "delivered-secret-value" }]);
    expect(JSON.parse(opencode[CONFIGURED_ENVIRONMENT_KEYS]!)).not.toContain(SECRET_ENVIRONMENT_KEYS);
  });
});

it("preserves sandbox certificate trust injected after policy construction", async () => {
  const args = createIsolatedCodexAppServerArgs({ PATH: "/bin" });
  const setting = args.find(value => value.startsWith("shell_environment_policy.include_only="))!;
  const keys = JSON.parse(setting.slice(setting.indexOf("=") + 1)) as string[];
  expect(keys).toEqual(expect.arrayContaining([...CERTIFICATE_ENVIRONMENT_KEYS]));
  const injected = Object.fromEntries(CERTIFICATE_ENVIRONMENT_KEYS.map(key => [key, `/execution/${key.toLowerCase()}`]));
  expect(createSanitizedCodexEnvironment(injected)).toMatchObject(injected);
  const { createSanitizedAcpxSpawnInput } = await import("./drivers/acpx/environment.js");
  expect({ ...createSanitizedAcpxSpawnInput(injected, "codex").env }).toMatchObject(injected);
  // Names cross as policy; the injected values never serialize into argv.
  for (const value of Object.values(injected)) expect(args.join("\n")).not.toContain(value);
});

describe("preconfigured ACPX user identity across controller and runner spawn boundaries", () => {
  it("projects USER and LOGNAME (with local host fallback) into runnerd for preconfigured and prepared homes without synthesizing CLAUDE_CONFIG_DIR or leaking into isolated mode", async () => {
    const { mkdtemp, rm, realpath } = await import("node:fs/promises");
    const { tmpdir, userInfo } = await import("node:os");
    const { join } = await import("node:path");
    const home = await realpath(await mkdtemp(join(tmpdir(), "paperclip-preconfigured-user-env-")));
    try {
      const expectedHostUser = userInfo().username;
      const preconfiguredProviderEnv = createCapabilityRunnerdProviderEnvironment({
        provider: "acpx",
        options: {
          provider: "acpx",
          acpxAgent: "claude",
          homeMode: "preconfigured",
          environment: { PATH: "/usr/bin:/bin", HOME: home },
        },
        identity,
        codexHome: "/isolated/codex-home",
        runtimeContextPath: "/isolated/runtime-context.json",
        hasRuntimeContext: false,
        acpxSidecarPath: "/verified/provider-pack/dist/cli/acpx-runtime-sidecar.cjs",
      });
      expect(preconfiguredProviderEnv.HOME).toBe(home);
      expect(preconfiguredProviderEnv.USER).toBe(expectedHostUser);
      expect(preconfiguredProviderEnv.LOGNAME).toBe(expectedHostUser);
      expect(preconfiguredProviderEnv.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(preconfiguredProviderEnv.PAPERCLIP_RUNNER_HOME_MODE).toBe("preconfigured");

      let preconfiguredRunnerEnv: NodeJS.ProcessEnv | undefined;
      spawnRunner({
        connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
        stateDirectory: "/tmp/runner-env-proof",
        identity,
        ticket: "fake-ticket",
        maxOutboxBytes: 262144,
        p0ReserveBytes: 65536,
        runnerVersion: "0.3.0",
        runnerDigest: `sha256:${"a".repeat(64)}`,
        environment: preconfiguredProviderEnv,
        processLauncher: spec => {
          preconfiguredRunnerEnv = spec.environment;
          return { child: { pid: 42, exitCode: null, signalCode: null, kill: () => true }, completion: Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" }) };
        },
      });
      expect(preconfiguredRunnerEnv?.USER).toBe(expectedHostUser);
      expect(preconfiguredRunnerEnv?.LOGNAME).toBe(expectedHostUser);
      expect(preconfiguredRunnerEnv?.CLAUDE_CONFIG_DIR).toBeUndefined();

      const explicitAccountProviderEnv = createCapabilityRunnerdProviderEnvironment({
        provider: "acpx",
        options: {
          provider: "acpx",
          acpxAgent: "claude",
          homeMode: "preconfigured",
          environment: {
            PATH: "/usr/bin:/bin",
            HOME: home,
            USER: "supplied-account",
            LOGNAME: "supplied-logname",
          },
        },
        identity,
        codexHome: "/isolated/codex-home",
        runtimeContextPath: "/isolated/runtime-context.json",
        hasRuntimeContext: false,
        acpxSidecarPath: "/verified/provider-pack/dist/cli/acpx-runtime-sidecar.cjs",
      });
      expect(explicitAccountProviderEnv.USER).toBe("supplied-account");
      expect(explicitAccountProviderEnv.LOGNAME).toBe("supplied-logname");

      let explicitAccountRunnerEnv: NodeJS.ProcessEnv | undefined;
      spawnRunner({
        connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
        stateDirectory: "/tmp/runner-env-proof",
        identity,
        ticket: "fake-ticket",
        maxOutboxBytes: 262144,
        p0ReserveBytes: 65536,
        runnerVersion: "0.3.0",
        runnerDigest: `sha256:${"a".repeat(64)}`,
        environment: explicitAccountProviderEnv,
        processLauncher: spec => {
          explicitAccountRunnerEnv = spec.environment;
          return { child: { pid: 42, exitCode: null, signalCode: null, kill: () => true }, completion: Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" }) };
        },
      });
      expect(explicitAccountRunnerEnv?.USER).toBe("supplied-account");
      expect(explicitAccountRunnerEnv?.LOGNAME).toBe("supplied-logname");

      const preparedProviderEnv = createCapabilityRunnerdProviderEnvironment({
        provider: "acpx",
        options: {
          provider: "acpx",
          acpxAgent: "claude",
          environment: {
            PATH: "/usr/bin:/bin",
            HOME: home,
            USER: "prepared-account",
            LOGNAME: "prepared-logname",
            PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME: `${home}/.claude-prepared`,
          },
        },
        identity,
        codexHome: "/isolated/codex-home",
        runtimeContextPath: "/isolated/runtime-context.json",
        hasRuntimeContext: false,
        acpxSidecarPath: "/verified/provider-pack/dist/cli/acpx-runtime-sidecar.cjs",
      });
      let preparedRunnerEnv: NodeJS.ProcessEnv | undefined;
      spawnRunner({
        connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
        stateDirectory: "/tmp/runner-env-proof",
        identity,
        ticket: "fake-ticket",
        maxOutboxBytes: 262144,
        p0ReserveBytes: 65536,
        runnerVersion: "0.3.0",
        runnerDigest: `sha256:${"a".repeat(64)}`,
        environment: preparedProviderEnv,
        processLauncher: spec => {
          preparedRunnerEnv = spec.environment;
          return { child: { pid: 42, exitCode: null, signalCode: null, kill: () => true }, completion: Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" }) };
        },
      });
      expect(preparedRunnerEnv?.USER).toBe("prepared-account");
      expect(preparedRunnerEnv?.LOGNAME).toBe("prepared-logname");
      expect(preparedRunnerEnv?.PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME).toBe(`${home}/.claude-prepared`);

      const remoteProviderEnv = createCapabilityRunnerdProviderEnvironment({
        provider: "acpx",
        options: {
          provider: "acpx",
          acpxAgent: "claude",
          homeMode: "preconfigured",
          runnerFilesystemRoot: "/remote/runtime",
          environment: {
            PATH: "/usr/bin:/bin",
            HOME: home,
            USER: "controller-account",
            LOGNAME: "controller-logname",
          },
        },
        identity,
        codexHome: "/remote/runtime/codex-home",
        runtimeContextPath: "/remote/runtime/runtime-context.json",
        hasRuntimeContext: false,
        acpxSidecarPath: "/verified/provider-pack/dist/cli/acpx-runtime-sidecar.cjs",
      });
      expect(remoteProviderEnv.HOME).toBe(home);
      expect(remoteProviderEnv.USER).toBeUndefined();
      expect(remoteProviderEnv.LOGNAME).toBeUndefined();

      // When the remote sidecar prepares the ACPX sandbox on the execution host,
      // it falls back to that execution host's OS username since controller USER/LOGNAME were stripped.
      const { preconfiguredLaunchEnvironment } = await import("./drivers/preconfigured-home.js");
      const remoteSidecarResolved = preconfiguredLaunchEnvironment(remoteProviderEnv, { acpxAgent: "claude" });
      expect(remoteSidecarResolved.USER).toBe(expectedHostUser);
      expect(remoteSidecarResolved.LOGNAME).toBe(expectedHostUser);

      // A raw PAPERCLIP_RUNNER_HOME_MODE marker without homeMode: "preconfigured" is stripped even when homeMode is omitted.
      const markerOnlyEnv = createCapabilityRunnerdProviderEnvironment({
        provider: "acpx",
        options: {
          provider: "acpx",
          acpxAgent: "claude",
          environment: {
            PATH: "/usr/bin:/bin",
            HOME: home,
            USER: "ambient-host-user",
            LOGNAME: "ambient-host-logname",
            PAPERCLIP_RUNNER_HOME_MODE: "preconfigured",
          },
        },
        identity,
        codexHome: "/isolated/codex-home",
        runtimeContextPath: "/isolated/runtime-context.json",
        hasRuntimeContext: false,
        acpxSidecarPath: "/verified/provider-pack/dist/cli/acpx-runtime-sidecar.cjs",
      });
      expect(markerOnlyEnv.PAPERCLIP_RUNNER_HOME_MODE).toBeUndefined();
      expect(markerOnlyEnv.USER).toBeUndefined();
      expect(markerOnlyEnv.LOGNAME).toBeUndefined();

      const isolatedProviderEnv = createCapabilityRunnerdProviderEnvironment({
        provider: "acpx",
        options: {
          provider: "acpx",
          acpxAgent: "claude",
          homeMode: "isolated",
          environment: {
            PATH: "/usr/bin:/bin",
            HOME: home,
            USER: "ambient-host-user",
            LOGNAME: "ambient-host-logname",
            PAPERCLIP_RUNNER_HOME_MODE: "preconfigured",
          },
        },
        identity,
        codexHome: "/isolated/codex-home",
        runtimeContextPath: "/isolated/runtime-context.json",
        hasRuntimeContext: false,
        acpxSidecarPath: "/verified/provider-pack/dist/cli/acpx-runtime-sidecar.cjs",
      });
      expect(isolatedProviderEnv.USER).toBeUndefined();
      expect(isolatedProviderEnv.LOGNAME).toBeUndefined();
      expect(isolatedProviderEnv.PAPERCLIP_RUNNER_HOME_MODE).toBeUndefined();

      let isolatedRunnerEnv: NodeJS.ProcessEnv | undefined;
      spawnRunner({
        connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
        stateDirectory: "/tmp/runner-env-proof",
        identity,
        ticket: "fake-ticket",
        maxOutboxBytes: 262144,
        p0ReserveBytes: 65536,
        runnerVersion: "0.3.0",
        runnerDigest: `sha256:${"a".repeat(64)}`,
        environment: { PATH: "/usr/bin:/bin", HOME: home, USER: "ambient-host-user", LOGNAME: "ambient-host-logname" },
        processLauncher: spec => {
          isolatedRunnerEnv = spec.environment;
          return { child: { pid: 42, exitCode: null, signalCode: null, kill: () => true }, completion: Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" }) };
        },
      });
      expect(isolatedRunnerEnv?.USER).toBeUndefined();
      expect(isolatedRunnerEnv?.LOGNAME).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
