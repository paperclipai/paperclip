import { describe, expect, it } from "vitest";
import {
  claudeModelUsageTotals,
  parseClaudeStreamJson,
  detectClaudeLoginRequired,
  extractClaudeRetryNotBefore,
  isClaudeProviderQuotaError,
  isClaudeTransientUpstreamError,
  isClaudePoisonedPreviousMessageIdError,
  isClaudeRefusalResult,
  isClaudeUnknownSessionError,
  isClaudeImageProcessingError,
  isClaudeModelNotFoundError,
} from "./parse.js";

describe("detectClaudeLoginRequired", () => {
  it("classifies Claude's invalid API key login prompt as auth required", () => {
    expect(
      detectClaudeLoginRequired({
        parsed: null,
        stdout: "",
        stderr: "Invalid API key · Please run /login",
      }),
    ).toEqual({ requiresLogin: true, loginUrl: null });
  });

  it("does not classify a bare invalid API key as the Claude login flow", () => {
    expect(
      detectClaudeLoginRequired({
        parsed: null,
        stdout: "",
        stderr: "Invalid API key",
      }).requiresLogin,
    ).toBe(false);
  });

  it("classifies an invalid or expired OAuth bearer token as login required", () => {
    // Grounded on the real Claude CLI output for CLAUDE_CODE_OAUTH_TOKEN=invalid:
    // the result event carries a 401 authentication failure and an "Invalid
    // bearer token" message. This is an auth failure, not a probe that could not
    // run, so the detector must classify it as login required.
    const parsed = {
      is_error: true,
      subtype: "success",
      api_error_status: 401,
      error: "authentication_failed",
      result: "Failed to authenticate. API Error: 401 Invalid bearer token",
    };
    expect(
      detectClaudeLoginRequired({
        parsed,
        stdout:
          '{"type":"assistant","message":{"content":[{"type":"text","text":"Failed to authenticate. API Error: 401 Invalid bearer token"}]},"error":"authentication_failed"}',
        stderr: "",
      }).requiresLogin,
    ).toBe(true);
  });

  it("does not route an invalid token to the transient or quota classifiers", () => {
    // An auth failure must win over the transient and quota lanes, so a run
    // surfaces login required instead of a retry.
    const input = {
      parsed: {
        is_error: true,
        result: "Failed to authenticate. API Error: 401 Invalid bearer token",
      },
      stdout: "",
      stderr: "",
    };
    expect(isClaudeTransientUpstreamError(input)).toBe(false);
    expect(isClaudeProviderQuotaError(input)).toBe(false);
  });

  it("classifies an expired or revoked token in the parsed result as login required", () => {
    // The result event marks the run as a failure and reports an expired token.
    // This is a token failure, so the detector classifies it as login required.
    const parsed = {
      is_error: true,
      subtype: "success",
      result: "Failed to authenticate. Your OAuth access token is expired.",
    };
    expect(
      detectClaudeLoginRequired({ parsed, stdout: "", stderr: "" }).requiresLogin,
    ).toBe(true);
  });

  it("does not classify a successful probe whose assistant text repeats a token phrase", () => {
    // A healthy run can print an auth phrase in its answer text. The parsed
    // result is a success, so the token-failure markers must not fire on the raw
    // stdout assistant event.
    const parsed = {
      is_error: false,
      subtype: "success",
      result: "hello",
    };
    expect(
      detectClaudeLoginRequired({
        parsed,
        stdout:
          '{"type":"assistant","message":{"content":[{"type":"text","text":"The phrase authentication_failed means an invalid bearer token."}]}}',
        stderr: "",
      }).requiresLogin,
    ).toBe(false);
  });

  it("does not classify a success whose result text repeats a token phrase", () => {
    // The model's own answer repeats a token phrase, so the phrase lands in the
    // parsed result. The run is a success, so the failure gate keeps it healthy.
    const parsed = {
      is_error: false,
      subtype: "success",
      result: "Sure. An invalid bearer token means authentication_failed.",
    };
    expect(
      detectClaudeLoginRequired({ parsed, stdout: "", stderr: "" }).requiresLogin,
    ).toBe(false);
  });

  it("keeps a transient failure with an assistant token phrase on the transient lane", () => {
    // The run fails on a 503 transient error. The token phrase appears only in
    // the raw stdout assistant event, not the parsed result, so the run stays
    // transient and never classifies as login required.
    const input = {
      parsed: {
        is_error: true,
        subtype: "error_during_execution",
        result: "API Error: 503 service unavailable",
      },
      stdout:
        '{"type":"assistant","message":{"content":[{"type":"text","text":"authentication_failed: the bearer token is invalid"}]}}',
      stderr: "",
    };
    expect(detectClaudeLoginRequired(input).requiresLogin).toBe(false);
    expect(isClaudeTransientUpstreamError(input)).toBe(true);
  });

  it("does not treat a bare token phrase in raw stdout with no parsed result as login required", () => {
    // Untrusted stdout alone must not satisfy a token-failure marker. Only the
    // parsed terminal result fields of a failed run can trip the token markers.
    expect(
      detectClaudeLoginRequired({
        parsed: null,
        stdout: "authentication_failed while the assistant called a tool",
        stderr: "",
      }).requiresLogin,
    ).toBe(false);
  });

  it("does not classify 'Unauthorized' quoted in a tool-result transcript event as login required (AUR-1817)", () => {
    // Real incident, run b2bc3199: a tool result unrelated to auth (a Traefik
    // probe reading a 401 off an unrelated router) quoted "401 Unauthorized".
    // The login-prompt marker used to scan the raw stdout transcript for that
    // word regardless of which event carried it, vetoing the run's own result
    // event, which reported a session-limit quota failure.
    const parsed = {
      is_error: true,
      subtype: "success",
      api_error_status: 429,
      result: "You've hit your session limit · resets 4:20am (Europe/Zurich)",
    };
    const stdout = [
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              content: "=== TCP-Router (HostSNI-abhaengig)? ===\n401 Unauthorized\n",
            },
          ],
        },
      }),
      JSON.stringify({ type: "result", ...parsed }),
    ].join("\n");

    const input = { parsed, stdout, stderr: "" };
    expect(detectClaudeLoginRequired(input).requiresLogin).toBe(false);
    expect(isClaudeProviderQuotaError(input)).toBe(true);
  });

  it("still classifies a login prompt the CLI printed as plain text before any stream event", () => {
    // A CLI that refuses to start at all writes its login nudge directly to
    // stdout, before any `--output-format stream-json` event exists. That text
    // is not an assistant/tool event, so it must stay visible to the
    // login-prompt marker even though the marker no longer scans raw stdout.
    expect(
      detectClaudeLoginRequired({
        parsed: null,
        stdout: "Please log in with `claude login` to continue.",
        stderr: "",
      }).requiresLogin,
    ).toBe(true);
  });

  it("still finds a login URL quoted in the transcript even though requiresLogin ignores it", () => {
    // extractClaudeLoginUrl keeps its own broad scope over stdout + stderr.
    // Narrowing the login-prompt marker to the error surface must not narrow
    // this lookup too, or a real login URL sitting in an assistant event would
    // stop resolving.
    const parsed = { is_error: false, subtype: "success", result: "done" };
    const stdout = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Visit https://claude.ai/login to re-authenticate." },
        ],
      },
    });
    const result = detectClaudeLoginRequired({ parsed, stdout, stderr: "" });
    expect(result.requiresLogin).toBe(false);
    expect(result.loginUrl).toBe("https://claude.ai/login");
  });
});

