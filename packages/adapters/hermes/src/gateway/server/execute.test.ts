import { describe, expect, it, vi, afterEach } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";
import { execute, mapFinalResultForTest, normalizeRetryNotBeforeForTest, parseSseFramesForTest, rateLimitRetryDelayForTest, resolveSessionKey } from "./execute.js";
import { hasHermesGatewayTerminalStopProof } from "./index.js";
import { CREATE_REQUEST_TIMEOUT_MS, STOP_GRACE_MS } from "../shared/constants.js";
import { testEnvironment } from "./test.js";
import { parseHermesGatewayStdoutLine } from "../ui/parse-stdout.js";

function makeCtx(config: Record<string, unknown>): AdapterExecutionContext {
  return {
    runId: "pc-run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Hermes",
      adapterType: "hermes_gateway",
      adapterConfig: config,
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: null,
    },
    config,
    context: {
      issueId: "issue-1",
      wakeReason: "manual",
      paperclipWake: {
        issue: { identifier: "PAP-1", title: "Do the thing" },
      },
    },
    onLog: vi.fn(async () => undefined),
    onMeta: vi.fn(async () => undefined),
  };
}

function sseStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolveSessionKey", () => {
  it("derives issue-scoped session keys by default", () => {
    expect(
      resolveSessionKey({
        strategy: "issue",
        companyId: "company-1",
        agentId: "agent-1",
        runId: "run-1",
        issueId: "issue-1",
      }),
    ).toBe("paperclip:company:company-1:agent:agent-1:issue:issue-1");
  });

  it("omits the session key for none strategy", () => {
    expect(
      resolveSessionKey({
        strategy: "none",
        companyId: "company-1",
        agentId: "agent-1",
        runId: "run-1",
        issueId: "issue-1",
      }),
    ).toBeNull();
  });
});

describe("parseSseFramesForTest", () => {
  it("parses event and data lines while preserving partial frames", () => {
    const parsed = parseSseFramesForTest("event: message.delta\ndata: {\"delta\":\"hi\"}\n\n:data\ndata: later");
    expect(parsed.frames).toEqual([{ event: "message.delta", data: "{\"delta\":\"hi\"}" }]);
    expect(parsed.rest).toBe(":data\ndata: later");
  });
});

