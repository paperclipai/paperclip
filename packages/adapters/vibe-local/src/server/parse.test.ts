import { describe, expect, it } from "vitest";
import { createVibeStreamParser, isVibeUnknownSessionError, parseVibeExport } from "./parse.js";

describe("parseVibeExport", () => {
  it("parses a well-formed export.json", () => {
    const summary = parseVibeExport(
      JSON.stringify({
        session_id: "session-1",
        usage: { input_tokens: 120, output_tokens: 30, cached_input_tokens: 10 },
        cost_usd: 0.01,
        outcome: "completed",
        stop_reason: "end_turn",
      }),
    );
    expect(summary).not.toBeNull();
    expect(summary?.sessionId).toBe("session-1");
    expect(summary?.usage).toEqual({ inputTokens: 120, outputTokens: 30, cachedInputTokens: 10 });
    expect(summary?.costUsd).toBe(0.01);
    expect(summary?.outcome).toBe("completed");
    expect(summary?.stopReason).toBe("end_turn");
  });

  it("sanitizes missing and mistyped fields instead of throwing", () => {
    expect(parseVibeExport("not json")).toBeNull();
    expect(parseVibeExport("[]")).toBeNull();
    expect(parseVibeExport("null")).toBeNull();
    const summary = parseVibeExport(
      JSON.stringify({ session_id: 42, usage: { input_tokens: "many" }, cost_usd: "free" }),
    );
    expect(summary?.sessionId).toBeNull();
    expect(summary?.usage).toEqual({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 });
    expect(summary?.costUsd).toBeNull();
    expect(summary?.outcome).toBeNull();
  });
});

describe("createVibeStreamParser", () => {
  it("captures the session id and assistant text from NDJSON messages", () => {
    const parser = createVibeStreamParser();
    parser.parseLine(
      JSON.stringify({
        type: "message",
        role: "user",
        sessionId: "session-1",
        content: [{ type: "text", text: "hello" }],
      }),
    );
    const entries = parser.parseLine(
      JSON.stringify({
        type: "message",
        role: "assistant",
        sessionId: "session-1",
        content: [{ type: "text", text: "fake assistant reply" }],
      }),
    );
    expect(parser.state.sessionId).toBe("session-1");
    expect(parser.state.lastAssistantText).toBe("fake assistant reply");
    expect(entries).toEqual([{ kind: "assistant", text: "fake assistant reply" }]);
  });

  it("emits settled tool effects once and skips pending ones", () => {
    const parser = createVibeStreamParser();
    const effect = {
      id: "effect-1",
      type: "effect",
      title: "file_system.bash",
      detail: { toolName: "file_system.bash", display: { summary: "bash: echo hi" } },
      state: { status: "running" },
    };
    expect(parser.parseLine(JSON.stringify(effect))).toEqual([]);
    const settled = {
      ...effect,
      state: { status: "completed", outputText: "hi\n" },
    };
    const entries = parser.parseLine(JSON.stringify(settled));
    expect(entries.length).toBe(2);
    expect(entries[0].kind).toBe("tool");
    expect(entries[0].toolName).toBe("file_system.bash");
    expect(parser.parseLine(JSON.stringify(settled))).toEqual([]);
  });

  it("marks failed tool effects as errors", () => {
    const parser = createVibeStreamParser();
    const entries = parser.parseLine(
      JSON.stringify({
        id: "effect-2",
        type: "effect",
        title: "file_system.bash",
        detail: { toolName: "file_system.bash", display: { summary: "bash: rm x" } },
        state: { status: "failed", error: { message: "Tool execution denied by approval callback" } },
      }),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].isError).toBe(true);
    expect(entries[0].text).toContain("FAILED");
  });

  it("counts denied approval callbacks", () => {
    const parser = createVibeStreamParser();
    const entries = parser.parseLine(
      JSON.stringify({
        type: "callback",
        detail: { kind: "approval", effect: { toolName: "file_system.bash" } },
        state: { status: "answered", output: { decision: { type: "deny" } } },
      }),
    );
    expect(parser.state.approvalsDenied).toBe(1);
    expect(entries[0].kind).toBe("system");
  });

  it("counts denials in the Vibe 3.2.7 shape where decision is the string \"deny\"", () => {
    const parser = createVibeStreamParser();
    const entries = parser.parseLine(
      JSON.stringify({
        type: "callback",
        detail: { kind: "approval", effect: { toolName: "file_system.bash" } },
        state: { status: "answered", output: { type: "approval", decision: "deny", reason: "too risky" } },
      }),
    );
    expect(parser.state.approvalsDenied).toBe(1);
    expect(entries[0].kind).toBe("system");
    const approved = createVibeStreamParser();
    expect(
      approved.parseLine(
        JSON.stringify({
          type: "callback",
          detail: { kind: "approval", effect: { toolName: "file_system.bash" } },
          state: { status: "answered", output: { type: "approval", decision: "approve" } },
        }),
      ),
    ).toEqual([]);
    expect(approved.state.approvalsDenied).toBe(0);
  });

  it("extracts completed output from state.output.content text blocks and the headline from state.display.message (Vibe 3.2.7)", () => {
    const parser = createVibeStreamParser();
    const entries = parser.parseLine(
      JSON.stringify({
        id: "effect-3",
        type: "effect",
        title: "file_system.bash",
        detail: { toolName: "file_system.bash", display: { summary: "bash: echo hi" } },
        state: {
          status: "completed",
          output: {
            content: [
              { type: "text", text: "line one" },
              { type: "image", data: "ignored" },
              { type: "text", text: "line two" },
            ],
          },
          display: { success: true, message: "echo hi completed" },
        },
      }),
    );
    expect(entries).toHaveLength(2);
    expect(entries[0].text).toBe("[tool] echo hi completed");
    expect(entries[1].text).toBe("line one\nline two");
  });

  it("falls back to detail.display.summary and entry.title when state.display.message is absent", () => {
    const parser = createVibeStreamParser();
    const withSummary = parser.parseLine(
      JSON.stringify({
        id: "effect-4",
        type: "effect",
        title: "file_system.bash",
        detail: { toolName: "file_system.bash", display: { summary: "bash: echo hi" } },
        state: { status: "completed", outputText: "hi\n" },
      }),
    );
    expect(withSummary[0].text).toBe("[tool] bash: echo hi");
    const withTitle = parser.parseLine(
      JSON.stringify({
        id: "effect-5",
        type: "effect",
        title: "file_system.read_file",
        detail: { toolName: "file_system.read_file" },
        state: { status: "completed", outputText: "contents" },
      }),
    );
    expect(withTitle[0].text).toBe("[tool] file_system.read_file");
  });

  it("passes non-JSON lines through as raw entries", () => {
    const parser = createVibeStreamParser();
    expect(parser.parseLine("a plain notice")).toEqual([{ kind: "raw", text: "a plain notice" }]);
    expect(parser.parseLine("")).toEqual([]);
  });
});

describe("isVibeUnknownSessionError", () => {
  it("detects unknown-session failures", () => {
    expect(isVibeUnknownSessionError("", "Error: unknown session abc")).toBe(true);
    expect(isVibeUnknownSessionError("", "session abc not found")).toBe(true);
    expect(isVibeUnknownSessionError("", "Cannot resume session abc")).toBe(true);
  });

  it("does not match unrelated failures", () => {
    expect(isVibeUnknownSessionError("", "Error: invalid API key")).toBe(false);
    expect(isVibeUnknownSessionError("", "timed out")).toBe(false);
    expect(isVibeUnknownSessionError("", "")).toBe(false);
  });
});
