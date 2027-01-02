import { describe, it, expect, vi } from "vitest";
import {
  aiConnectionCatalogSlug,
  aiProviderRoutingSchema,
  aiRoutingHarness,
  aiRoutingModel,
  boundlessApiOrigin,
  createAiConnectionSchema,
  isAiConnectionCompatible,
} from "@paperclipai/shared";
import { loadYouComModels, validateAiApiKey } from "../services/ai-api-key-test.js";
import { managedProviderRouting } from "../services/ai-provider-routing.js";

describe("provider routing", () => {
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
    expect(codex.env).toMatchObject({
      PAPERCLIP_AI_PROVIDER_KEY: "fixture-secret",
      PAPERCLIP_AI_PROVIDER_URL: "https://openrouter.ai/api/v1",
      PAPERCLIP_AI_PROVIDER_OPENROUTER: "1",
    });
    const localNoAuth = managedProviderRouting(
      aiProviderRoutingSchema.parse({
        kind: "local",
        protocol: "responses",
        auth: "none",
        baseUrl: "http://127.0.0.1:11434/v1",
      }),
      "codex_local",
      "",
      "qwen3-coder",
    );
    expect(localNoAuth.env).toMatchObject({
      PAPERCLIP_AI_PROVIDER_URL: "http://127.0.0.1:11434/v1",
      PAPERCLIP_AI_PROVIDER_AUTH: "none",
    });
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
  it("forwards optional per-model attachment and modalities capabilities to OpenCode", () => {
    const route = aiProviderRoutingSchema.parse({
      kind: "gateway",
      protocol: "chat",
      baseUrl: "https://gateway.example/v1",
      models: [{
        id: "deepseek-flash",
        label: "DeepSeek Flash",
        attachment: true,
        modalities: { input: ["text", "image"], output: ["text"] },
      }],
    });
    const projected = managedProviderRouting(
      route,
      "opencode_local",
      "fixture-key",
      "paperclip/deepseek-flash",
    );
    expect(projected.env.PAPERCLIP_AI_PROVIDER_MODEL_CAPABILITIES).toBe(JSON.stringify({
      attachment: true,
      modalities: { input: ["text", "image"], output: ["text"] },
    }));
    expect(JSON.parse(projected.env.OPENCODE_CONFIG_CONTENT!)).toMatchObject({
      provider: {
        paperclip: {
          models: {
            "deepseek-flash": {
              name: "deepseek-flash",
              attachment: true,
              modalities: { input: ["text", "image"], output: ["text"] },
            },
          },
        },
      },
    });

    const defaults = managedProviderRouting(
      aiProviderRoutingSchema.parse({
        kind: "gateway",
        protocol: "chat",
        baseUrl: "https://gateway.example/v1",
        models: [{ id: "deepseek-flash" }],
      }),
      "opencode_local",
      "fixture-key",
      "paperclip/deepseek-flash",
    );
    expect(defaults.env.PAPERCLIP_AI_PROVIDER_MODEL_CAPABILITIES).toBeUndefined();
    expect(JSON.parse(defaults.env.OPENCODE_CONFIG_CONTENT!)).toMatchObject({
      provider: {
        paperclip: {
          models: {
            "deepseek-flash": { name: "deepseek-flash" },
          },
        },
      },
    });

    for (const models of [
      [{ id: "m", attachment: "yes" }],
      [{ id: "m", modalities: { input: ["text", "hologram"] } }],
      [{ id: "m", modalities: { input: ["text"], unknown: ["image"] } }],
    ]) {
      expect(aiProviderRoutingSchema.safeParse({
        kind: "gateway",
        protocol: "chat",
        baseUrl: "https://gateway.example/v1",
        models,
      }).success).toBe(false);
    }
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
  it("routes Boundless across Codex, Claude, OpenCode, and Hermes on US and EU origins with strict validation", async () => {
    const usRouting = aiProviderRoutingSchema.parse({
      kind: "boundless",
      protocol: "chat",
      region: "us",
    });
    const euRouting = aiProviderRoutingSchema.parse({
      kind: "boundless",
      protocol: "chat",
      region: "eu",
    });
    expect(boundlessApiOrigin(usRouting.region)).toBe("https://api.inference.boundless.network");
    expect(boundlessApiOrigin(euRouting.region)).toBe("https://api.eu.inference.boundless.network");
    expect(aiConnectionCatalogSlug("openai", usRouting)).toBe("boundless");

    for (const harness of ["claude_local", "codex_local", "opencode_local", "hermes_local"]) {
      expect(isAiConnectionCompatible({ provider: "openai", method: "api_key", routing: usRouting }, harness)).toBe(true);
    }
    for (const [provider, acpxAgent] of [["codex", undefined], ["opencode", undefined], ["acpx", "claude"]] as const) {
      expect(isAiConnectionCompatible({ provider: "openai", method: "api_key", routing: usRouting }, "paperclip_runner", "deepseek/deepseek-v4.1-flash-1017", provider, acpxAgent)).toBe(true);
    }
    for (const unsupported of ["pi_local", "gemini_local", "grok_local", "antigravity_runtime", "http", "process"]) {
      expect(isAiConnectionCompatible({ provider: "openai", method: "api_key", routing: usRouting }, unsupported)).toBe(false);
    }

    // Rejects custom baseUrl, invalid region, non-bearer auth, and mismatched provider.
    expect(aiProviderRoutingSchema.safeParse({ kind: "boundless", protocol: "chat", baseUrl: "https://evil.example/v1" }).success).toBe(false);
    expect(aiProviderRoutingSchema.safeParse({ kind: "boundless", protocol: "chat", region: "ap-south-1" }).success).toBe(false);
    expect(aiProviderRoutingSchema.safeParse({ kind: "boundless", protocol: "chat", auth: "none" }).success).toBe(false);
    expect(createAiConnectionSchema.safeParse({
      provider: "anthropic",
      method: "api_key",
      name: "Boundless",
      ownership: "personal",
      apiKey: "sk-boundless-fixture",
      routing: usRouting,
    }).success).toBe(false);
    expect(createAiConnectionSchema.safeParse({
      provider: "openai",
      method: "api_key",
      name: "Boundless",
      ownership: "personal",
      apiKey: "sk-boundless-fixture",
      routing: usRouting,
    }).success).toBe(true);

    const codex = managedProviderRouting(usRouting, "codex_local", "fixture-boundless-key", "deepseek/deepseek-v4.1-flash-1017");
    expect(codex.codexConfig).toContain('base_url = "https://api.inference.boundless.network/v1"');
    expect(codex.codexConfig).toContain('wire_api = "responses"');
    expect(codex.codexConfig).not.toContain("fixture-boundless-key");
    expect(codex.env.PAPERCLIP_AI_PROVIDER_KEY).toBe("fixture-boundless-key");

    const claude = managedProviderRouting(euRouting, "claude_local", "fixture-boundless-key", "deepseek/deepseek-v4.1-flash-1017");
    expect(claude.env.ANTHROPIC_BASE_URL).toBe("https://api.eu.inference.boundless.network");
    expect(claude.env.ANTHROPIC_AUTH_TOKEN).toBe("fixture-boundless-key");
    expect(claude.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    expect(claude.env.CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT).toBe("1");
    expect(claude.env.ANTHROPIC_MODEL).toBe("deepseek/deepseek-v4.1-flash-1017");

    const opencode = managedProviderRouting(usRouting, "opencode_local", "fixture-boundless-key", "deepseek/deepseek-v4.1-flash-1017", { contextWindow: 1048576 });
    expect(opencode.config.model).toBe("paperclip/deepseek/deepseek-v4.1-flash-1017");
    expect(opencode.env.PAPERCLIP_AI_PROVIDER_URL).toBe("https://api.inference.boundless.network/v1");
    expect(opencode.env.PAPERCLIP_AI_PROVIDER_KEY).toBe("fixture-boundless-key");
    expect(opencode.env.PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW).toBe("1048576");
    expect(opencode.env.PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT).toBeUndefined();
    expect(JSON.parse(opencode.env.OPENCODE_CONFIG_CONTENT!)).toMatchObject({
      provider: {
        paperclip: {
          models: {
            "deepseek/deepseek-v4.1-flash-1017": {
              name: "deepseek/deepseek-v4.1-flash-1017",
              limit: { context: 1048576, output: 0 },
            },
          },
        },
      },
    });

    const openrouterOpenCode = managedProviderRouting(
      { kind: "openrouter", protocol: "chat", auth: "bearer", models: [] },
      "opencode_local",
      "fixture-or-key",
      "openrouter/openai/gpt-6.2-cyber",
      { contextWindow: 1050000, outputLimit: 128000 },
    );
    expect(openrouterOpenCode.env.PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW).toBe("1050000");
    expect(openrouterOpenCode.env.PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT).toBe("128000");
    expect(JSON.parse(openrouterOpenCode.env.OPENCODE_CONFIG_CONTENT!)).toMatchObject({
      provider: {
        openrouter: {
          models: {
            "openai/gpt-6.2-cyber": {
              name: "openai/gpt-6.2-cyber",
              limit: { context: 1050000, output: 128000 },
            },
          },
        },
      },
    });

    const hermes = managedProviderRouting(euRouting, "hermes_local", "fixture-boundless-key", "deepseek/deepseek-v4.1-flash-1017");
    expect(hermes.env.OPENAI_BASE_URL).toBe("https://api.eu.inference.boundless.network/v1");
    expect(hermes.env.OPENAI_API_KEY).toBe("fixture-boundless-key");
    expect(hermes.hermesConfig).toContain('base_url: "https://api.eu.inference.boundless.network/v1"');
    expect(hermes.hermesConfig).not.toContain("fixture-boundless-key");

    // Fixed-origin key verification on US and EU endpoints with redirects disabled.
    const request = vi.fn<typeof fetch>().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 })),
    );
    await validateAiApiKey("boundless", "sk-boundless-us", request, { region: "us" });
    await validateAiApiKey("boundless", "sk-boundless-eu", request, { region: "eu" });
    expect(request).toHaveBeenNthCalledWith(1, "https://api.inference.boundless.network/v1/models", expect.objectContaining({
      redirect: "error",
      headers: { Authorization: "Bearer sk-boundless-us" },
    }));
    expect(request).toHaveBeenNthCalledWith(2, "https://api.inference.boundless.network/v1/credits", expect.objectContaining({
      redirect: "error",
      headers: { Authorization: "Bearer sk-boundless-us" },
    }));
    expect(request).toHaveBeenNthCalledWith(3, "https://api.eu.inference.boundless.network/v1/models", expect.objectContaining({
      redirect: "error",
      headers: { Authorization: "Bearer sk-boundless-eu" },
    }));
    expect(request).toHaveBeenNthCalledWith(4, "https://api.eu.inference.boundless.network/v1/credits", expect.objectContaining({
      redirect: "error",
      headers: { Authorization: "Bearer sk-boundless-eu" },
    }));
  });
});

