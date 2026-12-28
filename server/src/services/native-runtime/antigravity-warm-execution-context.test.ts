import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { environmentLeases, heartbeatRuns, issues, nativeRunFinalizations, type Db } from "@paperclipai/db";
import {
  QUALIFIED_ACPX_PROFILES,
  type NativeExecutionInput,
} from "../../vendor/paperclip-runner/index.js";
import type { AdapterRuntimeEvent } from "../../adapters/index.js";
import * as runtimeApi from "../../runtime-api.js";
import * as antigravityConnectionPolicy from "./antigravity-connection-policy.js";
import * as antigravityRelease from "./antigravity-release.js";
import { antigravityExecution } from "./antigravity.test-fixture.js";
import * as controllerRecovery from "./native-controller-recovery.js";
import { createNativeRunTrace, NATIVE_RUN_SPAN_EVENT_TYPE } from "./native-run-trace.js";
import { NativeExecutionContext } from "./native-execution-context.js";
import {
  closeIdleWarmNativeSessionsForRestart,
  executePaperclipNativeSession,
  parseAcpxBootstrapTimingSpans,
  scopedRunnerdStateRoot,
  supportsWarmSandboxExecutionContext,
} from "./native-session-executor.js";
import * as pluginTaskRuntime from "./plugin-runner-task.js";
import * as remoteWarmRecoveryRuntime from "./remote-warm-session-recovery.js";

const mockBackendState = vi.hoisted(() => ({
  execute: vi.fn(),
  createBackend: vi.fn<(...args: unknown[]) => unknown>(() => undefined),
}));

vi.mock("../../vendor/paperclip-runner/index.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../vendor/paperclip-runner/index.js")>();
  return {
    ...actual,
    createNativeSessionBackend: (...args: Parameters<typeof actual.createNativeSessionBackend>) =>
      (mockBackendState.createBackend(...args) as ReturnType<typeof actual.createNativeSessionBackend> | undefined)
      ?? actual.createNativeSessionBackend(...args),
    executeNativeSession: (...args: unknown[]) => mockBackendState.execute(...args),
  };
});

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("supportsWarmSandboxExecutionContext", () => {
  it("admits codex, acpx/claude, and acpx/antigravity for warm sandbox NativeExecutionContext adoption", () => {
    expect(supportsWarmSandboxExecutionContext({ kind: "codex", model: "gpt-5.6-sol" } as NativeExecutionInput["provider"])).toBe(true);
    expect(supportsWarmSandboxExecutionContext({ kind: "acpx", agent: "claude", model: "claude-sonnet-4-6" } as NativeExecutionInput["provider"])).toBe(true);
    expect(supportsWarmSandboxExecutionContext({ kind: "acpx", agent: "antigravity", model: "gemini-4-neon-medium" } as NativeExecutionInput["provider"])).toBe(true);
  });

  it.each([
    { kind: "opencode", model: "openai/gpt-5" },
    { kind: "acpx", agent: "grok", model: "grok-4" },
    { kind: "acpx", agent: "copilot", model: "gpt-5.6-luna" },
    { kind: "cursor_cloud", model: "claude-4.5-sonnet" },
  ] as const)("keeps %j outside the warm sandbox NativeExecutionContext set", (provider) => {
    expect(supportsWarmSandboxExecutionContext(provider as unknown as NativeExecutionInput["provider"])).toBe(false);
  });
});