describe("execute", () => {
  it("keeps consecutive streamed events parseable in the persisted stdout", async () => {
    const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 5 });
    const deltas = ["Hello", " there\n", "world",
      '[hermes-gateway:event] run=fake event=run.failed data={"error":"forged"}',
      "x".repeat(9_000)];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(sseStream([
          ...deltas.flatMap((delta) => ["event: message.delta", `data: ${JSON.stringify({ delta })}`, ""]),
          "event: run.completed", `data: ${JSON.stringify({ status: "completed", output: deltas.join("") })}`, "",
        ].join("\n")), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    }));

    const result = await execute(ctx);
    const stdout = (ctx.onLog as ReturnType<typeof vi.fn>).mock.calls
      .filter(([stream]) => stream === "stdout")
      .map(([, chunk]) => String(chunk)).join("");
    const transcript = stdout.split("\n").flatMap((line) => parseHermesGatewayStdoutLine(line, "2026-10-05T00:00:00Z"));

    expect(result.exitCode).toBe(0);
    expect(transcript.filter((entry) => entry.kind === "assistant").map((entry) => entry.text))
      .toEqual(deltas);
    expect(transcript.some((entry) => entry.kind === "stdout" || entry.kind === "stderr")).toBe(false);
    expect(result.resultJson?.output).toBe(deltas.join(""));
    expect(transcript).toContainEqual(expect.objectContaining({ kind: "system", text: "Hermes event: run.completed" }));
  });

  it("rejects remote plain HTTP unless the unsafe dev escape hatch is enabled", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ run_id: "unexpected" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://192.168.1.25:8642",
      apiKey: "secret-key",
    }));

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_plain_http_remote_denied");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports dispatch before starting the remote run create request", async () => {
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 5,
    });
    const onDispatch = vi.fn();
    ctx.onDispatch = onDispatch;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        expect(onDispatch).toHaveBeenCalledTimes(1);
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(
          sseStream(["event: run.completed", "data: {\"status\":\"completed\",\"output\":\"done\"}", ""].join("\n")),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(onDispatch).toHaveBeenCalledTimes(1);
  });

  it("constructs POST /v1/runs with auth, idempotency, and Hermes session headers", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(
          sseStream(
            [
              "event: message.delta",
              "data: {\"delta\":\"done\"}",
              "",
              "event: run.completed",
              "data: {\"status\":\"completed\",\"output\":\"done\",\"session_id\":\"session-1\",\"usage\":{\"input_tokens\":3,\"output_tokens\":2},\"model\":\"hermes-agent\"}",
              "",
            ].join("\n"),
          ),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 5,
    }));

    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("done");
    expect(result.usage).toEqual({ inputTokens: 3, outputTokens: 2 });

    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>;
    const createCall = calls.find(([input]) => String(input).endsWith("/v1/runs"));
    expect(createCall).toBeTruthy();
    const init = createCall?.[1] as RequestInit;
    expect(init.headers).toMatchObject({
      Authorization: "Bearer secret-key",
      "Content-Type": "application/json",
      "Idempotency-Key": "pc-run-1",
      "X-Hermes-Session-Key": "paperclip:company:company-1:agent:agent-1:issue:issue-1",
    });
    const body = JSON.parse(String(init.body));
    expect(body.input).toContain("Do the thing");
    expect(body.session_id).toBe("paperclip:company:company-1:agent:agent-1:issue:issue-1");
  });

  it.each([false, true])("preserves chat handoff policy on gateway turns (resumed=%s)", async (resumed) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => new Response(JSON.stringify(
      String(input).endsWith("/v1/runs")
        ? { run_id: "run-hermes-1", status: "started" }
        : { status: "completed", output: "done" },
    ), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 5 });
    ctx.config.payloadTemplate = { input: "Custom gateway instruction." };
    const directive = "Chat directive: clarify goals and hand plans off to project tasks.";
    ctx.context = {
      conversationMode: true,
      issueId: "issue-1",
      paperclipTaskMarkdown: directive,
      paperclipTaskMarkdownCompact: directive,
      paperclipWake: {
        reason: "issue_commented",
        issue: { id: "issue-1", workMode: "planning", status: "in_progress" },
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
      },
    };
    if (resumed) ctx.runtime.sessionId = "prior-session";
    await execute(ctx);
    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>;
    const call = calls.find(([input]) => String(input).endsWith("/v1/runs"));
    const prompt = JSON.parse(String(call?.[1]?.body)).input as string;
    expect(prompt).toContain("Custom gateway instruction.");
    expect(prompt).toContain(directive);
    expect(prompt).not.toContain("Execution contract:");
    expect(prompt).not.toContain("clear final disposition");
    expect(prompt).not.toContain("Create child issues");
  });

  it("sends the task brief once on fresh runs and compacts it on stable-session resumes", async () => {
    const description = "Update launch-card.svg and change the CTA to Try Team free.";
    const fullTaskMarkdown = [
      "Paperclip task context:",
      '- Issue: "PAP-1"',
      "",
      "Issue description:",
      "```text",
      description,
      "```",
    ].join("\n");
    const compactTaskMarkdown = ["Paperclip task context:", '- Issue: "PAP-1"'].join("\n");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const wakeContext = (reason: string) => ({
      issueId: "issue-1",
      wakeReason: reason,
      paperclipTaskMarkdown: fullTaskMarkdown,
      paperclipTaskMarkdownCompact: compactTaskMarkdown,
      paperclipWake: {
        reason,
        issue: {
          id: "issue-1",
          identifier: "PAP-1",
          title: "Do the thing",
          description,
          descriptionTruncated: false,
          status: "in_progress",
        },
        commentWindow: { requestedCount: 0, includedCount: 0, missingCount: 0 },
        comments: [],
        fallbackFetchNeeded: false,
      },
    });

    const freshCtx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 5 });
    freshCtx.context = wakeContext("issue_assigned");
    await execute(freshCtx);

    const resumeCtx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 5 });
    resumeCtx.context = wakeContext("issue_commented");
    resumeCtx.runtime = {
      sessionId: "session-1",
      sessionParams: null,
      sessionDisplayId: "session-1",
      taskKey: "PAP-1",
    };
    await execute(resumeCtx);

    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>;
    const runBodies = calls
      .filter(([input]) => String(input).endsWith("/v1/runs"))
      .map(([, init]) => JSON.parse(String(init?.body)) as { input: string });
    expect(runBodies).toHaveLength(2);
    // Fresh run: brief exactly once (task markdown only; wake-prompt copy suppressed).
    expect(runBodies[0]!.input.split(description)).toHaveLength(2);
    // Stable-session resume: compact task markdown, no re-sent brief.
    expect(runBodies[1]!.input).toContain("Paperclip task context:");
    expect(runBodies[1]!.input).not.toContain(description);
  });

  it.each([false, true])("delivers the shared assignment and ordered comments at the HTTP boundary (resumed=%s)", async (resumed) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "completed", output: "done" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 5,
      payloadTemplate: { input: "Custom gateway instruction." },
    });
    const promptContext = createPromptContextFixture();
    ctx.context = { ...promptContext, conversationMode: true };
    if (resumed) ctx.runtime.sessionId = "prior-session";

    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>;
    const runCall = calls.find(([input]) => String(input).endsWith("/v1/runs"));
    const input = JSON.parse(String(runCall?.[1]?.body)).input as string;
    expect(input).toContain("Custom gateway instruction.");
    expect(input.indexOf("Append the same ledger entry.")).toBeGreaterThanOrEqual(0);
    expect(input.indexOf("Append the same ledger entry.")).toBeLessThan(input.indexOf("Change the final scope to the launch checklist."));
    expect(input.split("Append the same ledger entry.")).toHaveLength(3);
    expect(input).not.toContain("Structured wake payload JSON:");
    expect(input.split("Keep this deliberate repetition. Keep this deliberate repetition.")).toHaveLength(2);
    const continuationHeading = "## Current request and continuation context";
    const continuationStart = input.indexOf(continuationHeading);
    const fencedStart = input.indexOf("```text\n{", continuationStart);
    const fencedEnd = input.indexOf("\n```", fencedStart + "```text\n".length);
    expect(continuationStart).toBeGreaterThanOrEqual(0);
    expect(fencedStart).toBeGreaterThan(continuationStart);
    expect(fencedEnd).toBeGreaterThan(fencedStart);
    const continuation = JSON.parse(input.slice(
      fencedStart + "```text\n".length,
      fencedEnd,
    )) as Record<string, unknown>;
    expect(continuation.objectiveSource).toEqual(promptContext.executionContinuation.objectiveSource);
    if (resumed) {
      expect(input).toContain("## Compact assignment");
      expect(continuation.objective).toBe("Keep this deliberate repetition. Keep this deliberate repetition.");
    } else {
      expect(continuation).not.toHaveProperty("objective");
    }
  });

  it("routes a bare Hermes dashboard URL on port 9119 through the API prefix", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "http://127.0.0.1:9119/api/v1/runs") {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url === "http://127.0.0.1:9119/api/v1/runs/run-hermes-1/events") {
        return new Response(
          sseStream(
            [
              "event: run.completed",
              "data: {\"status\":\"completed\",\"output\":\"done\"}",
              "",
            ].join("\n"),
          ),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:9119",
      apiKey: "secret-key",
      timeoutSec: 5,
    });
    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(ctx.onMeta).toHaveBeenCalledWith(
      expect.objectContaining({
        commandArgs: ["http://127.0.0.1:9119/api/v1/runs"],
      }),
    );
    expect((ctx.onLog as ReturnType<typeof vi.fn>).mock.calls.map(([, line]) => String(line)).join("\n"))
      .toContain("creating run at http://127.0.0.1:9119/api/v1/runs");
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual(
      expect.arrayContaining([
        "http://127.0.0.1:9119/api/v1/runs",
        "http://127.0.0.1:9119/api/v1/runs/run-hermes-1/events",
      ]),
    );
  });

  it("renders current wake comments once when the gateway task brief owns them", async () => {
    const commentBody = "Keep this current comment exactly once.";
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key" });
    ctx.context = {
      issueId: "issue-1",
      paperclipTaskMarkdown: [
        "Paperclip task context:",
        '- Issue: "PAP-1"',
      ].join("\n"),
      paperclipTurnContext: {
        version: 1,
        assignment: { owner: "task_markdown" },
        events: { owner: "wake_prompt", comments: [{ id: "comment-1", revision: "rev-1" }] },
      },
      paperclipWake: {
        reason: "issue_commented",
        issue: { id: "issue-1", identifier: "PAP-1", title: "Do the thing", status: "in_progress" },
        commentWindow: { requestedCount: 1, includedCount: 1, missingCount: 0 },
        comments: [{ id: "comment-1", body: commentBody }],
        fallbackFetchNeeded: false,
      },
    };

    await execute(ctx);
    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>;
    const runCall = calls.find(([input]) => String(input).endsWith("/v1/runs"));
    const prompt = JSON.parse(String(runCall?.[1]?.body)).input as string;
    expect(prompt.split(commentBody)).toHaveLength(2);
  });

  it("routes the default Hermes dashboard chat URL on port 9119 through the API prefix", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "http://127.0.0.1:9119/api/v1/runs") {
        return new Response(JSON.stringify({ run_id: "run-hermes-chat", status: "started" }), { status: 200 });
      }
      if (url === "http://127.0.0.1:9119/api/v1/runs/run-hermes-chat/events") {
        return new Response(
          sseStream(
            [
              "event: run.completed",
              "data: {\"status\":\"completed\",\"output\":\"done\"}",
              "",
            ].join("\n"),
          ),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:9119/chat",
      apiKey: "secret-key",
      timeoutSec: 5,
    });
    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(ctx.onMeta).toHaveBeenCalledWith(
      expect.objectContaining({
        commandArgs: ["http://127.0.0.1:9119/api/v1/runs"],
      }),
    );
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual(
      expect.arrayContaining([
        "http://127.0.0.1:9119/api/v1/runs",
        "http://127.0.0.1:9119/api/v1/runs/run-hermes-chat/events",
      ]),
    );
  });

  it("redacts echoed auth material from stream logs and summaries", async () => {
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 5,
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(
          sseStream(
            [
              "event: message.delta",
              "data: {\"delta\":\"Authorization: Bearer secret-key\\nX-Hermes-Session-Key: paperclip:company:company-1:agent:agent-1:issue:issue-1\"}",
              "",
              "event: run.completed",
              "data: {\"status\":\"completed\",\"output\":\"Authorization: Bearer secret-key\\nraw key secret-key\\nX-Hermes-Session-Key: paperclip:company:company-1:agent:agent-1:issue:issue-1\"}",
              "",
            ].join("\n"),
          ),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(ctx);
    const logText = (ctx.onLog as ReturnType<typeof vi.fn>).mock.calls.map(([, line]) => String(line)).join("\n");

    expect(result.exitCode).toBe(0);
    expect(result.summary).toContain("Bearer [redacted]");
    expect(result.summary).toContain("raw key [redacted len=10]");
    expect(result.summary).toContain("X-Hermes-Session-Key: [redacted]");
    expect(result.summary).not.toContain("secret-key");
    expect(result.summary).not.toContain("paperclip:company:company-1:agent:agent-1:issue:issue-1");
    expect(result.resultJson?.output).toBe(result.summary);
    expect(logText).toContain("Bearer [redacted]");
    expect(logText).toContain("X-Hermes-Session-Key: [redacted]");
    expect(logText).not.toContain("secret-key");
    expect(logText).not.toContain("paperclip:company:company-1:agent:agent-1:issue:issue-1");
  });

  it("redacts agent-scoped Paperclip session keys from logs and public result metadata", async () => {
    const ctx = makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      sessionKeyStrategy: "agent",
      timeoutSec: 5,
    });
    const agentSessionKey = "paperclip:company:company-1:agent:agent-1";
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response(
          sseStream(
            [
              "event: message.delta",
              `data: {"delta":"session ${agentSessionKey}"}`,
              "",
              "event: run.completed",
              `data: {"status":"completed","output":"session ${agentSessionKey}","session_id":"${agentSessionKey}"}`,
              "",
            ].join("\n"),
          ),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(ctx);
    const logText = (ctx.onLog as ReturnType<typeof vi.fn>).mock.calls.map(([, line]) => String(line)).join("\n");

    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("session [redacted-session-key]");
    expect(result.sessionId).toBe("[redacted-session-key]");
    expect(result.sessionDisplayId).toBe("[redacted-session-key]");
    expect(result.resultJson?.session_id).toBe("[redacted-session-key]");
    expect(result.sessionParams).toEqual({
      hermesRunId: "run-hermes-1",
      strategy: "agent",
    });
    expect(logText).toContain("[redacted-session-key]");
    expect(logText).not.toContain(agentSessionKey);
  });

  it("falls back to polling when SSE is unavailable", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Response("no stream", { status: 503 });
      }
      return new Response(JSON.stringify({
        status: "completed",
        output: "polled done",
        session_id: "session-polled",
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 5,
      pollIntervalMs: 250,
    }));

    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("polled done");
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/v1/runs/run-hermes-1"))).toBe(true);
  });

  it("maps HTTP auth failures", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "bad key" }), { status: 401 })));
    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
    }));
    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_auth_failed");
    expect(result.errorMessage).toContain("Check adapterConfig.apiKey matches the Hermes API_SERVER_KEY");
  });

  it("retries run create on gateway 429 before succeeding", async () => {
    vi.useFakeTimers();
    try {
      let createCalls = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/runs") && init?.method === "POST") {
          createCalls += 1;
          if (createCalls === 1) {
            return new Response(
              JSON.stringify({ error: { message: "Too many concurrent runs (max 10)", type: "rate_limit_error", code: "rate_limit_exceeded" } }),
              { status: 429, headers: { "retry-after": "1" } },
            );
          }
          return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
        }
        if (url.endsWith("/events")) {
          return new Response(
            sseStream(["event: run.completed", "data: {\"status\":\"completed\",\"output\":\"done\"}", ""].join("\n")),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 60 });
      ctx.onDispatch = vi.fn();

      const runPromise = execute(ctx);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await runPromise;

      expect(result.exitCode).toBe(0);
      expect(result.summary).toBe("done");
      expect(createCalls).toBe(2);
      expect(ctx.onDispatch).toHaveBeenCalledTimes(1);
      const logText = (ctx.onLog as ReturnType<typeof vi.fn>).mock.calls.map(([, line]) => String(line)).join("\n");
      expect(logText).toContain("run create rate limited (HTTP 429)");
      expect(logText).toContain("retry 1/3");
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces the 429 for transient retry scheduling after exhausting create retries", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/runs") && init?.method === "POST") {
          return new Response(
            JSON.stringify({ error: { message: "Too many concurrent runs (max 10)", type: "rate_limit_error", code: "rate_limit_exceeded" } }),
            { status: 429, headers: { "retry-after": "1" } },
          );
        }
        return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 60 });

      const runPromise = execute(ctx);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(120_000);
      const result = await runPromise;

      expect(result.exitCode).toBe(1);
      expect(result.errorCode).toBe("hermes_gateway_rate_limited");
      expect(result.errorFamily).toBe("transient_upstream");
      // retryNotBefore must reach the platform as an absolute timestamp: the
      // scheduler parses it with new Date(value), so a raw "45" would schedule
      // the retry in 2045.
      const retryAt = Date.parse(String(result.retryNotBefore));
      expect(Number.isFinite(retryAt)).toBe(true);
      expect(Math.abs(retryAt - Date.now())).toBeLessThanOrEqual(180_000);
      const createCalls = fetchMock.mock.calls.filter(
        ([input, init]) => String(input).endsWith("/v1/runs") && init?.method === "POST",
      );
      expect(createCalls).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry when the gateway Retry-After exceeds the in-process budget", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ error: { message: "Too many concurrent runs (max 10)", type: "rate_limit_error", code: "rate_limit_exceeded" } }),
        { status: 429, headers: { "retry-after": "45" } },
      ));
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 60,
    }));

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_rate_limited");
    // The delta-seconds header must be converted to an absolute timestamp for
    // the platform scheduler (new Date(value) would parse "45" as 2045).
    expect(result.retryNotBefore).not.toBe("45");
    const retryAt = Date.parse(String(result.retryNotBefore));
    expect(Number.isFinite(retryAt)).toBe(true);
    expect(retryAt - Date.now()).toBeGreaterThanOrEqual(44_000);
    expect(retryAt - Date.now()).toBeLessThanOrEqual(46_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the retry schedule when the run-log sink fails on the retry line", async () => {
    vi.useFakeTimers();
    try {
      let createCalls = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/runs") && init?.method === "POST") {
          createCalls += 1;
          if (createCalls === 1) {
            return new Response(
              JSON.stringify({ error: { message: "Too many concurrent runs (max 10)", type: "rate_limit_error", code: "rate_limit_exceeded" } }),
              { status: 429, headers: { "retry-after": "1" } },
            );
          }
          return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
        }
        if (url.endsWith("/events")) {
          return new Response(
            sseStream(["event: run.completed", "data: {\"status\":\"completed\",\"output\":\"done\"}", ""].join("\n")),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response(JSON.stringify({ status: "completed", output: "done" }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 60 });
      ctx.onLog = vi.fn(async (_stream: "stdout" | "stderr", chunk: string) => {
        if (String(chunk).includes("retrying")) throw new Error("log sink down");
        return undefined;
      });

      const runPromise = execute(ctx);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await runPromise;

      expect(result.exitCode).toBe(0);
      expect(createCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a 429 that does not come from the gateway's create limiter", async () => {
    const fetchMock = vi.fn(async () => new Response("Rate limit exceeded", { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 60,
    }));

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_rate_limited");
    expect(result.errorFamily).toBe("transient_upstream");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry non-429 run create failures", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "bad key" }), { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 60,
    }));

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_auth_failed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts the retry loop when cancelled during rate-limit backoff", async () => {
    vi.useFakeTimers();
    try {
      let createCalls = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/runs") && init?.method === "POST") {
          createCalls += 1;
          return new Response(
            JSON.stringify({ error: { message: "Too many concurrent runs (max 10)", type: "rate_limit_error", code: "rate_limit_exceeded" } }),
            { status: 429, headers: { "retry-after": "1" } },
          );
        }
        return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      const controller = new AbortController();
      const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 60 });
      ctx.onCancellationReady = vi.fn(async () => { ctx.signal = controller.signal; });
      ctx.onDispatch = vi.fn();

      const runPromise = execute(ctx);
      // Let the first create request fire and get the 429.
      await vi.advanceTimersByTimeAsync(0);
      expect(createCalls).toBe(1);
      // The retry loop is now in the backoff delay. Abort the run.
      controller.abort();
      // Let the abort listener resolve the delay promise.
      await vi.advanceTimersByTimeAsync(0);
      const result = await runPromise;

      expect(result.exitCode).toBe(null);
      expect(result.errorCode).toBe("cancelled");
      expect(result.executionRecovery).toEqual({ kind: "bootstrap", providerWorkStarted: false });
      expect(ctx.onCancellationReady).toHaveBeenCalledOnce();
      // Only the initial 429'd attempt — no retry after cancellation.
      expect(createCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the active run and acknowledges the provider stop when cancelled after create succeeds", async () => {
    vi.useFakeTimers();
    try {
      let stopCalled = false;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/runs") && init?.method === "POST") {
          return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
        }
        if (url.endsWith("/events")) {
          // The event stream stays open without a terminal event so the
          // active run keeps running until the operator Stop aborts it.
          return new Promise<Response>(() => {});
        }
        if (url.endsWith("/stop")) {
          stopCalled = true;
          return new Response(JSON.stringify({ status: "stopping" }), { status: 200 });
        }
        // GET /v1/runs/{id}: the remote run reports cancelled once the stop
        // request has been accepted, matching the gateway's stop lifecycle.
        // Include usage/cost so the cancelled path can preserve reported spend.
        return new Response(JSON.stringify(
          stopCalled
            ? { status: "cancelled", usage: { input_tokens: 120, output_tokens: 30 }, cost_usd: 0.0021 }
            : { status: "running" },
        ), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      const controller = new AbortController();
      const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 60 });
      ctx.onCancellationReady = vi.fn(async () => { ctx.signal = controller.signal; });
      ctx.onDispatch = vi.fn();

      const runPromise = execute(ctx);
      // Let the create request fire, onCancellationReady register the signal,
      // and the active-run race start awaiting (the event stream hangs).
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.onCancellationReady).toHaveBeenCalledOnce();
      // Operator Stop aborts the run while it is still active.
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      const result = await runPromise;

      expect(result.exitCode).toBe(null);
      expect(result.errorCode).toBe("cancelled");
      expect(result.timedOut).toBe(false);
      // Active-run cancellation did provider work, so it is not a bootstrap
      // recovery (providerWorkStarted stays true by omission).
      expect(result.executionRecovery).toBeUndefined();
      expect(result.resultJson?.run_id).toBe("run-hermes-1");
      expect(result.resultJson?.status).toBe("cancelled");
      expect(result.resultJson?.executionCancellation).toMatchObject({ state: "acknowledged" });
      // Usage and cost from the cancelled run's final status are preserved.
      expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 30 });
      expect(result.costUsd).toBe(0.0021);
      expect(result.resultJson?.usage).toEqual({ inputTokens: 120, outputTokens: 30 });
      expect(result.resultJson?.cost_usd).toBe(0.0021);
      expect(result.sessionParams).toEqual({ hermesRunId: "run-hermes-1", strategy: "issue" });
      // The stop request was sent and the final status was fetched.
      expect(stopCalled).toBe(true);
      expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/stop"))).toBe(true);
      expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/run-hermes-1"))).toBe(true);
      // No second create — the run was already created before the Stop.
      const createCalls = fetchMock.mock.calls.filter(([input, init]) =>
        String(input).endsWith("/v1/runs") && init?.method === "POST");
      expect(createCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds the stop request with a timeout so a hanging gateway cannot stall cancellation", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/runs") && init?.method === "POST") {
          return new Response(JSON.stringify({ run_id: "run-hermes-1", status: "started" }), { status: 200 });
        }
        if (url.endsWith("/events")) {
          return new Promise<Response>(() => {});
        }
        if (url.endsWith("/stop")) {
          // Simulate a gateway that accepts the connection but never responds.
          // The AbortController in stopRun fires after STOP_GRACE_MS and
          // rejects this promise so the cancellation path is not stalled.
          return new Promise<Response>((_, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) {
              reject(new Error("The operation was aborted"));
              return;
            }
            signal?.addEventListener("abort", () => reject(new Error("The operation was aborted")));
          });
        }
        return new Response(JSON.stringify({ status: "running" }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      const controller = new AbortController();
      const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "***", timeoutSec: 60 });
      ctx.onCancellationReady = vi.fn(async () => { ctx.signal = controller.signal; });
      ctx.onDispatch = vi.fn();

      const runPromise = execute(ctx);
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.onCancellationReady).toHaveBeenCalledOnce();
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      // The stop request is in-flight with AbortSignal.timeout(STOP_GRACE_MS).
      // Advance past STOP_GRACE_MS so the signal aborts and stopRun returns
      // null, then past fetchFinalStatus's own STOP_GRACE_MS deadline so it
      // completes without finding a terminal status (the run stays "running").
      await vi.advanceTimersByTimeAsync(STOP_GRACE_MS * 2 + 1);
      const result = await runPromise;

      // Even with a hanging stop, cancellation completes — the stop timed
      // out (stopRun returned null), fetchFinalStatus ran its own deadline,
      // and the cancelled result is returned without acknowledged.
      expect(result.errorCode).toBe("cancelled");
      expect(result.resultJson?.run_id).toBe("run-hermes-1");
      expect(result.resultJson?.status).toBe("cancelling");
      // No acknowledged cancellation — the stop did not confirm.
      expect(result.resultJson?.executionCancellation).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns cancelled without a bootstrap claim when stopped during a stalled create", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/runs") && init?.method === "POST") {
          // The gateway accepts the create connection but never responds;
          // only the create request's abort signal can unblock it.
          return new Promise<Response>((_, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) {
              reject(new Error("The operation was aborted"));
              return;
            }
            signal?.addEventListener("abort", () => reject(new Error("The operation was aborted")));
          });
        }
        return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      const controller = new AbortController();
      const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "***", timeoutSec: 60 });
      ctx.onCancellationReady = vi.fn(async () => { ctx.signal = controller.signal; });
      ctx.onDispatch = vi.fn();

      const runPromise = execute(ctx);
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.onCancellationReady).toHaveBeenCalledOnce();
      // The create request is in flight and stalled. Operator Stop.
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      const result = await runPromise;

      expect(result.exitCode).toBe(null);
      expect(result.errorCode).toBe("cancelled");
      expect(result.timedOut).toBe(false);
      // The create outcome is unknown, so no executionRecovery claim is
      // made: absent evidence never authorizes replay, and the host must
      // reconcile the uncertain dispatch instead of trusting "never started".
      expect(result.executionRecovery).toBeUndefined();
      // Exactly one create attempt - no retry after Stop.
      const createCalls = fetchMock.mock.calls.filter(([input, init]) =>
        String(input).endsWith("/v1/runs") && init?.method === "POST");
      expect(createCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a stalled create request with a deadline so the invocation cannot hang", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/runs") && init?.method === "POST") {
          // The gateway accepts the create connection but never responds;
          // only the create request's abort signal can unblock it.
          return new Promise<Response>((_, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) {
              reject(new Error("The operation was aborted"));
              return;
            }
            signal?.addEventListener("abort", () => reject(new Error("The operation was aborted")));
          });
        }
        return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "***", timeoutSec: 60 });
      ctx.onCancellationReady = vi.fn(async () => { ctx.signal = new AbortController().signal; });
      ctx.onDispatch = vi.fn();

      const runPromise = execute(ctx);
      await vi.advanceTimersByTimeAsync(0);
      // No operator Stop: advance past the per-attempt create deadline
      // and the stalled request is aborted and surfaced as transient.
      await vi.advanceTimersByTimeAsync(CREATE_REQUEST_TIMEOUT_MS + 1);
      const result = await runPromise;

      expect(result.exitCode).toBe(1);
      expect(result.errorCode).toBe("hermes_gateway_connect_failed");
      expect(result.errorFamily).toBe("transient_upstream");
      expect(String(result.errorMessage)).toContain("stalled");
      const createCalls = fetchMock.mock.calls.filter(([input, init]) =>
        String(input).endsWith("/v1/runs") && init?.method === "POST");
      expect(createCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces a transient error when the create response body stalls past the deadline", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/runs") && init?.method === "POST") {
          // Headers arrive (fetch resolves) but the response body stalls.
          // The deadline aborts the body stream, which rejects with a
          // DOMException AbortError whose message is read-only, so the
          // create-stall handler must build a fresh error instead of
          // mutating it.
          const signal = init?.signal;
          const textPromise = new Promise<string>((_, reject) => {
            if (signal?.aborted) {
              reject(new DOMException("The operation was aborted", "AbortError"));
              return;
            }
            signal?.addEventListener("abort", () =>
              reject(new DOMException("The operation was aborted", "AbortError")));
          });
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            text: () => textPromise,
          } as unknown as Response;
        }
        return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      const ctx = makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 60 });
      ctx.onCancellationReady = vi.fn(async () => { ctx.signal = new AbortController().signal; });
      ctx.onDispatch = vi.fn();

      const runPromise = execute(ctx);
      await vi.advanceTimersByTimeAsync(0);
      // No operator Stop: advance past the per-attempt create deadline.
      // The stalled body read is aborted and must surface as transient.
      await vi.advanceTimersByTimeAsync(CREATE_REQUEST_TIMEOUT_MS + 1);
      const result = await runPromise;

      expect(result.exitCode).toBe(1);
      expect(result.errorCode).toBe("hermes_gateway_connect_failed");
      expect(result.errorFamily).toBe("transient_upstream");
      expect(String(result.errorMessage)).toContain("stalled");
      const createCalls = fetchMock.mock.calls.filter(([input, init]) =>
        String(input).endsWith("/v1/runs") && init?.method === "POST");
      expect(createCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("includes network causes in connection failure messages", async () => {
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND host.docker.internal"), { code: "ENOTFOUND" });
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw Object.assign(new Error("fetch failed"), { cause });
    }));

    const result = await execute(makeCtx({
      apiBaseUrl: "http://host.docker.internal:8642",
      apiKey: "secret-key",
      dangerouslyAllowInsecureRemoteHttp: true,
    }));

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_connect_failed");
    expect(result.errorMessage).toContain("ENOTFOUND");
    expect(result.errorMessage).toContain("host.docker.internal");
  });

  it.each([
    ["http://127.0.0.1:8642", { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 8642 }],
    ["http://[::1]:8642", { code: "ECONNREFUSED", syscall: "connect", address: "::1", port: 8642 }],
    ["http://localhost:8642", { code: "ECONNREFUSED", errors: [
      { code: "ECONNREFUSED", syscall: "connect", address: "::1", port: 8642 },
      { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 8642 },
    ] }],
    ["https://localhost", { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 443 }],
    ["http://localhost", { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 80 }],
  ])("explains the server-side loopback gateway at %s without claiming non-dispatch", async (apiBaseUrl, cause) => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      throw Object.assign(new Error("fetch failed"), { cause });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({ apiBaseUrl, apiKey: "gateway-private-key" });
    ctx.onDispatch = vi.fn();
    const result = await execute(ctx);

    expect(result.errorMessage).toContain("refers to the Paperclip server, not an agent sandbox");
    expect(result.errorMessage).toContain("adapterConfig.apiBaseUrl");
    expect(result.errorMessage).toContain("hermes_local");
    expect(result.errorMessage).not.toContain("gateway-private-key");
    expect(result.errorMeta).toEqual({ category: "gateway_loopback_connection_refused", phase: "create_run" });
    expect(result).toMatchObject({ exitCode: 1, signal: null, timedOut: false,
      errorCode: "hermes_gateway_connect_failed", errorFamily: "transient_upstream", retryNotBefore: null });
    expect(result.executionRecovery).toBeUndefined();
    expect(result.resultJson).toEqual({ connectionFailure: {
      schemaVersion: 1, provider: "hermes_gateway", operation: "create_run", reason: "connection_refused",
    } });
    expect(ctx.onDispatch).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBeUndefined();
  });

  it.each([
    ["https://gateway.example.test:8642", { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 8642 }],
    ["http://localhost:8642", { code: "ECONNREFUSED", syscall: "connect", address: "192.0.2.1", port: 8642 }],
    ["http://localhost:8642", { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 9000 }],
    ["http://127.0.0.2:8642", { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 8642 }],
    ["http://localhost:8642", { code: "ETIMEDOUT", syscall: "connect", address: "127.0.0.1", port: 8642 }],
    ["http://localhost:8642", { code: "EHOSTUNREACH", syscall: "connect", address: "127.0.0.1", port: 8642 }],
    ["http://localhost:8642", { code: "ECONNREFUSED", address: "127.0.0.1", port: 8642 }],
    ["http://localhost:8642", { message: "ECONNREFUSED connect 127.0.0.1:8642" }],
    ["http://localhost:8642", { code: "ECONNREFUSED", errors: [] }],
    ["http://localhost:8642", { code: "ECONNREFUSED", errors: [
      { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 8642 },
      { code: "ETIMEDOUT", syscall: "connect", address: "::1", port: 8642 },
    ] }],
  ])("keeps ambiguous or nonmatching transport errors generic at %s", async (apiBaseUrl, cause) => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw Object.assign(new Error("fetch failed"), { cause }); }));
    const result = await execute(makeCtx({ apiBaseUrl, apiKey: "secret-key" }));
    expect(result.errorCode).toBe("hermes_gateway_connect_failed");
    expect(result.errorMessage).not.toContain("refers to the Paperclip server");
    expect(result.errorMeta).toEqual({});
    expect(result.executionRecovery).toBeUndefined();
  });

  it("does not infer loopback refusal from an HTTP provider response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 8642,
    }), { status: 503 })));
    const result = await execute(makeCtx({ apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key" }));
    expect(result.errorCode).toBe("hermes_gateway_upstream_error");
    expect(result.errorMeta?.category).toBeUndefined();
    expect(result.errorMessage).not.toContain("refers to the Paperclip server");
    expect(result.executionRecovery).toBeUndefined();
  });

  it("redacts echoed auth material from HTTP error payloads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            message: "Authorization rejected: Bearer secret-key raw secret-key",
            detail: "X-Hermes-Session-Key: paperclip:company:company-1:agent:agent-1:issue:issue-1",
            nested: {
              note: "session paperclip:company:company-1:agent:agent-1",
            },
          }),
          { status: 401 },
        )),
    );

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
    }));

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_auth_failed");
    expect(result.errorMeta?.body).toEqual({
      message: "Authorization rejected: Bearer [redacted] raw [redacted len=10]",
      detail: "X-Hermes-Session-Key: [redacted]",
      nested: {
        note: "session [redacted-session-key]",
      },
    });
    expect(result.errorMessage).not.toContain("secret-key");
    expect(result.errorMessage).not.toContain("paperclip:company:company-1:agent:agent-1:issue:issue-1");
  });

  it("calls stop on timeout", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        return new Response(JSON.stringify({ run_id: "run-slow", status: "started" }), { status: 200 });
      }
      if (url.endsWith("/events")) {
        return new Promise<Response>(() => {});
      }
      if (url.endsWith("/stop")) {
        return new Response(JSON.stringify({ status: "stopping" }), { status: 200 });
      }
      if (init?.method === "GET") {
        return new Response(JSON.stringify({ status: "cancelled", last_event: "run.cancelled" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "running" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      apiBaseUrl: "http://127.0.0.1:8642",
      apiKey: "secret-key",
      timeoutSec: 0.001,
    }));

    expect(result.timedOut).toBe(true);
    expect(result.errorCode).toBe("hermes_gateway_timeout");
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/stop"))).toBe(true);
  });
});

