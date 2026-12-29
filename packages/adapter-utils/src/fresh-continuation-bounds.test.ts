import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import { renderPaperclipWakePrompt } from "./server-utils.js";
import { createPromptContextFixture } from "./test-fixtures/prompt-context.js";

function fixture(body = "x".repeat(800)) {
  const wake = createPromptContextFixture().paperclipWake;
  const message = wake.executionContinuation.messages[0]!;
  const messages: ExecutionContinuationEnvelope["messages"] = Array.from({ length: 600 }, (_, index) => ({
    ...message, id: `comment-${index}`, authorType: "agent", body: `${index}: ${body}`,
  }));
  messages[10] = { ...messages[10]!, body: `WAKE REQUEST ${body}` };
  messages[100] = { ...messages[100]!, authorType: "user", body: `LATEST HUMAN REQUEST ${body}` };
  // A run-authored comment with user attribution must not displace human direction.
  messages[599] = { ...messages[599]!, authorType: "user", createdByRunId: "run-1" };
  return { ...wake, comments: [messages[10]!], executionContinuation: {
    ...wake.executionContinuation, originCommentIds: ["comment-10"], messages,
    resumeDelta: { baseRunId: "prior-run", messages: messages.slice(-2) },
    coverage: { kind: "full_task_history", throughCommentId: "comment-599", summaryThroughCommentId: null },
  } };
}

function section(prompt: string) {
  return prompt.split("## Current request and continuation context")[1]!.split("### Untrusted continuation evidence")[0]!;
}

