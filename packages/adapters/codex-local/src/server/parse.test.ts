import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyCodexAuthRefreshFailure,
  extractCodexRetryNotBefore,
  isCodexHarnessCrash,
  isCodexProviderQuotaError,
  isCodexTransientUpstreamError,
  isCodexUnknownSessionError,
  parseCodexJsonl,
} from "./parse.js";

describe("parseCodexJsonl", () => {
  it.each(["turn.failed", "error", "turn.completed"])("does not invent zero usage for %s without counters", (type) => {
    expect(parseCodexJsonl(JSON.stringify({ type }))).toMatchObject({
      sawProtocolTerminalEvent: true, usageReported: false, usageComplete: false,
    });
  });
  it.each([{}, { input_tokens: 0 }, { input_tokens: -1, output_tokens: 0 }, { input_tokens: 1, output_tokens: 0, cached_input_tokens: 2 }])("rejects missing or invalid completion counters: %j", (usage) => {
    expect(parseCodexJsonl(JSON.stringify({ type: "turn.completed", usage })).usageComplete).toBe(false);
  });
  it("distinguishes explicit zero usage from missing usage", () => {
    expect(parseCodexJsonl(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 0, output_tokens: 0 } }))).toMatchObject({
      usageReported: true, usageComplete: true, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    });
  });
  it("captures session id, assistant summary, usage, and error message", () => {
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "thread_123" }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "Recovered response" },
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 4 },
      }),
      JSON.stringify({ type: "turn.failed", error: { message: "resume failed" } }),
    ].join("\n");

    expect(parseCodexJsonl(stdout)).toEqual({
      sessionId: "thread_123",
      summary: "Recovered response",
      usage: {
        inputTokens: 8,
        cachedInputTokens: 2,
        outputTokens: 4,
      },
      usageBasis: "per_run",
      errorMessage: "resume failed",
      sawProtocolEvent: true,
      sawProtocolTerminalEvent: true,
      usageReported: true,
      usageComplete: false,
    });
  });

  it("uses the last agent message as the summary when commentary updates precede the final answer", () => {
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "thread_123" }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "reasoning", text: "Checking the heartbeat procedure" },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "I’m checking out the issue and reading the docs now." },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "Fixed the issue and verified the targeted tests pass." },
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 4 },
      }),
    ].join("\n");

    expect(parseCodexJsonl(stdout)).toEqual({
      sessionId: "thread_123",
      summary: "Fixed the issue and verified the targeted tests pass.",
      usage: {
        inputTokens: 8,
        cachedInputTokens: 2,
        outputTokens: 4,
      },
      usageBasis: "per_run",
      errorMessage: null,
      sawProtocolEvent: true,
      sawProtocolTerminalEvent: true,
      usageReported: true,
      usageComplete: true,
    });
  });
});

describe("isCodexHarnessCrash", () => {
  const crashedMidTurnStream = [
    JSON.stringify({ type: "thread.started", thread_id: "thread_123" }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "Checking out the issue now." },
    }),
    JSON.stringify({ type: "item.started", item: { type: "command_execution" } }),
  ].join("\n");

  it("classifies a nonzero exit with no protocol-terminal event as a harness crash", () => {
    const parsed = parseCodexJsonl(crashedMidTurnStream);
    expect(parsed.sawProtocolEvent).toBe(true);
    expect(parsed.sawProtocolTerminalEvent).toBe(false);
    expect(isCodexHarnessCrash({ exitCode: 1, ...parsed })).toBe(true);
  });

  it("does not classify runs whose turn reached a protocol-terminal event", () => {
    const failedInProtocol = parseCodexJsonl(
      [
        JSON.stringify({ type: "thread.started", thread_id: "thread_123" }),
        JSON.stringify({ type: "turn.failed", error: { message: "the model rejected the request" } }),
      ].join("\n"),
    );
    expect(isCodexHarnessCrash({ exitCode: 1, ...failedInProtocol })).toBe(false);

    const completedThenFailedExit = parseCodexJsonl(
      [
        JSON.stringify({ type: "thread.started", thread_id: "thread_123" }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 4 },
        }),
      ].join("\n"),
    );
    expect(isCodexHarnessCrash({ exitCode: 1, ...completedThenFailedExit })).toBe(false);
  });

  it("does not classify successful exits or streams that never spoke the protocol", () => {
    expect(isCodexHarnessCrash({ exitCode: 0, ...parseCodexJsonl(crashedMidTurnStream) })).toBe(false);
    expect(isCodexHarnessCrash({ exitCode: null, ...parseCodexJsonl(crashedMidTurnStream) })).toBe(false);

    const neverStarted = parseCodexJsonl("error: unexpected argument '--bogus-flag'\n");
    expect(neverStarted.sawProtocolEvent).toBe(false);
    expect(isCodexHarnessCrash({ exitCode: 2, ...neverStarted })).toBe(false);
  });

  it("stays structural: agent output discussing network errors does not affect classification", () => {
    const parsed = parseCodexJsonl(
      [
        JSON.stringify({ type: "thread.started", thread_id: "thread_123" }),
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "The deploy failed with connection reset by peer; investigating." },
        }),
        JSON.stringify({ type: "turn.failed", error: { message: "agent gave up" } }),
      ].join("\n"),
    );
    expect(isCodexHarnessCrash({ exitCode: 1, ...parsed })).toBe(false);
    expect(
      isCodexTransientUpstreamError({
        stdout: "connection reset by peer while running the deploy",
        errorMessage: "agent gave up",
      }),
    ).toBe(false);
  });
});