describe("isClaudeModelNotFoundError", () => {
  it("detects model resolution failures from structured and fallback output", () => {
    expect(isClaudeModelNotFoundError({
      parsed: {
        result: "API Error: 404 model not found: claude-haiku-4-6",
      },
    })).toBe(true);
    expect(isClaudeModelNotFoundError({
      stderr: "Unknown model claude-haiku-4-6",
    })).toBe(true);
  });

  it("does not classify unrelated provider failures as model resolution errors", () => {
    expect(isClaudeModelNotFoundError({
      errorMessage: "API Error: 503 service unavailable",
    })).toBe(false);
  });
});

describe("isClaudeTransientUpstreamError", () => {
  it("classifies the 'out of extra usage' subscription window failure as provider quota", () => {
    expect(
      isClaudeProviderQuotaError({
        errorMessage: "You're out of extra usage · resets 4pm (America/Chicago)",
      }),
    ).toBe(true);
    expect(
      isClaudeProviderQuotaError({
        parsed: {
          is_error: true,
          result: "You're out of extra usage. Resets at 4pm (America/Chicago).",
        },
      }),
    ).toBe(true);
    expect(
      isClaudeTransientUpstreamError({
        errorMessage: "You're out of extra usage · resets 4pm (America/Chicago)",
      }),
    ).toBe(false);
  });

  it("classifies Claude session-limit windows as provider quota and extracts the retry time", () => {
    const now = new Date("2026-04-22T15:15:00.000Z");
    const errorMessage = "You've hit your session limit - resets at 4pm (America/Chicago).";

    expect(isClaudeProviderQuotaError({ errorMessage })).toBe(true);
    expect(isClaudeTransientUpstreamError({ errorMessage })).toBe(false);
    expect(extractClaudeRetryNotBefore({ errorMessage }, now)?.toISOString()).toBe(
      "2026-04-22T21:00:00.000Z",
    );
  });

  it("classifies the qualifier-less limit wording as provider quota and extracts the retry time", () => {
    // Current Claude CLI phrasing: no "session"/"usage" qualifier before "limit".
    const now = new Date("2026-08-28T22:30:00.000Z");
    const errorMessage = "You've hit your limit · resets 2:30am (UTC)";

    expect(isClaudeProviderQuotaError({ errorMessage })).toBe(true);
    expect(isClaudeTransientUpstreamError({ errorMessage })).toBe(false);
    expect(extractClaudeRetryNotBefore({ errorMessage }, now)?.toISOString()).toBe(
      "2026-08-29T02:30:00.000Z",
    );
  });

  it("classifies the hyphenated 5-hour limit wording as provider quota and extracts the retry time", () => {
    const now = new Date("2026-10-28T16:13:00.000Z");
    const errorMessage = "You've hit your 5-hour limit · resets 5:30pm (Europe/Bratislava)";

    expect(isClaudeProviderQuotaError({ errorMessage })).toBe(true);
    expect(isClaudeTransientUpstreamError({ errorMessage })).toBe(false);
    expect(extractClaudeRetryNotBefore({ errorMessage }, now)?.toISOString()).toBe(
      "2026-10-28T16:30:00.000Z",
    );
  });

  it("classifies Anthropic API rate_limit_error and overloaded_error as transient", () => {
    expect(
      isClaudeTransientUpstreamError({
        parsed: {
          is_error: true,
          errors: [{ type: "rate_limit_error", message: "Rate limit reached for requests." }],
        },
      }),
    ).toBe(true);
    expect(
      isClaudeTransientUpstreamError({
        parsed: {
          is_error: true,
          errors: [{ type: "overloaded_error", message: "Overloaded" }],
        },
      }),
    ).toBe(true);
    expect(
      isClaudeTransientUpstreamError({
        stderr: "HTTP 429: Too Many Requests",
      }),
    ).toBe(true);
    expect(
      isClaudeTransientUpstreamError({
        stderr: "Bedrock ThrottlingException: slow down",
      }),
    ).toBe(true);
  });

  it("classifies the subscription 5-hour / weekly limit wording as provider quota", () => {
    expect(
      isClaudeProviderQuotaError({
        errorMessage: "Claude usage limit reached — weekly limit reached. Try again in 2 days.",
      }),
    ).toBe(true);
    expect(
      isClaudeProviderQuotaError({
        errorMessage: "5-hour limit reached.",
      }),
    ).toBe(true);
  });

  it("does not classify login/auth failures as transient", () => {
    expect(
      isClaudeTransientUpstreamError({
        stderr: "Please log in. Run `claude login` first.",
      }),
    ).toBe(false);
  });

  it("does not classify max-turns or unknown-session as transient", () => {
    expect(
      isClaudeTransientUpstreamError({
        parsed: { subtype: "error_max_turns", result: "Maximum turns reached." },
      }),
    ).toBe(false);
    expect(
      isClaudeTransientUpstreamError({
        parsed: {
          result: "No conversation found with session id abc-123",
          errors: [{ message: "No conversation found with session id abc-123" }],
        },
      }),
    ).toBe(false);
  });

  it("does not classify deterministic validation errors as transient", () => {
    expect(
      isClaudeTransientUpstreamError({
        errorMessage: "Invalid request_error: Unknown parameter 'foo'.",
      }),
    ).toBe(false);
  });

  it("does not classify poisoned previous_message_id errors as transient", () => {
    expect(
      isClaudeTransientUpstreamError({
        parsed: {
          subtype: "success",
          is_error: true,
          result: "API Error: 400 diagnostics.previous_message_id: must be the `id` from a prior /v1/messages response (starts with `msg_`)",
        },
      }),
    ).toBe(false);
  });
});

