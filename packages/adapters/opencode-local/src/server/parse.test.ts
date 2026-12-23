import { describe, expect, it } from "vitest";
import { parseOpenCodeJsonl, isOpenCodeUnknownSessionError } from "./parse.js";

describe("parseOpenCodeJsonl", () => {
  it("parses assistant text, usage, cost, and errors", () => {
    const stdout = [
      JSON.stringify({
        type: "text",
        sessionID: "session_123",
        part: { text: "Hello from OpenCode" },
      }),
      JSON.stringify({
        type: "step_finish",
        sessionID: "session_123",
        part: {
          reason: "done",
          cost: 0.0025,
          tokens: {
            input: 120,
            output: 40,
            reasoning: 10,
            cache: { read: 20, write: 0 },
          },
        },
      }),
      JSON.stringify({
        type: "error",
        sessionID: "session_123",
        error: { message: "model unavailable" },
      }),
    ].join("\n");

    const parsed = parseOpenCodeJsonl(stdout);
    expect(parsed.sessionId).toBe("session_123");
    expect(parsed.summary).toBe("Hello from OpenCode");
    expect(parsed.usage).toEqual({
      inputTokens: 120,
      cachedInputTokens: 20,
      outputTokens: 50,
    });
    expect(parsed.costUsd).toBeCloseTo(0.0025, 6);
    expect(parsed.errorMessage).toContain("model unavailable");
    expect(parsed.toolErrors).toEqual([]);
  });

  it("keeps failed tool calls separate from fatal run errors", () => {
    const stdout = [
      JSON.stringify({
        type: "tool_use",
        sessionID: "session_123",
        part: {
          state: {
            status: "error",
            error: "File not found: e2b-adapter-result.txt",
          },
        },
      }),
      JSON.stringify({
        type: "text",
        sessionID: "session_123",
        part: { text: "Recovered and completed the task" },
      }),
    ].join("\n");

    const parsed = parseOpenCodeJsonl(stdout);
    expect(parsed.sessionId).toBe("session_123");
    expect(parsed.summary).toBe("Recovered and completed the task");
    expect(parsed.errorMessage).toBeNull();
    expect(parsed.toolErrors).toEqual(["File not found: e2b-adapter-result.txt"]);
  });

  it("marks only the text of the message that finished with stop as the final response", () => {
    const event = (type: string, part: Record<string, unknown>) => JSON.stringify({ type, sessionID: "s", part });
    const stdout = [
      event("text", { messageID: "msg_1", text: "I'll fetch the task list first." }),
      event("tool_use", { messageID: "msg_1", state: { status: "completed" } }),
      event("step_finish", { messageID: "msg_1", reason: "tool-calls" }),
      event("text", { messageID: "msg_2", text: "Here is what I found." }),
      event("text", { messageID: "msg_2", text: "Two tasks are stale." }),
      event("step_finish", { messageID: "msg_2", reason: "stop" }),
    ].join("\n");

    const parsed = parseOpenCodeJsonl(stdout);
    expect(parsed.summary).toBe("I'll fetch the task list first.\n\nHere is what I found.\n\nTwo tasks are stale.");
    expect(parsed.finalResponseText).toBe("Here is what I found.\n\nTwo tasks are stale.");

    const progressOnly = [
      event("text", { messageID: "msg_1", text: "I'll fetch the task list first." }),
      event("step_finish", { messageID: "msg_1", reason: "tool-calls" }),
    ].join("\n");
    expect(parseOpenCodeJsonl(progressOnly).finalResponseText).toBeNull();

    const unmatched = [
      event("text", { messageID: "msg_1", text: "I'll fetch the task list first." }),
      event("step_finish", { messageID: "msg_2", reason: "stop" }),
    ].join("\n");
    expect(parseOpenCodeJsonl(unmatched).finalResponseText).toBeNull();
  });

  it("detects unknown session errors", () => {
    expect(isOpenCodeUnknownSessionError("Session not found: s_123", "")).toBe(true);
    expect(isOpenCodeUnknownSessionError("", "unknown session id")).toBe(true);
    expect(isOpenCodeUnknownSessionError("all good", "")).toBe(false);
  });

  it("ignores tool output but keeps error events when checking for a lost session", () => {
    const toolOutput = JSON.stringify({
      type: "tool_use",
      part: { type: "tool", tool: "read", state: { status: "completed", output: "Session not found: s_123" } },
    });
    const errorEvent = JSON.stringify({ type: "error", error: { name: "NotFoundError", data: { message: "gone" } } });
    expect(isOpenCodeUnknownSessionError(toolOutput, "")).toBe(false);
    expect(isOpenCodeUnknownSessionError(`${toolOutput}\n${errorEvent}`, "")).toBe(true);
  });
});

describe("OpenCode price availability", () => {
  it("distinguishes missing cost from reported zero and counts cache writes", () => {
    const event = { type: "step_finish", part: { tokens: { input: 10, output: 3, cache: { read: 100, write: 20 } } } };
    expect(parseOpenCodeJsonl(JSON.stringify(event))).toMatchObject({ costUsd: null, usage: { inputTokens: 30, cachedInputTokens: 100, outputTokens: 3 } });
    expect(parseOpenCodeJsonl(JSON.stringify({ ...event, part: { ...event.part, cost: 0 } })).costUsd).toBe(0);
    expect(parseOpenCodeJsonl([event, { ...event, part: { ...event.part, cost: 1 } }].map((row) => JSON.stringify(row)).join("\n")).costUsd).toBeNull();
  });
});

describe("OpenCode reported usage completeness", () => {
  it.each([undefined, {}, { input: 1 }, { input: -1, output: 2 }, { input: 1, output: 0.5 }, { input: 1, output: 2, cache: { read: -1 } }, { input: 1, output: 2, cache: { read: null } }, { input: 1, output: 2, reasoning: null }])("preserves unknown usage for incomplete counters %j", tokens => {
    expect(parseOpenCodeJsonl(JSON.stringify({ type: "step_finish", part: { tokens } }))).toMatchObject({ usageReported: false, usageComplete: false, costUsd: null });
  });
  it("accepts explicit zeros but keeps a later missing step incomplete", () => {
    const line = JSON.stringify({ type: "step_finish", part: { tokens: { input: 0, output: 0 } } });
    expect(parseOpenCodeJsonl(line)).toMatchObject({ usageReported: true, usageComplete: true, usage: { inputTokens: 0, outputTokens: 0 }, costUsd: null });
    expect(parseOpenCodeJsonl(line + '\n' + JSON.stringify({ type: "step_finish" }))).toMatchObject({ usageReported: true, usageComplete: false });
  });
});