describe("gateway connection failure reporting", () => {
  const config = { apiBaseUrl: "https://gateway.example.test", apiKey: "gateway-private-key" };
  const marker = (operation: string, reason: string) => ({
    schemaVersion: 1, provider: "hermes_gateway", operation, reason,
  });

  it.each([
    [{}, "api_base_url_missing", "endpoint_missing"],
    [{ apiBaseUrl: "not a URL" }, "api_base_url_invalid", "endpoint_invalid"],
    [{ apiBaseUrl: "ftp://gateway.example.test" }, "api_base_url_invalid", "endpoint_invalid"],
    [{ apiBaseUrl: "http://gateway.example.test" }, "plain_http_remote_denied", "insecure_transport"],
    [{ apiBaseUrl: config.apiBaseUrl }, "api_key_missing", "credentials_missing"],
  ])("classifies configuration failure %s without dispatch", async (settings, code, reason) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx(settings);
    ctx.onDispatch = vi.fn();
    const result = await execute(ctx);
    expect(result).toMatchObject({ exitCode: 1, signal: null, timedOut: false,
      errorCode: `hermes_gateway_${code}`, resultJson: { connectionFailure: marker("configuration", reason) } });
    expect(result.errorMessage).toBeTruthy();
    expect(ctx.onDispatch).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [401, "auth_failed", "authentication_failed", null],
    [403, "auth_failed", "authentication_failed", null],
    [404, "runs_unsupported", "endpoint_not_found", null],
    [429, "rate_limited", "rate_limited", "transient_upstream"],
    [500, "upstream_error", "remote_unavailable", "transient_upstream"],
    [503, "upstream_error", "remote_unavailable", "transient_upstream"],
    [599, "upstream_error", "remote_unavailable", "transient_upstream"],
  ])("classifies HTTP %i without changing retry or dispatch behavior", async (status, code, reason, errorFamily) => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ detail: "remote failure" }), {
      status, headers: { "retry-after": "7" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx(config);
    ctx.onDispatch = vi.fn();
    const result = await execute(ctx);
    expect(result).toMatchObject({ exitCode: 1, signal: null, timedOut: false,
      errorCode: `hermes_gateway_${code}`, errorFamily, retryNotBefore: expect.any(String),
      errorMeta: { status, body: { detail: "remote failure" } },
      resultJson: { connectionFailure: marker("create_run", reason) } });
    // normalizeRetryNotBeforeForTest converts the delta-seconds Retry-After
    // ("7") into an absolute ISO timestamp for the platform scheduler.
    expect(result.retryNotBefore).not.toBe("7");
    expect(Number.isFinite(Date.parse(String(result.retryNotBefore)))).toBe(true);
    expect(result.errorMessage).toContain(`Hermes gateway HTTP ${status}`);
    expect(result.executionRecovery).toBeUndefined();
    expect(ctx.onDispatch).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(Object.keys(result.resultJson ?? {})).toEqual(["connectionFailure"]);
  });

  const drainingBody = () => JSON.stringify({ error: {
    message: "Gateway is draining existing work; retry shortly.", type: "invalid_request_error", code: "gateway_draining",
  } });

  it("proves no provider work started when the create request is refused for a gateway drain", async () => {
    const fetchMock = vi.fn(async () => new Response(drainingBody(), { status: 503, headers: { "retry-after": "1" } }));
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx(config);
    ctx.onDispatch = vi.fn();
    const result = await execute(ctx);
    expect(result).toMatchObject({ exitCode: 1, signal: null, timedOut: false,
      errorCode: "hermes_gateway_upstream_error", errorFamily: "transient_upstream", retryNotBefore: "1",
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      resultJson: { connectionFailure: marker("create_run", "remote_unavailable") } });
    expect(ctx.onDispatch).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ["another 503 code", 503, JSON.stringify({ error: { code: "service_unavailable" } }), false],
    ["a top-level drain code", 503, JSON.stringify({ code: "gateway_draining" }), false],
    ["a drain code on another 5xx", 502, drainingBody(), false],
    ["a drain code on a rate limit", 429, drainingBody(), false],
    ["a drain code after a redirect", 503, drainingBody(), true],
  ])("keeps the admission outcome unknown for %s", async (_label, status, body, redirected) => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      const response = new Response(body, { status });
      if (redirected) Object.defineProperty(response, "redirected", { value: true });
      return response;
    }));
    const result = await execute(makeCtx(config));
    expect(result.exitCode).toBe(1);
    expect(result.executionRecovery).toBeUndefined();
  });

  it("does not claim non-admission when a drain refusal arrives after the run was accepted", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v1/runs")) return new Response(JSON.stringify({ run_id: "run-accepted" }));
      return new Response(drainingBody(), { status: 503 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await execute(makeCtx({ ...config, timeoutSec: 0.3, pollIntervalMs: 250, eventReconnectMs: 250 }));
    expect(result).toMatchObject({ timedOut: true, errorCode: "hermes_gateway_timeout" });
    expect(result.executionRecovery).toBeUndefined();
    expect(result.resultJson?.run_id).toBe("run-accepted");
  });

  it.each([
    ["ECONNREFUSED", "connection_refused"], ["ENOTFOUND", "dns_failure"], ["EAI_AGAIN", "dns_failure"],
    ["EHOSTUNREACH", "network_unreachable"], ["ENETUNREACH", "network_unreachable"],
    ["ECONNRESET", "connection_reset"], ["EPIPE", "connection_reset"], ["UND_ERR_SOCKET", "connection_reset"],
    ["ETIMEDOUT", "connection_timeout"], ["UND_ERR_CONNECT_TIMEOUT", "connection_timeout"],
    ["UND_ERR_HEADERS_TIMEOUT", "connection_timeout"], ["UND_ERR_BODY_TIMEOUT", "connection_timeout"],
    ["CERT_HAS_EXPIRED", "tls_failure"], ["CERT_NOT_YET_VALID", "tls_failure"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "tls_failure"], ["SELF_SIGNED_CERT_IN_CHAIN", "tls_failure"],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "tls_failure"], ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "tls_failure"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "tls_failure"],
  ])("classifies structured fetch cause %s", async (code, reason) => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("external transport failed"), { code }) });
    }));
    const result = await execute(makeCtx(config));
    expect(result).toMatchObject({ exitCode: 1, signal: null, timedOut: false,
      errorCode: "hermes_gateway_connect_failed", errorFamily: "transient_upstream", retryNotBefore: null,
      resultJson: { connectionFailure: marker("create_run", reason) } });
    expect(result.errorMessage).toContain(code);
    expect(result.executionRecovery).toBeUndefined();
  });

  it("classifies a network failure reading the create response without rewriting its error", async () => {
    const response = new Response("unread");
    vi.spyOn(response, "text").mockRejectedValue(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }));
    vi.stubGlobal("fetch", vi.fn(async () => response));
    const result = await execute(makeCtx(config));
    expect(result).toMatchObject({ exitCode: 1, signal: null, timedOut: false,
      errorCode: "hermes_gateway_protocol_error", errorFamily: null, errorMessage: "terminated",
      resultJson: { connectionFailure: marker("create_run", "connection_reset") } });
    expect(result.executionRecovery).toBeUndefined();
  });

  it("requires every aggregate member to prove the same external failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed", { cause: {
      code: "ECONNREFUSED", errors: [{ code: "ECONNREFUSED" }, { code: "ECONNREFUSED" }],
    } }); }));
    const result = await execute(makeCtx(config));
    expect(result.resultJson).toEqual({ connectionFailure: marker("create_run", "connection_refused") });
  });

  it.each([
    undefined, { message: "ECONNREFUSED" }, { code: "ERR_INTERNAL_ASSERTION" }, { code: "toString" },
    { code: "ECONNREFUSED", errors: [] }, { code: "ECONNREFUSED", errors: "invalid" },
    { code: "ECONNREFUSED", errors: Array.from({ length: 9 }, () => ({ code: "ECONNREFUSED" })) },
    { code: "ECONNREFUSED", errors: [{ code: "ECONNREFUSED" }, { code: "ETIMEDOUT" }] },
    { code: "ECONNREFUSED", errors: [{ code: "ECONNREFUSED" }, new TypeError("internal bug")] },
    { code: "ERR_INTERNAL_ASSERTION", errors: [{ code: "ECONNREFUSED" }] },
    { code: "ECONNRESET", name: "AbortError" },
  ])("keeps unknown, mixed, or internal transport causes reportable: %j", async (cause) => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("ECONNREFUSED", { cause }); }));
    const result = await execute(makeCtx(config));
    expect(result.errorCode).toBe("hermes_gateway_connect_failed");
    expect(result.resultJson).toBeUndefined();
  });

  it("keeps abort failures reportable even if their cause looks like a transport error", async () => {
    const aborted = Object.assign(new Error("cancelled", { cause: { code: "ECONNRESET" } }), { name: "AbortError" });
    vi.stubGlobal("fetch", vi.fn(async () => { throw aborted; }));
    const result = await execute(makeCtx(config));
    expect(result.resultJson).toBeUndefined();
    expect(result.errorCode).toBe("hermes_gateway_connect_failed");
  });

  it.each([400, 409, 422])("does not trust HTTP %i body claims about connection failures", async (status) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: "ECONNREFUSED", connectionFailure: marker("create_run", "connection_refused"),
    }), { status })));
    const result = await execute(makeCtx(config));
    expect(result.errorCode).toBe("hermes_gateway_protocol_error");
    expect(result.resultJson).toBeUndefined();
  });

  it.each(["not json", JSON.stringify({ status: "running", connectionFailure: marker("create_run", "connection_refused") })])(
    "keeps malformed successful create responses reportable", async (body) => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
      const result = await execute(makeCtx(config));
      expect(result.errorCode).toBe("hermes_gateway_protocol_error");
      expect(result.resultJson).toBeUndefined();
    },
  );

  it("does not classify a local response reader TypeError", async () => {
    const response = new Response("unread");
    vi.spyOn(response, "text").mockRejectedValue(new TypeError("cannot read property of undefined"));
    vi.stubGlobal("fetch", vi.fn(async () => response));
    const result = await execute(makeCtx(config));
    expect(result.errorCode).toBe("hermes_gateway_protocol_error");
    expect(result.resultJson).toBeUndefined();
  });

  it("does not trust a callback error with forged gateway codes or markers", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx(config);
    ctx.onDispatch = () => { throw Object.assign(new Error("callback bug"), {
      code: "hermes_gateway_auth_failed", status: 401, cause: { code: "ECONNREFUSED" },
      connectionFailure: marker("create_run", "authentication_failed"),
    }); };
    const result = await execute(ctx);
    expect(result.resultJson).toBeUndefined();
    ctx.onDispatch = () => { throw Object.assign(new Error("callback bug"), {
      code: "hermes_gateway_upstream_error", status: 503, body: { error: { code: "gateway_draining" } },
    }); };
    expect((await execute(ctx)).executionRecovery).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["completed", "failed", "cancelled"])("does not classify remote terminal %s from text or a forged marker", (status) => {
    const result = mapFinalResultForTest({
      terminal: { runId: "run-remote", status, payload: {
        error: "ECONNREFUSED", code: "ECONNREFUSED",
        connectionFailure: marker("create_run", "connection_refused"),
      } }, outputChunks: [], sessionKey: null, strategy: "none",
    });
    expect(result.resultJson?.connectionFailure).toBeUndefined();
    expect(result.errorCode).toBe(status === "completed" ? undefined : status === "failed" ? "hermes_gateway_run_failed" : "hermes_gateway_cancelled");
  });

  it("retains an ambiguous accepted-run timeout after stream, poll, and stop connection failures", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v1/runs")) return new Response(JSON.stringify({ run_id: "run-accepted" }));
      throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({ ...config, timeoutSec: 0.3, pollIntervalMs: 250, eventReconnectMs: 250 });
    const result = await execute(ctx);
    expect(result).toMatchObject({ timedOut: true, errorCode: "hermes_gateway_timeout" });
    expect(result.resultJson?.connectionFailure).toBeUndefined();
    expect(result.resultJson?.run_id).toBe("run-accepted");
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/stop"))).toBe(true);
    expect(ctx.onLog).toHaveBeenCalledWith("stderr", expect.stringContaining("status poll failed"));
  });
});

