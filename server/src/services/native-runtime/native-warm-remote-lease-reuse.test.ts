import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { environmentLeases, heartbeatRuns, issues, nativeRunFinalizations, type Db } from "@paperclipai/db";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import * as runtimeApi from "../../runtime-api.js";
import * as antigravityConnectionPolicy from "./antigravity-connection-policy.js";
import * as antigravityRelease from "./antigravity-release.js";
import { antigravityExecution } from "./antigravity.test-fixture.js";
import * as assignedMcpModule from "./assigned-mcp-tools.js";
import * as codexRunnerModule from "./native-codex-runner.js";
import * as controllerRecovery from "./native-controller-recovery.js";
import * as credentialWritebackModule from "./native-credential-writeback.js";
import { NativeRunnerAttachmentRegistry } from "./native-runner-attachment-contexts.js";
import {
  executePaperclipNativeSession,
  scopedRunnerdStateRoot,
} from "./native-session-executor.js";

const mockRunnerState = vi.hoisted(() => ({
  execute: vi.fn(),
}));

vi.mock("../../vendor/paperclip-runner/index.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../vendor/paperclip-runner/index.js")>();
  return {
    ...actual,
    executeNativeSession: (...args: unknown[]) => mockRunnerState.execute(...args),
  };
});

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

type LeaseRecord = {
  id: string;
  companyId: string;
  heartbeatRunId: string;
  provider: string;
  providerLeaseId: string;
  metadata: Record<string, unknown>;
};

function extractMatchedLeaseId(condition: unknown, knownIds: readonly string[]): string | null {
  const visited = new Set<unknown>();
  const stack: unknown[] = [condition];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || visited.has(current)) continue;
    if (typeof current === "string") {
      if (knownIds.includes(current)) return current;
      continue;
    }
    if (typeof current !== "object") continue;
    visited.add(current);
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    for (const value of Object.values(current as Record<string, unknown>)) {
      stack.push(value);
    }
  }
  return null;
}

