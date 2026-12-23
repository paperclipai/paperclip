import { expect, it } from "vitest";
import { buildGrokRoutinePrompt } from "./grok-bot-setup-prompt";

it("updates the saved routine to use the current offer and completion contract", () => {
  const prompt = buildGrokRoutinePrompt("binding-fixture", "Grok fixture");

  expect(prompt).toContain('require bindingId "binding-fixture"');
  expect(prompt).toContain("set includeAssignment to true");
  expect(prompt).toContain("Stop if offerAvailable is false");
  expect(prompt).toContain("On older servers");
  expect(prompt).toContain("paperclip_grok_accept before working");
  expect(prompt).toContain("Use the current assignment’s completionInstructions, even if older routine wording differs.");
  expect(prompt).not.toContain("then pass that same report to paperclip_grok_finish");
});

it("gives the existing Bot a bounded inbox check and a separate receipt path", () => {
  const prompt = buildGrokRoutinePrompt("binding-fixture", "Grok fixture");

  expect(prompt).toContain("For a short self-contained reply, check paperclip_grok_inbox once just before reporting.");
  expect(prompt).toContain("Continue paging only when the page contains 50 items and nextCursor advances.");
  expect(prompt).toContain("unread follow_up for this assignment");
  expect(prompt).toContain("poll paperclip_grok_operation_status with the same assignmentId and requestId");
  expect(prompt).toContain('For kind "authority_revoked", stop Paperclip work');
});
