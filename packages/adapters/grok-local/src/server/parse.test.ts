import { describe, expect, it } from "vitest";
import { isGrokProviderQuotaError, isGrokUnknownSessionError, parseGrokJsonl } from "./parse.js";

describe("parseGrokJsonl", () => {
  it("collects streamed thought/text content and final session metadata", () => {
    const parsed = parseGrokJsonl([
      JSON.stringify({ type: "thought", data: "Plan" }),
      JSON.stringify({ type: "thought", data: " first." }),
      JSON.stringify({ type: "text", data: "hel" }),
      JSON.stringify({ type: "text", data: "lo" }),
      JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "sess-1", requestId: "req-1" }),
    ].join("\n"));

    expect(parsed).toEqual({
      sessionId: "sess-1",
      summary: "hello",
      thought: "Plan first.",
      errorMessage: null,
      stopReason: "EndTurn",
      requestId: "req-1",
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      costUsd: null,
    });
  });

  it("extracts token usage and cost from the end event", () => {
    const parsed = parseGrokJsonl([
      JSON.stringify({ type: "text", data: "hi" }),
      JSON.stringify({
        type: "end",
        stopReason: "EndTurn",
        sessionId: "sess-1",
        requestId: "req-1",
        usage: { input_tokens: 21560, output_tokens: 960, cache_read_input_tokens: 25216 },
        total_cost_usd: 0.0564448,
      }),
    ].join("\n"));

    expect(parsed.inputTokens).toBe(21560);
    expect(parsed.outputTokens).toBe(960);
    expect(parsed.cachedInputTokens).toBe(25216);
    expect(parsed.costUsd).toBe(0.0564448);
  });

  it("reads structured error payloads", () => {
    const parsed = parseGrokJsonl([
      JSON.stringify({ type: "error", error: { message: "Authentication required" } }),
    ].join("\n"));

    expect(parsed.errorMessage).toBe("Authentication required");
  });

  it("separates reasoning turns that grok streaming-json glues together", () => {
    // PAPA-349: at turn boundaries grok drops the newline between turns; the
    // aggregated thought should still read as two paragraphs.
    const parsed = parseGrokJsonl([
      JSON.stringify({ type: "thought", data: "The user uses `" }),
      JSON.stringify({ type: "thought", data: "ls" }),
      JSON.stringify({ type: "thought", data: "`" }),
      JSON.stringify({ type: "thought", data: "The" }),
      JSON.stringify({ type: "thought", data: " `" }),
      JSON.stringify({ type: "thought", data: "ls" }),
      JSON.stringify({ type: "thought", data: "`" }),
      JSON.stringify({ type: "thought", data: " returned" }),
      JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "sess-1" }),
    ].join("\n"));

    expect(parsed.thought).toBe("The user uses `ls`\nThe `ls` returned");
  });

  it("preserves assistant `text` chunks verbatim (no boundary heuristic)", () => {
    // PAPA-349 review feedback: the turn-boundary helper is scoped to the
    // reasoning stream only. Final assistant text is stored unmodified so
    // user-visible responses cannot be reshaped by the heuristic.
    const parsed = parseGrokJsonl([
      JSON.stringify({ type: "text", data: "Done." }),
      JSON.stringify({ type: "text", data: "Next" }),
      JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "sess-1" }),
    ].join("\n"));

    expect(parsed.summary).toBe("Done.Next");
  });
});

describe("isGrokUnknownSessionError", () => {
  it("detects stale resume failures", () => {
    expect(isGrokUnknownSessionError("", "session not found")).toBe(true);
    expect(isGrokUnknownSessionError("", "everything fine")).toBe(false);
  });
});

describe("isGrokProviderQuotaError", () => {
  it("detects xAI 402 usage balance exhausted payloads across structured error events and stderr", () => {
    const issueMessage = 'Internal error: {"message": "API error (status 402 Payment Required): Grok Build usage balance exhausted", "http_status": 402}';
    expect(isGrokProviderQuotaError({
      stdout: JSON.stringify({
        type: "error",
        error: { message: "API error (status 402 Payment Required): Grok Build usage balance exhausted", http_status: 402 },
      }),
    })).toBe(true);
    expect(isGrokProviderQuotaError({
      stdout: JSON.stringify({ type: "error", message: issueMessage }),
    })).toBe(true);
    expect(isGrokProviderQuotaError({
      stdout: JSON.stringify({ type: "error", error: { message: "Internal error", http_status: 402 } }),
    })).toBe(true);
    expect(isGrokProviderQuotaError({ stderr: issueMessage })).toBe(true);
    expect(isGrokProviderQuotaError({ errorMessage: issueMessage })).toBe(true);
  });

  it("ignores non-quota errors and assistant stdout prose mentioning 402 or usage balance", () => {
    expect(isGrokProviderQuotaError({
      stdout: [
        JSON.stringify({ type: "thought", data: 'Reviewing bug #23604 about "http_status": 402 usage balance exhausted.' }),
        JSON.stringify({ type: "text", data: "API error (status 402 Payment Required): Grok Build usage balance exhausted" }),
        JSON.stringify({ type: "error", error: { message: "Internal error", http_status: 500 } }),
      ].join("\n"),
      stderr: "Connection reset by peer",
      errorMessage: "Internal error",
    })).toBe(false);
  });
});
