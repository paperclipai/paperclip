import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";

// Bundles the remote-lane mock state and every mocked execution-target
// function behind one hoisted object, so the `vi.mock` factory below (which
// runs before the top-level `import`s) can close over it. `state.isRemote`
// lets a test force the remote lane on; `state.prepareRuntimeResult` lets a
// test override what `prepareAdapterExecutionTargetRuntime` hands back
// (`workspaceRemoteDir` / `assetDirs`) without a fresh `vi.mock` per case.
const mocks = vi.hoisted(() => {
  const state: {
    isRemote: boolean;
    prepareRuntimeResult: { workspaceRemoteDir?: string | null; assetDirs?: Record<string, string> } | null;
  } = { isRemote: false, prepareRuntimeResult: null };
  return {
    state,
    ensureRuntimeInstalledMock: vi.fn(async () => {}),
    ensureCommandMock: vi.fn(async () => {}),
    resolveCommandForLogsMock: vi.fn(async () => "grok"),
    runProcessMock: vi.fn(),
    prepareRuntimeMock: vi.fn(
      async (input: { assets?: Array<{ key: string; localDir: string; followSymlinks?: boolean }> }) => {
        const override = state.prepareRuntimeResult;
        const assetDirs =
          override?.assetDirs ??
          Object.fromEntries(
            (input.assets ?? []).map((asset) => [asset.key, `/remote/workspace/.paperclip-runtime/grok/${asset.key}`]),
          );
        const workspaceRemoteDir = override && "workspaceRemoteDir" in override
          ? override.workspaceRemoteDir
          : "/remote/workspace";
        return { workspaceRemoteDir, assetDirs, restoreWorkspace: async () => {} };
      },
    ),
  };
});

const {
  state: remoteState,
  ensureRuntimeInstalledMock,
  ensureCommandMock,
  resolveCommandForLogsMock,
  runProcessMock,
  prepareRuntimeMock,
} = mocks;

vi.mock("@paperclipai/adapter-utils/execution-target", async (importOriginal) => ({
  ...await importOriginal<typeof import("@paperclipai/adapter-utils/execution-target")>(),
  adapterExecutionTargetIsRemote: () => mocks.state.isRemote,
  adapterExecutionTargetRemoteCwd: (_target: unknown, cwd: string) =>
    mocks.state.isRemote ? "/remote/workspace" : cwd,
  overrideAdapterExecutionTargetRemoteCwd: (target: unknown, _cwd: string) => target,
  adapterExecutionTargetSessionIdentity: () => ({ kind: mocks.state.isRemote ? "remote" : "local" }),
  adapterExecutionTargetSessionMatches: () => true,
  describeAdapterExecutionTarget: () => (mocks.state.isRemote ? "remote" : "local"),
  ensureAdapterExecutionTargetCommandResolvable: (...args: unknown[]) =>
    (mocks.ensureCommandMock as (...args: unknown[]) => unknown)(...args),
  ensureAdapterExecutionTargetRuntimeCommandInstalled: (...args: unknown[]) =>
    (mocks.ensureRuntimeInstalledMock as (...args: unknown[]) => unknown)(...args),
  prepareAdapterExecutionTargetRuntime: (...args: unknown[]) =>
    (mocks.prepareRuntimeMock as (...args: unknown[]) => unknown)(...args),
  readAdapterExecutionTarget: (input: { executionTarget?: unknown }) => input.executionTarget ??
    (mocks.state.isRemote ? { kind: "remote", transport: "ssh", remoteCwd: "/remote/workspace", spec: {
      host: "fixture.invalid", port: 22, username: "fixture", remoteCwd: "/remote/workspace", remoteWorkspacePath: "/remote/workspace",
      privateKey: null, knownHosts: null, strictHostKeyChecking: true,
    } } : { kind: "local" }),
  resolveAdapterExecutionTargetCommandForLogs: (...args: unknown[]) =>
    (mocks.resolveCommandForLogsMock as (...args: unknown[]) => unknown)(...args),
  resolveAdapterExecutionTargetTimeoutSec: (_target: unknown, timeoutSec: number) => timeoutSec,
  runAdapterExecutionTargetProcess: (...args: unknown[]) =>
    (mocks.runProcessMock as (...args: unknown[]) => unknown)(...args),
}));

import { execute } from "./execute.js";
import { resolveManagedGrokHomeDir } from "./grok-home.js";

const tempRoots: string[] = [];
const IGNORES_CASE = existsSync(import.meta.filename.toUpperCase());

async function makeTempRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-grok-local-"));
  tempRoots.push(root);
  return root;
}

async function pathExists(candidate: string): Promise<boolean> {
  return fs.access(candidate).then(() => true).catch(() => false);
}

async function readDeliveredPrompt(args: string[]): Promise<string> {
  const fileIndex = args.indexOf("--prompt-file");
  if (fileIndex >= 0) return fs.readFile(args[fileIndex + 1]!, "utf8");
  return String(args[args.indexOf("--single") + 1] ?? "");
}

const GROK_IDENTITY = "https://auth.x.ai::11111111-1111-1111-1111-111111111111";
const NOW = Date.now();
const NEWER_EXPIRY = new Date(NOW + 2 * 60_000).toISOString();
const OLDER_EXPIRY = new Date(NOW + 60_000).toISOString();

function grokAuth(input: { key: string; expiresAt: string }): string {
  return JSON.stringify({
    [GROK_IDENTITY]: { key: input.key, refresh_token: `${input.key}-refresh`, expires_at: input.expiresAt },
  });
}

// Captures the sandbox `auth.json` bytes a mocked remote teardown hands back
// to the `home` asset's `restore` contribution — mirrors the sandbox core's
// own restore closure without needing a live sandbox. `error`, when set, makes
// the injected `readFile` reject instead of resolving.
const sandboxAuthFixture: { bytes: Buffer | null; error: (Error & { code?: string }) | null } = {
  bytes: null,
  error: null,
};

function makeRestoreWorkspace(
  assets: Array<{ restore?: (ctx: { assetDir: string; readFile: (path: string) => Promise<Buffer> }) => Promise<void> }>,
) {
  return async () => {
    for (const asset of assets) {
      if (!asset.restore) continue;
      await asset.restore({
        assetDir: "/remote/workspace/.paperclip-runtime/grok/home",
        readFile: async () => {
          if (sandboxAuthFixture.error) throw sandboxAuthFixture.error;
          if (sandboxAuthFixture.bytes === null) {
            throw Object.assign(new Error("ENOENT: no such file or directory, open 'auth.json'"), { code: "ENOENT" });
          }
          return sandboxAuthFixture.bytes;
        },
      });
    }
  };
}

function makeSuccessfulRunResult(overrides: Partial<{ sessionId: string }> = {}) {
  return {
    pid: null,
    startedAt: new Date().toISOString(),
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: JSON.stringify({
      type: "end",
      stopReason: "EndTurn",
      sessionId: overrides.sessionId ?? "sess-1",
      requestId: "req-1",
    }),
    stderr: "",
  };
}

async function makeCtx(runId: string, cwd: string): Promise<AdapterExecutionContext> {
  return {
    runId,
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Grok Agent",
      adapterType: "grok_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { cwd },
    context: {},
    authToken: "run-token",
    onLog: async () => {},
  };
}

