import { describe, expect, it } from "vitest";
import { FAST_RESPONSE_AGENT_GUIDANCE } from "@paperclipai/shared";
import { joinPromptSections, selectPaperclipPromptSections } from "./server-utils.js";
import {
  STANDING_WAKE_GUIDANCE,
  renderStandingWakeGuidance,
  withoutStandingWakeGuidance,
} from "./standing-wake-guidance.js";
import { createPromptContextFixture } from "./test-fixtures/prompt-context.js";

describe("standing wake guidance", () => {
  it("moves the fixed wake text to the system block and keeps every per-run field", () => {
    const fixture = createPromptContextFixture();
    const context = { ...fixture, paperclipWake: { ...fixture.paperclipWake, checkedOutByHarness: true } };
    const { wakePrompt } = selectPaperclipPromptSections(context, { includeCommunicationGuidance: false });
    const prompt = joinPromptSections([FAST_RESPONSE_AGENT_GUIDANCE, wakePrompt]);
    const stripped = withoutStandingWakeGuidance(prompt);
    const system = renderStandingWakeGuidance();

    const wakeBlocks = STANDING_WAKE_GUIDANCE.filter((block) => !block.section.includes("Paperclip task context"));
    for (const block of wakeBlocks) {
      expect(prompt).toContain(block.lines.join("\n"));
      for (const line of block.lines) expect(stripped).not.toContain(line);
    }
    for (const block of STANDING_WAKE_GUIDANCE) expect(system).toContain(block.lines.join("\n"));

    const removed = new Set(wakeBlocks.flatMap((block) => block.lines));
    const kept = prompt.split("\n").filter((line) => line.trim() && !removed.has(line));
    expect(stripped.split("\n").filter((line) => line.trim())).toEqual(kept);
    expect(stripped).toContain("## Paperclip Wake Payload");
    expect(stripped).toContain("### Untrusted continuation evidence");
    expect(stripped).toContain("- checkout: already claimed by the harness for this run");
    expect(stripped).not.toMatch(/\n\n\n/);
  });

  it("keeps a fixed line that a user quotes inside fenced text", () => {
    const line = "Use this task context as the current assignment.";
    const prompt = ["Comment:", "```text", line, "```", "", line].join("\n");
    expect(withoutStandingWakeGuidance(prompt)).toBe(["Comment:", "```text", line, "```"].join("\n"));
  });

  it.each([
    ["an indented fence", "   ```text", "   ```"],
    ["a closing fence longer than the opener", "```text", "`````"],
    ["an indented tilde fence", "  ~~~", "~~~~"],
  ])("keeps a quoted fixed line inside %s and drops the one after it", (_name, open, close) => {
    const line = "Use this task context as the current assignment.";
    const prompt = ["Comment:", open, line, close, "", line, "End"].join("\n");
    expect(withoutStandingWakeGuidance(prompt)).toBe(["Comment:", open, line, close, "", "End"].join("\n"));
  });

  it("does not close a fence on a shorter or deeper-indented marker", () => {
    const line = "Use this task context as the current assignment.";
    const prompt = ["````text", "```", line, "    ````", line, "````"].join("\n");
    expect(withoutStandingWakeGuidance(prompt)).toBe(prompt);
  });
});