describe("classifyCodexAuthRefreshFailure", () => {
  it("classifies explicit refresh-token failure messages", () => {
    expect(classifyCodexAuthRefreshFailure({ errorMessage: "provider error: refresh_token_reused" })).toBe(
      "refresh_token_reused",
    );
    expect(classifyCodexAuthRefreshFailure({ stderr: "OAuth failed: refresh token has expired" })).toBe(
      "refresh_token_expired",
    );
    expect(classifyCodexAuthRefreshFailure({ stdout: "OAuth failed: invalid_grant" })).toBe(
      "refresh_token_invalidated",
    );
    expect(classifyCodexAuthRefreshFailure({ errorMessage: "credential refresh returned 401 Unauthorized" })).toBe(
      "refresh_token_invalidated",
    );
  });

  it("does not classify bare 401 or quota messages as auth-refresh failures", () => {
    expect(classifyCodexAuthRefreshFailure({ errorMessage: "chatgpt wham api returned 401" })).toBeNull();
    expect(classifyCodexAuthRefreshFailure({ errorMessage: "You've hit your usage limit for GPT-5." })).toBeNull();
  });

  it.each([
    "Invalid or expired refresh token",
    "refresh_token_reused",
    "credential refresh returned 401 Unauthorized",
  ])("does not revoke auth when a failed review quotes %s in tool or agent output", (quotedError) => {
    const providerError = "This content was flagged for possible cybersecurity risk.";
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "review-thread" }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "command_execution", aggregated_output: `throw unauthorized('${quotedError}');` },
      }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: quotedError } }),
      JSON.stringify({ type: "error", message: providerError }),
      JSON.stringify({ type: "turn.failed", error: { message: providerError } }),
    ].join("\n");
    expect(classifyCodexAuthRefreshFailure({ stdout, errorMessage: parseCodexJsonl(stdout).errorMessage })).toBeNull();
    expect(parseCodexJsonl(stdout).errorMessage).toBe(providerError);
  });

  it.each([
    ["refresh_token_reused", "refresh_token_reused"],
    ["refresh token has expired", "refresh_token_expired"],
    ["OAuth failed: invalid_grant", "refresh_token_invalidated"],
  ])("still classifies a real protocol failure: %s", (message, expected) => {
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "auth-thread" }),
      JSON.stringify({ type: "error", message }),
      JSON.stringify({ type: "turn.failed", error: { message } }),
    ].join("\n");
    expect(classifyCodexAuthRefreshFailure({ stdout })).toBe(expected);
  });

  it("uses the final protocol failure rather than a recovered earlier error", () => {
    const stdout = [
      JSON.stringify({ type: "error", message: "refresh_token_expired" }),
      JSON.stringify({ type: "turn.failed", error: { message: "Unrelated provider failure" } }),
    ].join("\n");
    expect(classifyCodexAuthRefreshFailure({ stdout })).toBeNull();
  });

  it("ignores quoted auth errors when the protocol stops without a terminal error", () => {
    const stdout = JSON.stringify({
      type: "item.completed",
      item: { type: "command_execution", aggregated_output: "Invalid or expired refresh token" },
    });
    expect(classifyCodexAuthRefreshFailure({ stdout, stderr: "Process terminated unexpectedly" })).toBeNull();
  });

  it("retains a real stderr auth failure after protocol output", () => {
    const stdout = JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "Application error: refresh_token_reused" },
    });
    expect(classifyCodexAuthRefreshFailure({ stdout, stderr: "OAuth failed: refresh token has expired" })).toBe(
      "refresh_token_expired",
    );
  });
});

