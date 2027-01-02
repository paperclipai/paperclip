import { describe, expect, it } from "vitest";
import {
  STANDING_WAKE_GUIDANCE,
  withoutStandingWakeGuidance,
} from "@paperclipai/adapter-utils/standing-wake-guidance";
import { buildPaperclipTaskMarkdown } from "../services/heartbeat/task-markdown.js";

describe("standing wake guidance in task context", () => {
  it("matches the task context text word for word", () => {
    const issue = { id: "issue-1", identifier: "PAP-1", title: "Fix the thing", status: "todo", priority: "medium" };
    const markdown = buildPaperclipTaskMarkdown(
      { issue, ancestors: [], wakeComment: null } as unknown as Parameters<typeof buildPaperclipTaskMarkdown>[0],
    )!;
    const stripped = withoutStandingWakeGuidance(markdown);
    for (const block of STANDING_WAKE_GUIDANCE.filter((entry) => entry.section.includes("Paperclip task context"))) {
      expect(markdown).toContain(block.lines.join("\n"));
      for (const line of block.lines) expect(stripped).not.toContain(line);
    }
    expect(stripped.startsWith("Paperclip task context:")).toBe(true);
    expect(stripped).toContain("Fix the thing");
  });
});