describe("isClaudePoisonedPreviousMessageIdError", () => {
  it("detects the previous_message_id 400 error in the result field", () => {
    expect(
      isClaudePoisonedPreviousMessageIdError({
        subtype: "success",
        is_error: true,
        result: "API Error: 400 diagnostics.previous_message_id: must be the `id` from a prior /v1/messages response (starts with `msg_`)",
      }),
    ).toBe(true);
  });

  it("detects the error in the errors array", () => {
    expect(
      isClaudePoisonedPreviousMessageIdError({
        is_error: true,
        result: "",
        errors: [{ message: "400 diagnostics.previous_message_id: must be the `id` from a prior /v1/messages response (starts with `msg_`)" }],
      }),
    ).toBe(true);
  });

  it("returns false for unrelated errors", () => {
    expect(
      isClaudePoisonedPreviousMessageIdError({
        is_error: true,
        result: "No conversation found with session id abc-123",
      }),
    ).toBe(false);
  });

  it("returns false for empty parsed result", () => {
    expect(isClaudePoisonedPreviousMessageIdError({})).toBe(false);
  });
});

describe("isClaudeRefusalResult", () => {
  it("detects stop_reason: refusal even on a clean (is_error=false) result", () => {
    expect(
      isClaudeRefusalResult({
        type: "result",
        subtype: "success",
        is_error: false,
        stop_reason: "refusal",
        result: "",
      }),
    ).toBe(true);
  });

  it("detects the camelCase stopReason variant", () => {
    expect(isClaudeRefusalResult({ stopReason: "refusal" })).toBe(true);
  });

  it("detects subtype: model_refusal", () => {
    expect(
      isClaudeRefusalResult({ subtype: "model_refusal", is_error: false }),
    ).toBe(true);
  });

  it("is case-insensitive and tolerant of surrounding whitespace", () => {
    expect(isClaudeRefusalResult({ stop_reason: "  Refusal " })).toBe(true);
  });

  it("returns false for ordinary successful turns", () => {
    expect(
      isClaudeRefusalResult({
        subtype: "success",
        is_error: false,
        stop_reason: "end_turn",
        result: "Here is your answer.",
      }),
    ).toBe(false);
  });

  it("returns false for max-turns and other stop reasons", () => {
    expect(isClaudeRefusalResult({ stop_reason: "max_turns" })).toBe(false);
    expect(isClaudeRefusalResult({ subtype: "error_max_turns" })).toBe(false);
  });

  it("returns false for null/empty parsed result", () => {
    expect(isClaudeRefusalResult(null)).toBe(false);
    expect(isClaudeRefusalResult({})).toBe(false);
  });
});

