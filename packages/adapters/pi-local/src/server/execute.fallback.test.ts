import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

const { home, runChildProcess } = await vi.hoisted(async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await vi.importActual<typeof import("node:os")>("node:os");
  const { join } = await import("node:path");
  return {
    home: await mkdtemp(join(tmpdir(), "paperclip-pi-fallback-")),
    runChildProcess: vi.fn(async (
      _runId: string,
      _command: string,
      _args: string[],
      _options: Pick<Parameters<typeof import("@paperclipai/adapter-utils/server-utils").runChildProcess>[3], "onLog">,
    ) => processResult("")),
  };
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, default: { ...actual, homedir: () => home } };
});

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>()),
  ensureCommandResolvable: vi.fn(async () => undefined),
  resolveCommandForLogs: vi.fn(async () => "pi"),
  runChildProcess,
}));

vi.mock("./models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./models.js")>();
  return {
    ...actual,
    ensurePiModelConfiguredAndAvailable: vi.fn<typeof actual.ensurePiModelConfiguredAndAvailable>(async () =>
      [primaryModel, fallbackModel].map((id) => ({ id, label: id }))),
  };
});

vi.mock("./session-files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-files.js")>();
  return {
    ...actual,
    copyPiSession: vi.fn(actual.copyPiSession),
    ensurePiSessionFile: vi.fn(actual.ensurePiSessionFile),
    discardPiSessionCopy: vi.fn(actual.discardPiSessionCopy),
  };
});

import { execute } from "./execute.js";
import { ensurePiModelConfiguredAndAvailable, resetPiModelsCacheForTests } from "./models.js";
import { copyPiSession, discardPiSessionCopy, ensurePiSessionFile } from "./session-files.js";

const primaryModel = "primary/model";
const fallbackModel = "backup/group/model";

function processResult(stdout: string, stderr = "") {
  return { exitCode: 0, signal: null, timedOut: false, stdout, stderr, pid: 1, startedAt: new Date().toISOString() };
}

function assistantEvents(message: Record<string, unknown>) {
  const assistant = { role: "assistant", content: [], ...message };
  return [
    { type: "message_end", message: assistant },
    { type: "turn_end", message: assistant, toolResults: [] },
    { type: "agent_end", messages: [assistant] },
  ].map((event) => JSON.stringify(event)).join("\n");
}

function failed(errorMessage: string, fields: Record<string, unknown> = {}) {
  return assistantEvents({ stopReason: "error", errorMessage, ...fields });
}

function legacyFailed(message: string) {
  return `${failed(message)}\n${JSON.stringify({ type: "error", message })}`;
}

function flag(args: string[], name: string) {
  return args[args.indexOf(name) + 1];
}

