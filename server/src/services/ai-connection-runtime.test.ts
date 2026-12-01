import { describe, expect, it, vi } from "vitest";
import { AI_CONNECTION_CAPABILITIES } from "@paperclipai/shared";
import { AI_AUTH_ENV_KEYS, stripAiAuthBindings } from "./ai-connection-runtime.js";
import { resolveExecutionRunAdapterConfig } from "./heartbeat/run-preparation.js";

describe("AI auth env stripping for Google credentials", () => {
  it("strips GOOGLE_GENERATIVE_AI_API_KEY alongside GEMINI_API_KEY while preserving non-auth env bindings", () => {
    expect(AI_AUTH_ENV_KEYS).toContain("GOOGLE_GENERATIVE_AI_API_KEY");
    expect(AI_AUTH_ENV_KEYS).toContain("GEMINI_API_KEY");

    const stripped = stripAiAuthBindings({
      GOOGLE_GENERATIVE_AI_API_KEY: { type: "plain", value: "configured-google-key" },
      GEMINI_API_KEY: { type: "plain", value: "configured-gemini-key" },
      OPENROUTER_API_KEY: { type: "plain", value: "configured-openrouter-key" },
      PAPERCLIP_OPENCODE_PROVIDERS: { type: "plain", value: "{}" },
      SAFE_VAR: { type: "plain", value: "keep-me" },
    });

    expect(stripped).toEqual({
      PAPERCLIP_OPENCODE_PROVIDERS: { type: "plain", value: "{}" },
      SAFE_VAR: { type: "plain", value: "keep-me" },
    });
  });

  it("prevents configured GOOGLE_GENERATIVE_AI_API_KEY from leaking into configuredTaskEnvironment when managed AI is active", async () => {
    const resolveEnvBindings = vi.fn(async (_companyId: string, env: Record<string, unknown>) => ({
      env: Object.fromEntries(
        Object.entries(env).map(([k, v]) => [k, (v as { value: string }).value]),
      ),
      secretKeys: new Set<string>(),
      manifest: [],
    }));
    const resolveAdapterConfigForRuntime = vi.fn(async (_companyId: string, config: Record<string, unknown>) => ({
      config: {
        ...config,
        env: Object.fromEntries(
          Object.entries((config.env as Record<string, { value: string }>) ?? {}).map(([k, v]) => [k, v.value]),
        ),
      },
      secretKeys: new Set<string>(),
      manifest: [],
    }));

    const { resolvedConfig, configuredTaskEnvironment } = await resolveExecutionRunAdapterConfig({
      managedAiCredentials: true,
      companyId: "company-1",
      agentId: "agent-1",
      adapterType: "paperclip_runner",
      environmentEnv: stripAiAuthBindings({
        GOOGLE_GENERATIVE_AI_API_KEY: { type: "plain", value: "env-google-key" },
        ENV_SAFE: { type: "plain", value: "from-env" },
      }),
      executionRunConfig: {
        provider: "opencode",
        model: "google/gemini-2.5-flash-lite",
        env: stripAiAuthBindings({
          GOOGLE_GENERATIVE_AI_API_KEY: { type: "plain", value: "agent-google-key" },
          GEMINI_API_KEY: { type: "plain", value: "agent-gemini-key" },
          AGENT_SAFE: { type: "plain", value: "from-agent" },
        }),
      },
      projectEnv: stripAiAuthBindings({
        GOOGLE_GENERATIVE_AI_API_KEY: { type: "plain", value: "project-google-key" },
        PROJECT_SAFE: { type: "plain", value: "from-project" },
      }),
      routineEnv: stripAiAuthBindings({
        GOOGLE_GENERATIVE_AI_API_KEY: { type: "plain", value: "routine-google-key" },
      }),
      secretsSvc: {
        resolveEnvBindings,
        resolveAdapterConfigForRuntime,
      } as never,
    });

    expect(configuredTaskEnvironment).toEqual({
      ENV_SAFE: "from-env",
      AGENT_SAFE: "from-agent",
      PROJECT_SAFE: "from-project",
    });
    expect(configuredTaskEnvironment).not.toHaveProperty("GOOGLE_GENERATIVE_AI_API_KEY");
    expect(configuredTaskEnvironment).not.toHaveProperty("GEMINI_API_KEY");
    expect(resolvedConfig.env).not.toHaveProperty("GOOGLE_GENERATIVE_AI_API_KEY");
    expect(resolvedConfig.env).not.toHaveProperty("GEMINI_API_KEY");

    // Selected managed Google connection blanks all AI_AUTH_ENV_KEYS (including
    // GOOGLE_GENERATIVE_AI_API_KEY) and injects only its own GEMINI_API_KEY.
    const capability = AI_CONNECTION_CAPABILITIES.google.methods.api_key!;
    const managedEnv: Record<string, unknown> = {
      ...stripAiAuthBindings(resolvedConfig.env),
      ...Object.fromEntries(AI_AUTH_ENV_KEYS.map((key) => [key, ""])),
      [capability.envKey]: "managed-selected-google-key",
    };
    expect(managedEnv.GEMINI_API_KEY).toBe("managed-selected-google-key");
    expect(managedEnv.GOOGLE_GENERATIVE_AI_API_KEY).toBe("");
    expect(managedEnv.AGENT_SAFE).toBe("from-agent");
  });
});
