import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";

const {
  runChildProcess,
  ensureCommandResolvable,
  resolveCommandForLogs,
  prepareWorkspaceForSshExecution,
  restoreWorkspaceFromSshExecution,
  runSshCommand,
  syncDirectoryToSsh,
  startAdapterExecutionTargetPaperclipBridge,
} = vi.hoisted(() => ({
  runChildProcess: vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: JSON.stringify({
      type: "turn_end",
      message: {
        role: "assistant",
        content: "done",
        usage: {
          input: 10,
          output: 20,
          cacheRead: 0,
          cost: { total: 0.01 },
        },
      },
      toolResults: [],
    }),
    stderr: "",
    pid: 123,
    startedAt: new Date().toISOString(),
  })),
  ensureCommandResolvable: vi.fn(async () => undefined),
  resolveCommandForLogs: vi.fn(async () => "ssh://fixture@127.0.0.1:2222/remote/workspace :: pi"),
  prepareWorkspaceForSshExecution: vi.fn(async () => ({ gitBacked: false })),
  restoreWorkspaceFromSshExecution: vi.fn(async () => undefined),
  runSshCommand: vi.fn(async () => ({
    stdout: "",
    stderr: "",
    exitCode: 0,
  })),
  syncDirectoryToSsh: vi.fn(async () => undefined),
  startAdapterExecutionTargetPaperclipBridge: vi.fn(async () => ({
    env: {
      PAPERCLIP_API_URL: "http://127.0.0.1:4310",
      PAPERCLIP_API_KEY: "bridge-token",
      PAPERCLIP_API_BRIDGE_MODE: "queue_v1",
    },
    stop: async () => {},
  })),
}));

vi.mock("@paperclipai/adapter-utils/server-utils", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>(
    "@paperclipai/adapter-utils/server-utils",
  );
  return {
    ...actual,
    ensureCommandResolvable,
    resolveCommandForLogs,
    runChildProcess,
  };
});

vi.mock("@paperclipai/adapter-utils/ssh", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/ssh")>(
    "@paperclipai/adapter-utils/ssh",
  );
  return {
    ...actual,
    prepareWorkspaceForSshExecution,
    restoreWorkspaceFromSshExecution,
    runSshCommand,
    syncDirectoryToSsh,
  };
});

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    startAdapterExecutionTargetPaperclipBridge,
  };
});

vi.mock("./models.js", async () => {
  const actual = await vi.importActual<typeof import("./models.js")>("./models.js");
  return {
    ...actual,
    ensurePiModelConfiguredAndAvailable: vi.fn(async () => [
      { id: "openai/gpt-5.4-mini", label: "openai/gpt-5.4-mini" },
    ]),
  };
});

import { execute } from "./execute.js";

describe("pi remote execution prompt size", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.clearAllMocks();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("bounds the recovery history so the user prompt fits one argv element over SSH (#24655)", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-remote-argv-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const managedRemoteWorkspace = "/remote/workspace/.paperclip-runtime/runs/run-argv/workspace";
    await mkdir(workspaceDir, { recursive: true });

    const recoveryOutcomes = Array.from({ length: 150 }, (_, index) => ({
      recoveryActionId: `recovery-${index}`,
      decision: { result: "x".repeat(1400), action: `recovery-${index}` },
    }));
    const executionContinuation = {
      version: 1,
      companyId: "company-1",
      issueId: "issue-1",
      trigger: { reason: "issue_commented", interactionId: null, sourceRunId: null },
      originCommentIds: [],
      objective: "Release ledger",
      objectiveSource: { kind: "description", id: "issue-1", revision: "rev-1" },
      messages: [],
      interactionOutcomes: [],
      completedWork: null,
      recoveryOutcomes,
      unresolvedInteractionIds: [],
      coverage: { kind: "full_task_history", throughCommentId: null, summaryThroughCommentId: null },
    };

    await execute({
      runId: "run-argv",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Pi Builder",
        adapterType: "pi_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        command: "pi",
        model: "openai/gpt-5.4-mini",
      },
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "project_primary",
        },
        executionContinuation,
        paperclipWake: {
          reason: "issue_commented",
          issue: { id: "issue-1", identifier: "PAP-1", title: "Release ledger", description: "Release ledger", status: "in_progress", workMode: "standard" },
          comments: [],
          commentWindow: { requestedCount: 0, includedCount: 0, missingCount: 0 },
          fallbackFetchNeeded: false,
          executionContinuation,
        },
      },
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    const call = runChildProcess.mock.calls[0] as unknown as
      | [string, string, string[], { env: Record<string, string> }]
      | undefined;
    const userPrompt = call?.[2].at(-1) ?? "";
    expect(Buffer.byteLength(userPrompt, "utf8")).toBeLessThanOrEqual(131072);
    expect(userPrompt).toContain("recovery-149");
    expect(userPrompt).toContain("bounded to fit one turn");
    // Pi has no runner tools, so omitted history must point at the REST route.
    expect(userPrompt).toContain("GET /api/issues/{issueId}/comments");
    expect(userPrompt).not.toContain("get_task_history");
    expect(userPrompt).not.toContain("get_task_context");
  });

  it("bounds the wake prompt when connector instructions and retained history together exceed one argv element (#24655)", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-remote-argv-wake-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const managedRemoteWorkspace = "/remote/workspace/.paperclip-runtime/runs/run-argv-wake/workspace";
    await mkdir(workspaceDir, { recursive: true });

    const recoveryOutcomes = Array.from({ length: 150 }, (_, index) => ({
      recoveryActionId: `recovery-${index}`,
      decision: { result: "x".repeat(1400), action: `recovery-${index}` },
    }));
    const messages = Array.from({ length: 50 }, (_, index) => ({
      id: `m-${index}`,
      authorType: "user",
      authorId: "user-1",
      createdByRunId: null,
      body: "y".repeat(1400),
      createdAt: "2026-11-24T00:00:00.000Z",
      updatedAt: "2026-11-24T00:00:00.000Z",
      deleted: false,
      sourceTrust: "human",
    }));
    const executionContinuation = {
      version: 1,
      companyId: "company-1",
      issueId: "issue-1",
      trigger: { reason: "issue_commented", interactionId: null, sourceRunId: null },
      originCommentIds: [],
      objective: "Release ledger",
      objectiveSource: { kind: "description", id: "issue-1", revision: "rev-1" },
      messages,
      interactionOutcomes: [],
      completedWork: null,
      recoveryOutcomes,
      unresolvedInteractionIds: [],
      coverage: { kind: "full_task_history", throughCommentId: null, summaryThroughCommentId: null },
    };

    await execute({
      runId: "run-argv-wake",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Pi Builder",
        adapterType: "pi_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        command: "pi",
        model: "openai/gpt-5.4-mini",
      },
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "project_primary",
        },
        executionContinuation,
        paperclipWake: {
          reason: "issue_commented",
          connectorSkillInstructions: "z".repeat(100_000),
          issue: { id: "issue-1", identifier: "PAP-1", title: "Release ledger", description: "Release ledger", status: "in_progress", workMode: "standard" },
          comments: [],
          commentWindow: { requestedCount: 0, includedCount: 0, missingCount: 0 },
          fallbackFetchNeeded: false,
          executionContinuation,
        },
      },
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    const call = runChildProcess.mock.calls[0] as unknown as
      | [string, string, string[], { env: Record<string, string> }]
      | undefined;
    const userPrompt = call?.[2].at(-1) ?? "";
    expect(Buffer.byteLength(userPrompt, "utf8")).toBeLessThanOrEqual(131072);
    expect(userPrompt).toContain("recovery-149");
  });
});
