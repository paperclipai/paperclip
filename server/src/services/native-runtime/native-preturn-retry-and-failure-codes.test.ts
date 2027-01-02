import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import {
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  nativeRunnerCheckpoints,
  type Db,
} from "@paperclipai/db";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import * as runtimeApi from "../../runtime-api.js";
import * as environmentTaskRuntime from "../environment-task-runtime.js";
import { buildPluginTaskOperationError, PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE } from "../plugin-task-error.js";
import * as controllerRecovery from "./native-controller-recovery.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import { encryptNativeRunnerCheckpointParts } from "./native-runner-checkpoint.js";
import { nativeCheckpointRetirement } from "./native-runner-checkpoint-retirement.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";
import {
  closeIdleWarmNativeSessionsForRestart,
  executePaperclipNativeSession,
  nativeProviderRecoveryEvidence,
  nativeSessionFailureDisposition,
} from "./native-session-executor.js";

const mockBackendState = vi.hoisted(() => ({
  createBackend: vi.fn(),
  execute: vi.fn(),
}));

vi.mock("../../vendor/paperclip-runner/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../vendor/paperclip-runner/index.js")>();
  return {
    ...actual,
    createNativeSessionBackend: (...args: unknown[]) => mockBackendState.createBackend(...args),
    executeNativeSession: (...args: unknown[]) => mockBackendState.execute(...args),
  };
});

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await closeIdleWarmNativeSessionsForRestart();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createCodexExecution(cwd: string, runId: string, scopeSuffix = "default"): NativeExecutionInput {
  return buildNativeExecutionInput({
    companyId: "company-continuation",
    runId,
    agentId: `agent-cont-${scopeSuffix}`,
    issue: {
      id: `issue-cont-${scopeSuffix}`,
      identifier: "CONT-1",
      title: "Continue multi-turn native session",
      description: null,
      workMode: "standard",
    },
    taskPrompt: "Continue the follow-up turn",
    workspace: {
      id: `workspace-cont-${scopeSuffix}`,
      cwd,
      repoUrl: null,
      repoRef: null,
      branchName: null,
    },
    normalizedSessionId: `session-cont-${scopeSuffix}`,
    provider: "codex",
    model: null,
    completionContract: {
      id: "contract-cont",
      sha256: `sha256:${"c".repeat(64)}`,
      schemaVersion: "paperclip.run-result.v1",
      contract: {
        revision: "1",
        objective: "Continue multi-turn native session",
        criteria: [{ id: "objective", requirement: "Complete follow-up turn" }],
      },
    },
    runtimeContext: {
      ...nativeRuntimeContextFixture(),
      instructions: {
        ...nativeRuntimeContextFixture().instructions,
        bundle: {
          ...nativeRuntimeContextFixture().instructions.bundle,
          rootPath: join(cwd, "instructions"),
        },
      },
    },
    lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
  });
}