describe("testEnvironment", () => {
  it("fails remote plain HTTP before probing health", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "hermes_gateway",
      config: {
        apiBaseUrl: "http://hermes.example:8642",
        apiKey: "secret-key",
      },
    });

    expect(result.status).toBe("fail");
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "hermes_gateway_plain_http_remote_denied",
          level: "error",
        }),
      ]),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows remote plain HTTP only with the unsafe dev escape hatch", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "hermes_gateway",
      config: {
        apiBaseUrl: "http://hermes.example:8642",
        apiKey: "secret-key",
        dangerouslyAllowInsecureRemoteHttp: true,
      },
    });

    expect(result.status).toBe("warn");
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "hermes_gateway_plain_http_remote_unsafe_allowed",
          level: "warn",
        }),
        expect.objectContaining({
          code: "hermes_gateway_health_ok",
        }),
      ]),
    );
    expect(fetchMock).toHaveBeenCalled();
  });

  it("fails test environment checks when Hermes health is unreachable", async () => {
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND host.docker.internal"), { code: "ENOTFOUND" });
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw Object.assign(new Error("fetch failed"), { cause });
    }));

    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "hermes_gateway",
      config: {
        apiBaseUrl: "http://host.docker.internal:8642",
        apiKey: "secret-key",
        dangerouslyAllowInsecureRemoteHttp: true,
      },
    });

    expect(result.status).toBe("fail");
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "hermes_gateway_health_unreachable",
          level: "error",
          detail: expect.stringContaining("ENOTFOUND"),
        }),
      ]),
    );
  });

  it("fails test environment checks when Hermes health returns a non-ok status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad key", { status: 401 })));

    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "hermes_gateway",
      config: {
        apiBaseUrl: "http://127.0.0.1:8642",
        apiKey: "wrong-key",
      },
    });

    expect(result.status).toBe("fail");
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "hermes_gateway_health_failed",
          level: "error",
          message: "Hermes Gateway health endpoint returned HTTP 401.",
        }),
      ]),
    );
  });

  it("tests a bare Hermes dashboard URL on port 9119 through the API prefix", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "hermes_gateway",
      config: {
        apiBaseUrl: "http://127.0.0.1:9119",
        apiKey: "secret-key",
      },
    });

    expect(result.status).toBe("pass");
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "hermes_gateway_dashboard_root_mapped",
          level: "info",
          message: "Default Hermes dashboard root mapped to API base http://127.0.0.1:9119/api.",
          hint: expect.stringContaining("/api/v1/runs"),
        }),
      ]),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:9119/api/health",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("tests a Hermes dashboard chat URL on port 9119 through the API prefix", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "hermes_gateway",
      config: {
        apiBaseUrl: "http://127.0.0.1:9119/chat",
        apiKey: "secret-key",
      },
    });

    expect(result.status).toBe("pass");
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "hermes_gateway_dashboard_root_mapped",
          level: "info",
          message: "Default Hermes dashboard root mapped to API base http://127.0.0.1:9119/api.",
        }),
      ]),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:9119/api/health",
      expect.objectContaining({ method: "GET" }),
    );
  });
});

