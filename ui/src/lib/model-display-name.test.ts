import { describe, expect, it } from "vitest";
import { modelDisplayLabel, modelDisplayName } from "./model-display-name";

describe("modelDisplayName", () => {
  it.each([
    ["anthropic/claude-fable-5", { name: "Claude Fable 5" }],
    ["claude-fable-5-2", { name: "Claude Fable 5.2" }],
    ["openai/astra-6.2", { name: "OpenAI Astra 6.2" }],
    ["openai/gpt-5.2-codex", { name: "OpenAI GPT 5.2 Codex" }],
    ["amazon-bedrock/anthropic.claude-fable-5-2", { name: "Claude Fable 5.2", via: "Amazon Bedrock" }],
    ["amazon-bedrock/anthropic.claude-haiku-4-5-20251001-v1:0", { name: "Claude Haiku 4.5", via: "Amazon Bedrock" }],
    ["amazon-bedrock/us.anthropic.claude-fable-5-1", { name: "Claude Fable 5.1", via: "Amazon Bedrock" }],
    ["amazon-bedrock/amazon.nova-2-lite-v1:0", { name: "Amazon Nova 2 Lite", via: "Amazon Bedrock" }],
    ["openrouter/openai/terra-6.1", { name: "OpenAI Terra 6.1", via: "OpenRouter" }],
    ["google/gemini-3-pro-preview", { name: "Gemini 3 Pro Preview" }],
    ["paperclip/default", { name: "Paperclip Default" }],
  ])("names %s", (id, expected) => {
    expect(modelDisplayName(id)).toEqual(expected);
  });

  it("joins the name and the serving service into one line", () => {
    expect(modelDisplayLabel("amazon-bedrock/anthropic.claude-fable-5")).toBe("Claude Fable 5 · Amazon Bedrock");
    expect(modelDisplayLabel("openai/astra-6.2")).toBe("OpenAI Astra 6.2");
  });
});
