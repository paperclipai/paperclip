import { describe, expect, it } from "vitest";
import { inferOpenAiCompatibleBiller, resolveManagedOpenAiBilling } from "./billing.js";

describe("inferOpenAiCompatibleBiller", () => {
  it("returns openrouter when OPENROUTER_API_KEY is present", () => {
    expect(
      inferOpenAiCompatibleBiller({ OPENROUTER_API_KEY: "sk-or-123" } as NodeJS.ProcessEnv, "openai"),
    ).toBe("openrouter");
  });

  it("returns openrouter when OPENAI_BASE_URL points at OpenRouter", () => {
    expect(
      inferOpenAiCompatibleBiller(
        { OPENAI_BASE_URL: "https://openrouter.ai/api/v1" } as NodeJS.ProcessEnv,
        "openai",
      ),
    ).toBe("openrouter");
  });

  it.each([
    "https://api.inference.boundless.network/v1",
    "https://api.eu.inference.boundless.network/v1",
  ])("returns boundless when OPENAI_BASE_URL points at %s", (baseUrl) => {
    expect(
      inferOpenAiCompatibleBiller(
        { OPENAI_BASE_URL: baseUrl } as NodeJS.ProcessEnv,
        "openai",
      ),
    ).toBe("boundless");
  });

  it.each([
    "https://contoso.services.ai.azure.com/openai/v1",
    "https://contoso.cognitiveservices.azure.com/openai/v1",
    "https://contoso.openai.azure.com/openai/v1",
  ])("returns microsoft-foundry when OPENAI_BASE_URL points at %s", (baseUrl) => {
    expect(
      inferOpenAiCompatibleBiller(
        { OPENAI_BASE_URL: baseUrl } as NodeJS.ProcessEnv,
        "openai",
      ),
    ).toBe("microsoft-foundry");
  });

  it("returns aws-agentcore when OPENAI_BASE_URL points at bedrock-runtime", () => {
    expect(
      inferOpenAiCompatibleBiller(
        { OPENAI_BASE_URL: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1" } as NodeJS.ProcessEnv,
        "openai",
      ),
    ).toBe("aws-agentcore");
  });

  it("returns fallback when no OpenRouter markers are present", () => {
    expect(
      inferOpenAiCompatibleBiller(
        { OPENAI_BASE_URL: "https://api.openai.com/v1" } as NodeJS.ProcessEnv,
        "openai",
      ),
    ).toBe("openai");
  });

  it.each(["https://proxy.example/v1", "https://openrouter.ai.example/v1", "https://api.inference.boundless.network.example/v1", "http://api.inference.boundless.network/v1", "https://example.org/openrouter.ai", "http://api.openai.com/v1", "invalid"])("does not apply direct provider prices to %s", (baseUrl) => {
    expect(inferOpenAiCompatibleBiller({ OPENAI_BASE_URL: baseUrl }, "openai")).toBe("unknown");
  });

  it("recognizes each supported base URL override", () => {
    expect(inferOpenAiCompatibleBiller({ OPENAI_API_BASE: "https://proxy.example" })).toBe("unknown");
    expect(inferOpenAiCompatibleBiller({ OPENAI_API_BASE_URL: "https://proxy.example" })).toBe("unknown");
    expect(inferOpenAiCompatibleBiller({}, null)).toBeNull();
  });
});

describe("managed Responses routing", () => {
  it.each([["openrouter", "api_key", "openrouter"], ["boundless", "bearer", "boundless"], ["microsoft-foundry", "bearer", "microsoft-foundry"], ["aws-agentcore", "bearer", "aws-agentcore"], ["custom", "api_key", "unknown"], ["local", "none", "unknown"]])("keeps %s/%s usage outside direct OpenAI pricing", (kind, auth, biller) => {
    expect(resolveManagedOpenAiBilling({ kind, auth })).toEqual({ provider: "openai", biller, billingType: "api" });
  });
  it("leaves ordinary direct API and subscription detection unchanged", () => {
    expect(resolveManagedOpenAiBilling(undefined)).toBeUndefined();
  });
});
