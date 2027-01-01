import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  completionContracts,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  environments,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  type Db,
} from "@paperclipai/db";
import { environmentTaskOperationSchema } from "@paperclipai/plugin-sdk";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { nativeSha256 } from "./canonical.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import {
  nativeRunnerCheckpointRegistration,
} from "./native-runner-checkpoint.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";
import { createUnconfirmedPluginCheckpointError } from "../environment-task-runtime.js";
import { resolvePluginTaskResume } from "../plugin-task-resume.js";
import { remoteTerminationReceipt } from "../remote-execution-termination.js";
import { SAME_RUN_RESUME_DISPOSITION } from "./same-run-resume-disposition.js";
import { currentNativeControllerIdentity } from "./native-restart-recovery.js";
import { DurablePrpControlPlane } from "../../vendor/paperclip-runner/index.js";

const mockState = vi.hoisted(() => ({
  localRuntimeApiUrl: vi.fn(() => "http://127.0.0.1:43219"),
  actualCreateTransport: undefined as
    | ((options: Record<string, unknown>) => {
        transport: {
          request: (method: string, params: Record<string, unknown>) => Promise<unknown>;
          close?: () => Promise<void>;
        };
      })
    | undefined,
  createTransport: vi.fn((options: Record<string, unknown>) => ({
    transport: { options },
  })),
  createBackend: vi.fn(
    (
      _input: unknown,
      options: {
        runnerInstanceId?: string;
        codexTransportFactory?: () => unknown;
      },
    ) => ({
      kind: "test-backend",
      options,
      descriptor: () => ({
        kind: "test-descriptor",
        runnerInstanceId: options.runnerInstanceId,
      }),
      openSession: vi.fn(async () => ({
        identity: () => ({ sessionId: "session" }),
        close: async () => undefined,
      })),
    }),
  ),
}));

vi.mock("../../runtime-api.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../runtime-api.js")>(),
  resolveLocalRuntimeApiUrl: mockState.localRuntimeApiUrl,
}));

vi.mock("../../vendor/paperclip-runner/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../vendor/paperclip-runner/index.js")>();
  mockState.actualCreateTransport = actual.createRunnerdCodexTransport as unknown as typeof mockState.actualCreateTransport;
  return {
    ...actual,
    createNativeSessionBackend: mockState.createBackend,
    createRunnerdCodexTransport: mockState.createTransport,
  };
});

import {
  createRunnerdBackend,
  migrateRunnerdStateRootForExecution,
  recoverPluginRunnerCheckpoint,
  scopedRunnerdStateRoot,
} from "./native-session-executor.js";
import { verifyPluginRunnerTaskReattachment } from "./plugin-runner-task.js";

const support = await getEmbeddedPostgresTestSupport();
const databaseSuite = support.supported ? describe : describe.skip;

function makeExecution(input: {
  companyId: string;
  agentId: string;
  issueId: string;
  runId: string;
  workspaceId: string;
  normalizedSessionId: string;
  lifecycleMode?: "warm" | "per_turn";
  runtimeContext?: ReturnType<typeof nativeRuntimeContextFixture>;
}) {
  return buildNativeExecutionInput({
    companyId: input.companyId,
    runId: input.runId,
    issue: {
      id: input.issueId,
      identifier: "TEST-1",
      title: "Plugin resume cold fallback test",
      description: null,
      workMode: "standard",
    },
    taskPrompt: "Continue the task",
    agentId: input.agentId,
    workspace: {
      id: input.workspaceId,
      cwd: "/tmp/plugin-resume-ws",
      repoUrl: null,
      repoRef: null,
      branchName: null,
    },
    normalizedSessionId: input.normalizedSessionId,
    provider: "codex",
    model: "gpt-5",
    lifecyclePolicy:
      input.lifecycleMode === "warm"
        ? { mode: "warm", idleTimeoutMs: 300_000 }
        : { mode: "per_turn", idleTimeoutMs: null },
    completionContract: {
      id: randomUUID(),
      sha256: `sha256:${"a".repeat(64)}`,
      schemaVersion: "paperclip.run-result.v1",
      contract: {
        revision: "v1",
        objective: "Complete task",
        criteria: [{ id: "done", requirement: "Done" }],
      },
    },
    runtimeContext: input.runtimeContext ?? nativeRuntimeContextFixture(),
  });
}