describe("isCodexUnknownSessionError", () => {
  it("detects the current missing-rollout thread error", () => {
    expect(
      isCodexUnknownSessionError(
        "",
        "Error: thread/resume: thread/resume failed: no rollout found for thread id d448e715-7607-4bcc-91fc-7a3c0c5a9632",
      ),
    ).toBe(true);
  });

  it("still detects existing stale-session wordings", () => {
    expect(isCodexUnknownSessionError("unknown thread id", "")).toBe(true);
    expect(isCodexUnknownSessionError("", "state db missing rollout path for thread abc")).toBe(true);
    expect(isCodexUnknownSessionError("", "state db returned stale rollout path for thread abc")).toBe(true);
  });

  it("does not classify unrelated Codex failures as stale sessions", () => {
    expect(isCodexUnknownSessionError("", "model overloaded")).toBe(false);
  });
});

describe("isCodexTransientUpstreamError", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("classifies the remote-compaction high-demand failure as transient upstream", () => {
    expect(
      isCodexTransientUpstreamError({
        errorMessage:
          "Error running remote compact task: We're currently experiencing high demand, which may cause temporary errors.",
      }),
    ).toBe(true);
    expect(
      isCodexTransientUpstreamError({
        stderr: "We're currently experiencing high demand, which may cause temporary errors.",
      }),
    ).toBe(true);
  });

  it("classifies usage-limit windows as provider quota and extracts the retry time", () => {
    const errorMessage = "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at 11:31 PM.";
    const now = new Date(2026, 3, 22, 22, 29, 2);

    expect(isCodexProviderQuotaError({ errorMessage })).toBe(true);
    expect(isCodexTransientUpstreamError({ errorMessage })).toBe(false);
    expect(extractCodexRetryNotBefore({ errorMessage }, now)?.getTime()).toBe(
      new Date(2026, 3, 22, 23, 31, 0, 0).getTime(),
    );
  });

  it("extracts dated usage-limit reset times from stdout or stderr", () => {
    const datedMessage = "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at Nov 5th, 2026 2:04 AM.";
    const now = new Date(2026, 10, 4, 12, 0);
    const expected = new Date(2026, 10, 5, 2, 4).getTime();
    for (const input of [{ stdout: datedMessage }, { stderr: datedMessage }]) {
      expect(isCodexProviderQuotaError(input)).toBe(true);
      expect(extractCodexRetryNotBefore(input, now)?.getTime()).toBe(expected);
    }
  });

  it("prefers the current provider error over a quoted dated reset in tool output", () => {
    const now = new Date(2026, 10, 4, 22, 0);
    const quoted =
      "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at Nov 5th, 2026 2:04 AM.";
    const stdout = [
      JSON.stringify({ type: "item.completed", item: { type: "command_execution", aggregated_output: quoted } }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: quoted } }),
    ].join("\n");
    const errorMessage =
      "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at 11:31 PM.";

    expect(extractCodexRetryNotBefore({ stdout, errorMessage }, now)?.getTime()).toBe(
      new Date(2026, 10, 4, 23, 31).getTime(),
    );
  });

  it("ignores a dated reset quoted only in tool or agent output", () => {
    const now = new Date(2026, 10, 4, 12, 0);
    const quoted =
      "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at Nov 5th, 2026 2:04 AM.";
    const stdout = [
      JSON.stringify({ type: "item.completed", item: { type: "command_execution", aggregated_output: quoted } }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: quoted } }),
    ].join("\n");

    expect(extractCodexRetryNotBefore({ stdout }, now)).toBeNull();
  });

  it("reads a dated reset from a protocol error event on stdout", () => {
    const now = new Date(2026, 10, 4, 12, 0);
    const stdout = JSON.stringify({
      type: "error",
      message:
        "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at Nov 5th, 2026 2:04 AM.",
    });

    expect(extractCodexRetryNotBefore({ stdout }, now)?.getTime()).toBe(
      new Date(2026, 10, 5, 2, 4).getTime(),
    );
  });

  it.each([
    {
      description: "generic usage-limit message",
      errorMessage: "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 5th, 2026 2:04 AM.",
      expected: new Date(2026, 10, 5, 2, 4).getTime(),
      now: new Date(2026, 10, 4, 12, 0),
    },
    {
      description: "model-specific Codex-Spark message",
      errorMessage: "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at Nov 5th, 2026 2:04 AM.",
      expected: new Date(2026, 10, 5, 2, 4).getTime(),
      now: new Date(2026, 10, 4, 12, 0),
    },
    {
      description: "midnight (12 AM)",
      errorMessage: "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at Nov 5th, 2026 12:04 AM.",
      expected: new Date(2026, 10, 5, 0, 4).getTime(),
      now: new Date(2026, 10, 4, 12, 0),
    },
    {
      description: "noon (12 PM)",
      errorMessage: "You've hit your usage limit. Try again at Nov 5th, 2026 12:04 PM.",
      expected: new Date(2026, 10, 5, 12, 4).getTime(),
      now: new Date(2026, 10, 4, 12, 0),
    },
    {
      description: "valid leap day and full month name",
      errorMessage: "You've hit your usage limit. Try again at February 29th, 2028 11:59 PM.",
      expected: new Date(2028, 1, 29, 23, 59).getTime(),
      now: new Date(2028, 1, 28, 12, 0),
    },
    {
      description: "abbreviated month with period and omitted minutes",
      errorMessage: "You've hit your usage limit. Try again at Sept. 5th, 2026 2 PM.",
      expected: new Date(2026, 8, 5, 14, 0).getTime(),
      now: new Date(2026, 8, 4, 12, 0),
    },
  ])("extracts dated usage-limit reset times from $description", ({ errorMessage, expected, now }) => {
    expect(isCodexProviderQuotaError({ errorMessage })).toBe(true);
    expect(extractCodexRetryNotBefore({ errorMessage }, now)?.getTime()).toBe(expected);
  });

  it("bounds dated resets to the future within 31 days", () => {
    const now = new Date(2026, 10, 4, 12, 0);
    const message = (dateTime: string) =>
      "You've hit your usage limit. Try again at " + dateTime + ".";

    expect(extractCodexRetryNotBefore({ errorMessage: message("Nov 5th, 2026 2:04 AM") }, now)?.getTime()).toBe(
      new Date(2026, 10, 5, 2, 4).getTime(),
    );
    expect(extractCodexRetryNotBefore({ errorMessage: message("Dec 5th, 2026 12:00 PM") }, now)?.getTime()).toBe(
      new Date(2026, 11, 5, 12, 0).getTime(),
    );
    expect(extractCodexRetryNotBefore({ errorMessage: message("Nov 3rd, 2026 2:04 AM") }, now)).toBeNull();
    expect(extractCodexRetryNotBefore({ errorMessage: message("Dec 6th, 2026 2:04 AM") }, now)).toBeNull();
  });

  it.each([
    { dateTime: "Feb 29th, 2027 2:04 AM", now: new Date(2027, 1, 1, 12, 0) },
    { dateTime: "Apr 31st, 2026 2:04 AM", now: new Date(2026, 3, 1, 12, 0) },
    { dateTime: "Nov 0th, 2026 2:04 AM", now: new Date(2026, 9, 30, 12, 0) },
    { dateTime: "Nov 32nd, 2026 2:04 AM", now: new Date(2026, 10, 20, 12, 0) },
    { dateTime: "Nov 5th, 2026 0:04 AM", now: new Date(2026, 10, 4, 12, 0) },
    { dateTime: "Nov 5th, 2026 13:04 AM", now: new Date(2026, 10, 4, 12, 0) },
    { dateTime: "Nov 5th, 2026 2:60 AM", now: new Date(2026, 10, 4, 12, 0) },
    { dateTime: "Nov 5th, 2026 2:4 AM", now: new Date(2026, 10, 4, 12, 0) },
    { dateTime: "Nov 5th, 2026 2:04 XM", now: new Date(2026, 10, 4, 12, 0) },
    { dateTime: "Nov 5th, 2026 2:04", now: new Date(2026, 10, 4, 12, 0) },
    { dateTime: "Novembork 5th, 2026 2:04 AM", now: new Date(2026, 10, 4, 12, 0) },
    // `new Date(99, ...)` maps year 99 to 1999; anchor `now` close to that
    // rollover so the calendar-year guard, not the window, rejects the input.
    { dateTime: "Nov 5th, 0099 2:04 AM", now: new Date(1999, 10, 4, 12, 0) },
  ])("rejects invalid dated usage-limit reset $dateTime", ({ dateTime, now }) => {
    const errorMessage = "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at " + dateTime + ".";
    expect(isCodexProviderQuotaError({ errorMessage })).toBe(true);
    expect(extractCodexRetryNotBefore({ errorMessage }, now)).toBeNull();
  });

  it.each([
    { clockTime: "12:04 AM", hour: 0, minute: 4 },
    { clockTime: "12:04 PM", hour: 12, minute: 4 },
    { clockTime: "11:31 PM", hour: 23, minute: 31 },
  ])("preserves clock-only usage-limit reset $clockTime", ({ clockTime, hour, minute }) => {
    const errorMessage = "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at " + clockTime + ".";
    expect(extractCodexRetryNotBefore({ errorMessage }, new Date(2026, 10, 5, 0, 0))?.getTime()).toBe(
      new Date(2026, 10, 5, hour, minute).getTime(),
    );
  });

  it("preserves clock-only next-day rollover", () => {
    const errorMessage = "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at 11:31 PM.";
    expect(extractCodexRetryNotBefore({ errorMessage }, new Date(2026, 10, 5, 23, 59))?.getTime()).toBe(
      new Date(2026, 10, 6, 23, 31).getTime(),
    );
  });

  it("extracts the retry time from the subscription usage-limit wording", () => {
    // ChatGPT Plus wording reported in #15613: no model name, no
    // "switch to another model" clause, and a zone-less local reset clock.
    const errorMessage = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 8:13 PM.";
    vi.stubEnv("TZ", "America/Chicago");
    const now = new Date("2026-10-09T00:45:00.000Z");

    expect(isCodexProviderQuotaError({ errorMessage })).toBe(true);
    expect(extractCodexRetryNotBefore({ errorMessage }, now)?.toISOString()).toBe(
      "2026-10-09T01:13:00.000Z",
    );
  });

  it("rolls a past subscription reset clock to the next local day", () => {
    const errorMessage = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 8:13 PM.";
    vi.stubEnv("TZ", "America/Chicago");
    const now = new Date("2026-10-09T02:00:00.000Z");

    expect(extractCodexRetryNotBefore({ errorMessage }, now)?.toISOString()).toBe(
      "2026-10-10T01:13:00.000Z",
    );
  });

  it("parses an explicit timezone hint on the subscription wording", () => {
    const errorMessage = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 11:31 PM (America/Chicago).";
    const now = new Date("2026-04-23T03:29:02.000Z");

    expect(extractCodexRetryNotBefore({ errorMessage }, now)?.toISOString()).toBe(
      "2026-04-23T04:31:00.000Z",
    );
  });

  it("returns no retry time for the subscription wording without a clock", () => {
    const errorMessage = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) to keep going.";

    expect(extractCodexRetryNotBefore({ errorMessage })).toBeNull();
  });

  it("classifies model-capacity messages as provider quota without reset metadata", () => {
    const errorMessage = "The requested model is at capacity. Please try again later.";

    expect(isCodexProviderQuotaError({ errorMessage })).toBe(true);
    expect(isCodexTransientUpstreamError({ errorMessage })).toBe(false);
    expect(extractCodexRetryNotBefore({ errorMessage })).toBeNull();
  });

  it("parses explicit timezone hints on usage-limit retry windows", () => {
    const errorMessage = "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at 11:31 PM (America/Chicago).";
    const now = new Date("2026-04-23T03:29:02.000Z");

    expect(extractCodexRetryNotBefore({ errorMessage }, now)?.toISOString()).toBe(
      "2026-04-23T04:31:00.000Z",
    );
  });

  it("does not classify deterministic compaction errors as transient", () => {
    expect(
      isCodexTransientUpstreamError({
        errorMessage: [
          "Error running remote compact task: {",
          '  "error": {',
          '    "message": "Unknown parameter: \'prompt_cache_retention\'.",',
          '    "type": "invalid_request_error",',
          '    "param": "prompt_cache_retention",',
          '    "code": "unknown_parameter"',
          "  }",
          "}",
        ].join("\n"),
      }),
    ).toBe(false);
  });
});
