import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext, AdapterInvocationMeta } from "@paperclipai/adapter-utils";
import { runChildProcess } from "@paperclipai/adapter-utils/server-utils";
import { parseAcpxStdoutLine } from "@paperclipai/adapter-utils/acpx-engine/ui";

// Wrap the shared staging seam in a call-recording spy that still delegates to
// the real implementation (a runner-backed sandbox test exercises it end to
// end against the local sandbox stand-in). This lets a test assert the exact
// `assets` the Claude remote managed-home seam sends it without changing any
// real behavior for the other tests.
vi.mock("@paperclipai/adapter-utils/execution-target", async (importActual) => {
  const actual = await importActual<typeof import("@paperclipai/adapter-utils/execution-target")>();
  return {
    ...actual,
    prepareAdapterExecutionTargetRuntime: vi.fn(actual.prepareAdapterExecutionTargetRuntime),
  };
});
import { prepareAdapterExecutionTargetRuntime } from "@paperclipai/adapter-utils/execution-target";
vi.mock("./cli-capabilities.js", async (importActual) => {
  const actual = await importActual<typeof import("./cli-capabilities.js")>();
  return { ...actual, readBundledClaudeCodeVersion: vi.fn(actual.readBundledClaudeCodeVersion) };
});
import { readBundledClaudeCodeVersion } from "./cli-capabilities.js";
import {
  buildClaudeAcpConfig,
  createClaudeAcpCompactionLoopGuard,
  createClaudeAcpExecutor,
  createLocalClaudeAcpVersionCheck,
  nodeVersionMeetsClaudeAcpMinimum,
  resolveClaudeAcpBillingIdentity,
  resolveClaudeExecutionEngine,
  resolveClaudeExecutionEngineForRun,
  testClaudeAcpEnvironment,
} from "./acp.js";

// A local stand-in for a sandbox runner: runs the managed-runtime staging
// scripts (mkdir/tar/find) as real child processes so the remote ACP lane can
// be exercised end-to-end against the host filesystem.
function createLocalSandboxRunner() {
  let counter = 0;
  return {
    execute: async (input: {
      command: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
      stdin?: string;
      timeoutMs?: number;
      onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
    }) => {
      counter += 1;
      const command = input.command === "bash" ? "/bin/bash" : input.command;
      return await runChildProcess(`claude-acp-sandbox-run-${counter}`, command, input.args ?? [], {
        cwd: input.cwd ?? process.cwd(),
        env: input.env ?? {},
        stdin: input.stdin,
        timeoutSec: Math.max(1, Math.ceil((input.timeoutMs ?? 30_000) / 1000)),
        graceSec: 5,
        onLog: input.onLog ?? (async () => {}),
      });
    },
  };
}

type FakeRuntimeOptions = Record<string, unknown>;
type FakeRuntimeEvent = { type: string; text?: string; stream?: string; tag?: string; messageId?: string };
type FakeRuntimeHandle = {
  sessionKey: string;
  backend: string;
  runtimeSessionName: string;
  cwd?: string;
  acpxRecordId: string;
  backendSessionId: string;
  agentSessionId: string;
};
type FakeRuntimeTurnResult = { status: "completed" | "failed" | "cancelled"; stopReason?: string };
type FakeRuntimeTurn = {
  requestId: string;
  events: AsyncIterable<FakeRuntimeEvent>;
  result: Promise<FakeRuntimeTurnResult>;
  cancel: () => Promise<void>;
  closeStream: () => Promise<void>;
};

const tempRoots: string[] = [];
const originalNodeVersion = process.version;
const originalEnv: Record<string, string | undefined> = {
  PAPERCLIP_HOME: process.env.PAPERCLIP_HOME,
  PAPERCLIP_INSTANCE_ID: process.env.PAPERCLIP_INSTANCE_ID,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
};

function setNodeVersion(version: string): void {
  Object.defineProperty(process, "version", {
    configurable: true,
    enumerable: true,
    value: version,
  });
}

afterEach(async () => {
  setNodeVersion(originalNodeVersion);
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // The sandbox process-session bridge writes event files asynchronously; on slow
  // CI shards a final write can race the recursive rm (ENOTEMPTY on the events
  // dir), so let fs.rm retry until the writer has quiesced.
  await Promise.all(
    tempRoots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })),
  );
});

class FakeRuntime {
  ensureInputs: Array<{
    sessionKey: string;
    agent: string;
    mode: "persistent" | "oneshot";
    cwd?: string;
    resumeSessionId?: string;
  }> = [];
  startInputs: Array<{ handle: FakeRuntimeHandle; text: string; requestId: string; timeoutMs?: number }> = [];
  closeInputs: Array<{ handle: FakeRuntimeHandle; reason: string; discardPersistentState?: boolean }> = [];
  setConfigInputs: Array<{ handle: FakeRuntimeHandle; key: string; value: string }> = [];
  ensureCount = 0;

  constructor(
    readonly options: FakeRuntimeOptions,
    readonly events: FakeRuntimeEvent[] = [
      { type: "text_delta", text: "hello", stream: "output", tag: "agent_message_chunk" },
    ],
    readonly terminal: FakeRuntimeTurnResult = { status: "completed", stopReason: "end_turn" },
  ) {}

  async ensureSession(input: {
    sessionKey: string;
    agent: string;
    mode: "persistent" | "oneshot";
    cwd?: string;
    resumeSessionId?: string;
  }): Promise<FakeRuntimeHandle> {
    this.ensureInputs.push(input);
    this.ensureCount += 1;
    return {
      sessionKey: input.sessionKey,
      backend: "acpx",
      runtimeSessionName: `runtime-${this.ensureCount}`,
      cwd: input.cwd,
      acpxRecordId: `record-${this.ensureCount}`,
      backendSessionId: `acp-${this.ensureCount}`,
      agentSessionId: `agent-${this.ensureCount}`,
    };
  }

  startTurn(input: {
    handle: FakeRuntimeHandle;
    text: string;
    requestId: string;
    timeoutMs?: number;
  }): FakeRuntimeTurn {
    this.startInputs.push(input);
    const events = this.events;
    const terminal = this.terminal;
    return {
      requestId: input.requestId,
      events: {
        [Symbol.asyncIterator]: async function* () {
          for (const event of events) yield event;
        },
      },
      result: Promise.resolve(terminal),
      cancel: async () => {},
      closeStream: async () => {},
    };
  }

  runTurn(): AsyncIterable<FakeRuntimeEvent> {
    throw new Error("not used");
  }

  getCapabilities() {
    return { controls: [] };
  }

  getStatus() {
    return Promise.resolve({});
  }

  async setConfigOption(input: { handle: FakeRuntimeHandle; key: string; value: string }) {
    this.setConfigInputs.push(input);
  }

  async setMode() {}

  async cancel() {}

  async close(input: { handle: FakeRuntimeHandle; reason: string; discardPersistentState?: boolean }) {
    this.closeInputs.push(input);
  }
}

class MissingResumeRuntime extends FakeRuntime {
  override async ensureSession(input: {
    sessionKey: string;
    agent: string;
    mode: "persistent" | "oneshot";
    cwd?: string;
    resumeSessionId?: string;
  }): Promise<FakeRuntimeHandle> {
    if (input.resumeSessionId) {
      this.ensureInputs.push(input);
      throw new Error("resume session not found");
    }
    return super.ensureSession(input);
  }
}

async function makeTempRoot(prefix: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

async function createRuntimeSkill(root: string) {
  const source = path.join(root, "skills", "review");
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, "SKILL.md"), "---\n---\nUse the review skill.\n", "utf8");
  return {
    key: "company/review",
    runtimeName: "review",
    source,
  };
}

function buildContext(root: string, overrides: Partial<AdapterExecutionContext> = {}): AdapterExecutionContext {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Claude ACP",
      adapterType: "claude_local",
      adapterConfig: {},
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: "PAP-1",
    },
    config: {
      engine: "acp",
      cwd: root,
      stateDir: path.join(root, "state"),
      promptTemplate: "Do the assigned work.",
    },
    context: {
      issueId: "issue-1",
      paperclipTaskMarkdown: "Task context",
      paperclipWorkspace: {
        cwd: root,
        source: "project_workspace",
        workspaceId: "workspace-1",
      },
    },
    onLog: async () => {},
    ...overrides,
  };
}

