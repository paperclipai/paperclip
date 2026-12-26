import { describe, expect, it } from "vitest";
import { forbidden, HttpError, unauthorized } from "../errors.js";
import {
  ChatProviderEditUnconfirmedError,
  classifyChatPublicationError,
} from "./chat-publication-errors.js";

function providerError(
  name: string,
  code: string,
  extra: Record<string, unknown> = {},
) {
  return Object.assign(new Error(`${name} test`), { name, code, ...extra });
}

describe("chat publication error classification", () => {
  it("honors provider rate-limit timing", () => {
    expect(
      classifyChatPublicationError(
        providerError("AdapterRateLimitError", "RATE_LIMITED", {
          retryAfter: 42,
        }),
        1,
      ),
    ).toMatchObject({
      kind: "retry",
      retryAfterMs: 42_000,
      providerRateLimit: true,
    });
    expect(
      classifyChatPublicationError(
        Object.assign(new Error("telegram flood control"), {
          retry_after: 7,
        }),
        1,
      ),
    ).toMatchObject({ kind: "delivery_unknown" });
    expect(
      classifyChatPublicationError(
        providerError("RateLimitError", "RATE_LIMITED", {
          retryAfterMs: 1250,
        }),
        1,
      ),
    ).toMatchObject({ kind: "retry", retryAfterMs: 1250 });
    expect(
      classifyChatPublicationError(
        Object.assign(new Error("slack rate limit"), {
          code: "slack_webapi_platform_error",
          data: { error: "ratelimited" },
          retryAfter: 3,
        }),
        1,
      ),
    ).toMatchObject({ kind: "retry", retryAfterMs: 3000 });
    expect(
      classifyChatPublicationError(
        Object.assign(new Error("You have exceeded a secondary rate limit"), {
          name: "HttpError",
          status: 403,
          response: { headers: { "retry-after": "61" } },
        }),
        1,
      ),
    ).toMatchObject({ kind: "retry", retryAfterMs: 61_000 });
    expect(
      classifyChatPublicationError(
        Object.assign(new Error("API rate limit exceeded"), {
          name: "HttpError",
          status: 403,
          response: {
            headers: {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60),
            },
          },
        }),
        1,
      ),
    ).toMatchObject({ kind: "retry" });
  });

  it("preserves long numeric and HTTP-date provider retry hints", () => {
    expect(
      classifyChatPublicationError(
        providerError("AdapterRateLimitError", "RATE_LIMITED", {
          retryAfter: 60 * 60,
        }),
        4,
      ),
    ).toMatchObject({
      kind: "retry",
      retryAfterMs: 60 * 60 * 1000,
      providerRateLimit: true,
    });

    const now = Date.now();
    const retryAt = new Date(now + 2 * 60 * 60 * 1000).toUTCString();
    const result = classifyChatPublicationError(
      Object.assign(new Error("rate limited"), {
        status: 429,
        response: { status: 429, headers: { "retry-after": retryAt } },
      }),
      4,
    );
    expect(result).toMatchObject({
      kind: "retry",
      providerRateLimit: true,
    });
    if (result.kind !== "retry") throw new Error("Expected retry");
    expect(result.retryAfterMs).toBeGreaterThanOrEqual(
      2 * 60 * 60 * 1000 - 1_500,
    );
  });

  it("keeps a rejected Slack WebClient 429 under durable outbox retry control", () => {
    expect(
      classifyChatPublicationError(
        Object.assign(new Error("slack web api rate limit"), {
          code: "slack_webapi_rate_limited_error",
          retryAfter: 9,
        }),
        1,
      ),
    ).toEqual({
      kind: "retry",
      retryAfterMs: 9_000,
      providerRateLimit: true,
      reason: "slack web api rate limit",
    });
  });

  it("retries endpoint lease contention as a definite pre-transport outcome", () => {
    expect(
      classifyChatPublicationError(
        Object.assign(new Error("credential mutation is busy"), {
          status: 409,
          details: { code: "chat_endpoint_credentials_busy" },
        }),
        1,
      ),
    ).toEqual({
      kind: "retry",
      retryAfterMs: 1_000,
      reason: "credential mutation is busy",
    });
  });

  it.each([
    Object.assign(new Error("Operation denied"), { status: 403 }),
    new HttpError(403, "Operation denied", { providerStatus: 403 }),
    providerError("PermissionError", "PERMISSION_DENIED"),
    Object.assign(new Error("Missing scope"), { data: { error: "missing_scope" } }),
    Object.assign(new Error("No permission"), { data: { error: "no_permission" } }),
  ])("keeps permission rejection scoped to its operation: %s", (error) => {
    expect(classifyChatPublicationError(error, 1)).toMatchObject({ kind: "failed" });
  });

  it("fails an ordinary GitHub permission denial without pausing the endpoint", () => {
    expect(
      classifyChatPublicationError(
        Object.assign(new Error("Resource not accessible by integration"), {
          name: "HttpError",
          status: 403,
          response: { headers: { "x-ratelimit-remaining": "4999" } },
        }),
        1,
      ),
    ).toMatchObject({ kind: "failed" });
  });

  it("keeps Paperclip's own authorization failures scoped to the publication", () => {
    expect(
      classifyChatPublicationError(
        forbidden("GitHub failure has no request binding"),
        1,
      ),
    ).toMatchObject({ kind: "failed" });
    expect(classifyChatPublicationError(unauthorized(), 1)).toMatchObject({
      kind: "failed",
    });
    expect(
      classifyChatPublicationError(
        new HttpError(403, "GitHub rejected this operation", {
          code: "github_bot_operation_failed",
          providerStatus: 403,
        }),
        1,
      ),
    ).toMatchObject({ kind: "failed" });
  });

  it("does not call explicit GitHub 4xx rejections ambiguous delivery", () => {
    for (const status of [400, 409, 422]) {
      expect(
        classifyChatPublicationError(
          Object.assign(new Error("GitHub rejected the comment"), {
            name: "HttpError",
            status,
            response: { status, headers: {} },
          }),
          1,
        ),
      ).toMatchObject({ kind: "failed" });
    }
    expect(
      classifyChatPublicationError(
        Object.assign(new Error("GitHub destination is gone"), {
          name: "HttpError",
          status: 410,
          response: { status: 410, headers: {} },
        }),
        1,
      ),
    ).toMatchObject({ kind: "resource_unavailable" });
  });

  it("keeps GitHub 5xx responses ambiguous", () => {
    expect(
      classifyChatPublicationError(
        Object.assign(new Error("GitHub internal error"), {
          name: "HttpError",
          status: 502,
          response: { status: 502, headers: {} },
        }),
        1,
      ),
    ).toMatchObject({ kind: "delivery_unknown" });
  });

  it.each([
    ["AuthenticationError", "AUTH_FAILED", "endpoint_attention"],
    ["PermissionError", "PERMISSION_DENIED", "failed"],
  ])("scopes definite %s rejections", (name, code, kind) => {
    expect(
      classifyChatPublicationError(providerError(name, code), 1),
    ).toMatchObject({
      kind,
    });
  });

  it("quarantines Telegram 403 destinations without invalidating the bot token", () => {
    expect(
      classifyChatPublicationError(
        providerError("PermissionError", "PERMISSION_DENIED", {
          adapter: "telegram",
          action: "sendMessage",
        }),
        1,
      ),
    ).toEqual({
      kind: "resource_unavailable",
      reason: "PermissionError test",
    });

    expect(
      classifyChatPublicationError(
        providerError("AuthenticationError", "AUTH_FAILED", {
          adapter: "telegram",
        }),
        1,
      ),
    ).toMatchObject({ kind: "endpoint_attention" });
  });

  it.each(["MessageWritesBlocked", "ForbiddenOperationException"])(
    "quarantines a Teams destination rejected with %s",
    (providerSubCode) => {
      expect(
        classifyChatPublicationError(
          providerError("PermissionError", "PERMISSION_DENIED", {
            adapter: "teams",
            status: 403,
            subCode: providerSubCode,
            providerCodes: ["Forbidden", providerSubCode],
            details: {
              providerStatus: 403,
              providerSubCode,
              providerCodes: ["Forbidden", providerSubCode],
            },
          }),
          1,
        ),
      ).toEqual({
        kind: "resource_unavailable",
        reason: "PermissionError test",
      });
    },
  );

  it("distinguishes Teams authentication from operation permission failures", () => {
    expect(
      classifyChatPublicationError(
        providerError("AuthenticationError", "AUTH_FAILED", {
          adapter: "teams",
          status: 401,
        }),
        1,
      ),
    ).toMatchObject({ kind: "endpoint_attention" });

    expect(
      classifyChatPublicationError(
        providerError("PermissionError", "PERMISSION_DENIED", {
          adapter: "teams",
          status: 403,
          providerCodes: ["Authorization_RequestDenied"],
        }),
        1,
      ),
    ).toMatchObject({ kind: "failed" });
  });

  it.each([50001, 50013])(
    "quarantines the Discord destination rejected with provider code %s",
    (providerCode) => {
      expect(
        classifyChatPublicationError(
          Object.assign(new Error("Discord API error: 403"), {
            name: "NetworkError",
            adapter: "discord",
            code: "NETWORK_ERROR",
            status: 403,
            response: { status: 403, headers: {} },
            originalError: {
              name: "DiscordApiError",
              code: providerCode,
              status: 403,
            },
          }),
          1,
        ),
      ).toEqual({
        kind: "resource_unavailable",
        reason: "Discord API error: 403",
      });
    },
  );

  it("distinguishes Discord token and generic app permission failures", () => {
    for (const { status, providerCode } of [
      { status: 401, providerCode: 0 },
      { status: 403, providerCode: 20012 },
    ]) {
      expect(
        classifyChatPublicationError(
          Object.assign(new Error(`Discord API error: ${status}`), {
            name: "NetworkError",
            adapter: "discord",
            code: "NETWORK_ERROR",
            status,
            response: { status, headers: {} },
            originalError: {
              name: "DiscordApiError",
              code: providerCode,
              status,
            },
          }),
          1,
        ),
      ).toMatchObject({ kind: status === 401 ? "endpoint_attention" : "failed" });
    }
  });

  it("marks a missing provider destination unavailable", () => {
    expect(
      classifyChatPublicationError(
        providerError("ResourceNotFoundError", "NOT_FOUND"),
        1,
      ),
    ).toMatchObject({ kind: "resource_unavailable" });
    expect(
      classifyChatPublicationError(
        Object.assign(new Error("not invited"), {
          code: "slack_webapi_platform_error",
          data: { error: "not_in_channel" },
        }),
        1,
      ),
    ).toMatchObject({ kind: "resource_unavailable" });
    expect(
      classifyChatPublicationError(
        providerError("NetworkError", "NETWORK_ERROR", {}),
        1,
      ),
    ).toMatchObject({ kind: "delivery_unknown" });
    expect(
      classifyChatPublicationError(
        Object.assign(
          new Error(
            "Resource not found during send activity: conversation may no longer exist",
          ),
          { name: "NetworkError", code: "NETWORK_ERROR" },
        ),
        1,
      ),
    ).toMatchObject({ kind: "resource_unavailable" });
  });

  it("recognizes definite Slack credential rejection", () => {
    expect(
      classifyChatPublicationError(
        Object.assign(new Error("invalid auth"), {
          code: "slack_webapi_platform_error",
          data: { error: "invalid_auth" },
        }),
        1,
      ),
    ).toMatchObject({ kind: "endpoint_attention" });
  });

  it.each(["is_archived", "channel_is_archived"])(
    "quarantines a Slack destination rejected with %s",
    (platformCode) => {
      expect(
        classifyChatPublicationError(
          Object.assign(new Error("Slack rejected the destination"), {
            code: "slack_webapi_platform_error",
            data: { error: platformCode },
          }),
          1,
        ),
      ).toMatchObject({ kind: "resource_unavailable" });
    },
  );

  it("fails definite Slack platform rejections without an HTTP status", () => {
    for (const platformCode of ["invalid_blocks", "unknown_provider_code"]) {
      expect(
        classifyChatPublicationError(
          Object.assign(new Error("Slack rejected the request"), {
            code: "slack_webapi_platform_error",
            data: { error: platformCode },
          }),
          1,
        ),
      ).toMatchObject({ kind: "failed" });
    }
  });

  it("finds a structured Slack platform rejection through bounded wrappers", () => {
    const platformError = Object.assign(new Error("Slack invalid_blocks"), {
      code: "slack_webapi_platform_error",
      data: { error: "invalid_blocks" },
    });
    const wrapper = Object.assign(new Error("Slack block fallback failed"), {
      cause: platformError,
    });
    platformError.cause = wrapper;

    expect(classifyChatPublicationError(wrapper, 1)).toMatchObject({
      kind: "failed",
    });
  });

  it.each([
    ["ValidationError", "VALIDATION_ERROR"],
    ["NotImplementedError", "NOT_IMPLEMENTED"],
    ["TeamsServiceUrlValidationError", "CHAT_PROVIDER_PRETRANSPORT_REJECTED"],
    ["TeamsAdapterCompatibilityError", "CHAT_ADAPTER_COMPATIBILITY_ERROR"],
  ])("fails definite non-retryable %s rejections", (name, code) => {
    expect(
      classifyChatPublicationError(providerError(name, code), 1),
    ).toMatchObject({
      kind: "failed",
    });
  });

  it.each([
    providerError("NetworkError", "NETWORK_ERROR"),
    new TypeError("fetch failed"),
    new Error("unknown provider transport error"),
  ])(
    "requires operator reconciliation for ambiguous transport errors",
    (error) => {
      expect(classifyChatPublicationError(error, 1)).toMatchObject({
        kind: "delivery_unknown",
      });
    },
  );
  it("retries an unknown preparation failure only with a local before-invocation fact", () => {
    const error = new Error("form_publication_enrollment_pending");
    expect(classifyChatPublicationError(error, 1, "not_started")).toEqual({
      kind: "retry", retryAfterMs: 2000, reason: error.message,
    });
    expect(classifyChatPublicationError(error, 1)).toEqual({ kind: "delivery_unknown", reason: error.message });
    expect(classifyChatPublicationError(error, 1, "possible")).toEqual({ kind: "delivery_unknown", reason: error.message });
  });
  it("preserves definite provider dispositions with before-invocation context", () => {
    expect(classifyChatPublicationError(Object.assign(new Error("rejected"), { status: 400 }), 1, "not_started")).toMatchObject({ kind: "failed" });
    expect(classifyChatPublicationError(Object.assign(new Error("slow down"), { status: 429 }), 1, "not_started")).toMatchObject({ kind: "retry", providerRateLimit: true });
  });


  it("retries an unconfirmed Telegram edit but keeps an unconfirmed send ambiguous", () => {
    const network = () =>
      providerError("NetworkError", "NETWORK_ERROR", {
        adapter: "telegram",
        message: "Network error calling Telegram editMessageText",
      });
    expect(classifyChatPublicationError(network(), 1)).toMatchObject({
      kind: "delivery_unknown",
    });
    const edit = new ChatProviderEditUnconfirmedError(network());
    expect(edit.message).toBe("Network error calling Telegram editMessageText");
    expect(classifyChatPublicationError(edit, 1)).toEqual({
      kind: "retry",
      retryAfterMs: 2_000,
      reason: "Network error calling Telegram editMessageText",
    });
    expect(classifyChatPublicationError(edit, 10)).toMatchObject({
      kind: "retry",
      retryAfterMs: 60_000,
    });
  });

  it("keeps provider-directed handling for a wrapped edit failure", () => {
    expect(
      classifyChatPublicationError(
        new ChatProviderEditUnconfirmedError(
          providerError("AdapterRateLimitError", "RATE_LIMITED", {
            retryAfter: 5,
          }),
        ),
        1,
      ),
    ).toMatchObject({ kind: "retry", retryAfterMs: 5_000, providerRateLimit: true });
  });
});