describe("isClaudeUnknownSessionError", () => {
  it("detects the legacy 'no conversation found' message", () => {
    expect(
      isClaudeUnknownSessionError({
        result: "Error: No conversation found with session id 1234",
      }),
    ).toBe(true);
  });

  it("detects 'session ... not found' style errors", () => {
    expect(
      isClaudeUnknownSessionError({
        errors: [{ message: "Session abc123 not found" }],
      }),
    ).toBe(true);
  });

  it("detects '--resume requires a valid session' validation error from non-UUID input", () => {
    expect(
      isClaudeUnknownSessionError({
        errors: [
          {
            message:
              'Error: --resume requires a valid session ID or session title when used with --print. Usage: claude -p --resume <session-id|title>. Provided value "ses_268c2d0a5ffemYbEaeG7c86Uvo" is not a UUID and does not match any session title.',
          },
        ],
      }),
    ).toBe(true);
  });

  it("returns false for unrelated error text", () => {
    expect(
      isClaudeUnknownSessionError({
        result: "Some other failure",
        errors: [{ message: "Network timeout" }],
      }),
    ).toBe(false);
  });
});

describe("isClaudeImageProcessingError", () => {
  it("detects the 'Could not process image' 400 error in the result field", () => {
    expect(
      isClaudeImageProcessingError({
        subtype: "success",
        is_error: true,
        result: "API Error: 400 Could not process image: image source URL has expired",
      }),
    ).toBe(true);
  });

  it("detects the error in the errors array", () => {
    expect(
      isClaudeImageProcessingError({
        is_error: true,
        result: "",
        errors: [{ message: "400 Could not process image" }],
      }),
    ).toBe(true);
  });

  it("is case-insensitive", () => {
    expect(
      isClaudeImageProcessingError({
        is_error: true,
        result: "could not process image attached to message",
      }),
    ).toBe(true);
  });

  it("returns false for unrelated errors", () => {
    expect(
      isClaudeImageProcessingError({
        is_error: true,
        result: "No conversation found with session id abc-123",
      }),
    ).toBe(false);
  });

  it("returns false for empty parsed result", () => {
    expect(isClaudeImageProcessingError({})).toBe(false);
  });
});