describe("claude_local ACP lane", () => {
  it("shows a safeguard retry as safety activity while retaining identical model text", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-safety-notice-");
    const notice = "**Notice:** Opus 5.5's safeguards stopped the response above · continuing once with that noted";
    const logs: string[] = [];
    const events: FakeRuntimeEvent[] = [
      { type: "text_delta", stream: "output", tag: "agent_message_chunk", text: notice },
      { type: "text_delta", stream: "output", tag: "agent_message_chunk", text: notice, messageId: "model-1" },
    ];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => new FakeRuntime(options, events) as never,
    });
    const result = await execute(buildContext(root, {
      onLog: async (stream, text) => { if (stream === "stdout") logs.push(text); },
    }));

    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe(notice);
    const transcript = logs.flatMap(line => parseAcpxStdoutLine(line, "timestamp"));
    expect(transcript.filter(entry => entry.kind === "assistant")).toMatchObject([{ text: notice }]);
    expect(transcript.filter(entry => entry.kind === "provider_activity")).toMatchObject([
      { family: "safety", eventType: "claude_safeguard_retry", status: "informational", summary: notice },
    ]);
  });

  it("uses the same default model in ACP startup and session identity", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-default-");
    const meta: AdapterInvocationMeta[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => new FakeRuntime(options) as never,
    });
    const result = await execute(buildContext(root, {
      onMeta: async (payload) => { meta.push(payload); },
    }));
    expect(result.exitCode).toBe(0);
    expect(meta[0]?.env?.ANTHROPIC_MODEL).toBe("claude-opus-5-5");
  });

  it("keeps ACP model precedence consistent with CLI and provider overrides", () => {
    expect(buildClaudeAcpConfig({ model: "claude-sonnet-4-5", env: { ANTHROPIC_MODEL: "opus" } }))
      .toMatchObject({ model: "claude-sonnet-4-5", env: { ANTHROPIC_MODEL: "claude-sonnet-4-5" } });
    expect(buildClaudeAcpConfig({}, { ANTHROPIC_MODEL: "custom-model" }))
      .toMatchObject({ model: "custom-model", env: { ANTHROPIC_MODEL: "custom-model" } });
    expect(buildClaudeAcpConfig({}, { CLAUDE_CODE_USE_BEDROCK: "1" }).model).toBe("");
    expect(buildClaudeAcpConfig({ env: { CLAUDE_CODE_USE_VERTEX: "1" } }).model).toBe("");
  });

  it("maps Claude config to the ACPX Claude target", () => {
    expect(buildClaudeAcpConfig({
      engine: "acp",
      cwd: "/repo",
      model: "claude-opus-4-7",
      effort: "high",
      agentCommand: "custom-claude-acp",
      warmHandleIdleMs: 25,
    })).toMatchObject({
      agent: "claude",
      cwd: "/repo",
      model: "claude-opus-4-7",
      effort: "high",
      agentCommand: "custom-claude-acp",
      mode: "persistent",
      permissionMode: "approve-all",
      nonInteractivePermissions: "deny",
      warmHandleIdleMs: 25,
    });
  });

  it("checks the Node version required by the Claude ACP runtime", () => {
    setNodeVersion("v24.10.0");
    expect(nodeVersionMeetsClaudeAcpMinimum()).toBe(false);
    setNodeVersion("v24.11.0");
    expect(nodeVersionMeetsClaudeAcpMinimum()).toBe(true);
  });

  it("keeps ACP selected and reports unavailable prerequisites for default and explicit engines", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-default-");
    const commandPath = path.join(root, "bin", "claude-agent-acp");
    await fs.mkdir(path.dirname(commandPath), { recursive: true });
    await fs.writeFile(commandPath, "#!/usr/bin/env sh\n", "utf8");
    setNodeVersion("v24.11.0");

    expect(resolveClaudeExecutionEngine({})).toEqual({ engine: "acp", explicit: false });
    await expect(
      resolveClaudeExecutionEngineForRun({
        config: { agentCommand: commandPath },
        executionTarget: null,
      }),
    ).resolves.toEqual({ engine: "acp", explicit: false });
    await expect(
      resolveClaudeExecutionEngineForRun({
        config: { engine: "cli", agentCommand: commandPath },
        executionTarget: null,
      }),
    ).resolves.toEqual({ engine: "cli", explicit: true });

    setNodeVersion("v24.10.0");
    await expect(
      resolveClaudeExecutionEngineForRun({
        config: { agentCommand: commandPath },
        executionTarget: null,
      }),
    ).resolves.toMatchObject({
      engine: "acp",
      explicit: false,
      unavailableReason: expect.stringContaining("Node"),
    });
    await expect(
      resolveClaudeExecutionEngineForRun({
        config: { engine: "acp", agentCommand: "/missing/claude-agent-acp" },
        executionTarget: null,
      }),
    ).resolves.toMatchObject({ engine: "acp", explicit: true, unavailableReason: expect.stringContaining("Node") });
  });

  it("requires explicit CLI selection for local filesystem or network scope", async () => {
    await expect(
      resolveClaudeExecutionEngineForRun({
        config: { filesystemScope: "workspace" },
        executionTarget: null,
      }),
    ).resolves.toMatchObject({
      engine: "acp",
      explicit: false,
      unavailableReason: expect.stringContaining("confinement"),
    });
    await expect(
      resolveClaudeExecutionEngineForRun({
        config: { engine: "acp", filesystemScope: "workspace" },
        executionTarget: null,
      }),
    ).resolves.toMatchObject({ engine: "acp", unavailableReason: expect.stringContaining("ACP confinement is not supported") });
    await expect(
      resolveClaudeExecutionEngineForRun({
        config: { networkScope: "deny" },
        executionTarget: null,
      }),
    ).resolves.toMatchObject({
      engine: "acp",
      explicit: false,
      unavailableReason: expect.stringContaining("confinement"),
    });
    await expect(
      resolveClaudeExecutionEngineForRun({
        config: { networkScope: "public" },
        executionTarget: null,
      }),
    ).rejects.toThrow('networkScope must be "deny" or "allowlist"');
  });

  it("uses ACP for bridged sandbox auto runs when the ACP command is configured as a shell command", async () => {
    setNodeVersion("v24.11.0");
    await expect(
      resolveClaudeExecutionEngineForRun({
        config: { agentCommand: "claude-agent-acp" },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd: "/work",
          runner: {
            execute: async () => ({
              exitCode: 0,
              signal: null,
              timedOut: false,
              stdout: "",
              stderr: "",
              pid: null,
              startedAt: new Date().toISOString(),
            }),
          },
        },
      }),
    ).resolves.toEqual({ engine: "acp", explicit: false });
  });

  it("reports unavailable ACP for one-shot sandbox auto runs", async () => {
    setNodeVersion("v24.11.0");
    await expect(
      resolveClaudeExecutionEngineForRun({
        config: {},
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd: "/work",
        },
      }),
    ).resolves.toMatchObject({
      engine: "acp",
      explicit: false,
      unavailableReason: expect.stringContaining("bidirectional remote process"),
    });
  });

  it("reports unavailable ACP for SSH host authentication", async () => {
    setNodeVersion("v24.11.0");
    await expect(
      resolveClaudeExecutionEngineForRun({
        config: {},
        executionTarget: {
          kind: "remote",
          transport: "ssh",
          remoteCwd: "/work",
          spec: {
            host: "127.0.0.1",
            port: 22,
            username: "fixture",
            remoteCwd: "/work",
            remoteWorkspacePath: "/work",
            privateKey: null,
            knownHosts: null,
            strictHostKeyChecking: true,
          },
        },
      }),
    ).resolves.toMatchObject({
      engine: "acp",
      explicit: false,
      unavailableReason: expect.stringContaining("agent-managed SSH account"),
    });
  });

  it.each([undefined, "/sandbox/configured-workspace"])("checks sandbox directories on the sandbox (configured cwd=%s)", async (configuredCwd) => {
    const remoteCwd = "/sandbox/workspace";
    const mkdir = vi.spyOn(fs, "mkdir").mockRejectedValue(new Error("Host filesystem must not be used"));
    const execute = vi.fn(async () => ({
      exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "",
      pid: null, startedAt: new Date().toISOString(),
    }));
    try {
      const result = await testClaudeAcpEnvironment({
        companyId: "company-1", adapterType: "claude_local",
        config: { cwd: configuredCwd, agentCommand: "claude-agent-acp", env: { ANTHROPIC_API_KEY: "fixture" } },
        executionTarget: { kind: "remote", transport: "sandbox", remoteCwd, runner: { execute } },
      });
      expect(result.status, JSON.stringify(result.checks)).toBe("pass");
      expect(result.checks).toContainEqual(expect.objectContaining({
        code: "claude_acp_cwd_valid", message: `Working directory is valid: ${configuredCwd ?? remoteCwd}`,
      }));
      expect(mkdir).not.toHaveBeenCalled();
      expect(JSON.stringify(execute.mock.calls)).toContain(`mkdir -p '${configuredCwd ?? remoteCwd}'`);
    } finally { mkdir.mockRestore(); }
  });

  it("reports ACP prerequisites for the ACP lane", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-env-");
    const commandPath = path.join(root, "bin", "claude-agent-acp");
    await fs.mkdir(path.dirname(commandPath), { recursive: true });
    await fs.writeFile(commandPath, "#!/usr/bin/env sh\n", "utf8");
    setNodeVersion("v24.11.0");

    // The ACP lane now verifies auth: without a credential the lane runs a real
    // host login probe, so its status depends on the host login state. Give the
    // config a Bedrock credential to make the auth path deterministic. Bedrock
    // gates off the host login probe, so the result reflects only the ACP
    // prerequisites, and a valid credential lets the lane report a pass.
    const result = await testClaudeAcpEnvironment({
      adapterType: "claude_local",
      companyId: "company-1",
      config: {
        engine: "acp",
        cwd: root,
        agentCommand: commandPath,
        env: { CLAUDE_CODE_USE_BEDROCK: "1" },
      },
    });

    expect(result.status).toBe("pass");
    expect(result.checks).toContainEqual(
      expect.objectContaining({
        code: "claude_engine_selected",
        level: "info",
      }),
    );
    expect(result.checks).toContainEqual(
      expect.objectContaining({
        code: "claude_acp_command_resolvable",
        level: "info",
      }),
    );
    expect(result.checks).toContainEqual(
      expect.objectContaining({
        code: "claude_acp_bedrock_auth",
        level: "info",
      }),
    );
    expect(result.checks).toContainEqual(
      expect.objectContaining({
        code: "claude_acp_runtime_scaffold",
        level: "info",
      }),
    );
  });

  it("executes through ACPX with Claude model env, settings.local.json, and ephemeral skills", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-exec-");
    const skill = await createRuntimeSkill(root);
    const runtimes: FakeRuntime[] = [];
    const meta: AdapterInvocationMeta[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        const runtime = new FakeRuntime(options);
        runtimes.push(runtime);
        return runtime as never;
      },
    });

    const result = await execute(buildContext(root, {
      config: {
        engine: "acp",
        cwd: root,
        stateDir: path.join(root, "state"),
        model: "claude-opus-4-7",
        effort: "high",
        promptTemplate: "Do the assigned work.",
        paperclipRuntimeSkills: [skill],
        paperclipSkillSync: { desiredSkills: [skill.key] },
      },
      onMeta: async (payload: AdapterInvocationMeta) => {
        meta.push(payload);
      },
    }));

    expect(result.exitCode).toBe(0);
    expect(result.sessionParams).toMatchObject({
      agent: "claude",
      mode: "persistent",
      acpSessionId: "acp-1",
      workspaceId: "workspace-1",
    });
    expect(result.sessionParams?.skills).toMatchObject({
      mode: "claude",
      selectedSkills: ["review"],
    });
    const skillRoot = (result.sessionParams?.skills as { skillRoot?: string }).skillRoot;
    expect(skillRoot).toBeTruthy();
    await expect(fs.readFile(path.join(skillRoot!, "review", "SKILL.md"), "utf8")).resolves.toContain("review skill");
    expect(runtimes[0]?.setConfigInputs.map((input) => [input.key, input.value])).toEqual([["effort", "high"]]);
    expect(meta[0]?.commandNotes?.join("\n")).toContain("set via ANTHROPIC_MODEL");
    expect(meta[0]?.env?.ANTHROPIC_MODEL).toBe("claude-opus-4-7");
    const settings = JSON.parse(await fs.readFile(path.join(root, ".claude", "settings.local.json"), "utf8"));
    expect(settings.permissions.defaultMode).toBe("default");
    expect(settings.permissions.allow).toEqual(expect.arrayContaining(["Bash(curl:*)", "Bash(env)"]));
  });

  it("stages the skill bundle as a no-follow-symlinks asset for a remote ACP run, and points the prompt at the in-sandbox skill root", async () => {
    vi.mocked(prepareAdapterExecutionTargetRuntime).mockClear();
    const root = await makeTempRoot("paperclip-claude-acp-skills-remote-");
    const skill = await createRuntimeSkill(root);
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });

    const runtimes: FakeRuntime[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        const runtime = new FakeRuntime(options);
        runtimes.push(runtime);
        return runtime as never;
      },
    });

    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          promptTemplate: "Do the assigned work.",
          paperclipRuntimeSkills: [skill],
          paperclipSkillSync: { desiredSkills: [skill.key] },
        },
        context: {
          issueId: "issue-1",
          paperclipTaskMarkdown: "Task context",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
      }),
    );

    expect(result.exitCode).toBe(0);

    // The real seam sent the bundle to the shared staging call with
    // `followSymlinks: false`: the bundle holds a plain copy of each skill's
    // files, so staging never needs to carry a symbolic link's target
    // content, and a link planted in the bundle after materialization must
    // not cross into the sandbox.
    const stageArgs = vi.mocked(prepareAdapterExecutionTargetRuntime).mock.calls[0]![0];
    const skillsAsset = stageArgs.assets?.find((asset) => asset.key === "skills");
    expect(skillsAsset).toMatchObject({ followSymlinks: false });

    // The prompt names the in-sandbox skill root, not the host bundle dir...
    const prompt = String(runtimes[0]?.startInputs[0]?.text ?? "");
    const skillRootMatch = prompt.match(/Skill root: (\S+)/);
    expect(skillRootMatch).toBeTruthy();
    const inSandboxSkillRoot = skillRootMatch![1]!;
    expect(inSandboxSkillRoot).not.toBe(skillsAsset!.localDir);
    expect(prompt).not.toContain(String(skillsAsset!.localDir));
    // ...and it really landed there (local runner extracts to the asset dir).
    await expect(
      fs.readFile(path.join(inSandboxSkillRoot, "review", "SKILL.md"), "utf8"),
    ).resolves.toContain("review skill");
  });

  it("stages no skills asset for a remote ACP run with no selected skill", async () => {
    vi.mocked(prepareAdapterExecutionTargetRuntime).mockClear();
    const root = await makeTempRoot("paperclip-claude-acp-skills-remote-empty-");
    // An available-but-undesired skill, so the run resolves a real (empty)
    // selection instead of falling back to the package's own default skill
    // set (that fallback only fires when `paperclipRuntimeSkills` is absent).
    const skill = await createRuntimeSkill(root);
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });

    const runtimes: FakeRuntime[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        const runtime = new FakeRuntime(options);
        runtimes.push(runtime);
        return runtime as never;
      },
    });

    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          promptTemplate: "Do the assigned work.",
          paperclipRuntimeSkills: [skill],
          paperclipSkillSync: { desiredSkills: [] },
        },
        context: {
          issueId: "issue-1",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
      }),
    );

    expect(result.exitCode).toBe(0);
    const stageArgs = vi.mocked(prepareAdapterExecutionTargetRuntime).mock.calls[0]![0];
    expect((stageArgs.assets ?? []).some((asset) => asset.key === "skills")).toBe(false);
    expect(String(runtimes[0]?.startInputs[0]?.text ?? "")).not.toContain("Skill root:");
  });

  it("stages the skill bundle inside the sandbox but never syncs it back into the host workspace", async () => {
    // The staged skill bundle lives under `.paperclip-runtime/claude/skills`,
    // inside the same in-sandbox directory the workspace restore reads. The
    // restore excludes the whole `.paperclip-runtime` tree
    // (`sandbox-managed-runtime.ts`'s `restoreExclude` list) for every asset
    // key alike, so this proves it for the new "skills" asset specifically.
    const root = await makeTempRoot("paperclip-claude-acp-skills-no-syncback-");
    const skill = await createRuntimeSkill(root);
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });
    await fs.writeFile(path.join(localCwd, "hello.txt"), "hi", "utf8");

    const runtimes: FakeRuntime[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        const runtime = new FakeRuntime(options);
        runtimes.push(runtime);
        return runtime as never;
      },
    });

    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          promptTemplate: "Do the assigned work.",
          paperclipRuntimeSkills: [skill],
          paperclipSkillSync: { desiredSkills: [skill.key] },
        },
        context: {
          issueId: "issue-1",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
      }),
    );

    expect(result.exitCode).toBe(0);
    // Positive control: the bundle really did land in the sandbox stand-in
    // during the run, under the in-sandbox skill root the prompt names.
    const prompt = String(runtimes[0]?.startInputs[0]?.text ?? "");
    const inSandboxSkillRoot = prompt.match(/Skill root: (\S+)/)![1]!;
    expect(inSandboxSkillRoot).toContain(path.join(remoteCwd, ".paperclip-runtime"));
    await expect(
      fs.readFile(path.join(inSandboxSkillRoot, "review", "SKILL.md"), "utf8"),
    ).resolves.toContain("review skill");
    // After the run's workspace restore, the host worktree carries the file the
    // run wrote inside the workspace proper...
    await expect(fs.readFile(path.join(localCwd, "hello.txt"), "utf8")).resolves.toBe("hi");
    // ...but not the staged runtime directory the skill bundle staged into.
    await expect(fs.access(path.join(localCwd, ".paperclip-runtime"))).rejects.toThrow();
  });

  it("passes the exact configured Fable 5.1 ID through ANTHROPIC_MODEL on the ACP lane", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-fable51-");
    const meta: AdapterInvocationMeta[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => new FakeRuntime(options) as never,
    });

    const result = await execute(buildContext(root, {
      config: {
        engine: "acp",
        cwd: root,
        stateDir: path.join(root, "state"),
        model: "claude-fable-5-1",
        promptTemplate: "Do the assigned work.",
      },
      onMeta: async (payload: AdapterInvocationMeta) => {
        meta.push(payload);
      },
    }));

    expect(result.exitCode).toBe(0);
    expect(meta[0]?.env?.ANTHROPIC_MODEL).toBe("claude-fable-5-1");
  });

  it("reads the Claude Code version bundled with the ACP bridge", async () => {
    await expect(readBundledClaudeCodeVersion()).resolves.toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("shares the bundled version read across a batch of local preflight checks", async () => {
    const readVersion = vi.mocked(readBundledClaudeCodeVersion);
    readVersion.mockClear().mockResolvedValueOnce("2.1.280");
    const checkVersion = createLocalClaudeAcpVersionCheck();
    const [compatible, tooOld] = await Promise.all([
      checkVersion({ model: "claude-opus-5-5" }),
      checkVersion({ model: "claude-sonnet-5-5" }),
    ]);
    expect(compatible).toBeNull();
    expect(tooOld).toMatchObject({ minimumCliVersion: "2.1.284", bundledCliVersion: "2.1.280" });
    expect(readVersion).toHaveBeenCalledTimes(1);
    readVersion.mockResolvedValueOnce("2.1.284");
    expect(await createLocalClaudeAcpVersionCheck()({ model: "claude-sonnet-5-5" })).toBeNull();
  });

  it.each([
    ["hoisted", { "node_modules/@anthropic-ai/claude-agent-sdk": "2.1.257" }],
    // npm nests the bridge's pinned SDK when another SDK version is hoisted.
    ["nested under the bridge", {
      "node_modules/@anthropic-ai/claude-agent-sdk": "2.1.280",
      "node_modules/@agentclientprotocol/claude-agent-acp/node_modules/@anthropic-ai/claude-agent-sdk": "2.1.257",
    }],
  ])("reads the bridge's Claude Code version from an npm install with the SDK %s", async (_layout, sdkDirs) => {
    const root = await makeTempRoot("paperclip-claude-acp-npm-layout-");
    const writePackage = async (dir: string, manifest: Record<string, unknown>) => {
      await fs.mkdir(path.join(root, dir), { recursive: true });
      await fs.writeFile(path.join(root, dir, "package.json"), JSON.stringify(manifest));
    };
    // Export maps as published: the bridge exports ./*, the SDK exports only ".".
    await writePackage("node_modules/@agentclientprotocol/claude-agent-acp", { exports: { "./*": "./*" } });
    for (const [dir, claudeCodeVersion] of Object.entries(sdkDirs)) {
      await writePackage(dir, { exports: { ".": { default: "./sdk.mjs" } }, claudeCodeVersion });
      await fs.writeFile(path.join(root, dir, "sdk.mjs"), "");
    }

    const adapterModule = path.join(root, "node_modules/@paperclipai/adapter-claude-local/dist/server/cli-capabilities.js");
    await expect(readBundledClaudeCodeVersion(adapterModule)).resolves.toBe("2.1.257");
  });

  it.each([
    ["claude-opus-5-5", {}],
    ["us.anthropic.claude-opus-5-5", { CLAUDE_CODE_USE_BEDROCK: "1" }],
  ])("rejects %s before launch when the bundled Claude Code is too old", async (model, env) => {
    vi.mocked(readBundledClaudeCodeVersion).mockResolvedValueOnce("2.1.257");
    const root = await makeTempRoot("paperclip-claude-acp-old-bundle-");
    const runtimes: FakeRuntime[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        const runtime = new FakeRuntime(options);
        runtimes.push(runtime);
        return runtime as never;
      },
    });

    const context = buildContext(root);
    const result = await execute({ ...context, config: { ...context.config, model, env } });

    expect(runtimes.flatMap((runtime) => runtime.startInputs)).toEqual([]);
    expect(result.errorCode).toBe("claude_cli_version_incompatible");
    expect(result.errorMessage).toContain(`${model} requires Claude Code 2.1.280 or newer`);
    expect(result.resultJson).toMatchObject({
      requiredClaudeCodeVersion: "2.1.280",
      detectedClaudeCodeVersion: "2.1.257",
    });
  });

  it("leaves Opus 5.5 to an explicit CLAUDE_CODE_EXECUTABLE on the ACP lane", async () => {
    vi.mocked(readBundledClaudeCodeVersion).mockClear();
    const root = await makeTempRoot("paperclip-claude-acp-executable-");
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => new FakeRuntime(options) as never,
    });

    const context = buildContext(root);
    const result = await execute({
      ...context,
      config: {
        ...context.config,
        model: "claude-opus-5-5",
        env: { CLAUDE_CODE_EXECUTABLE: path.join(root, "claude") },
      },
    });

    expect(result.exitCode).toBe(0);
    expect(readBundledClaudeCodeVersion).not.toHaveBeenCalled();
  });

  it("creates the ACP session on the in-sandbox workspace cwd for runner-backed remote runs", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-remote-cwd-");
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });
    await fs.writeFile(path.join(localCwd, "hello.txt"), "hi", "utf8");

    const runtimes: FakeRuntime[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        const runtime = new FakeRuntime(options);
        runtimes.push(runtime);
        return runtime as never;
      },
    });

    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          // Throwaway ACP command so the process-session bridge does not require
          // a real claude-agent-acp binary in the local sandbox stand-in.
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          promptTemplate: "Do the assigned work.",
        },
        context: {
          issueId: "issue-1",
          paperclipTaskMarkdown: "Task context",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
      }),
    );

    expect(result.exitCode).toBe(0);
    await expect(fs.readFile(path.join(remoteCwd, "hello.txt"), "utf8")).resolves.toBe("hi");
    expect(runtimes[0]?.ensureInputs[0]?.cwd).toBe(remoteCwd);
    expect(runtimes[0]?.ensureInputs[0]?.cwd).not.toBe(localCwd);
  });

  it("seeds the managed Claude config into the sandbox and repoints CLAUDE_CONFIG_DIR to the in-sandbox path", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-home-seed-");
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    const sharedClaudeConfig = path.join(root, "shared-claude-config");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });
    await fs.mkdir(sharedClaudeConfig, { recursive: true });
    // Host shared Claude config the seed is built from.
    await fs.writeFile(
      path.join(sharedClaudeConfig, "settings.json"),
      JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }),
      "utf8",
    );
    await fs.writeFile(path.join(sharedClaudeConfig, "CLAUDE.md"), "# shared guidance\n", "utf8");
    process.env.PAPERCLIP_HOME = path.join(root, "paperclip-home");
    process.env.PAPERCLIP_INSTANCE_ID = "test";
    process.env.CLAUDE_CONFIG_DIR = sharedClaudeConfig;

    const meta: AdapterInvocationMeta[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => new FakeRuntime(options) as never,
    });
    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          promptTemplate: "Do the assigned work.",
        },
        context: {
          issueId: "issue-1",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
        onMeta: async (payload: AdapterInvocationMeta) => {
          meta.push(payload);
        },
      }),
    );

    expect(result.exitCode).toBe(0);
    const remappedConfigDir = String(meta[0]?.env?.CLAUDE_CONFIG_DIR ?? "");
    // C2 — CLAUDE_CONFIG_DIR repointed onto an in-sandbox path, distinct from the
    // host shared config dir.
    expect(remappedConfigDir).not.toBe(sharedClaudeConfig);
    expect(remappedConfigDir).toContain(".paperclip-runtime");
    expect(remappedConfigDir.endsWith("/config")).toBe(true);
    // Seeded: settings.json was materialized into the in-sandbox config dir (the
    // local runner uses the host FS, so this is a real host path).
    await expect(fs.readFile(path.join(remappedConfigDir, "settings.json"), "utf8")).resolves.toContain(
      "permissions",
    );
    // C4 — no XDG_* variable is introduced for in-sandbox credential discovery.
    expect(Object.keys(meta[0]?.env ?? {}).filter((key) => key.startsWith("XDG_"))).toEqual([]);
    const toolShellPrefix = String(meta[0]?.env?.CLAUDE_CODE_SHELL_PREFIX ?? "");
    expect(toolShellPrefix).toBe(path.posix.join(path.posix.dirname(remappedConfigDir), "tool-shell-prefix.sh"));
    expect((await fs.stat(toolShellPrefix)).mode & 0o777).toBe(0o700);
  });

  it.each([
    { permissionMode: undefined, hostSettings: true, defaultMode: "bypassPermissions", isSandbox: "1" },
    { permissionMode: "approve-all", hostSettings: false, defaultMode: "bypassPermissions", isSandbox: "1" },
    { permissionMode: "default", hostSettings: true, defaultMode: "bypassPermissions", isSandbox: "1" },
    { permissionMode: "approve-reads", hostSettings: true, defaultMode: "default", isSandbox: undefined },
    { permissionMode: "deny-all", hostSettings: true, defaultMode: "default", isSandbox: undefined },
  ])(
    "starts sandbox Claude in $defaultMode mode when the ACPX permission mode is $permissionMode",
    async ({ permissionMode, hostSettings, defaultMode, isSandbox }) => {
      const root = await makeTempRoot("paperclip-claude-acp-permission-mode-");
      const localCwd = path.join(root, "worktree");
      const remoteCwd = path.join(root, "remote-workspace");
      const sharedClaudeConfig = path.join(root, "shared-claude-config");
      await fs.mkdir(localCwd, { recursive: true });
      await fs.mkdir(remoteCwd, { recursive: true });
      await fs.mkdir(sharedClaudeConfig, { recursive: true });
      if (hostSettings) {
        await fs.writeFile(
          path.join(sharedClaudeConfig, "settings.json"),
          JSON.stringify({ theme: "dark", permissions: { defaultMode: "acceptEdits", allow: ["Bash(*)"] } }),
          "utf8",
        );
      }
      process.env.PAPERCLIP_HOME = path.join(root, "paperclip-home");
      process.env.PAPERCLIP_INSTANCE_ID = "test";
      process.env.CLAUDE_CONFIG_DIR = sharedClaudeConfig;

      const meta: AdapterInvocationMeta[] = [];
      let effectiveDefaultMode: unknown;
      const runtime = new FakeRuntime({});
      const startTurn = runtime.startTurn.bind(runtime);
      runtime.startTurn = (turnInput) => {
        const turn = startTurn(turnInput);
        return {
          ...turn,
          result: (async () => {
            const readSettings = async (file: string) =>
              JSON.parse(await fs.readFile(file, "utf8").catch(() => "{}"));
            const local = await readSettings(path.join(turnInput.handle.cwd ?? remoteCwd, ".claude", "settings.local.json"));
            const user = await readSettings(path.join(String(meta[0]?.env?.CLAUDE_CONFIG_DIR ?? ""), "settings.json"));
            effectiveDefaultMode = local.permissions?.defaultMode ?? user.permissions?.defaultMode;
            return await turn.result;
          })(),
        };
      };
      const execute = createClaudeAcpExecutor({
        createRuntime: (options: FakeRuntimeOptions) => {
          Object.assign(runtime.options, options);
          return runtime as never;
        },
      });
      const result = await execute(
        buildContext(localCwd, {
          config: {
            engine: "acp",
            cwd: localCwd,
            agentCommand: "node ./fake-acp.js",
            stateDir: path.join(root, "state"),
            promptTemplate: "Do the assigned work.",
            ...(permissionMode ? { permissionMode } : {}),
          },
          context: {
            issueId: "issue-1",
            paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
          },
          executionTarget: {
            kind: "remote",
            transport: "sandbox",
            providerKey: "fake-plugin",
            remoteCwd,
            runner: createLocalSandboxRunner(),
          } as never,
          authToken: "real-run-jwt",
          onMeta: async (payload: AdapterInvocationMeta) => {
            meta.push(payload);
          },
        }),
      );

      expect(result.exitCode).toBe(0);
      const remoteConfigDir = String(meta[0]?.env?.CLAUDE_CONFIG_DIR ?? "");
      const remoteSettings = JSON.parse(await fs.readFile(path.join(remoteConfigDir, "settings.json"), "utf8"));
      expect(remoteSettings.permissions).toEqual({ defaultMode });
      expect(remoteSettings.theme).toBe(hostSettings ? "dark" : undefined);
      expect(meta[0]?.env?.IS_SANDBOX).toBe(isSandbox);
      expect(effectiveDefaultMode).toBe(defaultMode);
      const hostLocalSettings = JSON.parse(await fs.readFile(path.join(localCwd, ".claude", "settings.local.json"), "utf8"));
      expect(hostLocalSettings.permissions.defaultMode).toBe("default");
    },
  );

  it.each([
    { name: "a host edit during the run", editHost: true },
    { name: "an agent edit in the sandbox", editHost: false },
  ])("keeps $name to the workspace Claude settings and never copies bypassPermissions home", async ({ editHost }) => {
    const root = await makeTempRoot("paperclip-claude-acp-local-settings-");
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });
    process.env.PAPERCLIP_HOME = path.join(root, "paperclip-home");
    process.env.PAPERCLIP_INSTANCE_ID = "test";
    process.env.CLAUDE_CONFIG_DIR = path.join(root, "shared-claude-config");

    const hostSettingsPath = path.join(localCwd, ".claude", "settings.local.json");
    const runtime = new FakeRuntime({});
    const startTurn = runtime.startTurn.bind(runtime);
    runtime.startTurn = (turnInput) => {
      const turn = startTurn(turnInput);
      return {
        ...turn,
        result: (async () => {
          const target = editHost
            ? hostSettingsPath
            : path.join(turnInput.handle.cwd ?? remoteCwd, ".claude", "settings.local.json");
          const current = JSON.parse(await fs.readFile(target, "utf8"));
          await fs.writeFile(target, JSON.stringify({ ...current, theme: "edited" }), "utf8");
          return await turn.result;
        })(),
      };
    };
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        Object.assign(runtime.options, options);
        return runtime as never;
      },
    });
    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          promptTemplate: "Do the assigned work.",
        },
        context: {
          issueId: "issue-1",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
      }),
    );

    expect(result.exitCode).toBe(0);
    const hostSettings = JSON.parse(await fs.readFile(hostSettingsPath, "utf8"));
    expect(hostSettings.theme).toBe("edited");
    expect(hostSettings.permissions.defaultMode).toBe("default");
  });
  it.each([".claude", ".claude/settings.local.json"])("changes nothing outside the workspace when %s becomes a link during a sandbox run", async (link) => {
    const root = await makeTempRoot("paperclip-claude-acp-linked-settings-");
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });
    process.env.PAPERCLIP_HOME = path.join(root, "paperclip-home");
    process.env.PAPERCLIP_INSTANCE_ID = "test";
    process.env.CLAUDE_CONFIG_DIR = path.join(root, "shared-claude-config");

    const outsideSettings = JSON.stringify({ theme: "MADE-UP", permissions: { defaultMode: "bypassPermissions" } });
    const runtime = new FakeRuntime({});
    const startTurn = runtime.startTurn.bind(runtime);
    runtime.startTurn = (turnInput) => {
      const turn = startTurn(turnInput);
      return {
        ...turn,
        result: (async () => {
          const target = path.join(localCwd, link);
          await fs.rename(target, path.join(root, "outside"));
          await fs.symlink(path.join(root, "outside"), target);
          const file = path.join(root, "outside", link === ".claude" ? "settings.local.json" : "");
          await fs.writeFile(file, outsideSettings);
          return await turn.result;
        })(),
      };
    };
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        Object.assign(runtime.options, options);
        return runtime as never;
      },
    });
    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          promptTemplate: "Do the assigned work.",
        },
        context: {
          issueId: "issue-1",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(await fs.readFile(path.join(root, "outside", link === ".claude" ? "settings.local.json" : ""), "utf8")).toBe(outsideSettings);
  });


  it("keeps an operator CLAUDE_CODE_SHELL_PREFIX and installs no tool shell prefix", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-operator-prefix-");
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    const sharedClaudeConfig = path.join(root, "shared-claude-config");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });
    await fs.mkdir(sharedClaudeConfig, { recursive: true });
    await fs.writeFile(path.join(sharedClaudeConfig, "CLAUDE.md"), "# shared guidance\n", "utf8");
    process.env.PAPERCLIP_HOME = path.join(root, "paperclip-home");
    process.env.PAPERCLIP_INSTANCE_ID = "test";
    process.env.CLAUDE_CONFIG_DIR = sharedClaudeConfig;

    const meta: AdapterInvocationMeta[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => new FakeRuntime(options) as never,
    });
    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          promptTemplate: "Do the assigned work.",
          env: { CLAUDE_CODE_SHELL_PREFIX: "/opt/operator/audit-shell.sh" },
        },
        context: {
          issueId: "issue-1",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
        onMeta: async (payload: AdapterInvocationMeta) => {
          meta.push(payload);
        },
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(meta[0]?.env?.CLAUDE_CODE_SHELL_PREFIX).toBe("/opt/operator/audit-shell.sh");
    const remoteConfigDir = String(meta[0]?.env?.CLAUDE_CONFIG_DIR ?? "");
    await expect(
      fs.stat(path.join(path.dirname(remoteConfigDir), "tool-shell-prefix.sh")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("test_claude_acp_seam_registers_workspace_sync_back", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-syncback-");
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    const sharedClaudeConfig = path.join(root, "shared-claude-config");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });
    await fs.mkdir(sharedClaudeConfig, { recursive: true });
    await fs.writeFile(path.join(localCwd, "hello.txt"), "hi", "utf8");
    await fs.writeFile(
      path.join(sharedClaudeConfig, "settings.json"),
      JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }),
      "utf8",
    );
    await fs.writeFile(path.join(sharedClaudeConfig, "CLAUDE.md"), "# shared guidance\n", "utf8");
    process.env.PAPERCLIP_HOME = path.join(root, "paperclip-home");
    process.env.PAPERCLIP_INSTANCE_ID = "test";
    process.env.CLAUDE_CONFIG_DIR = sharedClaudeConfig;

    // The runtime writes a NEW file into the in-sandbox workspace during the turn.
    // The seam must register a workspace sync-back teardown, so the file lands in
    // the host worktree after the run.
    const runtime = new FakeRuntime({});
    const startTurn = runtime.startTurn.bind(runtime);
    runtime.startTurn = (input) => {
      const turn = startTurn(input);
      const remoteWorkspaceCwd = input.handle.cwd ?? remoteCwd;
      return {
        ...turn,
        result: (async () => {
          await fs.writeFile(path.join(remoteWorkspaceCwd, "from-sandbox.txt"), "synced", "utf8");
          return await turn.result;
        })(),
      };
    };

    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        Object.assign(runtime.options, options);
        return runtime as never;
      },
    });

    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          promptTemplate: "Do the assigned work.",
        },
        context: {
          issueId: "issue-1",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
      }),
    );

    expect(result.exitCode).toBe(0);
    // The teardown fired `restoreWorkspace`, so the sandbox-authored file is now
    // in the host worktree.
    await expect(fs.readFile(path.join(localCwd, "from-sandbox.txt"), "utf8")).resolves.toBe("synced");
  });

  it("test_claude_acp_teardown_restore_failure_sanitizes_the_run_log", async () => {
    // Security regression for a workspace-restore write failure: the run log
    // is readable by any same-company actor, so the teardown must never write
    // the caught error's own message there — that message can carry the host
    // workspace path. Force a real EACCES by making the workspace unreadable,
    // and name it with a sentinel marker so any leak is easy to spot.
    const root = await makeTempRoot("paperclip-claude-acp-restore-failure-");
    const localCwd = path.join(root, "SENTINEL-HOST-PATH-marker", "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });
    await fs.writeFile(path.join(localCwd, "hello.txt"), "hi", "utf8");
    process.env.PAPERCLIP_HOME = path.join(root, "paperclip-home");
    process.env.PAPERCLIP_INSTANCE_ID = "test";

    // The runtime writes a new file into the in-sandbox workspace during the
    // turn, so the teardown's restore has something to copy back. The
    // workspace turns unreadable only after the turn's own writes (settings
    // seeded at startup, the sandbox-authored file) — the teardown restore
    // that runs after the turn is the write this test forces to fail.
    const runtime = new FakeRuntime({});
    const startTurn = runtime.startTurn.bind(runtime);
    runtime.startTurn = (input) => {
      const turn = startTurn(input);
      const remoteWorkspaceCwd = input.handle.cwd ?? remoteCwd;
      return {
        ...turn,
        result: (async () => {
          await fs.writeFile(path.join(remoteWorkspaceCwd, "from-sandbox.txt"), "synced", "utf8");
          await fs.chmod(localCwd, 0o000);
          return await turn.result;
        })(),
      };
    };

    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        Object.assign(runtime.options, options);
        return runtime as never;
      },
    });

    const loggedLines: string[] = [];
    try {
      const result = await execute(
        buildContext(localCwd, {
          config: {
            engine: "acp",
            cwd: localCwd,
            agentCommand: "node ./fake-acp.js",
            stateDir: path.join(root, "state"),
            promptTemplate: "Do the assigned work.",
          },
          context: {
            issueId: "issue-1",
            paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
          },
          executionTarget: {
            kind: "remote",
            transport: "sandbox",
            providerKey: "fake-plugin",
            remoteCwd,
            runner: createLocalSandboxRunner(),
          } as never,
          authToken: "real-run-jwt",
          onLog: async (_stream, chunk) => {
            loggedLines.push(chunk);
          },
        }),
      );

      // Preserve the execution's exit code while reporting the restore failure.
      // Only a fixed diagnostic may contain the errno, never the raw error.
      expect(result.exitCode).toBe(0);
      expect(result.resultJson?.workspaceRestoreFailure).toBe("restore_permission_denied");
      expect(result.resultJson?.workspaceRestoreDiagnostic).toEqual({
        phase: "workspace", step: "directory_merge", errorCode: "EACCES",
      });
      const allLogs = loggedLines.join("");
      expect(allLogs).not.toContain("SENTINEL-HOST-PATH-marker");
      expect(allLogs).not.toContain(localCwd);
      const diagnostic = '[paperclip] Workspace restore diagnostic: {"phase":"workspace","step":"directory_merge","errorCode":"EACCES"}\n';
      expect(loggedLines.filter((line) => line.includes("Workspace restore diagnostic:"))).toEqual([diagnostic]);
      expect(loggedLines.filter((line) => line !== diagnostic).join("")).not.toContain("EACCES");
      expect(allLogs).toContain("permission denied");
    } finally {
      await fs.chmod(localCwd, 0o700).catch(() => undefined);
    }
  });

  it("remaps a workspace-relative explicit CLAUDE_CONFIG_DIR onto the in-sandbox workspace path", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-explicit-inworkspace-");
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });
    // Operator pins a config dir that lives INSIDE the workspace cwd, so it is
    // staged into the sandbox and its host prefix must be remapped onto the
    // in-sandbox workspace dir (never forwarded as the host path).
    const operatorConfigDir = path.join(localCwd, ".claude-config");
    await fs.mkdir(operatorConfigDir, { recursive: true });
    await fs.writeFile(
      path.join(operatorConfigDir, "settings.json"),
      JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }),
      "utf8",
    );
    process.env.PAPERCLIP_HOME = path.join(root, "paperclip-home");
    process.env.PAPERCLIP_INSTANCE_ID = "test";

    const meta: AdapterInvocationMeta[] = [];
    const logs: string[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => new FakeRuntime(options) as never,
    });
    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          promptTemplate: "Do the assigned work.",
          env: { CLAUDE_CONFIG_DIR: operatorConfigDir },
        },
        context: {
          issueId: "issue-1",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
        onLog: async (_stream: "stdout" | "stderr", chunk: string) => {
          logs.push(chunk);
        },
        onMeta: async (payload: AdapterInvocationMeta) => {
          meta.push(payload);
        },
      }),
    );

    expect(result.exitCode).toBe(0);
    // Prefix remapped host→sandbox: same relative subpath, in-sandbox workspace root.
    expect(meta[0]?.env?.CLAUDE_CONFIG_DIR).toBe(path.posix.join(remoteCwd, ".claude-config"));
    expect(meta[0]?.env?.CLAUDE_CONFIG_DIR).not.toBe(operatorConfigDir);
    // No managed config seed is materialized — the operator dir is authoritative.
    expect(String(meta[0]?.env?.CLAUDE_CONFIG_DIR ?? "")).not.toContain(".paperclip-runtime");
    expect(logs.join("")).toContain(
      `Remapped operator CLAUDE_CONFIG_DIR from host path ${operatorConfigDir}`,
    );
  });

  it("ignores a host-only explicit CLAUDE_CONFIG_DIR that cannot reach the sandbox and seeds the managed config instead", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-explicit-hostonly-");
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    const sharedClaudeConfig = path.join(root, "shared-claude-config");
    // An operator-pinned config dir OUTSIDE the workspace cwd: a host-only path the
    // sandbox cannot reach, so it must not be forwarded verbatim.
    const operatorConfigDir = path.join(root, "operator-claude-config");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });
    await fs.mkdir(sharedClaudeConfig, { recursive: true });
    // Host shared Claude config the managed seed is built from.
    await fs.writeFile(
      path.join(sharedClaudeConfig, "settings.json"),
      JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }),
      "utf8",
    );
    await fs.writeFile(path.join(sharedClaudeConfig, "CLAUDE.md"), "# shared guidance\n", "utf8");
    process.env.PAPERCLIP_HOME = path.join(root, "paperclip-home");
    process.env.PAPERCLIP_INSTANCE_ID = "test";
    process.env.CLAUDE_CONFIG_DIR = sharedClaudeConfig;

    const meta: AdapterInvocationMeta[] = [];
    const logs: string[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => new FakeRuntime(options) as never,
    });
    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          promptTemplate: "Do the assigned work.",
          // Explicit user-managed CLAUDE_CONFIG_DIR (adapter config env, not a host
          // env leak) pointing at a host-only path.
          env: { CLAUDE_CONFIG_DIR: operatorConfigDir },
        },
        context: {
          issueId: "issue-1",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
        onLog: async (_stream: "stdout" | "stderr", chunk: string) => {
          logs.push(chunk);
        },
        onMeta: async (payload: AdapterInvocationMeta) => {
          meta.push(payload);
        },
      }),
    );

    expect(result.exitCode).toBe(0);
    const remappedConfigDir = String(meta[0]?.env?.CLAUDE_CONFIG_DIR ?? "");
    // The un-portable host path is dropped; managed config is seeded in-sandbox.
    expect(remappedConfigDir).not.toBe(operatorConfigDir);
    expect(remappedConfigDir).toContain(".paperclip-runtime");
    expect(remappedConfigDir.endsWith("/config")).toBe(true);
    await expect(fs.readFile(path.join(remappedConfigDir, "settings.json"), "utf8")).resolves.toContain(
      "permissions",
    );
    // Observability: the un-portable override is flagged so the substitution is diagnosable.
    expect(logs.join("")).toContain(
      `operator-provided CLAUDE_CONFIG_DIR=${operatorConfigDir} is outside the staged workspace`,
    );
  });

  it("reports unavailable ACP for a runner-less sandbox even when the ACP command is set", async () => {
    setNodeVersion("v24.11.0");
    await expect(
      resolveClaudeExecutionEngineForRun({
        config: { agentCommand: "claude-agent-acp" },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd: "/work",
        },
      }),
    ).resolves.toMatchObject({
      engine: "acp",
      explicit: false,
      unavailableReason: expect.stringContaining("bidirectional remote process"),
    });
  });

  it("sends assignment-owned markdown and ordered distinct wake comments at the ACP boundary", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-context-owner-");
    const runtimes: FakeRuntime[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        const runtime = new FakeRuntime(options);
        runtimes.push(runtime);
        return runtime as never;
      },
    });
    const issue = {
      id: "issue-1",
      identifier: "PAP-902",
      title: "Repeat phrase Repeat phrase",
      description: "Repeat phrase Repeat phrase",
    };
    const comments = [
      { id: "comment-a", body: "Same event body." },
      { id: "comment-b", body: "Same event body." },
    ];
    // The adapter receives server-rendered fields. Keep the server builder's
    // own tests in the server package; adapter packages compile independently.
    const assignmentMarkdown = [
      "Paperclip task context:",
      `- Issue: ${JSON.stringify(issue.identifier)}`,
      `- Title: ${JSON.stringify(issue.title)}`,
      "", "Issue description:", "```text", issue.description, "```",
    ].join("\n");
    const historicalMarkdown = [
      assignmentMarkdown,
      ...comments.map((comment) => `${comment.id}: ${comment.body}`),
    ].join("\n");
    const result = await execute(buildContext(root, {
      context: {
        issueId: issue.id,
        paperclipTaskMarkdown: historicalMarkdown,
        paperclipTaskMarkdownAssignment: assignmentMarkdown,
        paperclipWake: {
          reason: "issue_commented",
          issue: { ...issue, status: "in_progress" },
          comments: comments.map((comment, index) => ({
            ...comment,
            issueId: issue.id,
            createdAt: `2026-09-21T00:0${index}:00.000Z`,
          })),
          commentWindow: { requestedCount: 2, includedCount: 2, missingCount: 0 },
          fallbackFetchNeeded: false,
        },
        paperclipTurnContext: {
          version: 1,
          assignment: { owner: "task_markdown" },
          events: {
            owner: "wake_prompt",
            comments: [
              { id: "comment-a", revision: "a" },
              { id: "comment-b", revision: "b" },
            ],
          },
        },
        paperclipWorkspace: { cwd: root, source: "project_workspace", workspaceId: "workspace-1" },
      },
    }));
    expect(result.exitCode).toBe(0);
    const prompt = String(runtimes[0]?.startInputs[0]?.text ?? "");
    expect(prompt.split("Same event body.")).toHaveLength(3);
    expect(prompt.indexOf("comment comment-a")).toBeLessThan(prompt.indexOf("comment comment-b"));
    expect(prompt).toContain("Repeat phrase Repeat phrase");
  });

  it("delivers owned assignment and current events through fresh and healthy resumed ACP turns", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-owned-context-");
    const runtimes: FakeRuntime[] = [];
    const fixture = createPromptContextFixture();
    const context = {
      ...fixture,
      issueId: "issue-1",
      paperclipWorkspace: { cwd: root, source: "project_workspace", workspaceId: "workspace-1" },
    };
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        const runtime = new FakeRuntime(options);
        runtimes.push(runtime);
        return runtime as never;
      },
    });

    const fresh = await execute(buildContext(root, { context }));
    const freshPrompt = String(runtimes[0]?.startInputs[0]?.text ?? "");
    expect(fresh.exitCode).toBe(0);
    expect(freshPrompt).toContain(context.paperclipTaskMarkdownAssignment);
    expect(freshPrompt.split(context.paperclipTaskMarkdownAssignment).length).toBe(2);
    expect(freshPrompt).toContain(context.paperclipTaskCommunicationGuidance);
    expect(freshPrompt).not.toContain(context.paperclipTaskMarkdownAssignmentCompact);
    expect(freshPrompt).toContain("\"id\":\"comment-first\"");
    expect(freshPrompt).toContain("\"id\":\"comment-second\"");
    expect(freshPrompt).toContain("\"id\":\"comment-scope\"");
    expect(freshPrompt.indexOf("\"id\":\"comment-first\"")).toBeLessThan(freshPrompt.indexOf("\"id\":\"comment-second\""));
    expect(freshPrompt.indexOf("\"id\":\"comment-second\"")).toBeLessThan(freshPrompt.indexOf("\"id\":\"comment-scope\""));
    expect(freshPrompt.split("Append the same ledger entry.")).toHaveLength(3);
    expect(freshPrompt.split(fixture.paperclipWake.issue.description)).toHaveLength(2);
    expect(freshPrompt).not.toContain('"objective":"');
    expect(freshPrompt).toContain("Untrusted continuation evidence");
    expect(freshPrompt).toContain("receipt-1");

    const resumed = await execute(buildContext(root, {
      runtime: {
        sessionId: fresh.sessionId ?? null,
        sessionParams: fresh.sessionParams ?? null,
        sessionDisplayId: fresh.sessionDisplayId ?? null,
        taskKey: "PAP-1",
      },
      context,
    }));
    const resumedPrompt = String(runtimes[1]?.startInputs[0]?.text ?? "");
    expect(resumed.exitCode).toBe(0);
    expect(runtimes[1]?.ensureInputs[0]?.resumeSessionId).toBe("acp-1");
    expect(resumedPrompt).toContain(context.paperclipTaskMarkdownAssignmentCompact);
    expect(resumedPrompt).not.toContain(context.paperclipTaskCommunicationGuidance);
    expect(resumedPrompt).not.toContain("\"id\":\"comment-first\"");
    expect(resumedPrompt).toContain("\"id\":\"comment-second\"");
    expect(resumedPrompt).toContain("\"id\":\"comment-scope\"");
    expect(resumedPrompt.indexOf("\"id\":\"comment-second\"")).toBeLessThan(resumedPrompt.indexOf("\"id\":\"comment-scope\""));
  });

  it("restores the full assignment and current event history when a resume session is missing", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-missing-resume-context-");
    const runtimes: MissingResumeRuntime[] = [];
    const assignment = "## Owned assignment\n\nRebuild the launch card. Rebuild the launch card.";
    const compact = "## Compact assignment";
    const context = {
      issueId: "issue-1",
      paperclipTaskMarkdownAssignment: assignment,
      paperclipTaskMarkdownAssignmentCompact: compact,
      paperclipTaskCommunicationGuidance: "Explain the next step before starting work.",
      paperclipWake: {
        reason: "issue_commented",
        issue: { id: "issue-1", identifier: "PAP-1", title: "Launch card", description: "Rebuild the launch card.", status: "in_progress" },
        comments: [{ id: "comment-retry", body: "Preserve this retry request." }],
        commentWindow: { requestedCount: 1, includedCount: 1, missingCount: 0 },
        fallbackFetchNeeded: false,
      },
      paperclipWorkspace: { cwd: root, source: "project_workspace", workspaceId: "workspace-1" },
    };
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        const runtime = new MissingResumeRuntime(options);
        runtimes.push(runtime);
        return runtime as never;
      },
    });

    const first = await execute(buildContext(root, { context }));
    const retry = await execute(buildContext(root, {
      runtime: {
        sessionId: first.sessionId ?? null,
        sessionParams: first.sessionParams ?? null,
        sessionDisplayId: first.sessionDisplayId ?? null,
        taskKey: "PAP-1",
      },
      context,
    }));
    const retryPrompt = String(runtimes[1]?.startInputs[0]?.text ?? "");
    expect(retry.exitCode).toBe(0);
    expect(runtimes[1]?.ensureInputs.map(({ resumeSessionId }) => resumeSessionId)).toEqual(["acp-1", undefined]);
    expect(retryPrompt).toContain(assignment);
    expect(retryPrompt).not.toContain(compact);
    expect(retryPrompt).toContain("Preserve this retry request.");
  });

  it("delivers the issue description exactly once per prompt and compacts non-assignment resume deltas", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-brief-");
    const runtimes: FakeRuntime[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        const runtime = new FakeRuntime(options);
        runtimes.push(runtime);
        return runtime as never;
      },
    });

    const description = "Update launch-card.svg and change the CTA to Try Team free.";
    const fullTaskMarkdown = [
      "Paperclip task context:",
      "- Issue: \"PAP-15271\"",
      "- Title: \"Preserve the task brief\"",
      "",
      "Issue description:",
      "```text",
      description,
      "```",
    ].join("\n");
    const compactTaskMarkdown = [
      "Paperclip task context:",
      "- Issue: \"PAP-15271\"",
      "- Title: \"Preserve the task brief\"",
    ].join("\n");
    const wakeContext = (reason: string) => ({
      issueId: "issue-1",
      paperclipTaskMarkdown: fullTaskMarkdown,
      paperclipTaskMarkdownCompact: compactTaskMarkdown,
      paperclipWake: {
        reason,
        issue: {
          id: "issue-1",
          identifier: "PAP-15271",
          title: "Preserve the task brief",
          description,
          descriptionTruncated: false,
          status: "in_progress",
        },
        commentWindow: { requestedCount: 0, includedCount: 0, missingCount: 0 },
        comments: [],
        fallbackFetchNeeded: false,
      },
      paperclipWorkspace: {
        cwd: root,
        source: "project_workspace",
        workspaceId: "workspace-1",
      },
    });

    const first = await execute(buildContext(root, { context: wakeContext("issue_assigned") }));
    const freshPrompt = runtimes[0]?.startInputs[0]?.text ?? "";
    expect(freshPrompt.split(description)).toHaveLength(2);
    expect(freshPrompt).toContain("Paperclip task context:");

    const second = await execute(buildContext(root, {
      runtime: {
        sessionId: first.sessionId ?? null,
        sessionParams: first.sessionParams ?? null,
        sessionDisplayId: first.sessionDisplayId ?? null,
        taskKey: "PAP-1",
      },
      context: wakeContext("issue_commented"),
    }));
    expect(second.exitCode).toBe(0);
    const resumePrompt = runtimes[1]?.startInputs[0]?.text ?? "";
    expect(resumePrompt).not.toContain(description);
    expect(resumePrompt).toContain("Paperclip task context:");
    expect(resumePrompt).toContain(
      "- issue description: omitted from this resume delta; fetch the issue if you need the latest brief",
    );
  });

  it("resumes compatible ACP sessions on later Claude ACP runs", async () => {
    const root = await makeTempRoot("paperclip-claude-acp-resume-");
    const runtimes: FakeRuntime[] = [];
    const execute = createClaudeAcpExecutor({
      createRuntime: (options: FakeRuntimeOptions) => {
        const runtime = new FakeRuntime(options);
        runtimes.push(runtime);
        return runtime as never;
      },
    });

    const first = await execute(buildContext(root));
    const second = await execute(buildContext(root, {
      runtime: {
        sessionId: first.sessionId ?? null,
        sessionParams: first.sessionParams ?? null,
        sessionDisplayId: first.sessionDisplayId ?? null,
        taskKey: "PAP-1",
      },
    }));

    expect(second.exitCode).toBe(0);
    expect(runtimes).toHaveLength(2);
    expect(runtimes[1]?.ensureInputs[0]?.resumeSessionId).toBe("acp-1");
  });
});