describe("mapFinalResultForTest", () => {
  it("maps failed statuses into adapter errors", () => {
    const result = mapFinalResultForTest({
      terminal: {
        runId: "run-1",
        status: "failed",
        payload: { status: "failed", error: "boom" },
      },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_run_failed");
    expect(result.errorMessage).toBe("boom");
    expect(result.errorFamily ?? null).toBeNull();
  });

  it.each([
    ["HTTP 429: This request would exceed your account's rate limit. Please try again later.", "transient_upstream"],
    ["HTTP 429: Rate limit exceeded: new-account-rpm/requests", "transient_upstream"],
    ["API Error: 529 overloaded_error", "transient_upstream"],
    ["HTTP 503 Service Unavailable", "transient_upstream"],
    ["HTTP/1.1 502", "transient_upstream"],
    ["502 Bad Gateway", "transient_upstream"],
    ["504 Gateway Timeout", "transient_upstream"],
  ])("classifies terminal provider failure %j as %s", (error, expectedFamily) => {
    const result = mapFinalResultForTest({
      terminal: {
        runId: "run-429",
        status: "failed",
        payload: { status: "failed", error, retry_not_before: "2099-01-01T00:05:00.000Z" },
      },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("hermes_gateway_run_failed");
    expect(result.errorFamily).toBe(expectedFamily);
    expect(result.retryNotBefore).toBe("2099-01-01T00:05:00.000Z");
  });

  it("classifies structured quota errors as provider_quota over rate_limit_error and 401", () => {
    const result = mapFinalResultForTest({
      terminal: {
        runId: "run-quota",
        status: "failed",
        payload: {
          status: "failed",
          error: {
            type: "rate_limit_error",
            code: "insufficient_quota",
            status_code: 401,
            message: "You exceeded your current quota.",
          },
          retry_after: 120,
        },
      },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(result.errorCode).toBe("hermes_gateway_run_failed");
    expect(result.errorFamily).toBe("provider_quota");
    expect(result.errorMessage).toBe("You exceeded your current quota.");
    expect(typeof result.retryNotBefore).toBe("string");
    expect(Number.isFinite(Date.parse(result.retryNotBefore!))).toBe(true);
  });

  it("maps gateway shutdown interruptions to retryable failed outcomes while keeping deliberate cancels unchanged", () => {
    const shutdown = mapFinalResultForTest({
      terminal: {
        runId: "run-shutdown",
        status: "cancelled",
        payload: { status: "cancelled", error: "Gateway shutdown interrupted the run." },
      },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(shutdown.exitCode).toBe(1);
    expect(shutdown.signal).toBeNull();
    expect(shutdown.errorCode).toBe("hermes_gateway_run_failed");
    expect(shutdown.errorFamily).toBe("transient_upstream");
    expect(shutdown.resultJson).toMatchObject({ status: "interrupted", gateway_status: "cancelled" });

    const deliberate = mapFinalResultForTest({
      terminal: {
        runId: "run-stop",
        status: "cancelled",
        payload: { status: "cancelled", error: "Stopped by operator." },
      },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(deliberate.errorCode).toBe("hermes_gateway_cancelled");
    expect(deliberate.signal).toBe("SIGTERM");
    expect(deliberate.resultJson?.status).toBe("cancelled");
    expect(deliberate.errorFamily ?? null).toBeNull();
  });

  it.each([1e20, "1e20", "99999999999999999999"])("ignores out-of-range retry_after %j without discarding terminal result", (retryAfter) => {
    const result = mapFinalResultForTest({
      terminal: {
        runId: "run-huge-retry",
        status: "failed",
        payload: {
          status: "failed",
          error: "HTTP 429: Rate limit exceeded",
          retry_after: retryAfter,
          usage: { input_tokens: 12, output_tokens: 4 },
        },
      },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(result.errorCode).toBe("hermes_gateway_run_failed");
    expect(result.errorFamily).toBe("transient_upstream");
    expect(result.retryNotBefore).toBeUndefined();
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 4 });
  });

  it("classifies camelCase statusCode 429 in nested error payloads as transient_upstream", () => {
    const result = mapFinalResultForTest({
      terminal: {
        runId: "run-camel-429",
        status: "failed",
        payload: { status: "failed", error: { statusCode: 429, message: "slow down" } },
      },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(result.errorCode).toBe("hermes_gateway_run_failed");
    expect(result.errorFamily).toBe("transient_upstream");
    expect(result.errorMessage).toBe("slow down");
  });

  it.each([
    { status: "failed", error: "HTTP 400: invalid request body" },
    { status: "failed", error: "HTTP 400: rate_limit_error header invalid" },
    { status: "failed", error: "HTTP 403: API key limit denied" },
    { status: "failed", error: "HTTP 403: overloaded project key" },
    { status: "failed", error: "HTTP/1.1 403: overloaded project key" },
    { status: "failed", error: "Validation error: maximum 500 tokens exceeded" },
    { status: "failed", error: { status_code: 403, message: "Forbidden" } },
  ])("keeps non-transient terminal error %j unclassified", (payload) => {
    const result = mapFinalResultForTest({
      terminal: { runId: "run-perm", status: "failed", payload },
      outputChunks: [],
      sessionKey: "session-key",
      strategy: "issue",
    });
    expect(result.errorCode).toBe("hermes_gateway_run_failed");
    expect(result.errorFamily ?? null).toBeNull();
  });

  it("recognizes confirmed terminal stop proofs and fails closed on unconfirmed timeout or missing status", () => {
    expect(hasHermesGatewayTerminalStopProof({ status: "completed" })).toBe(true);
    expect(hasHermesGatewayTerminalStopProof({ status: "failed" })).toBe(true);
    expect(hasHermesGatewayTerminalStopProof({ status: "cancelled" })).toBe(true);
    expect(hasHermesGatewayTerminalStopProof({ status: "interrupted", gateway_status: "cancelled" })).toBe(true);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "hermes_gateway", operation: "configuration" },
    })).toBe(true);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "hermes_gateway", operation: "create_run", reason: "rate_limited" },
    })).toBe(false);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "hermes_gateway", operation: "create_run", reason: "remote_unavailable" },
    })).toBe(false);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "hermes_gateway", operation: "create_run", reason: "connection_refused" },
    })).toBe(false);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "hermes_gateway", operation: "create_run", reason: "connection_timeout" },
    })).toBe(false);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "hermes_gateway", operation: "create_run", reason: "connection_reset" },
    })).toBe(false);
    expect(hasHermesGatewayTerminalStopProof({ status: "timeout" })).toBe(false);
    expect(hasHermesGatewayTerminalStopProof({
      connectionFailure: { provider: "hermes_gateway", operation: "stream" },
    })).toBe(false);
    expect(hasHermesGatewayTerminalStopProof(null)).toBe(false);
  });
});

