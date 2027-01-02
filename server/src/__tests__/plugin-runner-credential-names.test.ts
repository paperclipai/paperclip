import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { OPENCODE_CREDENTIAL_ENV_KEYS } from "@paperclipai/shared";
import { ENVIRONMENT_TASK_PROVIDER_CREDENTIAL_KEY_SETS } from "@paperclipai/plugin-sdk";
import {
  PROVIDER_CREDENTIAL_ENVIRONMENT_KEYS,
  configuredEnvironmentProjection,
} from "../../../packages/paperclip-runner/src/configured-environment.js";
import {
  ACPX_CREDENTIAL_BINDING_ENV, ACPX_CREDENTIAL_NAMES, createAcpxCredentialBinding, createAcpxSidecarHostEnvironment, createSanitizedAcpxSpawnInput,
} from "../../../packages/paperclip-runner/src/drivers/acpx/environment.js";
import { OPENCODE_DIRECT_PROVIDER_API_KEY_ENV_KEYS } from "../../../packages/paperclip-runner/src/drivers/opencode/provider-proxy.js";
import {
  OPEN_CODE_RUNNER_ENVIRONMENT_KEYS,
  createSanitizedOpenCodeRunnerEnvironment,
} from "../../../packages/paperclip-runner/src/live/runnerd-codex-transport.js";

const runnerSource = (file: string) =>
  readFileSync(resolve(import.meta.dirname, "../../../packages/paperclip-runner/runner/crates/runner-core/src", file), "utf8");
const names = (block: string | undefined) => [...(block ?? "").matchAll(/"([A-Za-z0-9_]+)"/gu)].map(match => match[1]);
const acpxSidecar = runnerSource("acpx_sidecar_transport.rs");
const rustAcpxCredentialNames = (agent: string) =>
  names(new RegExp(`"${agent}" => &\\[([^\\]]*)\\]`, "u").exec(acpxSidecar)?.[1]);
const rustCandidateAgents = names(/if matches!\(agent, ([^)]*)\) \{[^}]*keys\.push\("PAPERCLIP_ACPX_CREDENTIAL_BINDING"\)/u.exec(acpxSidecar)?.[1]);
const rustOpenCodeNames = names(/const OPENCODE_PROVIDER_ENVIRONMENT_KEYS: &\[&str\] = &\[([^\]]*)\];/u.exec(runnerSource("codex_provider.rs"))?.[1]);
const rustConfiguredReservedNames = names(/const RESERVED: &\[&str\] = &\[([^\]]*)\];/u.exec(runnerSource("configured_environment.rs"))?.[1]);
const acpxAgents = Object.keys(ACPX_CREDENTIAL_NAMES) as (keyof typeof ACPX_CREDENTIAL_NAMES)[];
const providers = Object.entries(ENVIRONMENT_TASK_PROVIDER_CREDENTIAL_KEY_SETS);

