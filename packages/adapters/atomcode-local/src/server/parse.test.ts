import { describe, expect, it } from "vitest";
import {
  createAtomCodeJsonlParser,
  describeAtomCodeFailure,
  isAtomCodeAuthRequired,
  parseAtomCodeJsonl,
} from "./parse.js";

const line = (value: Record<string, unknown>) => JSON.stringify(value);

describe("parseAtomCodeJsonl", () => {
  it("reads the session, provider and model from run.started", () => {
    const parsed = parseAtomCodeJsonl(
      line({
        type: "run.started",
        schema_version: 1,
        session_id: "67720a34-da2d-49aa-a438-8179a6978f47",
        provider: "AtomGit-Auto-smart-speed",
        model: "smart-speed",
      }),
    );

    expect(parsed.sessionId).toBe("67720a34-da2d-49aa-a438-8179a6978f47");
    expect(parsed.provider).toBe("AtomGit-Auto-smart-speed");
    expect(parsed.model).toBe("smart-speed");
  });

  it("collects message text but ignores reasoning deltas", () => {
    const parsed = parseAtomCodeJsonl(
      [
        line({ type: "reasoning.delta", text: "thinking out loud" }),
        line({ type: "message.delta", text: "hello" }),
        line({ type: "message.delta", text: " world" }),
      ].join("\n"),
    );

    expect(parsed.messages.join("")).toBe("hello world");
  });

  it("pairs tool.started with tool.completed by id", () => {
    const parsed = parseAtomCodeJsonl(
      [
        line({ type: "tool.started", id: "t1", name: "read_file", arguments: { path: "a.txt" } }),
        line({ type: "tool.completed", id: "t1", content: "file body", is_error: false }),
      ].join("\n"),
    );

    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0]).toMatchObject({
      toolUseId: "t1",
      toolName: "read_file",
      result: "file body",
      isError: false,
    });
  });

  it("flags a failed tool result", () => {
    const parsed = parseAtomCodeJsonl(
      [
        line({ type: "tool.started", id: "t2", name: "bash", arguments: { command: "false" } }),
        line({ type: "tool.completed", id: "t2", content: "exit 1", is_error: true }),
      ].join("\n"),
    );

    expect(parsed.toolCalls[0].isError).toBe(true);
    expect(parsed.toolCalls[0].result).toBe("exit 1");
  });

  it("leaves a tool call unresolved when its completion never arrives", () => {
    const parsed = parseAtomCodeJsonl(
      line({ type: "tool.started", id: "t3", name: "grep", arguments: {} }),
    );

    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0].result).toBeNull();
  });

  it("sums per-round usage before turn.completed restates the totals", () => {
    const parsed = parseAtomCodeJsonl(
      [
        line({ type: "usage", round: 1, prompt_tokens: 100, completion_tokens: 10, cached_tokens: 5 }),
        line({ type: "usage", round: 2, prompt_tokens: 200, completion_tokens: 20, cached_tokens: 0 }),
        line({
          type: "turn.completed",
          exit_code: 0,
          stop_reason: "Stopped",
          total_tokens: 330,
          prompt_tokens: 300,
          completion_tokens: 30,
          cached_tokens: 5,
        }),
      ].join("\n"),
    );

    // turn.completed is the run's own accounting, so it wins over the sum.
    expect(parsed.usage).toEqual({ inputTokens: 300, outputTokens: 30, cachedInputTokens: 5 });
    expect(parsed.turnTotalTokens).toBe(330);
    expect(parsed.sawTurnCompleted).toBe(true);
    expect(parsed.exitCode).toBe(0);
  });

  it("keeps the per-round sum when turn.completed omits token fields", () => {
    const parsed = parseAtomCodeJsonl(
      [
        line({ type: "usage", round: 1, prompt_tokens: 7, completion_tokens: 3, cached_tokens: 0 }),
        line({ type: "turn.completed", exit_code: 0 }),
      ].join("\n"),
    );

    expect(parsed.usage).toEqual({ inputTokens: 7, outputTokens: 3, cachedInputTokens: 0 });
  });

  it("records a non-zero exit code and its stop reason as an error", () => {
    const parsed = parseAtomCodeJsonl(
      line({ type: "turn.completed", exit_code: 1, stop_reason: "provider_error" }),
    );

    expect(parsed.exitCode).toBe(1);
    expect(parsed.errors).toContain("provider_error");
  });

  it("ignores unparseable and blank lines", () => {
    const parsed = parseAtomCodeJsonl(["", "not json", "{ broken", line({ type: "message.delta", text: "ok" })].join("\n"));

    expect(parsed.messages).toEqual(["ok"]);
    expect(parsed.sessionId).toBeNull();
  });

  it("reports nothing for empty stdout", () => {
    const parsed = parseAtomCodeJsonl("");

    expect(parsed.sawTurnCompleted).toBe(false);
    expect(parsed.toolCalls).toEqual([]);
    expect(parsed.messages).toEqual([]);
  });

  it("carries state across incremental chunks", () => {
    const parser = createAtomCodeJsonlParser();
    parser.feed(line({ type: "run.started", session_id: "s1", model: "m" }) + "\n");
    const afterSecondChunk = parser.feed(line({ type: "message.delta", text: "hi" }) + "\n");

    expect(afterSecondChunk.sessionId).toBe("s1");
    expect(afterSecondChunk.messages).toEqual(["hi"]);
  });

  it("buffers a record split across chunk boundaries", () => {
    const parser = createAtomCodeJsonlParser();
    const full = line({ type: "run.started", session_id: "s-split" }) + "\n";
    parser.feed(full.slice(0, 10));
    const mid = parser.feed(full.slice(10));

    expect(mid.sessionId).toBe("s-split");
  });

  it("flushes a final record without a trailing newline on finish", () => {
    const parser = createAtomCodeJsonlParser();
    parser.feed(line({ type: "message.delta", text: "tail" }));
    const done = parser.finish();

    expect(done.messages).toEqual(["tail"]);
  });
});

describe("describeAtomCodeFailure", () => {
  it("prefers the stop reason recorded in the stream", () => {
    const stdout = line({ type: "turn.completed", exit_code: 1, stop_reason: "context_length_exceeded" });

    expect(describeAtomCodeFailure(stdout, "some stderr noise")).toBe("context_length_exceeded");
  });

  it("falls back to the first stderr line", () => {
    expect(describeAtomCodeFailure("", "\n  boom happened \nmore")).toBe("boom happened");
  });

  it("returns null when there is no evidence", () => {
    expect(describeAtomCodeFailure("", "")).toBeNull();
  });
});

describe("isAtomCodeAuthRequired", () => {
  it.each([
    "Error: not logged in. Run atomcode login.",
    "login required",
    "401 Unauthorized",
    "invalid api key",
    "no provider configured",
  ])("treats %j as an auth problem", (text) => {
    expect(isAtomCodeAuthRequired(text)).toBe(true);
  });

  it("does not mistake an ordinary failure for an auth problem", () => {
    expect(isAtomCodeAuthRequired("tool failed: file not found")).toBe(false);
  });
});