describe("Bug A: pre-turn plugin_task_operation_unavailable on multi-turn continuation checkpoints", () => {
  const pgDialect = new PgDialect();

  function makeContinuationRecoveryDb(options: {
    runId?: string;
    runnerProfileJson?: Record<string, unknown>;
    resultJson?: Record<string, unknown>;
    runEvents?: Array<{ runId: string; eventType: string }>;
    checkpointRows?: Array<{
      companyId: string;
      issueId: string;
      runId: string;
      part: string;
      material: Record<string, unknown>;
    }>;
  }) {
    const runId = options.runId ?? "run-turn-2";
    return {
      select: () => ({
        from: (table: unknown) => ({
          where: (predicate: SQL) => {
            const compiled = predicate ? pgDialect.sqlToQuery(predicate) : { sql: "", params: [] as unknown[] };
            return {
              limit: async (maxRows: number) => {
                if (table === heartbeatRuns) {
                  if (!compiled.params.includes(runId)) return [];
                  return [
                    {
                      id: runId,
                      companyId: "company-1",
                      nativeIssueId: "issue-1",
                      nativeSessionId: "session-1",
                      runnerInstanceId: "runner-1",
                      createdAt: new Date("2026-12-10T10:00:00.000Z"),
                      runnerProfileJson: options.runnerProfileJson ?? {},
                      pluginTaskError: options.resultJson?.pluginTaskError,
                    },
                  ];
                }
                if (table === heartbeatRunEvents) {
                  const [queriedRunId, ...queriedTypes] = compiled.params;
                  const typeSet = new Set(queriedTypes.filter((v): v is string => typeof v === "string"));
                  return (options.runEvents ?? [])
                    .filter((ev) => ev.runId === queriedRunId && typeSet.has(ev.eventType))
                    .slice(0, maxRows)
                    .map((ev) => ({ eventType: ev.eventType }));
                }
                if (table === nativeRunnerCheckpoints) {
                  const [companyId, issueId, targetRunId, maybePart] = compiled.params;
                  return (options.checkpointRows ?? [])
                    .filter(
                      (row) =>
                        row.companyId === companyId &&
                        row.issueId === issueId &&
                        row.runId === targetRunId &&
                        (typeof maybePart !== "string" || row.part === maybePart),
                    )
                    .slice(0, maxRows);
                }
                return [];
              },
            };
          },
        }),
      }),
    } as unknown as Db;
  }

  it("grants bootstrap_retry for retryable prepare failures on Turn 2+ continuation checkpoints with zero current-run turn activity", async () => {
    const retryablePrepareError = {
      operation: "prepare" as const,
      cause: "worker_timeout" as const,
      retryable: true,
      rpcErrorCode: "worker_error" as const,
    };

    await expect(
      nativeProviderRecoveryEvidence({
        db: makeContinuationRecoveryDb({
          runId: "run-turn-2",
          runnerProfileJson: {
            sessionCheckpoint: {
              backendKind: "runner",
              driverKind: "codex_app_server",
              sessionId: "codex-thread-1",
              providerSessionId: "codex-thread-1",
              identity: {
                companyId: "company-1",
                agentId: "agent-1",
                issueId: "issue-1",
                runId: "run-turn-2",
                sessionId: "session-1",
              },
              cursor: null,
              activeTurnId: null,
              semanticResult: null,
              terminal: null,
              terminalTurns: [],
              pendingRuntimeRequests: [],
            },
          },
        }),
        runId: "run-turn-2",
        executionTargetKind: "remote",
        sourceFailureCode: PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
        pluginTaskError: retryablePrepareError,
      }),
    ).resolves.toEqual({
      recoveryMode: "bootstrap_retry",
      providerSessionEstablished: false,
      providerEventsExist: false,
      checkpointExists: true,
    });

    const cleanCheckpointParts = await encryptNativeRunnerCheckpointParts(
      { companyId: "company-1", issueId: "issue-1", runId: "run-turn-2" },
      new Map([
        [
          "header",
          JSON.stringify({
            schema: "paperclip.runner.controller-checkpoint.v2",
            state: { identity: { runId: "run-turn-2" } },
          }),
        ],
        ["command:0", JSON.stringify({ type: "run.prepare", payload: { identity: { runId: "run-turn-2" } } })],
        ["event:0", JSON.stringify({ eventType: "session.resumed", envelope: { runId: "run-turn-1" } })],
      ]),
    );
    await expect(
      nativeProviderRecoveryEvidence({
        db: makeContinuationRecoveryDb({
          runId: "run-turn-2",
          runnerProfileJson: {
            sessionCheckpoint: {
              backendKind: "runner",
              driverKind: "codex_app_server",
              sessionId: "codex-thread-1",
              providerSessionId: "codex-thread-1",
              identity: { companyId: "company-1", agentId: "agent-1", issueId: "issue-1", runId: "run-turn-1", sessionId: "session-1" },
              cursor: "9",
              activeTurnId: null,
              terminalTurns: [{ turnId: "turn-run-turn-1", fingerprint: "{}" }],
              pendingRuntimeRequests: [],
            },
          },
          runEvents: [
            { runId: "run-turn-1", eventType: "item.started" },
            { runId: "run-turn-1", eventType: "turn.completed" },
          ],
          checkpointRows: cleanCheckpointParts,
        }),
        runId: "run-turn-2",
        executionTargetKind: "remote",
        sourceFailureCode: PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
        pluginTaskError: retryablePrepareError,
      }),
    ).resolves.toMatchObject({ recoveryMode: "bootstrap_retry" });

    await expect(
      nativeProviderRecoveryEvidence({
        db: makeContinuationRecoveryDb({
          runId: "run-turn-2",
          runnerProfileJson: {
            sessionCheckpoint: {
              backendKind: "runner",
              driverKind: "codex_app_server",
              sessionId: "codex-thread-1",
              providerSessionId: "codex-thread-1",
              identity: {
                companyId: "company-1",
                agentId: "agent-1",
                issueId: "issue-1",
                runId: "run-turn-1",
                sessionId: "session-1",
              },
              cursor: "18",
              activeTurnId: null,
              semanticResult: { summary: "Turn 1 done", reportedWorkDisposition: "yielded" },
              terminal: {
                schema: "paperclip.prp.terminal.v1",
                turnTerminalState: "completed",
                runTerminalState: "succeeded",
                reportedWorkDisposition: "yielded",
              },
              terminalTurns: [{ turnId: "turn-run-turn-1", fingerprint: '{"terminalState":"completed"}' }],
              pendingRuntimeRequests: [],
            },
          },
          resultJson: { pluginTaskError: retryablePrepareError },
        }),
        runId: "run-turn-2",
        metadataOnly: true,
        sourceFailureCode: PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
      }),
    ).resolves.toEqual({
      recoveryMode: "bootstrap_retry",
      providerSessionEstablished: false,
      providerEventsExist: false,
      checkpointExists: true,
    });
  });

  it("keeps ambiguous_state for submit operations, non-retryable prepare, durable provider/turn events, or an active/own turn in sessionCheckpoint", async () => {
    const baseCheckpoint = {
      backendKind: "runner",
      driverKind: "codex_app_server",
      sessionId: "codex-thread-1",
      providerSessionId: "codex-thread-1",
      identity: {
        companyId: "company-1",
        agentId: "agent-1",
        issueId: "issue-1",
        runId: "run-turn-2",
        sessionId: "session-1",
      },
      cursor: "18",
      activeTurnId: null,
      semanticResult: null,
      terminal: null,
      terminalTurns: [{ turnId: "turn-run-turn-1", fingerprint: "{}" }],
      pendingRuntimeRequests: [],
    };
    const retryablePrepareError = {
      operation: "prepare" as const,
      cause: "worker_timeout" as const,
      retryable: true,
      rpcErrorCode: "worker_error" as const,
    };

    for (const negative of [
      {
        label: "operation === submit",
        pluginTaskError: {
          operation: "submit" as const,
          cause: "worker_timeout" as const,
          retryable: true,
          rpcErrorCode: "worker_error" as const,
        },
        checkpoint: baseCheckpoint,
        events: [] as Array<{ runId: string; eventType: string }>,
      },
      {
        label: "prepare with retryable: false",
        pluginTaskError: {
          operation: "prepare" as const,
          cause: "invalid_request" as const,
          retryable: false,
          rpcErrorCode: "worker_error" as const,
        },
        checkpoint: baseCheckpoint,
        events: [] as Array<{ runId: string; eventType: string }>,
      },
      {
        label: "durable turn.started event exists for current run",
        pluginTaskError: retryablePrepareError,
        checkpoint: baseCheckpoint,
        events: [{ runId: "run-turn-2", eventType: "turn.started" }],
      },
      {
        label: "non-durable turn activity event (item.started) exists for current run",
        pluginTaskError: retryablePrepareError,
        checkpoint: baseCheckpoint,
        events: [{ runId: "run-turn-2", eventType: "item.started" }],
      },
      {
        label: "non-durable turn activity event (turn.completed) exists for current run",
        pluginTaskError: retryablePrepareError,
        checkpoint: baseCheckpoint,
        events: [{ runId: "run-turn-2", eventType: "turn.completed" }],
      },
      {
        label: "activeTurnId is present in sessionCheckpoint",
        pluginTaskError: retryablePrepareError,
        checkpoint: { ...baseCheckpoint, activeTurnId: "turn-in-flight" },
        events: [] as Array<{ runId: string; eventType: string }>,
      },
      {
        label: "awaitingProviderTurn is true in sessionCheckpoint",
        pluginTaskError: retryablePrepareError,
        checkpoint: { ...baseCheckpoint, awaitingProviderTurn: true },
        events: [] as Array<{ runId: string; eventType: string }>,
      },
      {
        label: "pendingRuntimeRequests is non-empty in sessionCheckpoint",
        pluginTaskError: retryablePrepareError,
        checkpoint: { ...baseCheckpoint, pendingRuntimeRequests: [{ id: "req-1" }] },
        events: [] as Array<{ runId: string; eventType: string }>,
      },
      {
        label: "terminalTurns already records a turn for current runId",
        pluginTaskError: retryablePrepareError,
        checkpoint: {
          ...baseCheckpoint,
          terminalTurns: [
            { turnId: "turn-run-turn-1", fingerprint: "{}" },
            { turnId: "turn-run-turn-2", fingerprint: "{}" },
          ],
        },
        events: [] as Array<{ runId: string; eventType: string }>,
      },
      {
        label: "current run already recorded its own semanticResult",
        pluginTaskError: retryablePrepareError,
        checkpoint: { ...baseCheckpoint, semanticResult: { summary: "already done" } },
        events: [] as Array<{ runId: string; eventType: string }>,
      },
    ]) {
      const evidence = await nativeProviderRecoveryEvidence({
        db: makeContinuationRecoveryDb({
          runId: "run-turn-2",
          runnerProfileJson: { sessionCheckpoint: negative.checkpoint },
          runEvents: negative.events,
        }),
        runId: "run-turn-2",
        executionTargetKind: "remote",
        sourceFailureCode: PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
        pluginTaskError: negative.pluginTaskError,
      });
      expect(evidence.recoveryMode, negative.label).toBe("ambiguous_state");
    }

    const turnStartCheckpointParts = await encryptNativeRunnerCheckpointParts(
      { companyId: "company-1", issueId: "issue-1", runId: "run-turn-2" },
      new Map([
        [
          "header",
          JSON.stringify({
            schema: "paperclip.runner.controller-checkpoint.v2",
            state: { identity: { runId: "run-turn-2" } },
          }),
        ],
        ["command:0", JSON.stringify({ type: "turn.start", payload: { identity: { runId: "run-turn-2" } } })],
      ]),
    );
    await expect(
      nativeProviderRecoveryEvidence({
        db: makeContinuationRecoveryDb({
          runId: "run-turn-2",
          runnerProfileJson: { sessionCheckpoint: baseCheckpoint },
          checkpointRows: turnStartCheckpointParts,
        }),
        runId: "run-turn-2",
        executionTargetKind: "remote",
        sourceFailureCode: PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
        pluginTaskError: retryablePrepareError,
      }),
    ).resolves.toMatchObject({ recoveryMode: "ambiguous_state" });

    const currentRunEventCheckpointParts = await encryptNativeRunnerCheckpointParts(
      { companyId: "company-1", issueId: "issue-1", runId: "run-turn-2" },
      new Map([
        [
          "header",
          JSON.stringify({
            schema: "paperclip.runner.controller-checkpoint.v2",
            state: { identity: { runId: "run-turn-2" } },
          }),
        ],
        ["event:0", JSON.stringify({ eventType: "session.started", envelope: { runId: "run-turn-2" } })],
      ]),
    );
    await expect(
      nativeProviderRecoveryEvidence({
        db: makeContinuationRecoveryDb({
          runId: "run-turn-2",
          runnerProfileJson: { sessionCheckpoint: baseCheckpoint },
          checkpointRows: currentRunEventCheckpointParts,
        }),
        runId: "run-turn-2",
        executionTargetKind: "remote",
        sourceFailureCode: PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
        pluginTaskError: retryablePrepareError,
      }),
    ).resolves.toMatchObject({ recoveryMode: "ambiguous_state" });

    const retiredRunId = "20000000-0000-4000-8000-000000000002";
    const retiredHeaderMaterial = nativeCheckpointRetirement({
      companyId: "company-1",
      agentId: "10000000-0000-4000-8000-000000000001",
      sessionId: "session-1",
      runIds: [retiredRunId],
    });
    await expect(
      nativeProviderRecoveryEvidence({
        db: makeContinuationRecoveryDb({
          runId: retiredRunId,
          runnerProfileJson: { sessionCheckpoint: baseCheckpoint },
          checkpointRows: [
            {
              companyId: "company-1",
              issueId: "issue-1",
              runId: retiredRunId,
              part: "header",
              material: retiredHeaderMaterial,
            },
          ],
        }),
        runId: retiredRunId,
        executionTargetKind: "remote",
        sourceFailureCode: PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
        pluginTaskError: retryablePrepareError,
      }),
    ).resolves.toMatchObject({ recoveryMode: "ambiguous_state" });

    await expect(
      nativeProviderRecoveryEvidence({
        db: makeContinuationRecoveryDb({
          runId: "run-turn-2",
          runnerProfileJson: { sessionCheckpoint: baseCheckpoint },
          checkpointRows: [
            {
              companyId: "company-1",
              issueId: "issue-1",
              runId: "run-turn-2",
              part: "header",
              material: { corrupted: true },
            },
          ],
        }),
        runId: "run-turn-2",
        executionTargetKind: "remote",
        sourceFailureCode: PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
        pluginTaskError: retryablePrepareError,
      }),
    ).resolves.toMatchObject({ recoveryMode: "ambiguous_state" });

    const now = new Date("2026-12-10T10:00:00.000Z");
    expect(nativeSessionFailureDisposition(1, now, PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE)).toMatchObject({
      phase: "retryable_failure",
    });
    expect(nativeSessionFailureDisposition(2, now, PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE)).toMatchObject({
      phase: "retryable_failure",
    });
    expect(nativeSessionFailureDisposition(3, now, PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE)).toEqual({
      phase: "terminal_failure",
      failureCode: "native_session_retry_exhausted",
      nextAttemptAt: null,
    });
  });

  it("settles remote plugin-sandbox Turn 2 prepare failure as retryable bootstrap_retry instead of immediate terminal ambiguous_state", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-turn2-prepare-"));
    tempDirs.push(root);
    await mkdir(join(root, "state"), { recursive: true });
    await mkdir(join(root, "instructions"), { recursive: true });
    await writeFile(join(root, "instructions", "AGENTS.md"), "# instructions\n", "utf8");
    const authHome = join(root, "auth");
    await mkdir(authHome, { recursive: true });
    await writeFile(join(authHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "synthetic-key" }), {
      mode: 0o600,
    });
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(root, "state"));
    vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({
      kind: "no_prior_execution",
    });
    vi.spyOn(runtimeApi, "resolveLocalRuntimeApiUrl").mockReturnValue("http://127.0.0.1:3100");
    vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockResolvedValue("codex-task-1");

    const current = createCodexExecution(root, "run-turn-2-exec", "prepare-retry");
    const finalizationUpdates: Record<string, unknown>[] = [];
    const coordinator = {
      runId: current.binding.runId,
      companyId: current.binding.companyId,
      issueId: current.binding.issueId,
      attempt: 0,
      phase: "observed",
      leaseOwner: null,
      leaseExpiresAt: null,
      resultId: null,
      controllerBootId: null,
      controllerGeneration: 0,
      failureDetail: null,
      recoveryHistory: [],
    };
    const makeChain = (rows: unknown[]) => {
      const chain: Record<string, unknown> = {
        where: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        orderBy: () => chain,
        for: () => chain,
        limit: () => chain,
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve(rows).then(resolve, reject),
      };
      return chain;
    };
    const carriedCheckpoint = {
      backendKind: "runner",
      driverKind: "codex_app_server",
      sessionId: "codex-thread-1",
      providerSessionId: "codex-thread-1",
      identity: {
        companyId: current.binding.companyId,
        agentId: current.binding.agentId,
        issueId: current.binding.issueId,
        runId: current.binding.runId,
        sessionId: current.session.normalizedSessionId,
      },
      cursor: "9",
      activeTurnId: null,
      semanticResult: null,
      terminal: null,
      terminalTurns: [{ turnId: "turn-prior", fingerprint: "{}" }],
      pendingRuntimeRequests: [],
    };
    const db = {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
      select: (fields?: Record<string, unknown>) => ({
        from: (table: unknown) => {
          if (table === nativeRunFinalizations) return makeChain([coordinator]);
          if (table === heartbeatRunEvents) return makeChain([]);
          if (table === heartbeatRuns) {
            if (fields?.runId === heartbeatRuns.id || fields?.run === heartbeatRuns) {
              return makeChain([]);
            }
            return makeChain([
              {
                id: current.binding.runId,
                runId: current.binding.runId,
                companyId: current.binding.companyId,
                agentId: current.binding.agentId,
                nativeIssueId: current.binding.issueId,
                nativeSessionId: current.session.normalizedSessionId,
                runnerInstanceId: "runner-turn-2",
                completionContractId: current.completionContract.id,
                completionContractSha256: current.completionContract.sha256,
                agentStatus: "active",
                assigneeAgentId: current.binding.agentId,
                issueAssigneeAgentId: current.binding.agentId,
                issueExecutionRunId: current.binding.runId,
                runtimeMode: "native",
                status: "running",
                resultJson: {},
                runnerProfileJson: { sessionCheckpoint: carriedCheckpoint },
                contextSnapshot: null,
                createdAt: new Date("2026-12-10T10:00:00.000Z"),
              },
            ]);
          }
          if (table === issues) {
            return makeChain([
              {
                id: current.binding.issueId,
                companyId: current.binding.companyId,
                assigneeAgentId: current.binding.agentId,
                status: "in_progress",
                executionRunId: current.binding.runId,
                checkoutRunId: null,
              },
            ]);
          }
          if (table === environmentLeases) {
            return makeChain([
              {
                id: "lease-turn-2",
                provider: "remote",
                providerLeaseId: "codex-task-turn-2",
                metadata: {},
              },
            ]);
          }
          return makeChain([]);
        },
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => {
          if (table === nativeRunFinalizations) finalizationUpdates.push(values);
          return {
            where: () =>
              Object.assign(Promise.resolve([]), {
                returning: async () => [{ runId: current.binding.runId, id: current.binding.runId, resultId: null }],
              }),
          };
        },
      }),
      insert: () => ({
        values: (values: unknown) => {
          const chain: Record<string, unknown> = {
            onConflictDoNothing: () => chain,
            onConflictDoUpdate: () => chain,
            returning: async () => [values],
            then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
              Promise.resolve([values]).then(resolve, reject),
          };
          return chain;
        },
      }),
      execute: async () => [],
    } as unknown as Db;

    const prepareErr = buildPluginTaskOperationError(
      "prepare",
      new JsonRpcCallError({
        code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message: "worker request timed out",
      }),
    );
    mockBackendState.createBackend.mockReturnValue({ kind: "codex_local" });
    mockBackendState.execute.mockRejectedValueOnce(prepareErr);

    const runnerTask = vi.fn(async (op: { kind: string }) => {
      if (op.kind === "describe") {
        return {
          kind: "description",
          taskId: "codex-task-turn-2",
          warmTaskVersion: 1,
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          runner: { version: "fixture", digest: `sha256:${"b".repeat(64)}` },
        };
      }
      return { kind: "status", taskId: "codex-task-turn-2", phase: "completed", executionStopped: true };
    });

    await expect(
      executePaperclipNativeSession({
        runnerInstanceId: "runner-turn-2",
        useRunnerd: true,
        runnerIngressAuthorized: true,
        managedAiCredentialHome: authHome,
        managedAiAccountIdentity: "grant-openai:user-1:secret-1:0",
        managedAiCredentialIdentity: "grant-openai:user-1:gen-1",
        runnerEnvironment: { OPENAI_API_KEY: "synthetic-key" },
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: "env-sandbox",
          remoteCwd: "/workspace",
          leaseId: "lease-turn-2",
          sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "codex-task-turn-2" },
          runnerTask: runnerTask as never,
        } as never,
        db,
        execution: current,
      }),
    ).rejects.toThrow();

    const settled = finalizationUpdates.find(
      (entry) => entry.phase === "retryable_failure" || entry.phase === "terminal_failure",
    );
    expect(settled).toMatchObject({
      phase: "retryable_failure",
      failureCode: "native_session_interrupted",
      failureDetail: expect.objectContaining({
        originalFailureCode: PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
        recoveryMode: "bootstrap_retry",
        recoverable: true,
      }),
    });
    expect(settled?.nextAttemptAt).toBeInstanceOf(Date);
  });
});
