import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import type { ProviderFailure, TaskInterruptionPresentation } from "@paperclipai/shared";
import { ExecutionBlockerNotice } from "./ExecutionBlockerNotice";
import { localizeResetTime, ProviderFailureNotice } from "./ProviderFailureNotice";

vi.mock("@/lib/router", async () => ({ Link: (await import("react-router-dom")).Link }));

const render = (failure: ProviderFailure) => renderToStaticMarkup(<ProviderFailureNotice failure={failure} />);
const renderBlocker = (
  presentation: TaskInterruptionPresentation,
  options?: { preconfiguredHome?: boolean; agentConfigHref?: string },
) => renderToStaticMarkup(
  <MemoryRouter>
    <ExecutionBlockerNotice
      presentation={presentation}
      canRetry
      onRetry={() => {}}
      preconfiguredHome={options?.preconfiguredHome}
      agentConfigHref={options?.agentConfigHref}
    />
  </MemoryRouter>,
);

it("names the provider in plain words and shows no raw provider code or HTTP status", () => {
  // The live swarm quota refusal (2026-11-24) rendered as "antigravity: ... · HTTP 429 · RESOURCE_EXHAUSTED".
  const html = render({ schema: "paperclip.provider-failure.v1", provider: "antigravity", phase: "turn", category: "rate_limit",
    message: "Google refused the swarm: this account is out of quota for now. Try again later.", httpStatus: 429,
    providerCode: "RESOURCE_EXHAUSTED", retryability: "unknown" });
  expect(html).toContain("Google Antigravity: Rate limit reached");
  expect(html).toContain("Failed during work");
  expect(html).not.toMatch(/antigravity:|RESOURCE_EXHAUSTED|HTTP 429/);
});

it("keeps unknown provider ids readable", () => {
  const html = render({ schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "startup", category: "model_unavailable",
    message: "Model unavailable.", retryability: "requires_action" });
  expect(html).toContain("Claude: Model unavailable");
  expect(html).toContain("Failed before work started");
});

it("clearly notifies the user that sign-in is required and never claims automatic retry", () => {
  const failure: ProviderFailure = {
    schema: "paperclip.provider-failure.v1",
    provider: "anthropic",
    phase: "turn",
    category: "authentication",
    message: "Not logged in · Please run /login",
    retryability: "requires_action",
  };
  expect(render(failure)).toContain("Claude: Sign-in required");
  const html = renderBlocker({
    intentId: null,
    responsibility: "user",
    state: "waiting_for_user",
    userAction: "reconnect",
    canRetry: true,
    nextRetryAt: null,
    providerFailure: failure,
    sourceRunIds: ["run-auth-1"],
    observedRunId: "run-auth-1",
  });
  expect(html).toContain("Claude: Sign-in required");
  expect(html).toContain("Not logged in · Please run /login");
  expect(html).toContain("Sign in or connect an AI account for this agent, then retry.");
  expect(html).toContain("Sign in to AI account");
  expect(html).toContain("/apps");
  expect(html).toContain("Retry");
  expect(html).not.toContain("Paperclip will retry automatically.");

  const fallbackHtml = renderBlocker({
    intentId: null,
    responsibility: "user",
    state: "waiting_for_user",
    userAction: "reconnect",
    canRetry: true,
    nextRetryAt: null,
    sourceRunIds: ["run-auth-legacy"],
    observedRunId: "run-auth-legacy",
  });
  expect(fallbackHtml).toContain("Sign-in required");
  expect(fallbackHtml).toContain("Sign in or connect an AI account for this agent, then retry.");
  expect(fallbackHtml).toContain("Sign in to AI account");
  expect(fallbackHtml).toContain("Retry");

  const preconfiguredHtml = renderBlocker({
    intentId: null,
    responsibility: "user",
    state: "waiting_for_user",
    userAction: "reconnect",
    canRetry: true,
    nextRetryAt: null,
    providerFailure: failure,
    sourceRunIds: ["run-auth-preconf"],
    observedRunId: "run-auth-preconf",
  }, { preconfiguredHome: true, agentConfigHref: "/agents/claudecoder/runtime" });
  expect(preconfiguredHtml).toContain("preconfigured host CLI home, which ignores managed AI connections");
  expect(preconfiguredHtml).toContain("Agent configuration");
  expect(preconfiguredHtml).toContain("/agents/claudecoder/runtime");
  expect(preconfiguredHtml).not.toContain("Sign in to AI account");
  expect(preconfiguredHtml).toContain("Retry");
});

it("renders a calm info notice instead of a danger banner while a transient provider failure is retrying automatically", () => {
  const overloaded: ProviderFailure = {
    schema: "paperclip.provider-failure.v1",
    provider: "anthropic",
    phase: "turn",
    category: "overloaded",
    message: "Claude is temporarily overloaded.",
    requestId: "req_transient_123",
    retryability: "transient",
  };
  const scheduledHtml = renderBlocker({
    intentId: null,
    responsibility: "system",
    state: "retry_scheduled",
    userAction: null,
    canRetry: false,
    nextRetryAt: new Date(Date.now() + 15_000).toISOString(),
    providerFailure: overloaded,
    sourceRunIds: ["run-overload-1"],
    observedRunId: "run-overload-1",
  });
  expect(scheduledHtml).toContain("Claude: Provider at capacity");
  expect(scheduledHtml).toContain("Paperclip will retry automatically.");
  expect(scheduledHtml).not.toContain("Failed during work");
  expect(scheduledHtml).not.toContain("req_transient_123");
  expect(scheduledHtml).not.toContain("destructive");

  const exhaustedHtml = renderBlocker({
    intentId: null,
    responsibility: "system",
    state: "failed",
    userAction: null,
    canRetry: true,
    nextRetryAt: null,
    providerFailure: overloaded,
    sourceRunIds: ["run-overload-1"],
    observedRunId: "run-overload-1",
  });
  expect(exhaustedHtml).toContain("Claude: Provider at capacity");
  expect(exhaustedHtml).toContain("Failed during work");
  expect(exhaustedHtml).toContain("req_transient_123");
  expect(exhaustedHtml).toContain("destructive");
  expect(exhaustedHtml).toContain('<div class="pt-4"><div role="note"');
});

