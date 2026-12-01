import { describe, expect, it } from "vitest";
import { AI_CONNECTION_CAPABILITIES, isAiConnectionCompatible } from "./ai-connections.js";

describe("OpenCode AI connection compatibility", () => {
  const sharedGoogle = {
    provider: "google" as const,
    method: "api_key" as const,
    mode: "shared" as const,
    connectionId: "11111111-1111-4111-8111-111111111111",
    grantId: "22222222-2222-4222-8222-222222222222",
  };

  it("includes opencode_local in Google api_key adapters", () => {
    expect(AI_CONNECTION_CAPABILITIES.google.methods.api_key?.adapters).toContain("opencode_local");
  });

  it("accepts Google API key connections for OpenCode Google models", () => {
    expect(isAiConnectionCompatible({ provider: "google", method: "api_key" }, "opencode_local", "google/gemini-2.5-flash-lite")).toBe(true);
    expect(isAiConnectionCompatible({ provider: "google", method: "api_key", mode: "responsible_user" }, "opencode_local", "google/gemini-2.5-flash-lite")).toBe(true);
    expect(isAiConnectionCompatible(sharedGoogle, "opencode_local", "google/gemini-2.5-flash-lite")).toBe(true);
    expect(isAiConnectionCompatible({ provider: "google", method: "api_key", mode: "responsible_user" }, "paperclip_runner", "google/gemini-2.5-flash-lite", "opencode")).toBe(true);
  });

  it("preserves OpenRouter API key compatibility for OpenCode OpenRouter models", () => {
    expect(isAiConnectionCompatible({ provider: "openrouter", method: "api_key" }, "opencode_local", "openrouter/anthropic/claude-sonnet-4.6")).toBe(true);
    expect(isAiConnectionCompatible({ provider: "openrouter", method: "api_key", mode: "responsible_user" }, "opencode_local", "openrouter/anthropic/claude-sonnet-4.6")).toBe(true);
  });

  it("rejects mismatched provider/model combinations and Google subscriptions on OpenCode", () => {
    expect(isAiConnectionCompatible({ provider: "google", method: "api_key" }, "opencode_local", "openrouter/anthropic/claude-sonnet-4.6")).toBe(false);
    expect(isAiConnectionCompatible(sharedGoogle, "opencode_local", "openrouter/anthropic/claude-sonnet-4.6")).toBe(false);
    expect(isAiConnectionCompatible({ provider: "openrouter", method: "api_key" }, "opencode_local", "google/gemini-2.5-flash-lite")).toBe(false);
    expect(isAiConnectionCompatible({ provider: "openrouter", method: "api_key" }, "opencode_local", "anthropic/model")).toBe(false);
    expect(isAiConnectionCompatible({ provider: "google", method: "subscription" }, "opencode_local", "google/gemini-2.5-flash-lite")).toBe(false);
  });
});
