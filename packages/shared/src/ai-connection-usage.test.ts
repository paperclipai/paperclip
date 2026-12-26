import { describe, expect, it } from "vitest";
import { supportsAiConnectionUsage } from "./ai-connection-usage.js";

describe("supportsAiConnectionUsage", () => {
  it("supports direct Google subscription connections and rejects API key or routed subscription connections", () => {
    expect(supportsAiConnectionUsage("google", "subscription")).toBe(true);
    expect(supportsAiConnectionUsage("google", "api_key")).toBe(false);
    expect(supportsAiConnectionUsage("google", "subscription", { kind: "boundless" })).toBe(false);
    expect(supportsAiConnectionUsage("google", "api_key", { kind: "boundless" })).toBe(true);
  });

  it("preserves existing provider support rules", () => {
    expect(supportsAiConnectionUsage("openai", "subscription")).toBe(true);
    expect(supportsAiConnectionUsage("anthropic", "subscription")).toBe(true);
    expect(supportsAiConnectionUsage("xai", "subscription")).toBe(true);
    expect(supportsAiConnectionUsage("github", "subscription")).toBe(false);
    expect(supportsAiConnectionUsage("openrouter", "api_key")).toBe(true);
  });
});
