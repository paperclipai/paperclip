import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import {
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  nativeRunnerCheckpoints,
  type Db,
} from "@paperclipai/db";
import {
  NativeProviderTerminalFailure,
  type NativeExecutionInput,
} from "../../vendor/paperclip-runner/index.js";
import * as runtimeApi from "../../runtime-api.js";
import * as environmentTaskRuntime from "../environment-task-runtime.js";
import { agentRunFailureCause } from "../agent-task-run-telemetry.js";
import { continuesAutomatically } from "../continuation-cause.js";
import { NATIVE_PREPARATION_FENCING_VERSION } from "./native-active-runs.js";
import * as controllerRecovery from "./native-controller-recovery.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import { classifyCodexRunnerExitFailure } from "./native-preturn-recovery-proof.js";
import { encryptNativeRunnerCheckpointParts } from "./native-runner-checkpoint.js";
import * as runnerCheckpoint from "./native-runner-checkpoint.js";
import {
  describeExitedRemoteRunnerReason,
  formatStoppedPluginTaskCompletionDiagnostic,
  readRemoteRunnerRecoveryDiagnostic,
} from "./remote-runner-recovery-diagnostics.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";
import {
  closeIdleWarmNativeSessionsForRestart,
  executePaperclipNativeSession,
  nativeProviderRecoveryEvidence,
  nativeSessionFailureSourceCode,
  scopedRunnerdStateRoot,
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
    companyId: "company-codex-classification",
    runId,
    agentId: `agent-cc-${scopeSuffix}`,
    issue: {
      id: `issue-cc-${scopeSuffix}`,
      identifier: "CC-1",
      title: "Classify Codex provider exits and pre-turn timeouts",
      description: null,
      workMode: "standard",
    },
    taskPrompt: "Continue the task turn",
    workspace: {
      id: `workspace-cc-${scopeSuffix}`,
      cwd,
      repoUrl: null,
      repoRef: null,
      branchName: null,
    },
    normalizedSessionId: `session-cc-${scopeSuffix}`,
    provider: "codex",
    model: null,
    completionContract: {
      id: "contract-cc",
      sha256: `sha256:${"e".repeat(64)}`,
      schemaVersion: "paperclip.run-result.v1",
      contract: {
        revision: "1",
        objective: "Classify Codex provider exits and pre-turn timeouts",
        criteria: [{ id: "objective", requirement: "Complete task turn" }],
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

function makeExecutionMockDb(options: {
  execution: NativeExecutionInput;
  attempt?: number;
  runnerProfileJson?: Record<string, unknown>;
  runEvents?: Array<{ eventType: string }>;
  finalizationUpdates: Record<string, unknown>[];
  runUpdates: Record<string, unknown>[];
}): Db {
  const { execution } = options;
  const coordinator = {
    runId: execution.binding.runId,
    companyId: execution.binding.companyId,
    issueId: execution.binding.issueId,
    attempt: options.attempt ?? 0,
    phase: options.attempt && options.attempt > 0 ? "retryable_failure" : "observed",
    recoveryState: options.attempt && options.attempt > 0 ? "resuming_session" : null,
    leaseOwner: null,
    leaseExpiresAt: null,
    resultId: null,
    controllerBootId: null,
    controllerGeneration: 0,
    failureDetail:
      options.attempt && options.attempt > 0
        ? {
            recoveryMode: "bootstrap_retry",
            recoverable: true,
            providerSessionEstablished: false,
            providerEventsExist: false,
            checkpointExists: false,
          }
        : null,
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
  const db = {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === nativeRunFinalizations) return makeChain([coordinator]);
        if (table === heartbeatRunEvents) return makeChain(options.runEvents ?? []);
        if (table === heartbeatRuns) {
          if (fields?.runId === heartbeatRuns.id || fields?.run === heartbeatRuns) return makeChain([]);
          return makeChain([
            {
              id: execution.binding.runId,
              runId: execution.binding.runId,
              companyId: execution.binding.companyId,
              agentId: execution.binding.agentId,
              nativeIssueId: execution.binding.issueId,
              nativeSessionId: execution.session.normalizedSessionId,
              runnerInstanceId: "runner-cc-1",
              completionContractId: execution.completionContract.id,
              completionContractSha256: execution.completionContract.sha256,
              agentStatus: "active",
              assigneeAgentId: execution.binding.agentId,
              issueAssigneeAgentId: execution.binding.agentId,
              issueExecutionRunId: execution.binding.runId,
              runtimeMode: "native",
              status: "running",
              error: null,
              errorCode: null,
              nativePhase: "observed",
              resultJson: {},
              runnerProfileJson: options.runnerProfileJson ?? {},
              contextSnapshot: null,
              createdAt: new Date("2026-12-10T10:00:00.000Z"),
            },
          ]);
        }
        if (table === issues) {
          return makeChain([
            {
              id: execution.binding.issueId,
              companyId: execution.binding.companyId,
              assigneeAgentId: execution.binding.agentId,
              status: "in_progress",
              executionRunId: execution.binding.runId,
              checkoutRunId: null,
            },
          ]);
        }
        if (table === environmentLeases) {
          return makeChain([
            { id: "lease-cc-1", provider: "remote", providerLeaseId: "codex-task-cc-1", metadata: {} },
          ]);
        }
        return makeChain([]);
      },
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => {
        if (table === nativeRunFinalizations) options.finalizationUpdates.push(values);
        if (table === heartbeatRuns) options.runUpdates.push(values);
        return {
          where: () =>
            Object.assign(Promise.resolve([]), {
              returning: async () => [
                {
                  runId: execution.binding.runId,
                  id: execution.binding.runId,
                  resultId: null,
                  status: values.status ?? "running",
                  nativePhase: values.nativePhase ?? "observed",
                  errorCode: values.errorCode ?? null,
                  error: values.error ?? null,
                },
              ],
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
  return db;
}

async function createTempRunnerFixture(prefix: string): Promise<{ root: string; authHome: string }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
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
  return { root, authHome };
}

async function writeExternalControlPlaneMarker(execution: NativeExecutionInput): Promise<void> {
  const scopedRoot = scopedRunnerdStateRoot(execution);
  await mkdir(join(scopedRoot, "control-plane"), { recursive: true });
  await writeFile(
    join(scopedRoot, "control-plane", "control-plane-state.json"),
    JSON.stringify({
      schema: "paperclip.runner.external-control-plane-state.v1",
      identity: {
        runnerInstanceId: "runner-cc-1",
        environmentLeaseId: execution.binding.executionWorkspaceId,
        runId: execution.binding.runId,
        normalizedSessionId: execution.session.normalizedSessionId,
        turnId: `turn-${execution.binding.runId}`,
        itemId: `item-${execution.binding.runId}`,
      },
    }),
    "utf8",
  );
}

describe("Defect 1A: remote-runner-recovery-diagnostics preserves causal message head across ANSI stderr tails", () => {
  const ansiBubblewrapAndModelsEof =
    'runner stopped after an error: failed to start Codex provider: failed to start codex provider: Codex initialize process exited before responding (exitCode=Some(1), signal=None) stderrTail="\\u{1b}[2m2026-12-10T08:31:07.100000Z\\u{1b}[0m \\u{1b}[31mERROR\\u{1b}[0m \\u{1b}[2mcodex_app_server\\u{1b}[0m\\u{1b}[2m:\\u{1b}[0m Codex could not find bubblewrap on PATH. Install bubblewrap with your OS package manager. See the sandbox prerequisites: https://developers.openai.com/codex/concepts/sandboxing#prerequisites. Codex will use the bundled bubblewrap in the meantime.\\n\\u{1b}[2m2026-12-10T08:31:07.882918Z\\u{1b}[0m \\u{1b}[31mERROR\\u{1b}[0m \\u{1b}[2mcodex_models_manager::manager\\u{1b}[0m\\u{1b}[2m:\\u{1b}[0m failed to load models cache: EOF while parsing a list at line 129 column 0"';

  const ansiThreadResumeSigkill =
    'runner stopped after an error: failed to resume Codex provider: failed to start codex provider: Codex thread/resume process exited before responding (exitCode=None, signal=Some(9)) stderrTail="\\u{1b}[2m2026-12-10T02:40:37.819206Z\\u{1b}[0m \\u{1b}[31mERROR\\u{1b}[0m \\u{1b}[2mcodex_app_server\\u{1b}[0m\\u{1b}[2m:\\u{1b}[0m Codex could not find bubblewrap on PATH. Install bubblewrap with your OS package manager. See the sandbox prerequisites: https://developers.openai.com/codex/concepts/sandboxing#prerequisites. Codex will use the bundled bubblewrap in the meantime."';

  it("strips ANSI escape sequences and preserves both the causal prefix and trailing stderr in describeExitedRemoteRunnerReason and readRemoteRunnerRecoveryDiagnostic", () => {
    const described = describeExitedRemoteRunnerReason(
      { diagnostics: [ansiBubblewrapAndModelsEof, ansiThreadResumeSigkill] },
      (text) => text,
    );
    expect(described.runnerDiagnostics).toHaveLength(2);
    for (const item of described.runnerDiagnostics!) {
      expect(item.length).toBeLessThanOrEqual(500);
      expect(item).not.toContain("\\u{1b}[");
      expect(item).toMatch(/^runner stopped after an error: failed to (?:start|resume) Codex provider:/);
    }
    expect(described.runnerDiagnostics![0]).toContain("Codex initialize process exited before responding");
    expect(described.runnerDiagnostics![0]).toContain("failed to load models cache: EOF while parsing a list");
    expect(described.runnerDiagnostics![1]).toContain(
      "failed to start codex provider: Codex thread/resume process exited before responding (exitCode=None, signal=Some(9))",
    );

    const parsed = readRemoteRunnerRecoveryDiagnostic({
      stage: "process_verification",
      reason: "process_not_running",
      runnerDiagnostics: [ansiBubblewrapAndModelsEof],
    });
    expect(parsed?.runnerDiagnostics?.[0]).toMatch(
      /^runner stopped after an error: failed to start Codex provider:/,
    );
    expect(parsed?.runnerDiagnostics?.[0]).toContain("failed to load models cache: EOF");
  });

  it("preserves leading causal phrases in formatStoppedPluginTaskCompletionDiagnostic for single and multi-entry ANSI diagnostics while redacting before truncation", () => {
    const priorEntry =
      `session.open command failed: failed to start Codex provider: failed to start codex provider: Codex thread/resume response timed out stderrTail="\u001b[31mERROR\u001b[0m Bearer secret-token-123 ${"x".repeat(820)}"`;
    const finalEntry = "runner stopped after an error: provider startup ownership remains unadmitted";

    const formatted = formatStoppedPluginTaskCompletionDiagnostic({
      status: { phase: "failed", exitCode: 1, sessionStateAvailable: true },
      exitedDiagnostics: {
        runnerLifecycle: "ready",
        runnerDiagnostics: [priorEntry, finalEntry],
      },
      durableState: "read",
      redact: (text) => text.replaceAll("secret-token-123", "***REDACTED***"),
    });

    expect(formatted.length).toBeLessThanOrEqual(1_000);
    expect(formatted).not.toContain("secret-token-123");
    expect(formatted).not.toContain("\u001b[");
    expect(formatted).toContain(
      "diagnostics=session.open command failed: failed to start Codex provider: failed to start codex provider: Codex thread/resume response timed out",
    );
    expect(formatted).toContain(finalEntry);
  });
});

describe("Defect 1B: wrapped Codex runner exit diagnostics classify to provider failure codes while genuine runnerd crashes stay native_runner_process_exited", () => {
  it("classifies wrapped mid-turn Notification transport, recovery ingress, and truncated Codex diagnostics to provider_initialize_timeout / provider_request_timeout / provider_process_exited", () => {
    const cases: Array<{
      label: string;
      error: unknown;
      expected: "provider_initialize_timeout" | "provider_request_timeout" | "provider_process_exited";
    }> = [
      {
        label: "mid-turn Notification transport wrapper around Codex initialize timeout",
        error: new Error(
          "Notification transport failed closed: native_runner_process_exited: runnerd exited unexpectedly with code 1: plugin task phase=failed exitCode=1 sessionStateAvailable=false lifecycle=ready diagnostics=runner stopped after an error: failed to resume Codex provider: failed to start codex provider: Codex initialize response timed out",
        ),
        expected: "provider_initialize_timeout",
      },
      {
        label: "NativeProviderTerminalFailure notification_transport_failed wrapper around Codex thread/read timeout",
        error: new NativeProviderTerminalFailure(
          "notification_transport_failed",
          false,
          'Notification transport failed closed: native_runner_process_exited: runnerd exited unexpectedly with code 1: plugin task phase=failed exitCode=1 sessionStateAvailable=false lifecycle=ready diagnostics=transport reconnect scheduled: WebSocket transport failed: IO error: Broken pipe (os error 32) | ter an error: failed to resume Codex provider: failed to start codex provider: Codex thread/read response timed out stderrTail="codex_app_server: bubblewrap"',
        ),
        expected: "provider_request_timeout",
      },
      {
        label: "NativeProviderTerminalFailure notification_transport_failed wrapper around Codex thread/resume timeout",
        error: new NativeProviderTerminalFailure(
          "notification_transport_failed",
          false,
          'Notification transport failed closed: native_runner_process_exited: runnerd exited unexpectedly with code 1: plugin task phase=failed exitCode=1 sessionStateAvailable=false lifecycle=ready diagnostics=runner advanced to a new warm run authority | r an error: failed to resume Codex provider: failed to start codex provider: Codex thread/resume response timed out stderrTail="codex_app_server"',
        ),
        expected: "provider_request_timeout",
      },
      {
        label: "native_session_recovery_failed runner_ingress_unavailable wrapper around Codex thread/resume timeout",
        error: new Error(
          'native_session_recovery_failed: Error: runner_ingress_unavailable: runnerd exited unexpectedly with code 1: plugin task phase=failed exitCode=1 sessionStateAvailable=true lifecycle=ready diagnostics=mand failed: failed to start Codex provider: failed to start codex provider: Codex thread/resume response timed out stderrTail="codex_app_server" | runner stopped after an error: provider startup ownership remains unadmitted',
        ),
        expected: "provider_request_timeout",
      },
      {
        label: "pre-fix left-truncated 'ailed to start codex provider' with SIGKILL child exit",
        error: new NativeProviderTerminalFailure(
          "notification_transport_failed",
          false,
          'Notification transport failed closed: native_runner_process_exited: runnerd exited unexpectedly with code 1: plugin task phase=failed exitCode=1 sessionStateAvailable=false lifecycle=ready diagnostics=ailed to start codex provider: Codex thread/resume process exited before responding (exitCode=None, signal=Some(9)) stderrTail="codex_app_server"',
        ),
        expected: "provider_process_exited",
      },
      {
        label: "models cache EOF corruption diagnostic inside wrapped runnerd exit",
        error: new NativeProviderTerminalFailure(
          "notification_transport_failed",
          false,
          'Notification transport failed closed: native_runner_process_exited: runnerd exited unexpectedly with code 1: plugin task phase=failed exitCode=1 sessionStateAvailable=false lifecycle=ready diagnostics=app_server\\u{1b}[0m\\u{1b}[2m:\\u{1b}[0m Codex could not find bubblewrap on PATH.\\n\\u{1b}[2m2026-12-10T08:31:07.882918Z\\u{1b}[0m \\u{1b}[31mERROR\\u{1b}[0m \\u{1b}[2mcodex_models_manager::manager\\u{1b}[0m\\u{1b}[2m:\\u{1b}[0m failed to load models cache: EOF while parsing a list at line 129 column 0"',
        ),
        expected: "provider_process_exited",
      },
    ];

    for (const testCase of cases) {
      const message = testCase.error instanceof Error ? testCase.error.message : String(testCase.error);
      expect(classifyCodexRunnerExitFailure(message), `${testCase.label} (helper)`).toBe(testCase.expected);
      const sourceCode = nativeSessionFailureSourceCode(testCase.error);
      expect(sourceCode, `${testCase.label} (sourceCode)`).toBe(testCase.expected);
      expect(
        agentRunFailureCause({ errorCode: sourceCode, providerFailureCategory: null }),
        `${testCase.label} (telemetry)`,
      ).toBe("provider_error");
    }
  });

  it("keeps genuine non-provider runnerd crashes and adopted-runner exits as native_runner_process_exited (platform_error)", () => {
    for (const genuineCrash of [
      new Error("native_runner_process_exited: runnerd exited unexpectedly with code 1"),
      new Error("native_runner_process_exited: runnerd exited unexpectedly with code 137"),
      new Error(
        "Notification transport failed closed: native_runner_process_exited: runnerd exited unexpectedly with code 1: plugin task phase=failed exitCode=137 sessionStateAvailable=false lifecycle=failed diagnostics=runner outbox write failed",
      ),
      new NativeProviderTerminalFailure(
        "notification_transport_failed",
        false,
        "Notification transport failed closed: native_runner_process_exited: runnerd exited unexpectedly with code 1: plugin task phase=failed exitCode=1 sessionStateAvailable=false",
      ),
      new Error(
        "native_session_recovery_failed: Error: runner_ingress_unavailable: runnerd exited unexpectedly with code 1: plugin task phase=failed exitCode=1 sessionStateAvailable=false",
      ),
      new Error(
        "native_adopted_runner_exited: runner exited before PRP authentication: diagnostics=runner stopped after an error: Codex provider failed: stream closed",
      ),
    ]) {
      const code = nativeSessionFailureSourceCode(genuineCrash);
      expect(code, genuineCrash.message).toBe("native_runner_process_exited");
      expect(agentRunFailureCause({ errorCode: code, providerFailureCategory: null })).toBe("platform_error");
    }

    expect(
      nativeSessionFailureSourceCode(
        new Error(
          "runner_process_termination_unconfirmed: Notification transport failed closed: native_runner_process_exited: failed to start Codex provider: Codex initialize response timed out",
        ),
      ),
    ).toBe("native_session_interrupted");
    expect(
      nativeSessionFailureSourceCode(
        new Error(
          "native_session_recovery_failed: runnerd exited unexpectedly: native_event_replay_conflict: failover backup is behind the controller cursor",
        ),
      ),
    ).toBe("native_event_replay_conflict");
  });
});

describe("Defect 2: Turn 2+ pre-activation native_execution_startup_expired takes bounded bootstrap_retry without risking duplicate turns", () => {
  const pgDialect = new PgDialect();

  function makeRecoveryEvidenceDb(options: {
    runId?: string;
    error?: string | null;
    runnerProfileJson?: Record<string, unknown>;
    runEvents?: Array<{ runId: string; eventType: string }>;
    checkpointRows?: Array<{
      companyId: string;
      issueId: string;
      runId: string;
      part: string;
      material: Record<string, unknown>;
    }>;
  }): Db {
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
                      error: options.error ?? null,
                      createdAt: new Date("2026-12-10T10:00:00.000Z"),
                      runnerProfileJson: options.runnerProfileJson ?? {},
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

  it("grants bootstrap_retry on Turn 2+ pre-activation native_execution_startup_expired with zero current-run turn activity and stays conservative once any turn activity exists", async () => {
    const settledTurn1Checkpoint = {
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
      cursor: "14",
      activeTurnId: null,
      semanticResult: { summary: "Turn 1 complete", reportedWorkDisposition: "yielded" },
      terminal: {
        schema: "paperclip.prp.terminal.v1",
        turnTerminalState: "completed",
        runTerminalState: "succeeded",
        reportedWorkDisposition: "yielded",
      },
      terminalTurns: [{ turnId: "turn-run-turn-1", fingerprint: "{}" }],
      pendingRuntimeRequests: [],
    };
    const runnerProfileJson = {
      nativePreparationFencingVersion: NATIVE_PREPARATION_FENCING_VERSION,
      sessionCheckpoint: settledTurn1Checkpoint,
    };

    await expect(
      nativeProviderRecoveryEvidence({
        db: makeRecoveryEvidenceDb({
          runId: "run-turn-2",
          error: "native_execution_startup_expired",
          runnerProfileJson,
        }),
        runId: "run-turn-2",
        executionTargetKind: "remote",
        sourceFailureCode: "native_session_interrupted",
      }),
    ).resolves.toEqual({
      recoveryMode: "bootstrap_retry",
      providerSessionEstablished: false,
      providerEventsExist: false,
      checkpointExists: true,
    });

    await expect(
      nativeProviderRecoveryEvidence({
        db: makeRecoveryEvidenceDb({
          runId: "run-turn-2",
          error: "native_execution_startup_expired",
          runnerProfileJson,
          runEvents: [{ runId: "run-turn-2", eventType: "turn.submitted" }],
        }),
        runId: "run-turn-2",
        executionTargetKind: "remote",
        sourceFailureCode: "native_session_interrupted",
      }),
    ).resolves.toMatchObject({ recoveryMode: "ambiguous_state" });

    const turnStartParts = await encryptNativeRunnerCheckpointParts(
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
        db: makeRecoveryEvidenceDb({
          runId: "run-turn-2",
          error: "native_execution_startup_expired",
          runnerProfileJson,
          checkpointRows: turnStartParts,
        }),
        runId: "run-turn-2",
        executionTargetKind: "remote",
        sourceFailureCode: "native_session_interrupted",
      }),
    ).resolves.toMatchObject({ recoveryMode: "ambiguous_state" });

    const metadataTurnStartResult = await nativeProviderRecoveryEvidence({
      db: makeRecoveryEvidenceDb({
        runId: "run-turn-2",
        error: "native_execution_startup_expired",
        runnerProfileJson,
        checkpointRows: turnStartParts,
      }),
      runId: "run-turn-2",
      metadataOnly: true,
      sourceFailureCode: "native_session_interrupted",
    });
    expect(metadataTurnStartResult.recoveryMode).not.toBe("bootstrap_retry");

    await expect(
      nativeProviderRecoveryEvidence({
        db: makeRecoveryEvidenceDb({
          runId: "run-turn-2",
          error: "WebSocket connection closed mid-turn",
          runnerProfileJson,
        }),
        runId: "run-turn-2",
        executionTargetKind: "remote",
        sourceFailureCode: "native_session_interrupted",
      }),
    ).resolves.toMatchObject({ recoveryMode: "ambiguous_state" });
  });

  it("settles remote plugin-sandbox Turn 2 attachRun stage-ceiling native_execution_startup_expired as retryable bootstrap_retry on Attempt 1, while post-admission expiry stays ambiguous_state", async () => {
    const { root, authHome } = await createTempRunnerFixture("paperclip-turn2-attach-expired-");
    vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockResolvedValue("codex-task-cc-1");

    const turn2Exec = createCodexExecution(root, "run-turn-2-attach-ceil", "attach-ceil");
    const carriedCheckpoint = {
      backendKind: "runner",
      driverKind: "codex_app_server",
      sessionId: "codex-thread-1",
      providerSessionId: "codex-thread-1",
      identity: {
        companyId: turn2Exec.binding.companyId,
        agentId: turn2Exec.binding.agentId,
        issueId: turn2Exec.binding.issueId,
        runId: "run-turn-1-prior",
        sessionId: turn2Exec.session.normalizedSessionId,
      },
      cursor: "9",
      activeTurnId: null,
      semanticResult: null,
      terminal: null,
      terminalTurns: [{ turnId: "turn-prior", fingerprint: "{}" }],
      pendingRuntimeRequests: [],
    };
    const runnerTask = vi.fn(async (op: { kind: string }) => {
      if (op.kind === "describe") {
        return {
          kind: "description",
          taskId: "codex-task-cc-1",
          warmTaskVersion: 1,
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          runner: { version: "fixture", digest: `sha256:${"b".repeat(64)}` },
        };
      }
      return { kind: "status", taskId: "codex-task-cc-1", phase: "completed", executionStopped: true };
    });
    const remoteTarget = {
      kind: "remote",
      transport: "sandbox",
      environmentId: "env-sandbox",
      remoteCwd: "/workspace",
      leaseId: "lease-cc-1",
      sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "codex-task-cc-1" },
      runnerTask: runnerTask as never,
    } as never;

    const preAttachFinalizations: Record<string, unknown>[] = [];
    const preAttachRunUpdates: Record<string, unknown>[] = [];
    mockBackendState.createBackend.mockReturnValue({ kind: "codex_local" });
    mockBackendState.execute.mockRejectedValueOnce(new Error("native_execution_startup_expired"));

    await expect(
      executePaperclipNativeSession({
        runnerInstanceId: "runner-cc-1",
        useRunnerd: true,
        runnerIngressAuthorized: true,
        managedAiCredentialHome: authHome,
        managedAiAccountIdentity: "grant-openai:user-1:secret-1:0",
        managedAiCredentialIdentity: "grant-openai:user-1:gen-1",
        runnerEnvironment: { OPENAI_API_KEY: "synthetic-key" },
        runnerExecutionTarget: remoteTarget,
        db: makeExecutionMockDb({
          execution: turn2Exec,
          runnerProfileJson: {
            nativePreparationFencingVersion: NATIVE_PREPARATION_FENCING_VERSION,
            sessionCheckpoint: carriedCheckpoint,
          },
          finalizationUpdates: preAttachFinalizations,
          runUpdates: preAttachRunUpdates,
        }),
        execution: turn2Exec,
      }),
    ).rejects.toThrow("native_execution_startup_expired");

    const preAttachSettled = preAttachFinalizations.find(
      (entry) => entry.phase === "retryable_failure" || entry.phase === "terminal_failure",
    );
    expect(preAttachSettled).toMatchObject({
      phase: "retryable_failure",
      failureCode: "native_session_interrupted",
      failureDetail: expect.objectContaining({
        recoveryMode: "bootstrap_retry",
        recoverable: true,
        providerSessionEstablished: false,
        providerEventsExist: false,
        checkpointExists: true,
      }),
    });
    expect(preAttachSettled?.nextAttemptAt).toBeInstanceOf(Date);

    const postAdmissionExec = createCodexExecution(root, "run-turn-2-post-admit", "post-admit");
    const postAdmitFinalizations: Record<string, unknown>[] = [];
    const postAdmitRunUpdates: Record<string, unknown>[] = [];
    mockBackendState.execute.mockImplementationOnce(
      async (options: { onSession?: (session: unknown) => Promise<void> }) => {
        await options.onSession?.({ close: async () => undefined });
        throw new Error("native_execution_startup_expired");
      },
    );

    await expect(
      executePaperclipNativeSession({
        runnerInstanceId: "runner-cc-1",
        useRunnerd: true,
        runnerIngressAuthorized: true,
        managedAiCredentialHome: authHome,
        managedAiAccountIdentity: "grant-openai:user-1:secret-1:0",
        managedAiCredentialIdentity: "grant-openai:user-1:gen-1",
        runnerEnvironment: { OPENAI_API_KEY: "synthetic-key" },
        runnerExecutionTarget: remoteTarget,
        db: makeExecutionMockDb({
          execution: postAdmissionExec,
          runnerProfileJson: {
            nativePreparationFencingVersion: NATIVE_PREPARATION_FENCING_VERSION,
            sessionCheckpoint: carriedCheckpoint,
          },
          finalizationUpdates: postAdmitFinalizations,
          runUpdates: postAdmitRunUpdates,
        }),
        execution: postAdmissionExec,
      }),
    ).rejects.toThrow("native_execution_startup_expired");

    const postAdmitSettled = postAdmitFinalizations.find(
      (entry) => entry.phase === "retryable_failure" || entry.phase === "terminal_failure",
    );
    expect(postAdmitSettled).toMatchObject({
      phase: "terminal_failure",
      failureCode: "native_session_interrupted",
      nextAttemptAt: null,
      failureDetail: expect.objectContaining({
        recoveryMode: "ambiguous_state",
      }),
    });
  });
});

describe("Defect 3: connected-runner idle-queue PRP session.open timeouts classify as provider_initialize_timeout once retries are unavailable or exhausted", () => {
  it("classifies connected-runner (pending ahead 0) session.open timeouts as provider_initialize_timeout when retry proof is unavailable or retries exhaust, while keeping disconnected timeouts as platform_error", async () => {
    const { root } = await createTempRunnerFixture("paperclip-connected-open-timeout-");
    vi.spyOn(runnerCheckpoint, "nativeRunnerCheckpointRemoteBootstrapEvidence").mockResolvedValue(null);
    mockBackendState.createBackend.mockReturnValue({ kind: "codex_local" });
    const sandboxTarget = {
      kind: "remote" as const,
      transport: "sandbox" as const,
      environmentId: "env-1",
      remoteCwd: "/workspace",
      leaseId: "lease-cc-1",
    };

    const connectedAttempt2 = createCodexExecution(root, "run-open-connected-a2", "open-conn-a2");
    await writeExternalControlPlaneMarker(connectedAttempt2);

    const connectedFinalizations: Record<string, unknown>[] = [];
    const connectedRunUpdates: Record<string, unknown>[] = [];
    mockBackendState.execute.mockRejectedValueOnce(
      new Error(
        "runner_ingress_unavailable: PRP command session.open timed out (runner connected; pending ahead 0; last runner event none)",
      ),
    );

    await expect(
      executePaperclipNativeSession({
        runnerInstanceId: "runner-cc-1",
        runnerExecutionTarget: sandboxTarget,
        db: makeExecutionMockDb({
          execution: connectedAttempt2,
          finalizationUpdates: connectedFinalizations,
          runUpdates: connectedRunUpdates,
        }),
        execution: connectedAttempt2,
      }),
    ).rejects.toThrow("PRP command session.open timed out");

    const connectedSettled = connectedFinalizations.find(
      (entry) => entry.phase === "retryable_failure" || entry.phase === "terminal_failure",
    );
    expect(connectedSettled).toMatchObject({
      phase: "terminal_failure",
      failureCode: "provider_initialize_timeout",
      nextAttemptAt: null,
      failureDetail: expect.objectContaining({
        originalFailureCode: "provider_initialize_timeout",
        recoveryMode: "ambiguous_state",
      }),
    });
    const connectedRunFailed = connectedRunUpdates.find((entry) => entry.errorCode !== undefined);
    expect(connectedRunFailed?.errorCode).toBe("provider_initialize_timeout");
    expect(
      agentRunFailureCause({
        errorCode: String(connectedRunFailed?.errorCode),
        providerFailureCategory: null,
      }),
    ).toBe("provider_error");

    const connectedExhausted = createCodexExecution(root, "run-open-connected-a3", "open-conn-a3");
    const exhaustedFinalizations: Record<string, unknown>[] = [];
    const exhaustedRunUpdates: Record<string, unknown>[] = [];
    mockBackendState.execute.mockRejectedValueOnce(
      new Error(
        "runner_ingress_unavailable: PRP command session.open timed out (runner connected; pending ahead 0; last runner event none)",
      ),
    );

    await expect(
      executePaperclipNativeSession({
        runnerInstanceId: "runner-cc-1",
        runnerExecutionTarget: sandboxTarget,
        db: makeExecutionMockDb({
          execution: connectedExhausted,
          attempt: 2,
          finalizationUpdates: exhaustedFinalizations,
          runUpdates: exhaustedRunUpdates,
        }),
        execution: connectedExhausted,
      }),
    ).rejects.toThrow("PRP command session.open timed out");

    const exhaustedSettled = exhaustedFinalizations.find(
      (entry) => entry.phase === "retryable_failure" || entry.phase === "terminal_failure",
    );
    expect(exhaustedSettled).toMatchObject({
      phase: "terminal_failure",
      failureCode: "native_session_retry_exhausted",
      nextAttemptAt: null,
      failureDetail: expect.objectContaining({
        originalFailureCode: "provider_initialize_timeout",
        recoveryMode: "bootstrap_retry",
      }),
    });
    const exhaustedRunFailed = exhaustedRunUpdates.find((entry) => entry.errorCode !== undefined);
    expect(exhaustedRunFailed?.errorCode).toBe("provider_initialize_timeout");

    const disconnectedAttempt2 = createCodexExecution(root, "run-open-disconnected-a2", "open-disc-a2");
    await writeExternalControlPlaneMarker(disconnectedAttempt2);

    const disconnectedFinalizations: Record<string, unknown>[] = [];
    const disconnectedRunUpdates: Record<string, unknown>[] = [];
    mockBackendState.execute.mockRejectedValueOnce(
      new Error(
        "runner_ingress_unavailable: PRP command session.open timed out (runner disconnected; pending ahead 1; last runner event none)",
      ),
    );

    await expect(
      executePaperclipNativeSession({
        runnerInstanceId: "runner-cc-1",
        runnerExecutionTarget: sandboxTarget,
        db: makeExecutionMockDb({
          execution: disconnectedAttempt2,
          finalizationUpdates: disconnectedFinalizations,
          runUpdates: disconnectedRunUpdates,
        }),
        execution: disconnectedAttempt2,
      }),
    ).rejects.toThrow("PRP command session.open timed out");

    const disconnectedSettled = disconnectedFinalizations.find(
      (entry) => entry.phase === "retryable_failure" || entry.phase === "terminal_failure",
    );
    expect(disconnectedSettled).toMatchObject({
      phase: "terminal_failure",
      failureCode: "native_session_interrupted",
      nextAttemptAt: null,
      failureDetail: expect.objectContaining({
        originalFailureCode: "native_session_interrupted",
        recoveryMode: "ambiguous_state",
      }),
    });
    const disconnectedRunFailed = disconnectedRunUpdates.find((entry) => entry.errorCode !== undefined);
    expect(disconnectedRunFailed?.errorCode).toBe("native_session_interrupted");
    expect(
      agentRunFailureCause({
        errorCode: String(disconnectedRunFailed?.errorCode),
        providerFailureCategory: null,
      }),
    ).toBe("platform_error");
  });
});

describe("Defect 4: connected-runner 'runnerd did not report the provider turn identity' classifies as provider_request_timeout without unsafe turn replay", () => {
  it("maps connected-runner turn-identity stalls to provider_request_timeout (provider_error) while preserving exited-runner classification and blocking automatic fresh-run replay", async () => {
    const code = nativeSessionFailureSourceCode(new Error("runnerd did not report the provider turn identity"));
    expect(code).toBe("provider_request_timeout");
    expect(agentRunFailureCause({ errorCode: code, providerFailureCategory: null })).toBe("provider_error");

    expect(
      nativeSessionFailureSourceCode(new Error("runnerd exited before provider turn startup")),
    ).toBe("native_runner_process_exited");

    expect(
      continuesAutomatically({
        status: "failed",
        errorCode: "provider_request_timeout",
        error: "runnerd did not report the provider turn identity",
        retryOfRunId: null,
        scheduledRetryReason: null,
        contextSnapshot: {},
        resultJson: {},
      }),
    ).toBe(false);

    const { root } = await createTempRunnerFixture("paperclip-turn-identity-stall-");
    const stallExec = createCodexExecution(root, "run-turn-identity-stall", "turn-stall");
    const finalizationUpdates: Record<string, unknown>[] = [];
    const runUpdates: Record<string, unknown>[] = [];
    mockBackendState.createBackend.mockReturnValue({ kind: "codex_local" });
    mockBackendState.execute.mockRejectedValueOnce(
      new Error("runnerd did not report the provider turn identity"),
    );

    await expect(
      executePaperclipNativeSession({
        runnerInstanceId: "runner-cc-1",
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: "env-1",
          remoteCwd: "/workspace",
          leaseId: "lease-cc-1",
        },
        db: makeExecutionMockDb({
          execution: stallExec,
          finalizationUpdates,
          runUpdates,
        }),
        execution: stallExec,
      }),
    ).rejects.toThrow("runnerd did not report the provider turn identity");

    const settled = finalizationUpdates.find(
      (entry) => entry.phase === "retryable_failure" || entry.phase === "terminal_failure",
    );
    expect(settled).toMatchObject({
      phase: "terminal_failure",
      failureCode: "provider_request_timeout",
      nextAttemptAt: null,
      failureDetail: expect.objectContaining({
        originalFailureCode: "provider_request_timeout",
        recoveryMode: "ambiguous_state",
      }),
    });
    const runFailed = runUpdates.find((entry) => entry.errorCode !== undefined);
    expect(runFailed?.errorCode).toBe("provider_request_timeout");
  });
});
