import { describe, expect, it } from "vitest";
import { pluginTaskConfiguredEnvironment } from "./plugin-configured-environment.js";

describe("pluginTaskConfiguredEnvironment", () => {
  it("forwards OpenCode model context and output limits for remote opencode tasks without leaking secrets", () => {
    const resolved = pluginTaskConfiguredEnvironment(
      {
        PAPERCLIP_AI_PROVIDER_URL: "https://api.inference.boundless.network/v1",
        PAPERCLIP_AI_PROVIDER_KEY: "secret-boundless-key",
        PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW: "1048576",
        PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT: "65536",
      },
      "opencode",
    );

    expect(resolved).toEqual({
      PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW: "1048576",
      PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT: "65536",
    });
  });

  it("does not forward OpenCode model limits to unrelated harnesses", () => {
    const resolved = pluginTaskConfiguredEnvironment(
      {
        PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW: "1048576",
        PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT: "65536",
      },
      "claude",
    );

    expect(resolved).toEqual({});
  });

  it("keeps Codex routed provider variables scoped to codex", () => {
    const resolved = pluginTaskConfiguredEnvironment(
      {
        PAPERCLIP_AI_PROVIDER_URL: "https://gateway.example.test/v1",
        PAPERCLIP_AI_PROVIDER_AUTH: "bearer",
        PAPERCLIP_AI_PROVIDER_OPENROUTER: "1",
        PAPERCLIP_AI_PROVIDER_KEY: "secret-key",
      },
      "codex",
    );

    expect(resolved).toEqual({
      PAPERCLIP_AI_PROVIDER_URL: "https://gateway.example.test/v1",
      PAPERCLIP_AI_PROVIDER_AUTH: "bearer",
      PAPERCLIP_AI_PROVIDER_OPENROUTER: "1",
    });
  });
});
