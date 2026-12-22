import { describe, expect, it } from "vitest";
import { parseOpenHandsStdoutLine } from "./parse-stdout";

const ts = "2026-06-01T00:00:00.000Z";

function line(event: Record<string, unknown>): string {
  return `[openhands:event] ${JSON.stringify(event)}`;
}

describe("parseOpenHandsStdoutLine", () => {
  it("maps projected SDK events to transcript entries", () => {
    const action = {
      id: "a1",
      kind: "ActionEvent",
      source: "agent",
      timestamp: ts,
      toolName: "terminal",
      toolCallId: "call-1",
      summary: "list files",
      reasoning: "Look around first.",
      action: { kind: "TerminalAction", command: "ls" },
    };
    expect(parseOpenHandsStdoutLine(line(action), ts)).toEqual([
      { kind: "thinking", ts, text: "Look around first." },
      { kind: "tool_call", ts, name: "terminal", input: { kind: "TerminalAction", command: "ls" }, toolUseId: "call-1" },
    ]);

    const observation = {
      id: "o1",
      kind: "ObservationEvent",
      source: "environment",
      timestamp: ts,
      toolName: "terminal",
      toolCallId: "call-1",
      isError: true,
      text: "command not found",
    };
    expect(parseOpenHandsStdoutLine(line(observation), ts)).toEqual([
      { kind: "tool_result", ts, toolUseId: "call-1", toolName: "terminal", content: "command not found", isError: true },
    ]);

    const message = { id: "m1", kind: "MessageEvent", source: "agent", timestamp: ts, role: "assistant", text: "Done." };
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

  it("keeps plain adapter log lines", () => {
    expect(parseOpenHandsStdoutLine("[openhands] note", ts)).toEqual([{ kind: "stdout", ts, text: "[openhands] note" }]);
  });
});
