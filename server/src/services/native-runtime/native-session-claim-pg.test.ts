import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  environmentLeases,
  environments,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import * as completionFeedback from "./native-completion-feedback.js";
import * as controllerRecovery from "./native-controller-recovery.js";
import * as currentWakeComments from "./current-wake-comments.js";
import * as usageDelivery from "./native-usage-delivery.js";
import * as assignedMcpToolsModule from "./assigned-mcp-tools.js";
import * as pluginTaskRuntime from "./plugin-runner-task.js";

const mockState = vi.hoisted(() => ({
  execute: vi.fn(),
}));

vi.mock("../../runtime-api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime-api.js")>()),
  resolveLocalRuntimeApiUrl: vi.fn(() => "http://127.0.0.1:43219"),
}));

vi.mock("../../vendor/paperclip-runner/index.js", async () => {
  const actual = await vi.importActual<typeof import("../../vendor/paperclip-runner/index.js")>(
    "../../vendor/paperclip-runner/index.js",
  );
  return {
    ...actual,
    executeNativeSession: mockState.execute,
  };
});

import {
  parseNativeExecutionInput,
  validatePrpStructuredRunResult,
} from "../../vendor/paperclip-runner/index.js";
import {
  closeWarmNativeSessionsForEnvironment,
  executePaperclipNativeSession,
} from "./native-session-executor.js";

const support = await getEmbeddedPostgresTestSupport();