databaseSuite("plugin resume and bootstrap cold fallback", () => {
  let db: Db;
  let stopDb: (() => Promise<void>) | undefined;
  let previousHome: string | undefined;
  const tempHomes: string[] = [];
  const createdRunRoots: string[] = [];

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("plugin-resume-cold-fallback");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await stopDb?.();
  });

  afterEach(() => {
    if (previousHome !== undefined) {
      process.env.PAPERCLIP_HOME = previousHome;
      previousHome = undefined;
    } else {
      delete process.env.PAPERCLIP_HOME;
    }
    for (const root of createdRunRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
    for (const home of tempHomes.splice(0)) {
      rmSync(home, { recursive: true, force: true });
    }
    mockState.createBackend.mockClear();
    mockState.createTransport.mockClear();
  });

  function ensurePrivateRoot(root: string, subdirs: string[]) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    for (const sub of subdirs) {
      const full = join(root, sub);
      mkdirSync(full, { recursive: true, mode: 0o700 });
      chmodSync(full, 0o700);
    }
  }

  function useIsolatedPaperclipHome() {
    const home = join(tmpdir(), `paperclip-plugin-resume-${randomUUID()}`);
    mkdirSync(home, { recursive: true });
    if (previousHome === undefined) previousHome = process.env.PAPERCLIP_HOME;
    process.env.PAPERCLIP_HOME = home;
    tempHomes.push(home);
    return home;
  }

  async function seedBase(label: string) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const environmentId = randomUUID();
    const workspaceId = randomUUID();
    const normalizedSessionId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Co ${label}`,
      issuePrefix: `T${companyId.slice(0, 7).replace(/-/g, "").toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `Agent ${label}`,
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: `Issue ${label}`,
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: `Env ${label} ${environmentId}`,
      driver: "plugin",
      config: { pluginKey: "plugin.fixture", driverKey: "tasks", driverConfig: {} },
    });
    return { companyId, agentId, issueId, environmentId, workspaceId, normalizedSessionId };
  }

  async function writeBootstrapRetryDbState(input: {
    base: Awaited<ReturnType<typeof seedBase>>;
    execution: ReturnType<typeof makeExecution>;
    runnerInstanceId: string;
    leaseOwner: string;
    bootId: string;
    withCheckpoint: boolean;
    attempt1LeaseId: string;
    attempt1LeaseMetadata: Record<string, unknown>;
    attempt2LeaseId: string;
  }) {
    const { base, execution, runnerInstanceId, leaseOwner, bootId } = input;
    const now = new Date();
    const future = new Date(now.getTime() + 600_000);
    await db.insert(heartbeatRuns).values({
      id: execution.binding.runId,
      companyId: base.companyId,
      agentId: base.agentId,
      issueId: base.issueId,
      nativeIssueId: base.issueId,
      nativeSessionId: base.normalizedSessionId,
      invocationSource: "manual",
      runtimeMode: "native",
      status: "running",
      runnerInstanceId,
      runnerProfileJson: {
        nativeExecutionInput: execution,
      },
    });
    await db.insert(nativeRunFinalizations).values({
      runId: execution.binding.runId,
      companyId: base.companyId,
      issueId: base.issueId,
      attempt: 2,
      phase: "observed",
      recoveryState: "awaiting_same_run_resume",
      leaseOwner,
      leaseExpiresAt: future,
      controllerBootId: bootId,
      controllerGeneration: 2,
      recoveryHistory: [
        {
          disposition: SAME_RUN_RESUME_DISPOSITION,
          controllerGeneration: 2,
          providerAttempt: 1,
          evidence: {
            recoveryMode: "bootstrap_retry",
            recoverable: true,
            providerSessionEstablished: false,
            checkpointExists: false,
          },
        },
      ],
    });
    await db.insert(environmentLeases).values([
      {
        id: input.attempt1LeaseId,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: base.issueId,
        heartbeatRunId: execution.binding.runId,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "task-attempt-1",
        status: "expired",
        leasePolicy: "ephemeral",
        releasedAt: now,
        cleanupStatus: "success",
        metadata: {
          driver: "plugin",
          runnerTaskLease: true,
          ...input.attempt1LeaseMetadata,
        },
      },
      {
        id: input.attempt2LeaseId,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: base.issueId,
        heartbeatRunId: execution.binding.runId,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "task-attempt-2",
        status: "active",
        leasePolicy: "ephemeral",
        expiresAt: future,
        metadata: {
          driver: "plugin",
          runnerTaskLease: true,
          runnerTaskDispatched: false,
          runnerTaskExecutionStopped: false,
          runnerTaskSessionRetained: false,
        },
      },
    ]);

    const scoped = scopedRunnerdStateRoot(execution);
    createdRunRoots.push(scoped);
    ensurePrivateRoot(scoped, ["control-plane"]);
    const identity = {
      runnerInstanceId,
      environmentLeaseId: input.attempt1LeaseId,
      runId: execution.binding.runId,
      normalizedSessionId: base.normalizedSessionId,
      turnId: `turn-${execution.binding.runId}`,
      itemId: `item-${execution.binding.runId}`,
    };

    if (input.withCheckpoint) {
      const controller = new DurablePrpControlPlane({
        stateDirectory: join(scoped, "control-plane"),
        identity,
        expectedRunnerVersion: "1.0.0",
        expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
        connectionLeaseTtlMs: 600_000,
      });
      await nativeRunnerCheckpointRegistration({
        db,
        binding: execution.binding,
        bootId,
        onFailure: async () => undefined,
      })(controller, identity);
      controller.queueCommand("run.prepare", { schema: "paperclip.run-attach.v1" });
      controller.queueCommand("session.open", { reuse: "same_session" });
      controller.issueBootstrapTicket(60_000);
      await controller.flushCheckpoint();
    } else {
      writeFileSync(
        join(scoped, "control-plane", "control-plane-state.json"),
        JSON.stringify({
          schema: "paperclip.runner.durable.control-plane-state.v2",
          identity,
          tickets: {},
          leases: {},
          commands: [],
          committedEvents: [],
          ackedSourceSeq: 0,
          connectionCount: 0,
          commandDeliveryCounts: {},
        }),
        { mode: 0o600 },
      );
    }
    return { scoped, identity };
  }

  it.each([
    {
      name: "predecessor_candidate_missing_identity_mismatch when Attempt 1 had null runnerTaskIdentity",
      withCheckpoint: true,
      attempt1LeaseMetadata: {
        runnerTaskDispatched: true,
        runnerTaskExecutionStopped: true,
        runnerTaskSessionRetained: false,
      },
    },
    {
      name: "checkpoint_status_unconfirmed when Attempt 1 had runnerTaskIdentity with runnerTaskSessionRetained false",
      withCheckpoint: true,
      attempt1LeaseMetadata: {
        runnerTaskDispatched: true,
        runnerTaskExecutionStopped: true,
        runnerTaskSessionRetained: false,
        withMatchingIdentity: true,
      },
    },
    {
      name: "pre-checkpoint #prepareLaunch failure with empty tickets and zero checkpoint rows",
      withCheckpoint: false,
      attempt1LeaseMetadata: {
        runnerTaskDispatched: false,
        runnerTaskExecutionStopped: false,
        runnerTaskSessionRetained: false,
      },
    },
  ])(
    "Bug 1: admits same-run bootstrap_retry across fresh lease on Attempt 2 ($name)",
    async (scenario) => {
      useIsolatedPaperclipHome();
      const base = await seedBase("bug1");
      const runId = randomUUID();
      const runnerInstanceId = randomUUID();
      const leaseOwner = `owner-${randomUUID()}`;
      const controller = await currentNativeControllerIdentity();
      const attempt1LeaseId = randomUUID();
      const attempt2LeaseId = randomUUID();
      const execution = makeExecution({
        ...base,
        runId,
      });

      const attempt1Metadata = {
        ...scenario.attempt1LeaseMetadata,
        ...("withMatchingIdentity" in scenario.attempt1LeaseMetadata
          ? {
              remoteExecutionTermination: remoteTerminationReceipt(
                {
                  id: attempt1LeaseId,
                  companyId: base.companyId,
                  provider: "plugin:fixture:tasks",
                  providerLeaseId: "task-attempt-1",
                  heartbeatRunId: runId,
                },
                { providerLeaseId: "task-attempt-1", state: "stopped" },
              ),
              runnerTaskIdentity: {
                runnerId: runnerInstanceId,
                leaseId: attempt1LeaseId,
                runId,
                sessionId: base.normalizedSessionId,
                turnId: `turn-${runId}`,
                itemId: `item-${runId}`,
              },
            }
          : {}),
      };

      const { scoped } = await writeBootstrapRetryDbState({
        base,
        execution,
        runnerInstanceId,
        leaseOwner,
        bootId: controller.bootId,
        withCheckpoint: scenario.withCheckpoint,
        attempt1LeaseId,
        attempt1LeaseMetadata: attempt1Metadata,
        attempt2LeaseId,
      });

      const runnerTask = vi.fn(async (rawOp: unknown) => {
        const op = rawOp as { kind: string };
        if (op.kind === "describe") {
          return {
            kind: "description",
            taskId: "task-attempt-2",
            launchPreparationVersion: 1,
            projectAuthCheckVersion: 1,
            runner: { version: "1.0.0", digest: `sha256:${"a".repeat(64)}` },
          };
        }
        if (op.kind === "read_state") {
          throw createUnconfirmedPluginCheckpointError({
            executionStopped: true,
            sessionStateAvailable: false,
            phase: "completed",
          });
        }
        if (op.kind === "status") {
          return {
            kind: "status",
            taskId: "task-attempt-1",
            phase: "completed",
            executionStopped: true,
            sessionStateAvailable: false,
          };
        }
        throw new Error(`unexpected runnerTask operation: ${op.kind}`);
      });

      await expect(
        migrateRunnerdStateRootForExecution({
          db,
          execution,
          allowVerifiedBackup: true,
          allowLocalRecovery: false,
          bootstrapRetryLeaseOwner: leaseOwner,
          runnerExecutionTarget: {
            kind: "remote",
            transport: "sandbox",
            remoteCwd: ".",
            leaseId: attempt2LeaseId,
            runnerTask,
            sandboxLeaseAcquisition: {
              outcome: "created",
              providerLeaseId: "task-attempt-2",
            },
          },
        }),
      ).resolves.toMatchObject({ binding: undefined });

      expect(existsSync(join(scoped, "control-plane", "control-plane-state.json"))).toBe(false);
    },
  );

  it("Bug 1 negative: rejects same-run bootstrap_retry when local identity references a foreign run's lease", async () => {
    useIsolatedPaperclipHome();
    const base = await seedBase("bug1-neg");
    const foreignRunId = randomUUID();
    const runId = randomUUID();
    const runnerInstanceId = randomUUID();
    const leaseOwner = `owner-${randomUUID()}`;
    const controller = await currentNativeControllerIdentity();
    const foreignLeaseId = randomUUID();
    const attempt2LeaseId = randomUUID();
    const execution = makeExecution({ ...base, runId });

    await db.insert(heartbeatRuns).values({
      id: foreignRunId,
      companyId: base.companyId,
      agentId: base.agentId,
      issueId: base.issueId,
      nativeIssueId: base.issueId,
      nativeSessionId: base.normalizedSessionId,
      invocationSource: "manual",
      runtimeMode: "native",
      status: "failed",
      runnerInstanceId,
    });
    const { scoped } = await writeBootstrapRetryDbState({
      base,
      execution,
      runnerInstanceId,
      leaseOwner,
      bootId: controller.bootId,
      withCheckpoint: false,
      attempt1LeaseId: foreignLeaseId,
      attempt1LeaseMetadata: {
        runnerTaskDispatched: false,
        runnerTaskSessionRetained: false,
      },
      attempt2LeaseId,
    });
    // Point attempt1LeaseId at foreignRunId instead of runId.
    await db
      .update(environmentLeases)
      .set({ heartbeatRunId: foreignRunId })
      .where(eq(environmentLeases.id, foreignLeaseId));

    const runnerTask = vi.fn(async () => ({
      kind: "status",
      taskId: "task-attempt-1",
      phase: "completed",
      executionStopped: true,
      sessionStateAvailable: false,
    }));

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: leaseOwner,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          remoteCwd: ".",
          leaseId: attempt2LeaseId,
          runnerTask,
          sandboxLeaseAcquisition: {
            outcome: "created",
            providerLeaseId: "task-attempt-2",
          },
        },
      }),
    ).rejects.toThrow(/predecessor_candidate_missing|runner_state_identity_mismatch/);
    expect(existsSync(join(scoped, "control-plane", "control-plane-state.json"))).toBe(true);
  });

  it("Bug 2: falls back to cold launch when predecessor run's session was not retained, while preserving direct refusal and active-owner safety", async () => {
    useIsolatedPaperclipHome();
    const base = await seedBase("bug2");
    const run1Id = randomUUID();
    const run2Id = randomUUID();
    const lease1Id = randomUUID();
    const lease2Id = randomUUID();
    const runnerInstanceId = randomUUID();
    const now = new Date();
    const future = new Date(now.getTime() + 600_000);

    const exec1 = makeExecution({ ...base, runId: run1Id, lifecycleMode: "warm" });
    const exec2 = makeExecution({ ...base, runId: run2Id, lifecycleMode: "warm" });

    const contractId = exec1.completionContract.id;
    const controller = await currentNativeControllerIdentity();
    const resultId = randomUUID();
    await db.insert(completionContracts).values({
      id: contractId,
      companyId: base.companyId,
      issueId: base.issueId,
      revision: 1,
      policyVersion: "paperclip.completion-policy.v1",
      risk: "medium",
      completionAuthority: "agent_verified",
      incompleteCriteriaPolicy: "fail_closed",
      schemaVersion: "paperclip.run-result.v1",
      canonicalSha256: exec1.completionContract.sha256,
      contractJson: { ...exec1.completionContract.contract },
      createdByActorType: "agent",
      createdByActorId: base.agentId,
    });
    await db.insert(heartbeatRuns).values([
      {
        id: run1Id,
        companyId: base.companyId,
        agentId: base.agentId,
        issueId: base.issueId,
        nativeIssueId: base.issueId,
        nativeSessionId: base.normalizedSessionId,
        completionContractId: contractId,
        invocationSource: "manual",
        runtimeMode: "native",
        status: "succeeded",
        finishedAt: now,
        runnerInstanceId,
        runnerProfileJson: { nativeExecutionInput: exec1 },
      },
      {
        id: run2Id,
        companyId: base.companyId,
        agentId: base.agentId,
        issueId: base.issueId,
        nativeIssueId: base.issueId,
        nativeSessionId: base.normalizedSessionId,
        completionContractId: contractId,
        invocationSource: "manual",
        runtimeMode: "native",
        status: "running",
        runnerInstanceId,
        runnerProfileJson: { nativeExecutionInput: exec2 },
      },
    ]);
    await db.insert(nativeRunResults).values({
      id: resultId,
      companyId: base.companyId,
      issueId: base.issueId,
      runId: run1Id,
      completionContractId: contractId,
      serverFingerprint: `fp-${run1Id}`,
      schemaStatus: "valid",
      resultJson: { reportedWorkDisposition: "done" },
      canonicalSha256: `sha256:${"b".repeat(64)}`,
    });
    await db.insert(nativeRunFinalizations).values({
      runId: run1Id,
      companyId: base.companyId,
      issueId: base.issueId,
      attempt: 1,
      phase: "committed",
      recoveryState: null,
      resultId,
      controllerBootId: controller.bootId,
      controllerPid: controller.pid,
      controllerHostHash: controller.hostHash,
      controllerProcessStartedAt: controller.processStartedAt,
    });
    await db.insert(environmentLeases).values([
      {
        id: lease1Id,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: base.issueId,
        heartbeatRunId: run1Id,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "prior-warm-task",
        status: "expired",
        leasePolicy: "reuse_by_environment",
        releasedAt: now,
        cleanupStatus: "success",
        metadata: {
          driver: "plugin",
          runnerTaskLease: true,
          runnerTaskDispatched: true,
          runnerTaskExecutionStopped: true,
          runnerTaskSessionRetained: false,
          remoteExecutionTermination: remoteTerminationReceipt(
            {
              id: lease1Id,
              companyId: base.companyId,
              provider: "plugin:fixture:tasks",
              providerLeaseId: "prior-warm-task",
              heartbeatRunId: run1Id,
            },
            { providerLeaseId: "prior-warm-task", state: "stopped" },
          ),
          runnerTaskIdentity: {
            runnerId: runnerInstanceId,
            leaseId: lease1Id,
            runId: run1Id,
            sessionId: base.normalizedSessionId,
            turnId: `turn-${run1Id}`,
            itemId: `item-${run1Id}`,
          },
        },
      },
      {
        id: lease2Id,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: base.issueId,
        heartbeatRunId: run2Id,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "fresh-cold-task",
        status: "active",
        leasePolicy: "reuse_by_environment",
        expiresAt: future,
        metadata: {
          driver: "plugin",
          runnerTaskLease: true,
          runnerTaskDispatched: false,
          runnerTaskExecutionStopped: false,
          runnerTaskSessionRetained: false,
        },
      },
    ]);

    const priorIdentity = {
      runnerInstanceId,
      environmentLeaseId: lease1Id,
      runId: run1Id,
      normalizedSessionId: base.normalizedSessionId,
      turnId: `turn-${run1Id}`,
      itemId: `item-${run1Id}`,
    };
    const root = scopedRunnerdStateRoot(exec2);
    createdRunRoots.push(root);
    ensurePrivateRoot(root, ["control-plane", "runner"]);
    writeFileSync(
      join(root, "control-plane", "control-plane-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.control-plane-state.v2",
        identity: priorIdentity,
        commands: [
          { commandId: "cmd-1", controllerSeq: 1, type: "turn.start", status: "completed" },
        ],
        committedEvents: [
          {
            sourceSeq: 1,
            eventType: "run.terminal",
            envelope: { ...priorIdentity, payload: { reportedWorkDisposition: "done" } },
          },
        ],
        ackedSourceSeq: 1,
        connectionCount: 1,
        commandDeliveryCounts: {},
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(root, "runner", "runner-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.state.v1",
        ...priorIdentity,
        lifecycle: "suspended",
        lastControllerCommandSeq: 1,
        ackedSourceSeq: 1,
        nextSourceSeq: 2,
        outbox: [],
        processedCommands: {
          "cmd-1": { commandId: "cmd-1", controllerSeq: 1, commandType: "turn.start", status: "completed" },
        },
        pendingTerminalDelivery: null,
        pendingProviderCleanup: null,
      }),
      { mode: 0o600 },
    );

    // Direct call to resolvePluginTaskResume(inspectCheckpoint: false) must remain strict.
    await expect(
      resolvePluginTaskResume(db, {
        companyId: base.companyId,
        leaseId: lease2Id,
        priorIdentity,
        inspectCheckpoint: false,
      }),
    ).rejects.toThrow("predecessor_candidate_missing_session_not_retained");

    const runnerTask = vi.fn(async (rawOp: unknown) => {
      const op = rawOp as { kind: string };
      if (op.kind === "describe") {
        return {
          kind: "description",
          taskId: "fresh-cold-task",
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          warmTaskVersion: 1,
          runner: { version: "1.0.0", digest: `sha256:${"a".repeat(64)}` },
        };
      }
      throw new Error(`unexpected runnerTask operation: ${op.kind}`);
    });

    const credHome = join(tmpdir(), `paperclip-cred-${randomUUID()}`);
    ensurePrivateRoot(credHome, []);
    createdRunRoots.push(credHome);
    writeFileSync(join(credHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-synthetic-fixture" }), { mode: 0o600 });

    const onPriorOwnerRetired = vi.fn();
    await createRunnerdBackend({
      db,
      execution: exec2,
      runnerInstanceId,
      runnerIngressAuthorized: true,
      managedAiAccountIdentity: "acct-bug2",
      managedAiCredentialIdentity: "cred-bug2",
      managedAiCredentialHome: credHome,
      onPriorOwnerRetired,
      runnerExecutionTarget: {
        kind: "remote",
        transport: "sandbox",
        remoteCwd: ".",
        leaseId: lease2Id,
        runnerTask,
        sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "fresh-cold-task" },
      },
    });

    expect(onPriorOwnerRetired).toHaveBeenCalledTimes(1);
    mockState.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
    const transportOptions = mockState.createTransport.mock.calls.at(-1)![0];
    expect(transportOptions).toMatchObject({
      prpIdentity: {
        runId: run2Id,
        environmentLeaseId: lease2Id,
      },
    });
    expect(transportOptions).not.toHaveProperty("resumeFrom");
  });

  it("Bug 2: falls back to cold launch when predecessor candidate has identity mismatch, while preserving direct refusal and active-owner safety", async () => {
    useIsolatedPaperclipHome();
    const base = await seedBase("bug2-identity-mismatch");
    const run1Id = randomUUID();
    const run2Id = randomUUID();
    const lease1Id = randomUUID();
    const lease2Id = randomUUID();
    const runnerInstanceId = randomUUID();
    const now = new Date();
    const future = new Date(now.getTime() + 600_000);

    const exec1 = makeExecution({ ...base, runId: run1Id, lifecycleMode: "warm" });
    const exec2 = makeExecution({ ...base, runId: run2Id, lifecycleMode: "warm" });

    const contractId = exec1.completionContract.id;
    const controller = await currentNativeControllerIdentity();
    const resultId = randomUUID();
    await db.insert(completionContracts).values({
      id: contractId,
      companyId: base.companyId,
      issueId: base.issueId,
      revision: 1,
      policyVersion: "paperclip.completion-policy.v1",
      risk: "medium",
      completionAuthority: "agent_verified",
      incompleteCriteriaPolicy: "fail_closed",
      schemaVersion: "paperclip.run-result.v1",
      canonicalSha256: exec1.completionContract.sha256,
      contractJson: { ...exec1.completionContract.contract },
      createdByActorType: "agent",
      createdByActorId: base.agentId,
    });
    await db.insert(heartbeatRuns).values([
      {
        id: run1Id,
        companyId: base.companyId,
        agentId: base.agentId,
        issueId: base.issueId,
        nativeIssueId: base.issueId,
        nativeSessionId: base.normalizedSessionId,
        completionContractId: contractId,
        invocationSource: "manual",
        runtimeMode: "native",
        status: "succeeded",
        finishedAt: now,
        runnerInstanceId,
        runnerProfileJson: { nativeExecutionInput: exec1 },
      },
      {
        id: run2Id,
        companyId: base.companyId,
        agentId: base.agentId,
        issueId: base.issueId,
        nativeIssueId: base.issueId,
        nativeSessionId: base.normalizedSessionId,
        completionContractId: contractId,
        invocationSource: "manual",
        runtimeMode: "native",
        status: "running",
        runnerInstanceId,
        runnerProfileJson: { nativeExecutionInput: exec2 },
      },
    ]);
    await db.insert(nativeRunResults).values({
      id: resultId,
      companyId: base.companyId,
      issueId: base.issueId,
      runId: run1Id,
      completionContractId: contractId,
      serverFingerprint: `fp-${run1Id}`,
      schemaStatus: "valid",
      resultJson: { reportedWorkDisposition: "done" },
      canonicalSha256: `sha256:${"b".repeat(64)}`,
    });
    await db.insert(nativeRunFinalizations).values({
      runId: run1Id,
      companyId: base.companyId,
      issueId: base.issueId,
      attempt: 1,
      phase: "committed",
      recoveryState: null,
      resultId,
      controllerBootId: controller.bootId,
      controllerPid: controller.pid,
      controllerHostHash: controller.hostHash,
      controllerProcessStartedAt: controller.processStartedAt,
    });
    await db.insert(environmentLeases).values([
      {
        id: lease1Id,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: base.issueId,
        heartbeatRunId: run1Id,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "prior-warm-task",
        status: "expired",
        leasePolicy: "reuse_by_environment",
        releasedAt: now,
        cleanupStatus: "success",
        metadata: {
          driver: "plugin",
          runnerTaskLease: true,
          runnerTaskDispatched: true,
          runnerTaskExecutionStopped: true,
          runnerTaskSessionRetained: false,
          remoteExecutionTermination: remoteTerminationReceipt(
            {
              id: lease1Id,
              companyId: base.companyId,
              provider: "plugin:fixture:tasks",
              providerLeaseId: "prior-warm-task",
              heartbeatRunId: run1Id,
            },
            { providerLeaseId: "prior-warm-task", state: "stopped" },
          ),
          runnerTaskIdentity: {
            runnerId: `mismatched-${runnerInstanceId}`,
            leaseId: lease1Id,
            runId: run1Id,
            sessionId: base.normalizedSessionId,
            turnId: `turn-${run1Id}`,
            itemId: `item-${run1Id}`,
          },
        },
      },
      {
        id: lease2Id,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: base.issueId,
        heartbeatRunId: run2Id,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "fresh-cold-task",
        status: "active",
        leasePolicy: "reuse_by_environment",
        expiresAt: future,
        metadata: {
          driver: "plugin",
          runnerTaskLease: true,
          runnerTaskDispatched: false,
          runnerTaskExecutionStopped: false,
          runnerTaskSessionRetained: false,
        },
      },
    ]);

    const priorIdentity = {
      runnerInstanceId,
      environmentLeaseId: lease1Id,
      runId: run1Id,
      normalizedSessionId: base.normalizedSessionId,
      turnId: `turn-${run1Id}`,
      itemId: `item-${run1Id}`,
    };
    const root = scopedRunnerdStateRoot(exec2);
    createdRunRoots.push(root);
    ensurePrivateRoot(root, ["control-plane", "runner"]);
    writeFileSync(
      join(root, "control-plane", "control-plane-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.control-plane-state.v2",
        identity: priorIdentity,
        commands: [
          { commandId: "cmd-1", controllerSeq: 1, type: "turn.start", status: "completed" },
        ],
        committedEvents: [
          {
            sourceSeq: 1,
            eventType: "run.terminal",
            envelope: { ...priorIdentity, payload: { reportedWorkDisposition: "done" } },
          },
        ],
        ackedSourceSeq: 1,
        connectionCount: 1,
        commandDeliveryCounts: {},
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(root, "runner", "runner-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.state.v1",
        ...priorIdentity,
        lifecycle: "suspended",
        lastControllerCommandSeq: 1,
        ackedSourceSeq: 1,
        nextSourceSeq: 2,
        outbox: [],
        processedCommands: {
          "cmd-1": { commandId: "cmd-1", controllerSeq: 1, commandType: "turn.start", status: "completed" },
        },
        pendingTerminalDelivery: null,
        pendingProviderCleanup: null,
      }),
      { mode: 0o600 },
    );

    await expect(
      resolvePluginTaskResume(db, {
        companyId: base.companyId,
        leaseId: lease2Id,
        priorIdentity,
        inspectCheckpoint: false,
      }),
    ).rejects.toThrow("predecessor_candidate_missing_identity_mismatch");

    const runnerTask = vi.fn(async (rawOp: unknown) => {
      const op = rawOp as { kind: string };
      if (op.kind === "describe") {
        return {
          kind: "description",
          taskId: "fresh-cold-task",
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          warmTaskVersion: 1,
          runner: { version: "1.0.0", digest: `sha256:${"a".repeat(64)}` },
        };
      }
      throw new Error(`unexpected runnerTask operation: ${op.kind}`);
    });

    const credHome = join(tmpdir(), `paperclip-cred-${randomUUID()}`);
    ensurePrivateRoot(credHome, []);
    createdRunRoots.push(credHome);
    writeFileSync(join(credHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-synthetic-fixture" }), { mode: 0o600 });

    const onPriorOwnerRetired = vi.fn();
    await createRunnerdBackend({
      db,
      execution: exec2,
      runnerInstanceId,
      runnerIngressAuthorized: true,
      managedAiAccountIdentity: "acct-bug2",
      managedAiCredentialIdentity: "cred-bug2",
      managedAiCredentialHome: credHome,
      onPriorOwnerRetired,
      runnerExecutionTarget: {
        kind: "remote",
        transport: "sandbox",
        remoteCwd: ".",
        leaseId: lease2Id,
        runnerTask,
        sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "fresh-cold-task" },
      },
    });

    expect(onPriorOwnerRetired).toHaveBeenCalledTimes(1);
    mockState.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
    const transportOptions = mockState.createTransport.mock.calls.at(-1)![0];
    expect(transportOptions).toMatchObject({
      prpIdentity: {
        runId: run2Id,
        environmentLeaseId: lease2Id,
      },
    });
    expect(transportOptions).not.toHaveProperty("resumeFrom");
  });

  it("Bug 2 cross-issue: falls back to cold launch when predecessor run was on a different issue and sandbox is reused", async () => {
    useIsolatedPaperclipHome();
    const base = await seedBase("bug2-cross-issue");
    const issue1Id = base.issueId;
    const issue2Id = randomUUID();
    const run1Id = randomUUID();
    const run2Id = randomUUID();
    const lease1Id = randomUUID();
    const lease2Id = randomUUID();
    const resultId = randomUUID();
    const runnerInstanceId = randomUUID();
    const controller = await currentNativeControllerIdentity();
    const contractId = randomUUID();
    const now = new Date();
    const future = new Date(now.getTime() + 600_000);

    const exec1 = makeExecution({
      ...base,
      issueId: issue1Id,
      runId: run1Id,
      lifecycleMode: "warm",
    });
    const exec2 = makeExecution({
      ...base,
      issueId: issue2Id,
      runId: run2Id,
      lifecycleMode: "warm",
    });

    await db.insert(issues).values({
      id: issue2Id,
      companyId: base.companyId,
      title: "issue 2",
      status: "in_progress",
    });
    await db.insert(completionContracts).values({
      id: contractId,
      companyId: base.companyId,
      issueId: issue1Id,
      revision: 1,
      policyVersion: "paperclip.completion-policy.v1",
      risk: "medium",
      completionAuthority: "agent_verified",
      incompleteCriteriaPolicy: "fail_closed",
      schemaVersion: "paperclip.run-result.v1",
      canonicalSha256: exec1.completionContract.sha256,
      contractJson: { ...exec1.completionContract.contract },
      createdByActorType: "agent",
      createdByActorId: base.agentId,
    });

    await db.insert(heartbeatRuns).values([
      {
        id: run1Id,
        companyId: base.companyId,
        agentId: base.agentId,
        issueId: issue1Id,
        nativeIssueId: issue1Id,
        nativeSessionId: base.normalizedSessionId,
        completionContractId: contractId,
        invocationSource: "manual",
        runtimeMode: "native",
        status: "succeeded",
        finishedAt: now,
        runnerInstanceId,
        runnerProfileJson: { nativeExecutionInput: exec1 },
      },
      {
        id: run2Id,
        companyId: base.companyId,
        agentId: base.agentId,
        issueId: issue2Id,
        nativeIssueId: issue2Id,
        nativeSessionId: base.normalizedSessionId,
        completionContractId: contractId,
        invocationSource: "manual",
        runtimeMode: "native",
        status: "running",
        runnerInstanceId,
        runnerProfileJson: { nativeExecutionInput: exec2 },
      },
    ]);
    await db.insert(nativeRunResults).values({
      id: resultId,
      companyId: base.companyId,
      issueId: issue1Id,
      runId: run1Id,
      completionContractId: contractId,
      serverFingerprint: `fp-${run1Id}`,
      schemaStatus: "valid",
      resultJson: { reportedWorkDisposition: "done" },
      canonicalSha256: `sha256:${"b".repeat(64)}`,
    });
    await db.insert(nativeRunFinalizations).values({
      runId: run1Id,
      companyId: base.companyId,
      issueId: issue1Id,
      attempt: 1,
      phase: "committed",
      recoveryState: null,
      resultId,
      controllerBootId: controller.bootId,
      controllerPid: controller.pid,
      controllerHostHash: controller.hostHash,
      controllerProcessStartedAt: controller.processStartedAt,
    });
    await db.insert(environmentLeases).values([
      {
        id: lease1Id,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: issue1Id,
        heartbeatRunId: run1Id,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "prior-warm-task",
        status: "expired",
        leasePolicy: "reuse_by_environment",
        releasedAt: now,
        cleanupStatus: "success",
        metadata: {
          driver: "plugin",
          runnerTaskLease: true,
          runnerTaskDispatched: true,
          runnerTaskExecutionStopped: true,
          runnerTaskSessionRetained: false,
          remoteExecutionTermination: remoteTerminationReceipt(
            {
              id: lease1Id,
              companyId: base.companyId,
              provider: "plugin:fixture:tasks",
              providerLeaseId: "prior-warm-task",
              heartbeatRunId: run1Id,
            },
            { providerLeaseId: "prior-warm-task", state: "stopped" },
          ),
          runnerTaskIdentity: {
            runnerId: `mismatched-${runnerInstanceId}`,
            leaseId: lease1Id,
            runId: run1Id,
            sessionId: base.normalizedSessionId,
            turnId: `turn-${run1Id}`,
            itemId: `item-${run1Id}`,
          },
        },
      },
      {
        id: lease2Id,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: issue2Id,
        heartbeatRunId: run2Id,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "fresh-cold-task",
        status: "active",
        leasePolicy: "reuse_by_environment",
        expiresAt: future,
        metadata: {
          driver: "plugin",
          runnerTaskLease: true,
          runnerTaskDispatched: false,
          runnerTaskExecutionStopped: false,
          runnerTaskSessionRetained: false,
        },
      },
    ]);

    const priorIdentity = {
      runnerInstanceId,
      environmentLeaseId: lease1Id,
      runId: run1Id,
      normalizedSessionId: base.normalizedSessionId,
      turnId: `turn-${run1Id}`,
      itemId: `item-${run1Id}`,
    };
    const root = scopedRunnerdStateRoot(exec2);
    createdRunRoots.push(root);
    ensurePrivateRoot(root, ["control-plane", "runner"]);
    writeFileSync(
      join(root, "control-plane", "control-plane-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.control-plane-state.v2",
        identity: priorIdentity,
        commands: [
          { commandId: "cmd-1", controllerSeq: 1, type: "turn.start", status: "completed" },
        ],
        committedEvents: [
          {
            sourceSeq: 1,
            eventType: "run.terminal",
            envelope: { ...priorIdentity, payload: { reportedWorkDisposition: "done" } },
          },
        ],
        ackedSourceSeq: 1,
        connectionCount: 1,
        commandDeliveryCounts: {},
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(root, "runner", "runner-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.state.v1",
        ...priorIdentity,
        lifecycle: "suspended",
        lastControllerCommandSeq: 1,
        ackedSourceSeq: 1,
        nextSourceSeq: 2,
        outbox: [],
        processedCommands: {
          "cmd-1": { commandId: "cmd-1", controllerSeq: 1, commandType: "turn.start", status: "completed" },
        },
        pendingTerminalDelivery: null,
        pendingProviderCleanup: null,
      }),
      { mode: 0o600 },
    );

    const runnerTask = vi.fn(async (rawOp: unknown) => {
      const op = rawOp as { kind: string };
      if (op.kind === "describe") {
        return {
          kind: "description",
          taskId: "fresh-cold-task",
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          warmTaskVersion: 1,
          runner: { version: "1.0.0", digest: `sha256:${"a".repeat(64)}` },
        };
      }
      throw new Error(`unexpected runnerTask operation: ${op.kind}`);
    });

    const credHome = join(tmpdir(), `paperclip-cred-${randomUUID()}`);
    ensurePrivateRoot(credHome, []);
    createdRunRoots.push(credHome);
    writeFileSync(join(credHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-synthetic-fixture" }), { mode: 0o600 });

    const onPriorOwnerRetired = vi.fn();
    await createRunnerdBackend({
      db,
      execution: exec2,
      runnerInstanceId,
      runnerIngressAuthorized: true,
      managedAiAccountIdentity: "acct-bug2",
      managedAiCredentialIdentity: "cred-bug2",
      managedAiCredentialHome: credHome,
      onPriorOwnerRetired,
      runnerExecutionTarget: {
        kind: "remote",
        transport: "sandbox",
        remoteCwd: ".",
        leaseId: lease2Id,
        runnerTask,
        sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "shared-sandbox-container" },
      },
    });

    expect(onPriorOwnerRetired).toHaveBeenCalledTimes(1);
    mockState.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
    const transportOptions = mockState.createTransport.mock.calls.at(-1)![0];
    expect(transportOptions).toMatchObject({
      prpIdentity: {
        runId: run2Id,
        environmentLeaseId: lease2Id,
      },
    });
    expect(transportOptions).not.toHaveProperty("resumeFrom");
  });

  it("Bug 2 continuation: preserves prior lease identity when reused warm plugin task follow-up continues without resumeFrom", async () => {
    useIsolatedPaperclipHome();
    const base = await seedBase("bug2-reused-continuation");
    const run1Id = randomUUID();
    const run2Id = randomUUID();
    const lease1Id = randomUUID();
    const lease2Id = randomUUID();
    const runnerInstanceId = randomUUID();
    const now = new Date();
    const future = new Date(now.getTime() + 600_000);

    const exec1 = makeExecution({ ...base, runId: run1Id, lifecycleMode: "warm" });
    const exec2 = makeExecution({ ...base, runId: run2Id, lifecycleMode: "warm" });

    await db.insert(heartbeatRuns).values([
      {
        id: run1Id,
        companyId: base.companyId,
        agentId: base.agentId,
        issueId: base.issueId,
        nativeIssueId: base.issueId,
        nativeSessionId: base.normalizedSessionId,
        invocationSource: "manual",
        runtimeMode: "native",
        status: "succeeded",
        finishedAt: now,
        runnerInstanceId,
        runnerProfileJson: { nativeExecutionInput: exec1 },
      },
      {
        id: run2Id,
        companyId: base.companyId,
        agentId: base.agentId,
        issueId: base.issueId,
        nativeIssueId: base.issueId,
        nativeSessionId: base.normalizedSessionId,
        invocationSource: "manual",
        runtimeMode: "native",
        status: "running",
        runnerInstanceId,
        runnerProfileJson: { nativeExecutionInput: exec2 },
      },
    ]);
    await db.insert(environmentLeases).values([
      {
        id: lease1Id,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: base.issueId,
        heartbeatRunId: run1Id,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "retained-reused-task",
        status: "released",
        leasePolicy: "reuse_by_environment",
        releasedAt: now,
        cleanupStatus: "skipped",
        metadata: {
          driver: "plugin",
          pluginId: "fixture",
          driverKey: "tasks",
          runnerTaskLease: true,
          runnerTaskDispatched: true,
          runnerTaskExecutionStopped: true,
          runnerTaskSessionRetained: true,
          runnerTaskIdentity: {
            runnerId: runnerInstanceId,
            leaseId: lease1Id,
            runId: run1Id,
            sessionId: base.normalizedSessionId,
            turnId: `turn-${run1Id}`,
            itemId: `item-${run1Id}`,
          },
        },
      },
      {
        id: lease2Id,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: base.issueId,
        heartbeatRunId: run2Id,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "retained-reused-task",
        status: "active",
        leasePolicy: "reuse_by_environment",
        expiresAt: future,
        metadata: {
          driver: "plugin",
          pluginId: "fixture",
          driverKey: "tasks",
          runnerTaskLease: true,
          runnerTaskReused: true,
          runnerTaskPreviousLeaseId: lease1Id,
        },
      },
    ]);

    const root = scopedRunnerdStateRoot(exec2);
    createdRunRoots.push(root);
    ensurePrivateRoot(root, ["control-plane", "runner"]);
    writeFileSync(
      join(root, "control-plane", "control-plane-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.control-plane-state.v2",
        identity: {
          runnerInstanceId,
          environmentLeaseId: lease1Id,
          runId: run1Id,
          normalizedSessionId: base.normalizedSessionId,
          turnId: `turn-${run1Id}`,
          itemId: `item-${run1Id}`,
        },
        tickets: {},
        leases: {},
        commands: [],
        committedEvents: [],
        ackedSourceSeq: 0,
        connectionCount: 1,
        commandDeliveryCounts: {},
      }),
      { mode: 0o600 },
    );

    const task = vi.fn(async (rawOp: unknown) => {
      const op = rawOp as { kind: string };
      if (op.kind === "read_state") {
        return {
          kind: "state",
          taskId: "retained-reused-task",
          state: {
            schema: "paperclip.runner.durable.state.v1",
            runnerInstanceId,
            environmentLeaseId: lease1Id,
            runId: run1Id,
            normalizedSessionId: base.normalizedSessionId,
            turnId: `turn-${run1Id}`,
            itemId: `item-${run1Id}`,
            lifecycle: "suspended",
            outbox: [],
            pendingTerminalDelivery: null,
            pendingProviderCleanup: null,
          },
        };
      }
      return {
        kind: "description",
        launchPreparationVersion: 1,
        projectAuthCheckVersion: 1,
        warmTaskVersion: 1,
        taskId: "retained-reused-task",
        runner: { version: "1.0.0", digest: `sha256:${"a".repeat(64)}` },
      };
    });

    const credHome = join(tmpdir(), `paperclip-cred-${randomUUID()}`);
    ensurePrivateRoot(credHome, []);
    createdRunRoots.push(credHome);
    writeFileSync(join(credHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-synthetic-fixture" }), { mode: 0o600 });

    await createRunnerdBackend({
      db,
      execution: exec2,
      runnerInstanceId,
      runnerIngressAuthorized: true,
      managedAiAccountIdentity: "acct-bug2-cont",
      managedAiCredentialIdentity: "cred-bug2-cont",
      managedAiCredentialHome: credHome,
      runnerExecutionTarget: {
        kind: "remote",
        transport: "sandbox",
        remoteCwd: ".",
        leaseId: lease2Id,
        reusableLeaseConfigured: true,
        runnerTask: task,
        sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "retained-reused-task" },
      },
      controllerPersistence: {
        bootId: "successor-boot",
        runnerArtifact: { version: "1.0.0", digest: `sha256:${"a".repeat(64)}` },
      },
    });

    mockState.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
    const transportOptions = mockState.createTransport.mock.calls.at(-1)![0] as {
      prpIdentity: Record<string, unknown>;
    };
    expect(transportOptions.prpIdentity).toMatchObject({
      runId: run2Id,
      environmentLeaseId: lease1Id,
    });
  });

  it("recovers a settled same-task resumed plugin checkpoint without passing empty resumeFrom", async () => {
    useIsolatedPaperclipHome();
    const base = await seedBase("same-task-resumed-checkpoint");
    const run1Id = randomUUID();
    const run2Id = randomUUID();
    const lease1Id = randomUUID();
    const lease2Id = randomUUID();
    const runnerInstanceId = randomUUID();
    const contractId = randomUUID();
    const now = new Date();
    const future = new Date(now.getTime() + 600_000);
    const controller = await currentNativeControllerIdentity();

    const exec1 = makeExecution({ ...base, runId: run1Id, lifecycleMode: "warm" });
    const exec2 = makeExecution({ ...base, runId: run2Id, lifecycleMode: "warm" });

    await db.insert(completionContracts).values({
      id: contractId,
      companyId: base.companyId,
      issueId: base.issueId,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "v1",
      risk: "low",
      completionAuthority: "agent",
      incompleteCriteriaPolicy: "block",
      contractJson: {},
      canonicalSha256: "a".repeat(64),
      createdByActorType: "user",
      createdByActorId: "fixture",
    });
    await db.insert(heartbeatRuns).values([
      {
        id: run1Id,
        companyId: base.companyId,
        agentId: base.agentId,
        issueId: base.issueId,
        nativeIssueId: base.issueId,
        nativeSessionId: base.normalizedSessionId,
        invocationSource: "manual",
        runtimeMode: "native",
        status: "succeeded",
        finishedAt: now,
        runnerInstanceId,
        completionContractId: contractId,
        runnerProfileJson: { nativeExecutionInput: exec1 },
      },
      {
        id: run2Id,
        companyId: base.companyId,
        agentId: base.agentId,
        issueId: base.issueId,
        nativeIssueId: base.issueId,
        nativeSessionId: base.normalizedSessionId,
        invocationSource: "manual",
        runtimeMode: "native",
        status: "running",
        runnerInstanceId,
        runnerProfileJson: { nativeExecutionInput: exec2 },
      },
    ]);
    const [resultRow] = await db.insert(nativeRunResults).values({
      companyId: base.companyId,
      issueId: base.issueId,
      runId: run1Id,
      completionContractId: contractId,
      serverFingerprint: "same-task-resumed-checkpoint",
      schemaStatus: "accepted",
      resultJson: {},
      canonicalSha256: "b".repeat(64),
    }).returning();
    await db.insert(nativeRunFinalizations).values({
      runId: run1Id,
      companyId: base.companyId,
      issueId: base.issueId,
      attempt: 1,
      phase: "committed",
      resultId: resultRow!.id,
      controllerPid: controller.pid,
      controllerProcessStartedAt: controller.processStartedAt,
      controllerBootId: controller.bootId,
    });
    const identity1 = {
      runnerInstanceId,
      environmentLeaseId: lease1Id,
      runId: run1Id,
      normalizedSessionId: base.normalizedSessionId,
      turnId: `turn-${run1Id}`,
      itemId: `item-${run1Id}`,
    };
    await db.insert(environmentLeases).values([
      {
        id: lease1Id,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: base.issueId,
        heartbeatRunId: run1Id,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "same-physical-task",
        status: "retained",
        leasePolicy: "reuse_by_environment",
        expiresAt: future,
        metadata: {
          driver: "plugin",
          pluginId: "fixture",
          driverKey: "tasks",
          runnerTaskLease: true,
          runnerTaskDispatched: true,
          runnerTaskExecutionStopped: false,
          runnerTaskSessionRetained: true,
          runnerTaskIdentity: {
            runnerId: identity1.runnerInstanceId,
            leaseId: identity1.environmentLeaseId,
            runId: identity1.runId,
            sessionId: identity1.normalizedSessionId,
            turnId: identity1.turnId,
            itemId: identity1.itemId,
          },
        },
      },
      {
        id: lease2Id,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: base.issueId,
        heartbeatRunId: run2Id,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "same-physical-task",
        status: "active",
        leasePolicy: "reuse_by_environment",
        expiresAt: future,
        metadata: {
          driver: "plugin",
          pluginId: "fixture",
          driverKey: "tasks",
          runnerTaskLease: true,
          runnerTaskReused: true,
          runnerTaskPreviousLeaseId: lease1Id,
        },
      },
    ]);

    // Real resolver returns "" when a resumed lease still points at the predecessor's physical task.
    await expect(
      resolvePluginTaskResume(db, {
        companyId: base.companyId,
        leaseId: lease2Id,
        priorIdentity: identity1,
        inspectCheckpoint: true,
        allowSameProviderTask: true,
      }),
    ).resolves.toBe("");

    const root = scopedRunnerdStateRoot(exec2);
    createdRunRoots.push(root);
    ensurePrivateRoot(root, ["control-plane"]);
    writeFileSync(
      join(root, "control-plane", "control-plane-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.control-plane-state.v1",
        identity: identity1,
        commands: [{ commandId: "turn-start", controllerSeq: 1, type: "turn.start", status: "completed" }],
        committedEvents: [{ eventType: "run.terminal", envelope: { ...identity1, payload: { reportedWorkDisposition: "done" } } }],
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(root, "plugin-runner-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.state.v1",
        lifecycle: "suspended",
        ...identity1,
      }),
      { mode: 0o600 },
    );

    const parsedOperations: Array<ReturnType<typeof environmentTaskOperationSchema.parse>> = [];
    const runnerTask = vi.fn(async (rawOp: unknown) => {
      const op = environmentTaskOperationSchema.parse(rawOp);
      parsedOperations.push(op);
      if (op.kind === "describe") {
        return {
          kind: "description",
          taskId: "same-physical-task",
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          warmTaskVersion: 1,
          runner: { version: "1.0.0", digest: `sha256:${"a".repeat(64)}` },
        };
      }
      if (op.kind === "read_state") {
        return {
          kind: "state",
          taskId: "same-physical-task",
          state: {
            schema: "paperclip.runner.durable.state.v1",
            ...identity1,
            lifecycle: "suspended",
            lastControllerCommandSeq: 1,
            ackedSourceSeq: 3,
            nextSourceSeq: 4,
            outbox: [],
            processedCommands: {
              "turn-start": { commandId: "turn-start", controllerSeq: 1, commandType: "turn.start", status: "completed" },
            },
            pendingTerminalDelivery: null,
            pendingProviderCleanup: null,
            warmTransition: null,
          },
        };
      }
      throw new Error(`Unexpected operation: ${op.kind}`);
    });

    await expect(
      recoverPluginRunnerCheckpoint(
        {
          db,
          execution: exec2,
          allowResumedTaskRecovery: true,
          runnerExecutionTarget: {
            kind: "remote",
            transport: "sandbox",
            remoteCwd: ".",
            leaseId: lease2Id,
            reusableLeaseConfigured: true,
            runnerTask: runnerTask as never,
            sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "same-physical-task" },
          } as never,
        },
        root,
      ),
    ).resolves.toBeUndefined();

    const readStateOp = parsedOperations.find((op) => op.kind === "read_state");
    expect(readStateOp).toBeDefined();
    expect(readStateOp && "resumeFrom" in readStateOp ? readStateOp.resumeFrom : undefined).toBeUndefined();
    expect(JSON.parse(readFileSync(join(root, "plugin-runner-state.json"), "utf8"))).toEqual({
      schema: "paperclip.runner.durable.state.v1",
      lifecycle: "suspended",
      ...identity1,
    });
  });

  it("Bug 2 negative: refuses cold fallback when predecessor lease is still active (unstopped)", async () => {
    useIsolatedPaperclipHome();
    const base = await seedBase("bug2-neg-active");
    const run1Id = randomUUID();
    const run2Id = randomUUID();
    const lease1Id = randomUUID();
    const lease2Id = randomUUID();
    const runnerInstanceId = randomUUID();
    const now = new Date();
    const future = new Date(now.getTime() + 600_000);

    const exec1 = makeExecution({ ...base, runId: run1Id, lifecycleMode: "warm" });
    const exec2 = makeExecution({ ...base, runId: run2Id, lifecycleMode: "warm" });

    await db.insert(heartbeatRuns).values([
      {
        id: run1Id,
        companyId: base.companyId,
        agentId: base.agentId,
        issueId: base.issueId,
        nativeIssueId: base.issueId,
        nativeSessionId: base.normalizedSessionId,
        invocationSource: "manual",
        runtimeMode: "native",
        status: "succeeded",
        finishedAt: now,
        runnerInstanceId,
        runnerProfileJson: { nativeExecutionInput: exec1 },
      },
      {
        id: run2Id,
        companyId: base.companyId,
        agentId: base.agentId,
        issueId: base.issueId,
        nativeIssueId: base.issueId,
        nativeSessionId: base.normalizedSessionId,
        invocationSource: "manual",
        runtimeMode: "native",
        status: "running",
        runnerInstanceId,
        runnerProfileJson: { nativeExecutionInput: exec2 },
      },
    ]);
    await db.insert(environmentLeases).values([
      {
        id: lease1Id,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: base.issueId,
        heartbeatRunId: run1Id,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "prior-active-task",
        status: "active",
        leasePolicy: "reuse_by_environment",
        expiresAt: future,
        metadata: {
          driver: "plugin",
          runnerTaskLease: true,
          runnerTaskDispatched: true,
          runnerTaskExecutionStopped: false,
          runnerTaskSessionRetained: false,
          runnerTaskIdentity: {
            runnerId: runnerInstanceId,
            leaseId: lease1Id,
            runId: run1Id,
            sessionId: base.normalizedSessionId,
            turnId: `turn-${run1Id}`,
            itemId: `item-${run1Id}`,
          },
        },
      },
      {
        id: lease2Id,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: base.issueId,
        heartbeatRunId: run2Id,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "fresh-cold-task-2",
        status: "active",
        leasePolicy: "reuse_by_environment",
        expiresAt: future,
        metadata: { driver: "plugin", runnerTaskLease: true },
      },
    ]);

    const priorIdentity = {
      runnerInstanceId,
      environmentLeaseId: lease1Id,
      runId: run1Id,
      normalizedSessionId: base.normalizedSessionId,
      turnId: `turn-${run1Id}`,
      itemId: `item-${run1Id}`,
    };
    const root = scopedRunnerdStateRoot(exec2);
    createdRunRoots.push(root);
    ensurePrivateRoot(root, ["control-plane", "runner"]);
    writeFileSync(
      join(root, "control-plane", "control-plane-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.control-plane-state.v2",
        identity: priorIdentity,
        commands: [],
        committedEvents: [],
        ackedSourceSeq: 0,
        connectionCount: 1,
        commandDeliveryCounts: {},
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(root, "runner", "runner-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.state.v1",
        ...priorIdentity,
        lifecycle: "suspended",
        outbox: [],
        processedCommands: {},
        pendingTerminalDelivery: null,
        pendingProviderCleanup: null,
      }),
      { mode: 0o600 },
    );

    const runnerTask = vi.fn(async (rawOp: unknown) => {
      const op = rawOp as { kind: string };
      if (op.kind === "describe") {
        return {
          kind: "description",
          taskId: "fresh-cold-task-2",
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          warmTaskVersion: 1,
          runner: { version: "1.0.0", digest: `sha256:${"a".repeat(64)}` },
        };
      }
      throw new Error(`unexpected runnerTask operation: ${op.kind}`);
    });

    const credHome = join(tmpdir(), `paperclip-cred-neg-${randomUUID()}`);
    ensurePrivateRoot(credHome, []);
    createdRunRoots.push(credHome);
    writeFileSync(join(credHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-synthetic-fixture" }), { mode: 0o600 });

    await expect(
      createRunnerdBackend({
        db,
        execution: exec2,
        runnerInstanceId,
        runnerIngressAuthorized: true,
        managedAiAccountIdentity: "acct-bug2-neg",
        managedAiCredentialIdentity: "cred-bug2-neg",
        managedAiCredentialHome: credHome,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          remoteCwd: ".",
          leaseId: lease2Id,
          runnerTask,
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "fresh-cold-task-2" },
        },
      }),
    ).rejects.toThrow("predecessor_candidate_missing_session_not_retained");
  });

  it.each(["target_lease_identity", "stale_lease_identity"] as const)(
    "Bug 3: reattaches an active non-portable plugin task when on-disk durableIdentity carries an older lease id (%s)",
    async (mode) => {
      useIsolatedPaperclipHome();
      const base = await seedBase(`bug3-${mode}`);
      const oldRunId = randomUUID();
      const currentRunId = randomUUID();
      const oldLeaseId = randomUUID();
      const currentLeaseId = randomUUID();
      const runnerInstanceId = randomUUID();
      const now = new Date();
      const future = new Date(now.getTime() + 600_000);
      const currentExec = makeExecution({ ...base, runId: currentRunId });
      const turnId = `turn-${currentRunId}`;
      const itemId = `item-${currentRunId}`;
      const expectedLeaseIdOnTask = mode === "target_lease_identity" ? currentLeaseId : oldLeaseId;

      await db.insert(heartbeatRuns).values([
        {
          id: oldRunId,
          companyId: base.companyId,
          agentId: base.agentId,
          issueId: base.issueId,
          nativeIssueId: base.issueId,
          nativeSessionId: base.normalizedSessionId,
          invocationSource: "manual",
          runtimeMode: "native",
          status: "succeeded",
          finishedAt: now,
          runnerInstanceId,
        },
        {
          id: currentRunId,
          companyId: base.companyId,
          agentId: base.agentId,
          issueId: base.issueId,
          nativeIssueId: base.issueId,
          nativeSessionId: base.normalizedSessionId,
          invocationSource: "manual",
          runtimeMode: "native",
          status: "running",
          runnerInstanceId,
        },
      ]);
      await db.insert(environmentLeases).values([
        {
          id: oldLeaseId,
          companyId: base.companyId,
          environmentId: base.environmentId,
          issueId: base.issueId,
          heartbeatRunId: oldRunId,
          provider: "plugin:fixture:tasks",
          providerLeaseId: "old-replaced-task",
          status: "expired",
          leasePolicy: "reuse_by_environment",
          releasedAt: now,
          cleanupStatus: "success",
          metadata: { driver: "plugin", runnerTaskLease: true },
        },
        {
          id: currentLeaseId,
          companyId: base.companyId,
          environmentId: base.environmentId,
          issueId: base.issueId,
          heartbeatRunId: currentRunId,
          provider: "plugin:fixture:tasks",
          providerLeaseId: "fresh-active-task",
          status: "active",
          leasePolicy: "reuse_by_environment",
          expiresAt: future,
          metadata: {
            driver: "plugin",
            runnerTaskLease: true,
            runnerTaskDispatched: true,
            runnerTaskExecutionStopped: false,
            runnerTaskResumeFrom: null,
            runnerTaskIdentity: {
              runnerId: runnerInstanceId,
              leaseId: expectedLeaseIdOnTask,
              runId: currentRunId,
              sessionId: base.normalizedSessionId,
              turnId,
              itemId,
            },
          },
        },
      ]);

      const onDiskIdentity = {
        runnerInstanceId,
        environmentLeaseId: oldLeaseId,
        runId: currentRunId,
        normalizedSessionId: base.normalizedSessionId,
        turnId,
        itemId,
      };
      const root = scopedRunnerdStateRoot(currentExec);
      createdRunRoots.push(root);
      ensurePrivateRoot(root, ["control-plane"]);
      const controlPlane = new DurablePrpControlPlane({
        stateDirectory: join(root, "control-plane"),
        identity: onDiskIdentity,
        expectedRunnerVersion: "1.0.0",
        expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
        connectionLeaseTtlMs: 600_000,
      });
      controlPlane.persistRunAttachTemplate({
        provider: {
          instructions: "Admitted instructions.\n",
          runtimeContext: { aggregateDigest: currentExec.runtimeContext.aggregateDigest },
        },
      });
      controlPlane.persistPreparedLaunchConfiguration(onDiskIdentity, "cfg-active-reattach");

      const task = vi.fn(async (rawOp: unknown) => {
        const operation = rawOp as { kind: string; configurationId?: string; identity?: Record<string, unknown> };
        if (operation.kind === "check_project_auth") {
          expect(operation.configurationId).toBe("cfg-active-reattach");
          throw new Error("sentinel_adoption_authorized");
        }
        environmentTaskOperationSchema.parse(operation);
        if (operation.kind === "status") {
          return { kind: "status", taskId: "fresh-active-task", phase: "running", executionStopped: false };
        }
        if (operation.kind === "read_state") {
          return {
            kind: "state",
            taskId: "fresh-active-task",
            state: {
              schema: "paperclip.runner.durable.state.v1",
              runnerInstanceId,
              environmentLeaseId: expectedLeaseIdOnTask,
              runId: currentRunId,
              normalizedSessionId: base.normalizedSessionId,
              turnId,
              itemId,
              lifecycle: "ready",
            },
          };
        }
        return {
          kind: "description",
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          taskId: "fresh-active-task",
          runner: { version: "1.0.0", digest: `sha256:${"a".repeat(64)}` },
        };
      });

      await createRunnerdBackend({
        db,
        execution: currentExec,
        runnerInstanceId,
        runnerIngressAuthorized: true,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          remoteCwd: ".",
          leaseId: currentLeaseId,
          runnerTask: task,
          sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "fresh-active-task" },
        },
        controllerPersistence: {
          bootId: "successor-boot",
          runnerArtifact: { version: "1.0.0", digest: `sha256:${"a".repeat(64)}` },
        },
        restartRecovery: {
          kind: "reattach_remote_runner",
          runId: currentRunId,
          leaseOwner: "controller",
          controllerGeneration: 2,
          providerAttempt: 1,
          restartKind: "hard",
          recoveryRequestId: null,
          remote: { kind: "plugin_task", leaseId: currentLeaseId },
        },
      });

      mockState.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
      const transportOptions = mockState.createTransport.mock.calls.at(-1)![0] as {
        prpIdentity: Record<string, unknown>;
      };
      expect(transportOptions.prpIdentity).toMatchObject({
        runId: currentRunId,
        environmentLeaseId: expectedLeaseIdOnTask,
      });
      await expect(verifyPluginRunnerTaskReattachment(task, transportOptions.prpIdentity)).resolves.toBeUndefined();
      const persistedOnDisk = JSON.parse(
        readFileSync(join(root, "control-plane", "control-plane-state.json"), "utf8"),
      );
      expect(persistedOnDisk.identity.environmentLeaseId).toBe(expectedLeaseIdOnTask);
      const realTransport = mockState.actualCreateTransport!(transportOptions as Record<string, unknown>);
      await expect(realTransport.transport.request("thread/read", {})).rejects.toThrow("sentinel_adoption_authorized");
      await realTransport.transport.close?.().catch(() => undefined);
    },
  );

  it("Bug 3 negative: still rejects reattach_remote_runner when target lease runnerTaskIdentity belongs to another run or is stopped", async () => {
    useIsolatedPaperclipHome();
    const base = await seedBase("bug3-neg");
    const oldRunId = randomUUID();
    const currentRunId = randomUUID();
    const oldLeaseId = randomUUID();
    const currentLeaseId = randomUUID();
    const runnerInstanceId = randomUUID();
    const now = new Date();
    const future = new Date(now.getTime() + 600_000);
    const currentExec = makeExecution({ ...base, runId: currentRunId });
    const turnId = `turn-${currentRunId}`;
    const itemId = `item-${currentRunId}`;

    await db.insert(heartbeatRuns).values([
      {
        id: oldRunId,
        companyId: base.companyId,
        agentId: base.agentId,
        issueId: base.issueId,
        nativeIssueId: base.issueId,
        nativeSessionId: base.normalizedSessionId,
        invocationSource: "manual",
        runtimeMode: "native",
        status: "succeeded",
        finishedAt: now,
        runnerInstanceId,
      },
      {
        id: currentRunId,
        companyId: base.companyId,
        agentId: base.agentId,
        issueId: base.issueId,
        nativeIssueId: base.issueId,
        nativeSessionId: base.normalizedSessionId,
        invocationSource: "manual",
        runtimeMode: "native",
        status: "running",
        runnerInstanceId,
      },
    ]);
    await db.insert(environmentLeases).values([
      {
        id: oldLeaseId,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: base.issueId,
        heartbeatRunId: oldRunId,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "old-replaced-task",
        status: "expired",
        leasePolicy: "reuse_by_environment",
        releasedAt: now,
        cleanupStatus: "success",
        metadata: { driver: "plugin", runnerTaskLease: true },
      },
      {
        id: currentLeaseId,
        companyId: base.companyId,
        environmentId: base.environmentId,
        issueId: base.issueId,
        heartbeatRunId: currentRunId,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "fresh-active-task",
        status: "active",
        leasePolicy: "reuse_by_environment",
        expiresAt: future,
        metadata: {
          driver: "plugin",
          runnerTaskLease: true,
          runnerTaskDispatched: true,
          runnerTaskExecutionStopped: false,
          runnerTaskResumeFrom: null,
          // Mismatched runId in runnerTaskIdentity -> must fall through to assertAttachedPortableTask and fail.
          runnerTaskIdentity: {
            runnerId: runnerInstanceId,
            leaseId: currentLeaseId,
            runId: oldRunId,
            sessionId: base.normalizedSessionId,
            turnId,
            itemId,
          },
        },
      },
    ]);

    const root = scopedRunnerdStateRoot(currentExec);
    createdRunRoots.push(root);
    ensurePrivateRoot(root, ["control-plane"]);
    writeFileSync(
      join(root, "control-plane", "control-plane-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.control-plane-state.v2",
        identity: {
          runnerInstanceId,
          environmentLeaseId: oldLeaseId,
          runId: currentRunId,
          normalizedSessionId: base.normalizedSessionId,
          turnId,
          itemId,
        },
        tickets: {},
        leases: {},
        commands: [],
        committedEvents: [],
        ackedSourceSeq: 0,
        connectionCount: 1,
        commandDeliveryCounts: {},
      }),
      { mode: 0o600 },
    );

    const task = vi.fn(async () => ({
      kind: "description",
      launchPreparationVersion: 1,
      projectAuthCheckVersion: 1,
      taskId: "fresh-active-task",
      runner: { version: "1.0.0", digest: `sha256:${"a".repeat(64)}` },
    }));

    await expect(
      createRunnerdBackend({
        db,
        execution: currentExec,
        runnerInstanceId,
        runnerIngressAuthorized: true,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          remoteCwd: ".",
          leaseId: currentLeaseId,
          runnerTask: task,
          sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "fresh-active-task" },
        },
        restartRecovery: {
          kind: "reattach_remote_runner",
          runId: currentRunId,
          leaseOwner: "controller",
          controllerGeneration: 2,
          providerAttempt: 1,
          restartKind: "hard",
          recoveryRequestId: null,
          remote: { kind: "plugin_task", leaseId: currentLeaseId },
        },
      }),
    ).rejects.toThrow("portable_claim_missing_other_task");
  });
});
