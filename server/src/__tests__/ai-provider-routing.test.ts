import { describe, it, expect } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  aiProviderRoutingSchema,
  aiProviderSetupPreset,
  aiRoutingHarness,
  aiRoutingModel,
  createAiConnectionSchema,
  isAiConnectionCompatible,
} from "@paperclipai/shared";
import { managedProviderRouting, writeManagedProviderConfig } from "../services/ai-provider-routing.js";

describe("provider routing", () => {
  it.each(["spark-x2.6", "spark-x2.6-4b"])("projects the SparkMaaS preset for %s with a managed Hermes provider", async (model) => {
    const preset = aiProviderSetupPreset("sparkmaas")!;
    const route = aiProviderRoutingSchema.parse({ kind: preset.provider, protocol: preset.protocol, baseUrl: preset.baseUrl, models: preset.models });
    const options = { thinking: { type: "disabled" }, temperature: 1, top_p: 0.95, max_completion_tokens: 8192 };
    for (const harness of ["opencode_local", "hermes_local"]) {
      expect(isAiConnectionCompatible({ provider: "openai", method: "api_key", routing: route }, harness, model)).toBe(true);
    }
    for (const harness of ["codex_local", "claude_local", "pi_local", "hermes_gateway"]) {
      expect(isAiConnectionCompatible({ provider: "openai", method: "api_key", routing: route }, harness, model)).toBe(false);
    }
    for (const inputModel of [model, `paperclip/${model}`]) {
      const projected = managedProviderRouting(route, "opencode_local", "test-credential", inputModel);
      const config = JSON.parse(projected.env.OPENCODE_CONFIG_CONTENT);
      expect(config.provider.paperclip.models[model]).toEqual({ name: model, temperature: false, options });
      expect(projected.config.model).toBe(`paperclip/${model}`);
    }
    const hermes = managedProviderRouting(route, "hermes_local", "test-credential", model);
    expect(managedProviderRouting({ ...route, baseUrl: `${route.baseUrl}/` }, "hermes_local", "test-credential", `paperclip/${model}`)).toEqual(hermes);
    expect(managedProviderRouting({ ...route, protocol: "responses" }, "hermes_local", "test-credential", model).extraFiles).toEqual([]);
    expect(hermes.env.CUSTOM_BASE_URL).toBe(route.baseUrl);
    expect(Object.entries(hermes.env).filter(([, value]) => value === "test-credential").map(([name]) => name)).toEqual(["OPENAI_API_KEY"]);
    expect(hermes.hermesConfig).toContain('provider: "paperclip-sparkmaas"');
    expect(hermes.hermesConfig).not.toContain("max_completion_tokens");
    expect(hermes.hermesConfig).not.toContain("test-credential");
    const home = await mkdtemp(path.join(os.tmpdir(), "paperclip-sparkmaas-"));
    try {
      await writeManagedProviderConfig(home, hermes);
      expect(await readFile(path.join(home, "config.yaml"), "utf8")).toBe(hermes.hermesConfig);
      const pluginHome = path.join(home, "plugins", "model-providers", "paperclip-sparkmaas");
      expect((await readdir(pluginHome)).sort()).toEqual(["__init__.py", "plugin.yaml"]);
      expect(await readFile(path.join(pluginHome, "__init__.py"), "utf8")).not.toContain("test-credential");
      expect(await readFile(path.join(pluginHome, "plugin.yaml"), "utf8")).toBe(
        'name: paperclip-sparkmaas\nkind: model-provider\nversion: "1.0.0"\n',
      );
      const loaded = JSON.parse(execFileSync(process.platform === "win32" ? "python" : "python3", ["-I", "-c", `
import json, runpy, sys, types

registry = []
providers = types.ModuleType("providers")
providers.register_provider = registry.append
base = types.ModuleType("providers.base")
base.ProviderProfile = types.SimpleNamespace
sys.modules.update({"providers": providers, "providers.base": base})
runpy.run_path(sys.argv[1])
assert len(registry) == 1
profile = registry[0]
model = sys.argv[2]
endpoint = sys.argv[3]
budgets = [None, 0, -1, 1, 128, 8192, 8193]
cases = []
for reasoning in [None, {"enabled": False}, {"enabled": True}]:
    for budget in budgets:
        context = {} if budget is None else {"max_tokens": budget}
        before = dict(context)
        extras, overrides = profile.build_api_kwargs_extras(reasoning_config=reasoning, **context)
        assert context == before
        cases.append({"reasoning": reasoning, "budget": budget, "extras": extras, "overrides": overrides})
print(json.dumps({
    "name": profile.name,
    "hostnames": profile.hostnames,
    "base_url": profile.base_url,
    "fallback_models": profile.fallback_models,
    "model_ids": list(profile.model_capabilities),
    "env_vars": profile.env_vars,
    "secret_env_vars": profile.secret_env_vars,
    "default_aux_model": profile.default_aux_model,
    "default_max_tokens": profile.default_max_tokens,
    "forwards_max_tokens": profile.forwards_max_tokens,
    "reasoning": profile.default_reasoning_config(model),
    "token_params": [profile.max_tokens_param(base_url=url, model=model) for url in
        [endpoint, endpoint + "/", "", "https://other.example/v2", endpoint + "/other", endpoint + "?query=1"]],
    "cases": cases,
}))
`, path.join(pluginHome, "__init__.py"), model, route.baseUrl!], { encoding: "utf8", timeout: 10_000 }));
      expect(loaded).toMatchObject({
        name: "paperclip-sparkmaas",
        hostnames: [new URL(route.baseUrl!).hostname],
        base_url: route.baseUrl,
        fallback_models: preset.models!.map(({ id }) => id),
        model_ids: preset.models!.map(({ id }) => id),
        env_vars: ["OPENAI_API_KEY"],
        secret_env_vars: ["OPENAI_API_KEY"],
        default_aux_model: model,
        default_max_tokens: 8192,
        forwards_max_tokens: true,
        reasoning: { enabled: false },
        token_params: ["max_completion_tokens", "max_completion_tokens", null, null, null, null],
      });
      expect(loaded.cases).toEqual([null, { enabled: false }, { enabled: true }].flatMap(reasoning =>
        [null, 0, -1, 1, 128, 8192, 8193].map(budget => ({
          reasoning, budget,
          extras: { thinking: { type: reasoning?.enabled ? "enabled" : "disabled" }, top_p: 0.95 },
          overrides: { temperature: 1 },
        }))));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
    for (const changed of [{ ...route, baseUrl: "https://other.example/v2" }, { ...route, baseUrl: `${route.baseUrl}/other` }]) {
      const other = managedProviderRouting(changed, "opencode_local", "test-credential", model);
      expect(JSON.parse(other.env.OPENCODE_CONFIG_CONTENT).provider.paperclip.models[model]).toEqual({ name: model });
      expect(managedProviderRouting(changed, "hermes_local", "test-credential", model).extraFiles).toEqual([]);
      expect(managedProviderRouting(changed, "hermes_local", "test-credential", model).env.CUSTOM_BASE_URL).toBeUndefined();
    }
    const unknown = managedProviderRouting(route, "opencode_local", "test-credential", "future-model");
    expect(JSON.parse(unknown.env.OPENCODE_CONFIG_CONTENT).provider.paperclip.models["future-model"]).toEqual({ name: "future-model" });
    expect(managedProviderRouting(route, "hermes_local", "test-credential", "future-model").extraFiles).toEqual([]);
    expect(managedProviderRouting(route, "hermes_local", "test-credential", "future-model").env.CUSTOM_BASE_URL).toBeUndefined();
  });
  it.each(["codex_local", "hermes_local"])("keeps generic %s config materialization unchanged", async harness => {
    const route = aiProviderRoutingSchema.parse({ kind: "gateway", protocol: harness === "codex_local" ? "responses" : "chat", baseUrl: "https://gateway.example/v1" });
    const projected = managedProviderRouting(route, harness, "fixture-secret", "model");
    const home = await mkdtemp(path.join(os.tmpdir(), "paperclip-provider-config-"));
    try {
      await writeManagedProviderConfig(home, projected);
      const filename = harness === "codex_local" ? "config.toml" : "config.yaml";
      expect(await readdir(home)).toEqual([filename]);
      expect(await readFile(path.join(home, filename), "utf8")).toBe(harness === "codex_local"
        ? 'cli_auth_credentials_store = "file"\n' + projected.codexConfig : projected.hermesConfig);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it("propagates provider-file write errors before publishing the Hermes config", async () => {
    const preset = aiProviderSetupPreset("sparkmaas")!;
    const route = aiProviderRoutingSchema.parse({ kind: preset.provider, protocol: preset.protocol, baseUrl: preset.baseUrl });
    const home = await mkdtemp(path.join(os.tmpdir(), "paperclip-provider-error-"));
    try {
      await writeFile(path.join(home, "plugins"), "occupied");
      await expect(writeManagedProviderConfig(home, managedProviderRouting(route, "hermes_local", "fixture-secret", "spark-x2.6"))).rejects.toThrow();
      expect(await readdir(home)).toEqual(["plugins"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it("routes managed OpenRouter accounts to direct and native Pi without OpenCode configuration", () => {
    const routing = aiProviderRoutingSchema.parse({ kind: "openrouter", protocol: "chat" });
    expect(aiRoutingHarness("paperclip_runner", "acpx", "pi")).toBe("pi_local");
    for (const adapterType of ["pi_local", "paperclip_runner"]) {
      expect(isAiConnectionCompatible({ provider: "openrouter", method: "api_key", routing }, adapterType, "openrouter/anthropic/model", "acpx", "pi")).toBe(true);
    }
    expect(aiRoutingModel(routing, "pi_local", "anthropic/model")).toBe("openrouter/anthropic/model");
    expect(aiRoutingModel(routing, "pi_local", "openrouter/anthropic/model")).toBe("openrouter/anthropic/model");
    const projected = managedProviderRouting(routing, "pi_local", "selected-pi-key", "anthropic/model");
    expect(projected).toMatchObject({ config: { model: "openrouter/anthropic/model" }, env: { OPENROUTER_API_KEY: "selected-pi-key" } });
    expect(projected.env).not.toHaveProperty("OPENCODE_CONFIG_CONTENT");
    expect(isAiConnectionCompatible({ provider: "openai", method: "api_key", routing: aiProviderRoutingSchema.parse({ kind: "gateway", protocol: "chat", baseUrl: "https://gateway.example/v1" }) }, "pi_local", "custom/model")).toBe(false);
  });
  it.each(["openai", "anthropic", "google", "openrouter"] as const)("accepts Pi %s API keys only for matching models", provider => {
    expect(isAiConnectionCompatible({ provider, method: "api_key" }, "paperclip_runner", `${provider}/model`, "acpx", "pi")).toBe(true);
    expect(isAiConnectionCompatible({ provider, method: "subscription" }, "pi_local", `${provider}/model`)).toBe(false);
    expect(isAiConnectionCompatible({ provider, method: "subscription", mode: "responsible_user" }, "pi_local", `${provider}/model`)).toBe(true);
    expect(isAiConnectionCompatible({ provider, method: "api_key" }, "pi_local", "different/model")).toBe(false);
  });
  it.each(["openai", "anthropic", "google", "xai", "openrouter"] as const)("accepts OpenCode %s API keys only for matching models and rejects subscriptions", provider => {
    expect(isAiConnectionCompatible({ provider, method: "api_key" }, "opencode_local", `${provider}/model`)).toBe(true);
    expect(isAiConnectionCompatible({ provider, method: "api_key" }, "paperclip_runner", `${provider}/model`, "opencode")).toBe(true);
    expect(isAiConnectionCompatible({ provider, method: "subscription" }, "opencode_local", `${provider}/model`)).toBe(false);
    expect(isAiConnectionCompatible({ provider, method: "subscription", mode: "responsible_user" }, "opencode_local", `${provider}/model`)).toBe(true);
    expect(isAiConnectionCompatible({ provider, method: "api_key" }, "opencode_local", "different/model")).toBe(false);
  });
  it.each([
    "https://user:secret@gateway.example/v1",
    "https://gateway.example/v1?key=secret",
    "http://169.254.169.254/",
    "file:///tmp/secret",
    "https://gateway.example/#secret",
  ])("rejects unsafe or credential-bearing endpoint %s", (baseUrl) => {
    expect(
      aiProviderRoutingSchema.safeParse({
        kind: "gateway",
        protocol: "responses",
        baseUrl,
      }).success,
    ).toBe(false);
  });
  it("requires exactly the selected credential and disallows routed subscriptions", () => {
    const input = {
      provider: "openai",
      method: "api_key",
      name: "Local",
      ownership: "personal",
      routing: {
        kind: "local",
        protocol: "responses",
        auth: "none",
        baseUrl: "http://localhost:11434/v1",
      },
    };
    expect(createAiConnectionSchema.safeParse(input).success).toBe(true);
    expect(
      createAiConnectionSchema.safeParse({ ...input, apiKey: "unwanted" })
        .success,
    ).toBe(false);
    expect(
      createAiConnectionSchema.safeParse({
        ...input,
        method: "subscription",
        loginSessionId: "session",
      }).success,
    ).toBe(false);
  });
  it.each([
    "http://localhost:11434/v1",
    "http://127.0.0.1:8080/v1",
    "http://127.0.1.1:8000/v1",
    "http://[::1]:11434/v1",
    "http://10.0.0.5:8000/v1",
    "http://172.16.0.10:11434/v1",
    "http://172.31.255.254:8080/v1",
    "http://192.168.1.50:8080/v1",
    "https://192.168.1.50:8080/v1",
    "http://[fd00::1]:8080/v1",
    "http://[fd12:3456:789a::]:8080/v1",
  ])("allows private-network local endpoint %s", (baseUrl) => {
    expect(
      aiProviderRoutingSchema.safeParse({
        kind: "local",
        protocol: "chat",
        auth: "none",
        baseUrl,
      }).success,
    ).toBe(true);
  });
  it.each([
    "http://example.com/v1",
    "https://example.com/v1",
    "http://169.254.169.254/latest/meta-data/",
    "https://169.254.169.254/",
    "http://100.100.100.200/latest/meta-data/",
    "http://100.64.0.10:8080/v1",
    "http://[fd00:ec2::254]/latest/meta-data/",
    "http://[fe80::1]:8080/v1",
    "http://[::ffff:169.254.169.254]/v1",
    "http://model-server.local:8080/v1",
    "http://0.0.0.0:8080/v1",
    "http://172.15.0.1:8000/v1",
    "http://172.32.0.1:8000/v1",
    "http://192.168.1.50:8080/v1?token=secret",
    "http://user:pass@192.168.1.50:8080/v1",
    "file:///tmp/secret",
  ])("rejects public, link-local, or unsafe local endpoint %s", (baseUrl) => {
    expect(
      aiProviderRoutingSchema.safeParse({
        kind: "local",
        protocol: "chat",
        auth: "none",
        baseUrl,
      }).success,
    ).toBe(false);
  });
  it("still requires HTTPS for non-loopback gateway endpoints", () => {
    expect(
      aiProviderRoutingSchema.safeParse({
        kind: "gateway",
        protocol: "chat",
        baseUrl: "http://192.168.1.50:8080/v1",
      }).success,
    ).toBe(false);
    expect(
      aiProviderRoutingSchema.safeParse({
        kind: "gateway",
        protocol: "chat",
        baseUrl: "https://192.168.1.50:8080/v1",
      }).success,
    ).toBe(true);
  });
  it("rejects unsupported protocols and excluded remote adapters", () => {
    const routing = aiProviderRoutingSchema.parse({
      kind: "gateway",
      protocol: "chat",
      baseUrl: "https://gateway.example/v1",
    });
    for (const adapter of [
      "codex_local",
      "claude_local",
      "http",
      "process",
      "openclaw_gateway",
      "hermes_gateway",
      "acpx_local",
    ])
      expect(
        isAiConnectionCompatible(
          { provider: "openai", method: "api_key", routing },
          adapter,
        ),
      ).toBe(false);
    expect(
      isAiConnectionCompatible(
        { provider: "openai", method: "api_key", routing },
        "opencode_local",
      ),
    ).toBe(true);
    expect(
      isAiConnectionCompatible(
        { provider: "openai", method: "api_key", routing },
        "paperclip_runner",
        "model",
        "aws_agentcore",
      ),
    ).toBe(false);
  });
  it.each(["gateway", "openrouter"] as const)("uses a terminal-filtered secret variable for Hermes %s authentication", kind => {
    const route = aiProviderRoutingSchema.parse({ kind, protocol: "chat", auth: "bearer", ...(kind === "gateway" ? { baseUrl: "https://gateway.example/v1" } : {}) });
    const projected = managedProviderRouting(route, "hermes_local", "selected-key", "fixture-model");
    expect(projected.env.OPENAI_API_KEY).toBe("selected-key");
    expect(projected.env.PAPERCLIP_AI_PROVIDER_KEY).toBeUndefined();
    expect(projected.hermesConfig).toContain('api_key: "${OPENAI_API_KEY}"');
    expect(projected.hermesConfig).not.toContain("selected-key");
    expect(Object.entries(projected.env).filter(([, value]) => value === "selected-key").map(([name]) => name)).toEqual(kind === "openrouter" ? ["OPENAI_API_KEY", "OPENROUTER_API_KEY"] : ["OPENAI_API_KEY"]);
  });
  it("routes OpenRouter through each harness's protocol without putting secrets in Codex config", () => {
    const routing = aiProviderRoutingSchema.parse({
      kind: "openrouter",
      protocol: "responses",
    });
    const codex = managedProviderRouting(
      routing,
      "codex_local",
      "fixture-secret",
      "openai/gpt-5.4",
    );
    expect(codex.codexConfig).toContain('wire_api = "responses"');
    expect(codex.codexConfig).not.toContain("fixture-secret");
    const claude = managedProviderRouting(
      routing,
      "claude_local",
      "fixture-secret",
      "anthropic/claude-sonnet-4.6",
    );
    expect(claude.env.ANTHROPIC_BASE_URL).toBe("https://openrouter.ai/api");
    expect(claude.env.ANTHROPIC_AUTH_TOKEN).toBe("fixture-secret");
    expect(claude.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(
      "anthropic/claude-sonnet-4.6",
    );
    const opencode = managedProviderRouting(
      routing,
      "opencode_local",
      "fixture-secret",
      "anthropic/claude-sonnet-4.6",
    );
    expect(opencode.config.model).toBe(
      "openrouter/anthropic/claude-sonnet-4.6",
    );
  });
  it("projects only a Bedrock API key and rejects general AWS access keys", () => {
    const routing = aiProviderRoutingSchema.parse({
      kind: "bedrock",
      protocol: "bedrock",
      auth: "bearer",
      region: "us-east-1",
    });
    const projected = managedProviderRouting(
      routing,
      "claude_local",
      "fixture-bedrock-key",
      "bedrock-model",
    );
    expect(projected.env).toMatchObject({
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "us-east-1",
      AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-key",
      AWS_EC2_METADATA_DISABLED: "true",
    });
    expect(aiProviderRoutingSchema.safeParse({ ...routing, auth: "aws_credentials" }).success).toBe(false);
    for (const key of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]) expect(projected.env).not.toHaveProperty(key);
  });
});
