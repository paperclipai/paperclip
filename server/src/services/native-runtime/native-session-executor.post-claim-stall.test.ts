import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { environmentLeases, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import {
  parseNativeExecutionInput,
  validatePrpStructuredRunResult,
} from "../../vendor/paperclip-runner/index.js";
import * as completionFeedback from "./native-completion-feedback.js";
import * as controllerRecovery from "./native-controller-recovery.js";
import * as currentWakeComments from "./current-wake-comments.js";
import * as nativeGitHubAccess from "./native-github-access.js";
import * as usageDelivery from "./native-usage-delivery.js";
import { currentNativeControllerIdentity } from "./native-restart-recovery.js";

const mockState = vi.hoisted(() => ({
  execute: vi.fn(),
  createBackend: vi.fn(() => ({ kind: "test-backend" })),
}));

vi.mock("../../vendor/paperclip-runner/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../vendor/paperclip-runner/index.js")>();
  return {
    ...actual,
    executeNativeSession: mockState.execute,
    createHarnessDriverBackend: mockState.createBackend,
  };
});

vi.mock("./assigned-mcp-tools.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./assigned-mcp-tools.js")>(),
  getAssignedMcpGateway: () => ({}),
  createAssignedMcpTools: vi.fn(async () => ({
    tools: [],
    cacheMeta: { cacheHit: true },
    close: async () => undefined,
  })),
}));

vi.mock("../activity-log.js", () => ({
  logActivity: vi.fn(async () => undefined),
  publishPluginDomainEvent: vi.fn(async () => undefined),
  persistActivity: vi.fn(async () => ({ publication: {} })),
  publishActivity: vi.fn(),
}));

vi.mock("./native-runner-file-handoff.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./native-runner-file-handoff.js")>();
  return {
    ...actual,
    stageNativeRunnerWakeAttachments: vi.fn(async () => ({
      attachments: [],
      cleanup: async () => undefined,
    })),
  };
});

import {
  closeWarmNativeSessionsForEnvironment,
  executePaperclipNativeSession,
} from "./native-session-executor.js";

function makeWarmExecution(cwd: string, runId: string, issueId: string, model: string | null = "gpt-5.4") {
  return parseNativeExecutionInput({
    schema: "paperclip.native-execution-input.v1",
    binding: {
      companyId: "00000000-0000-4000-8000-000000000001",
      agentId: "00000000-0000-4000-8000-000000000002",
      issueId,
      runId,
      executionWorkspaceId: `workspace-${issueId}`,
    },
    workspace: {
      cwd,
      branchName: null,
      repoUrl: null,
      repoRef: null,
    },
    task: {
      identifier: "PAP-POST-CLAIM",
      title: "Post-claim test",
      description: null,
      prompt: "Reply briefly.",
      workMode: "standard",
    },
    provider: {
      kind: "codex",
      model,
    },
    session: {
      driverKind: "codex_app_server",
      protocolVersion: 1,
      normalizedSessionId: `session-${issueId}`,
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
    },
    completionContract: {
      id: "contract",
      sha256: "sha",
      schemaVersion: "paperclip.completion-contract.v1",
      contract: {
        revision: "1",
        objective: "Reply briefly.",
        criteria: [{ id: "objective", requirement: "Complete." }],
      },
    },
    interactionResponses: [],
    credentialBindings: [],
  });
}

function makeSuccessResult(execution: ReturnType<typeof makeWarmExecution>) {
  const validated = validatePrpStructuredRunResult({
    schema: "paperclip.run_result.v1",
    reportedWorkDisposition: "done",
    summary: "done",
    completionClaim: {
      contractRevision: execution.completionContract.contract.revision,
      objectiveSatisfied: true,
      criteria: [],
      remainingWork: [],
    },
    evidence: [],
    verification: [],
    artifacts: [],
    attentionRequests: [],
  });
  if (!validated.ok) throw new Error("Invalid completion fixture");
  return {
    result: validated.result,
    terminal: { runTerminalState: "succeeded" },
    turnId: "turn-1",
    normalizedSessionId: execution.session.normalizedSessionId!,
    providerSessionId: "provider-1",
    driverKind: "codex_app_server",
    driverVersion: "1",
    nativeEventCount: 1,
    highestContiguousSourceSeq: 1,
    usage: null,
  };
}