it("renders plain-language skill/configuration limit guidance with a Manage agent skills link", () => {
  const presentation: TaskInterruptionPresentation = {
    intentId: null,
    responsibility: "system",
    state: "failed",
    userAction: null,
    canRetry: true,
    nextRetryAt: null,
    configurationLimitFailure: {
      message: "This agent has too many pinned skills for AWS AgentCore (maximum 49). Unpin skills this agent does not need every run, then press Retry.",
      manageSkills: true,
    },
    sourceRunIds: ["run-skill-limit-1"],
    observedRunId: "run-skill-limit-1",
  };

  const withHref = renderBlocker(presentation, { agentConfigHref: "/agents/codie/runtime" });
  expect(withHref).toContain("AWS AgentCore (maximum 49)");
  expect(withHref).toContain("Manage agent skills");
  expect(withHref).toContain("/agents/codie/skills");
  expect(withHref).toContain("Retry");
  expect(withHref).not.toContain("Couldn’t finish this attempt. Your message is saved.");

  const withoutHref = renderBlocker(presentation);
  expect(withoutHref).toContain("AWS AgentCore (maximum 49)");
  expect(withoutHref).not.toContain("Manage agent skills");
  expect(withoutHref).toContain("Retry");

  const instructionsOnly = renderBlocker(
    {
      ...presentation,
      configurationLimitFailure: {
        message: "This agent's instructions exceed the 1 MiB provider limit. Shorten the agent's instructions, then press Retry.",
        manageSkills: false,
      },
    },
    { agentConfigHref: "/agents/codie/runtime" },
  );
  expect(instructionsOnly).toContain("1 MiB provider limit");
  expect(instructionsOnly).not.toContain("Manage agent skills");
  expect(instructionsOnly).toContain("Retry");
});

it("shows the provider's UTC reset in the browser's local time", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-12-21T12:00:00Z"));
    const html = render({ schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "turn",
      category: "quota_exhausted", message: "Weekly limit · resets 3pm (UTC)", retryability: "unknown" });
    const reset = new Date("2026-12-21T15:00:00Z");
    const local = new Intl.DateTimeFormat(undefined, {
      weekday: reset.getDay() === reset.getUTCDay() ? undefined : "short",
      hour: "numeric", minute: "2-digit", timeZoneName: "short",
    }).format(reset);
    expect(html).toContain(`Weekly limit · resets ${local}`);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps weekday and minute precision through local midnight and DST", () => {
  const now = new Date("2026-12-21T12:00:00Z");
  const format = (message: string, retryAt?: string) =>
    localizeResetTime({ message, retryAt }, now, "America/Los_Angeles", "en-US");
  expect(format("resets Mon 4am (UTC)")).toBe("resets Sun, 8:00 PM PST");
  expect(format("resets 12:30am (UTC)")).toBe("resets Mon, 4:30 PM PST");
  expect(format("resets 12pm (UTC)", "2026-07-01T12:00:00Z")).toBe("resets 5:00 AM PDT");
  expect(format("resets 3pm (UTC)", "invalid")).toBe("resets 7:00 AM PST");
  expect(format("resets 3pm (EST) · 1pm (UTC)")).toBe("resets 3pm (EST) · 1pm (UTC)");
});

it("uses the next local weekday and the viewer's 24-hour clock in Tokyo", () => {
  const now = new Date("2026-12-21T12:00:00Z");
  const message = "Weekly limit · resets 3pm (UTC)";
  const result = localizeResetTime({ message }, now, "Asia/Tokyo", "en-GB");
  expect(result).toMatch(/Weekly limit · resets Tue,? 00:00/);
});

it("always styles top-of-task ExecutionBlockerNotice error and taking-longer banners with padding and background", () => {
  const errorHtml = renderToStaticMarkup(
    <MemoryRouter>
      <ExecutionBlockerNotice
        presentation={null}
        canRetry
        onRetry={() => {}}
        error={new Error("Retry could not be started.")}
      />
    </MemoryRouter>,
  );
  expect(errorHtml).toContain("Retry could not be started.");
  expect(errorHtml).toMatch(/class="[^"]*\bpt-4\b/);
  expect(errorHtml).toMatch(/role="alert"[^>]*class="[^"]*\brounded-lg\b[^"]*\bbg-destructive\/10\b[^"]*\bp-4\b/);

  const takingLongerHtml = renderToStaticMarkup(
    <MemoryRouter>
      <ExecutionBlockerNotice
        presentation={null}
        canRetry
        onRetry={() => {}}
        takingLonger
      />
    </MemoryRouter>,
  );
  expect(takingLongerHtml).toContain("Taking longer than usual…");
  expect(takingLongerHtml).toMatch(/class="[^"]*\bpt-4\b/);
  expect(takingLongerHtml).toMatch(/role="status"[^>]*class="[^"]*\brounded-lg\b[^"]*\bbg-muted\/50\b/);
});
