import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { printCopilotStreamEvent } from "./format-event.js";

describe("printCopilotStreamEvent", () => {
  let log: MockInstance<typeof console.log>;

  beforeEach(() => {
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    log.mockRestore();
  });

  const printed = () => log.mock.calls.map((call) => String(call[0])).join("\n");
  const event = (value: unknown) => JSON.stringify(value);

  it("prints the answer, tool activity and session errors", () => {
    printCopilotStreamEvent(event({ type: "assistant.message", data: { content: "All done" } }), false);
    printCopilotStreamEvent(
      event({ type: "tool.execution_start", data: { toolName: "bash", arguments: { command: "ls" } } }),
      false,
    );
    printCopilotStreamEvent(event({ type: "tool.execution_complete", data: { success: true, result: { content: "a.txt" } } }), false);
    printCopilotStreamEvent(event({ type: "session.error", data: { message: "boom" } }), false);

    const output = printed();
    expect(output).toContain("assistant: All done");
    expect(output).toContain("tool_call: bash");
    expect(output).toContain('"command": "ls"');
    expect(output).toContain("tool_result");
    expect(output).toContain("a.txt");
    expect(output).toContain("error: boom");
  });

  it("prints the model's reasoning as thinking", () => {
    printCopilotStreamEvent(event({ type: "assistant.reasoning", data: { content: "Checking the API" } }), false);

    expect(printed()).toContain("thinking: Checking the API");
  });

  it("hides bookkeeping events unless debugging", () => {
    const noisy = event({ type: "session.mcp_server_status_changed", data: {} });

    printCopilotStreamEvent(noisy, false);
    expect(log).not.toHaveBeenCalled();

    printCopilotStreamEvent(noisy, true);
    expect(printed()).toContain("session.mcp_server_status_changed");
  });

  it("passes non-JSON output through and ignores blank lines", () => {
    printCopilotStreamEvent("  ", false);
    printCopilotStreamEvent("plain text", false);

    expect(log).toHaveBeenCalledTimes(1);
    expect(printed()).toBe("plain text");
  });
});
