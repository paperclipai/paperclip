import { describe, expect, it } from "vitest";
import { isAiConnectionCompatible } from "./ai-connections.js";

describe("GitHub Copilot CLI (local) account compatibility", () => {
  const ids = {
    connectionId: "11111111-1111-4111-8111-111111111111",
    grantId: "22222222-2222-4222-8222-222222222222",
  };

  it("accepts a GitHub token for every way an account can be bound", () => {
    expect(isAiConnectionCompatible({ provider: "github", method: "api_key" }, "copilot_local")).toBe(true);
    expect(isAiConnectionCompatible({ provider: "github", method: "api_key", mode: "responsible_user" }, "copilot_local")).toBe(true);
    expect(isAiConnectionCompatible({ provider: "github", method: "api_key", mode: "delegated", ...ids }, "copilot_local")).toBe(true);
    expect(isAiConnectionCompatible({ provider: "github", method: "api_key", mode: "shared", ...ids }, "copilot_local")).toBe(true);
  });

  it("rejects other providers and sign-in methods the Copilot CLI cannot use", () => {
    for (const provider of ["anthropic", "openai", "google", "openrouter", "xai"] as const) {
      expect(isAiConnectionCompatible({ provider, method: "api_key" }, "copilot_local")).toBe(false);
      expect(isAiConnectionCompatible({ provider, method: "api_key", mode: "responsible_user" }, "copilot_local")).toBe(false);
    }
    expect(isAiConnectionCompatible({ provider: "github", method: "subscription" }, "copilot_local")).toBe(false);
  });

  it("keeps GitHub tokens off adapters that never read COPILOT_GITHUB_TOKEN", () => {
    expect(isAiConnectionCompatible({ provider: "github", method: "api_key" }, "kimi_local")).toBe(false);
    expect(isAiConnectionCompatible({ provider: "github", method: "api_key", mode: "delegated", ...ids }, "kimi_local")).toBe(false);
  });
});