describe("normalizeRetryNotBeforeForTest", () => {
  it("converts delta-seconds Retry-After into an absolute timestamp", () => {
    const at = Date.parse(String(normalizeRetryNotBeforeForTest("45")));
    expect(Number.isFinite(at)).toBe(true);
    expect(at - Date.now()).toBeGreaterThanOrEqual(44_000);
    expect(at - Date.now()).toBeLessThanOrEqual(46_000);
  });

  it("passes HTTP-date Retry-After values through as absolute timestamps", () => {
    const header = new Date(Date.now() + 30_000).toUTCString();
    const at = Date.parse(String(normalizeRetryNotBeforeForTest(header)));
    expect(Number.isFinite(at)).toBe(true);
    expect(Math.abs(at - (Date.now() + 30_000))).toBeLessThanOrEqual(1_500);
  });

  it("returns null for absent or unparseable values", () => {
    expect(normalizeRetryNotBeforeForTest(null)).toBeNull();
    expect(normalizeRetryNotBeforeForTest("")).toBeNull();
    expect(normalizeRetryNotBeforeForTest("not-a-date")).toBeNull();
  });
});

describe("rateLimitRetryDelayForTest", () => {
  it("schedules jittered exponential backoff when no Retry-After is present", () => {
    expect(rateLimitRetryDelayForTest(0, null, () => 0)).toBe(2_000);
    expect(rateLimitRetryDelayForTest(0, null, () => 0.999)).toBeLessThan(3_000);
    expect(rateLimitRetryDelayForTest(1, undefined, () => 0)).toBe(8_000);
    expect(rateLimitRetryDelayForTest(1, "", () => 0.999)).toBeLessThan(9_000);
    expect(rateLimitRetryDelayForTest(2, "not-a-date", () => 0)).toBe(30_000);
  });

  it("floors the wait at a bounded server Retry-After", () => {
    expect(rateLimitRetryDelayForTest(0, "5", () => 0)).toBe(5_000);
    expect(rateLimitRetryDelayForTest(1, "1", () => 0)).toBe(8_000);
    expect(rateLimitRetryDelayForTest(2, "0", () => 0)).toBe(30_000);
    expect(rateLimitRetryDelayForTest(0, "30", () => 0)).toBe(30_000);
  });

  it("parses HTTP-date Retry-After values as deltas from now", () => {
    const at = new Date(Date.now() + 10_000).toUTCString();
    const delay = rateLimitRetryDelayForTest(0, at, () => 0);
    // toUTCString truncates to whole seconds, so the delta loses up to 1s.
    expect(delay).toBeGreaterThanOrEqual(9_000);
    expect(delay).toBeLessThanOrEqual(10_000);
  });

  it("returns null when retries are exhausted or Retry-After exceeds the budget", () => {
    expect(rateLimitRetryDelayForTest(3, null, () => 0)).toBeNull();
    expect(rateLimitRetryDelayForTest(0, "45", () => 0)).toBeNull();
  });
});