describe("parseAcpxBootstrapTimingSpans", () => {
  it("records bounded ACPX bootstrap sub-spans under runner.session.bootstrap and ignores invalid/unknown entries", async () => {
    const events: AdapterRuntimeEvent[] = [];
    const trace = createNativeRunTrace({
      runId: "run-acpx-timing",
      startedAtMs: 1_000,
      onEvent: async (event) => { events.push(event); },
    });
    const payload = {
      code: "acpx_bootstrap_timing",
      message: JSON.stringify({
        totalMs: 500,
        spans: [
          { name: "acpx.verify_installation", startOffsetMs: 0, durationMs: 40 },
          { name: "acpx.credential", startOffsetMs: 40, durationMs: 35 },
          { name: "acpx.configuration", startOffsetMs: 75, durationMs: 25 },
          { name: "acpx.spawn", startOffsetMs: 100, durationMs: 120 },
          { name: "acpx.initialize", startOffsetMs: 220, durationMs: 130 },
          { name: "acpx.session_open", startOffsetMs: 350, durationMs: 150 },
          { name: "acpx.ensure_session", startOffsetMs: 200, durationMs: 300 },
          { name: "acpx.config_admission", startOffsetMs: 500, durationMs: 20 },
          { name: "acpx.plan_mode", startOffsetMs: 520, durationMs: 15 },
          { name: "acpx.lifetime_ownership", startOffsetMs: 535, durationMs: 5 },
          { name: "acpx.unknown_secret_span", startOffsetMs: 0, durationMs: 10 },
          { name: "acpx.spawn", startOffsetMs: -5, durationMs: 10 },
        ],
      }),
    };

    const spans = parseAcpxBootstrapTimingSpans(payload, 1_100, 1_800);
    expect(spans.map(span => span.name)).toEqual([
      "acpx.verify_installation",
      "acpx.credential",
      "acpx.configuration",
      "acpx.spawn",
      "acpx.initialize",
      "acpx.session_open",
      "acpx.ensure_session",
      "acpx.config_admission",
      "acpx.plan_mode",
      "acpx.lifetime_ownership",
    ]);
    for (const span of spans) {
      expect(span.parentName).toBe("runner.session.bootstrap");
      await trace.record(span);
    }
    const recorded = events.filter(event => event.eventType === NATIVE_RUN_SPAN_EVENT_TYPE);
    expect(recorded).toHaveLength(10);
    expect(recorded[3]?.payload).toMatchObject({
      span: "acpx.spawn",
      startOffsetMs: 400,
      durationMs: 120,
    });

    // Rejects malformed JSON, non-matching codes, and oversized payloads.
    expect(parseAcpxBootstrapTimingSpans({ code: "other", message: "{}" }, 1_000, 2_000)).toEqual([]);
    expect(parseAcpxBootstrapTimingSpans({ code: "acpx_bootstrap_timing", message: "{bad" }, 1_000, 2_000)).toEqual([]);
    expect(parseAcpxBootstrapTimingSpans({ code: "acpx_bootstrap_timing", message: "x".repeat(5_000) }, 1_000, 2_000)).toEqual([]);
  });
});

