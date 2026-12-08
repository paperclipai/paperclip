import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AdapterExecutionContext,
  AdapterInvocationMeta,
  AdapterRuntimeEvent,
} from "@paperclipai/adapter-utils";
import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";

const target = vi.hoisted(() => ({ remote: false }));
const ensureRuntimeInstalledMock = vi.hoisted(() => vi.fn(async () => {}));
const ensureCommandMock = vi.hoisted(() => vi.fn(async () => {}));
const emptyPreparedRuntime = vi.hoisted(() => () => ({
  workspaceRemoteDir: null as string | null,
  runtimeRootDir: null as string | null,
  assetDirs: {} as Record<string, string>,
  restoreWorkspace: async () => {},
}));
const prepareRuntimeMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => emptyPreparedRuntime()));
const runProcessMock = vi.hoisted(() => vi.fn());
const runShellMock = vi.hoisted(() => vi.fn());

vi.mock("@paperclipai/adapter-utils/execution-target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/adapter-utils/execution-target")>()),
  adapterExecutionTargetIsRemote: () => target.remote,
  adapterExecutionTargetRemoteCwd: (_target: unknown, cwd: string) => (target.remote ? "/remote/work" : cwd),
  overrideAdapterExecutionTargetRemoteCwd: (current: unknown) => current,
  adapterExecutionTargetSessionIdentity: () => ({ transport: "sandbox", leaseId: "lease-1" }),
  adapterExecutionTargetSessionMatches: () => true,
  adapterExecutionTargetUsesManagedHome: () => target.remote,
  adapterExecutionTargetUsesPaperclipBridge: () => false,
  describeAdapterExecutionTarget: () => "sandbox",
  ensureAdapterExecutionTargetCommandResolvable: ensureCommandMock,
  ensureAdapterExecutionTargetRuntimeCommandInstalled: ensureRuntimeInstalledMock,
  ensureAdapterExecutionTargetLocalWorkspace: async () => {},
  prepareAdapterExecutionTargetRuntime: prepareRuntimeMock,
  readAdapterExecutionTarget: () => ({ kind: target.remote ? "remote" : "local" }),
  resolveAdapterExecutionTargetCommandForLogs: async () => "/usr/local/bin/copilot",
  resolveAdapterExecutionTargetTimeoutSec: (_target: unknown, timeoutSec: number) => timeoutSec,
  runAdapterExecutionTargetProcess: runProcessMock,
  runAdapterExecutionTargetShellCommand: runShellMock,
  startAdapterExecutionTargetPaperclipBridge: async () => null,
}));

import { execute } from "./execute.js";

const SESSION_ID = "e2d60d10-8e4b-44c8-a1cc-17be329d990c";
const TOOL_RUN = await fs.readFile(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__", "tool-run.jsonl"),
  "utf8",
);
const USAGE_REPORT = {
  totalNanoAiu: 389_101_500,
  totalPremiumRequestCost: 1,
  modelMetrics: {
    "claude-haiku-5.5": { usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 400, cacheWriteTokens: 0 } },
  },
};

type ProcessOptions = {
  env: Record<string, string>;
  stdin: string;
  cwd: string;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
};
type ProcessResult = {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
};

const ok = (overrides: Partial<ProcessResult> = {}): ProcessResult => ({
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: TOOL_RUN,
  stderr: "",
  ...overrides,
});

const argValue = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

function fakeCopilot(
  respond: (call: number) => ProcessResult | Promise<ProcessResult> = () => ok(),
  usage: unknown = USAGE_REPORT,
) {
  let call = 0;
  runProcessMock.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) => {
    call += 1;
    if (usage) await fs.writeFile(argValue(args, "--usage-output-file")!, JSON.stringify(usage));
    return respond(call);
  });
}

const processCall = (index = 0) => {
  const [runId, , command, args, options] = runProcessMock.mock.calls[index] as [
    string,
    unknown,
    string,
    string[],
    ProcessOptions,
  ];
  return { runId, command, args, options };
};

const tempRoots: string[] = [];

async function makeTempRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-copilot-local-"));
  tempRoots.push(root);
  return root;
}

function makeContext(root: string, overrides: Partial<AdapterExecutionContext> = {}): AdapterExecutionContext {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Copilot Agent",
      adapterType: "copilot_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { cwd: root },
    context: {},
    authToken: "run-token",
    onLog: async () => {},
    ...overrides,
  };
}

