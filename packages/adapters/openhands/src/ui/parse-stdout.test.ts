import { describe, expect, it } from "vitest";
import { projectEvent } from "../server/events.js";
import { parseOpenHandsStdoutLine } from "./parse-stdout.js";

const ts = "2026-06-01T00:00:00.000Z";

function line(event: Record<string, unknown>): string {
  return `[openhands:event] ${JSON.stringify(event)}`;
}

describe("parseOpenHandsStdoutLine", () => {
  it("maps projected SDK events to transcript entries", () => {
    const action = projectEvent({
      id: "a1",
      kind: "ActionEvent",
      source: "agent",
      timestamp: ts,
      tool_name: "terminal",
      tool_call_id: "call-1",
      reasoning_content: "Look around first.",
      thought: [{ type: "text", text: "" }],
      action: { kind: "TerminalAction", command: "ls" },
      summary: "list files",
    });
    expect(parseOpenHandsStdoutLine(line(action), ts)).toEqual([
      { kind: "thinking", ts, text: "Look around first." },
      { kind: "tool_call", ts, name: "terminal", input: { kind: "TerminalAction", command: "ls" }, toolUseId: "call-1" },
    ]);

    const observation = projectEvent({
      id: "o1",
      kind: "ObservationEvent",
      source: "environment",
      timestamp: ts,
      tool_name: "terminal",
      tool_call_id: "call-1",
      observation: { is_error: true, content: [{ type: "text", text: "command not found" }] },
    });
    expect(parseOpenHandsStdoutLine(line(observation), ts)).toEqual([
      { kind: "tool_result", ts, toolUseId: "call-1", toolName: "terminal", content: "command not found", isError: true },
    ]);

    const message = projectEvent({
      id: "m1",
      kind: "MessageEvent",
      source: "agent",
      timestamp: ts,
      llm_message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
    });
    expect(parseOpenHandsStdoutLine(line(message), ts)).toEqual([{ kind: "assistant", ts, text: "Done." }]);
  });

  it("maps adapter init and result lines", () => {
    expect(parseOpenHandsStdoutLine(line({ kind: "PaperclipInit", conversationId: "c1", model: "openai/gpt-5" }), ts)).toEqual([
      { kind: "init", ts, model: "openai/gpt-5", sessionId: "c1" },
    ]);
    const [result] = parseOpenHandsStdoutLine(
      line({ kind: "PaperclipResult", status: "stuck", text: "", inputTokens: 3, outputTokens: 2, cachedTokens: 1, costUsd: 0.5 }),
      ts,
    );
    expect(result).toMatchObject({ kind: "result", subtype: "stuck", isError: true, inputTokens: 3, costUsd: 0.5 });
  });

  it("keeps plain adapter log lines and bounds large text", () => {
    expect(parseOpenHandsStdoutLine("[openhands] note", ts)).toEqual([{ kind: "stdout", ts, text: "[openhands] note" }]);
    const projected = projectEvent({
      id: "o2",
      kind: "ObservationEvent",
      source: "environment",
      observation: { content: [{ type: "text", text: "x".repeat(10_000) }] },
    });
    expect(String(projected.text).length).toBeLessThan(4_100);
  });
});
