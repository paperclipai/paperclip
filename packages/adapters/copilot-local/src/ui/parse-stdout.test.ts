import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseCopilotStdoutLine } from "./parse-stdout.js";

const ts = "2026-12-08T00:00:00.000Z";
const line = (event: unknown) => JSON.stringify(event);

describe("parseCopilotStdoutLine", () => {
  it("turns a real tool-using run into init, tool call, tool result, answer and a closing summary", () => {
    const fixture = fs.readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server", "__fixtures__", "tool-run.jsonl"),
      "utf8",
    );

    const entries = fixture
      .split("\n")
      .filter(Boolean)
      .flatMap((rawLine) => parseCopilotStdoutLine(rawLine, ts));

    expect(entries).toEqual([
      { kind: "init", ts, model: "claude-haiku-5.5", sessionId: "e2d60d10-8e4b-44c8-a1cc-17be329d990c" },
      {
        kind: "tool_call",
        ts,
        name: "bash",
        input: { command: "echo hello-from-tool", description: "Echo test string" },
        toolUseId: "toolu_01VeumfdKNFKtA5xPggFnreV",
      },
      {
        kind: "tool_result",
        ts,
        toolUseId: "toolu_01VeumfdKNFKtA5xPggFnreV",
        content: "hello-from-tool\n<shellId: 0 completed with exit code 0>",
        isError: false,
      },
      { kind: "assistant", ts, text: "DONE" },
      { kind: "system", ts, text: "session: e2d60d10-8e4b-44c8-a1cc-17be329d990c · 1 premium request so far" },
    ]);
  });

  it("marks a failed tool run as an error and falls back to its error message", () => {
    expect(
      parseCopilotStdoutLine(
        line({ type: "tool.execution_complete", data: { toolCallId: "t1", success: false, error: { message: "denied" } } }),
        ts,
      ),
    ).toEqual([{ kind: "tool_result", ts, toolUseId: "t1", content: "denied", isError: true }]);
  });

  it("shows session errors as stderr", () => {
    expect(
      parseCopilotStdoutLine(
        line({ type: "session.error", data: { message: 'Execution failed: Model "x" is not available.' } }),
        ts,
      ),
    ).toEqual([{ kind: "stderr", ts, text: 'Execution failed: Model "x" is not available.' }]);
    expect(parseCopilotStdoutLine(line({ type: "session.error", data: {} }), ts)).toEqual([
      { kind: "stderr", ts, text: "Copilot error" },
    ]);
  });

  it("pluralizes premium requests and says nothing about an empty result", () => {
    expect(parseCopilotStdoutLine(line({ type: "result", usage: { premiumRequests: 3 } }), ts)).toEqual([
      { kind: "system", ts, text: "3 premium requests so far" },
    ]);
    expect(parseCopilotStdoutLine(line({ type: "result" }), ts)).toEqual([]);
  });

  it("shows the reasoning summary and which model auto mode picked", () => {
    expect(
      parseCopilotStdoutLine(
        line({ type: "assistant.reasoning", data: { reasoningId: "r1", content: "**Checking the API**\n\nUse /api/issues.\n" } }),
        ts,
      ),
    ).toEqual([{ kind: "thinking", ts, text: "**Checking the API**\n\nUse /api/issues." }]);
    expect(parseCopilotStdoutLine(line({ type: "assistant.reasoning", data: { content: "  " } }), ts)).toEqual([]);

    const reason = "Copilot Fusion selected GPT-6 Luna since the task has medium complexity.";
    expect(
      parseCopilotStdoutLine(
        line({ type: "session.auto_mode_resolved", data: { chosenModel: "gpt-6-luna", selectionReason: reason } }),
        ts,
      ),
    ).toEqual([{ kind: "system", ts, text: `Auto mode chose gpt-6-luna: ${reason}` }]);
    expect(
      parseCopilotStdoutLine(line({ type: "session.auto_mode_resolved", data: { chosenModel: "gpt-6-luna" } }), ts),
    ).toEqual([{ kind: "system", ts, text: "Auto mode chose gpt-6-luna" }]);
    expect(parseCopilotStdoutLine(line({ type: "session.auto_mode_resolved", data: {} }), ts)).toEqual([]);
  });

  it("drops bookkeeping events and assistant messages that only request tools", () => {
    for (const event of [
      { type: "session.mcp_server_status_changed", data: {} },
      { type: "model.call_finished", data: {} },
      { type: "user.message", data: { content: "the whole prompt" } },
      { type: "assistant.message", data: { content: "  ", toolRequests: [{ name: "bash" }] } },
      { type: "event.from.a.future.cli", data: {} },
    ]) {
      expect(parseCopilotStdoutLine(line(event), ts)).toEqual([]);
    }
  });

  it("keeps anything that is not a Copilot event as plain stdout", () => {
    expect(parseCopilotStdoutLine("npm warn something", ts)).toEqual([{ kind: "stdout", ts, text: "npm warn something" }]);
    expect(parseCopilotStdoutLine('{"no":"type"}', ts)).toEqual([{ kind: "stdout", ts, text: '{"no":"type"}' }]);
  });
});