function makeFakeDb(
  execution: ReturnType<typeof makeWarmExecution>,
  options: {
    priorLease?: Record<string, unknown>;
    committedPrior?: { run: Record<string, unknown>; owner: Record<string, unknown> };
    priorRunStatus?: string;
  } = {},
): Db {
  const coordinatorRow = {
    runId: execution.binding.runId,
    companyId: execution.binding.companyId,
    issueId: execution.binding.issueId,
    phase: "pending",
    attempt: 0,
    resultId: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    controllerBootId: null,
    controllerPid: null,
    controllerProcessStartedAt: null,
    controllerGeneration: 0,
    failureCode: null,
    failureDetail: null,
    recoveryHistory: [],
  };
  const boundRunRow = {
    retryOfRunId: null,
    scheduledRetryReason: null,
    agentId: execution.binding.agentId,
    companyId: execution.binding.companyId,
    nativeIssueId: execution.binding.issueId,
    resultJson: null,
    runtimeMode: "native",
    status: "running",
    runnerProfileJson: null,
  };

  const makeSelectChain = (rows: unknown[]) => {
    const whereResult = () => {
      const promise = Promise.resolve(rows) as Promise<unknown[]> & {
        for: () => { limit: () => Promise<unknown[]> };
        limit: () => Promise<unknown[]>;
        orderBy: () => Promise<unknown[]> & { limit: () => Promise<unknown[]> };
      };
      promise.for = () => Object.assign(Promise.resolve(rows), { limit: async () => rows });
      promise.limit = async () => rows;
      promise.orderBy = () => {
        const ordered = Promise.resolve(rows) as Promise<unknown[]> & {
          limit: () => Promise<unknown[]>;
        };
        ordered.limit = async () => rows;
        return ordered;
      };
      return promise;
    };
    const joinable: {
      innerJoin: () => typeof joinable;
      leftJoin: () => typeof joinable;
      where: () => ReturnType<typeof whereResult>;
      limit: () => Promise<unknown[]>;
    } = {
      innerJoin: () => joinable,
      leftJoin: () => joinable,
      where: whereResult,
      limit: async () => rows,
    };
    return joinable;
  };

  const selectImpl = (inTx: boolean) => (fields?: Record<string, unknown>) => ({
    from: (table: unknown) => {
      if (!fields) {
        if (table === nativeRunFinalizations) return makeSelectChain(inTx ? [coordinatorRow] : []);
        if (table === heartbeatRuns) return makeSelectChain([boundRunRow]);
        return makeSelectChain([]);
      }
      if (inTx && "nativeIssueId" in fields && "runtimeMode" in fields) {
        return makeSelectChain([boundRunRow]);
      }
      if (table === heartbeatRuns && "status" in fields && "resultJson" in fields) {
        return makeSelectChain([boundRunRow]);
      }
      if (options.priorLease && table === environmentLeases && "providerLeaseId" in fields && "status" in fields) {
        return makeSelectChain([options.priorLease]);
      }
      if (options.committedPrior && "run" in fields && "owner" in fields) {
        return makeSelectChain([options.committedPrior]);
      }
      if (options.priorRunStatus && fields.status === heartbeatRuns.status && fields.runnerProfileJson === heartbeatRuns.runnerProfileJson) {
        return makeSelectChain([{ status: options.priorRunStatus, runnerProfileJson: null }]);
      }
      return makeSelectChain([]);
    },
  });

  const updateImpl = () => ({
    set: () => ({
      where: () => {
        const promise = Promise.resolve([{ runId: execution.binding.runId, id: execution.binding.runId }]) as Promise<unknown[]> & {
          returning: () => Promise<unknown[]>;
        };
        promise.returning = async () => [{ runId: execution.binding.runId, id: execution.binding.runId }];
        return promise;
      },
    }),
  });

  const tx = {
    select: selectImpl(true),
    update: updateImpl,
    insert: () => ({ values: () => ({ onConflictDoNothing: async () => [] }) }),
    delete: () => ({ where: async () => [] }),
    execute: async () => [],
  };

  return {
    select: selectImpl(false),
    update: updateImpl,
    insert: tx.insert,
    delete: tx.delete,
    execute: tx.execute,
    transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
  } as unknown as Db;
}