describe("You.com Inference Router", () => {
  const route = { kind: "youcom-inference", protocol: "chat", auth: "bearer", models: [] } as const;
  const key = "fixture-youcom-key";

  it("only accepts a fixed destination with the matching API key binding", () => {
    const input = { provider: "openai", method: "api_key", name: "You.com", ownership: "personal", routing: route, apiKey: key };
    expect(createAiConnectionSchema.safeParse(input).success).toBe(true);
    expect(createAiConnectionSchema.safeParse({ ...input, provider: "anthropic" }).success).toBe(false);
    for (const override of [{ baseUrl: "https://example.com" }, { region: "eu" }, { auth: "none" }, { protocol: "messages" }]) {
      expect(aiProviderRoutingSchema.safeParse({ ...route, ...override }).success).toBe(false);
    }
  });

  it("discovers each key's models separately and never follows redirects", async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: "kimi-k3", display_name: "Kimi K3" }, { id: key }, null] }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "other" }] }));
    expect(await loadYouComModels(key, request)).toEqual([{ id: "kimi-k3", label: "Kimi K3" }]);
    expect(request).toHaveBeenCalledWith("https://api.you.com/v1/models", expect.objectContaining({
      headers: { Authorization: `Bearer ${key}` }, redirect: "error",
    }));
    expect(await loadYouComModels("second-key", request)).toEqual([{ id: "other", label: "other" }]);
  });

  it("rejects invalid credentials and empty or malformed catalogs", async () => {
    for (const response of [new Response(key, { status: 401 }), Response.json({ data: [] }), new Response(key)]) {
      await expect(loadYouComModels(key, async () => response)).rejects.toMatchObject({ status: 422, message: expect.not.stringContaining(key) });
    }
  });

  it("projects the correct URL and model ID for each supported harness", () => {
    const routing = aiProviderRoutingSchema.parse(route);
    const account = { provider: "openai", method: "api_key", routing } as const;
    for (const harness of ["codex_local", "claude_local", "opencode_local", "hermes_local"]) {
      expect(isAiConnectionCompatible(account, harness, "kimi-k3")).toBe(true);
    }
    expect(isAiConnectionCompatible(account, "pi_local", "kimi-k3")).toBe(false);
    const project = (harness: string) => managedProviderRouting(routing, harness, key, "kimi-k3");
    expect(project("codex_local").codexConfig).toContain('base_url = "https://api.you.com/v1"');
    expect(project("claude_local").env).toMatchObject({ ANTHROPIC_BASE_URL: "https://api.you.com", ANTHROPIC_AUTH_TOKEN: key });
    expect(project("opencode_local").config.model).toBe("paperclip/kimi-k3");
    expect(project("hermes_local").env.OPENAI_BASE_URL).toBe("https://api.you.com/v1");
  });
});

