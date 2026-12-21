import { describe, expect, it } from "vitest";
import { createVibeStreamParser, isVibeUnknownSessionError, parseVibeExport } from "./parse.js";

describe("parseVibeExport", () => {
  it("parses a well-formed export.json", () => {
    const summary = parseVibeExport(
      JSON.stringify({
        schema_version: 1,
        exit_code: 0,
        session_id: "session-1",
        usage: { input_tokens: 120, output_tokens: 30, cached_input_tokens: 10 },
        cost_usd: 0.01,
        outcome: "finished",
        stop_reason: "end_turn",
      }),
    );
    expect(summary).not.toBeNull();
    expect(summary?.schemaVersion).toBe(1);
    expect(summary?.exitCode).toBe(0);
    expect(summary?.sessionId).toBe("session-1");
    expect(summary?.usage).toEqual({ inputTokens: 110, outputTokens: 30, cachedInputTokens: 10 });
    expect(summary?.costUsd).toBe(0.01);
    expect(summary?.outcome).toBe("finished");
    expect(summary?.stopReason).toBe("end_turn");
    expect(summary?.costValid).toBe(true);
    expect(summary?.errorValid).toBe(true);
    expect(summary?.hasSubagents).toBe(false);
  });

  it("keeps missing and mistyped accounting fields invalid instead of converting them to zero", () => {
    expect(parseVibeExport("not json")).toBeNull();
    expect(parseVibeExport("[]")).toBeNull();
    expect(parseVibeExport("null")).toBeNull();
    const summary = parseVibeExport(
      JSON.stringify({ session_id: 42, usage: { input_tokens: "many" }, cost_usd: "free" }),
    );
    expect(summary?.sessionId).toBeNull();
    expect(summary?.usage).toBeNull();
    expect(summary?.costUsd).toBeNull();
    expect(summary?.costValid).toBe(false);
    expect(summary?.outcome).toBeNull();
    expect(parseVibeExport(JSON.stringify({ outcome: "finished" }))?.usage).toBeNull();
    expect(parseVibeExport(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 2 } }))?.usage).toBeNull();
  });

  it("parses structured errors and detects subagent accounting scope", () => {
    const summary = parseVibeExport(JSON.stringify({
      schema_version: 1,
      exit_code: 3,
      session_id: "session-1",
      outcome: "turn_limit",
      error: { message: "Turn limit reached", code: "turn_limit" },
      usage: { input_tokens: 5, output_tokens: 2, cached_input_tokens: 1 },
      cost_usd: 0.01,
      subagents: [{ session_id: "child-1" }],
    }));
    expect(summary?.error).toEqual({ message: "Turn limit reached", code: "turn_limit" });
    expect(summary?.hasSubagents).toBe(true);
    expect(summary?.subagentsValid).toBe(true);
    expect(parseVibeExport(JSON.stringify({ subagents: {} }))?.subagentsValid).toBe(false);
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
  it("detects the structured Vibe unknown-session export and Error stderr lines", () => {
    const summary = parseVibeExport(JSON.stringify({
      schema_version: 1,
      exit_code: 1,
      session_id: null,
      outcome: "usage_error",
      error: { message: "Session not found: 22222222-2222-4222-8222-222222222222", code: null },
      usage: null,
      cost_usd: null,
    }));
    expect(isVibeUnknownSessionError(summary, "")).toBe(true);
    expect(isVibeUnknownSessionError(null, "Error: unknown session abc\n")).toBe(true);
    expect(isVibeUnknownSessionError(null, "Error: Session not found: abc\n")).toBe(true);
  });

  it("does not match unstructured output, successful exports, or unrelated failures", () => {
    expect(isVibeUnknownSessionError(null, "session abc not found")).toBe(false);
    expect(isVibeUnknownSessionError(null, "Cannot resume session abc")).toBe(false);
    expect(isVibeUnknownSessionError(null, "Error: invalid API key")).toBe(false);
    expect(isVibeUnknownSessionError(null, "timed out")).toBe(false);
    expect(isVibeUnknownSessionError(null, "")).toBe(false);
    const finished = parseVibeExport(JSON.stringify({
      schema_version: 1,
      exit_code: 0,
      outcome: "finished",
      error: { message: "Session not found: abc", code: null },
    }));
    expect(isVibeUnknownSessionError(finished, "")).toBe(false);
  });
});