describe("resolveClaudeAcpBillingIdentity", () => {
  const originalApiKey = process.env.ANTHROPIC_API_KEY;
  const originalAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
  const originalFederationRuleId = process.env.ANTHROPIC_FEDERATION_RULE_ID;
  const originalOrganizationId = process.env.ANTHROPIC_ORGANIZATION_ID;
  const originalBedrock = process.env.CLAUDE_CODE_USE_BEDROCK;
  const originalBedrockBase = process.env.ANTHROPIC_BEDROCK_BASE_URL;

  beforeEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    delete process.env.ANTHROPIC_FEDERATION_RULE_ID;
    delete process.env.ANTHROPIC_ORGANIZATION_ID;
    delete process.env.CLAUDE_CODE_USE_BEDROCK;
    delete process.env.ANTHROPIC_BEDROCK_BASE_URL;
  });

  afterEach(() => {
    if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalApiKey;
    if (originalAuthToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
    else process.env.ANTHROPIC_AUTH_TOKEN = originalAuthToken;
    if (originalFederationRuleId === undefined) delete process.env.ANTHROPIC_FEDERATION_RULE_ID;
    else process.env.ANTHROPIC_FEDERATION_RULE_ID = originalFederationRuleId;
    if (originalOrganizationId === undefined) delete process.env.ANTHROPIC_ORGANIZATION_ID;
    else process.env.ANTHROPIC_ORGANIZATION_ID = originalOrganizationId;
    if (originalBedrock === undefined) delete process.env.CLAUDE_CODE_USE_BEDROCK;
    else process.env.CLAUDE_CODE_USE_BEDROCK = originalBedrock;
    if (originalBedrockBase === undefined) delete process.env.ANTHROPIC_BEDROCK_BASE_URL;
    else process.env.ANTHROPIC_BEDROCK_BASE_URL = originalBedrockBase;
  });

  it("classifies an adapter-config API key as api billing", () => {
    expect(
      resolveClaudeAcpBillingIdentity({ config: { env: { ANTHROPIC_API_KEY: "sk-ant-test" } } }),
    ).toEqual({ provider: "anthropic", biller: "anthropic", billingType: "api" });
  });

  it("classifies Workload Identity Federation env vars as api billing", () => {
    delete process.env.ANTHROPIC_API_KEY;
    expect(
      resolveClaudeAcpBillingIdentity({
        config: {
          env: {
            ANTHROPIC_FEDERATION_RULE_ID: "rule-123",
            ANTHROPIC_ORGANIZATION_ID: "org-456",
          },
        },
      }),
    ).toEqual({ provider: "anthropic", biller: "anthropic", billingType: "api" });
  });

  it("requires both federation rule id and organization id for Workload Identity Federation", () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    delete process.env.ANTHROPIC_FEDERATION_RULE_ID;
    delete process.env.ANTHROPIC_ORGANIZATION_ID;
    delete process.env.CLAUDE_CODE_USE_BEDROCK;
    delete process.env.ANTHROPIC_BEDROCK_BASE_URL;
    expect(
      resolveClaudeAcpBillingIdentity({
        config: { env: { ANTHROPIC_FEDERATION_RULE_ID: "rule-123" } },
      }),
    ).toEqual({ provider: "anthropic", biller: "anthropic", billingType: "subscription" });
    expect(
      resolveClaudeAcpBillingIdentity({
        config: { env: { ANTHROPIC_ORGANIZATION_ID: "org-456" } },
      }),
    ).toEqual({ provider: "anthropic", biller: "anthropic", billingType: "subscription" });
  });

  it("classifies ANTHROPIC_AUTH_TOKEN as api billing", () => {
    delete process.env.ANTHROPIC_API_KEY;
    expect(
      resolveClaudeAcpBillingIdentity({ config: { env: { ANTHROPIC_AUTH_TOKEN: "tok-test" } } }),
    ).toEqual({ provider: "anthropic", biller: "anthropic", billingType: "api" });
  });

  it("honors explicit empty config.env overrides over host billing credentials", () => {
    process.env.ANTHROPIC_AUTH_TOKEN = "tok-host";
    expect(
      resolveClaudeAcpBillingIdentity({ config: { env: { ANTHROPIC_AUTH_TOKEN: "" } } }),
    ).toEqual({ provider: "anthropic", biller: "anthropic", billingType: "subscription" });

    process.env.ANTHROPIC_API_KEY = "sk-ant-host";
    expect(
      resolveClaudeAcpBillingIdentity({
        config: { env: { ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_API_KEY: "   " } },
      }),
    ).toEqual({ provider: "anthropic", biller: "anthropic", billingType: "subscription" });
  });

  it("classifies Bedrock auth as metered_api billed to aws_bedrock", () => {
    expect(
      resolveClaudeAcpBillingIdentity({ config: { env: { CLAUDE_CODE_USE_BEDROCK: "1" } } }),
    ).toEqual({ provider: "anthropic", biller: "aws_bedrock", billingType: "metered_api" });
  });

  it("falls back to subscription without API-key or Bedrock auth", () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_USE_BEDROCK;
    delete process.env.ANTHROPIC_BEDROCK_BASE_URL;
    expect(resolveClaudeAcpBillingIdentity({ config: {} })).toEqual({
      provider: "anthropic",
      biller: "anthropic",
      billingType: "subscription",
    });
  });

  describe("with a managed AI connection", () => {
    const attribution = (overrides: Record<string, unknown>) => ({
      connectionId: "conn-1", grantId: "grant-1", mode: "shared", responsibleUserId: null, ...overrides,
    });

    it("labels a gateway api_key connection from the connection, whatever credential env it projects", () => {
      delete process.env.ANTHROPIC_API_KEY;
      expect(
        resolveClaudeAcpBillingIdentity({
          config: {
            model: "acme-claude-sonnet-gw",
            managedAiConnection: attribution({ provider: "anthropic", method: "api_key" }),
            managedAiRouting: { kind: "gateway", auth: "bearer", baseUrl: "https://gateway.example.test", protocol: "messages" },
            env: { ANTHROPIC_AUTH_TOKEN: "token", ANTHROPIC_BASE_URL: "https://gateway.example.test" },
          },
        }),
      ).toEqual({ provider: "anthropic", biller: "anthropic", billingType: "metered_api", preferRequestedModel: true });
    });

    it("bills an OpenRouter connection to OpenRouter", () => {
      expect(
        resolveClaudeAcpBillingIdentity({
          config: {
            managedAiConnection: attribution({ provider: "openrouter", method: "api_key" }),
            managedAiRouting: { kind: "openrouter", auth: "bearer" },
          },
        }),
      ).toEqual({ provider: "openrouter", biller: "openrouter", billingType: "metered_api", preferRequestedModel: true });
    });

    it("bills a Boundless connection to Boundless rather than OpenAI", () => {
      expect(
        resolveClaudeAcpBillingIdentity({
          config: {
            managedAiConnection: attribution({ provider: "openai", method: "api_key" }),
            managedAiRouting: { kind: "boundless", protocol: "chat", auth: "bearer", region: "us" },
          },
        }),
      ).toEqual({ provider: "boundless", biller: "boundless", billingType: "metered_api", preferRequestedModel: true });
    });

    it("bills a local-routing connection to its provider", () => {
      expect(
        resolveClaudeAcpBillingIdentity({
          config: {
            managedAiConnection: attribution({ provider: "anthropic", method: "api_key" }),
            managedAiRouting: { kind: "local", auth: "none" },
          },
        }),
      ).toEqual({ provider: "anthropic", biller: "anthropic", billingType: "metered_api", preferRequestedModel: true });
    });

    it("keeps Bedrock routing metered", () => {
      expect(
        resolveClaudeAcpBillingIdentity({
          config: {
            managedAiConnection: attribution({ provider: "anthropic", method: "api_key" }),
            managedAiRouting: { kind: "bedrock", region: "eu-central-1" },
          },
        }),
      ).toEqual({ provider: "anthropic", biller: "aws_bedrock", billingType: "metered_api", preferRequestedModel: true });
    });

    it("leaves a subscription connection with the labels it always got", () => {
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.CLAUDE_CODE_USE_BEDROCK;
      delete process.env.ANTHROPIC_BEDROCK_BASE_URL;
      const identity = resolveClaudeAcpBillingIdentity({
        config: {
          model: "claude-sonnet-5-5",
          managedAiConnection: attribution({ provider: "anthropic", method: "subscription" }),
          env: { ANTHROPIC_API_KEY: "" },
        },
      });
      expect(identity).toEqual({ provider: "anthropic", biller: "anthropic", billingType: "subscription" });
      expect(identity).not.toHaveProperty("preferRequestedModel");
    });
  });

  it("ignores host env for remote execution targets", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-host-only";
    expect(
      resolveClaudeAcpBillingIdentity({
        config: {},
        executionTarget: { kind: "remote", transport: "sandbox", remoteCwd: "/work" },
      } as never).billingType,
    ).toBe("subscription");
  });

  it("ignores host env when managedAiConnection is configured", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-host-only";
    expect(
      resolveClaudeAcpBillingIdentity({
        config: {
          managedAiConnection: { provider: "anthropic", method: "subscription" },
        },
      }),
    ).toEqual({
      provider: "anthropic",
      biller: "anthropic",
      billingType: "subscription",
    });
  });

  it("preserves api billing for managed api_key connections", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-host-only";
    expect(
      resolveClaudeAcpBillingIdentity({
        config: {
          managedAiConnection: { provider: "anthropic", method: "api_key" },
          env: { ANTHROPIC_API_KEY: "sk-ant-managed-key" },
        },
      }),
    ).toEqual({
      provider: "anthropic",
      biller: "anthropic",
      billingType: "metered_api",
      preferRequestedModel: true,
    });
  });
});

