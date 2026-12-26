import { describe, expect, it } from "vitest";
import { readProviderFailure } from "../contracts/provider-failure.generated.js";
import { acpxProviderFailure, acpxTerminalResult } from "./acpx/provider-failure.js";
import { codexProviderFailure } from "./codex/provider-failure.js";
import { isOpenCodeContextOverflowError, openCodeProviderFailure } from "./opencode/provider-failure.js";
import { createProviderFailure, providerFailureFromError } from "./provider-failure.js";

describe("provider failure boundary", () => {
  const message = "API error: 429 This request would exceed your account's rate limit. Please try again later · model not changed";
  const acp = { code: -32603, message: "Internal error", data: { details: message, prompt: "private request body" } };

  it.each(["startup", "turn"] as const)("preserves Claude's nested ACP explanation during %s", phase => {
    const error = Object.assign(new Error("ACPX session ensure failed"), { cause: { acp } });
    expect(acpxProviderFailure(error, "claude", phase)).toEqual({ schema: "paperclip.provider-failure.v1",
      provider: "anthropic", phase, category: "rate_limit", message, httpStatus: 429, retryability: "unknown" });
    expect(JSON.stringify(acpxProviderFailure(error, "claude", phase))).not.toContain("private request body");
  });

  it("preserves unknown provider explanations without English-message classification", () => {
    const failure = acpxProviderFailure({ ...acp, data: { details: "Unrecognized upstream failure 🚀" } }, "kimi", "turn");
    expect(failure).toMatchObject({ provider: "kimi", category: "unknown", message: "Unrecognized upstream failure 🚀", retryability: "unknown" });
    expect(acpxProviderFailure(new Error("internal runtime failure"), "claude", "startup")).toBeNull();
  });

  it("classifies typed ACP errors and leaves untyped ones unknown", () => {
    const rejected = (code: number, message: string, data?: unknown) =>
      Object.assign(new Error(message), { code, ...(data === undefined ? {} : { data }) });
    // Claude ACP attaches the SDK error kind to ACP error data.
    expect(acpxProviderFailure(rejected(-32603, "Internal error", { errorKind: "billing_error" }), "claude", "startup"))
      .toMatchObject({ category: "quota_exhausted", providerCode: "billing_error", message: "Internal error", retryability: "requires_action" });
    expect(acpxProviderFailure(rejected(-32603, "Internal error", { errorKind: "rate_limit" }), "claude", "startup"))
      .toMatchObject({ category: "rate_limit", providerCode: "rate_limit" });
    // A JSON provider body becomes ACP error data on the agent side.
    expect(acpxProviderFailure(rejected(-32603, "Internal error",
      { type: "error", error: { type: "rate_limit_error", message: "Usage limit reached." } }), "claude", "startup"))
      .toMatchObject({ category: "rate_limit", providerCode: "rate_limit_error", message: "Usage limit reached." });
    // ACP's reserved authentication-required code, as Pi and Claude raise it.
    const auth = "Authentication required: Bind the configured OpenRouter API credential to this Paperclip runtime.";
    expect(acpxProviderFailure(rejected(-32000, auth, { authMethods: [{ id: "openrouter" }] }), "pi", "startup"))
      .toEqual({ schema: "paperclip.provider-failure.v1", provider: "pi", phase: "startup", category: "authentication",
        message: auth, retryability: "requires_action" });
    for (const data of [{ details: "Query closed before response received" }, { errorKind: "server_error" }, { errorKind: "constructor" }]) {
      expect(acpxProviderFailure(rejected(-32603, "Internal error", data), "claude", "startup"))
        .toMatchObject({ category: "unknown", retryability: "unknown" });
    }
  });

  it("keeps a plain error's own redacted message only when asked", () => {
    const secret = "fixture-launch-secret";
    const error = new Error(`Claude Code initialization failed for ${secret} with sk-ant-api03-fixtureprivatecredential`);
    expect(acpxProviderFailure(error, "claude", "startup", { ANTHROPIC_API_KEY: secret })).toBeNull();
    const failure = acpxProviderFailure(error, "claude", "startup", { ANTHROPIC_API_KEY: secret }, true);
    expect(failure).toMatchObject({ provider: "anthropic", phase: "startup", category: "unknown",
      message: "Claude Code initialization failed for [REDACTED] with [REDACTED]" });
    expect(JSON.stringify(failure)).not.toMatch(/fixture-launch-secret|fixtureprivatecredential/);
    expect(acpxProviderFailure(new Error(""), "claude", "startup", {}, true)).toBeNull();
  });

  it("keeps a typed ACP session limit's provider title and classifies an exhausted allowance", () => {
    const generic = "ACP agent reported a terminal limit failure.";
    const failed = { status: "failed", error: { code: "RUNTIME", message: generic } };
    const terminal = (title: string, category = "limit") =>
      acpxTerminalResult(failed, "claude", { ANTHROPIC_API_KEY: "fixture-secret" }, { category, title, details: "private stack fixture-secret" });
    expect(terminal("You've hit your session limit · resets 2am (UTC)")).toMatchObject({ status: "failed", error: { providerFailure: {
      provider: "anthropic", phase: "turn", category: "quota_exhausted", retryability: "requires_action",
      message: "You've hit your session limit · resets 2am (UTC)" } } });
    expect(terminal("The Claude account has no available quota.")).toMatchObject({ error: { providerFailure: { category: "quota_exhausted" } } });
    expect(terminal("Claude is temporarily rate limited.")).toMatchObject({ error: { providerFailure: { category: "rate_limit" } } });
    // Context, turn and configured budget limits are not an account allowance.
    for (const title of ["This Claude turn reached its configured limit.", "This Claude session reached its configured budget.", "Context window limit exceeded"]) {
      expect(terminal(title)).toMatchObject({ error: { providerFailure: { category: "unknown", message: title } } });
    }
    expect(terminal("You've hit your session limit", "request")).toMatchObject({ error: { providerFailure: { category: "unknown" } } });
    expect(JSON.stringify(terminal("You've hit your session limit"))).not.toMatch(/fixture-secret|private stack/);
    // Without the typed callback the generic terminal stays unclassified.
    expect(acpxTerminalResult(failed, "claude")).toMatchObject({ error: { providerFailure: { category: "unknown", message: generic } } });
    // The thrown form of the same terminal is classified the same way.
    expect(acpxProviderFailure(new Error(generic), "claude", "turn", {}, false, { category: "limit", title: "Claude is temporarily rate limited." }))
      .toMatchObject({ category: "rate_limit", message: "Claude is temporarily rate limited." });
  });

  it("classifies typed ACP access session failures into authentication or permission and strips generic ACPX wrappers", () => {
    const generic = "ACP agent reported a terminal access failure.";
    const failed = { status: "failed", error: { code: "RUNTIME", message: generic } };
    const loginTitle = "Not logged in · Please run /login";
    expect(acpxTerminalResult(failed, "claude", {}, { category: "access", title: loginTitle, details: "private diagnostic" }))
      .toMatchObject({
        status: "failed",
        error: {
          providerFailure: {
            provider: "anthropic",
            phase: "turn",
            category: "authentication",
            retryability: "requires_action",
            message: loginTitle,
          },
        },
      });
    expect(acpxProviderFailure(new Error(generic), "claude", "turn", {}, false, { category: "access", title: loginTitle }))
      .toMatchObject({ category: "authentication", retryability: "requires_action", message: loginTitle });
    expect(acpxProviderFailure(new Error("ACPX agent reported a terminal access failure"), "codex", "turn", {}, false,
      { category: "access", title: "Please sign in to continue." }))
      .toMatchObject({ provider: "openai", category: "authentication", retryability: "requires_action", message: "Please sign in to continue." });
    expect(acpxTerminalResult(failed, "claude", {}, { category: "access", title: "Organization does not allow OAuth (oauth_org_not_allowed)" }))
      .toMatchObject({ error: { providerFailure: { category: "authentication", retryability: "requires_action" } } });
    expect(acpxTerminalResult(failed, "claude", {}, { category: "access", title: "Invalid API key · Please run /login" }))
      .toMatchObject({ error: { providerFailure: { category: "authentication", retryability: "requires_action" } } });
    for (const title of [
      "Incorrect API key provided",
      "auth error code: invalid_api_key",
      "unexpected status 401 Unauthorized: Incorrect API key provided, auth error code: invalid_api_key",
      "OAuth token has expired. Please obtain a new token or refresh your existing token.",
      "OAuth failed: refresh_token_invalidated",
      "Failed to authenticate",
    ]) {
      expect(acpxTerminalResult(failed, "codex", {}, { category: "access", title }))
        .toMatchObject({ error: { providerFailure: { provider: "openai", category: "authentication", retryability: "requires_action", message: title } } });
    }
    expect(acpxTerminalResult(failed, "codex", {}, { category: "access", title: "Codex turn failed", details: "auth error code: invalid_api_key" }))
      .toMatchObject({ error: { providerFailure: { provider: "openai", category: "authentication", retryability: "requires_action", message: "Codex turn failed" } } });
    // Uncued access failures stay unknown rather than prescribing sign-in permanently.
    expect(acpxTerminalResult(failed, "claude", {}, { category: "access", title: "Access check failed." }))
      .toMatchObject({ error: { providerFailure: { category: "unknown", retryability: "unknown", message: "Access check failed." } } });
    for (const title of [
      "403 Forbidden: You do not have access to this resource.",
      "Permission denied for this workspace.",
      "Your organization does not allow access to this project.",
      "Not authorized for the requested resource.",
    ]) {
      expect(acpxTerminalResult(failed, "claude", {}, { category: "access", title }))
        .toMatchObject({ error: { providerFailure: { category: "permission", retryability: "requires_action", message: title } } });
    }
    // Fallback when ownMessage is true and the CLI directly emits missing-login text without AIR metadata.
    expect(acpxProviderFailure(new Error(loginTitle), "claude", "turn", {}, true))
      .toMatchObject({ provider: "anthropic", category: "authentication", retryability: "requires_action", message: loginTitle });
    expect(acpxProviderFailure(new Error(loginTitle), "claude", "turn", {}, false)).toBeNull();
  });

  it("classifies Claude's rejection of the selected model as an unavailable model", () => {
    const generic = "ACP agent reported a terminal request failure.";
    const failed = { status: "failed", error: { code: "RUNTIME", message: generic } };
    // The AIR sessionFailure claude-agent-acp 0.73.0 returns for an unknown model (live probe, 2026-11-10).
    const title = "There's an issue with the selected model (chaos-missing-model-abc12345). It may not exist or you may not have access to it. Run --model to pick a different model.";
    expect(acpxTerminalResult(failed, "claude", {}, { category: "request", title })).toMatchObject({ status: "failed", error: { providerFailure: {
      provider: "anthropic", phase: "turn", category: "model_unavailable", retryability: "requires_action", message: title } } });
    // The thrown form of the same terminal is classified the same way.
    expect(acpxProviderFailure(new Error(generic), "claude", "turn", {}, false, { category: "request", title }))
      .toMatchObject({ category: "model_unavailable", retryability: "requires_action" });
    // Another category, another agent, or another request failure stays unknown.
    for (const [agent, category, text] of [["claude", "service", title], ["codex", "request", title],
      ["claude", "request", "Claude could not process this request."]] as const) {
      expect(acpxTerminalResult(failed, agent, {}, { category, title: text })).toMatchObject({ error: { providerFailure: { category: "unknown" } } });
    }
  });

  it("classifies an out-of-credits Codex terminal as an exhausted allowance (#20506)", () => {
    const generic = "ACP agent reported a terminal failure.";
    const failed = { status: "failed", error: { code: "RUNTIME", message: generic } };
    expect(acpxTerminalResult(failed, "codex", {}, { category: "limit", title: "Your workspace is out of credits" }))
      .toMatchObject({ status: "failed", error: { providerFailure: {
        provider: "openai", phase: "turn", category: "quota_exhausted", retryability: "requires_action",
        message: `${generic}\nYour workspace is out of credits` } } });
    expect(acpxProviderFailure(new Error("Your workspace is out of credits"), "codex", "turn", {}, true))
      .toMatchObject({ category: "quota_exhausted", provider: "openai" });
    for (const title of ["This Codex session reached its configured budget.", "Codex hit a context window limit"]) {
      expect(acpxTerminalResult(failed, "codex", {}, { category: "limit", title }))
        .toMatchObject({ error: { providerFailure: { category: "unknown" } } });
    }
  });

  it("keeps the ACPX terminal cause when the raw result exceeds its payload limit", () => {
    const terminal = acpxTerminalResult({ status: "failed", error: { ...acp,
      data: { ...acp.data, responseBody: "private-body".repeat(7000) } } }, "claude");
    expect(terminal).toMatchObject({ status: "failed", omitted: true, error: { providerFailure: { message, httpStatus: 429 } } });
    expect(JSON.stringify(terminal)).not.toContain("private-body");
  });

  it("distinguishes structured OpenAI quota failures from rate limits", () => {
    const error = { message: JSON.stringify({ type: "error", status: 429,
      error: { code: "insufficient_quota", message: "Your current allowance is exhausted." }, request_id: "req_fixture" }) };
    expect(codexProviderFailure(error, "turn")).toMatchObject({ provider: "openai", category: "quota_exhausted",
      httpStatus: 429, message: "Your current allowance is exhausted.", requestId: "req_fixture", retryability: "requires_action" });
    expect(codexProviderFailure({ message: "Rate limited.", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } }, "turn"))
      .toMatchObject({ category: "rate_limit", retryability: "unknown" });

    // Azure OpenAI / Microsoft Foundry camelCase rateLimitExceeded error payloads
    const azureRateLimit = {
      message: JSON.stringify({
        type: "error",
        error: {
          code: "rateLimitExceeded",
          message: "Your requests to gpt-6-luna for gpt-6-luna in eastus2 have exceeded token rate limit of your current AIServices S0 pricing tier. Please retry after 60 seconds.",
        },
      }),
    };
    const parsedAzure = codexProviderFailure(azureRateLimit, "turn");
    expect(parsedAzure).toMatchObject({
      provider: "openai",
      category: "rate_limit",
      providerCode: "rateLimitExceeded",
      retryability: "transient",
    });
    expect(typeof parsedAzure?.retryAt).toBe("string");

    const azureRateLimitWithoutSeconds = {
      message: JSON.stringify({
        type: "error",
        error: {
          code: "rateLimitExceeded",
          message: "Your requests to gpt-6-luna for gpt-6-luna in eastus2 have exceeded token rate limit.",
        },
      }),
    };
    expect(codexProviderFailure(azureRateLimitWithoutSeconds, "turn")).toMatchObject({
      provider: "openai",
      category: "rate_limit",
      providerCode: "rateLimitExceeded",
      retryability: "transient",
    });
  });

  it("classifies OpenRouter's invalid model ID as an unavailable model unless OpenCode allows a retry", () => {
    const data = { message: "openrouter/unavailable-model is not a valid model ID", statusCode: 400 };
    expect(openCodeProviderFailure({ name: "APIError", data: { ...data, isRetryable: false } }, "openrouter"))
      .toMatchObject({ category: "model_unavailable", retryability: "requires_action", httpStatus: 400 });
    expect(openCodeProviderFailure({ name: "APIError", data: { ...data, isRetryable: true } }, "openrouter")?.category)
      .not.toBe("model_unavailable");
  });

  it("classifies OpenCode ContextOverflowError and context_length_exceeded responses", () => {
    const overflowMessage = "That request is too large for this model. Reduce the input or requested output and try again.";
    const failure = openCodeProviderFailure({
      name: "ContextOverflowError",
      data: {
        message: overflowMessage,
        responseBody: JSON.stringify({
          error: {
            message: overflowMessage,
            type: "invalid_request_error",
            param: null,
            code: "context_length_exceeded",
          },
        }),
      },
    }, "paperclip");
    expect(failure).toEqual({
      schema: "paperclip.provider-failure.v1",
      provider: "paperclip",
      phase: "turn",
      category: "invalid_request",
      message: overflowMessage,
      providerCode: "context_length_exceeded",
      retryability: "requires_action",
    });

    expect(isOpenCodeContextOverflowError({
      name: "APIError",
      data: { code: "context_length_exceeded", message: "Request rejected." },
    })).toBe(true);
    expect(openCodeProviderFailure({
      name: "APIError",
      data: { code: "context_length_exceeded", message: "Request rejected." },
    }, "paperclip")).toMatchObject({
      category: "invalid_request",
      providerCode: "context_length_exceeded",
      retryability: "requires_action",
    });

    expect(isOpenCodeContextOverflowError({
      name: "APIError",
      data: {
        message: "Upstream error.",
        responseBody: JSON.stringify({ error: { code: "context_length_exceeded", message: "Too many tokens." } }),
      },
    })).toBe(true);
    expect(openCodeProviderFailure({
      name: "APIError",
      data: {
        message: "Upstream error.",
        responseBody: JSON.stringify({ error: { code: "context_length_exceeded", message: "Too many tokens." } }),
      },
    }, "paperclip")).toMatchObject({
      category: "invalid_request",
      providerCode: "context_length_exceeded",
      retryability: "requires_action",
    });

    expect(isOpenCodeContextOverflowError({
      name: "APIError",
      data: { message: "Prompt is too long for this model." },
    })).toBe(true);
    expect(openCodeProviderFailure({
      name: "APIError",
      data: { message: "Prompt is too long for this model." },
    }, "paperclip")).toMatchObject({
      category: "invalid_request",
      retryability: "requires_action",
    });

    expect(isOpenCodeContextOverflowError({
      name: "APIError",
      data: { statusCode: 400, code: "invalid_request_error", message: "Invalid JSON schema." },
    })).toBe(false);
    expect(openCodeProviderFailure({
      name: "APIError",
      data: { statusCode: 400, code: "invalid_request_error", message: "Invalid JSON schema." },
    }, "paperclip")).toMatchObject({
      category: "unknown",
      providerCode: "invalid_request_error",
      httpStatus: 400,
    });
  });

  it("extracts OpenCode API error fields without copying response bodies or headers", () => {
    const failure = openCodeProviderFailure({ name: "APIError", data: { message: "Service is busy.", statusCode: 503,
      responseBody: "private request", responseHeaders: { authorization: "secret" } } }, "openrouter");
    expect(failure).toMatchObject({ provider: "openrouter", httpStatus: 503, message: "Service is busy.", category: "overloaded" });
    expect(JSON.stringify(failure)).not.toMatch(/private request|secret|responseHeaders/);
  });

  it("reads the upstream status and type from an OpenRouter error OpenCode reports as UnknownError", () => {
    const upstream = "Upstream error from Fireworks: Grammar processing took too much time.";
    const body = { code: 502, message: upstream, metadata: { error_type: "provider_unavailable" } };
    expect(openCodeProviderFailure({ name: "UnknownError", data: { message: JSON.stringify(body) } }, "openrouter"))
      .toEqual({ schema: "paperclip.provider-failure.v1", provider: "openrouter", phase: "turn", category: "unknown",
        message: upstream, providerCode: "provider_unavailable", httpStatus: 502, retryability: "unknown" });
    // The wrapped `{ error: ... }` form, with OpenCode's own status code taking precedence.
    expect(openCodeProviderFailure({ name: "UnknownError", data: { statusCode: 503,
      message: JSON.stringify({ error: body }) } }, "openrouter"))
      .toMatchObject({ httpStatus: 503, category: "overloaded", message: upstream, providerCode: "provider_unavailable" });
    // Plain text, and JSON without a usable message or status, keep the original fields.
    expect(openCodeProviderFailure({ name: "UnknownError", data: { message: "Plain failure." } }, "openrouter"))
      .toMatchObject({ message: "Plain failure.", providerCode: "UnknownError", category: "unknown" });
    const invalid = openCodeProviderFailure({ name: "UnknownError", data: { message: "{\"code\":999}" } }, "openrouter");
    expect(invalid).toMatchObject({ message: "{\"code\":999}", providerCode: "UnknownError" });
    expect(invalid).not.toHaveProperty("httpStatus");
  });

  it("redacts credentials before truncation and preserves ordinary words and Unicode", () => {
    const secret = "fixture-unusual-secret";
    const failure = createProviderFailure({ provider: "anthropic", phase: "startup",
      message: `Basic API failure 🚀 ${secret} ${encodeURIComponent(secret)} Bearer abcdef https://user:pass@example.invalid?token=hidden sk-ant-privatecredential123`,
      environment: { CUSTOM_API_KEY: secret } });
    expect(failure?.message).toContain("Basic API failure 🚀");
    expect(failure?.message).not.toMatch(/fixture-unusual-secret|abcdef|user:pass|hidden|privatecredential/);
    const long = createProviderFailure({ provider: "new-provider", phase: "turn", message: "🚀".repeat(6000) });
    expect([...long!.message]).toHaveLength(4000);
    expect(readProviderFailure(JSON.parse(JSON.stringify(long)))).toEqual(long);
  });

  it("redacts overlapping environment secrets without leaving a credential suffix", () => {
    expect(createProviderFailure({ provider: "openai", phase: "startup", message: "fixture-long-private-value",
      environment: { FIRST_TOKEN: "fixture", SECOND_TOKEN: "fixture-long-private-value" } })?.message).toBe("[REDACTED]");
  });

  it("carries only the selected fields and rejects malformed persisted causes", () => {
    const failure = createProviderFailure({ provider: "openai", phase: "turn", message: "Upstream failure." })!;
    expect(readProviderFailure({ ...failure, headers: { authorization: "secret" } })).toEqual(failure);
    expect(readProviderFailure({ ...failure, message: "" })).toBeNull();
    expect(readProviderFailure({ ...failure, httpStatus: 999 })).toBeNull();
    expect(providerFailureFromError({ runnerCommandResult: { result: { providerFailure: failure } } })).toEqual(failure);
    expect(providerFailureFromError({ runnerCommandResult: { result: { message: "arbitrary private text" } } })).toBeNull();
  });
});