describe("Antigravity warm sandbox NativeExecutionContext handoff consumer", () => {
  function createLeaseDb(execution: NativeExecutionInput, previous?: NativeExecutionInput) {
    const coordinator = {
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
    const makeChain = (rows: unknown[]) => {
      const chain: Record<string, unknown> = {
        where: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        orderBy: () => chain,
        for: () => chain,
        limit: () => chain,
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject),
      };
      return chain;
    };
    const db = {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
      select: (fields?: Record<string, unknown>) => ({
        from: (table: unknown) => {
          if (table === nativeRunFinalizations) return makeChain([coordinator]);
          if (table === heartbeatRuns) {
            if (previous && fields?.status === heartbeatRuns.status && fields?.runnerProfileJson === heartbeatRuns.runnerProfileJson && !fields?.nativeIssueId) {
              return makeChain([{
                status: "succeeded",
                runnerProfileJson: { nativeExecutionInput: previous },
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
          if (table === issues) {
            return makeChain([{
              id: execution.binding.issueId,
              companyId: execution.binding.companyId,
              assigneeAgentId: execution.binding.agentId,
              status: "in_progress",
              executionRunId: execution.binding.runId,
              checkoutRunId: null,
            }]);
          }
          if (table === environmentLeases) return makeChain([{
            id: "lease-ag-1",
            providerLeaseId: "antigravity-task-1",
            metadata: {},
          }]);
          return makeChain([]);
        },
      }),
      update: () => ({
        set: () => ({
          where: () => Object.assign(Promise.resolve([]), {
            returning: async () => [{ runId: execution.binding.runId, id: execution.binding.runId }],
          }),
        }),
      }),
      insert: () => ({
        values: (values: unknown) => {
          const chain: Record<string, unknown> = {
            onConflictDoNothing: () => chain,
            onConflictDoUpdate: () => chain,
            returning: async () => [values],
            then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve([values]).then(resolve, reject),
          };
          return chain;
        },
      }),
      execute: async () => [],
    };
    return db as unknown as Db;
  }

  function createAntigravityExecution(cwd: string, suffix: string, runId: string): NativeExecutionInput {
    const base = antigravityExecution({
      runId,
      issueId: `issue-${suffix}`,
      workspaceId: `workspace-${suffix}`,
      sessionId: `session-${suffix}`,
    });
    const instructionsRoot = join(cwd, "instructions");
    if (!("runtimeContext" in base)) {
      throw new Error("Expected antigravityExecution fixture to include runtimeContext");
    }
    return {
      ...base,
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
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      },
    } as NativeExecutionInput;
  }

  it.each([
    { name: "adopts NativeExecutionContext when plugin advertises executionContextVersion=1", advertiseVersion: true },
    { name: "falls back and closes NativeExecutionContext when plugin omits executionContextVersion", advertiseVersion: false },
  ])("$name", async ({ advertiseVersion }) => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-ag-ctx-"));
    tempDirs.push(root);
    await mkdir(join(root, "state"), { recursive: true });
    await mkdir(join(root, "instructions"), { recursive: true });
    await writeFile(join(root, "instructions", "AGENTS.md"), "# instructions\n", "utf8");
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(root, "state"));
    vi.stubEnv("PAPERCLIP_WARM_RUNNER_PARK_DELAY_MS", "0");
    vi.spyOn(antigravityRelease, "antigravityReleasePending").mockReturnValue(false);
    vi.spyOn(antigravityConnectionPolicy, "antigravityConnectionRefusal").mockReturnValue(null);
    vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
    vi.spyOn(runtimeApi, "resolveLocalRuntimeApiUrl").mockReturnValue("http://127.0.0.1:3100");

    const suffix = advertiseVersion ? "ag-ctx-v1" : "ag-ctx-fallback";
    const first = createAntigravityExecution(root, suffix, `run-${suffix}-1`);
    const second = createAntigravityExecution(root, suffix, `run-${suffix}-2`);
    const warmSession = {
      close: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    const createOwner = pluginTaskRuntime.createPluginRunnerTaskOwner;
    const rebind = vi.fn();
    vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner").mockImplementation(ownerInput => ({
      ...createOwner(ownerInput),
      rebind,
    }));

    mockBackendState.execute.mockReset().mockImplementation(async (options: { input: NativeExecutionInput; onSession?: (session: unknown) => Promise<void> }) => {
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
        environmentLeaseId: "lease-ag-1",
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
        providerSessionId: "ag-provider-session-1",
        driverKind: "acpx_runtime",
        driverVersion: "1",
        nativeEventCount: 1,
        highestContiguousSourceSeq: 1,
        usage: null,
      };
    });

    const observedContexts: NativeExecutionContext[] = [];
    let isFollowUp = false;
    const runnerTask = vi.fn(async (op: { kind: string }, opts?: { executionContext?: unknown }) => {
      if (op.kind === "describe") {
        if (isFollowUp && opts?.executionContext instanceof NativeExecutionContext) {
          observedContexts.push(opts.executionContext);
          opts.executionContext.assertScope({
            companyId: second.binding.companyId,
            agentId: second.binding.agentId,
            runId: second.binding.runId,
          });
        }
        return {
          kind: "description",
          taskId: "antigravity-task-1",
          warmTaskVersion: 1,
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          releaseResumeVersion: 1,
          ...(advertiseVersion ? { executionContextVersion: 1 as const } : {}),
          runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
        };
      }
      if (op.kind === "release") {
        return { kind: "released", taskId: "antigravity-task-1" };
      }
      if (op.kind === "resume") {
        return { kind: "resumed", taskId: "antigravity-task-1" };
      }
      return { kind: "accepted", taskId: "antigravity-task-1" };
    });

    const makeTarget = (outcome: "created" | "resumed") => ({
      kind: "remote" as const,
      transport: "sandbox" as const,
      environmentId: "env-unikraft",
      remoteCwd: "/workspace",
      leaseId: "lease-ag-1",
      sandboxLeaseAcquisition: { outcome, providerLeaseId: "antigravity-task-1" },
      runnerTask: runnerTask as never,
    });

    const sharedOptions = {
      runnerInstanceId: `runner-${suffix}`,
      useRunnerd: true,
      runnerIngressAuthorized: true,
      managedAiAccountIdentity: "grant-google:user-1:secret-1:0",
      managedAiCredentialIdentity: "grant-google:user-1:gen-1",
      runnerEnvironment: { GEMINI_API_KEY: "fixture-gemini-key" },
    };

    // Turn 1 establishes and retains the warm Antigravity plugin task owner.
    await executePaperclipNativeSession({
      ...sharedOptions,
      runnerExecutionTarget: makeTarget("created") as never,
      db: createLeaseDb(first),
      execution: first,
    });

    // Turn 2 reuses the retained warm Antigravity plugin task owner and exercises both
    // supportsWarmSandboxExecutionContext branches (claim-time creation + describe handoff).
    isFollowUp = true;
    await executePaperclipNativeSession({
      ...sharedOptions,
      runnerExecutionTarget: makeTarget("resumed") as never,
      db: createLeaseDb(second, first),
      execution: second,
    });

    expect(observedContexts).toHaveLength(1);
    expect(observedContexts[0]!.pluginSupported).toBe(advertiseVersion);
    // After executePaperclipNativeSession settles, both paths must close the startup context cleanly.
    expect(observedContexts[0]!.active).toBe(false);
    expect(warmSession.release).toHaveBeenCalled();
    expect(rebind).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: "populates releasedSource during remoteWarmRecovery for qualified Antigravity when plugin advertises releaseResumeVersion=1",
      harness: "antigravity" as const,
      driftedDigest: false,
      expectReleasedSource: true,
    },
    {
      name: "populates releasedSource during remoteWarmRecovery for qualified Claude when plugin advertises releaseResumeVersion=1",
      harness: "claude" as const,
      driftedDigest: false,
      expectReleasedSource: true,
    },
    {
      name: "withholds releasedSource during remoteWarmRecovery when Claude profile commandDigest drifted",
      harness: "claude" as const,
      driftedDigest: true,
      expectReleasedSource: false,
    },
  ])("$name", async ({ harness, driftedDigest, expectReleasedSource }) => {
    const root = await mkdtemp(join(tmpdir(), `paperclip-remote-warm-released-${harness}-`));
    tempDirs.push(root);
    await mkdir(join(root, "state"), { recursive: true });
    await mkdir(join(root, "instructions"), { recursive: true });
    await writeFile(join(root, "instructions", "AGENTS.md"), "# instructions\n", "utf8");
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(root, "state"));
    vi.spyOn(antigravityRelease, "antigravityReleasePending").mockReturnValue(false);
    vi.spyOn(antigravityConnectionPolicy, "antigravityConnectionRefusal").mockReturnValue(null);
    vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
    vi.spyOn(runtimeApi, "resolveLocalRuntimeApiUrl").mockReturnValue("http://127.0.0.1:3100");

    const suffix = `${harness}-${driftedDigest ? "drifted" : "qualified"}`;
    const baseFirst = createAntigravityExecution(root, suffix, `run-${suffix}-1`);
    const baseSecond = createAntigravityExecution(root, suffix, `run-${suffix}-2`);
    const { permissionPolicy: _permissionPolicy, ...claudeProfile } = QUALIFIED_ACPX_PROFILES.claude;
    const providerForRun =
      harness === "claude"
        ? {
            kind: "acpx" as const,
            agent: "claude" as const,
            model: "claude-sonnet-4-6",
            permissionMode: "approve-all" as const,
            profile: driftedDigest ? { ...claudeProfile, commandDigest: `sha256:${"0".repeat(64)}` } : claudeProfile,
          }
        : driftedDigest && baseFirst.provider.kind === "acpx" && baseFirst.provider.profile
          ? {
              ...baseFirst.provider,
              profile: { ...baseFirst.provider.profile, commandDigest: `sha256:${"0".repeat(64)}` },
            }
          : baseFirst.provider;
    const first = { ...baseFirst, provider: providerForRun } as NativeExecutionInput;
    const second = { ...baseSecond, provider: providerForRun } as NativeExecutionInput;

    const durableIdentity = {
      runId: first.binding.runId,
      normalizedSessionId: first.session.normalizedSessionId!,
      runnerInstanceId: `runner-${suffix}`,
      environmentLeaseId: "lease-ag-1",
      turnId: "prior-turn",
      itemId: "prior-item",
    };
    const stateRoot = scopedRunnerdStateRoot(second);
    await mkdir(join(stateRoot, "control-plane"), { recursive: true });
    await mkdir(join(stateRoot, "runner"), { recursive: true });
    await writeFile(
      join(stateRoot, "control-plane", "control-plane-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.control-plane-state.v1",
        identity: durableIdentity,
        commands: [{ commandId: "cmd-1", controllerSeq: 1, type: "turn.start", status: "completed" }],
        committedEvents: [{ eventType: "run.terminal", envelope: durableIdentity }],
      }),
      "utf8",
    );
    await writeFile(
      join(stateRoot, "runner", "runner-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.state.v1",
        ...durableIdentity,
        lifecycle: "ready",
        outbox: [],
        pendingTerminalDelivery: null,
        pendingProviderCleanup: null,
      }),
      "utf8",
    );

    await closeIdleWarmNativeSessionsForRestart();
    vi.spyOn(remoteWarmRecoveryRuntime, "inspectRemoteWarmSessionRecovery").mockResolvedValue({
      identity: durableIdentity,
      reuseProcess: true,
      previousExecution: first,
      checkpoint: {
        driverKind: "acpx_runtime",
        driverSessionId: "driver-session-1",
        providerSessionId: "provider-session-1",
        identity: {
          companyId: first.binding.companyId,
          agentId: first.binding.agentId,
          issueId: first.binding.issueId,
          runId: first.binding.runId,
          sessionId: first.session.normalizedSessionId!,
        },
      } as never,
      remote: { providerLeaseId: "antigravity-task-1", remoteCwd: "/workspace" },
      revalidate: async () => undefined,
    });

    const recoveredSession = {
      close: vi.fn(async () => undefined),
      release: vi.fn(async () => durableIdentity),
    };
    mockBackendState.createBackend.mockImplementationOnce(() => ({
      descriptor: () => ({ driverKind: "acpx_runtime", protocolVersion: 1 }),
      openSession: vi.fn(),
      recoverSession: vi.fn(async () => ({ recovered: true, session: recoveredSession })),
    }));
    mockBackendState.execute.mockReset().mockResolvedValue({
      result: { summary: "done" },
      terminal: { runTerminalState: "succeeded" },
      turnId: `turn-${second.binding.runId}`,
      normalizedSessionId: second.session.normalizedSessionId,
      providerSessionId: "provider-session-1",
      driverKind: "acpx_runtime",
      driverVersion: "1",
      nativeEventCount: 1,
      highestContiguousSourceSeq: 1,
      usage: null,
    });

    const createOwner = pluginTaskRuntime.createPluginRunnerTaskOwner;
    const observedOwnerInputs: Array<Parameters<typeof createOwner>[0]> = [];
    vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner").mockImplementation(ownerInput => {
      observedOwnerInputs.push(ownerInput);
      return createOwner(ownerInput);
    });

    const runnerTask = vi.fn(async (op: { kind: string }) => {
      if (op.kind === "describe") {
        return {
          kind: "description",
          taskId: "antigravity-task-1",
          warmTaskVersion: 1,
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          releaseResumeVersion: 1,
          runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
        };
      }
      if (op.kind === "release") {
        return { kind: "released", taskId: "antigravity-task-1" };
      }
      if (op.kind === "release") {
        return { kind: "released", taskId: "antigravity-task-1" };
      }
      if (op.kind === "resume") {
        return { kind: "resumed", taskId: "antigravity-task-1" };
      }
      return { kind: "accepted", taskId: "antigravity-task-1" };
    });

    await executePaperclipNativeSession({
      runnerInstanceId: `runner-${suffix}`,
      useRunnerd: true,
      runnerIngressAuthorized: true,
      managedAiAccountIdentity: "grant-account:user-1:secret-1:0",
      managedAiCredentialIdentity: "grant-account:user-1:gen-1",
      runnerEnvironment:
        harness === "claude"
          ? { ANTHROPIC_API_KEY: "fixture-anthropic-key" }
          : { GEMINI_API_KEY: "fixture-gemini-key" },
      runnerExecutionTarget: {
        kind: "remote",
        transport: "sandbox",
        environmentId: "env-unikraft",
        remoteCwd: "/workspace",
        leaseId: "lease-ag-1",
        sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "antigravity-task-1" },
        runnerTask: runnerTask as never,
      } as never,
      db: createLeaseDb(second, first),
      execution: second,
    });
    await closeIdleWarmNativeSessionsForRestart();

    expect(observedOwnerInputs).toHaveLength(1);
    if (expectReleasedSource) {
      expect(observedOwnerInputs[0]!.releasedSource).toEqual(durableIdentity);
    } else {
      expect(observedOwnerInputs[0]!.releasedSource).toBeUndefined();
    }
  });
});