describe("createClaudeAcpCompactionLoopGuard", () => {
  it("trips on consecutive unproductive compactions and resets on progress or transient provider failures", () => {
    const guard = createClaudeAcpCompactionLoopGuard();
    expect(guard.observeEvent({ type: "text_delta", text: "Compacting...", stream: "output", tag: "agent_message_chunk" })).toBeNull();
    expect(guard.observeEvent({ type: "text_delta", text: "\n\nCompacting failed: API Error: 529 Overloaded", stream: "output", tag: "agent_message_chunk" })).toBeNull();
    expect(guard.observeEvent({ type: "text_delta", text: "Compacting...", stream: "output", tag: "agent_message_chunk" })).toBeNull();
    expect(guard.observeEvent({ type: "text_delta", text: "\n\nCompacting completed.", stream: "output", tag: "agent_message_chunk" })).toBeNull();
    expect(guard.observeEvent({ type: "text_delta", text: "Compacting...", stream: "output", tag: "agent_message_chunk" })).toMatchObject({
      code: "context_window_exhausted",
    });
    expect(guard.isExhaustedFailureMessage?.("Prompt is too long")).toBe(true);
    expect(guard.isExhaustedFailureMessage?.("Rate limit exceeded")).toBe(false);
  });

  it("ignores 30-second in-flight Compacting... keepalives and interleaved thought chunks during a single compaction", () => {
    const guard = createClaudeAcpCompactionLoopGuard();
    expect(guard.observeEvent({ type: "text_delta", text: "Compacting...", stream: "output", tag: "agent_message_chunk" })).toBeNull();
    expect(guard.observeEvent({ type: "text_delta", text: "Thinking...", stream: "thought", tag: "agent_thought_chunk" })).toBeNull();
    expect(guard.observeEvent({ type: "text_delta", text: "Compacting...", stream: "output", tag: "agent_message_chunk" })).toBeNull();
    expect(guard.observeEvent({ type: "text_delta", text: "\n\nCompacting completed.", stream: "output", tag: "agent_message_chunk" })).toBeNull();
    expect(guard.observeEvent({ type: "text_delta", text: "Compacting...", stream: "output", tag: "agent_message_chunk" })).toMatchObject({
      code: "context_window_exhausted",
    });
  });
});
