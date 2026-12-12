import { describe, expect, it } from "vitest";
import {
  detectMismatchedApiKeyProvider,
  normalizeApiKeyInput,
  normalizeSubmittedBrowserCode,
  providerApiKeysHelp,
  validateSubmittedBrowserCode,
} from "./onboarding-login-helpers";

describe("normalizeSubmittedBrowserCode", () => {
  it("strips surrounding whitespace, quotes, and embedded line breaks", () => {
    expect(normalizeSubmittedBrowserCode("  abc123\r\n#def456  \n")).toBe("abc123#def456");
    expect(normalizeSubmittedBrowserCode("`abc123#def456`")).toBe("abc123#def456");
    expect(normalizeSubmittedBrowserCode('"abc123"')).toBe("abc123");
  });

  it("extracts code and state when a user pastes the full OAuth callback URL", () => {
    expect(
      normalizeSubmittedBrowserCode("https://console.anthropic.com/oauth/code/callback?code=mycode123&state=mystate456"),
    ).toBe("mycode123#mystate456");
    expect(
      normalizeSubmittedBrowserCode("https://console.anthropic.com/oauth/code/callback?code=mycode123#hashstate"),
    ).toBe("mycode123#hashstate");
    expect(
      normalizeSubmittedBrowserCode("https://console.anthropic.com/oauth/code/callback?code=onlycode"),
    ).toBe("onlycode");
  });

  it("validates normalized browser codes and returns actionable errors for invalid input", () => {
    expect(validateSubmittedBrowserCode("abc123#def456")).toBeNull();
    expect(validateSubmittedBrowserCode("  \n  ")).toContain("Paste the authorization code");
    expect(validateSubmittedBrowserCode("hello world with spaces")).toContain("doesn’t look like an authorization code");
  });
});

describe("API key helpers", () => {
  it("strips whitespace and line breaks from pasted keys", () => {
    expect(normalizeApiKeyInput("  sk-proj-abc\n123\t ")).toBe("sk-proj-abc123");
  });

  it("detects mismatched Anthropic, OpenAI, and Antigravity keys", () => {
    expect(detectMismatchedApiKeyProvider("sk-ant-api03-abcdef1234", "codex_local")).toEqual({
      targetAdapterType: "claude_local",
      detectedLabel: "Anthropic",
    });
    expect(detectMismatchedApiKeyProvider("sk-proj-abcdef123456", "claude_local")).toEqual({
      targetAdapterType: "codex_local",
      detectedLabel: "OpenAI",
    });
    expect(detectMismatchedApiKeyProvider("AIzaSyTestKey123456", "claude_local")).toEqual({
      targetAdapterType: "antigravity_runtime",
      detectedLabel: "Antigravity",
    });
    expect(detectMismatchedApiKeyProvider("sk-ant-api03-abcdef1234", "antigravity_runtime")).toEqual({
      targetAdapterType: "claude_local",
      detectedLabel: "Anthropic",
    });
    expect(detectMismatchedApiKeyProvider("AIzaSyTestKey123456", "antigravity_runtime")).toBeNull();
    expect(detectMismatchedApiKeyProvider("AIzaSyTestKey123456", "gemini_local")).toBeNull();
    expect(detectMismatchedApiKeyProvider("sk-ant-api03-abcdef1234", "claude_local")).toBeNull();
    expect(detectMismatchedApiKeyProvider("sk-proj-abcdef123456", "codex_local")).toBeNull();
    expect(detectMismatchedApiKeyProvider("sk-or-v1-abcdef123456", "claude_local")).toBeNull();
  });

  it("detects xAI keys pasted into other sources and other keys pasted into Grok", () => {
    const grok = { targetAdapterType: "grok_local", detectedLabel: "xAI" };
    expect(detectMismatchedApiKeyProvider("xai-abcdef1234567890", "claude_local")).toEqual(grok);
    expect(detectMismatchedApiKeyProvider("xai-abcdef1234567890", "codex_local")).toEqual(grok);
    expect(detectMismatchedApiKeyProvider("xai-abcdef1234567890", "antigravity_runtime")).toEqual(grok);
    expect(detectMismatchedApiKeyProvider("xai-abcdef1234567890", "grok_local")).toBeNull();
    expect(detectMismatchedApiKeyProvider("sk-ant-api03-abcdef1234", "grok_local")).toEqual({
      targetAdapterType: "claude_local",
      detectedLabel: "Anthropic",
    });
    expect(detectMismatchedApiKeyProvider("sk-proj-abcdef123456", "grok_local")).toEqual({
      targetAdapterType: "codex_local",
      detectedLabel: "OpenAI",
    });
  });

  it("returns provider API key help URLs for OpenAI, Anthropic, xAI, Gemini, and Antigravity", () => {
    expect(providerApiKeysHelp("grok_local")?.url).toBe("https://console.x.ai");
    expect(providerApiKeysHelp("codex_local")?.url).toBe("https://platform.openai.com/api-keys");
    expect(providerApiKeysHelp("claude_local")?.url).toBe("https://console.anthropic.com/settings/keys");
    expect(providerApiKeysHelp("gemini_local")?.url).toBe("https://aistudio.google.com/apikey");
    expect(providerApiKeysHelp("antigravity_runtime")?.url).toBe("https://aistudio.google.com/apikey");
    expect(providerApiKeysHelp("unknown_adapter")).toBeNull();
  });
});
