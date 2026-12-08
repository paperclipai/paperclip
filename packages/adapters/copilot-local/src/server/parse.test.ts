import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  describeCopilotFailure,
  detectCopilotAuthRequired,
  extractCopilotRuntimeEvents,
  isCopilotModelNotFoundError,
  isCopilotSessionUnrecoverableError,
  isCopilotTransientNetworkError,
  parseCopilotJsonl,
} from "./parse.js";

const fixture = (name: string) =>
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__", name), "utf8");

const jsonl = (...events: unknown[]) => events.map((event) => JSON.stringify(event)).join("\n");

describe("parseCopilotJsonl", () => {
  it("reads session, model, summary, tools and results from a real tool-using run", () => {
    const parsed = parseCopilotJsonl(fixture("tool-run.jsonl"));

    expect(parsed.sessionId).toBe("e2d60d10-8e4b-44c8-a1cc-17be329d990c");
    expect(parsed.model).toBe("claude-haiku-5.5");
    expect(parsed.summary).toBe("DONE");
    expect(parsed.errorMessage).toBeNull();
    expect(parsed.toolCalls).toEqual([
      {
        id: "toolu_01VeumfdKNFKtA5xPggFnreV",
        name: "bash",
        input: { command: "echo hello-from-tool", description: "Echo test string" },
      },
    ]);
    expect(parsed.toolResults).toEqual([
      {
        toolCallId: "toolu_01VeumfdKNFKtA5xPggFnreV",
        success: true,
        content: "hello-from-tool\n<shellId: 0 completed with exit code 0>",
        exitCode: 0,
      },
    ]);
  });

  it("takes the session id from the result event when the run was resumed (no session.start)", () => {
    const parsed = parseCopilotJsonl(
      jsonl(
        { type: "session.resume", data: {} },
        { type: "assistant.message", data: { content: "again", model: "gpt-6.2-sol", outputTokens: 4 } },
        { type: "result", sessionId: "resumed-session", exitCode: 0, usage: { premiumRequests: 1 } },
      ),
    );

    expect(parsed.sessionId).toBe("resumed-session");
    expect(parsed.summary).toBe("again");
  });

  it("resolves the model Copilot actually used when the selection was auto", () => {
    const parsed = parseCopilotJsonl(
      jsonl(
        { type: "session.start", data: { sessionId: "s1", selectedModel: "auto" } },
        { type: "assistant.message", data: { content: "ok", model: "mai-code-2-flash" } },
      ),
    );

    expect(parsed.model).toBe("mai-code-2-flash");
  });

  it("falls back to the selected model when no message reported one", () => {
    const parsed = parseCopilotJsonl(jsonl({ type: "session.start", data: { sessionId: "s1", selectedModel: "auto" } }));

    expect(parsed.model).toBe("auto");
  });

  it("keeps the last non-empty assistant message as the summary", () => {
    const parsed = parseCopilotJsonl(
      jsonl(
        { type: "assistant.message", data: { content: "working on it" } },
        { type: "assistant.message", data: { content: "" } },
      ),
    );

    expect(parsed.summary).toBe("working on it");
  });

  it("captures session errors and marks failed tool results", () => {
    const parsed = parseCopilotJsonl(
      jsonl(
        { type: "tool.execution_complete", data: { toolCallId: "t1", success: false, error: { message: "denied" } } },
        { type: "session.error", data: { errorType: "model", message: 'Execution failed: Model "x" is not available.' } },
        { type: "result", sessionId: "s1", exitCode: 1 },
      ),
    );

    expect(parsed.errorMessage).toBe('Execution failed: Model "x" is not available.');
    expect(parsed.toolResults).toEqual([{ toolCallId: "t1", success: false, content: "denied", exitCode: null }]);
  });

  it("clips oversized tool output", () => {
    const huge = "x".repeat(5000);
    const parsed = parseCopilotJsonl(
      jsonl({ type: "tool.execution_complete", data: { toolCallId: "t1", success: true, result: { content: huge } } }),
    );

    expect(parsed.toolResults[0]?.content).toHaveLength(2000);
    expect(parsed.toolResults[0]?.content.endsWith("…")).toBe(true);
  });

  it("ignores blank lines, plain text and unknown events", () => {
    const parsed = parseCopilotJsonl(
      ["", "not json at all", jsonl({ type: "session.mcp_server_status_changed", data: {} }), "{broken"].join("\n"),
    );

    expect(parsed).toMatchObject({ sessionId: null, model: null, summary: "", toolCalls: [] });
  });
});