const USAGE_TOTALS = {
  usage: { inputTokens: 600, cachedInputTokens: 400, cacheWriteTokens: 0, outputTokens: 50 },
  nanoAiu: 389_101_500,
  premiumRequestCost: 1,
};
const EARLIER_USAGE_TOTALS = {
  usage: { inputTokens: 200, cachedInputTokens: 100, cacheWriteTokens: 0, outputTokens: 20 },
  nanoAiu: 89_101_500,
  premiumRequestCost: 0.5,
};

const savedSession = (cwd: string, usageTotals?: unknown) => ({
  sessionId: SESSION_ID,
  sessionParams: { sessionId: SESSION_ID, cwd, ...(usageTotals ? { usageTotals } : {}) },
  sessionDisplayId: SESSION_ID,
  taskKey: null,
});

describe("copilot_local execute", () => {
  beforeEach(() => {
    target.remote = false;
    ensureRuntimeInstalledMock.mockClear();
    ensureCommandMock.mockClear();
    prepareRuntimeMock.mockReset();
    prepareRuntimeMock.mockImplementation(async () => emptyPreparedRuntime());
    runProcessMock.mockReset();
    runShellMock.mockReset();
  });

  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  it("runs Copilot headless with the prompt on stdin and maps the run, its usage and its session", async () => {
    const root = await makeTempRoot();
    fakeCopilot();

    const result = await execute(
      makeContext(root, { config: { cwd: root, promptTemplate: "Work as {{agent.name}} in run {{run.id}}" } }),
    );

    const { command, args, options } = processCall();
    expect(command).toBe("copilot");
    expect(args.slice(0, 6)).toEqual(["--output-format", "json", "--stream", "off", "--allow-all", "--no-ask-user"]);
    expect(args).not.toContain("--model");
    expect(args).not.toContain("--resume");
    expect(argValue(args, "--usage-output-file")).toMatch(/usage-1\.json$/);
    expect(options.stdin).toContain("Work as Copilot Agent in run run-1");
    expect(args.join(" ")).not.toContain("Work as Copilot Agent");
    expect(options.cwd).toBe(root);
    expect(options.env).toMatchObject({
      NO_COLOR: "1",
      COPILOT_AUTO_UPDATE: "false",
      PAPERCLIP_RUN_ID: "run-1",
      PAPERCLIP_AGENT_ID: "agent-1",
      PAPERCLIP_API_KEY: "run-token",
    });
    expect(result).toMatchObject({
      exitCode: 0,
      errorMessage: null,
      summary: "DONE",
      sessionId: SESSION_ID,
      sessionDisplayId: SESSION_ID,
      model: "claude-haiku-5.5",
      provider: "anthropic",
      billingType: "subscription",
      biller: "github",
      usageBasis: "per_run",
      usageComplete: true,
      usage: { inputTokens: 600, cachedInputTokens: 400, cacheWriteTokens: 0, outputTokens: 50 },
    });
    expect(result.sessionParams).toEqual({ sessionId: SESSION_ID, cwd: root, usageTotals: USAGE_TOTALS });
  });

  it("delivers the owned assignment and ordered wake comments through the stdin prompt", async () => {
    const root = await makeTempRoot();
    const fixture = createPromptContextFixture();
    fakeCopilot();

    await execute(makeContext(root, { context: fixture }));

    const { stdin } = processCall().options;
    expect(stdin).toContain(fixture.paperclipTaskMarkdownAssignment);
    expect(stdin.indexOf("comment-first")).toBeLessThan(stdin.indexOf("comment-second"));
    expect(stdin.indexOf("comment-second")).toBeLessThan(stdin.indexOf("comment-scope"));
    expect(stdin).toContain("Change the final scope to the launch checklist.");
  });

  it("passes the model and reasoning effort only when they are configured", async () => {
    const root = await makeTempRoot();
    fakeCopilot();

    await execute(makeContext(root, { config: { cwd: root, model: "claude-sonnet-5.5", effort: "high" } }));

    const { args } = processCall();
    expect(argValue(args, "--model")).toBe("claude-sonnet-5.5");
    expect(argValue(args, "--reasoning-effort")).toBe("high");
  });

  it("keeps operator-owned flags out of extraArgs but forwards the rest", async () => {
    const root = await makeTempRoot();
    const metas: AdapterInvocationMeta[] = [];
    fakeCopilot();

    await execute(
      makeContext(root, {
        config: {
          cwd: root,
          extraArgs: ["--prompt", "hijack", "--output-format", "text", "--allow-tool=shell(git)"],
        },
        onMeta: async (meta) => {
          metas.push(meta);
        },
      }),
    );

    const { args } = processCall();
    expect(args).toContain("--allow-tool=shell(git)");
    expect(args).not.toContain("hijack");
    expect(args).not.toContain("text");
    expect(metas[0]?.commandNotes?.join("\n")).toContain("Ignored extra arguments owned by the adapter: --prompt, --output-format");
    expect(metas[0]).toMatchObject({ adapterType: "copilot_local", command: "/usr/local/bin/copilot", cwd: root });
    expect(JSON.stringify(metas[0]?.env)).not.toContain("run-token");
  });

  it("leaves --allow-all out when permissions are not skipped and keeps the operator's approvals", async () => {
    const root = await makeTempRoot();
    const metas: AdapterInvocationMeta[] = [];
    fakeCopilot();

    await execute(
      makeContext(root, {
        config: { cwd: root, dangerouslySkipPermissions: false, extraArgs: ["--allow-tool", "shell(git:*)"] },
        onMeta: async (meta) => {
          metas.push(meta);
        },
      }),
    );

    const { args } = processCall();
    expect(args.slice(0, 5)).toEqual(["--output-format", "json", "--stream", "off", "--no-ask-user"]);
    expect(args).not.toContain("--allow-all");
    expect(args.slice(-2)).toEqual(["--allow-tool", "shell(git:*)"]);
    expect(metas[0]?.commandNotes?.join("\n")).toContain("--allow-all is off because dangerouslySkipPermissions is false");
  });

  it("resumes the saved session when it belongs to the run directory and reports only this run's own usage", async () => {
    const root = await makeTempRoot();
    fakeCopilot();

    const result = await execute(makeContext(root, { runtime: savedSession(root, EARLIER_USAGE_TOTALS) }));

    expect(argValue(processCall().args, "--resume")).toBe(SESSION_ID);
    expect(result.usageBasis).toBe("per_run");
    expect(result.usage).toEqual({ inputTokens: 400, cachedInputTokens: 300, cacheWriteTokens: 0, outputTokens: 30 });
    expect(result.resultJson).toMatchObject({ premiumRequests: 0.5, aiCredits: 0.3 });
    expect(result.sessionParams).toEqual({ sessionId: SESSION_ID, cwd: root, usageTotals: USAGE_TOTALS });
  });

  it("counts everything as new when the resumed session has no saved totals yet", async () => {
    const root = await makeTempRoot();
    fakeCopilot();

    const result = await execute(makeContext(root, { runtime: savedSession(root) }));

    expect(result.usage).toEqual(USAGE_TOTALS.usage);
  });

  it("starts fresh and says so when the saved session belongs to another directory", async () => {
    const root = await makeTempRoot();
    const logs: string[] = [];
    fakeCopilot();

    const result = await execute(
      makeContext(root, {
        runtime: savedSession("/some/other/dir", EARLIER_USAGE_TOTALS),
        onLog: async (_stream, chunk) => {
          logs.push(chunk);
        },
      }),
    );

    expect(processCall().args).not.toContain("--resume");
    expect(logs.join("")).toContain('will not be resumed in');
    expect(result.usageBasis).toBe("per_run");
    expect(result.usage).toEqual(USAGE_TOTALS.usage);
  });

  it("retries once with a fresh session, rebuilt prompt and its own usage file when the saved session is gone", async () => {
    const root = await makeTempRoot();
    const logs: string[] = [];
    fakeCopilot((call) =>
      call === 1
        ? ok({ exitCode: 1, stdout: "", stderr: "Error: No session, task, or name matched 'sess-stale'." })
        : ok(),
    );

    const result = await execute(
      makeContext(root, {
        runtime: savedSession(root, EARLIER_USAGE_TOTALS),
        config: { cwd: root, bootstrapPromptTemplate: "BOOTSTRAP {{run.id}}" },
        onLog: async (_stream, chunk) => {
          logs.push(chunk);
        },
      }),
    );

    expect(runProcessMock).toHaveBeenCalledTimes(2);
    const [first, second] = [processCall(0), processCall(1)];
    expect(first.args).toContain("--resume");
    expect(first.options.stdin).not.toContain("BOOTSTRAP run-1");
    expect(second.args).not.toContain("--resume");
    expect(second.options.stdin).toContain("BOOTSTRAP run-1");
    expect(argValue(first.args, "--usage-output-file")).toMatch(/usage-1\.json$/);
    expect(argValue(second.args, "--usage-output-file")).toMatch(/usage-2\.json$/);
    expect(logs.join("")).toContain("retrying with a fresh session");
    expect(result).toMatchObject({ exitCode: 0, sessionId: SESSION_ID, clearSession: false, usageBasis: "per_run" });
    expect(result.usage).toEqual(USAGE_TOTALS.usage);
  });

  it("clears the saved session when the fresh retry produced none of its own", async () => {
    const root = await makeTempRoot();
    fakeCopilot((call) =>
      call === 1
        ? ok({ exitCode: 1, stdout: "", stderr: "Error: No session, task, or name matched 'x'." })
        : ok({ exitCode: 1, stdout: "", stderr: "boom" }),
    );

    const result = await execute(makeContext(root, { runtime: savedSession(root) }));

    expect(result).toMatchObject({ exitCode: 1, clearSession: true });
  });

  it("does not retry when a resumed run fails for another reason", async () => {
    const root = await makeTempRoot();
    fakeCopilot(() => ok({ exitCode: 1, stdout: "", stderr: "something else broke" }));

    const result = await execute(makeContext(root, { runtime: savedSession(root) }));

    expect(runProcessMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ exitCode: 1, errorMessage: "Copilot run failed: something else broke", clearSession: false });
  });

  it.each([
    ["an authentication failure", { stderr: "Error: authentication required, run copilot login" }, "copilot_auth_required"],
    [
      "a model the account cannot use",
      {
        stdout: JSON.stringify({ type: "session.error", data: { message: 'Execution failed: Model "x" is not available.' } }),
      },
      "model_not_found",
    ],
    ["a network outage", { stderr: "fetch failed: getaddrinfo ENOTFOUND api.githubcopilot.com" }, "copilot_network_unavailable"],
  ])("maps %s to its error code", async (_label, output, errorCode) => {
    const root = await makeTempRoot();
    fakeCopilot(() => ok({ exitCode: 1, stdout: "", stderr: "", ...output }), null);

    const result = await execute(makeContext(root));

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe(errorCode);
    expect(result.errorMessage).toBeTruthy();
  });

  it("reports a timeout without a session and marks usage accounting incomplete", async () => {
    const root = await makeTempRoot();
    fakeCopilot(() => ok({ exitCode: null, signal: "SIGTERM", timedOut: true, stdout: "" }), null);

    const result = await execute(makeContext(root, { config: { cwd: root, timeoutSec: 5 } }));

    expect(result).toMatchObject({
      timedOut: true,
      errorMessage: "Timed out after 5s",
      usageComplete: false,
      costStatus: "unpriced",
      costUsd: null,
    });
    expect(result).not.toHaveProperty("sessionParams");
  });

  it("treats a signal kill that is not a timeout as a failure", async () => {
    const root = await makeTempRoot();
    fakeCopilot(() => ok({ exitCode: null, signal: "SIGKILL", stdout: "" }), null);

    const result = await execute(makeContext(root));

    expect(result.timedOut).toBe(false);
    expect(result.errorMessage).toContain("SIGKILL");
  });

  it("records bring-your-own-key runs as API-billed", async () => {
    const root = await makeTempRoot();
    fakeCopilot();

    const result = await execute(
      makeContext(root, {
        config: { cwd: root, env: { COPILOT_PROVIDER_BASE_URL: "https://llm.test/v1", COPILOT_PROVIDER_TYPE: "anthropic" } },
      }),
    );

    expect(result).toMatchObject({ billingType: "api", biller: "anthropic" });
    expect(processCall().options.env.COPILOT_PROVIDER_BASE_URL).toBe("https://llm.test/v1");
  });

  it("preserves operator-set headless env values", async () => {
    const root = await makeTempRoot();
    fakeCopilot();

    await execute(makeContext(root, { config: { cwd: root, env: { NO_COLOR: "0", COPILOT_AUTO_UPDATE: "true" } } }));

    expect(processCall().options.env).toMatchObject({ NO_COLOR: "0", COPILOT_AUTO_UPDATE: "true" });
  });

  it("forwards streamed stdout to onEvent, including a last line without a newline", async () => {
    const root = await makeTempRoot();
    const events: AdapterRuntimeEvent[] = [];
    const stream = [
      JSON.stringify({ type: "assistant.message", data: { content: "Here is my plan" } }),
      JSON.stringify({ type: "tool.execution_start", data: { toolName: "bash" } }),
    ].join("\n");
    runProcessMock.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[], options: ProcessOptions) => {
      await fs.writeFile(argValue(args, "--usage-output-file")!, JSON.stringify(USAGE_REPORT));
      await options.onLog("stdout", stream.slice(0, 25));
      await options.onLog("stdout", stream.slice(25));
      return ok({ stdout: stream });
    });

    await execute(makeContext(root, { onEvent: async (event) => { events.push(event); } }));

    expect(events).toContainEqual({
      eventType: "assistant",
      stream: "stdout",
      message: "Here is my plan",
      payload: { content: "Here is my plan" },
    });
    expect(events).toContainEqual({ eventType: "tool_call", stream: "stdout", payload: { toolName: "bash" } });
  });

  it("adds --add-dir for the instructions directory and names sibling files in the prompt", async () => {
    const root = await makeTempRoot();
    const instructionsDir = path.join(root, "instructions");
    await fs.mkdir(instructionsDir, { recursive: true });
    const instructionsFilePath = path.join(instructionsDir, "AGENTS.md");
    await fs.writeFile(instructionsFilePath, "# Role\nYou are the lead agent.\n");
    fakeCopilot();

    await execute(makeContext(root, { config: { cwd: root, instructionsFilePath } }));

    const { args, options } = processCall();
    expect(argValue(args, "--add-dir")).toBe(instructionsDir);
    expect(options.stdin).toContain("You are the lead agent.");
    expect(options.stdin).toContain("./HEARTBEAT.md");
  });

  describe("skills", () => {
    it("links the assigned skills into a per-run directory that Copilot is pointed at, then removes it", async () => {
      const root = await makeTempRoot();
      let seen: { dir: string; entries: string[]; allSymlinks: boolean } | null = null;
      runProcessMock.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[], options: ProcessOptions) => {
        await fs.writeFile(argValue(args, "--usage-output-file")!, JSON.stringify(USAGE_REPORT));
        const dir = options.env.COPILOT_SKILLS_DIRS!;
        const entries = await fs.readdir(dir);
        const kinds = await Promise.all(entries.map((entry) => fs.lstat(path.join(dir, entry))));
        seen = { dir, entries, allSymlinks: kinds.every((stat) => stat.isSymbolicLink()) };
        return ok();
      });

      await execute(makeContext(root));

      expect(seen).not.toBeNull();
      expect(seen!.dir).toContain("paperclip-copilot-run-");
      expect(seen!.entries).toContain("paperclip");
      expect(seen!.allSymlinks).toBe(true);
      await expect(fs.access(seen!.dir)).rejects.toThrow();
    });

    it("keeps skill directories the operator already configured", async () => {
      const root = await makeTempRoot();
      fakeCopilot();

      await execute(makeContext(root, { config: { cwd: root, env: { COPILOT_SKILLS_DIRS: "/mine" } } }));

      expect(processCall().options.env.COPILOT_SKILLS_DIRS).toMatch(/^\/mine,.+paperclip-copilot-run-.+skills$/);
    });
  });

  it("removes the run's scratch directory even when the CLI process throws", async () => {
    const root = await makeTempRoot();
    let scratch = "";
    runProcessMock.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) => {
      scratch = path.dirname(argValue(args, "--usage-output-file")!);
      throw new Error("spawn failed");
    });

    await expect(execute(makeContext(root))).rejects.toThrow("spawn failed");

    expect(scratch).toContain("paperclip-copilot-run-");
    await expect(fs.access(scratch)).rejects.toThrow();
  });

  describe("on a remote target", () => {
    const remoteRuntime = () => ({
      workspaceRemoteDir: "/remote/synced",
      runtimeRootDir: "/remote/runtime",
      assetDirs: { skills: "/remote/runtime/skills" },
      restoreWorkspace: vi.fn(async () => {}),
    });

    it("syncs the workspace and skills, runs against the remote paths and restores the workspace", async () => {
      target.remote = true;
      const root = await makeTempRoot();
      const prepared = remoteRuntime();
      prepareRuntimeMock.mockImplementation(async () => prepared);
      const usagePath = "/remote/runtime/copilot-usage-run-1-1.json";
      runShellMock.mockImplementation(async (_runId: string, _target: unknown, shellCommand: string) => ({
        exitCode: 0,
        timedOut: false,
        stdout: shellCommand.startsWith("cat ") ? JSON.stringify(USAGE_REPORT) : "",
        stderr: "",
      }));
      const instructionsFilePath = path.join(root, "AGENTS.md");
      await fs.writeFile(instructionsFilePath, "# Role\n");
      fakeCopilot(() => ok(), null);

      const result = await execute(makeContext(root, { config: { cwd: root, instructionsFilePath } }));

      const prepareInput = prepareRuntimeMock.mock.calls[0]![0] as {
        adapterKey: string;
        workspaceLocalDir: string;
        assets: Array<{ key: string; localDir: string; followSymlinks: boolean }>;
      };
      expect(prepareInput).toMatchObject({ adapterKey: "copilot", workspaceLocalDir: root });
      expect(prepareInput.assets).toEqual([
        { key: "skills", localDir: expect.stringContaining("paperclip-copilot-run-"), followSymlinks: true },
      ]);
      const { args, options } = processCall();
      expect(options.env).toMatchObject({
        COPILOT_SKILLS_DIRS: "/remote/runtime/skills",
        HOME: "/remote/runtime",
        PAPERCLIP_WORKSPACE_CWD: "/remote/synced",
      });
      expect(args).not.toContain("--add-dir");
      expect(argValue(args, "--usage-output-file")).toBe(usagePath);
      expect(runShellMock.mock.calls.some((call) => String(call[2]).startsWith("rm -f"))).toBe(true);
      expect(prepared.restoreWorkspace).toHaveBeenCalledTimes(1);
      expect(result.usage).toEqual({ inputTokens: 600, cachedInputTokens: 400, cacheWriteTokens: 0, outputTokens: 50 });
      expect(result.sessionParams).toMatchObject({
        cwd: "/remote/synced",
        remoteExecution: { transport: "sandbox", leaseId: "lease-1" },
      });
    });

    it("still restores the workspace when the run fails", async () => {
      target.remote = true;
      const root = await makeTempRoot();
      const prepared = remoteRuntime();
      prepareRuntimeMock.mockImplementation(async () => prepared);
      runShellMock.mockResolvedValue({ exitCode: 1, timedOut: false, stdout: "", stderr: "" });
      runProcessMock.mockRejectedValue(new Error("lost connection"));

      await expect(execute(makeContext(root))).rejects.toThrow("lost connection");

      expect(prepared.restoreWorkspace).toHaveBeenCalledTimes(1);
    });

    it("runs without skills and says so when the remote target did not receive them", async () => {
      target.remote = true;
      const root = await makeTempRoot();
      prepareRuntimeMock.mockImplementation(async () => ({ ...remoteRuntime(), assetDirs: {} }));
      runShellMock.mockResolvedValue({ exitCode: 1, timedOut: false, stdout: "", stderr: "" });
      fakeCopilot(() => ok(), null);
      const logs: string[] = [];

      await execute(makeContext(root, { onLog: async (stream, chunk) => void logs.push(`${stream}:${chunk}`) }));

      expect(logs).toContain(
        "stderr:[paperclip] Copilot skills were staged but not uploaded to the remote target; running without them.\n",
      );
      expect(processCall().options.env.COPILOT_SKILLS_DIRS).toBeUndefined();
    });

    it("restores the workspace even when reporting the skipped skills upload fails", async () => {
      target.remote = true;
      const root = await makeTempRoot();
      const prepared = { ...remoteRuntime(), assetDirs: {} };
      prepareRuntimeMock.mockImplementation(async () => prepared);
      const onLog: AdapterExecutionContext["onLog"] = async (_stream, chunk) => {
        if (chunk.includes("not uploaded to the remote target")) throw new Error("log sink closed");
      };

      await expect(execute(makeContext(root, { onLog }))).rejects.toThrow("log sink closed");

      expect(prepared.restoreWorkspace).toHaveBeenCalledTimes(1);
    });
  });
});