describe("Microsoft Foundry routing", () => {
  const tenantId = "11111111-1111-4111-8111-111111111111";
  const clientId = "22222222-2222-4222-8222-222222222222";
  const projectEndpoint =
    "https://contoso-ai.services.ai.azure.com/api/projects/demo-project";
  const route = {
    kind: "microsoft-foundry",
    protocol: "responses",
    auth: "bearer",
    foundry: {
      projectEndpoint,
      authMode: "entra_service_principal",
      tenantId,
      clientId,
      acrLoginServer: "contoso.azurecr.io",
    },
    models: [{ id: "gpt-5.4" }],
  } as const;

  it("validates Foundry routing config, rejects SSRF endpoints, and maps catalog slug and setup preset", () => {
    const input = {
      provider: "openai",
      method: "api_key",
      name: "Company Microsoft Foundry",
      ownership: "shared",
      routing: route,
      apiKey: "entra-client-secret",
    };
    expect(createAiConnectionSchema.safeParse(input).success).toBe(true);
    expect(
      createAiConnectionSchema.safeParse({ ...input, provider: "anthropic" })
        .success,
    ).toBe(false);
    expect(
      aiProviderRoutingSchema.safeParse({
        ...route,
        foundry: {
          ...route.foundry,
          projectEndpoint: "https://evil.example.com/api/projects/demo",
        },
      }).success,
    ).toBe(false);
    expect(
      aiProviderRoutingSchema.safeParse({
        ...route,
        foundry: {
          ...route.foundry,
          projectEndpoint: "http://127.0.0.1:8080/api/projects/demo",
        },
      }).success,
    ).toBe(false);
    expect(aiConnectionCatalogSlug("openai", route)).toBe("microsoft-foundry");
  });

  it("supports codex, opencode, claude, hermes, pi, and paperclip_runner harnesses with Foundry URLs", () => {
    const routing = aiProviderRoutingSchema.parse(route);
    const account = { provider: "openai", method: "api_key", routing } as const;
    for (const harness of [
      "codex_local",
      "claude_local",
      "opencode_local",
      "hermes_local",
      "pi_local",
    ]) {
      expect(isAiConnectionCompatible(account, harness, "gpt-5.4")).toBe(true);
    }
    expect(
      isAiConnectionCompatible(account, "paperclip_runner", "gpt-5.4", "codex"),
    ).toBe(true);
    expect(
      isAiConnectionCompatible(
        account,
        "paperclip_runner",
        "gpt-5.4",
        "opencode",
      ),
    ).toBe(true);
    expect(
      isAiConnectionCompatible(
        account,
        "paperclip_runner",
        "claude-sonnet-4-6",
        "acpx",
        "claude",
      ),
    ).toBe(true);
    expect(
      isAiConnectionCompatible(
        account,
        "paperclip_runner",
        "gpt-5.4",
        "acpx",
        "pi",
      ),
    ).toBe(true);

    const token = "entra-bearer-token";
    expect(
      managedProviderRouting(routing, "codex_local", token, "gpt-5.4")
        .codexConfig,
    ).toContain(
      'base_url = "https://contoso-ai.services.ai.azure.com/openai/v1"',
    );
    expect(
      managedProviderRouting(routing, "opencode_local", token, "gpt-5.4").env,
    ).toMatchObject({
      PAPERCLIP_AI_PROVIDER_URL:
        "https://contoso-ai.services.ai.azure.com/openai/v1",
      PAPERCLIP_AI_PROVIDER_KEY: token,
    });
    expect(
      managedProviderRouting(
        routing,
        "claude_local",
        token,
        "claude-sonnet-4-6",
      ).env,
    ).toMatchObject({
      ANTHROPIC_BASE_URL:
        "https://contoso-ai.services.ai.azure.com/anthropic",
      ANTHROPIC_AUTH_TOKEN: token,
      CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
    });
    expect(
      managedProviderRouting(routing, "hermes_local", token, "gpt-5.4").env,
    ).toMatchObject({
      OPENAI_BASE_URL: "https://contoso-ai.services.ai.azure.com/openai/v1",
      OPENAI_API_KEY: token,
    });
    const piRouted = managedProviderRouting(routing, "pi_local", token, "gpt-5.4");
    expect(piRouted).toMatchObject({
      config: { model: "paperclip/gpt-5.4" },
      env: {
        AZURE_OPENAI_API_KEY: token,
      },
    });
    expect(JSON.parse(piRouted.env.PAPERCLIP_PI_PROVIDERS!)).toEqual({
      paperclip: {
        baseUrl: "https://contoso-ai.services.ai.azure.com/openai/v1",
        api: "openai-responses",
        apiKey: "AZURE_OPENAI_API_KEY",
        models: [{ id: "gpt-5.4", name: "gpt-5.4" }],
      },
    });
    expect(aiRoutingModel(routing, "pi_local", "custom-deployment")).toBe(
      "paperclip/custom-deployment",
    );
    expect(
      aiRoutingModel(routing, "pi_local", "paperclip/custom-deployment"),
    ).toBe("paperclip/custom-deployment");
  });
});