function makeExecution(cwd: string, companyId: string, agentId: string, issueId: string, runId: string, model = "gpt-5.4") {
  return parseNativeExecutionInput({
    schema: "paperclip.native-execution-input.v1",
    binding: {
      companyId,
      agentId,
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
      identifier: "TEST-1",
      title: "Claim and describe test",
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

function makeSuccessResult(execution: ReturnType<typeof makeExecution>) {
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
  if (!validated.ok) throw new Error(JSON.stringify(validated.issues));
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

describe.skipIf(!support.supported)("native.coordinator.claim PostgreSQL invariants and single plugin_task_describe", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const tempDirs: string[] = [];
  let prevStateDir: string | undefined;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("native-session-claim-pg-");
    db = createDb(database.connectionString);
  }, 90_000);

  afterAll(async () => {
    if (db) await db.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  beforeEach(async () => {
    prevStateDir = process.env.PAPERCLIP_RUNNER_STATE_DIR;
    const stateDir = await mkdtemp(join(tmpdir(), "paperclip-claim-pg-state-"));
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

  async function seedRun() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const runnerInstanceId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Claim PG Co", issuePrefix: randomUUID().slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "ClaimAgent" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Claim test issue", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      status: "running",
      runtimeMode: "native",
      nativeIssueId: issueId,
      nativePhase: "admitted",
      runnerInstanceId,
    });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    await db.insert(nativeRunFinalizations).values({
      runId,
      companyId,
      issueId,
      phase: "pending",
      attempt: 0,
    });
    return { companyId, agentId, issueId, runId, runnerInstanceId };
  }

  it("locks native_run_finalizations before heartbeat_runs in PostgreSQL and commits both updates without a pre-claim run update", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "paperclip-claim-pg-ws-"));
    tempDirs.push(cwd);
    const { companyId, agentId, issueId, runId, runnerInstanceId } = await seedRun();
    const execution = makeExecution(cwd, companyId, agentId, issueId, runId);

    const claimTxTables: string[] = [];
    let preClaimHeartbeatUpdates = 0;
    let inClaimTx = false;
    let claimTxDone = false;

    const observedDb = new Proxy(db as unknown as Record<string, unknown>, {
      get(target, prop, receiver) {
        if (prop === "update") {
          return (table: unknown) => {
            if (!claimTxDone && table === heartbeatRuns) preClaimHeartbeatUpdates += 1;
            return (target.update as (t: unknown) => unknown)(table);
          };
        }
        if (prop === "transaction") {
          return async <T>(fn: (tx: Db) => Promise<T>) => {
            if (claimTxDone) {
              return (target.transaction as <R>(cb: (t: Db) => Promise<R>) => Promise<R>)(fn);
            }
            inClaimTx = true;
            try {
              return await (target.transaction as <R>(cb: (t: Db) => Promise<R>) => Promise<R>)(async (realTx) => {
                const proxiedTx = new Proxy(realTx as unknown as Record<string, unknown>, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === "select") {
                      return (...args: unknown[]) => {
                        const builder = (txTarget.select as (...a: unknown[]) => { from: (t: unknown) => unknown })(...args);
                        const origFrom = builder.from.bind(builder);
                        builder.from = (table: unknown) => {
                          if (inClaimTx) {
                            if (table === nativeRunFinalizations) claimTxTables.push("select:native_run_finalizations");
                            if (table === heartbeatRuns) claimTxTables.push("select:heartbeat_runs");
                          }
                          return origFrom(table);
                        };
                        return builder;
                      };
                    }
                    if (txProp === "update") {
                      return (table: unknown) => {
                        if (inClaimTx) {
                          if (table === nativeRunFinalizations) claimTxTables.push("update:native_run_finalizations");
                          if (table === heartbeatRuns) claimTxTables.push("update:heartbeat_runs");
                        }
                        return (txTarget.update as (t: unknown) => unknown)(table);
                      };
                    }
                    return Reflect.get(txTarget, txProp, txReceiver);
                  },
                }) as unknown as Db;
                return fn(proxiedTx);
              });
            } finally {
              inClaimTx = false;
              claimTxDone = true;
            }
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as Db;

    mockState.execute.mockImplementationOnce(async () => makeSuccessResult(execution));

    const result = await executePaperclipNativeSession({
      db: observedDb,
      execution,
      runnerInstanceId,
      useRunnerd: true,
      backend: { kind: "test-backend" } as never,
    });

    expect(result.exitCode).toBe(0);
    expect(preClaimHeartbeatUpdates).toBe(0);
    expect(claimTxTables.slice(0, 4)).toEqual([
      "select:native_run_finalizations",
      "select:heartbeat_runs",
      "update:native_run_finalizations",
      "update:heartbeat_runs",
    ]);

    const [coord] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, runId));
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(coord?.attempt).toBe(1);
    expect(run?.nativePhase).not.toBe("admitted");
  });

  it("rolls back both native_run_finalizations and heartbeat_runs in PostgreSQL when coordinator CAS fails", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "paperclip-claim-pg-ws-"));
    tempDirs.push(cwd);
    const { companyId, agentId, issueId, runId, runnerInstanceId } = await seedRun();
    const execution = makeExecution(cwd, companyId, agentId, issueId, runId);

    const faultDb = new Proxy(db as unknown as Record<string, unknown>, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async <T>(fn: (tx: Db) => Promise<T>) => {
            return (target.transaction as <R>(cb: (t: Db) => Promise<R>) => Promise<R>)(async (realTx) => {
              const proxiedTx = new Proxy(realTx as unknown as Record<string, unknown>, {
                get(txTarget, txProp, txReceiver) {
                  if (txProp === "update") {
                    return (table: unknown) => {
                      const upd = (txTarget.update as (t: unknown) => unknown)(table);
                      if (table !== nativeRunFinalizations) {
                        // Let heartbeat_runs UPDATE genuinely execute against PostgreSQL!
                        return upd;
                      }
                      // Force the coordinator CAS UPDATE to match 0 rows inside the real PG transaction.
                      return {
                        set: (values: unknown) => ({
                          where: () =>
                            (upd as { set: (v: unknown) => { where: (w: unknown) => unknown } })
                              .set(values)
                              .where(eq(nativeRunFinalizations.attempt, -1)),
                        }),
                      };
                    };
                  }
                  return Reflect.get(txTarget, txProp, txReceiver);
                },
              }) as unknown as Db;
              return fn(proxiedTx);
            });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as Db;

    await expect(
      executePaperclipNativeSession({
        db: faultDb,
        execution,
        runnerInstanceId: randomUUID(),
        useRunnerd: true,
        backend: { kind: "test-backend" } as never,
      }),
    ).rejects.toThrow("native_session_lease_lost");

    // Verify PostgreSQL rolled back BOTH tables atomically.
    const [coord] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, runId));
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(coord?.phase).toBe("pending");
    expect(coord?.attempt).toBe(0);
    expect(coord?.leaseOwner).toBeNull();
    expect(run?.nativePhase).toBe("admitted");
    expect(run?.runnerInstanceId).toBe(runnerInstanceId);
    expect(run?.runnerProfileJson).toBeNull();
  });

  it("calls plugin_task_describe at most once across warm retirement when building the real runnerd backend", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "paperclip-claim-pg-ws-"));
    tempDirs.push(cwd);
    const envId = `env-real-backend-describe-${randomUUID().slice(0, 8)}`;

    const turn1Seed = await seedRun();
    const turn2RunId = randomUUID();
    const turn2RunnerId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: turn2RunId,
      companyId: turn1Seed.companyId,
      agentId: turn1Seed.agentId,
      invocationSource: "on_demand",
      status: "running",
      runtimeMode: "native",
      nativeIssueId: turn1Seed.issueId,
      nativePhase: "admitted",
      runnerInstanceId: turn2RunnerId,
    });
    await db.insert(nativeRunFinalizations).values({
      runId: turn2RunId,
      companyId: turn1Seed.companyId,
      issueId: turn1Seed.issueId,
      phase: "pending",
      attempt: 0,
    });

    const first = makeExecution(cwd, turn1Seed.companyId, turn1Seed.agentId, turn1Seed.issueId, turn1Seed.runId, "gpt-5.4");
    const next = makeExecution(cwd, turn1Seed.companyId, turn1Seed.agentId, turn1Seed.issueId, turn2RunId, "gpt-5.4-mini");

    vi.spyOn(assignedMcpToolsModule, "createAssignedMcpTools").mockResolvedValue({
      definitions: () => [],
      has: () => false,
      execute: async () => ({ result: null }),
      close: async () => undefined,
    } as never);
    vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner").mockImplementation((input) => ({
      taskId: input.taskId,
      driver: { kind: "plugin_task_stub" },
      configuredEnvironmentDelivered: () => true,
      close: vi.fn(async () => undefined),
    }) as never);

    let describeCount = 0;
    const runnerTask = vi.fn(async (request: { kind: string }) => {
      if (request.kind === "describe") {
        describeCount += 1;
        return {
          kind: "description",
          taskId: "plugin-task-real-backend",
          runner: { version: "1.0.0", digest: `sha256:${"a".repeat(64)}` },
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          executionContextVersion: 1,
          warmTaskVersion: 1,
        };
      }
      return { kind: "status", taskId: "plugin-task-real-backend", phase: "completed", executionStopped: true };
    });

    const firstClose = vi.fn(async () => undefined);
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

    const makePluginTarget = (leaseId: string, outcome: "created" | "resumed", environmentId = envId) => ({
      kind: "remote" as const,
      transport: "sandbox" as const,
      providerKey: "plugin:test-computer:tasks",
      environmentId,
      leaseId,
      remoteCwd: cwd,
      runnerLifecyclePolicy: { mode: "warm" as const, idleTimeoutMs: 60_000 },
      reusableLeaseConfigured: true,
      effectiveCapabilities: {
        reusableLeases: true,
        nativeSyncIn: false,
        nativeSyncOut: false,
        persistentProcessSessions: false,
        independentControlCommands: false,
        incrementalSessionOutput: false,
        concurrentSyncOperations: false,
        duplexCommandStream: false,
        runnerWebSocketIngress: true,
      },
      sandboxLeaseAcquisition: { outcome, providerLeaseId: "plugin-task-real-backend" },
      runnerTask,
    });

    try {
      const lease1Id = randomUUID();
      const lease2Id = randomUUID();
      const credHome = await mkdtemp(join(tmpdir(), "paperclip-claim-pg-cred-"));
      tempDirs.push(credHome);
      await writeFile(join(credHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-test-not-a-real-key" }), { mode: 0o600 });
      const runnerEnvironment = { OPENAI_API_KEY: "sk-test-not-a-real-key" };
      // Turn 1: establishes warm plugin-task entry
      await executePaperclipNativeSession({
        db,
        execution: first,
        runnerInstanceId: turn1Seed.runnerInstanceId,
        useRunnerd: true,
        runnerIngressAuthorized: true,
        managedAiCredentialIdentity: "cred-1",
        managedAiAccountIdentity: "acct-1",
        managedAiCredentialHome: credHome,
        runnerEnvironment,
        backend: { kind: "test-backend" } as never,
        runnerExecutionTarget: makePluginTarget(lease1Id, "created") as never,
      });

      // Turn 2: model changed -> syncPreDescribeIncompatible -> retires Turn 1 and builds REAL createRunnerdBackend.
      // Must call describe at most ONCE (inside createRunnerdBackend, skipping pre-retirement describe).
      await db.update(issues).set({ executionRunId: turn2RunId }).where(eq(issues.id, turn1Seed.issueId));
      describeCount = 0;
      const recordedSpans: string[] = [];
      const result = await executePaperclipNativeSession({
        db,
        execution: next,
        runnerInstanceId: turn2RunnerId,
        useRunnerd: true,
        runnerIngressAuthorized: true,
        managedAiCredentialIdentity: "cred-1",
        managedAiAccountIdentity: "acct-1",
        managedAiCredentialHome: credHome,
        runnerEnvironment,
        runnerExecutionTarget: makePluginTarget(lease2Id, "resumed") as never,
        onEvent: async (event) => {
          if (event.eventType === "run.performance.span" && typeof event.payload?.span === "string") {
            recordedSpans.push(event.payload.span);
          }
        },
      });

      expect(result.exitCode).toBe(0);
      expect(firstClose).toHaveBeenCalledTimes(1);
      expect(recordedSpans).toContain("native.controller.retire_warm_entry");
      expect(describeCount).toBe(1);
      expect(recordedSpans.filter((s) => s === "native.controller.plugin_task_describe")).toHaveLength(1);

      // Separate issue for Case B: passes a freshly fetched matching pluginTaskDescription into a
      // retirement path; retireWarmEntry must preserve it so real createRunnerdBackend issues 0 describe calls.
      const caseBSeed = await seedRun();
      const caseB2RunId = randomUUID();
      const caseB2RunnerId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: caseB2RunId,
        companyId: caseBSeed.companyId,
        agentId: caseBSeed.agentId,
        invocationSource: "on_demand",
        status: "running",
        runtimeMode: "native",
        nativeIssueId: caseBSeed.issueId,
        nativePhase: "admitted",
        runnerInstanceId: caseB2RunnerId,
      });
      await db.insert(nativeRunFinalizations).values({
        runId: caseB2RunId,
        companyId: caseBSeed.companyId,
        issueId: caseBSeed.issueId,
        phase: "pending",
        attempt: 0,
      });
      const caseBFirst = makeExecution(cwd, caseBSeed.companyId, caseBSeed.agentId, caseBSeed.issueId, caseBSeed.runId, "gpt-5.4");
      const caseBNext = makeExecution(cwd, caseBSeed.companyId, caseBSeed.agentId, caseBSeed.issueId, caseB2RunId, "gpt-5.4-mini");
      const caseBFirstClose = vi.fn(async () => undefined);
      mockState.execute
        .mockImplementationOnce(async (options) => {
          await options.onSession?.({ close: caseBFirstClose });
          return makeSuccessResult(caseBFirst);
        })
        .mockImplementationOnce(async (options) => {
          await options.onSession?.({ close: vi.fn(async () => undefined) });
          return makeSuccessResult(caseBNext);
        });
      const envIdB = randomUUID();
      const leaseB2Id = randomUUID();
      await db.insert(environments).values({ id: envIdB, name: "Plugin Env B", driver: "sandbox" });
      await db.insert(environmentLeases).values({
        id: leaseB2Id,
        companyId: caseBSeed.companyId,
        environmentId: envIdB,
        heartbeatRunId: caseB2RunId,
        provider: "plugin",
        providerLeaseId: "plugin-task-real-backend",
      });
      try {
        await executePaperclipNativeSession({
          db,
          execution: caseBFirst,
          runnerInstanceId: caseBSeed.runnerInstanceId,
          useRunnerd: true,
          runnerIngressAuthorized: true,
          managedAiCredentialIdentity: "cred-1",
          managedAiAccountIdentity: "acct-1",
          managedAiCredentialHome: credHome,
          runnerEnvironment,
          backend: { kind: "test-backend" } as never,
          runnerExecutionTarget: makePluginTarget(randomUUID(), "created", envIdB) as never,
        });
        await db.update(issues).set({ executionRunId: caseB2RunId }).where(eq(issues.id, caseBSeed.issueId));
        describeCount = 0;
        const caseBSpans: string[] = [];
        const caseBResult = await executePaperclipNativeSession({
          db,
          execution: caseBNext,
          runnerInstanceId: caseB2RunnerId,
          useRunnerd: true,
          runnerIngressAuthorized: true,
          managedAiCredentialIdentity: "cred-1",
          managedAiAccountIdentity: "acct-1",
          managedAiCredentialHome: credHome,
          runnerEnvironment,
          pluginTaskDescription: {
            kind: "description",
            taskId: "plugin-task-real-backend",
            runner: { version: "1.0.0", digest: `sha256:${"a".repeat(64)}` },
            launchPreparationVersion: 1,
            projectAuthCheckVersion: 1,
            executionContextVersion: 1,
            warmTaskVersion: 1,
          },
          runnerExecutionTarget: makePluginTarget(leaseB2Id, "created", envIdB) as never,
          onEvent: async (event) => {
            if (event.eventType === "run.performance.span" && typeof event.payload?.span === "string") {
              caseBSpans.push(event.payload.span);
            }
          },
        });
        expect(caseBResult.exitCode).toBe(0);
        expect(caseBFirstClose).toHaveBeenCalledTimes(1);
        expect(caseBSpans).toContain("native.controller.retire_warm_entry");
        expect(describeCount).toBe(0);
      } finally {
        await closeWarmNativeSessionsForEnvironment({ environmentId: envIdB, reason: "test cleanup" }).catch(() => undefined);
      }
    } finally {
      await closeWarmNativeSessionsForEnvironment({ environmentId: envId, reason: "test cleanup" }).catch(() => undefined);
    }
  });
});
