import { describe, expect, it } from "vitest";
import { agentFinishMessage, projectEvent } from "./events.js";

describe("openhands events", () => {
  it("projects tool events and bounds large text", () => {
    expect(
      projectEvent({
        id: "a1",
        kind: "ActionEvent",
        source: "agent",
        timestamp: "2026-06-01T00:00:00.000Z",
        tool_name: "terminal",
        tool_call_id: "call-1",
        reasoning_content: "Look around first.",
        thought: [{ type: "text", text: "" }],
        action: { kind: "TerminalAction", command: "ls" },
        summary: "list files",
      }),
    ).toEqual({
      id: "a1",
      kind: "ActionEvent",
      source: "agent",
      timestamp: "2026-06-01T00:00:00.000Z",
      toolName: "terminal",
      toolCallId: "call-1",
      summary: "list files",
      reasoning: "Look around first.",
      action: { kind: "TerminalAction", command: "ls" },
    });
    const projected = projectEvent({
      id: "o2",
      kind: "ObservationEvent",
      source: "environment",
      observation: { content: [{ type: "text", text: "x".repeat(10_000) }] },
    });
    expect(String(projected.text).length).toBeLessThan(4_100);
  });

  it("reads the finish tool message", () => {
    expect(agentFinishMessage({ kind: "ActionEvent", source: "agent", tool_name: "finish", action: { message: " Done " } })).toBe("Done");
    expect(agentFinishMessage({ kind: "ActionEvent", source: "agent", tool_name: "terminal", action: {} })).toBeNull();
  });
});