describe("plugin Runner provider credential names", () => {
  it("reads the Runner's Rust allowlists", () => {
    expect(rustAcpxCredentialNames("copilot")).toContain("COPILOT_GITHUB_TOKEN");
    expect(rustCandidateAgents).toContain("copilot");
    expect(rustAcpxCredentialNames("antigravity")).toContain("GEMINI_API_KEY");
    expect(rustAcpxCredentialNames("antigravity")).toContain("PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET");
    expect(rustCandidateAgents).toContain("antigravity");
    expect(rustOpenCodeNames).toContain("OPENROUTER_API_KEY");
  });

  it.each(providers)("routes every %s credential variable through the Runner", (provider, sets) => {
    const variables = [...new Set(sets.flat())];
    const environment = Object.fromEntries(
      variables.map(name => [
        name,
        name === "PAPERCLIP_PI_PROVIDERS"
          ? JSON.stringify({
              paperclip: {
                baseUrl: "https://api.example.com/v1",
                api: "openai-responses",
                apiKey: "AZURE_OPENAI_API_KEY",
                models: [],
              },
            })
          : `fixture-${name.toLowerCase()}`,
      ]),
    );
    if (provider === "opencode") {
      for (const name of variables) {
        expect(OPEN_CODE_RUNNER_ENVIRONMENT_KEYS.has(name), `${name} reaches the OpenCode proxy`).toBe(true);
        expect(rustOpenCodeNames, `${name} reaches OpenCode from the Runner process`).toContain(name);
      }
      return;
    }
    expect(acpxAgents, `${provider} is an ACPX agent with credential names`).toContain(provider);
    const agent = provider as (typeof acpxAgents)[number];
    const binding = createAcpxCredentialBinding(environment, agent, "session");
    expect(rustCandidateAgents.includes(agent), `${agent} binding forwarding matches the sidecar`).toBe(binding !== undefined);
    const host = createAcpxSidecarHostEnvironment(binding === undefined ? environment : { ...environment, [ACPX_CREDENTIAL_BINDING_ENV]: binding }, agent, "session");
    const spawned = createSanitizedAcpxSpawnInput(host, agent).env;
    if (agent === "pi") {
      expect(acpxSidecar).toContain('pi_credential_environment_keys(');
      expect(acpxSidecar).toContain('name != "PAPERCLIP_PI_PROVIDERS"');
    }
    for (const name of variables) {
      expect(ACPX_CREDENTIAL_NAMES[agent], `${name} is an ACPX ${agent} credential`).toContain(name);
      if (agent !== "pi") {
        expect(rustAcpxCredentialNames(agent), `${name} reaches the ACPX sidecar from the Runner process`).toContain(name);
      }
      expect(host[name], `${name} survives sidecar admission`).toBe(environment[name]);
      if (agent === "antigravity" && name === "PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET") {
        expect(spawned[name], `${name} is staged as a private token file, never the ${agent} process environment`).toBeUndefined();
      } else {
        expect(spawned[name], `${name} reaches the ${agent} process`).toBe(environment[name]);
      }
    }
  });

  it("keeps OpenCode and reserved provider credential lists synchronized across shared, SDK, TS Runner, and Rust Runner", () => {
    const internalProxyEnvKeys = new Set([
      "PAPERCLIP_AI_PROVIDER_URL",
      "PAPERCLIP_AI_PROVIDER_KEY",
      "PAPERCLIP_AI_PROXY_BASE_URL",
      "PAPERCLIP_AI_PROXY_TOKEN",
      "PAPERCLIP_OPENROUTER_PROXY_URL",
      "PAPERCLIP_OPENROUTER_PROXY_TOKEN",
    ]);
    const sdkOpenCodeKeys = [...new Set(ENVIRONMENT_TASK_PROVIDER_CREDENTIAL_KEY_SETS.opencode.flat())]
      .filter((name) => !internalProxyEnvKeys.has(name))
      .sort();
    const sharedOpenCodeKeys = [...new Set(OPENCODE_CREDENTIAL_ENV_KEYS)].sort();
    const proxyOpenCodeKeys = [...new Set(["OPENROUTER_API_KEY", ...OPENCODE_DIRECT_PROVIDER_API_KEY_ENV_KEYS])].sort();
    expect(sharedOpenCodeKeys).toEqual(sdkOpenCodeKeys);
    expect(proxyOpenCodeKeys).toEqual(sharedOpenCodeKeys);
    for (const name of sharedOpenCodeKeys) {
      expect(OPEN_CODE_RUNNER_ENVIRONMENT_KEYS.has(name), `${name} in OPEN_CODE_RUNNER_ENVIRONMENT_KEYS`).toBe(true);
      expect(rustOpenCodeNames, `${name} in Rust OPENCODE_PROVIDER_ENVIRONMENT_KEYS`).toContain(name);
      expect(PROVIDER_CREDENTIAL_ENVIRONMENT_KEYS, `${name} in TS PROVIDER_CREDENTIAL_ENVIRONMENT_KEYS`).toContain(name);
    }
    for (const name of PROVIDER_CREDENTIAL_ENVIRONMENT_KEYS) {
      expect(rustConfiguredReservedNames, `${name} in Rust configured_environment::RESERVED`).toContain(name);
    }
  });

  it("forwards OpenCode model limits and capabilities from source without inheriting process.env", () => {
    for (const name of [
      "PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW",
      "PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT",
      "PAPERCLIP_AI_PROVIDER_MODEL_CAPABILITIES",
    ] as const) {
      expect(OPEN_CODE_RUNNER_ENVIRONMENT_KEYS.has(name), `${name} in OPEN_CODE_RUNNER_ENVIRONMENT_KEYS`).toBe(true);
      expect(rustOpenCodeNames, `${name} in Rust OPENCODE_PROVIDER_ENVIRONMENT_KEYS`).toContain(name);
    }
    const prevWindow = process.env.PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW;
    const prevOutput = process.env.PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT;
    const prevCapabilities = process.env.PAPERCLIP_AI_PROVIDER_MODEL_CAPABILITIES;
    process.env.PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW = "999999";
    process.env.PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT = "88888";
    process.env.PAPERCLIP_AI_PROVIDER_MODEL_CAPABILITIES = '{"attachment":true}';
    try {
      const inherited = createSanitizedOpenCodeRunnerEnvironment({});
      expect(inherited.PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW).toBeUndefined();
      expect(inherited.PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT).toBeUndefined();
      expect(inherited.PAPERCLIP_AI_PROVIDER_MODEL_CAPABILITIES).toBeUndefined();

      const explicit = createSanitizedOpenCodeRunnerEnvironment({
        PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW: "1048576",
        PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT: "65536",
        PAPERCLIP_AI_PROVIDER_MODEL_CAPABILITIES: '{"attachment":true,"modalities":{"input":["text","image"],"output":["text"]}}',
      });
      expect(explicit.PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW).toBe("1048576");
      expect(explicit.PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT).toBe("65536");
      expect(explicit.PAPERCLIP_AI_PROVIDER_MODEL_CAPABILITIES).toBe('{"attachment":true,"modalities":{"input":["text","image"],"output":["text"]}}');
    } finally {
      if (prevWindow === undefined) delete process.env.PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW;
      else process.env.PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW = prevWindow;
      if (prevOutput === undefined) delete process.env.PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT;
      else process.env.PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT = prevOutput;
      if (prevCapabilities === undefined) delete process.env.PAPERCLIP_AI_PROVIDER_MODEL_CAPABILITIES;
      else process.env.PAPERCLIP_AI_PROVIDER_MODEL_CAPABILITIES = prevCapabilities;
    }
  });

  it("still strips Google and Gemini routing variables from the Antigravity process", () => {
    const routing = { GOOGLE_API_KEY: "fixture-google", GOOGLE_APPLICATION_CREDENTIALS: "/controller/private/adc.json",
      GOOGLE_CLOUD_PROJECT: "fixture-project", GOOGLE_GEMINI_BASE_URL: "https://router.example.test", GEMINI_HOME: "/controller/private/gemini" };
    const projectedRouting = configuredEnvironmentProjection(routing);
    expect(projectedRouting.GOOGLE_API_KEY).toBeUndefined();
    const environment = { ...projectedRouting, GEMINI_API_KEY: "fixture-gemini", GOOGLE_API_KEY: "fixture-google" };
    const binding = createAcpxCredentialBinding(environment, "antigravity", "session");
    const host = createAcpxSidecarHostEnvironment({ ...environment, [ACPX_CREDENTIAL_BINDING_ENV]: binding }, "antigravity", "session");
    const spawned = createSanitizedAcpxSpawnInput(host, "antigravity").env;
    expect(JSON.parse(binding!).names).toEqual(["GEMINI_API_KEY"]);
    expect(host.GEMINI_API_KEY).toBe("fixture-gemini");
    expect(spawned.GEMINI_API_KEY).toBe("fixture-gemini");
    for (const name of Object.keys(routing)) {
      expect(host[name], `${name} is removed at sidecar admission`).toBeUndefined();
      expect(spawned[name], `${name} never reaches the Antigravity process`).toBeUndefined();
    }
  });
});