function createSharedSandboxDb(initialLeases: LeaseRecord[]) {
  const leasesById = new Map<string, LeaseRecord>(initialLeases.map(row => [row.id, row]));
  const updatedLeaseIds: string[] = [];
  let currentExecution: NativeExecutionInput | null = null;
  let previousExecution: NativeExecutionInput | undefined;
  let currentLeaseId = initialLeases[0]!.id;
  let coordinator: Record<string, unknown> = {};

  const setActiveTurn = (
    execution: NativeExecutionInput,
    leaseId: string,
    previous?: NativeExecutionInput,
  ) => {
    currentExecution = execution;
    previousExecution = previous;
    currentLeaseId = leaseId;
    coordinator = {
      runId: execution.binding.runId,
      companyId: execution.binding.companyId,
      issueId: execution.binding.issueId,
      attempt: 0,
      phase: "observed",
      leaseOwner: null,
      leaseExpiresAt: null,
      resultId: null,
      controllerBootId: null,
      controllerGeneration: 0,
      failureDetail: null,
    };
  };

  const makeChain = (rows: unknown[], onWhere?: (condition: unknown) => unknown[]) => {
    let resolvedRows = rows;
    const chain: Record<string, unknown> = {
      where: (condition: unknown) => {
        if (onWhere) resolvedRows = onWhere(condition);
        return chain;
      },
      innerJoin: () => chain,
      leftJoin: () => chain,
      orderBy: () => chain,
      for: () => chain,
      limit: () => chain,
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(resolvedRows).then(resolve, reject),
    };
    return chain;
  };

  const db = {
    execute: async () => [],
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        const execution = currentExecution!;
        if (table === nativeRunFinalizations) return makeChain([coordinator]);
        if (table === heartbeatRuns) {
          if (
            previousExecution &&
            fields?.status === heartbeatRuns.status &&
            fields?.runnerProfileJson === heartbeatRuns.runnerProfileJson &&
            !fields?.nativeIssueId
          ) {
            return makeChain([{
              status: "succeeded",
              runnerProfileJson: { nativeExecutionInput: previousExecution },
            }]);
          }
          if (fields?.runId === heartbeatRuns.id || fields?.run === heartbeatRuns) {
            return makeChain([]);
          }
          return makeChain([{
            id: execution.binding.runId,
            runId: execution.binding.runId,
            companyId: execution.binding.companyId,
            agentId: execution.binding.agentId,
            nativeIssueId: execution.binding.issueId,
            nativeSessionId: execution.session.normalizedSessionId,
            runnerInstanceId: `runner-${execution.binding.issueId.replace(/^issue-/, "")}`,
            completionContractId: execution.completionContract.id,
            completionContractSha256: execution.completionContract.sha256,
            agentStatus: "active",
            assigneeAgentId: execution.binding.agentId,
            issueAssigneeAgentId: execution.binding.agentId,
            issueExecutionRunId: execution.binding.runId,
            runtimeMode: "native",
            status: "running",
            resultJson: {},
            runnerProfileJson: {},
            contextSnapshot: null,
          }]);
        }
        if (table === environmentLeases) {
          const defaultRow = leasesById.get(currentLeaseId);
          return makeChain(defaultRow ? [defaultRow] : [], condition => {
            const matchedId = extractMatchedLeaseId(condition, [...leasesById.keys()]);
            const row = matchedId ? leasesById.get(matchedId) : defaultRow;
            return row ? [row] : [];
          });
        }
        if (table === issues) {
          return makeChain([{ id: execution.binding.issueId, companyId: execution.binding.companyId, conversationAgentId: null }]);
        }
        return makeChain([]);
      },
    }),
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => ({ returning: async () => [] }),
        onConflictDoUpdate: () => ({ returning: async () => [] }),
        returning: async () => [],
      }),
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: (condition: unknown) => ({
          returning: async () => {
            if (table === nativeRunFinalizations) {
              Object.assign(coordinator, values);
              return [coordinator];
            }
            if (table === environmentLeases) {
              const matchedId = extractMatchedLeaseId(condition, [...leasesById.keys()]);
              if (!matchedId) return [];
              const existing = leasesById.get(matchedId);
              if (!existing) return [];
              if (values.metadata && typeof values.metadata === "object") {
                existing.metadata = values.metadata as Record<string, unknown>;
              }
              updatedLeaseIds.push(matchedId);
              return [{ id: matchedId }];
            }
            return [{ id: currentExecution!.binding.runId }];
          },
        }),
      }),
    }),
  };

  return {
    db: db as unknown as Db,
    leasesById,
    updatedLeaseIds,
    setActiveTurn,
  };
}

function createSandboxExecution(cwd: string, suffix: string, runId: string): NativeExecutionInput {
  const base = antigravityExecution({
    runId,
    issueId: `issue-${suffix}`,
    workspaceId: `workspace-${suffix}`,
    sessionId: `session-${suffix}`,
  });
  const instructionsRoot = join(cwd, "instructions");
  if (!("runtimeContext" in base) || base.provider.kind !== "acpx") {
    throw new Error("Expected antigravityExecution fixture to include acpx runtimeContext");
  }
  return {
    ...base,
    provider: { kind: "codex", model: "gpt-5.6-sol", approvalPolicy: "never" },
    workspace: { ...base.workspace, cwd },
    runtimeContext: {
      ...base.runtimeContext,
      instructions: {
        ...base.runtimeContext.instructions,
        bundle: {
          ...base.runtimeContext.instructions.bundle,
          rootPath: instructionsRoot,
        },
      },
    },
    session: {
      ...base.session,
      driverKind: "codex_app_server",
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
    },
  } as unknown as NativeExecutionInput;
}

