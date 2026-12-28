import { expect, it } from "vitest";
import { GROK_BOT_AGENT_TOOL_GUIDANCE } from "@paperclipai/shared";
import { buildGrokRoutinePrompt, GROK_BOT_REFRESH_TOOLS_PROMPT } from "./grok-bot-setup-prompt";

it("updates the saved routine to use the current offer and completion contract", () => {
  const prompt = buildGrokRoutinePrompt("binding-fixture", "Grok fixture");

  expect(prompt).toContain('require bindingId "binding-fixture"');
  expect(prompt).toContain("set includeAssignment to true");
  expect(prompt).toContain("Stop if offerAvailable is false");
  expect(prompt).toContain("On older servers");
  expect(prompt).toContain("compact direct chat offer explicitly supports paperclip_grok_accept_and_reply");
  expect(prompt).toContain("Otherwise use paperclip_grok_accept before working");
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
  expect(prompt).toContain(`${GROK_BOT_AGENT_TOOL_GUIDANCE}\n\nWhen the accepted receipt for a verified direct chat supplies both feedback and completionInstructions, follow those for a self-contained reply in place of the separate inbox and finish steps.`);
  expect(prompt).toContain("Use the usual steps above for other work and receipts without both fields.");
});

it("routes idle requests directly and reserves Runner intake for delegated execution", () => {
  const prompt = buildGrokRoutinePrompt("binding-fixture", "Grok fixture");

  expect(prompt).toContain("paperclip_grok_get_task");
  expect(prompt).toContain("paperclip_grok_create_task");
  expect(prompt).toContain("paperclip_grok_comment_task");
  expect(prompt).toContain("paperclip_grok_update_task");
  expect(prompt).not.toContain("When I ask you to track new work in Paperclip while idle");
  expect(prompt).toContain("paperclip_grok_request_turn");
});

it("checks the saved tools before requesting a single refresh and keeps discovery read-only", () => {
  const prompt = GROK_BOT_REFRESH_TOOLS_PROMPT;

  expect(prompt).toMatch(/paperclip_grok_get_task.*paperclip_grok_create_task.*status.*backlog.*todo.*If any tool or status option is missing or cannot be confirmed.*all installed MCP servers.*RestartMcpServers once/s);
  expect(prompt).toContain("existing Paperclip connection");
  expect(prompt).toContain("paperclip_grok_search_tasks");
  expect(prompt).toContain("paperclip_grok_create_task");
  expect(prompt).toContain("paperclip_grok_comment_task");
  expect(prompt).toContain("paperclip_grok_update_task");
  expect(prompt).toMatch(/Do not call any task tool.*paperclip_grok_request_turn.*assignment.*tool from another app/s);
  expect(prompt).toContain("use those direct tools by default");
});
