import { describe, expect, it } from "vitest";
import type { ParsedCopilotJsonl } from "./parse.js";
import { buildCopilotRunResult, type CopilotRunResultInput } from "./run-result.js";

const parsed = (overrides: Partial<ParsedCopilotJsonl> = {}): ParsedCopilotJsonl => ({
  sessionId: "sess-new",
  model: "claude-haiku-5.5",
  summary: "All done",
  errorMessage: null,
  toolCalls: [{ id: "t1", name: "bash", input: { command: "ls" } }],
  toolResults: [{ toolCallId: "t1", success: true, content: "ok", exitCode: 0 }],
  ...overrides,
});

const input = (overrides: Partial<CopilotRunResultInput> = {}): CopilotRunResultInput => ({
  proc: { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" },
  parsed: parsed(),
  usage: {
    usage: { inputTokens: 60, cachedInputTokens: 40, cacheWriteTokens: 5, outputTokens: 12 },
    nanoAiu: 500_000_000,
    premiumRequestCost: 1,
  },
  usageBefore: null,
  resumedSessionId: null,
  afterStaleResume: false,
  configuredModel: "auto",
  billing: { billingType: "subscription", biller: "github" },
  timeoutSec: 600,
  session: { cwd: "/work/repo", workspaceId: "ws-1", repoUrl: null, repoRef: "main", remoteExecution: null },
  ...overrides,
});

const reportedBefore = {
  usage: { inputTokens: 40, cachedInputTokens: 30, cacheWriteTokens: 4, outputTokens: 7 },
  nanoAiu: 200_000_000,
  premiumRequestCost: 0.5,
};
const timedOut = { exitCode: null, signal: "SIGTERM", timedOut: true, stdout: "", stderr: "" } as const;
const failedExit = { exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "" } as const;
const killed = { exitCode: null, signal: "SIGKILL", timedOut: false, stdout: "", stderr: "" } as const;

describe("buildCopilotRunResult", () => {
  it("maps a successful fresh run to subscription-billed, per-run accounting", () => {
    const result = buildCopilotRunResult(input());

    expect(result).toMatchObject({
      exitCode: 0,
      timedOut: false,
      errorMessage: null,
      errorCode: null,
      summary: "All done",
      usage: { inputTokens: 60, cachedInputTokens: 40, cacheWriteTokens: 5, outputTokens: 12 },
      usageBasis: "per_run",
      usageComplete: true,
      costStatus: "unpriced",
      costUsd: null,
      billingType: "subscription",
      biller: "github",
      provider: "anthropic",
      model: "claude-haiku-5.5",
      sessionId: "sess-new",
      sessionDisplayId: "sess-new",
      sessionParams: { sessionId: "sess-new", cwd: "/work/repo", workspaceId: "ws-1", repoRef: "main" },
      clearSession: false,
    });
    expect(result.sessionParams).not.toHaveProperty("repoUrl");
    expect(result.sessionParams).not.toHaveProperty("remoteExecution");
    expect(result.resultJson).toMatchObject({ premiumRequests: 1, aiCredits: 0.5 });
    expect(result.resultJson).not.toHaveProperty("stderr");
  });

  it("reports only what a resumed run itself used, not the session's running total", () => {
    const result = buildCopilotRunResult(input({ resumedSessionId: "sess-new", usageBefore: reportedBefore }));

    expect(result.usage).toEqual({ inputTokens: 20, cachedInputTokens: 10, cacheWriteTokens: 1, outputTokens: 5 });
    expect(result.usageBasis).toBe("per_run");
    expect(result.resultJson).toMatchObject({ premiumRequests: 0.5, aiCredits: 0.3 });
    expect(result.sessionParams).toMatchObject({ usageTotals: input().usage });
  });

  it("keeps the saved totals when a resumed run's usage is unknown, so the next run reports what it missed", () => {
    const result = buildCopilotRunResult(
      input({ resumedSessionId: "sess-new", usage: null, usageBefore: reportedBefore }),
    );

    expect(result).not.toHaveProperty("usage");
    expect(result.sessionParams).toMatchObject({ usageTotals: reportedBefore });
  });

  it("does not subtract totals that belong to a different session", () => {
    const result = buildCopilotRunResult(
      input({ resumedSessionId: "sess-old", parsed: parsed({ sessionId: "sess-other" }), usageBefore: reportedBefore }),
    );

    expect(result.usage).toEqual(input().usage?.usage);
    expect(result.sessionParams).toMatchObject({ sessionId: "sess-other", usageTotals: input().usage });
  });

  it("records the billing the caller resolved, e.g. a bring-your-own-key provider", () => {
    const result = buildCopilotRunResult(input({ billing: { billingType: "api", biller: "anthropic" } }));

    expect(result).toMatchObject({ billingType: "api", biller: "anthropic" });
  });

  it("attributes usage to the configured model when Copilot reports none, and never invents tokens", () => {
    const result = buildCopilotRunResult(
      input({ parsed: parsed({ model: null }), usage: null, configuredModel: "gpt-5.2" }),
    );

    expect(result.model).toBe("gpt-5.2");
    expect(result.provider).toBe("openai");
    expect(result).not.toHaveProperty("usage");
    expect(result.resultJson).toMatchObject({ aiCredits: null });
  });

  it.each([
    { label: "a clean exit that reported usage", overrides: {}, complete: true },
    { label: "a clean exit that reported no usage", overrides: { usage: null }, complete: true },
    { label: "a failed exit that reported usage", overrides: { proc: failedExit }, complete: true },
    { label: "a failed exit that reported no usage", overrides: { proc: failedExit, usage: null }, complete: false },
    { label: "a signal kill that reported no usage", overrides: { proc: killed, usage: null }, complete: false },
    { label: "a timeout that reported no usage", overrides: { proc: timedOut, usage: null }, complete: false },
  ])("reports usageComplete=$complete after $label", ({ overrides, complete }) => {
    expect(buildCopilotRunResult(input(overrides)).usageComplete).toBe(complete);
  });

  it("records the remote execution identity in the saved session", () => {
    const remoteExecution = { transport: "ssh", host: "box", remoteCwd: "/srv/repo" };
    const result = buildCopilotRunResult(input({ session: { ...input().session, remoteExecution } }));

    expect(result.sessionParams).toMatchObject({ remoteExecution });
  });

  it("keeps the resumed session id when Copilot reports none", () => {
    const result = buildCopilotRunResult(input({ parsed: parsed({ sessionId: null }), resumedSessionId: "sess-old" }));

    expect(result.sessionId).toBe("sess-old");
    expect(result.sessionParams).toMatchObject({ sessionId: "sess-old" });
  });

  it("reports a model the account cannot use as model_not_found, with the real session error", () => {
    const stdout = JSON.stringify({
      type: "session.error",
      data: { message: 'Execution failed: Model "nope" is not available.' },
    });
    const result = buildCopilotRunResult(
      input({
        proc: { exitCode: 1, signal: null, timedOut: false, stdout, stderr: "oops" },
        parsed: parsed({ errorMessage: 'Execution failed: Model "nope" is not available.', summary: "" }),
        usage: null,
      }),
    );

    expect(result.errorCode).toBe("model_not_found");
    expect(result.errorMessage).toBe('Copilot run failed: Execution failed: Model "nope" is not available.');
    expect(result.resultJson).toMatchObject({ stderr: "oops" });
  });

  it("classifies login and connectivity failures", () => {
    const failed = (stderr: string) =>
      buildCopilotRunResult(
        input({ proc: { exitCode: 1, signal: null, timedOut: false, stdout: "", stderr }, parsed: parsed({ sessionId: null }) }),
      );

    expect(failed("Error: not logged in. Run copilot login").errorCode).toBe("copilot_auth_required");
    expect(failed("fetch failed: getaddrinfo ENOTFOUND api.githubcopilot.com").errorCode).toBe(
      "copilot_network_unavailable",
    );
    expect(failed("something else broke").errorCode).toBeNull();
  });

  it("lets a transport error code win over provider classification", () => {
    const result = buildCopilotRunResult(
      input({
        proc: { exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "not logged in", errorCode: "duplex_channel_lost" },
      }),
    );

    expect(result.errorCode).toBe("duplex_channel_lost");
  });

  it("describes a run that was killed by a signal or exited silently", () => {
    const killed = buildCopilotRunResult(
      input({ proc: { exitCode: null, signal: "SIGKILL", timedOut: false, stdout: "", stderr: "" }, parsed: parsed({ sessionId: null }) }),
    );
    expect(killed.errorMessage).toBe("Copilot was terminated by signal SIGKILL");

    const silent = buildCopilotRunResult(
      input({ proc: { exitCode: 3, signal: null, timedOut: false, stdout: "", stderr: "" } }),
    );
    expect(silent.errorMessage).toBe("Copilot exited with code 3");
  });

  it("reports a timeout without a session, still carrying usage and classification", () => {
    const result = buildCopilotRunResult(
      input({
        proc: { exitCode: null, signal: "SIGTERM", timedOut: true, stdout: "", stderr: "ECONNRESET" },
        afterStaleResume: true,
        timeoutSec: 30,
      }),
    );

    expect(result).toMatchObject({
      timedOut: true,
      errorMessage: "Timed out after 30s",
      errorCode: "copilot_network_unavailable",
      clearSession: true,
      billingType: "subscription",
    });
    expect(result.usage).toBeDefined();
    expect(result).not.toHaveProperty("sessionParams");
  });

  it("keeps a resumed session across a timeout that reported usage, so the next run does not count it again", () => {
    const result = buildCopilotRunResult(
      input({ proc: timedOut, resumedSessionId: "sess-new", usageBefore: reportedBefore }),
    );

    expect(result).toMatchObject({
      timedOut: true,
      clearSession: false,
      sessionId: "sess-new",
      sessionDisplayId: "sess-new",
      sessionParams: { sessionId: "sess-new", cwd: "/work/repo", usageTotals: input().usage },
    });
    expect(result.usage).toEqual({ inputTokens: 20, cachedInputTokens: 10, cacheWriteTokens: 1, outputTokens: 5 });
  });

  it("leaves the saved session alone on a timeout that reported no usage", () => {
    const result = buildCopilotRunResult(
      input({ proc: timedOut, resumedSessionId: "sess-new", usage: null, usageBefore: reportedBefore }),
    );

    expect(result).not.toHaveProperty("sessionParams");
    expect(result).not.toHaveProperty("usage");
  });

  it("clears the saved session only when a fresh retry produced none of its own", () => {
    const retry = (sessionId: string | null) =>
      buildCopilotRunResult(input({ parsed: parsed({ sessionId }), afterStaleResume: true }));

    expect(retry(null).clearSession).toBe(true);
    expect(retry("sess-fresh").clearSession).toBe(false);
    expect(buildCopilotRunResult(input({ parsed: parsed({ sessionId: null }) })).clearSession).toBe(false);
  });
});