describe("post-claim warm retirement and span attribution", () => {
  const tempDirs: string[] = [];
  let prevStateDir: string | undefined;

  beforeEach(async () => {
    prevStateDir = process.env.PAPERCLIP_RUNNER_STATE_DIR;
    const stateDir = await mkdtemp(join(tmpdir(), "paperclip-post-claim-state-"));
    tempDirs.push(stateDir);
    process.env.PAPERCLIP_RUNNER_STATE_DIR = stateDir;
    vi.spyOn(completionFeedback, "nativeCompletionFeedback").mockResolvedValue("accepted");
    vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" } as never);
    vi.spyOn(currentWakeComments, "resolveCurrentWakeCommentsBinding").mockResolvedValue(null);
    vi.spyOn(currentWakeComments, "assertCurrentWakeCommentsRead").mockResolvedValue(undefined as never);
    vi.spyOn(usageDelivery, "createNativeUsageDelivery").mockResolvedValue({
      capture: async () => undefined,
    } as never);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    mockState.execute.mockReset();
    if (prevStateDir === undefined) delete process.env.PAPERCLIP_RUNNER_STATE_DIR;
    else process.env.PAPERCLIP_RUNNER_STATE_DIR = prevStateDir;
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("detaches an ended-sandbox warm predecessor off the critical path instead of blocking on dead-sandbox close", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "paperclip-post-claim-ws-"));
    tempDirs.push(cwd);
    const issueId = "00000000-0000-4000-8000-000000000101";
    const envId = "env-ended-sandbox-stall";
    const first = makeWarmExecution(cwd, "run-ended-1", issueId);
    const next = makeWarmExecution(cwd, "run-ended-2", issueId);
    const controller = await currentNativeControllerIdentity();

    let releaseHangingClose!: () => void;
    const hangingClose = new Promise<void>((resolve) => {
      releaseHangingClose = resolve;
    });
    const firstClose = vi.fn(async () => {
      await hangingClose;
    });
    const nextClose = vi.fn(async () => undefined);

    mockState.execute
      .mockImplementationOnce(async (options) => {
        await options.onSession?.({ close: firstClose });
        return makeSuccessResult(first);
      })
      .mockImplementationOnce(async (options) => {
        await options.onSession?.({ close: nextClose });
        return makeSuccessResult(next);
      });

    try {
      await executePaperclipNativeSession({
        db: makeFakeDb(first),
        execution: first,
        runnerInstanceId: "runner-a",
        useRunnerd: true,
        backend: { kind: "test-backend" } as never,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: envId,
          leaseId: "lease-a",
          remoteCwd: cwd,
          runner: { execute: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false })) },
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "sandbox-a" },
        } as never,
      });

      const recordedSpans: string[] = [];
      const startedAt = performance.now();
      const result = await executePaperclipNativeSession({
        db: makeFakeDb(next, {
          priorLease: {
            id: "lease-a",
            companyId: first.binding.companyId,
            heartbeatRunId: first.binding.runId,
            status: "released",
            releasedAt: new Date(),
            cleanupStatus: "success",
            provider: "daytona",
            providerLeaseId: "sandbox-a",
            metadata: { driver: "daytona" },
          },
          committedPrior: {
            run: {
              id: first.binding.runId,
              companyId: first.binding.companyId,
              agentId: first.binding.agentId,
              nativeIssueId: first.binding.issueId,
              runtimeMode: "native",
              status: "succeeded",
              resultJson: null,
              runnerProfileJson: { nativeExecutionInput: first },
              processPid: null,
              processGroupId: null,
              processStartedAt: null,
            },
            owner: {
              runId: first.binding.runId,
              companyId: first.binding.companyId,
              issueId: first.binding.issueId,
              phase: "committed",
              resultId: "res-1",
              failureCode: null,
              leaseOwner: null,
              recoveryState: null,
              controllerPid: controller.pid,
              controllerProcessStartedAt: controller.processStartedAt,
              controllerBootId: controller.bootId,
            },
          },
          priorRunStatus: "succeeded",
        }),
        execution: next,
        runnerInstanceId: "runner-b",
        useRunnerd: true,
        backend: { kind: "test-backend" } as never,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: envId,
          leaseId: "lease-b",
          remoteCwd: cwd,
          runner: { execute: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false })) },
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "sandbox-b" },
        } as never,
        onEvent: async (event) => {
          if (event.eventType === "run.performance.span" && typeof event.payload?.span === "string") {
            recordedSpans.push(event.payload.span);
          }
        },
      });
      const elapsedMs = performance.now() - startedAt;

      expect(result.exitCode).toBe(0);
      expect(elapsedMs).toBeLessThan(1_000);
      expect(firstClose).toHaveBeenCalledTimes(1);
      expect(recordedSpans).toContain("native.controller.retire_ended_sandbox_warm");
      expect(recordedSpans).toContain("native.controller.wake_binding");
      expect(recordedSpans).toContain("native.controller.usage_delivery");
    } finally {
      releaseHangingClose();
      await closeWarmNativeSessionsForEnvironment({ environmentId: envId, reason: "test cleanup" }).catch(() => undefined);
    }
  });

  it("still synchronously retires an active old-sandbox predecessor and records retire_warm_entry + warm_session_close spans", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "paperclip-post-claim-ws-"));
    tempDirs.push(cwd);
    const issueId = "00000000-0000-4000-8000-000000000102";
    const envId = "env-active-sandbox-retire";
    const first = makeWarmExecution(cwd, "run-active-1", issueId);
    const next = makeWarmExecution(cwd, "run-active-2", issueId);

    let firstCloseCompleted = false;
    const firstClose = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      firstCloseCompleted = true;
    });
    const nextClose = vi.fn(async () => undefined);
    let sawFirstClosedBeforeNextExecute = false;

    mockState.execute
      .mockImplementationOnce(async (options) => {
        await options.onSession?.({ close: firstClose });
        return makeSuccessResult(first);
      })
      .mockImplementationOnce(async (options) => {
        sawFirstClosedBeforeNextExecute = firstCloseCompleted;
        await options.onSession?.({ close: nextClose });
        return makeSuccessResult(next);
      });

    try {
      await executePaperclipNativeSession({
        db: makeFakeDb(first),
        execution: first,
        runnerInstanceId: "runner-a",
        useRunnerd: true,
        backend: { kind: "test-backend" } as never,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: envId,
          leaseId: "lease-a",
          remoteCwd: cwd,
          runner: { execute: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false })) },
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "sandbox-a" },
        } as never,
      });

      const recordedSpans: string[] = [];
      const result = await executePaperclipNativeSession({
        db: makeFakeDb(next, {
          priorLease: {
            id: "lease-a",
            companyId: first.binding.companyId,
            heartbeatRunId: first.binding.runId,
            status: "retained",
            releasedAt: null,
            cleanupStatus: null,
            provider: "daytona",
            providerLeaseId: "sandbox-a",
            metadata: { driver: "daytona" },
          },
        }),
        execution: next,
        runnerInstanceId: "runner-b",
        useRunnerd: true,
        backend: { kind: "test-backend" } as never,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: envId,
          leaseId: "lease-b",
          remoteCwd: cwd,
          runner: { execute: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false })) },
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "sandbox-b" },
        } as never,
        onEvent: async (event) => {
          if (event.eventType === "run.performance.span" && typeof event.payload?.span === "string") {
            recordedSpans.push(event.payload.span);
          }
        },
      });

      expect(result.exitCode).toBe(0);
      expect(sawFirstClosedBeforeNextExecute).toBe(true);
      expect(recordedSpans).toContain("native.controller.retire_warm_entry");
      expect(recordedSpans).toContain("native.controller.warm_session_close");
      expect(recordedSpans).not.toContain("native.controller.retire_ended_sandbox_warm");
    } finally {
      await closeWarmNativeSessionsForEnvironment({ environmentId: envId, reason: "test cleanup" }).catch(() => undefined);
    }
  });

  it("emits retire_warm_entry, warm_session_close, and warm_instruction_collection spans on same-sandbox config-change retirement", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "paperclip-post-claim-ws-"));
    tempDirs.push(cwd);
    const issueId = "00000000-0000-4000-8000-000000000103";
    const envId = "env-same-sandbox-config-change";
    const first = makeWarmExecution(cwd, "run-cfg-1", issueId, "gpt-5.4");
    const next = makeWarmExecution(cwd, "run-cfg-2", issueId, "gpt-5.4-mini");

    const firstClose = vi.fn(async () => undefined);
    const nextClose = vi.fn(async () => undefined);
    const collectStopped = vi.fn(async () => undefined);

    mockState.execute
      .mockImplementationOnce(async (options) => {
        await options.onSession?.({ close: firstClose });
        return makeSuccessResult(first);
      })
      .mockImplementationOnce(async (options) => {
        await options.onSession?.({ close: nextClose });
        return makeSuccessResult(next);
      });

    try {
      await executePaperclipNativeSession({
        db: makeFakeDb(first),
        execution: first,
        runnerInstanceId: "runner-a",
        useRunnerd: true,
        backend: { kind: "test-backend" } as never,
        instructionWorkingCopy: {
          runId: first.binding.runId,
          hasChanges: async () => false,
          collectStopped,
        } as never,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: envId,
          leaseId: "lease-a",
          remoteCwd: cwd,
          runner: { execute: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false })) },
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "sandbox-a" },
        } as never,
      });

      const recordedSpans: string[] = [];
      const result = await executePaperclipNativeSession({
        db: makeFakeDb(next),
        execution: next,
        runnerInstanceId: "runner-a",
        useRunnerd: true,
        backend: { kind: "test-backend" } as never,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: envId,
          leaseId: "lease-a-2",
          remoteCwd: cwd,
          runner: { execute: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false })) },
          sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "sandbox-a" },
        } as never,
        onEvent: async (event) => {
          if (event.eventType === "run.performance.span" && typeof event.payload?.span === "string") {
            recordedSpans.push(event.payload.span);
          }
        },
      });

      expect(result.exitCode).toBe(0);
      expect(firstClose).toHaveBeenCalledTimes(1);
      expect(collectStopped).toHaveBeenCalledTimes(1);
      expect(recordedSpans).toContain("native.controller.retire_warm_entry");
      expect(recordedSpans).toContain("native.controller.warm_session_close");
      expect(recordedSpans).toContain("native.controller.warm_instruction_collection");
    } finally {
      await closeWarmNativeSessionsForEnvironment({ environmentId: envId, reason: "test cleanup" }).catch(() => undefined);
    }
  });

  it("overlaps createNativeUsageDelivery concurrently with wake_binding", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "paperclip-post-claim-ws-"));
    tempDirs.push(cwd);
    const issueId = "00000000-0000-4000-8000-000000000104";
    const envId = "env-usage-wake-overlap";
    const execution = makeWarmExecution(cwd, "run-overlap-1", issueId);

    let arrivedCount = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const arriveAtBarrier = async () => {
      arrivedCount += 1;
      if (arrivedCount === 2) releaseBarrier();
      await Promise.race([
        barrier,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error("expected wake_binding and usage_delivery to overlap concurrently")), 1_000),
        ),
      ]);
    };

    vi.spyOn(currentWakeComments, "resolveCurrentWakeCommentsBinding").mockImplementation(async () => {
      await arriveAtBarrier();
      return null;
    });
    vi.spyOn(usageDelivery, "createNativeUsageDelivery").mockImplementation(async () => {
      await arriveAtBarrier();
      return { capture: async () => undefined } as never;
    });

    mockState.execute.mockImplementationOnce(async (options) => {
      await options.onSession?.({ close: vi.fn(async () => undefined) });
      return makeSuccessResult(execution);
    });

    const recordedSpans: string[] = [];
    try {
      const result = await executePaperclipNativeSession({
        db: makeFakeDb(execution),
        execution,
        runnerInstanceId: "runner-overlap",
        useRunnerd: true,
        backend: { kind: "test-backend" } as never,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: envId,
          leaseId: "lease-overlap",
          remoteCwd: cwd,
          runner: { execute: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false })) },
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "sandbox-overlap" },
        } as never,
        onEvent: async (event) => {
          if (event.eventType === "run.performance.span" && typeof event.payload?.span === "string") {
            recordedSpans.push(event.payload.span);
          }
        },
      });

      expect(result.exitCode).toBe(0);
      expect(arrivedCount).toBe(2);
      expect(recordedSpans).toContain("native.controller.wake_binding");
      expect(recordedSpans).toContain("native.controller.usage_delivery");
    } finally {
      await closeWarmNativeSessionsForEnvironment({ environmentId: envId, reason: "test cleanup" }).catch(() => undefined);
    }
  });

  it("still stops GitHub broker and records instruction retirementFailed when background detachControllerForRestart rejects", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "paperclip-post-claim-ws-"));
    tempDirs.push(cwd);
    const issueId = "00000000-0000-4000-8000-000000000105";
    const envId = "env-ended-sandbox-detach-reject";
    const first = makeWarmExecution(cwd, "run-detach-reject-1", issueId);
    const next = makeWarmExecution(cwd, "run-detach-reject-2", issueId);
    const controller = await currentNativeControllerIdentity();

    let resolveGithubStop!: () => void;
    const githubStopped = new Promise<void>((resolve) => {
      resolveGithubStop = resolve;
    });
    const githubStop = vi.fn(async () => {
      resolveGithubStop();
    });
    vi.spyOn(nativeGitHubAccess, "createNativeGitHubAccess").mockResolvedValue({
      env: {},
      ready: true,
      duplexRequested: false,
      activate: () => () => undefined,
      stop: githubStop,
    } as never);

    let resolveRetirementFailed!: () => void;
    const retirementFailedDone = new Promise<void>((resolve) => {
      resolveRetirementFailed = resolve;
    });
    const retirementFailed = vi.fn(async () => {
      resolveRetirementFailed();
    });

    const detachControllerForRestart = vi.fn(async () => {
      throw new Error("Controller journal drain timed out");
    });
    const nextClose = vi.fn(async () => undefined);

    mockState.execute
      .mockImplementationOnce(async (options) => {
        await options.onSession?.({ close: vi.fn(async () => undefined), detachControllerForRestart });
        return makeSuccessResult(first);
      })
      .mockImplementationOnce(async (options) => {
        await options.onSession?.({ close: nextClose });
        return makeSuccessResult(next);
      });

    try {
      await executePaperclipNativeSession({
        db: makeFakeDb(first),
        execution: first,
        runnerInstanceId: "runner-a",
        useRunnerd: true,
        managedGitHub: true,
        backend: { kind: "test-backend" } as never,
        instructionWorkingCopy: {
          runId: first.binding.runId,
          hasChanges: async () => false,
          collectStopped: vi.fn(async () => undefined),
          retirementFailed,
        } as never,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: envId,
          leaseId: "lease-a",
          remoteCwd: cwd,
          runner: { execute: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false })) },
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "sandbox-a" },
        } as never,
      });

      const result = await executePaperclipNativeSession({
        db: makeFakeDb(next, {
          priorLease: {
            id: "lease-a",
            companyId: first.binding.companyId,
            heartbeatRunId: first.binding.runId,
            status: "released",
            releasedAt: new Date(),
            cleanupStatus: "success",
            provider: "daytona",
            providerLeaseId: "sandbox-a",
            metadata: { driver: "daytona" },
          },
          committedPrior: {
            run: {
              id: first.binding.runId,
              companyId: first.binding.companyId,
              agentId: first.binding.agentId,
              nativeIssueId: first.binding.issueId,
              runtimeMode: "native",
              status: "succeeded",
              resultJson: null,
              runnerProfileJson: { nativeExecutionInput: first },
              processPid: null,
              processGroupId: null,
              processStartedAt: null,
            },
            owner: {
              runId: first.binding.runId,
              companyId: first.binding.companyId,
              issueId: first.binding.issueId,
              phase: "committed",
              resultId: "res-1",
              failureCode: null,
              leaseOwner: null,
              recoveryState: null,
              controllerPid: controller.pid,
              controllerProcessStartedAt: controller.processStartedAt,
              controllerBootId: controller.bootId,
            },
          },
          priorRunStatus: "succeeded",
        }),
        execution: next,
        runnerInstanceId: "runner-b",
        useRunnerd: true,
        backend: { kind: "test-backend" } as never,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: envId,
          leaseId: "lease-b",
          remoteCwd: cwd,
          runner: { execute: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false })) },
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "sandbox-b" },
        } as never,
      });

      expect(result.exitCode).toBe(0);
      await Promise.all([githubStopped, retirementFailedDone]);
      expect(detachControllerForRestart).toHaveBeenCalledTimes(1);
      expect(githubStop).toHaveBeenCalledWith({ preserveLaunchers: true });
      expect(retirementFailed).toHaveBeenCalledTimes(1);
    } finally {
      await closeWarmNativeSessionsForEnvironment({ environmentId: envId, reason: "test cleanup" }).catch(() => undefined);
    }
  });
});