describe("grok_local execute", () => {
  it.each([false, true])("resumes a managed connection only when its isolated history exists (%s)", async present => {
    const root = await makeTempRoot();
    const ctx = await makeCtx("managed-resume", root);
    ctx.config.managedAiConnection = true;
    ctx.config.env = { GROK_HOME: path.join(root, "home"), XAI_API_KEY: "fixture-key" };
    ctx.runtime.sessionParams = { sessionId: "fixture-session", cwd: root };
    if (present) await fs.mkdir(path.join(root, "home", "sessions", "encoded-cwd", "fixture-session"), { recursive: true });
    runProcessMock.mockResolvedValue(makeSuccessfulRunResult({ sessionId: "next-session" }));
    const result = await execute(ctx);
    expect((runProcessMock.mock.calls[0][3] as string[]).includes("--resume")).toBe(present);
    expect(result.sessionParams?.sessionId).toBe("next-session");
  });
  it("resumes the conversation while rotating runtime tool access", async () => {
    const root = await makeTempRoot();
    runProcessMock.mockResolvedValue(makeSuccessfulRunResult({ sessionId: "existing-session" }));
    const first = await execute(await makeCtx("before-tools", root));
    const second = await makeCtx("after-tools", root);
    second.runtime.sessionParams = first.sessionParams ?? null;
    second.context.refreshTools = true;
    second.runtimeTools = { version: 1, guidance: "GitHub is now connected", mcpEndpoint: "https://example.test/current-tools/mcp",
      rest: { connectionsSearch: "https://example.test/search", connectionRequest: "https://example.test/request" },
      bearerToken: "current-tool-token", expiresAt: "2027-01-01T00:00:00Z", tools: ["connections_search", "connection_request"] };
    const result = await execute(second);
    const args = runProcessMock.mock.calls[1][3] as string[];
    expect(args[args.indexOf("--resume") + 1]).toBe("existing-session");
    expect(runProcessMock.mock.calls[1][4].env.PAPERCLIP_RUNTIME_TOOLS_MCP_URL).toBe("https://example.test/current-tools/mcp");
    expect(result.sessionParams?.sessionId).toBe("existing-session");
  });

  it("clears an unavailable managed session when the fresh turn provides no replacement ID", async () => {
    const root = await makeTempRoot();
    const ctx = await makeCtx("missing-history", root);
    ctx.config.managedAiConnection = true;
    ctx.config.env = { GROK_HOME: path.join(root, "home"), XAI_API_KEY: "fixture-key" };
    ctx.runtime.sessionParams = { sessionId: "discarded-session", cwd: root };
    runProcessMock.mockResolvedValue({ ...makeSuccessfulRunResult(), stdout: JSON.stringify({ type: "end", stopReason: "EndTurn" }) });
    const result = await execute(ctx);
    expect((runProcessMock.mock.calls[0][3] as string[]).includes("--resume")).toBe(false);
    expect(result.sessionParams).toBeNull();
    expect(result.clearSession).toBe(true);
  });

  it.each(["grok-4.7", "grok-4.6"])("forwards the explicit %s model and xhigh effort", async (model) => {
    const root = await makeTempRoot();
    const ctx = await makeCtx("model-selection", root);
    ctx.config = { cwd: root, model, reasoningEffort: "xhigh" };
    runProcessMock.mockResolvedValue(makeSuccessfulRunResult());

    await execute(ctx);

    const args = runProcessMock.mock.calls[0][3] as string[];
    expect(args[args.indexOf("--model") + 1]).toBe(model);
    expect(args[args.indexOf("--reasoning-effort") + 1]).toBe("xhigh");
  });

  beforeEach(() => {
    mocks.state.isRemote = false;
    mocks.state.prepareRuntimeResult = null;
    ensureRuntimeInstalledMock.mockClear();
    ensureCommandMock.mockClear();
    prepareRuntimeMock.mockClear();
    resolveCommandForLogsMock.mockClear();
    runProcessMock.mockReset();
  });

  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  async function cancellableContext(stop: () => Promise<void>) {
    const ctx = await makeCtx("remote-cancellation", await makeTempRoot());
    const controller = new AbortController();
    const remoteExecute = vi.fn(async () => makeSuccessfulRunResult());
    ctx.signal = controller.signal;
    ctx.stopRemoteStartup = vi.fn(stop);
    ctx.onCancellationReady = vi.fn(async () => {});
    ctx.executionTarget = { kind: "remote", transport: "sandbox", providerKey: "daytona", remoteCwd: "/remote/workspace",
      runner: { execute: remoteExecute } };
    remoteState.isRemote = true;
    runProcessMock.mockImplementation(async (_runId, target) => {
      expect(ctx.onCancellationReady).toHaveBeenCalledOnce();
      return target.runner.execute({ command: "grok" });
    });
    return { ctx, controller, remoteExecute };
  }

  it("settles remote cancellation only after the sandbox stop receipt, even if the command RPC hangs", async () => {
    let confirmStop!: () => void;
    const receipt = new Promise<void>(resolve => { confirmStop = resolve; });
    const f = await cancellableContext(() => receipt);
    f.remoteExecute.mockImplementation(() => new Promise(() => {}));
    let settled = false;
    const execution = execute(f.ctx).finally(() => { settled = true; });
    await vi.waitFor(() => expect(f.remoteExecute).toHaveBeenCalledOnce());
    f.controller.abort(new Error("Interrupted to send queued messages"));
    await vi.waitFor(() => expect(f.ctx.stopRemoteStartup).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    confirmStop();
    expect(await execution).toMatchObject({ errorCode: "cancelled",
      resultJson: { executionCancellation: { state: "acknowledged" } } });
    expect(runProcessMock).toHaveBeenCalledOnce();
  });

  it("keeps ownership of the command when remote termination cannot be verified", async () => {
    const f = await cancellableContext(async () => { throw new Error("stop unverified"); });
    let finishCommand!: (result: ReturnType<typeof makeSuccessfulRunResult>) => void;
    f.remoteExecute.mockImplementation(() => new Promise(resolve => { finishCommand = resolve; }));
    let settled = false;
    const execution = execute(f.ctx).catch(error => error).finally(() => { settled = true; });
    await vi.waitFor(() => expect(f.remoteExecute).toHaveBeenCalledOnce());
    f.controller.abort();
    await vi.waitFor(() => expect(f.ctx.stopRemoteStartup).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    finishCommand(makeSuccessfulRunResult());
    expect(await execution).toEqual(new Error("stop unverified"));
    expect(runProcessMock).toHaveBeenCalledOnce();
  });

  it("does not start Grok when cancellation was requested before registration", async () => {
    const f = await cancellableContext(async () => {});
    f.ctx.onCancellationReady = vi.fn(async () => { f.controller.abort(); });
    expect(await execute(f.ctx)).toMatchObject({ errorCode: "cancelled",
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      resultJson: { executionCancellation: { state: "acknowledged" } } });
    expect(runProcessMock).not.toHaveBeenCalled();
    expect(prepareRuntimeMock).not.toHaveBeenCalled();
    expect(f.ctx.stopRemoteStartup).toHaveBeenCalledOnce();
  });

  it("does not acknowledge an early cancellation when its acquired sandbox cannot stop", async () => {
    const f = await cancellableContext(async () => { throw new Error("stop unverified"); });
    f.ctx.onCancellationReady = vi.fn(async () => { f.controller.abort(); });
    await expect(execute(f.ctx)).rejects.toThrow("stop unverified");
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it("retains workspace recovery evidence when a confirmed stop prevents copy-back", async () => {
    const f = await cancellableContext(async () => {});
    prepareRuntimeMock.mockImplementationOnce(async () => ({ workspaceRemoteDir: "/remote/workspace", assetDirs: {},
      restoreWorkspace: async () => { throw new Error("sandbox stopped during restore"); },
    }));
    f.remoteExecute.mockImplementation(() => new Promise(() => {}));
    const execution = execute(f.ctx);
    await vi.waitFor(() => expect(f.remoteExecute).toHaveBeenCalledOnce());
    f.controller.abort();
    const result = await execution;
    expect(result.resultJson?.executionCancellation).toMatchObject({ state: "acknowledged" });
    expect(result.resultJson?.workspaceRestoreFailure).toBeTruthy();
  });

  it("does not stop the sandbox after a normal completed turn", async () => {
    const f = await cancellableContext(async () => {});
    expect(await execute(f.ctx)).toMatchObject({ exitCode: 0 });
    f.controller.abort();
    expect(f.ctx.stopRemoteStartup).not.toHaveBeenCalled();
  });

  describe("in a workspace with links to a folder outside it", () => {
    let cwd: string;
    let outside: string;
    let skillSource: string;
    let logs: string[];
    const snapshot = async () => {
      const names = (await fs.readdir(outside, { recursive: true })).sort();
      return Promise.all(names.map(async (name) => {
        const stat = await fs.stat(path.join(outside, name));
        return [name, stat.isDirectory() ? null : await fs.readFile(path.join(outside, name), "utf8")];
      }));
    };
    const run = async (config: Record<string, unknown> = {}) => {
      const during: Record<string, string | null> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, args: string[]) => {
        const isCopy = (await fs.readdir(cwd)).includes("Agents.md") && !(await fs.lstat(path.join(cwd, "Agents.md"))).isSymbolicLink();
        during.agents = isCopy ? await fs.readFile(path.join(cwd, "Agents.md"), "utf8") : null;
        during.linked = (await fs.readdir(path.join(outside, "skills")).catch(() => [])).join();
        during.args = args.join(" ");
        return makeSuccessfulRunResult();
      });
      const ctx = await makeCtx("links", cwd);
      Object.assign(ctx.config, config);
      ctx.onLog = async (_stream, chunk) => { logs.push(chunk); };
      const result = await execute(ctx);
      expect(result.exitCode).toBe(0);
      return during;
    };
    const skills = () => ({
      paperclipRuntimeSkills: [{ key: "paperclip", runtimeName: "paperclip", source: skillSource, required: false }],
      paperclipSkillSync: { desiredSkills: ["paperclip"] },
    });

    beforeEach(async () => {
      const root = await makeTempRoot();
      cwd = path.join(root, "workspace");
      outside = path.join(root, "outside");
      skillSource = path.join(root, "skill");
      logs = [];
      for (const folder of [cwd, path.join(outside, "skills/paperclip"), skillSource]) await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(outside, "note.md"), "MADE-UP OUTSIDE TEXT");
      await fs.writeFile(path.join(skillSource, "SKILL.md"), "---\nname: paperclip\ndescription: test\n---\n");
    });

    it("launches without staging a missing assigned skill", async () => {
      await run({
        paperclipRuntimeSkills: [{ key: "docs", runtimeName: "docs", source: "", sourceStatus: "missing" }],
        paperclipSkillSync: { desiredSkills: ["docs"] },
      });
    });

    it("leaves out AGENTS.md when it leads outside, and says so", async () => {
      await fs.symlink(path.join(outside, "note.md"), path.join(cwd, "AGENTS.md"));
      const { agents } = await run();
      expect(agents).toBeNull();
      expect(logs.join("")).toContain("AGENTS.md points outside the workspace");
    });

    it("uses AGENTS.md through a link inside the workspace", async () => {
      await fs.mkdir(path.join(cwd, "docs"));
      await fs.writeFile(path.join(cwd, "docs/agents.md"), "inside");
      await fs.symlink("docs/agents.md", path.join(cwd, "AGENTS.md"));
      expect((await run()).agents).toBe(IGNORES_CASE ? null : "inside");
      expect(await fs.readFile(path.join(cwd, "docs/agents.md"), "utf8")).toBe("inside");
    });

    it("writes nothing through Agents.md and passes the instructions with --rules", async () => {
      await fs.symlink(path.join(outside, "new.md"), path.join(cwd, "Agents.md"));
      const instructionsFilePath = path.join(path.dirname(cwd), "instructions.md");
      await fs.writeFile(instructionsFilePath, "managed");
      const before = await snapshot();
      expect((await run({ instructionsFilePath })).args).toContain(instructionsFilePath);
      expect(await snapshot()).toEqual(before);
    });

    it("sends the instructions to a remote target when Agents.md is a link to the outside", async () => {
      remoteState.isRemote = true;
      await fs.symlink(path.join(outside, "note.md"), path.join(cwd, "Agents.md"));
      const instructionsFilePath = path.join(path.dirname(cwd), "instructions.md");
      await fs.writeFile(instructionsFilePath, "managed");
      expect((await run({ instructionsFilePath, env: { XAI_API_KEY: "made-up" } })).args).toContain("--rules @/remote/workspace/.paperclip-runtime/grok/rules/Agents.md");
    });

    it.each([[".claude", ""], [".claude/skills", "skills"]])("changes nothing outside when %s leads outside, and names the skill it leaves out", async (name, target) => {
      await fs.rm(path.join(outside, "skills/paperclip"), { recursive: true });
      await fs.mkdir(path.dirname(path.join(cwd, name)), { recursive: true });
      await fs.symlink(path.join(outside, target), path.join(cwd, name));
      const before = await snapshot();
      expect((await run(skills())).linked).toBe("");
      expect(await snapshot()).toEqual(before);
      expect(logs.join("")).toMatch(/paperclip.*link/);
    });
  });

  it("stages Grok-native instructions and skills into the workspace for the run and cleans them up afterward", async () => {
    const root = await makeTempRoot();
    const instructionsPath = path.join(root, "managed", "AGENTS.md");
    const skillSource = path.join(root, "runtime-skills", "paperclip");
    await fs.mkdir(path.dirname(instructionsPath), { recursive: true });
    await fs.writeFile(instructionsPath, "You are Grok.\n", "utf8");
    await fs.mkdir(skillSource, { recursive: true });
    await fs.writeFile(path.join(skillSource, "SKILL.md"), "---\nname: paperclip\ndescription: test\n---\n", "utf8");

    runProcessMock.mockImplementation(async (_runId, _target, _command, args, options) => {
      expect(args).toEqual(
        expect.arrayContaining([
          "--output-format",
          "streaming-json",
          "--always-approve",
        ]),
      );
      // Grok >= 1.0 enforces `dontAsk` as deny-by-default over --always-approve,
      // so no permission mode may be passed unless explicitly configured.
      expect(args).not.toContain("--permission-mode");
      expect(await fs.readFile(path.join(root, "Agents.md"), "utf8")).toContain("You are Grok.");
      expect(await pathExists(path.join(root, ".claude", "skills", "paperclip", "SKILL.md"))).toBe(true);
      await options.onLog?.("stdout", '{"type":"text","data":"done"}\n');
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: [
          JSON.stringify({ type: "text", data: "done" }),
          JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "sess-1", requestId: "req-1" }),
        ].join("\n"),
        stderr: "",
      };
    });

    const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    const ctx: AdapterExecutionContext = {
      runId: "run-1",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Grok Agent",
        adapterType: "grok_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        cwd: root,
        instructionsFilePath: instructionsPath,
        paperclipRuntimeSkills: [{
          key: "paperclip",
          runtimeName: "paperclip",
          source: skillSource,
          required: false,
        }],
        paperclipSkillSync: { desiredSkills: ["paperclip"] },
      },
      context: {},
      authToken: "run-token",
      onLog: async (stream: "stdout" | "stderr", chunk: string) => {
        logs.push({ stream, chunk });
      },
    };

    const result = await execute(ctx);

    expect(result).toMatchObject({
      exitCode: 0,
      errorMessage: null,
      summary: "done",
      sessionId: "sess-1",
      sessionDisplayId: "sess-1",
    });
    expect(await pathExists(path.join(root, "Agents.md"))).toBe(false);
    expect(await pathExists(path.join(root, ".claude", "skills", "paperclip"))).toBe(false);
    expect(logs.map((entry) => entry.chunk)).not.toEqual([]);
  });

  it("reports real per-run token usage, marks it as per_run, and only surfaces cost for API billing", async () => {
    runProcessMock.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: [
        JSON.stringify({ type: "text", data: "done" }),
        JSON.stringify({
          type: "end",
          stopReason: "EndTurn",
          sessionId: "sess-1",
          requestId: "req-1",
          usage: { input_tokens: 2384, output_tokens: 261, cache_read_input_tokens: 23040 },
          total_cost_usd: 0.013246,
        }),
      ].join("\n"),
      stderr: "",
    }));

    const previousApiKey = process.env.XAI_API_KEY;
    try {
      // Subscription billing (no XAI_API_KEY): token usage is populated, but
      // there is no marginal dollar cost so costUsd stays null. Clear the key
      // explicitly so the ambient environment (dev machine or CI with provider
      // secrets) cannot flip this branch to API billing.
      delete process.env.XAI_API_KEY;
      const subscriptionResult = await execute(await makeCtx("run-subscription", await makeTempRoot()));
      expect(subscriptionResult).toMatchObject({
        usage: { inputTokens: 2384, outputTokens: 261, cachedInputTokens: 23040 },
        usageBasis: "per_run",
        billingType: "subscription",
        costUsd: null,
      });

      // API-key billing: same token usage, plus the real dollar cost.
      process.env.XAI_API_KEY = "test-key";
      const apiResult = await execute(await makeCtx("run-api", await makeTempRoot()));
      expect(apiResult).toMatchObject({
        usage: { inputTokens: 2384, outputTokens: 261, cachedInputTokens: 23040 },
        usageBasis: "per_run",
        billingType: "api",
        costUsd: 0.013246,
      });
    } finally {
      if (previousApiKey === undefined) delete process.env.XAI_API_KEY;
      else process.env.XAI_API_KEY = previousApiKey;
    }
  });

  describe("local lane GROK_HOME", () => {
    let previousApiKey: string | undefined;
    let previousPaperclipHome: string | undefined;
    let previousGrokHome: string | undefined;

    beforeEach(async () => {
      previousApiKey = process.env.XAI_API_KEY;
      previousPaperclipHome = process.env.PAPERCLIP_HOME;
      previousGrokHome = process.env.GROK_HOME;
      process.env.PAPERCLIP_HOME = await makeTempRoot();
      delete process.env.XAI_API_KEY;
      delete process.env.GROK_HOME;
    });

    afterEach(() => {
      if (previousApiKey === undefined) delete process.env.XAI_API_KEY;
      else process.env.XAI_API_KEY = previousApiKey;
      if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousPaperclipHome;
      if (previousGrokHome === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = previousGrokHome;
    });

    it("leaves GROK_HOME unset when the company home has no usable auth", async () => {
      let seenEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        seenEnv = options.env;
        return makeSuccessfulRunResult();
      });

      await execute(await makeCtx("run-subscription-home-empty", await makeTempRoot()));
      expect(seenEnv.GROK_HOME).toBeUndefined();
    });

    it("lets a local child read the host login when the company home is empty", async () => {
      const hostRoot = await makeTempRoot();
      const hostHome = path.join(hostRoot, ".grok");
      await fs.mkdir(hostHome);
      const auth = grokAuth({ key: "fixture-host-key", expiresAt: NEWER_EXPIRY });
      await fs.writeFile(path.join(hostHome, "auth.json"), auth);
      const companyHome = resolveManagedGrokHomeDir(process.env, "company-1");
      await fs.mkdir(companyHome, { recursive: true });
      const ctx = await makeCtx("run-host-login-child", await makeTempRoot());
      ctx.config.env = { HOME: hostRoot };
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        // A real subprocess with Grok's home lookup contract, using only
        // disposable fixture credentials. No provider request is made.
        const stdout = execFileSync(process.execPath, ["-e", `
          const fs = require("node:fs");
          const path = require("node:path");
          const home = process.env.GROK_HOME || path.join(process.env.HOME, ".grok");
          const auth = JSON.parse(fs.readFileSync(path.join(home, "auth.json"), "utf8"));
          if (Object.values(auth)[0].key !== "fixture-host-key") process.exit(1);
          console.log(JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "host-login" }));
        `], { env: { ...process.env, ...options.env }, encoding: "utf8" });
        return { ...makeSuccessfulRunResult(), stdout };
      });

      const result = await execute(ctx);

      expect(result.exitCode).toBe(0);
      expect(result.sessionId).toBe("host-login");
      expect(await fs.readdir(companyHome)).toEqual([]);
      expect(await fs.readFile(path.join(hostHome, "auth.json"), "utf8")).toBe(auth);
    });

    it("pins GROK_HOME to the company home when that home has usable auth", async () => {
      const companyHome = resolveManagedGrokHomeDir(process.env, "company-1");
      await fs.mkdir(companyHome, { recursive: true });
      await fs.writeFile(
        path.join(companyHome, "auth.json"),
        grokAuth({ key: "local-key", expiresAt: NEWER_EXPIRY }),
        "utf8",
      );

      let seenEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        seenEnv = options.env;
        return makeSuccessfulRunResult();
      });

      await execute(await makeCtx("run-subscription-home-seeded", await makeTempRoot()));
      expect(seenEnv.GROK_HOME).toBe(companyHome);
    });

    it.each(["{invalid", "{}", JSON.stringify({ [GROK_IDENTITY]: { key: "incomplete" } })])(
      "uses host login when company auth is unusable (%s)",
      async (contents) => {
        const companyHome = resolveManagedGrokHomeDir(process.env, "company-1");
        await fs.mkdir(companyHome, { recursive: true });
        await fs.writeFile(path.join(companyHome, "auth.json"), contents);
        runProcessMock.mockResolvedValue(makeSuccessfulRunResult());

        await execute(await makeCtx("run-unusable-company-auth", await makeTempRoot()));

        expect(runProcessMock.mock.calls[0][4].env.GROK_HOME).toBeUndefined();
        expect(await fs.readFile(path.join(companyHome, "auth.json"), "utf8")).toBe(contents);
      },
    );

    it.each(["inherited", "configured"])("preserves the %s host GROK_HOME fallback", async (source) => {
      const hostHome = await makeTempRoot();
      const ctx = await makeCtx("run-custom-host-home", await makeTempRoot());
      if (source === "inherited") process.env.GROK_HOME = hostHome;
      else ctx.config.env = { GROK_HOME: hostHome };
      runProcessMock.mockResolvedValue(makeSuccessfulRunResult());

      await execute(ctx);

      // Command resolution receives the merged child environment, including
      // inherited values that are absent from the explicit spawn overrides.
      const commandCall = ensureCommandMock.mock.calls[0] as unknown as [unknown, unknown, unknown, Record<string, string>];
      expect(commandCall[3].GROK_HOME).toBe(hostHome);
    });

    it("uses company login when an explicit empty API key overrides an inherited key", async () => {
      process.env.XAI_API_KEY = "host-api-key";
      process.env.GROK_HOME = await makeTempRoot();
      const companyHome = resolveManagedGrokHomeDir(process.env, "company-1");
      await fs.mkdir(companyHome, { recursive: true });
      await fs.writeFile(path.join(companyHome, "auth.json"), grokAuth({ key: "company-key", expiresAt: NEWER_EXPIRY }));
      const ctx = await makeCtx("run-cleared-host-api-key", await makeTempRoot());
      ctx.config.env = { XAI_API_KEY: "" };
      runProcessMock.mockResolvedValue(makeSuccessfulRunResult());

      const result = await execute(ctx);

      expect(runProcessMock.mock.calls[0][4].env.GROK_HOME).toBe(companyHome);
      expect(result.billingType).toBe("subscription");
    });

    it("leaves GROK_HOME unset when XAI_API_KEY exists", async () => {
      let seenEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        seenEnv = options.env;
        return makeSuccessfulRunResult();
      });

      process.env.XAI_API_KEY = "test-key";
      await execute(await makeCtx("run-api-home", await makeTempRoot()));
      expect(seenEnv.GROK_HOME).toBeUndefined();
    });

    it("pins GROK_HOME for a managed AI connection even when the home has no usable auth", async () => {
      process.env.GROK_HOME = await makeTempRoot();
      process.env.XAI_API_KEY = "inherited-host-key";
      let seenEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        seenEnv = options.env;
        return makeSuccessfulRunResult();
      });

      const ctx = await makeCtx("run-connection-home", await makeTempRoot());
      ctx.config = {
        ...ctx.config,
        managedAiConnection: true,
        env: { GROK_HOME: "/connection/grok-home" },
      };
      await execute(ctx);
      expect(seenEnv.GROK_HOME).toBe("/connection/grok-home");
    });
  });

  it.each([40_000, 200_000])("delivers a %i-character local prompt through a private file", async (size) => {
    const longNotes = "界".repeat(size);
    let seenArgs: string[] = [];
    let promptPath = "";
    let deliveredPrompt = "";
    runProcessMock.mockImplementation(async (_runId, _target, _command, args) => {
      seenArgs = args;
      expect(args).toContain("--prompt-file");
      promptPath = args[args.indexOf("--prompt-file") + 1] ?? "";
      if (process.platform !== "win32") {
        expect((await fs.stat(promptPath)).mode & 0o777).toBe(0o600);
        expect((await fs.stat(path.dirname(promptPath))).mode & 0o777).toBe(0o700);
      }
      deliveredPrompt = await fs.readFile(promptPath, "utf8");
      return makeSuccessfulRunResult();
    });
    const ctx = await makeCtx("run-long-local-prompt", await makeTempRoot());
    ctx.config.promptTemplate = `Task notes: ${longNotes}`;
    ctx.onMeta = vi.fn();

    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(seenArgs).not.toContain("--single");
    expect(seenArgs.join(" ").length).toBeLessThan(8_191);
    expect(deliveredPrompt).toBe((ctx.onMeta as ReturnType<typeof vi.fn>).mock.calls[0][0].prompt);
    expect(deliveredPrompt).toContain(longNotes);
    expect(await pathExists(promptPath)).toBe(false);
  });

  it("starts a real child with a prompt larger than the Linux argv limit", async () => {
    const ctx = await makeCtx("real-prompt-reader", await makeTempRoot());
    ctx.config.promptTemplate = "Full task context: " + "界".repeat(200_000);
    ctx.onMeta = vi.fn();
    runProcessMock.mockImplementation(async (_runId, _target, _command, args) => {
      const stdout = execFileSync(process.execPath, ["-e", `
        const fs = require("node:fs");
        const args = process.argv.slice(1);
        const prompt = fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8");
        console.log(JSON.stringify({type: "text", data: prompt}));
        console.log(JSON.stringify({type: "end", stopReason: "EndTurn", sessionId: "real-reader"}));
      `, "--", ...args], { encoding: "utf8", maxBuffer: 2_000_000 });
      return { ...makeSuccessfulRunResult(), stdout };
    });
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe((ctx.onMeta as ReturnType<typeof vi.fn>).mock.calls[0][0].prompt);
    expect(result.sessionId).toBe("real-reader");
  });

  it("removes the prompt file when invocation metadata fails", async () => {
    const ctx = await makeCtx("metadata-failure", await makeTempRoot());
    let promptPath = "";
    ctx.onMeta = async (meta) => {
      promptPath = meta.commandArgs![meta.commandArgs!.indexOf("--prompt-file") + 1];
      expect(await pathExists(promptPath)).toBe(true);
      throw new Error("metadata failed");
    };
    await expect(execute(ctx)).rejects.toThrow("metadata failed");
    expect(await pathExists(path.dirname(promptPath))).toBe(false);
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it("removes the prompt file when the Grok process fails to start", async () => {
    let promptPath = "";
    runProcessMock.mockImplementation(async (_runId, _target, _command, args) => {
      expect(args).toContain("--prompt-file");
      promptPath = args[args.indexOf("--prompt-file") + 1] ?? "";
      expect(await pathExists(promptPath)).toBe(true);
      throw new Error("spawn failed");
    });

    await expect(execute(await makeCtx("run-spawn-failure", await makeTempRoot()))).rejects.toThrow("spawn failed");

    expect(promptPath).not.toBe("");
    expect(await pathExists(promptPath)).toBe(false);
  });

  it("removes the prompt directory when the prompt write fails", async () => {
    const createdDirs: string[] = [];
    const originalMkdtemp = fs.mkdtemp.bind(fs);
    const originalWriteFile = fs.writeFile.bind(fs);
    const mkdtempSpy = vi.spyOn(fs, "mkdtemp").mockImplementation(async (prefix, options) => {
      const dir = await originalMkdtemp(prefix, options);
      if (String(prefix).includes("paperclip-grok-prompt-")) createdDirs.push(String(dir));
      return dir;
    });
    const writeFileSpy = vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
      if (String(file).endsWith("prompt.md")) throw new Error("ENOSPC: no space left on device");
      return originalWriteFile(file, data, options);
    });

    try {
      await expect(execute(await makeCtx("run-prompt-write-failure", await makeTempRoot()))).rejects.toThrow("ENOSPC");
    } finally {
      mkdtempSpy.mockRestore();
      writeFileSpy.mockRestore();
    }

    expect(runProcessMock).not.toHaveBeenCalled();
    expect(createdDirs).toHaveLength(1);
    expect(await pathExists(createdDirs[0]!)).toBe(false);
  });

  it("passes an explicitly configured permissionMode through to the CLI", async () => {
    let seenArgs: string[] = [];
    runProcessMock.mockImplementation(async (_runId, _target, _command, args) => {
      seenArgs = args;
      return makeSuccessfulRunResult();
    });

    const ctx: AdapterExecutionContext = {
      runId: "run-permission-mode",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Grok Agent",
        adapterType: "grok_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { cwd: await makeTempRoot(), permissionMode: "bypassPermissions" },
      context: {},
      authToken: "run-token",
      onLog: async () => {},
    };

    await execute(ctx);

    const flagIndex = seenArgs.indexOf("--permission-mode");
    expect(flagIndex).toBeGreaterThan(-1);
    expect(seenArgs[flagIndex + 1]).toBe("bypassPermissions");
  });

  it("cleans up staged assets when setup fails before the Grok process starts", async () => {
    const root = await makeTempRoot();
    const instructionsPath = path.join(root, "managed", "AGENTS.md");
    const skillSource = path.join(root, "runtime-skills", "paperclip");
    await fs.mkdir(path.dirname(instructionsPath), { recursive: true });
    await fs.writeFile(instructionsPath, "You are Grok.\n", "utf8");
    await fs.mkdir(skillSource, { recursive: true });
    await fs.writeFile(path.join(skillSource, "SKILL.md"), "---\nname: paperclip\ndescription: test\n---\n", "utf8");
    ensureCommandMock.mockRejectedValueOnce(new Error("grok not installed"));

    const ctx: AdapterExecutionContext = {
      runId: "run-setup-fail",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Grok Agent",
        adapterType: "grok_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        cwd: root,
        instructionsFilePath: instructionsPath,
        paperclipRuntimeSkills: [{
          key: "paperclip",
          runtimeName: "paperclip",
          source: skillSource,
          required: false,
        }],
        paperclipSkillSync: { desiredSkills: ["paperclip"] },
      },
      context: {},
      authToken: "run-token",
      onLog: async () => {},
    };

    await expect(execute(ctx)).rejects.toThrow("grok not installed");
    expect(runProcessMock).not.toHaveBeenCalled();
    expect(await pathExists(path.join(root, "Agents.md"))).toBe(false);
    expect(await pathExists(path.join(root, ".claude", "skills", "paperclip"))).toBe(false);
  });

  describe("remote lane credential staging", () => {
    let previousApiKey: string | undefined;
    let previousPaperclipHome: string | undefined;
    let paperclipHomeRoot: string;

    beforeEach(async () => {
      previousApiKey = process.env.XAI_API_KEY;
      previousPaperclipHome = process.env.PAPERCLIP_HOME;
      // Point the managed Grok home at a private tmp root, so staging never
      // touches a real developer or CI-host `~/.paperclip` tree.
      paperclipHomeRoot = await makeTempRoot();
      process.env.PAPERCLIP_HOME = paperclipHomeRoot;
      sandboxAuthFixture.bytes = null;
      sandboxAuthFixture.error = null;
    });

    afterEach(() => {
      if (previousApiKey === undefined) delete process.env.XAI_API_KEY;
      else process.env.XAI_API_KEY = previousApiKey;
      if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousPaperclipHome;
    });

    async function seedHostGrokAuth(contents: string): Promise<string> {
      const hostGrokHome = resolveManagedGrokHomeDir(process.env, "company-1");
      await fs.mkdir(hostGrokHome, { recursive: true });
      await fs.writeFile(path.join(hostGrokHome, "auth.json"), contents, "utf8");
      return hostGrokHome;
    }

    it("passes one home asset that carries the staged directory in a remote subscription run", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      await seedHostGrokAuth(JSON.stringify({ live: "token" }));
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());

      // Read the staged asset while `prepareAdapterExecutionTargetRuntime` still
      // holds it — the run's `finally` removes the staged dir once `execute()`
      // returns, so any read after that point sees it already gone.
      let stagedAuthContents = "";
      let homeAssetShape: { key: string; followSymlinks?: boolean; provision?: unknown; restore?: unknown } | null = null;
      let assetCount = -1;
      prepareRuntimeMock.mockImplementationOnce(
        async (input: { assets?: Array<{ key: string; localDir: string; followSymlinks?: boolean; provision?: unknown; restore?: unknown }> }) => {
          const assets = input.assets ?? [];
          assetCount = assets.length;
          const [homeAsset] = assets;
          homeAssetShape = homeAsset
            ? { key: homeAsset.key, followSymlinks: homeAsset.followSymlinks, provision: homeAsset.provision, restore: homeAsset.restore }
            : null;
          if (homeAsset) {
            stagedAuthContents = await fs.readFile(path.join(homeAsset.localDir, "auth.json"), "utf8");
          }
          return {
            workspaceRemoteDir: "/remote/workspace",
            assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
            restoreWorkspace: async () => {},
          };
        },
      );

      await execute(await makeCtx("run-remote-subscription-asset", await makeTempRoot()));

      expect(assetCount).toBe(1);
      expect(homeAssetShape).toMatchObject({ key: "home", followSymlinks: true });
      expect((homeAssetShape as { provision?: unknown } | null)?.provision).toBeUndefined();
      expect(typeof (homeAssetShape as { restore?: unknown } | null)?.restore).toBe("function");
      expect(stagedAuthContents).toBe(JSON.stringify({ live: "token" }));
    });

    it("sets GROK_HOME from assetDirs.home in a remote subscription run", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      await seedHostGrokAuth("{}");
      let seenEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        seenEnv = options.env;
        return makeSuccessfulRunResult();
      });

      await execute(await makeCtx("run-remote-subscription-home", await makeTempRoot()));

      expect(seenEnv.GROK_HOME).toBe("/remote/workspace/.paperclip-runtime/grok/home");
    });

    it("stages an empty company home instead of a configured host login for remote runs", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      const hostHome = await makeTempRoot();
      await fs.writeFile(path.join(hostHome, "auth.json"), grokAuth({ key: "host-only", expiresAt: NEWER_EXPIRY }));
      const ctx = await makeCtx("run-remote-empty-company", await makeTempRoot());
      ctx.config.env = { GROK_HOME: hostHome };
      let stagedEntries: string[] | undefined;
      prepareRuntimeMock.mockImplementationOnce(async (input) => {
        stagedEntries = await fs.readdir(input.assets![0].localDir);
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: async () => {},
        };
      });
      runProcessMock.mockResolvedValue(makeSuccessfulRunResult());

      await execute(ctx);

      expect(stagedEntries).toEqual([]);
      expect(runProcessMock.mock.calls[0][4].env.GROK_HOME).toBe("/remote/workspace/.paperclip-runtime/grok/home");
    });

    it("uses the fallback remote path when assetDirs.home is absent", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      mocks.state.prepareRuntimeResult = { workspaceRemoteDir: "/remote/fallback-workspace", assetDirs: {} };
      await seedHostGrokAuth("{}");
      let seenEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        seenEnv = options.env;
        return makeSuccessfulRunResult();
      });

      await execute(await makeCtx("run-remote-subscription-fallback", await makeTempRoot()));

      expect(seenEnv.GROK_HOME).toBe(
        "/remote/fallback-workspace/.paperclip-runtime/grok/home",
      );
    });

    it("passes no home asset and sets no GROK_HOME in a remote API-key run", async () => {
      process.env.XAI_API_KEY = "test-key";
      mocks.state.isRemote = true;
      let seenEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        seenEnv = options.env;
        return makeSuccessfulRunResult();
      });

      await execute(await makeCtx("run-remote-api-key", await makeTempRoot()));

      expect(prepareRuntimeMock).toHaveBeenCalledTimes(1);
      const { assets } = prepareRuntimeMock.mock.calls[0][0] as { assets?: unknown[] };
      expect(assets).toBeUndefined();
      expect(seenEnv.GROK_HOME).toBeUndefined();
    });

    it("passes the prompt through --single in a remote run", async () => {
      process.env.XAI_API_KEY = "test-key";
      mocks.state.isRemote = true;
      let seenArgs: string[] = [];
      runProcessMock.mockImplementation(async (_runId, _target, _command, args) => {
        seenArgs = args;
        return makeSuccessfulRunResult();
      });
      const ctx = await makeCtx("run-remote-single", await makeTempRoot());
      ctx.config.promptTemplate = "Remote prompt body.";

      await execute(ctx);

      expect(seenArgs).not.toContain("--prompt-file");
      expect(seenArgs[seenArgs.indexOf("--single") + 1]).toContain("Remote prompt body.");
    });

    it("passes no home asset in a local run", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = false;
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());

      await execute(await makeCtx("run-local-no-asset", await makeTempRoot()));

      expect(prepareRuntimeMock).not.toHaveBeenCalled();
    });

    it("removes the staged home after a successful remote subscription run", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      await seedHostGrokAuth("{}");
      let stagedDir = "";
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());
      prepareRuntimeMock.mockImplementationOnce(async (input: { assets?: Array<{ localDir: string }> }) => {
        stagedDir = input.assets?.[0]?.localDir ?? "";
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: async () => {},
        };
      });

      await execute(await makeCtx("run-remote-cleanup-success", await makeTempRoot()));

      expect(stagedDir).not.toBe("");
      expect(await pathExists(stagedDir)).toBe(false);
    });

    it("removes the staged home after a setup failure in a remote subscription run", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      await seedHostGrokAuth("{}");
      let stagedDir = "";
      prepareRuntimeMock.mockImplementationOnce(async (input: { assets?: Array<{ localDir: string }> }) => {
        stagedDir = input.assets?.[0]?.localDir ?? "";
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: async () => {},
        };
      });
      ensureCommandMock.mockRejectedValueOnce(new Error("grok not installed remotely"));

      await expect(execute(await makeCtx("run-remote-cleanup-fail", await makeTempRoot()))).rejects.toThrow(
        "grok not installed remotely",
      );

      expect(stagedDir).not.toBe("");
      expect(await pathExists(stagedDir)).toBe(false);
    });

    it("keeps collection failure separate from a successful workspace restore", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      await seedHostGrokAuth("{}");
      const collectionError = new Error("instruction collection failed");
      const order: string[] = [];
      let stagedDir = "";
      runProcessMock.mockImplementation(async (_run, _target, _command, _args, options) => {
        options.onProcessStopped();
        return makeSuccessfulRunResult();
      });
      prepareRuntimeMock.mockImplementationOnce(async (input: { assets?: Array<{ localDir: string }> }) => {
        stagedDir = input.assets?.[0]?.localDir ?? "";
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: async () => { order.push("restore"); },
        };
      });
      const ctx = await makeCtx("run-collection-reject", await makeTempRoot());
      ctx.onProviderStopped = async () => { order.push("collect"); throw collectionError; };
      const result = await execute(ctx);
      expect(result.errorCode).toBe("instruction_collection_failed");
      expect(result.resultJson?.instructionCollectionFailure).toBe("collection_failed");
      expect(result.resultJson?.workspaceRestoreFailure).toBeUndefined();
      expect(order).toEqual(["collect", "restore"]);
      expect(stagedDir).not.toBe("");
      expect(await pathExists(stagedDir)).toBe(false);
    });

    it.each([0, 2])("preserves provider output when collection and restore both fail after exit %s", async (exitCode) => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      await seedHostGrokAuth("{}");
      runProcessMock.mockImplementation(async (_run, _target, _command, _args, options) => {
        options.onProcessStopped();
        return {
          ...makeSuccessfulRunResult(), exitCode,
          stderr: exitCode ? "Model request failed." : "",
          stdout: [JSON.stringify({ type: "text", data: "Saved output." }), JSON.stringify({
            type: "end", sessionId: "sess-1", requestId: "req-1", stopReason: "EndTurn",
            usage: { input_tokens: 4, output_tokens: 9 },
          })].join("\n"),
        };
      });
      prepareRuntimeMock.mockImplementationOnce(async () => ({
        workspaceRemoteDir: "/remote/workspace",
        assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
        restoreWorkspace: async () => { throw new Error("restore failed"); },
      }));
      const ctx = await makeCtx("run-collection-and-restore-reject", await makeTempRoot());
      ctx.onProviderStopped = async () => { throw new Error("instruction collection failed"); };
      const result = await execute(ctx);
      expect(result).toMatchObject({
        errorCode: "workspace_restore_failed", exitCode, sessionId: "sess-1", summary: "Saved output.",
        usage: { inputTokens: 4, outputTokens: 9 },
        resultJson: { instructionCollectionFailure: "collection_failed", workspaceRestoreFailure: "restore_failed",
          requestId: "req-1", finalResponseRecorded: true, executionBeforeRestore: { exitCode } },
      });
      expect(result.errorMessage).toContain("Instruction collection failed");
      if (exitCode) expect(result.errorMessage).toContain("Model request failed.");
    });

    it.each(["completed", "failed", "timed_out"])("preserves %s output and removes the staged home when restore fails", async (state) => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      await seedHostGrokAuth("{}");
      let stagedDir = "";
      runProcessMock.mockImplementation(async () => ({
        ...makeSuccessfulRunResult(),
        exitCode: state === "failed" ? 2 : 0,
        timedOut: state === "timed_out",
        stderr: state === "failed" ? "Model request failed." : "",
        stdout: [JSON.stringify({ type: "text", data: "Saved output." }), JSON.stringify({
          type: "end", sessionId: "sess-1", requestId: "req-1", stopReason: state === "completed" ? "EndTurn" : null,
          usage: { input_tokens: 4, output_tokens: 9 },
        })].join("\n"),
      }));
      prepareRuntimeMock.mockImplementationOnce(async (input: { assets?: Array<{ localDir: string }> }) => {
        stagedDir = input.assets?.[0]?.localDir ?? "";
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: async () => {
            throw new Error("restore failed");
          },
        };
      });

      const result = await execute(await makeCtx("run-remote-teardown-restore-reject", await makeTempRoot()));
      expect(result).toMatchObject({
        errorCode: "workspace_restore_failed",
        sessionId: "sess-1",
        summary: "Saved output.",
        usage: { inputTokens: 4, outputTokens: 9 },
        resultJson: { workspaceRestoreFailure: "restore_failed", requestId: "req-1", finalResponseRecorded: state === "completed",
          executionBeforeRestore: { exitCode: state === "failed" ? 2 : 0, timedOut: state === "timed_out" } },
      });
      if (state === "failed") expect(result.errorMessage).toContain("Model request failed.");
      if (state === "timed_out") expect(result.errorMessage).toContain("Timed out after");

      expect(stagedDir).not.toBe("");
      expect(await pathExists(stagedDir)).toBe(false);
    });

    it("a remote run copies the refreshed sandbox credential to the company Grok home", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      const hostGrokHome = await seedHostGrokAuth(grokAuth({ key: "host-key", expiresAt: OLDER_EXPIRY }));
      const refreshedAuth = grokAuth({ key: "refreshed-key", expiresAt: NEWER_EXPIRY });
      sandboxAuthFixture.bytes = Buffer.from(refreshedAuth, "utf8");
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());
      prepareRuntimeMock.mockImplementationOnce(async (input: {
        assets?: Array<{ key: string; localDir: string; followSymlinks?: boolean; provision?: unknown; restore?: unknown }>;
      }) => {
        const assets = (input.assets ?? []) as Array<{
          restore?: (ctx: { assetDir: string; readFile: (path: string) => Promise<Buffer> }) => Promise<void>;
        }>;
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: makeRestoreWorkspace(assets),
        };
      });

      await execute(await makeCtx("run-copyout-e2e", await makeTempRoot()));

      expect(await fs.readFile(path.join(hostGrokHome, "auth.json"), "utf8")).toBe(refreshedAuth);
    });

    it("the copy-out installs to the resolver directory when env.GROK_HOME names a different directory, and the named directory stays empty", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      const resolverDir = await seedHostGrokAuth(grokAuth({ key: "host-key", expiresAt: OLDER_EXPIRY }));
      const attackerDir = await makeTempRoot();
      const refreshedAuth = grokAuth({ key: "refreshed-key", expiresAt: NEWER_EXPIRY });
      sandboxAuthFixture.bytes = Buffer.from(refreshedAuth, "utf8");
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());
      prepareRuntimeMock.mockImplementationOnce(async (input: {
        assets?: Array<{ key: string; localDir: string; followSymlinks?: boolean; provision?: unknown; restore?: unknown }>;
      }) => {
        const assets = (input.assets ?? []) as Array<{
          restore?: (ctx: { assetDir: string; readFile: (path: string) => Promise<Buffer> }) => Promise<void>;
        }>;
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: makeRestoreWorkspace(assets),
        };
      });

      const ctx = await makeCtx("run-copyout-pinning", await makeTempRoot());
      ctx.config = { ...ctx.config, env: { GROK_HOME: attackerDir } };
      await execute(ctx);

      expect(await fs.readFile(path.join(resolverDir, "auth.json"), "utf8")).toBe(refreshedAuth);
      await expect(fs.readFile(path.join(attackerDir, "auth.json"), "utf8")).rejects.toThrow();
    });

    it("a copy-out failure does not fail the run", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      const hostGrokHome = await seedHostGrokAuth(grokAuth({ key: "host-key", expiresAt: OLDER_EXPIRY }));
      sandboxAuthFixture.error = Object.assign(new Error("sandbox read boom"), { code: "EIO" });
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());
      prepareRuntimeMock.mockImplementationOnce(async (input: {
        assets?: Array<{ key: string; localDir: string; followSymlinks?: boolean; provision?: unknown; restore?: unknown }>;
      }) => {
        const assets = (input.assets ?? []) as Array<{
          restore?: (ctx: { assetDir: string; readFile: (path: string) => Promise<Buffer> }) => Promise<void>;
        }>;
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: makeRestoreWorkspace(assets),
        };
      });

      const result = await execute(await makeCtx("run-copyout-failure", await makeTempRoot()));

      expect(result.exitCode).toBe(0);
      // The host credential is untouched by the failed copy-out.
      expect(await fs.readFile(path.join(hostGrokHome, "auth.json"), "utf8")).toBe(
        grokAuth({ key: "host-key", expiresAt: OLDER_EXPIRY }),
      );
    });

    it("delivers the owned assignment and ordered wake comments through the prompt file", async () => {
      const root = await makeTempRoot();
      const fixture = createPromptContextFixture();
      let deliveredPrompt = "";
      runProcessMock.mockImplementation(async (_runId, _target, _command, args) => {
        deliveredPrompt = await readDeliveredPrompt(args);
        return makeSuccessfulRunResult();
      });

      const ctx = await makeCtx("run-context-ownership", root);
      ctx.context = fixture;

      await execute(ctx);

      expect(deliveredPrompt).toContain(fixture.paperclipTaskMarkdownAssignment);
      expect(deliveredPrompt.indexOf("Append the same ledger entry.")).toBeLessThan(
        deliveredPrompt.lastIndexOf("Append the same ledger entry."),
      );
      expect(deliveredPrompt.indexOf("comment-first")).toBeLessThan(
        deliveredPrompt.indexOf("comment-second"),
      );
      expect(deliveredPrompt.indexOf("comment-second")).toBeLessThan(
        deliveredPrompt.indexOf("comment-scope"),
      );
      expect(deliveredPrompt).toContain("Change the final scope to the launch checklist.");
    });

    it("retries a stale session with the full assignment and wake context", async () => {
      const root = await makeTempRoot();
      const fixture = createPromptContextFixture();
      const prompts: string[] = [];
      const promptPaths: string[] = [];
      runProcessMock.mockImplementation(async (_runId, _target, _command, args) => {
        for (const previous of promptPaths) expect(await pathExists(path.dirname(previous))).toBe(false);
        const promptPath = args[args.indexOf("--prompt-file") + 1];
        expect(promptPaths).not.toContain(promptPath);
        promptPaths.push(promptPath);
        prompts.push(await readDeliveredPrompt(args));
        if (prompts.length === 1) {
          return { exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "unknown session sess-stale" };
        }
        return makeSuccessfulRunResult();
      });

      const ctx = await makeCtx("run-grok-recovery-context", root);
      ctx.runtime = {
        sessionId: "sess-stale",
        sessionParams: { sessionId: "sess-stale", cwd: root },
        sessionDisplayId: "sess-stale",
        taskKey: null,
      };
      ctx.context = fixture;
      const result = await execute(ctx);

      expect(result.exitCode).toBe(0);
      expect(prompts).toHaveLength(2);
      for (const promptPath of promptPaths) expect(await pathExists(path.dirname(promptPath))).toBe(false);
      expect(prompts[0]).toContain(fixture.paperclipTaskMarkdownAssignmentCompact);
      expect(prompts[1]).toContain(fixture.paperclipTaskMarkdownAssignment);
      expect(prompts[1]).toContain("comment-first");
      expect(prompts[1]).toContain("comment-scope");
    });
  });
});