function makeSandboxRunner(label: string, checkpointState?: { runnerInstanceId: string; normalizedSessionId: string }) {
  return {
    label,
    execute: vi.fn(async (input: { args?: string[] }) => {
      const script = input.args?.[1] ?? "";
      if (checkpointState && script.includes("base64 <")) {
        if (script.includes("runner-state.json")) {
          const payload = JSON.stringify({
            runnerInstanceId: checkpointState.runnerInstanceId,
            normalizedSessionId: checkpointState.normalizedSessionId,
            lifecycle: "suspended",
          });
          return { exitCode: 0, stdout: Buffer.from(payload, "utf8").toString("base64"), stderr: "", timedOut: false };
        }
        const providerPayload = JSON.stringify({
          schema: "paperclip.runner.codex-provider-state.v1",
          lifecycle: "session_open",
          threadId: "codex-thread-1",
          providerSessionId: "provider-session-1",
          activeProviderTurnId: null,
          ambiguousTurnStartPending: false,
          config: { provider: "codex", driver: "codex_app_server" },
        });
        return { exitCode: 0, stdout: Buffer.from(providerPayload, "utf8").toString("base64"), stderr: "", timedOut: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    }),
    spawn: vi.fn(),
    syncIn: vi.fn(async () => undefined),
    syncOut: vi.fn(async (operations: Array<{ files?: Array<{ targetPath?: string }> }>) => {
      for (const operation of operations) {
        for (const file of operation.files ?? []) {
          if (file.targetPath) {
            await mkdir(file.targetPath, { recursive: true });
            await writeFile(join(file.targetPath, "state.json"), JSON.stringify({ ok: true }), "utf8");
          }
        }
      }
    }),
  };
}

describe("executePaperclipNativeSession remote sandbox provider-lease warm attach", () => {
  it("hits fast path when Turn 2 gets a new environment_leases id for the same providerLeaseId, rebinds remote runner and checkpoint stamp, and falls back on refreshTools", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-remote-lease-reuse-"));
    tempDirs.push(root);
    await mkdir(join(root, "state"), { recursive: true });
    await mkdir(join(root, "instructions"), { recursive: true });
    await writeFile(join(root, "instructions", "AGENTS.md"), "# instructions\n", "utf8");
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(root, "state"));
    const fakeRunnerBinary = join(root, "fake-paperclip-runner");
    await writeFile(fakeRunnerBinary, Buffer.alloc(64));
    vi.spyOn(antigravityRelease, "antigravityReleasePending").mockReturnValue(false);
    vi.spyOn(antigravityConnectionPolicy, "antigravityConnectionRefusal").mockReturnValue(null);
    vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
    vi.spyOn(runtimeApi, "resolveLocalRuntimeApiUrl").mockReturnValue("http://127.0.0.1:3100");
    vi.spyOn(codexRunnerModule, "resolveRemotePaperclipRunnerBinary").mockResolvedValue(fakeRunnerBinary);

    type AttachmentContext = Parameters<NativeRunnerAttachmentRegistry["set"]>[2];
    const registeredAttachments = new Map<string, AttachmentContext>();
    const origRegistrySet = NativeRunnerAttachmentRegistry.prototype.set;
    vi.spyOn(NativeRunnerAttachmentRegistry.prototype, "set").mockImplementation(function (
      this: NativeRunnerAttachmentRegistry,
      scope: string,
      runId: string,
      context: AttachmentContext,
    ) {
      registeredAttachments.set(runId, context);
      return origRegistrySet.call(this, scope, runId, context);
    });

    const mcpCloseCalls: ReturnType<typeof vi.fn>[] = [];
    vi.spyOn(assignedMcpModule, "getAssignedMcpGateway").mockReturnValue({} as never);
    const createMcpSpy = vi.spyOn(assignedMcpModule, "createAssignedMcpTools").mockImplementation(async () => {
      const close = vi.fn();
      mcpCloseCalls.push(close);
      return {
        definitions: () => [],
        has: () => false,
        execute: async () => ({}),
        close,
      } as unknown as Awaited<ReturnType<typeof assignedMcpModule.createAssignedMcpTools>>;
    });

    const credentialWritebackSpy = vi.spyOn(credentialWritebackModule, "prepareNativeCredentialWriteback");

    const suffix = "codie-sandbox-reuse";
    const turn1 = createSandboxExecution(root, suffix, `run-${suffix}-1`);
    const turn2 = createSandboxExecution(root, suffix, `run-${suffix}-2`);
    const turn3 = createSandboxExecution(root, suffix, `run-${suffix}-3`);
    const warmSession = { close: vi.fn(async () => undefined) };
    const observedExistingSessions: unknown[] = [];

    mockRunnerState.execute.mockReset().mockImplementation(async (options: {
      input: NativeExecutionInput;
      existingSession?: unknown;
      onSession?: (session: unknown) => Promise<void>;
    }) => {
      observedExistingSessions.push(options.existingSession);
      const stateRoot = scopedRunnerdStateRoot(options.input);
      await mkdir(join(stateRoot, "control-plane"), { recursive: true });
      const identity = {
        companyId: options.input.binding.companyId,
        agentId: options.input.binding.agentId,
        issueId: options.input.binding.issueId,
        runId: options.input.binding.runId,
        sessionId: options.input.session.normalizedSessionId,
        normalizedSessionId: options.input.session.normalizedSessionId,
        executionWorkspaceId: options.input.binding.executionWorkspaceId,
        runnerInstanceId: `runner-${suffix}`,
        environmentLeaseId: options.input.binding.executionWorkspaceId,
      };
      await writeFile(
        join(stateRoot, "control-plane", "control-plane-state.json"),
        JSON.stringify({
          schema: "paperclip.runner.durable.control-plane-state.v1",
          identity,
          commands: [{ status: "completed" }],
          committedEvents: [{ eventType: "run.terminal", envelope: identity }],
        }),
        "utf8",
      );
      await options.onSession?.(warmSession);
      return {
        result: { summary: "done" },
        terminal: { runTerminalState: "succeeded" },
        turnId: `turn-${options.input.binding.runId}`,
        normalizedSessionId: options.input.session.normalizedSessionId,
        providerSessionId: "provider-session-1",
        driverKind: "codex_app_server",
        driverVersion: "1",
        nativeEventCount: 1,
        highestContiguousSourceSeq: 1,
        usage: null,
      };
    });

    const sharedDb = createSharedSandboxDb([
      {
        id: "lease-1",
        companyId: turn1.binding.companyId,
        heartbeatRunId: turn1.binding.runId,
        provider: "paperclip-sandbox",
        providerLeaseId: "sbx-codie-1",
        metadata: {},
      },
      {
        id: "lease-2",
        companyId: turn2.binding.companyId,
        heartbeatRunId: turn2.binding.runId,
        provider: "paperclip-sandbox",
        providerLeaseId: "sbx-codie-1",
        metadata: {},
      },
      {
        id: "lease-3",
        companyId: turn3.binding.companyId,
        heartbeatRunId: turn3.binding.runId,
        provider: "paperclip-sandbox",
        providerLeaseId: "sbx-codie-1",
        metadata: {},
      },
    ]);

    const runner1 = makeSandboxRunner("runner-1");
    const runner2 = makeSandboxRunner("runner-2", {
      runnerInstanceId: `runner-${suffix}`,
      normalizedSessionId: turn2.session.normalizedSessionId ?? "",
    });
    const runner3 = makeSandboxRunner("runner-3");

    const makeSandboxTarget = (
      leaseId: string,
      providerLeaseId: string,
      outcome: "created" | "resumed",
      runner: ReturnType<typeof makeSandboxRunner>,
    ) => ({
      kind: "remote" as const,
      transport: "sandbox" as const,
      environmentId: "env-codie-sandbox",
      remoteCwd: "/workspace",
      leaseId,
      reusableLeaseConfigured: true,
      sandboxLeaseAcquisition: { outcome, providerLeaseId },
      runner: runner as never,
    });

    const baseEnv = {
      PAPERCLIP_NATIVE_MCP_URL: "https://control.paperclip.test/mcp/gateways/gw_codie",
      PAPERCLIP_NATIVE_MCP_NAME: "paperclip",
      PAPERCLIP_NATIVE_MCP_TOKEN: "tok_codie_v1",
    };

    const sharedOptions = {
      runnerInstanceId: `runner-${suffix}`,
      useRunnerd: true,
      runnerIngressAuthorized: true,
      toolRefreshOnResume: true,
      managedAiAccountIdentity: "acct-codie-1",
      managedAiCredentialIdentity: "cred-codie-gen-1",
      managedAiCredentialWriteback: {
        provider: "codex" as const,
        accountIdentity: "acct-codie-1",
        credentialIdentity: "cred-codie-gen-1",
        writeback: vi.fn(async () => undefined),
      } as never,
    };

    sharedDb.setActiveTurn(turn1, "lease-1");
    await executePaperclipNativeSession({
      ...sharedOptions,
      runnerEnvironment: baseEnv,
      runnerExecutionTarget: makeSandboxTarget("lease-1", "sbx-codie-1", "created", runner1) as never,
      db: sharedDb.db,
      execution: turn1,
    });
    expect(createMcpSpy).toHaveBeenCalledTimes(1);
    expect(credentialWritebackSpy).toHaveBeenCalledTimes(1);
    expect(credentialWritebackSpy.mock.calls[0]?.[0]?.remote?.runner).toBe(runner1);
    expect(mcpCloseCalls[0]).not.toHaveBeenCalled();

    sharedDb.setActiveTurn(turn2, "lease-2", turn1);
    await executePaperclipNativeSession({
      ...sharedOptions,
      runnerEnvironment: baseEnv,
      runnerExecutionTarget: makeSandboxTarget("lease-2", "sbx-codie-1", "resumed", runner2) as never,
      db: sharedDb.db,
      execution: turn2,
    });
    expect(observedExistingSessions[1]).toBe(warmSession);
    expect(createMcpSpy).toHaveBeenCalledTimes(1);
    expect(credentialWritebackSpy).toHaveBeenCalledTimes(2);
    expect(credentialWritebackSpy.mock.calls[1]?.[0]?.remote?.runner).toBe(runner2);
    expect(mcpCloseCalls[0]).not.toHaveBeenCalled();

    const turn2Attachment = registeredAttachments.get(turn2.binding.runId);
    expect(turn2Attachment?.checkpoint).toBeDefined();
    runner1.execute.mockImplementation(async () => {
      throw new Error("stale_runner_1_must_not_be_used");
    });
    runner1.syncOut.mockImplementation(async () => {
      throw new Error("stale_runner_1_sync_out_must_not_be_used");
    });
    runner1.execute.mockClear();
    runner1.syncOut.mockClear();
    runner2.execute.mockClear();
    runner2.syncOut.mockClear();

    await turn2Attachment!.checkpoint!("settled");

    expect(runner1.execute).not.toHaveBeenCalled();
    expect(runner1.syncOut).not.toHaveBeenCalled();
    expect(runner2.execute).toHaveBeenCalled();
    expect(runner2.syncOut).toHaveBeenCalled();
    expect(sharedDb.updatedLeaseIds).toEqual(["lease-2"]);
    expect(sharedDb.leasesById.get("lease-1")?.metadata.nativeHarnessBackup).toBeUndefined();
    expect(sharedDb.leasesById.get("lease-2")?.metadata.nativeHarnessBackup).toMatchObject({
      authorizedProviderLeaseId: "sbx-codie-1",
    });

    sharedDb.setActiveTurn(turn3, "lease-3", turn2);
    await executePaperclipNativeSession({
      ...sharedOptions,
      refreshTools: true,
      runnerEnvironment: baseEnv,
      runnerExecutionTarget: makeSandboxTarget("lease-3", "sbx-codie-1", "resumed", runner3) as never,
      db: sharedDb.db,
      execution: turn3,
    });
    expect(createMcpSpy).toHaveBeenCalledTimes(2);
    expect(credentialWritebackSpy).toHaveBeenCalledTimes(3);
    expect(credentialWritebackSpy.mock.calls[2]?.[0]?.remote?.runner).toBe(runner3);
    expect(mcpCloseCalls[0]).toHaveBeenCalledTimes(1);
  });
});
