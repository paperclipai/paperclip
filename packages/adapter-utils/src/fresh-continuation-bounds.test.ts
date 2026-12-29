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
