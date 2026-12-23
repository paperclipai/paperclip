import { afterEach, describe, expect, it, vi } from "vitest";
import { scrubServerEventCredentials, scrubSentryText } from "../sentry.js";
import { enableRunFailureReporting } from "./helpers/run-failure-reporting.js";

const originalBackendDsn = process.env.SENTRY_DSN_BACKEND;

afterEach(() => {
  if (originalBackendDsn === undefined) delete process.env.SENTRY_DSN_BACKEND;
  else process.env.SENTRY_DSN_BACKEND = originalBackendDsn;
  vi.doUnmock("@sentry/node");
  vi.doUnmock("../peer-version-check.js");
  vi.resetModules();
});

describe("Sentry event credential scrubbing", () => {
  it("scrubs credential values from messages, exceptions, request URL and copied context text", () => {
    const event = {
      message: "provider rejected Authorization: Bearer bearer-canary-0123456789abcdef",
      exception: {
        values: [
          { type: "Error", value: "GET https://provider.example.test/cb?code=code-canary&state=state-canary failed" },
          { type: "Error", value: "refresh failed: access_token=token-canary-0123456789abcdef" },
        ],
      },
      request: {
        url: "https://tenant.example.test/api/tools/oauth/callback?code=code-canary",
        query_string: "code=code-canary",
      },
      contexts: { run_failure: { errorMessage: "callback https://tenant.example.test/cb?code=code-canary failed", exitCode: 1 } },
      extra: { detail: ["https://provider.example.test/token?refresh_token=refresh-canary"] },
      breadcrumbs: [{ message: "GET https://provider.example.test/cb?state=state-canary" }],
    };
    const sent = scrubServerEventCredentials(event);
    expect(JSON.stringify(sent)).not.toMatch(/canary/);
    expect(sent.exception.values[0]?.value).toContain("https://provider.example.test/cb?code=[REDACTED]");
    expect(sent.request.url).toBe("https://tenant.example.test/api/tools/oauth/callback");
    expect(sent.contexts.run_failure.exitCode).toBe(1);
  });

  it("leaves ordinary error text readable", () => {
    expect(scrubSentryText("Connection refused while loading issue 42")).toBe(
      "Connection refused while loading issue 42",
    );
  });
});

describe("Sentry run failure reports", () => {
  enableRunFailureReporting();

  it("sends a run failure event with no credential text anywhere", async () => {
    const sent: unknown[] = [];
    let beforeSend: ((event: Record<string, unknown>, hint?: unknown) => Promise<unknown>) | undefined;
    process.env.SENTRY_DSN_BACKEND = "https://public@example.invalid/1";
    vi.doMock("../peer-version-check.js", () => ({ checkExactPeerVersions: () => ({ ok: true }) }));
    vi.doMock("@sentry/node", () => ({
      getClient: () => ({ on: vi.fn() }),
      init: (options: { beforeSend: typeof beforeSend }) => { beforeSend = options.beforeSend; },
      captureException: (error: Error, hint: { tags?: unknown; contexts?: unknown }) => {
        const event = { exception: { values: [{ type: error.name, value: error.message }] }, tags: hint.tags, contexts: hint.contexts };
        void beforeSend!(event, { originalException: error }).then((result) => sent.push(result));
        return "event-id";
      },
      close: vi.fn(async () => true),
      httpIntegration: (options: object) => ({ name: "Http", ...options }),
      onUnhandledRejectionIntegration: (options: object) => ({ name: "OnUnhandledRejection", ...options }),
    }));
    const { captureRunFailure, sentryReady } = await import("../sentry.js");
    await sentryReady;
    expect(captureRunFailure({
      taskId: null,
      runId: "22222222-2222-4222-8222-222222222222",
      errorMessage: "OAuth callback https://tenant.example.test/api/tools/oauth/callback?code=code-canary&state=state-canary failed",
      errorCode: "adapter_failed",
      agentAdapter: "codex_local",
      runStatus: "failed",
    })).toBe(true);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const output = JSON.stringify(sent[0]);
    expect(output).toContain("run_failure");
    expect(output).not.toMatch(/canary/);
  });
});