describe("extractCopilotRuntimeEvents", () => {
  it("surfaces assistant text and tool starts as live events", () => {
    expect(
      extractCopilotRuntimeEvents(jsonl({ type: "assistant.message", data: { content: "Looking at the repo" } })),
    ).toEqual([{ eventType: "assistant", message: "Looking at the repo", payload: { content: "Looking at the repo" } }]);
    expect(
      extractCopilotRuntimeEvents(jsonl({ type: "tool.execution_start", data: { toolName: "bash" } })),
    ).toEqual([{ eventType: "tool_call", payload: { toolName: "bash" } }]);
  });

  it("emits nothing for empty messages, other events and non-JSON lines", () => {
    expect(extractCopilotRuntimeEvents(jsonl({ type: "assistant.message", data: { content: "  " } }))).toEqual([]);
    expect(extractCopilotRuntimeEvents(jsonl({ type: "session.usage_checkpoint", data: {} }))).toEqual([]);
    expect(extractCopilotRuntimeEvents("plain text")).toEqual([]);
  });
});

describe("failure classification", () => {
  const authError = [
    "No authentication information found.",
    "Copilot can be authenticated with GitHub using an OAuth Token or a Fine-Grained Personal Access Token.",
    "To authenticate, you can use any of the following methods:",
    "  • Start 'copilot' and run the '/login' command",
    "  • Run 'gh auth login'",
  ].join("\n");

  it("detects a missing login from stderr", () => {
    expect(detectCopilotAuthRequired({ stdout: "", stderr: authError }).requiresAuth).toBe(true);
    expect(detectCopilotAuthRequired({ stdout: "", stderr: "Error: 401 Unauthorized" }).requiresAuth).toBe(true);
  });

  it("detects a missing login reported as a session error event", () => {
    const stdout = jsonl({ type: "session.error", data: { message: "Authentication failed: please run /login" } });

    expect(detectCopilotAuthRequired({ stdout, stderr: "" }).requiresAuth).toBe(true);
  });

  it("does not mistake the assistant discussing auth for an auth failure", () => {
    const stdout = jsonl({
      type: "assistant.message",
      data: { content: "The API returns 401 Unauthorized when you are not logged in; run gh auth login." },
    });

    expect(detectCopilotAuthRequired({ stdout, stderr: "" }).requiresAuth).toBe(false);
  });

  it("recognizes an unknown --resume session", () => {
    const stderr = "Error: No session, task, or name matched 'deadbeef'.\nRun `copilot --resume` to list sessions.";

    expect(isCopilotSessionUnrecoverableError("", stderr)).toBe(true);
    expect(isCopilotSessionUnrecoverableError("", "Error: Model not available")).toBe(false);
  });

  it("recognizes transient network failures", () => {
    expect(isCopilotTransientNetworkError("", "fetch failed: getaddrinfo ENOTFOUND api.githubcopilot.com")).toBe(true);
    expect(isCopilotTransientNetworkError("", "Error: Model not available")).toBe(false);
  });

  it("recognizes a model the account cannot use, from the real session error", () => {
    const stdout = jsonl({
      type: "session.error",
      data: { errorType: "query", message: 'Execution failed: Model "not-a-real-model" is not available.' },
    });

    expect(isCopilotModelNotFoundError(stdout, "")).toBe(true);
    expect(isCopilotModelNotFoundError("", "Error: unknown model gpt-9")).toBe(true);
    expect(isCopilotModelNotFoundError("", "Error: No session, task, or name matched 'x'.")).toBe(false);
  });

  it("describes a failure from the session error, falling back to the first stderr line", () => {
    expect(describeCopilotFailure({ errorMessage: "  Model is not available  " })).toBe(
      "Copilot run failed: Model is not available",
    );
    expect(describeCopilotFailure({ errorMessage: null, stderr: "\n boom \nmore" })).toBe("Copilot run failed: boom");
    expect(describeCopilotFailure({ errorMessage: null, stderr: "" })).toBeNull();
  });

  it("bounds the length of a failure description", () => {
    const described = describeCopilotFailure({ errorMessage: "e".repeat(1000) });

    expect(described).not.toBeNull();
    expect(described!.length).toBeLessThanOrEqual("Copilot run failed: ".length + 240);
  });
});
