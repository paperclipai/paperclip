import { describe, expect, it } from "vitest";
import {
  DEFAULT_IDEA_GUIDANCE,
  IDEA_GUIDANCE_MAX_LENGTH,
  createIdeaSchema,
  ideaTaskDescription,
  updateIdeaGuidanceSchema,
  updateIdeaSchema,
} from "./ideas.js";

describe("ideas", () => {
  it("accepts an agent's idea and trims it", () => {
    const parsed = createIdeaSchema.parse({ kind: "workflow", title: "  Cache the build  ", why: "Builds retry often.", score: 80 });
    expect(parsed.title).toBe("Cache the build");
    expect(parsed.score).toBe(80);
  });

  it("refuses unknown kinds, out-of-range scores and extra fields", () => {
    expect(createIdeaSchema.safeParse({ kind: "nope", title: "x", why: "y" }).success).toBe(false);
    expect(createIdeaSchema.safeParse({ kind: "work", title: "x", why: "y", score: 101 }).success).toBe(false);
    expect(createIdeaSchema.safeParse({ kind: "work", title: "x", why: "y", status: "accepted" }).success).toBe(false);
  });

  it("links a task only when the idea is accepted", () => {
    const issueId = "6f1c8f0e-8a3e-4c39-9d43-1b9a1c0f2b11";
    expect(updateIdeaSchema.safeParse({ status: "accepted", issueId }).success).toBe(true);
    expect(updateIdeaSchema.safeParse({ status: "dismissed", issueId }).success).toBe(false);
    expect(updateIdeaSchema.safeParse({ status: "open" }).success).toBe(true);
  });

  it("caps the guidance length and allows an empty prompt to restore the default", () => {
    expect(updateIdeaGuidanceSchema.safeParse({ prompt: "" }).success).toBe(true);
    expect(updateIdeaGuidanceSchema.safeParse({ prompt: "x".repeat(IDEA_GUIDANCE_MAX_LENGTH + 1) }).success).toBe(false);
    expect(DEFAULT_IDEA_GUIDANCE.length).toBeLessThan(IDEA_GUIDANCE_MAX_LENGTH);
  });

  it("builds the task description from the idea and the person's comments", () => {
    expect(ideaTaskDescription({ why: "Why it matters.", impact: "Saves 2 hours a week" }, "Start with the API."))
      .toBe("Why it matters.\n\nExpected effect: Saves 2 hours a week\n\nComments: Start with the API.");
    expect(ideaTaskDescription({ why: "Only why.", impact: null })).toBe("Only why.");
  });
});