describe("extractClaudeRetryNotBefore", () => {
  it("parses the 'resets 4pm' hint in its explicit timezone", () => {
    const now = new Date("2026-04-22T15:15:00.000Z");
    const extracted = extractClaudeRetryNotBefore(
      { errorMessage: "You're out of extra usage · resets 4pm (America/Chicago)" },
      now,
    );
    expect(extracted?.toISOString()).toBe("2026-04-22T21:00:00.000Z");
  });

  it("rolls forward past midnight when the reset time has already passed today", () => {
    const now = new Date("2026-04-22T23:30:00.000Z");
    const extracted = extractClaudeRetryNotBefore(
      { errorMessage: "Usage limit reached. Resets at 3:15 AM (UTC)." },
      now,
    );
    expect(extracted?.toISOString()).toBe("2026-04-23T03:15:00.000Z");
  });

  it("returns null when no reset hint is present", () => {
    expect(
      extractClaudeRetryNotBefore({ errorMessage: "Overloaded. Try again later." }, new Date()),
    ).toBeNull();
  });
});

describe("claudeModelUsageTotals", () => {
  it("sums per-model usage across models and counts cache writes as input", () => {
    const totals = claudeModelUsageTotals({
      "claude-fable-5": {
        inputTokens: 100,
        outputTokens: 70_000,
        cacheReadInputTokens: 250_000,
        cacheCreationInputTokens: 4_000,
        costUSD: 1.2,
      },
      "claude-haiku-4-5": {
        inputTokens: 50,
        outputTokens: 7_000,
        cacheReadInputTokens: 10_000,
        cacheCreationInputTokens: 500,
        costUSD: 0.05,
      },
    });
    expect(totals).toEqual({
      inputTokens: 4_650,
      outputTokens: 77_000,
      cachedInputTokens: 260_000,
    });
  });

  it("returns null for missing or empty modelUsage", () => {
    expect(claudeModelUsageTotals(undefined)).toBeNull();
    expect(claudeModelUsageTotals({})).toBeNull();
  });
});