function fixture(config: Record<string, unknown> = {}) {
  const logs: Array<[string, string]> = [];
  const ctx: AdapterExecutionContext = {
    runId: "pi-fallback-test",
    agent: { id: "agent-1", companyId: "company-1", name: "Pi", adapterType: "pi_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionDisplayId: null, sessionParams: null, taskKey: null },
    config: { command: "pi", cwd: home, model: primaryModel, thinking: "high", fallbackModel, promptTemplate: "Do the task.", ...config },
    context: {},
    onLog: async (stream, chunk) => { logs.push([stream, chunk]); },
  };
  return { ctx, logs };
}

const success = assistantEvents({ stopReason: "stop", content: [{ type: "text", text: "Fallback answered." }] });

describe("pi-local terminal provider fallback", () => {
  beforeEach(() => { runChildProcess.mockReset(); });
  afterAll(async () => { await rm(home, { recursive: true, force: true }); });

  it.each([
    ["quota", "insufficient_quota", {}],
    ["provider_unavailable", "HTTP 503", {}],
    ["provider_unavailable", "Provider failed", { statusCode: 503 }],
    ["auth", "HTTP 401", {}],
    ["rate_limit", "HTTP 429", {}],
    ["timeout", "Request timed out", {}],
    ["network", "fetch failed: ECONNRESET", {}],
    ["network", "Connection error.", {}],
  ])("retries %s (%s) once and returns only the successful fallback result", async (reason, error, fields) => {
    const { ctx, logs } = fixture({ fallbackThinking: "low" });
    runChildProcess.mockResolvedValueOnce(processResult(failed(error, fields), "primary error output"));
    runChildProcess.mockResolvedValueOnce(processResult(success));

    const result = await execute(ctx);

    expect(runChildProcess).toHaveBeenCalledTimes(2);
    const [primary, retry] = runChildProcess.mock.calls.map((call) => call[2]);
    expect(flag(primary, "--thinking")).toBe("high");
    expect(flag(retry, "--provider")).toBe("backup");
    expect(flag(retry, "--model")).toBe("group/model");
    expect(flag(retry, "--thinking")).toBe("low");
    expect(retry.at(-1)).toBe(primary.at(-1));
    expect(flag(retry, "--session")).not.toBe(flag(primary, "--session"));
    expect(result).toMatchObject({
      exitCode: 0, errorMessage: null, summary: "Fallback answered.", provider: "backup", model: fallbackModel,
      sessionId: flag(retry, "--session"),
      resultJson: { stdout: success, stderr: "", fallbackUsed: { from: primaryModel, to: fallbackModel, reason } },
    });
    expect(logs.some(([, chunk]) => chunk.includes("fallback") && chunk.includes(primaryModel) && chunk.includes(fallbackModel) && chunk.includes(reason))).toBe(true);
  });

  it.each([
    ["invalid request despite 503", "HTTP 503: invalid_request_error", {}],
    ["context length despite 429", "HTTP 429: context_length_exceeded", {}],
    ["unknown", "Unexpected provider output", {}],
    ["abort despite 503", "HTTP 503: request aborted", {}],
  ])("does not retry %s", async (_label, error, fields) => {
    const { ctx } = fixture();
    const stdout = failed(error, fields);
    runChildProcess.mockResolvedValueOnce(processResult(stdout));
    expect(await execute(ctx)).toMatchObject({ exitCode: 0, errorMessage: null, resultJson: { stdout, stderr: "" } });
    expect(runChildProcess).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, primaryModel])("preserves master's result for assistant-only errors with fallbackModel=%s", async (configuredFallback) => {
    const { ctx, logs } = fixture({ fallbackModel: configuredFallback });
    const stdout = failed("insufficient_quota");
    runChildProcess.mockResolvedValueOnce(processResult(stdout, "primary stderr"));
    const result = await execute(ctx);
    expect(result).toMatchObject({ exitCode: 0, errorMessage: null, model: primaryModel });
    expect(result.resultJson).toEqual({ stdout, stderr: "primary stderr" });
    expect(logs).toEqual([]);
    expect(runChildProcess).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: "a read-only tool starts",
      event: { type: "tool_execution_start", toolCallId: "tool-1", toolName: "read", args: { path: "README.md" } },
      streamOnly: false,
    },
    {
      name: "a failed tool ends without a retained start event",
      event: { type: "tool_execution_end", toolCallId: "tool-1", toolName: "write", result: "failed", isError: true },
      streamOnly: false,
    },
    {
      name: "a tool update is streamed but omitted from the retained process output",
      event: { type: "tool_execution_update", toolCallId: "tool-1", toolName: "bash", partialResult: "working" },
      streamOnly: true,
    },
    {
      name: "a streamed turn-end has tool results but is omitted from retained stdout",
      event: {
        type: "turn_end",
        message: { role: "assistant", stopReason: "toolUse", content: [] },
        toolResults: [{ role: "toolResult", toolCallId: "tool-1", toolName: "read", content: [], isError: false }],
      },
      streamOnly: true,
    },
  ])("skips fallback after $name followed by a terminal 503", async ({ event, streamOnly }) => {
    const line = JSON.stringify(event) + "\n";
    const stdout = (streamOnly ? "" : line) + legacyFailed("HTTP 503");
    const primary = processResult(stdout, "primary stderr");
    function mockPrimary() {
      runChildProcess.mockImplementationOnce(async (_id, _command, _args, { onLog }) => {
        if (streamOnly) await onLog("stdout", line);
        return primary;
      });
    }

    mockPrimary();
    const legacy = await execute(fixture({ fallbackModel: undefined }).ctx);
    expect(legacy).toMatchObject({ exitCode: 1, errorMessage: "HTTP 503", resultJson: { stdout, stderr: "primary stderr" } });

    runChildProcess.mockClear();
    mockPrimary();
    runChildProcess.mockResolvedValueOnce(processResult(success));
    const { ctx, logs } = fixture();
    const result = await execute(ctx);

    expect(runChildProcess).toHaveBeenCalledTimes(1);
    const sessionId = flag(runChildProcess.mock.calls[0][2], "--session");
    expect(result).toEqual({ ...legacy, sessionId, sessionDisplayId: sessionId, sessionParams: { ...legacy.sessionParams, sessionId } });
    expect(logs.some(([, chunk]) => /fallback/i.test(chunk) && /skip/i.test(chunk) && /tool/i.test(chunk))).toBe(true);
  });

  it.each([
    { name: "healthy", stdout: success, exitCode: 0, errorMessage: null },
    { name: "failing", stdout: legacyFailed("HTTP 503"), exitCode: 1, errorMessage: "HTTP 503" },
  ])("runs a $name primary without fallback when the backup is absent from the model catalog", async ({ stdout, exitCode, errorMessage }) => {
    const { ctx, logs } = fixture();
    const models = await vi.importActual<typeof import("./models.js")>("./models.js");
    vi.mocked(ensurePiModelConfiguredAndAvailable).mockImplementationOnce(models.ensurePiModelConfiguredAndAvailable);
    runChildProcess.mockResolvedValueOnce(processResult("provider  model\nprimary  model\n"));
    runChildProcess.mockResolvedValueOnce(processResult(stdout));

    try {
      const result = await execute(ctx);

      expect(result).toMatchObject({ exitCode, errorMessage, model: primaryModel });
      expect(result.resultJson).toEqual({ stdout, stderr: "" });
      expect(runChildProcess).toHaveBeenCalledTimes(2);
      expect(runChildProcess.mock.calls[0][2]).toEqual(["--list-models"]);
      expect(flag(runChildProcess.mock.calls[1][2], "--model")).toBe("model");
      expect(logs.some(([stream, chunk]) => stream === "stderr" && chunk.includes(fallbackModel) && /fallback/i.test(chunk) && /unavailable|not found|missing/i.test(chunk))).toBe(true);
    } finally {
      resetPiModelsCacheForTests();
    }
  });

  it("runs the primary even if the missing-backup catalog warning cannot be logged", async () => {
    const { ctx } = fixture();
    const onLog = vi.fn<AdapterExecutionContext["onLog"]>(async (stream, chunk) => {
      if (stream === "stderr" && chunk.includes("fallback model is unavailable")) throw new Error("log sink unavailable");
    });
    ctx.onLog = onLog;
    vi.mocked(ensurePiModelConfiguredAndAvailable).mockResolvedValueOnce([{ id: primaryModel, label: primaryModel }]);
    const stdout = legacyFailed("HTTP 503");
    runChildProcess.mockResolvedValueOnce(processResult(stdout, "primary stderr"));

    const result = await execute(ctx);

    expect(onLog).toHaveBeenCalledWith("stderr", expect.stringContaining(fallbackModel));
    expect(runChildProcess).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ exitCode: 1, errorMessage: "HTTP 503", model: primaryModel });
    expect(result.resultJson).toEqual({ stdout, stderr: "primary stderr" });
  });

  it.each(["deepseek-v4-flash", "/model", "provider/"])("rejects malformed fallback model %s before discovery or execution", async (fallbackModel) => {
    const { ctx, logs } = fixture({ fallbackModel });
    const discover = vi.mocked(ensurePiModelConfiguredAndAvailable).mockClear();
    runChildProcess.mockResolvedValueOnce(processResult(success));
    await expect(execute(ctx)).rejects.toThrow("Pi requires `adapterConfig.fallbackModel` in provider/model format.");
    expect(discover).not.toHaveBeenCalled();
    expect(runChildProcess).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
  });

  it("returns the primary failure and logs the filesystem code without the fallback session path", async () => {
    const { ctx, logs } = fixture();
    const sessionFiles = await vi.importActual<typeof import("./session-files.js")>("./session-files.js");
    vi.mocked(ensurePiSessionFile)
      .mockImplementationOnce(sessionFiles.ensurePiSessionFile)
      .mockImplementationOnce(async (_target, sessionFile) => {
        throw Object.assign(new Error(`EROFS: read-only file system, open '${sessionFile}'`), {
          code: "EROFS", path: sessionFile, syscall: "open",
        });
      });
    const stdout = legacyFailed("HTTP 503");
    runChildProcess.mockResolvedValueOnce(processResult(stdout, "primary stderr"));

    const result = await execute(ctx);

    expect(runChildProcess).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ exitCode: 1, errorMessage: "HTTP 503", model: primaryModel });
    expect(result.resultJson).toEqual({ stdout, stderr: "primary stderr" });
    const warning = logs.find(([stream, chunk]) => stream === "stderr" && /fallback/i.test(chunk) && /session/i.test(chunk));
    expect(warning?.[1]).toContain("EROFS");
    expect(warning?.[1]).not.toContain(vi.mocked(ensurePiSessionFile).mock.calls.at(-1)![1]);
  });

  it("preserves the base primary argv and accounting when fallbackModel is unset", async () => {
    const { ctx } = fixture({ fallbackModel: undefined, extraArgs: ["--no-extensions"] });
    const stdout = assistantEvents({ stopReason: "stop", usage: { input: 50, output: 5, cacheRead: 2, cost: { total: 0.02 } } });
    runChildProcess.mockResolvedValueOnce(processResult(stdout));

    const result = await execute(ctx);

    expect(result).toMatchObject({
      exitCode: 0, errorMessage: null, provider: "primary", model: primaryModel,
      usage: { inputTokens: 50, outputTokens: 5, cachedInputTokens: 2 }, costUsd: 0.02,
    });
    expect(result.usageBasis).toBeUndefined();
    expect(result.resultJson).toEqual({ stdout, stderr: "" });
    expect(runChildProcess).toHaveBeenCalledTimes(1);
    expect(runChildProcess.mock.calls[0][2]).toEqual([
      "--mode", "json", "-p",
      "--append-system-prompt", "Do the task.",
      "--provider", "primary",
      "--model", "model",
      "--thinking", "high",
      "--tools", "read,bash,edit,write,grep,find,ls",
      "--session", result.sessionId,
      "--skill", join(home, ".pi", "agent", "skills"),
      "--no-extensions",
      "Do the task.",
    ]);
  });

  it.each(["success", "error", "timeout"] as const)("keeps both models' accounting when the fallback ends in %s", async (outcome) => {
    const { ctx } = fixture({ timeoutSec: 60 });
    const retryUsage = { input: 50, output: 5, cacheRead: 2, cost: { total: 0.02 } };
    const retryStdout = outcome === "error"
      ? failed("HTTP 429", { usage: retryUsage })
      : assistantEvents({ stopReason: "stop", usage: retryUsage });
    runChildProcess.mockResolvedValueOnce(processResult(failed("HTTP 503", {
      usage: { input: 1000, output: 10, cacheRead: 20, cost: { total: 0.4 } },
    }), "primary stderr"));
    const retry = processResult(retryStdout, "fallback stderr");
    runChildProcess.mockResolvedValueOnce(outcome === "timeout" ? { ...retry, exitCode: 124, timedOut: true } : retry);

    const result = await execute(ctx);

    expect(runChildProcess).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      exitCode: outcome === "timeout" ? 124 : outcome === "error" ? 1 : 0,
      signal: null,
      timedOut: outcome === "timeout",
      errorMessage: outcome === "timeout" ? "Pi fallback failed: Timed out after 60s; primary failed: HTTP 503"
        : outcome === "error" ? "Pi fallback failed: HTTP 429; primary failed: HTTP 503" : null,
    });
    expect(result.usage).toEqual({ inputTokens: 1050, outputTokens: 15, cachedInputTokens: 22 });
    expect(result.costUsd).toBeCloseTo(0.42);
    expect(result).toMatchObject({ provider: "backup", model: fallbackModel, usageBasis: "per_run" });
    expect(result.resultJson).toEqual({
      ...(outcome === "timeout" ? {} : { stdout: retryStdout, stderr: "fallback stderr" }),
      fallbackUsed: { from: primaryModel, to: fallbackModel, reason: "provider_unavailable" },
      modelUsage: {
        [primaryModel]: { inputTokens: 1000, outputTokens: 10, cacheReadInputTokens: 20, costUsd: 0.4 },
        [fallbackModel]: { inputTokens: 50, outputTokens: 5, cacheReadInputTokens: 2, costUsd: 0.02 },
      },
    });
  });

  it("reports both failure reasons and never retries the fallback itself", async () => {
    const { ctx } = fixture();
    const stdout = failed("HTTP 429: Too many requests");
    runChildProcess.mockResolvedValueOnce(processResult(failed("insufficient_quota")));
    runChildProcess.mockResolvedValueOnce(processResult(stdout));
    const result = await execute(ctx);
    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toContain("insufficient_quota");
    expect(result.errorMessage).toContain("HTTP 429: Too many requests");
    expect(result.resultJson).toMatchObject({ stdout, stderr: "", fallbackUsed: { from: primaryModel, to: fallbackModel, reason: "quota" } });
    expect(runChildProcess).toHaveBeenCalledTimes(2);
  });

  it("replays a resumed prompt on a copy of the pre-attempt history, not the failed prompt", async () => {
    const { ctx } = fixture();
    const dir = join(home, ".pi", "paperclips");
    await mkdir(dir, { recursive: true });
    const sessionId = join(dir, "existing.jsonl");
    const history = `${JSON.stringify({ type: "session", id: "existing", cwd: home })}\n`;
    await writeFile(sessionId, history);
    ctx.runtime.sessionId = sessionId;
    ctx.runtime.sessionParams = { sessionId, cwd: home };
    runChildProcess.mockImplementationOnce(async (_id, _command, args) => {
      await appendFile(flag(args, "--session"), "failed primary turn\n");
      return processResult(failed("HTTP 503"));
    });
    runChildProcess.mockImplementationOnce(async (_id, _command, args) => {
      expect(await readFile(flag(args, "--session"), "utf8")).toBe(history);
      return processResult(success);
    });

    const result = await execute(ctx);

    expect(runChildProcess).toHaveBeenCalledTimes(2);
    const [primary, retry] = runChildProcess.mock.calls.map((call) => call[2]);
    expect(flag(primary, "--session")).toBe(sessionId);
    expect(flag(retry, "--session")).not.toBe(sessionId);
    expect(retry.at(-1)).toBe(primary.at(-1));
    expect(result).toMatchObject({ exitCode: 0, sessionId: flag(retry, "--session"), sessionParams: { cwd: home } });
  });

  it("does not spawn the fallback when cancellation arrives during the retry announcement", async () => {
    const { ctx } = fixture();
    const cancellation = new AbortController();
    ctx.signal = cancellation.signal;
    ctx.onLog = async (_stream, chunk) => {
      if (chunk.includes("retrying once")) {
        await Promise.resolve();
        cancellation.abort();
      }
    };
    const stdout = legacyFailed("HTTP 503");
    runChildProcess.mockResolvedValueOnce(processResult(stdout, "primary stderr"));
    runChildProcess.mockResolvedValueOnce(processResult(success));

    const result = await execute(ctx);

    expect(cancellation.signal.aborted).toBe(true);
    expect(runChildProcess).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ exitCode: 1, errorMessage: "HTTP 503", model: primaryModel });
    expect(result.resultJson).toEqual({ stdout, stderr: "primary stderr" });
  });

  it("keeps the successful primary result when both snapshot discard and its warning fail", async () => {
    const { ctx } = fixture();
    const dir = join(home, ".pi", "paperclips");
    await mkdir(dir, { recursive: true });
    const sessionId = join(dir, "snapshot-cleanup.jsonl");
    await writeFile(sessionId, `${JSON.stringify({ type: "session", id: "snapshot-cleanup", cwd: home })}\n`);
    ctx.runtime.sessionId = sessionId;
    ctx.runtime.sessionParams = { sessionId, cwd: home };
    const onLog = vi.fn<AdapterExecutionContext["onLog"]>(async (stream, chunk) => {
      if (stream === "stderr" && chunk.includes("Could not discard the unused Pi session copy")) {
        throw new Error("log sink unavailable");
      }
    });
    ctx.onLog = onLog;
    const discard = vi.mocked(discardPiSessionCopy);
    discard.mockClear().mockRejectedValueOnce(new Error("snapshot unlink failed"));
    runChildProcess.mockResolvedValueOnce(processResult(success));

    try {
      const result = await execute(ctx);

      expect(discard).toHaveBeenCalledTimes(1);
      expect(onLog).toHaveBeenCalledWith("stderr", expect.stringContaining("Could not discard the unused Pi session copy"));
      expect(runChildProcess).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ exitCode: 0, errorMessage: null, model: primaryModel, sessionId });
      expect(result.resultJson).toEqual({ stdout: success, stderr: "" });
    } finally {
      discard.mockReset();
    }
  });

  it("succeeds when the fallback answers after Pi recovers from a transient 503", async () => {
    const { ctx } = fixture();
    const transient = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 503" } });
    const stdout = [transient, JSON.stringify({ type: "auto_retry_end", success: true }), success].join("\n");
    runChildProcess.mockResolvedValueOnce(processResult(failed("insufficient_quota")));
    runChildProcess.mockResolvedValueOnce(processResult(stdout));

    const result = await execute(ctx);

    expect(runChildProcess).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      exitCode: 0, errorMessage: null, summary: "Fallback answered.",
      resultJson: { stdout, stderr: "", fallbackUsed: { from: primaryModel, to: fallbackModel, reason: "quota" } },
    });
  });

  it("tries the fallback with a fresh prompt and separate session after stale-session recovery gets a 503", async () => {
    const { ctx } = fixture({ bootstrapPromptTemplate: "Fresh bootstrap." });
    const dir = join(home, ".pi", "paperclips");
    await mkdir(dir, { recursive: true });
    const sessionId = join(dir, "stale.jsonl");
    await writeFile(sessionId, `${JSON.stringify({ type: "session", id: "stale", cwd: home })}\n`);
    ctx.runtime.sessionId = sessionId;
    ctx.runtime.sessionParams = { sessionId, cwd: home };
    runChildProcess.mockResolvedValueOnce({ ...processResult("", "unknown session id"), exitCode: 1 });
    runChildProcess.mockImplementationOnce(async (_id, _command, args) => {
      await appendFile(flag(args, "--session"), "failed fresh primary turn\n");
      return processResult(failed("HTTP 503"));
    });
    runChildProcess.mockImplementationOnce(async (_id, _command, args) => {
      expect(await readFile(flag(args, "--session"), "utf8")).toBe("");
      return processResult(success);
    });

    const result = await execute(ctx);

    expect(runChildProcess).toHaveBeenCalledTimes(3);
    const [resumed, fresh, retry] = runChildProcess.mock.calls.map((call) => call[2]);
    expect(flag(resumed, "--session")).toBe(sessionId);
    expect(flag(fresh, "--model")).toBe("model");
    expect(flag(retry, "--model")).toBe("group/model");
    expect(new Set([flag(resumed, "--session"), flag(fresh, "--session"), flag(retry, "--session")]).size).toBe(3);
    expect(resumed.at(-1)).not.toContain("Fresh bootstrap.");
    expect(fresh.at(-1)).toContain("Fresh bootstrap.");
    expect(retry.at(-1)).toBe(fresh.at(-1));
    expect(result).toMatchObject({
      exitCode: 0, errorMessage: null, summary: "Fallback answered.",
      sessionId: flag(retry, "--session"), clearSession: false,
      resultJson: { stdout: success, stderr: "", fallbackUsed: { from: primaryModel, to: fallbackModel, reason: "provider_unavailable" } },
    });
  });

  it("does not recover a stale session after the host cancels during the recovery notice", async () => {
    const { ctx } = fixture();
    const dir = join(home, ".pi", "paperclips");
    await mkdir(dir, { recursive: true });
    const sessionId = join(dir, "cancelled-stale.jsonl");
    const history = JSON.stringify({ type: "session", cwd: home }) + "\n";
    await writeFile(sessionId, history);
    ctx.runtime.sessionId = sessionId;
    ctx.runtime.sessionParams = { sessionId, cwd: home };
    const abort = new AbortController();
    ctx.signal = abort.signal;
    ctx.onLog = async (_stream, chunk) => {
      if (chunk.includes("retrying with a fresh session")) abort.abort();
    };
    runChildProcess.mockResolvedValueOnce({ ...processResult("", "unknown session id"), exitCode: 1 });
    expect(await execute(ctx)).toMatchObject({
      exitCode: 1, errorMessage: "unknown session id", sessionId, clearSession: false,
      resultJson: { stdout: "", stderr: "unknown session id" },
    });
    expect(runChildProcess).toHaveBeenCalledTimes(1);
    expect(await readFile(sessionId, "utf8")).toBe(history);
  });

  it("includes the primary reason if the fallback cannot launch", async () => {
    const { ctx } = fixture();
    runChildProcess.mockResolvedValueOnce(processResult(failed("HTTP 503")));
    runChildProcess.mockRejectedValueOnce(new Error("spawn failed"));
    await expect(execute(ctx)).rejects.toThrow("Pi fallback failed: spawn failed; primary failed: HTTP 503");
    expect(runChildProcess).toHaveBeenCalledTimes(2);
  });

  it("S4: does not spawn after onMeta cancels the fallback", async () => {
    const { ctx } = fixture();
    const abort = new AbortController();
    ctx.signal = abort.signal;
    ctx.onMeta = async ({ commandArgs }) => {
      await Promise.resolve();
      if (commandArgs?.includes("backup")) abort.abort();
    };
    runChildProcess.mockResolvedValueOnce(processResult(legacyFailed("HTTP 503"))).mockResolvedValueOnce(processResult(success));
    const result = await execute(ctx);
    expect(abort.signal.aborted).toBe(true);
    expect(runChildProcess).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ exitCode: 1, errorMessage: "HTTP 503" });
    expect(result.resultJson).not.toHaveProperty("fallbackUsed");
  });

  it.each(["message_end", "agent_end"])("S4: suppresses fallback on toolResult in %s alone", async (type) => {
    const { ctx } = fixture();
    const toolResult = { role: "toolResult", toolName: "read", toolCallId: "tool-1", content: [{ type: "text", text: "data" }], isError: false };
    const error = { role: "assistant", content: [], stopReason: "error", errorMessage: "HTTP 503" };
    const marker = JSON.stringify(type === "message_end" ? { type, message: toolResult } : { type, messages: [toolResult, error] });
    const stdout = type === "agent_end" ? marker : failed("HTTP 503");
    runChildProcess.mockImplementationOnce(async (_id, _cmd, _argv, { onLog }) => {
      if (type === "message_end") await onLog("stdout", marker + "\n");
      return processResult(stdout);
    }).mockResolvedValueOnce(processResult(success));
    expect(await execute(ctx)).toMatchObject({ exitCode: 0, errorMessage: null, resultJson: { stdout, stderr: "" } });
    expect(runChildProcess).toHaveBeenCalledTimes(1);
  });

  it.each(["snapshot copy", "fallback session creation"])("S2: preserves the primary when %s and its warning fail", async (phase) => {
    const { ctx } = fixture();
    const copy = phase === "snapshot copy";
    const actual = await vi.importActual<typeof import("./session-files.js")>("./session-files.js");
    const ioError = Object.assign(new Error("unwritable"), { code: "EACCES" });
    if (copy) {
      const dir = join(home, ".pi", "paperclips");
      await mkdir(dir, { recursive: true });
      const sessionId = join(dir, "fallback-snapshot-warning.jsonl");
      await writeFile(sessionId, JSON.stringify({ type: "session", id: "snapshot-warning", cwd: home }) + "\n");
      ctx.runtime.sessionId = sessionId;
      ctx.runtime.sessionParams = { sessionId, cwd: home };
      vi.mocked(copyPiSession).mockRejectedValueOnce(ioError);
    } else {
      vi.mocked(ensurePiSessionFile).mockImplementationOnce(actual.ensurePiSessionFile).mockRejectedValueOnce(ioError);
    }
    ctx.onLog = async (stream, chunk) => {
      if (stream === "stderr" && /Could not (copy|create)/.test(chunk)) throw new Error("log sink offline");
    };
    const stdout = copy ? success : legacyFailed("HTTP 503");
    runChildProcess.mockResolvedValueOnce(processResult(stdout));
    expect(await execute(ctx)).toMatchObject({ exitCode: copy ? 0 : 1, errorMessage: copy ? null : "HTTP 503", resultJson: { stdout, stderr: "" } });
    expect(runChildProcess).toHaveBeenCalledTimes(1);
  });

  it("does not retry a transient assistant error recovered by Pi before the terminal response", async () => {
    const { ctx } = fixture();
    const transient = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 503" } });
    const answer = "Primary recovered.";
    const response = assistantEvents({ stopReason: "stop", content: [{ type: "text", text: answer }] });
    const stdout = [transient, JSON.stringify({ type: "auto_retry_end", success: true }), response].join("\n");
    runChildProcess.mockResolvedValueOnce(processResult(stdout));
    const result = await execute(ctx);
    expect(result).toMatchObject({ exitCode: 0, errorMessage: null, summary: answer, model: primaryModel });
    expect(result.resultJson).toEqual({ stdout, stderr: "" });
    expect(runChildProcess).toHaveBeenCalledTimes(1);
  });

  it.each([[false, false], [false, true], [true, false], [true, true]])(
    "preserves the right transcript (stale recovery=%s, cancellation in fallback onMeta=%s)", async (recover, cancel) => {
      const { ctx } = fixture();
      const dir = join(home, ".pi", "paperclips");
      await mkdir(dir, { recursive: true });
      const saved = join(dir, `snapshot-owner-${recover}-${cancel}.jsonl`);
      const history = JSON.stringify({ type: "session", id: "snapshot-owner", cwd: home }) + "\n";
      await writeFile(saved, history);
      ctx.runtime.sessionId = saved;
      ctx.runtime.sessionParams = { sessionId: saved, cwd: home };
      const abort = new AbortController();
      ctx.signal = abort.signal;
      let retryPath: string | undefined;
      ctx.onMeta = async ({ commandArgs }) => {
        if (!commandArgs || !commandArgs.includes("backup")) return;
        retryPath = flag(commandArgs, "--session");
        await Promise.resolve();
        if (cancel) abort.abort();
      };
      const copy = vi.mocked(copyPiSession).mockClear();
      if (recover) runChildProcess.mockResolvedValueOnce({ ...processResult("", "unknown session id"), exitCode: 1 });
      const failedStdout = legacyFailed("HTTP 503");
      runChildProcess.mockResolvedValueOnce(processResult(failedStdout));
      runChildProcess.mockImplementationOnce(async (_id, _cmd, argv) => {
        const path = flag(argv, "--session");
        expect(await readFile(path, "utf8")).toBe(recover ? "" : history);
        await appendFile(path, "backup turn\n");
        return processResult(success);
      });
      const result = await execute(ctx);
      expect(runChildProcess).toHaveBeenCalledTimes(1 + Number(recover) + Number(!cancel));
      expect(await readFile(saved, "utf8")).toBe(history);
      expect(copy).toHaveBeenCalledTimes(1);
      const snapshot = copy.mock.calls[0][2];
      expect(retryPath).toBeDefined();
      if (recover) expect(retryPath).not.toBe(snapshot);
      else expect(retryPath).toBe(snapshot);
      if (recover || cancel) await expect(stat(snapshot)).rejects.toMatchObject({ code: "ENOENT" });
      if (cancel) {
        expect(result).toMatchObject({ exitCode: 1, errorMessage: "HTTP 503", sessionId: recover ? null : saved, clearSession: recover });
        expect(result.resultJson).not.toHaveProperty("fallbackUsed");
      } else {
        expect(result).toMatchObject({ exitCode: 0, sessionId: retryPath, clearSession: false, resultJson: { fallbackUsed: { to: fallbackModel } } });
        expect(await readFile(retryPath!, "utf8")).toContain("backup turn\n");
      }
    });
});
