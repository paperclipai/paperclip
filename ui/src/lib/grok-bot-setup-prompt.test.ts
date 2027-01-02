import { expect, it } from "vitest";
import { buildGrokAccessPrompt, buildGrokRoutinePrompt, GROK_BOT_REFRESH_TOOLS_PROMPT } from "./grok-bot-setup-prompt";

it.each(["Night Shift", "Grok".padEnd(100, "x")])("keeps the renewal instruction visible in Grok Activity (case %#)", botName => {
  const observedParagraphCutoff = 512;
  const prompt = buildGrokRoutinePrompt("819a59d5-c7b1-4ec3-8100-dbfd2e72799e", botName);

  expect(prompt).toContain("renew before expiry");
  for (const paragraph of prompt.split("\n\n")) {
    expect(paragraph.length).toBeLessThan(observedParagraphCutoff);
  }
});

it("acknowledges a scoped wake before reading or working on any offer", () => {
  const prompt = buildGrokRoutinePrompt("binding-fixture", "Grok fixture");

  expect(prompt).toContain('require schema "paperclip.external_bot_wake.v1" and bindingId "binding-fixture"');
  expect(prompt).toMatch(/paperclip_grok_ack_wake.*correlationId, bindingId and bindingGeneration.*paperclip_grok_read/s);
  expect(prompt).toMatch(/"verify", echo challenge and stop.*"authority_revoked", check the inbox.*submit no late results/);
  expect(prompt).toMatch(/includeAssignment to true.*offerAvailable is false.*only assignmentId.*neither offer field/s);
  expect(prompt).toMatch(/completionInstructions.*directChatReply.*paperclip_grok_accept_and_reply/s);
});

it("uses inline feedback before falling back to history and checks receipts only when needed", () => {
  const prompt = buildGrokRoutinePrompt("binding-fixture", "Grok fixture");

  expect(prompt).toMatch(/inline correction.*missing feedback.*get_task_history once/);
  expect(prompt).toMatch(/nextCursor.*arguments\.feedbackCursor.*feedbackReceipt.*Remove feedbackCursor/);
  expect(prompt).toMatch(/paperclip_grok_operation_status only for pending operations or lost responses.*original request IDs/);
  expect(prompt).toMatch(/leaves feedback checks to you.*paperclip_grok_inbox.*50 items and nextCursor advances/);
});

it("keeps idle task and managed intake guidance in connection setup", () => {
  const routinePrompt = buildGrokRoutinePrompt("binding-fixture", "Grok fixture");
  const accessPrompt = buildGrokAccessPrompt("https://example.test/mcp/runner", "Grok fixture");

  for (const tool of ["get_task", "create_task", "comment_task", "update_task"]) {
    expect(accessPrompt).toContain(`paperclip_grok_${tool}`);
    expect(routinePrompt).not.toContain(`paperclip_grok_${tool}`);
  }
  expect(accessPrompt).toMatch(/paperclip_grok_request_turn.*stable UUID.*already assigned.*paperclip_grok_request_work/);
  expect(accessPrompt).toMatch(/retryAfterMs before each check.*pickupCall unchanged.*receiptOnly: true.*original task and request IDs/);
  expect(accessPrompt).toContain("Do not send the intake prompt again.");
  expect(accessPrompt).toMatch(/schema lacks receiptOnly.*paperclip_grok_inbox only for an assignment whose runId exactly matches the receipt's runId/);
  expect(accessPrompt).toContain("If this fallback is needed and the receipt has no runId, share taskUrl and stop.");
  expect(accessPrompt).toMatch(/Stop checking when an offer or terminal admission receipt arrives.*Count pickup and inbox checks together.*five checks.*forbid status checks.*share taskUrl.*stop/);
  expect(accessPrompt).toMatch(/returned offer.*assignment\.id.*Accept only if it is still offered.*this conversation.*without waiting for a routine wake/);
  expect(routinePrompt).not.toContain("paperclip_grok_request_turn");
  expect(routinePrompt).not.toContain("paperclip_grok_request_work");
});

it("checks the saved tools before requesting a single refresh and keeps discovery read-only", () => {
  const [discovery, refresh, safety] = GROK_BOT_REFRESH_TOOLS_PROMPT.split("\n\n");

  for (const tool of ["get_task", "search_tasks", "create_task", "comment_task", "update_task", "request_work"]) {
    expect(discovery).toContain(`paperclip_grok_${tool}`);
  }
  expect(discovery).toContain("existing Paperclip connection");
  expect(discovery).toContain('paperclip_grok_create_task accepts both "backlog" and "todo" for status');
  expect(discovery).toContain("paperclip_grok_get_task accepts includeAttachments: true");
  expect(discovery).toContain("paperclip_grok_request_work accepts receiptOnly: true");
  expect(refresh).toMatch(/all checks pass.*skip the restart.*missing or cannot be confirmed.*all installed MCP servers/);
  expect(refresh).toContain("The restart may affect other Bots.");
  expect(refresh).toMatch(/other work is active on any affected connection or Bot.*cannot confirm the restart scope or that every affected connection and Bot is idle.*stop.*RestartMcpServers once/);
  expect(refresh.split("Then recheck")[1]).toMatch(/all listed tools.*status options.*includeAttachments: true.*receiptOnly: true.*existing Paperclip connection/);
  expect(safety).toMatch(/Do not call any task tool.*paperclip_grok_request_turn.*assignment.*tool from another app/);
  expect(safety).toContain("Do not revoke access, re-pair");
  expect(safety).toContain("use those direct tools by default");
});