describe("parseClaudeStreamJson usage extraction", () => {
  const resultEvent = (extra: Record<string, unknown>) =>
    JSON.stringify({
      type: "result",
      subtype: "success",
      session_id: "sess-1",
      result: "done",
      total_cost_usd: 1.25,
      usage: { input_tokens: 10, output_tokens: 1_800, cache_read_input_tokens: 20 },
      ...extra,
    });

  it("prefers modelUsage totals over the main-loop usage block and marks them per-run", () => {
    const parsed = parseClaudeStreamJson(
      `${resultEvent({
        modelUsage: {
          "claude-fable-5": {
            inputTokens: 90,
            outputTokens: 77_000,
            cacheReadInputTokens: 300_000,
            cacheCreationInputTokens: 2_000,
          },
        },
      })}\n`,
    );
    expect(parsed.usage).toEqual({
      inputTokens: 2_090,
      outputTokens: 77_000,
      cachedInputTokens: 300_000,
    });
    expect(parsed.usageBasis).toBe("per_run");
    expect(parsed.costUsd).toBeCloseTo(1.25);
  });

  it("falls back to the result usage block when modelUsage is absent", () => {
    const parsed = parseClaudeStreamJson(`${resultEvent({})}\n`);
    expect(parsed.usage).toEqual({
      inputTokens: 10,
      outputTokens: 1_800,
      cachedInputTokens: 20,
    });
    expect(parsed.usageBasis).toBe("per_run");
  });
});

describe("interrupted Claude accounting", () => {
  it("retains partial usage and replaces repeated message snapshots", () => {
    const events = [
      { type: "assistant", message: { id: "m1", usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 40, output_tokens: 3 } } },
      { type: "assistant", message: { id: "m1", usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 40, output_tokens: 7 } } },
      { type: "assistant", message: { id: "m2", usage: { input_tokens: 5, output_tokens: 2 } } },
    ];
    const parsed = parseClaudeStreamJson(events.map((event) => JSON.stringify(event)).join("\n"));
    expect(parsed.usage).toEqual({ inputTokens: 35, cachedInputTokens: 40, outputTokens: 9 });
    expect(parsed.usageBasis).toBe("per_run");
    expect(parsed.costUsd).toBeNull();
  });

  it("preserves URL-backed inline image blocks interleaved between assistant text blocks", () => {
    const events = [
      {
        type: "assistant",
        message: {
          id: "m-img",
          content: [
            { type: "text", text: "Before image:" },
            { type: "image", source: { type: "url", url: "https://cdn.example.test/chart.png" } },
            { type: "image", source: { type: "url", url: "javascript:alert(1)" } },
            { type: "text", text: "After image." },
          ],
        },
      },
    ];
    const parsed = parseClaudeStreamJson(events.map((event) => JSON.stringify(event)).join("\n"));
    expect(parsed.summary).toBe(
      "Before image:\n\n![image](https://cdn.example.test/chart.png)\n\nAfter image.",
    );
  });

  it("preserves inline image embeds when a successful text-only result event follows", () => {
    const events = [
      {
        type: "assistant",
        message: {
          id: "m-img-result",
          content: [
            { type: "text", text: "Before image:" },
            { type: "image", source: { type: "url", url: "https://cdn.example.test/chart.png" } },
            { type: "text", text: "After image." },
          ],
        },
      },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "sess-img-1",
        result: "Before image:\n\nAfter image.",
        usage: { input_tokens: 10, output_tokens: 20 },
      },
    ];
    const parsed = parseClaudeStreamJson(events.map((event) => JSON.stringify(event)).join("\n"));
    expect(parsed.summary).toBe(
      "Before image:\n\n![image](https://cdn.example.test/chart.png)\n\nAfter image.",
    );
  });
});
