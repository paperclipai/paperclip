import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  toolApplications,
  toolCatalogEntries,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  type Db,
} from "@paperclipai/db";
import { canonicalNativeRuntimeContextDigest } from "../../vendor/paperclip-runner/index.js";
import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "../../__tests__/helpers/embedded-postgres.js";
import { recoveryPostgresSupport as support, startRecoveryPostgres } from "../../__tests__/helpers/recovery-postgres.js";
import { createAgentIdentityRedactor } from "../agent-identity-redaction.js";
import { createAdapterExecutionControl } from "../adapter-execution-control.js";
import { executionWorkspaceService } from "../execution-workspaces.js";
import { instanceSettingsService } from "../instance-settings.js";
import { workspaceOperationService } from "../workspace-operations.js";
import { buildNativeExecutionInput } from "../native-runtime/native-execution-input.js";
import { executePaperclipNativeSession } from "../native-runtime/native-session-executor.js";
import {
  nativeToolContractFingerprintForTarget,
  rebindNativeSessionCheckpoint,
} from "../native-runtime/native-session-resume.js";
import { resolveNativeRuntimeMcpSnapshot } from "../native-runtime/runtime-context.js";
import { nativeRuntimeContextFixture } from "../native-runtime/runtime-context.test-fixture.js";
import { resolveHeartbeatNativeRuntimeMode } from "../native-runtime/runtime-mode.js";
import { createHeartbeatRunState } from "./run-state.js";
import { executeHeartbeatRuntime, type HeartbeatRuntimeExecutionInput } from "./runtime-execution.js";
import { buildEffectiveRunSessionConfigMetadata } from "./workspaces.js";

vi.mock("../native-runtime/native-session-executor.js", async original => ({
  ...await original<typeof import("../native-runtime/native-session-executor.js")>(),
  executePaperclipNativeSession: vi.fn(),
}));

const PREVIOUS_RELEASE_PRECONFIGURED_MCP_DIGEST = createHash("sha256").update("preconfigured").digest("hex");

function withMcpSnapshot(
  base: ReturnType<typeof nativeRuntimeContextFixture>,
  mcp: ReturnType<typeof nativeRuntimeContextFixture>["mcp"],
) {
  const withoutAggregate = {
    prompt: base.prompt,
    instructions: base.instructions,
    skills: base.skills,
    mcp,
  };
  return {
    ...withoutAggregate,
    aggregateDigest: canonicalNativeRuntimeContextDigest(withoutAggregate),
  };
}