describe("fresh task history rendering", () => {
  it("bounds 600 messages and keeps the wake and latest human request without changing the server envelope", () => {
    const wake = fixture();
    const before = structuredClone(wake.executionContinuation);
    const prompt = renderPaperclipWakePrompt(wake);
    const history = section(prompt);
    expect(Buffer.byteLength(history)).toBeLessThan(60_000);
    expect(history).toContain("WAKE REQUEST");
    expect(history).toContain("LATEST HUMAN REQUEST");
    expect(history).toContain('"id":"comment-599"');
    expect(history).not.toContain('"id":"comment-0"');
    expect(history).toContain('"kind":"bounded_task_history"');
    expect(history).toContain("omittedMessageCount");
    expect(history).toContain("lastOmittedCommentId");
    expect(history).toContain("GET /api/issues/issue-1/comments");
    expect(history).not.toContain("History is complete");
    expect(wake.executionContinuation).toEqual(before);
  });

  it("counts UTF-8 and renderer escaping and marks oversized required bodies", () => {
    const prompt = renderPaperclipWakePrompt(fixture("<😀>`".repeat(3_000)));
    const history = section(prompt);
    expect(Buffer.byteLength(prompt)).toBeLessThan(65_000);
    expect(Buffer.byteLength(history)).toBeLessThan(60_000);
    expect(history).toContain("LATEST HUMAN REQUEST");
    expect(history).toContain("WAKE REQUEST");
    expect(history).toContain("bodyTruncated");
  });

  it("bounds fencing and a carried origin list while retaining human direction", () => {
    const wake = fixture("`".repeat(60_000));
    const prompt = renderPaperclipWakePrompt(wake);
    expect(Buffer.byteLength(prompt)).toBeLessThan(65_000);
    const manyOrigins = fixture();
    manyOrigins.executionContinuation.originCommentIds = manyOrigins.executionContinuation.messages.map(({ id }) => id);
    const history = section(renderPaperclipWakePrompt(manyOrigins));
    expect(Buffer.byteLength(history)).toBeLessThan(60_000);
    expect(history).toContain("LATEST HUMAN REQUEST");
    expect(history).toContain("WAKE REQUEST");
  });

  it("bounds a fresh comment wake even when it already carries a bounded summary", () => {
    // Shape replayed from a fresh production comment wake: full coverage, a
    // bounded summary and two pending comments. Content remains synthetic.
    const base = fixture();
    const messages = base.executionContinuation.messages.slice(0, 583);
    messages[100] = { ...messages[100]!, authorType: "agent", body: "Older agent comment" };
    messages[576] = { ...messages[576]!, authorType: "user", body: "LATEST LIVE HUMAN REQUEST " + "h".repeat(1_006) };
    const pending = [580, 581].map((index) => ({ ...messages[index]!, body: `PENDING COMMENT ${index} ` + "p".repeat(800) }));
    for (let index = 0; index < pending.length; index++) messages[580 + index] = pending[index]!;
    const summary = "s".repeat(2_406);
    const wake = { ...base, reason: "issue_commented", comments: pending,
      commentIds: pending.map(({ id }) => id), latestCommentId: pending[1]!.id,
      commentWindow: { requestedCount: 2, includedCount: 2, missingCount: 0 },
      continuationSummary: { body: summary, bodyTruncated: false },
      executionContinuation: { ...base.executionContinuation, messages, completedWork: summary,
        originCommentIds: pending.map(({ id }) => id),
        coverage: { ...base.executionContinuation.coverage, throughCommentId: "comment-582" } },
    };
    const prompt = renderPaperclipWakePrompt(wake);
    const history = section(prompt);
    expect(Buffer.byteLength(history)).toBeLessThan(60_000);
    expect(history).toContain("LATEST LIVE HUMAN REQUEST");
    expect(history).toContain("PENDING COMMENT 580");
    expect(history).toContain("PENDING COMMENT 581");
    expect(history).not.toContain("History is complete");
    expect(wake.executionContinuation.coverage.kind).toBe("full_task_history");
    expect(wake.executionContinuation.messages).toHaveLength(583);
  });

  it("reserves large required metadata before sharing body space", () => {
    const wake = fixture();
    wake.executionContinuation.originCommentIds = wake.executionContinuation.messages.map(({ id }) => id);
    const withPageContext = { ...wake.executionContinuation.messages[100]!,
      pageContext: { kind: "task" as const, kindLabel: "Task", entityTitle: "t".repeat(2_000),
        pageUrl: "/issues/issue-1", params: [], trust: "untrusted_ui_context" as const } };
    wake.executionContinuation.messages[100] = withPageContext;
    const history = section(renderPaperclipWakePrompt(wake));
    expect(Buffer.byteLength(history)).toBeLessThan(60_000);
    expect(history).toContain("LATEST HUMAN REQUEST");
    expect(history).toContain("WAKE REQUEST");
    expect(history).toContain('"pageContext":');
  });

  it("keeps complete accepted external-chat requests when history clips them", () => {
    const base = fixture("x".repeat(50_000));
    const request = { ...base.executionContinuation.messages[100]!, bodyTruncated: false };
    const wake = { ...base, reason: "External chat message received", externalChatProvider: "github",
      checkedOutByHarness: true, comments: [request], commentIds: [request.id], latestCommentId: request.id,
      commentWindow: { requestedCount: 1, includedCount: 1, missingCount: 0 }, fallbackFetchNeeded: false };
    const prompt = renderPaperclipWakePrompt(wake);
    expect(prompt).toContain("Make zero Paperclip API calls");
    expect(prompt).toContain(request.body);
    expect(section(prompt)).toContain('"bodyTruncated":true');
  });

  it("leaves small fresh histories and resume deltas intact", () => {
    const wake = createPromptContextFixture().paperclipWake;
    const fresh = section(renderPaperclipWakePrompt(wake));
    expect(fresh).toContain('"kind":"full_task_history"');
    expect(fresh).toContain("History is complete");
    const resumed = section(renderPaperclipWakePrompt(fixture(), { resumedSession: true }));
    expect(resumed).toContain('"kind":"task_history_delta"');
    expect(resumed).toContain('"id":"comment-598"');
    expect(resumed).not.toContain("LATEST HUMAN REQUEST");
  });
});
