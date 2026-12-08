import { describe, expect, it } from "vitest";
import { buildPaperclipRunPrompt } from "./paperclip-run-prompt.js";
import { createPromptContextFixture } from "./test-fixtures/prompt-context.js";

const templateData = { agent: { name: "Ada" }, context: {} };

describe("buildPaperclipRunPrompt", () => {
  it("assembles a fresh prompt in a stable section order", () => {
    const { prompt, metrics } = buildPaperclipRunPrompt({
      context: { paperclipSessionHandoffMarkdown: " Previously: did X " },
      resumedSession: false,
      templateData,
      promptTemplate: "Heartbeat for {{agent.name}}",
      bootstrapPromptTemplate: "Bootstrap {{agent.name}}",
      instructionsPrefix: "INSTRUCTIONS",
      runtimeNotes: ["NOTE-A", "NOTE-B"],
    });
    expect(prompt).toBe(
      ["INSTRUCTIONS", "Bootstrap Ada", "Previously: did X", "NOTE-A", "NOTE-B", "Heartbeat for Ada"].join("\n\n"),
    );
    expect(metrics).toMatchObject({
      promptChars: prompt.length,
      instructionsChars: "INSTRUCTIONS".length,
      bootstrapPromptChars: "Bootstrap Ada".length,
      sessionHandoffChars: "Previously: did X".length,
      runtimeNoteChars: "NOTE-ANOTE-B".length,
      heartbeatPromptChars: "Heartbeat for Ada".length,
      wakePromptChars: 0,
      taskContextChars: 0,
    });
  });

  it("skips the bootstrap template when resuming", () => {
    const { prompt, metrics } = buildPaperclipRunPrompt({
      context: {},
      resumedSession: true,
      templateData,
      promptTemplate: "Heartbeat",
      bootstrapPromptTemplate: "Bootstrap",
    });
    expect(prompt).toBe("Heartbeat");
    expect(metrics.bootstrapPromptChars).toBe(0);
  });

  it("leaves the heartbeat template out when a resumed session receives a wake prompt", () => {
    const context = createPromptContextFixture();
    const resumed = buildPaperclipRunPrompt({
      context,
      resumedSession: true,
      templateData,
      promptTemplate: "Heartbeat",
    });
    expect(resumed.metrics.wakePromptChars).toBeGreaterThan(0);
    expect(resumed.metrics.heartbeatPromptChars).toBe(0);
    expect(resumed.prompt).not.toContain("Heartbeat");

    const fresh = buildPaperclipRunPrompt({
      context,
      resumedSession: false,
      templateData,
      promptTemplate: "Heartbeat",
    });
    expect(fresh.prompt).toContain("Heartbeat");
    expect(fresh.metrics.taskContextChars).toBeGreaterThan(resumed.metrics.taskContextChars);
  });

  it("prefixes communication guidance and the fresh handoff only for a fresh session", () => {
    const context = {
      paperclipTaskCommunicationGuidance: "Explain the next step.",
      paperclipFreshSessionHandoffMarkdown: "Earlier history.",
    };
    const fresh = buildPaperclipRunPrompt({ context, resumedSession: false, templateData, promptTemplate: "Go" });
    expect(fresh.prompt).toBe("Explain the next step.\n\nEarlier history.\n\nGo");
    const resumed = buildPaperclipRunPrompt({ context, resumedSession: true, templateData, promptTemplate: "Go" });
    expect(resumed.prompt).toBe("Go");
  });
});