describe.skipIf(!support.supported)("preconfigured-home assigned MCP handoff and upgrade cutover", () => {
  let database: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: Db;
  let home: string;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "paperclip-preconfigured-mcp-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_API_URL", "https://paperclip.example.test");
    database = await startRecoveryPostgres("paperclip-preconfigured-mcp");
    db = createDb(database.connectionString);
    await db.execute(sql`set client_min_messages = warning`);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
    vi.unstubAllEnvs();
    if (home) await rm(home, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await db.execute(sql`truncate table companies restart identity cascade`);
    vi.clearAllMocks();
    vi.mocked(executePaperclipNativeSession).mockResolvedValue({ exitCode: 0, signal: null, timedOut: false });
  });

  async function seedAssignedNotionConnection(companyId: string, agentId: string) {
    const [application] = await db.insert(toolApplications).values({
      companyId,
      applicationKey: `notion-${randomUUID().slice(0, 8)}`,
      name: "Notion",
      type: "mcp_http",
      status: "active",
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId,
      applicationId: application!.id,
      name: "Notion",
      uid: `notion/${randomUUID()}`,
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      config: { url: "https://mcp.notion.com/mcp" },
    }).returning();
    await db.insert(toolCatalogEntries).values({
      companyId,
      applicationId: application!.id,
      connectionId: connection!.id,
      name: "notion-fetch",
      toolName: "notion-fetch",
      title: "Fetch Notion page",
      description: "Read a Notion page",
      status: "active",
      versionHash: createHash("sha256").update("notion-fetch").digest("hex"),
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
    });
    const [profile] = await db.insert(toolProfiles).values({
      companyId,
      profileKey: `app:${connection!.id}`,
      name: "Notion access",
      defaultAction: "deny",
    }).returning();
    await db.insert(toolProfileEntries).values({
      companyId,
      profileId: profile!.id,
      selectorType: "connection",
      effect: "include",
      applicationId: application!.id,
      connectionId: connection!.id,
    });
    await db.insert(toolProfileBindings).values({
      companyId,
      profileId: profile!.id,
      targetType: "agent",
      targetId: agentId,
    });
    await db.insert(toolConnectionInstalls).values({
      companyId,
      connectionId: connection!.id,
      targetType: "agent",
      targetId: agentId,
    });
    return connection!;
  }

  async function buildRuntimeInput(options: {
    mcp: ReturnType<typeof nativeRuntimeContextFixture>["mcp"];
    provider?: "codex" | "acpx";
    seedConnection?: boolean;
  }) {
    const provider = options.provider ?? "codex";
    const [company] = await db.insert(companies).values({
      name: "Preconfigured MCP lab",
      issuePrefix: "PMC",
    }).returning();
    const adapterConfig = provider === "acpx"
      ? { provider: "acpx", acpxAgent: "claude", acpxPermissionMode: "approve-all", homeMode: "preconfigured" }
      : { provider: "codex", homeMode: "preconfigured" };
    const [agent] = await db.insert(agents).values({
      companyId: company!.id,
      name: "Records Architect",
      status: "running",
      adapterType: "paperclip_runner",
      adapterConfig,
    }).returning();
    if (options.seedConnection) {
      await seedAssignedNotionConnection(company!.id, agent!.id);
    }
    const [issue] = await db.insert(issues).values({
      companyId: company!.id,
      title: "Inspect Notion campaigns",
      assigneeAgentId: agent!.id,
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company!.id,
      agentId: agent!.id,
      issueId: issue!.id,
      scopeKind: "issue",
      status: "running",
      runtimeMode: "native",
    }).returning();

    const runtimeContext = withMcpSnapshot(nativeRuntimeContextFixture(), options.mcp);
    const nativeExecution = buildNativeExecutionInput({
      companyId: company!.id,
      agentId: agent!.id,
      runId: run!.id,
      issue: issue!,
      taskPrompt: issue!.title,
      workspace: { id: run!.id, cwd: home, repoUrl: null, repoRef: null, branchName: null },
      normalizedSessionId: null,
      provider,
      model: provider === "acpx" ? "claude-opus-5-5" : "gpt-6.1-sol",
      ...(provider === "acpx" ? { acpxAgent: "claude" as const, acpxPermissionMode: "approve-all" as const } : {}),
      homeMode: "preconfigured",
      runtimeContext,
      completionContract: {
        id: randomUUID(),
        sha256: "a".repeat(64),
        schemaVersion: "paperclip.completion-contract.v1",
        contract: {
          revision: "1",
          objective: issue!.title,
          criteria: [{ id: "output", requirement: issue!.title }],
        },
      },
    });
    const state = createHeartbeatRunState(db);
    const executionControl = createAdapterExecutionControl();
    const adapter = {
      type: "process",
      label: "Test process",
      testEnvironment: vi.fn(),
      execute: vi.fn<HeartbeatRuntimeExecutionInput["runtime"]["adapter"]["execute"]>(async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
      })),
    };
    const input: HeartbeatRuntimeExecutionInput = {
      run: run!,
      agent: agent!,
      options: {},
      task: {
        issueRef: issue!,
        issueContext: null,
        context: {},
        issueId: issue!.id,
        taskKey: issue!.id,
        executionContinuation: null,
      },
      runtime: {
        nativeExecution,
        nativeRunnerInstanceId: randomUUID(),
        getNativeFreshSessionHandoff: undefined,
        nativeRuntimeResolution: resolveHeartbeatNativeRuntimeMode({
          persisted: run!,
          enabled: true,
          grokEnabled: false,
          dotEnabled: false,
          runtimeConfig: { homeMode: "preconfigured" },
          adapterConfig: agent!.adapterConfig,
          agent: agent!,
          issue: issue!,
          target: null,
          workspaceId: null,
        }),
        adapter,
        runtimeForAdapter: { taskKey: issue!.id, sessionId: null, sessionParams: null, sessionDisplayId: null },
        getFreshSessionHandoff: undefined,
        runOptions: {},
      },
      workspace: {
        persistedExecutionWorkspace: null,
        executionWorkspace: {
          baseCwd: home,
          cwd: home,
          source: "agent_home",
          projectId: null,
          workspaceId: null,
          repoUrl: null,
          repoRef: null,
          strategy: "project_primary",
          branchName: null,
          worktreePath: null,
          warnings: [],
          created: false,
          branchCreatedByRuntime: false,
        },
        executionTarget: null,
        nativeWorkspaceSync: null,
        workspaceRestoreSource: undefined,
        remoteExecution: null,
        workspaceOperationRecorder: workspaceOperationService(db).createRecorder({
          companyId: company!.id,
          heartbeatRunId: run!.id,
          issueId: issue!.id,
        }),
      },
      config: {
        runtimeConfig: { homeMode: "preconfigured" },
        resolvedConfig: adapterConfig,
        managedAiRuntime: undefined,
        resolvedInstanceSettings: {
          experimental: {
            enableWorkspaceBranchReconcileForward: false,
            enableWorkspaceDirtyQuarantineRepair: false,
          },
        },
        configuredTaskEnvironment: {},
        adapterEnv: {},
        agentIdentity: undefined,
        runtimeEnv: {},
        useHostGitHub: false,
        githubSelection: { configured: false },
      },
      session: {
        runtimeSessionParamsForAdapter: null,
        configuredModel: null,
        sessionConfigMetadata: await buildEffectiveRunSessionConfigMetadata({
          adapterType: agent!.adapterType,
          effectiveAdapterConfig: adapterConfig,
          agentRuntimeConfig: {},
          issueOverrides: null,
          workspaceConfig: null,
          environment: null,
          environmentEnv: null,
          projectEnv: null,
          routineEnv: null,
          runtimeSkills: [],
        }),
        goalCheckpointSession: { current: null },
      },
      instructions: {
        instructionCopy: null,
        getInstructionSave: () => null,
        nativeInstructionWorkingCopy: () => undefined,
        collectStoppedInstructions: async () => {},
        nativeInstructionReservation: null,
        releaseInstructionCopy: vi.fn(async () => {}),
      },
      trace: {
        providerTraceCapture: null,
        nativeRunnerPreparationSpans: [],
        attestedQuestionResponseAtMs: null,
        attemptStartedAtMs: Date.now(),
        environmentAcquireStartedAtMs: Date.now(),
        environmentRealizeEndedAtMs: Date.now(),
      },
      control: {
        executionControl,
        executionPhaseContext: { onExecutionPhase: executionControl.phases.enter },
        dispatchResolvedInteractionContinuationWithAtomicGate: async dispatch => ({
          dispatched: true,
          resultPromise: dispatch(vi.fn()),
        }),
      },
      output: {
        identityRedactor: createAgentIdentityRedactor(),
        appendIdentityRedactedLog: vi.fn(async () => {}),
        onLog: vi.fn(async () => {}),
        onAdapterEvent: vi.fn(async () => {}),
        onAdapterMeta: vi.fn(async () => {}),
      },
      services: {
        ...state,
        executionWorkspacesSvc: executionWorkspaceService(db),
        instanceSettings: instanceSettingsService(db),
        envOrchestrator: { releaseForRun: vi.fn() },
        cancelRunInternal: vi.fn(),
        enqueueWakeup: vi.fn(),
        persistRunProcessMetadata: vi.fn(),
        recordCurrentHeartbeatRunRuntimeProgress: vi.fn(),
        dispatchPendingNativeStatusWakeups: vi.fn(),
      },
      effects: {
        onUsageCaptureReady: vi.fn(),
        onNativeDispatchStarted: vi.fn(),
        onTaskSessionPublicationReady: vi.fn(),
        onLegacyAdapterEntered: vi.fn(),
        onWorkspaceRestoreFailure: vi.fn(),
        onProviderResourceDisposition: vi.fn(),
        onNativeWorkspaceFinalizeScheduled: vi.fn(),
        onNativeSessionResumeScheduled: vi.fn(),
        onNativeOwnershipHeld: vi.fn(),
      },
    };
    return { company: company!, agent: agent!, issue: issue!, run: run!, nativeExecution, input };
  }

  it("provisions and delivers Paperclip-assigned MCP server bindings for preconfigured-home native runs", async () => {
    const [company] = await db.insert(companies).values({
      name: "Live MCP company",
      issuePrefix: "LMC",
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company!.id,
      name: "Records Architect",
      status: "running",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", acpxAgent: "claude", acpxPermissionMode: "approve-all", homeMode: "preconfigured" },
    }).returning();
    await seedAssignedNotionConnection(company!.id, agent!.id);
    const [issue] = await db.insert(issues).values({
      companyId: company!.id,
      title: "Read Notion databases",
      assigneeAgentId: agent!.id,
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company!.id,
      agentId: agent!.id,
      issueId: issue!.id,
      scopeKind: "issue",
      status: "running",
      runtimeMode: "native",
    }).returning();

    const mcp = await resolveNativeRuntimeMcpSnapshot({
      db,
      agent: agent!,
      runId: run!.id,
    });
    expect(mcp.bindingId).toBe(`native-mcp:${run!.id}`);

    const { input } = await buildRuntimeInput({ mcp, provider: "acpx", seedConnection: false });
    // Re-point the prepared execution input to the seeded company/agent/run that owns the Notion grant.
    input.run = run!;
    input.agent = agent!;
    input.task.issueRef = issue!;
    input.task.issueId = issue!.id;
    input.task.taskKey = issue!.id;
    input.runtime.nativeExecution = buildNativeExecutionInput({
      companyId: company!.id,
      agentId: agent!.id,
      runId: run!.id,
      issue: issue!,
      taskPrompt: issue!.title,
      workspace: { id: run!.id, cwd: home, repoUrl: null, repoRef: null, branchName: null },
      normalizedSessionId: null,
      provider: "acpx",
      model: "claude-opus-5-5",
      acpxAgent: "claude",
      acpxPermissionMode: "approve-all",
      homeMode: "preconfigured",
      runtimeContext: withMcpSnapshot(nativeRuntimeContextFixture(), mcp),
      completionContract: {
        id: randomUUID(),
        sha256: "a".repeat(64),
        schemaVersion: "paperclip.completion-contract.v1",
        contract: {
          revision: "1",
          objective: issue!.title,
          criteria: [{ id: "output", requirement: issue!.title }],
        },
      },
    });
    input.workspace.workspaceOperationRecorder = workspaceOperationService(db).createRecorder({
      companyId: company!.id,
      heartbeatRunId: run!.id,
      issueId: issue!.id,
    });

    expect(await executeHeartbeatRuntime(db, input)).toMatchObject({ dispatched: true });
    expect(executePaperclipNativeSession).toHaveBeenCalledWith(expect.objectContaining({
      runnerEnvironment: expect.objectContaining({
        PAPERCLIP_NATIVE_MCP_NAME: expect.any(String),
        PAPERCLIP_NATIVE_MCP_URL: expect.stringMatching(/^https:\/\/paperclip\.example\.test\/mcp\/gateways\//),
        PAPERCLIP_NATIVE_MCP_TOKEN: expect.any(String),
      }),
    }));
  });

  it("keeps a restarted previous-release preconfigured run dispatchable without injecting unpinned MCP bindings", async () => {
    // Simulates a deploy/restart landing mid-run on a run whose persisted
    // nativeExecutionInput was written by the previous release with
    // digest = sha256("preconfigured") and bindingId = null while an assigned
    // Notion connection is already active in the database.
    const { input } = await buildRuntimeInput({
      provider: "acpx",
      seedConnection: true,
      mcp: {
        assignmentSetId: `sha256:${PREVIOUS_RELEASE_PRECONFIGURED_MCP_DIGEST}`,
        digest: PREVIOUS_RELEASE_PRECONFIGURED_MCP_DIGEST,
        bindingId: null,
      },
    });

    expect(await executeHeartbeatRuntime(db, input)).toMatchObject({ dispatched: true });
    const dispatchCall = vi.mocked(executePaperclipNativeSession).mock.calls[0]?.[0];
    expect(dispatchCall?.runnerEnvironment?.PAPERCLIP_NATIVE_MCP_URL).toBeUndefined();
    expect(dispatchCall?.runnerEnvironment?.PAPERCLIP_NATIVE_MCP_TOKEN).toBeUndefined();
  });

  it("handles next-turn resume from previous-release preconfigured MCP state according to provider tool-refresh capability", async () => {
    const [company] = await db.insert(companies).values({
      name: "Upgrade cutover company",
      issuePrefix: "UCC",
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company!.id,
      name: "Records Architect",
      status: "running",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", acpxAgent: "claude", acpxPermissionMode: "approve-all", homeMode: "preconfigured" },
    }).returning();
    await seedAssignedNotionConnection(company!.id, agent!.id);
    const [issue] = await db.insert(issues).values({
      companyId: company!.id,
      title: "Continue after upgrade",
      assigneeAgentId: agent!.id,
    }).returning();

    const previousRunId = randomUUID();
    const currentRunId = randomUUID();
    const workspaceId = randomUUID();
    const normalizedSessionId = randomUUID();
    const [currentRun] = await db.insert(heartbeatRuns).values({
      id: currentRunId,
      companyId: company!.id,
      agentId: agent!.id,
      issueId: issue!.id,
      scopeKind: "issue",
      status: "running",
      runtimeMode: "native",
    }).returning();

    const baseContext = nativeRuntimeContextFixture();
    const previousContext = withMcpSnapshot(baseContext, {
      assignmentSetId: `sha256:${PREVIOUS_RELEASE_PRECONFIGURED_MCP_DIGEST}`,
      digest: PREVIOUS_RELEASE_PRECONFIGURED_MCP_DIGEST,
      bindingId: null,
    });
    const currentMcp = await resolveNativeRuntimeMcpSnapshot({
      db,
      agent: agent!,
      runId: currentRun!.id,
    });
    expect(currentMcp.bindingId).toBe(`native-mcp:${currentRun!.id}`);
    const currentContext = withMcpSnapshot(baseContext, currentMcp);

    const buildPreviousRun = (provider: "acpx" | "codex") => {
      const previousExecution = buildNativeExecutionInput({
        companyId: company!.id,
        agentId: agent!.id,
        runId: previousRunId,
        issue: issue!,
        taskPrompt: issue!.title,
        workspace: { id: workspaceId, cwd: home, repoUrl: null, repoRef: null, branchName: null },
        normalizedSessionId,
        provider,
        model: provider === "acpx" ? "claude-opus-5-5" : "gpt-6.1-sol",
        ...(provider === "acpx" ? { acpxAgent: "claude" as const, acpxPermissionMode: "approve-all" as const } : {}),
        homeMode: "preconfigured",
        runtimeContext: previousContext,
        completionContract: {
          id: randomUUID(),
          sha256: "a".repeat(64),
          schemaVersion: "paperclip.completion-contract.v1",
          contract: {
            revision: "1",
            objective: issue!.title,
            criteria: [{ id: "output", requirement: issue!.title }],
          },
        },
      });
      const currentExecution = buildNativeExecutionInput({
        companyId: company!.id,
        agentId: agent!.id,
        runId: currentRunId,
        issue: issue!,
        taskPrompt: issue!.title,
        workspace: { id: workspaceId, cwd: home, repoUrl: null, repoRef: null, branchName: null },
        normalizedSessionId,
        provider,
        model: provider === "acpx" ? "claude-opus-5-5" : "gpt-6.1-sol",
        ...(provider === "acpx" ? { acpxAgent: "claude" as const, acpxPermissionMode: "approve-all" as const } : {}),
        homeMode: "preconfigured",
        runtimeContext: currentContext,
        completionContract: {
          id: randomUUID(),
          sha256: "a".repeat(64),
          schemaVersion: "paperclip.completion-contract.v1",
          contract: {
            revision: "1",
            objective: issue!.title,
            criteria: [{ id: "output", requirement: issue!.title }],
          },
        },
      });
      const driverKind = provider === "acpx" ? "acpx_runtime" : "codex_app_server";
      const previousRun = {
        id: previousRunId,
        companyId: company!.id,
        agentId: agent!.id,
        nativeSessionId: normalizedSessionId,
        status: "succeeded",
        resultJson: {
          nativeTerminal: {
            schema: "paperclip.prp.terminal.v1",
            runTerminalState: "succeeded",
            turnTerminalState: "completed",
            reportedWorkDisposition: "done",
          },
        },
        runnerProfileJson: {
          mode: "native",
          backend: driverKind,
          protocolVersion: 1,
          nativeToolContractFingerprint: nativeToolContractFingerprintForTarget("local", provider),
          nativeExecutionInput: previousExecution,
          sessionCheckpoint: {
            driverKind,
            backendKind: "runner",
            sessionId: `paperclip-${previousRunId}`,
            activeTurnId: null,
            cursor: "42",
            goal: null,
            identity: {
              companyId: company!.id,
              agentId: agent!.id,
              issueId: issue!.id,
              runId: previousRunId,
              sessionId: normalizedSessionId,
            },
            lineage: [{ threadId: `paperclip-${previousRunId}`, parentThreadId: null, providerSessionId: "provider-session-1", depth: 0, role: null, nickname: null, status: "unknown" }],
            terminalTurns: [],
            terminal: {
              schema: "paperclip.prp.terminal.v1",
              runTerminalState: "succeeded",
              turnTerminalState: "completed",
              reportedWorkDisposition: "done",
            },
          },
        },
      };
      return { previousRun, currentExecution };
    };

    // ACPX Claude supports refreshing tools on resume: previous-release preconfigured
    // session resumes in place with the newly resolved MCP assignment.
    const claude = buildPreviousRun("acpx");
    const claudeRebound = rebindNativeSessionCheckpoint({
      previousRun: claude.previousRun,
      currentExecution: claude.currentExecution,
      executionTargetKind: "local",
      toolRefreshOnResume: true,
    });
    expect(claudeRebound).not.toBeNull();
    expect(claudeRebound?.identity.sessionId).toBe(normalizedSessionId);
    expect(claudeRebound?.identity.runId).toBe(currentRunId);

    // Native Codex cannot refresh dynamic tools on thread/resume: previous-release
    // preconfigured session rotates cleanly to a fresh session instead of resuming
    // with stale empty tool declarations.
    const codex = buildPreviousRun("codex");
    const codexRebound = rebindNativeSessionCheckpoint({
      previousRun: codex.previousRun,
      currentExecution: codex.currentExecution,
      executionTargetKind: "local",
      toolRefreshOnResume: false,
    });
    expect(codexRebound).toBeNull();
  });
});
