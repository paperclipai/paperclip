import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  accountingDb,
  agents,
  closeAccountingDb,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  environments,
  heartbeatRuns,
  issueComments,
  issues,
  nativeRunFinalizations,
  type Db,
} from "@paperclipai/db";
import type { Environment, EnvironmentLease } from "@paperclipai/shared";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import {
  validatePrpStructuredRunResult,
  type NativeExecutionInput,
} from "../vendor/paperclip-runner/index.js";
import * as runnerCheckpoint from "../services/native-runtime/native-runner-checkpoint.js";
import * as harnessStorage from "../services/native-runtime/native-harness-backup-storage.js";
import * as pluginCredentialWriteback from "../services/plugin-task-credential-writeback.js";
import * as pluginTaskRuntime from "../services/native-runtime/plugin-runner-task.js";
import {
  closeIdleWarmNativeSessionsForRestart,
  scopedRunnerdStateRoot,
} from "../services/native-runtime/index.js";
import { agentInstructionsService } from "../services/agent-instructions.js";
import { registerAssignedMcpGateway } from "../services/native-runtime/assigned-mcp-tools.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { registerLocalRuntimeApiServer, runtimeApiInternals } from "../runtime-api.js";
import { prepareAndSelectHeartbeatRuntime } from "../services/heartbeat/runtime-selection.js";
import { executeHeartbeatRuntime } from "../services/heartbeat/runtime-execution.js";
import { createAgentIdentityRedactor } from "../services/agent-identity-redaction.js";
import { reserveRunBudget } from "../services/budget-reservations.js";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";

const mockExecuteNativeSession = vi.hoisted(() => vi.fn());
const mockCreateNativeSessionBackend = vi.hoisted(() =>
  vi.fn((_input: unknown, _options: unknown) => ({
    kind: "test",
    descriptor: () => ({ kind: "test" }),
  })),
);
const mockCreateRunnerdCodexTransport = vi.hoisted(() =>
  vi.fn((_options: unknown) => ({ transport: {} })),
);

vi.mock("../vendor/paperclip-runner/index.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../vendor/paperclip-runner/index.js")>();
  return {
    ...original,
    executeNativeSession: mockExecuteNativeSession,
    createNativeSessionBackend: mockCreateNativeSessionBackend,
    createRunnerdCodexTransport: mockCreateRunnerdCodexTransport,
  };
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type PendingQueryLike = PromiseLike<unknown> & {
  resolve?: (value: unknown) => void;
  reject?: (error: unknown) => void;
};

/**
 * Deterministic SQL statement-wave network RTT injector across primary and
 * accounting Postgres pools (matching `warm-turn-staging-rtt.perf.test.ts` so
 * `.values()`, `.begin()`, and `meterDatabaseStatements` work natively without
 * per-TCP-packet timer amplification under heavy CI CPU load).
 * At `waveRttMs = 10`, a traditional 4-wave Postgres transaction (`BEGIN` +
 * `SELECT` + `UPDATE` + `COMMIT` + `begin` settle) pays ~50ms — matching Neon
 * US-East transaction RTT on staging.
 */
function installStagingWaveRttDelay(db: Db, getWaveRttMs: () => number): void {
  const visited = new WeakSet<object>();

  const instrumentClient = (value: unknown) => {
    if ((typeof value !== "object" || value === null) && typeof value !== "function") return;
    if (visited.has(value)) return;
    visited.add(value);
    const target = value as Record<string, unknown>;

    const origUnsafe = target.unsafe;
    if (typeof origUnsafe === "function") {
      target.unsafe = function (this: unknown, ...args: unknown[]) {
        const rttMs = getWaveRttMs();
        const pending = Reflect.apply(origUnsafe, this, args) as PendingQueryLike;
        if (rttMs > 0 && typeof pending?.resolve === "function" && typeof pending?.reject === "function") {
          const rawResolve = pending.resolve.bind(pending);
          const rawReject = pending.reject.bind(pending);
          pending.resolve = (result: unknown) => {
            setTimeout(() => rawResolve(result), rttMs);
          };
          pending.reject = (err: unknown) => {
            setTimeout(() => rawReject(err), rttMs);
          };
        }
        return pending;
      };
    }

    const origReserve = target.reserve;
    if (typeof origReserve === "function") {
      target.reserve = function (this: unknown, ...args: unknown[]) {
        return Promise.resolve(Reflect.apply(origReserve, this, args)).then((reserved) => {
          instrumentClient(reserved);
          return reserved;
        });
      };
    }

    for (const method of ["begin", "savepoint"] as const) {
      const origTxMethod = target[method];
      if (typeof origTxMethod !== "function") continue;
      target[method] = function (this: unknown, ...args: unknown[]) {
        const wrappedArgs = args.map((arg) =>
          typeof arg !== "function"
            ? arg
            : function (this: unknown, ...innerArgs: unknown[]) {
                instrumentClient(innerArgs[0]);
                return Reflect.apply(arg, this, innerArgs);
              },
        );
        const rawPromise = Promise.resolve(Reflect.apply(origTxMethod, this, wrappedArgs));
        const rttMs = getWaveRttMs();
        if (rttMs <= 0) return rawPromise;
        return rawPromise.then(async (txResult) => {
          await sleep(rttMs);
          return txResult;
        });
      };
    }
  };

  for (const pool of [db, accountingDb(db)]) {
    instrumentClient(pool.$client);
  }
}

async function makeTreeWritable(target: string): Promise<void> {
  const st = await lstat(target).catch(() => null);
  if (!st || st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    await chmod(target, 0o700).catch(() => undefined);
    const children = await readdir(target).catch(() => []);
    await Promise.all(children.map((child) => makeTreeWritable(join(target, child))));
  } else {
    await chmod(target, 0o600).catch(() => undefined);
  }
}

const tempDirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await closeIdleWarmNativeSessionsForRestart().catch(() => undefined);
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      await makeTreeWritable(dir);
      await rm(dir, { recursive: true, force: true });
    }),
  );
});

const pgSupport = await getEmbeddedPostgresTestSupport();
const describePg = pgSupport.supported ? describe : describe.skip;

describePg("warm controller & post-environment E2E staging-RTT fast-path", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let connectionString = "";

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-warm-controller-e2e-rtt-");
    connectionString = database.connectionString;
    db = createDb(connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  it("cuts warm follow-up native.controller.* + prepare_after_environment pre-submit latency from >1,000ms to <180ms under simulated staging RTT across Codex, OpenCode, and ACPX", async () => {
    const home = await mkdtemp(join(tmpdir(), "pc-warm-e2e-rtt-"));
    tempDirs.push(home);
    vi.stubEnv("PAPERCLIP_HOME", home);

    runtimeApiInternals.resetForTests();
    const runtimeApiServer = createServer();
    await new Promise<void>((resolveListen, rejectListen) => {
      runtimeApiServer.once("error", rejectListen);
      runtimeApiServer.listen(0, "127.0.0.1", () => resolveListen());
    });
    registerLocalRuntimeApiServer(runtimeApiServer);
    registerAssignedMcpGateway(db, createToolGatewayService(db));
    try {
      const authHome = join(home, "managed-auth");
      await mkdir(authHome, { recursive: true });
      await writeFile(join(authHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "synthetic-key" }), { mode: 0o600 });

      const restoreHarnessSpy = vi.spyOn(harnessStorage, "restoreDurableNativeHarnessBackup");
      const loadCheckpointSpy = vi.spyOn(runnerCheckpoint, "loadNativeRunnerCheckpoint");
      const registerCredHandoffSpy = vi.spyOn(pluginCredentialWriteback, "registerPluginTaskCredentialHandoff");
      const createRealPluginTaskOwner = pluginTaskRuntime.createPluginRunnerTaskOwner;
      vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner").mockImplementation((ownerInput) => ({
        ...createRealPluginTaskOwner(ownerInput),
        rebind: vi.fn(),
      }));

      for (const harness of ["codex", "opencode", "acpx"] as const) {
        await closeIdleWarmNativeSessionsForRestart();
        restoreHarnessSpy.mockClear();
        loadCheckpointSpy.mockClear();
        registerCredHandoffSpy.mockClear();

        const companyId = randomUUID();
        const agentId = randomUUID();
        const issueId = randomUUID();
        let sessionId: string = randomUUID();
        let runnerInstanceId: string = randomUUID();
        const environmentId = randomUUID();
        const pluginTaskId = `unikraft-task-${harness}-${randomUUID().slice(0, 6)}`;
        const accountIdentity = `acct-${harness}`;
        const credentialWritebackBinding = {
          grantId: randomUUID(),
          secretId: randomUUID(),
          sessionEpoch: 1,
          versionSelector: 1,
        };

        const adapterConfig =
          harness === "codex"
            ? { provider: "codex", model: "gpt-5.4", instructionsBundleMode: "managed", instructionsEntryFile: "AGENTS.md" }
            : harness === "opencode"
              ? { provider: "opencode", model: "anthropic/claude-sonnet-4-5", instructionsBundleMode: "managed", instructionsEntryFile: "AGENTS.md" }
              : { provider: "acpx", agent: "claude", model: "claude-sonnet-4-5", instructionsBundleMode: "managed", instructionsEntryFile: "AGENTS.md" };

        await db.insert(companies).values({
          id: companyId,
          name: `Warm Bench ${harness}`,
          issuePrefix: `WB${companyId.slice(0, 4).toUpperCase()}`,
        });
        await db.insert(agents).values({
          id: agentId,
          companyId,
          name: `Agent ${harness}`,
          role: "engineer",
          status: "running",
          lifecycleState: "ready",
          adapterType: "paperclip_runner",
          adapterConfig,
          runtimeConfig: {},
        });
        await db.insert(environments).values({
          id: environmentId,
          name: `Env ${harness}`,
          driver: "plugin",
          status: "active",
          config: { pluginKey: "unikraft", driverKey: "unikraft-tasks" },
        });
        await db.insert(issues).values({
          id: issueId,
          companyId,
          title: `Warm chat ${harness}`,
          description: "Initial prompt",
          status: "in_progress",
          priority: "medium",
          assigneeAgentId: agentId,
        });

        let [agentRow] = await db.select().from(agents).where(eq(agents.id, agentId));
        const materializedBundle = await agentInstructionsService(db).materializeManagedBundle(agentRow!, {
          "AGENTS.md": `# Instructions for ${harness}\n`,
        });
        [agentRow] = await db
          .update(agents)
          .set({ adapterConfig: { ...adapterConfig, ...materializedBundle.adapterConfig } })
          .where(eq(agents.id, agentId))
          .returning();
        const [issueRow] = await db.select().from(issues).where(eq(issues.id, issueId));

        let describeRpcCalls = 0;
        const runnerTask = vi.fn(async (operation: { kind: string }) => {
          await sleep(80); // Simulate 80ms remote plugin/task-host RPC RTT!
          if (operation.kind === "describe") {
            describeRpcCalls += 1;
            return {
              kind: "description" as const,
              taskId: pluginTaskId,
              launchPreparationVersion: 1 as const,
              projectAuthCheckVersion: 1 as const,
              warmTaskVersion: 1 as const,
              releaseResumeVersion: 1 as const,
              // Deliberately omit executionContextVersion === 1 (matches live Unikraft tasks that caused 232ms startup_context_fallback!)
              runner: { version: "0.1.0-test", digest: `sha256:${"b".repeat(64)}` },
            };
          }
          if (operation.kind === "check_project_auth") {
            return { kind: "project_auth" as const, results: {} };
          }
          if (operation.kind === "prepare") {
            return { kind: "prepared" as const, reused: true, missingAssetDigests: [] };
          }
          if (operation.kind === "connection") {
            return {
              kind: "connection" as const,
              endpoint: "ws://127.0.0.1:9/prp",
              token: "synthetic-token",
            };
          }
          if (operation.kind === "stop") {
            return {
              kind: "stopped" as const,
              state: "stopped" as const,
            };
          }
          throw new Error(`Unexpected plugin task operation: ${operation.kind}`);
        });

        const sharedWarmSession = {
          identity: () => ({
            runId: currentSettledRunId,
            sessionId,
            companyId,
            issueId,
            agentId,
          }),
          beginRunAttachment: vi.fn(),
          release: vi.fn(async () => ({
            runnerInstanceId,
            environmentLeaseId: currentLeaseId,
            runId: currentSettledRunId,
            normalizedSessionId: sessionId,
            turnId: "turn-1",
            itemId: "item-1",
          })),
          close: vi.fn(async () => undefined),
          detachControllerForRestart: vi.fn(async () => undefined),
        };

        let currentSettledRunId = "";
        let currentLeaseId = "";
        let submitEnteredAtMs = 0;
        let preSubmitWaits = 0;
        let preSubmitStatements = 0;

        const runOneTurn = async (
          turnIndex: number,
          latencyDb: Db,
          eventWriteLatencyMs: number,
          readMeters?: () => { waits: number; statements: number },
        ) => {
          const runId = randomUUID();
          const leaseId = randomUUID();
          const commentId = randomUUID();
          currentLeaseId = leaseId;
          const createdAt = new Date(Date.now() + turnIndex * 1000);

          await db.insert(issueComments).values({
            id: commentId,
            companyId,
            issueId,
            authorUserId: "user-1",
            body: `Follow-up turn ${turnIndex}`,
            createdAt,
            updatedAt: createdAt,
          });

          const handoffMeta =
            turnIndex > 0 && harness === "codex"
              ? {
                  runnerTaskCredentialHandoff: {
                    accountIdentity,
                    binding: credentialWritebackBinding,
                    state: "pending",
                  },
                }
              : {};

          await db.insert(heartbeatRuns).values({
            id: runId,
            companyId,
            agentId,
            status: "running",
            invocationSource: "on_demand",
            triggerDetail: "comment",
            nativeIssueId: issueId,
            nativeSessionId: null,
            createdAt,
            startedAt: createdAt,
            contextSnapshot: {
              issueId,
              wakeReason: "issue_commented",
              wakeCommentId: commentId,
              wakeCommentIds: [commentId],
              paperclipWake: {
                reason: "issue_commented",
                comments: [{ id: commentId, body: `Follow-up turn ${turnIndex}`, createdAt: createdAt.toISOString() }],
              },
            },
          });
          await db.update(issues).set({ executionRunId: runId, checkoutRunId: runId }).where(eq(issues.id, issueId));
          await db.insert(environmentLeases).values({
            id: leaseId,
            companyId,
            environmentId,
            heartbeatRunId: runId,
            issueId,
            status: "active",
            leasePolicy: "reuse_by_environment",
            provider: "plugin:unikraft:unikraft-tasks",
            providerLeaseId: pluginTaskId,
            metadata: {
              driver: "plugin",
              pluginId: "plugin-1",
              pluginKey: "unikraft",
              driverKey: "unikraft-tasks",
              runnerTaskLease: true,
              ...(turnIndex > 0 ? { runnerTaskAttached: true, runnerTaskReused: true } : {}),
              ...handoffMeta,
            },
          });

          const [runRow] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
          const [leaseRow] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
          const activeLease = leaseRow as unknown as EnvironmentLease;

          const target: AdapterExecutionTarget = {
            kind: "remote",
            transport: "sandbox",
            environmentId,
            leaseId,
            remoteCwd: ".",
            reusableLeaseConfigured: true,
            effectiveCapabilities: { reusableLeases: true } as never,
            runnerLifecyclePolicy: { mode: "warm", idleTimeoutMs: 1_800_000 },
            sandboxLeaseAcquisition: {
              outcome: turnIndex === 0 ? "created" : "resumed",
              providerLeaseId: pluginTaskId,
            },
            runnerTask: runnerTask as never,
          } as unknown as AdapterExecutionTarget;

          const emittedEvents: Array<{ eventType: string; payload?: unknown }> = [];
          const onAdapterEvent = async (event: { eventType: string; payload?: unknown }) => {
            if (eventWriteLatencyMs > 0) await sleep(eventWriteLatencyMs);
            emittedEvents.push(event);
          };
          const onAdapterEventBatch = async (events: readonly { eventType: string; payload?: unknown }[]) => {
            if (eventWriteLatencyMs > 0) await sleep(eventWriteLatencyMs);
            emittedEvents.push(...events);
          };

          const dispatchAdapter = createPostgresRunDispatchAdapter(latencyDb);
          const metersAtStart = readMeters?.() ?? { waits: 0, statements: 0 };
          const phaseStartedAtMs = performance.now();

          const selected = await prepareAndSelectHeartbeatRuntime(
            latencyDb,
            {
              run: runRow!,
              agent: agentRow!,
              nativeRuntimeResolution: {
                kind: "native",
                reason: "paperclip_runner",
                resolverVersion: "phase6-v1",
                profile: {
                  backend:
                    harness === "codex"
                      ? "codex_app_server"
                      : harness === "opencode"
                        ? "opencode_server"
                        : "acpx_runtime",
                },
              } as never,
              task: {
                issueRef: issueRow as never,
                issueContext: { issue: issueRow } as never,
                context: (runRow!.contextSnapshot ?? {}) as Record<string, unknown>,
                executionContinuation: null,
                safeWakeComments: [{ id: commentId, body: `Follow-up turn ${turnIndex}` }],
                safeWakeCommentContext: { id: commentId, body: `Follow-up turn ${turnIndex}` },
                paperclipWakePayload: (runRow!.contextSnapshot as Record<string, unknown>)?.paperclipWake as never,
                acceptedPlanContinuationWake: false,
              },
              session: {
                persistedNativeExecutionInput: null,
                persistedRunnerProfile: {},
                taskResumeSessionId: turnIndex > 0 ? sessionId : null,
                isFailedChatRunRetry: false,
                getFreshSessionHandoff: undefined,
              },
              workspace: {
                persistedExecutionWorkspace: null,
                executionWorkspace: { cwd: home, repoUrl: null, repoRef: null, branchName: null } as never,
                executionTarget: target,
                activeEnvironmentLease: { lease: activeLease, environment: { id: environmentId } as Environment } as never,
                isDotRun: false,
                projectRepositoryPaths: [],
                onCheckpoint: async () => undefined,
                onPhase: async (_name, work) => work(),
              },
              config: {
                runtimeConfig: {},
                runtimeSkillEntries: [],
                runScopedMentionedSkillKeys: [],
                configuredSecretNames: [],
                instructionCopy: null,
                agentIdentity: undefined,
                issueAssigneeOverrides: null,
                resolvedConfig: adapterConfig,
                managedAiRuntime:
                  harness === "codex"
                    ? ({
                        identity: "cred-rev-1",
                        sessionIdentity: accountIdentity,
                        attribution: { provider: "openai", method: "subscription" },
                        config: { env: { CODEX_HOME: authHome } },
                        credentialWriteback: credentialWritebackBinding,
                      } as never)
                    : ({
                        identity: "cred-rev-1",
                        sessionIdentity: accountIdentity,
                        attribution: { provider: "anthropic", method: "api_key" },
                        config: { env: { ANTHROPIC_API_KEY: "synthetic-key" } },
                      } as never),
                codeModeEnabled: false,
                interactiveDecisionViewsEnabled: false,
                installableRoutinesEnabled: false,
              },
              recovery: {},
              trace: { providerTraceRequested: false, providerTraceCapture: null },
              issuesSvc: { addComment: vi.fn() },
              runtimeEnv: {},
              beforeRuntimeSelectionCommit: async () => undefined,
              onAdapterEvent: onAdapterEvent as never,
              onNativeLifecycleSelected: vi.fn(),
              onProviderResourceDisposition: vi.fn(),
              onNativeOwnershipHeld: vi.fn(),
              stopControllerLease: vi.fn(),
            },
            {
              measure: async (_phase, work) => work(),
              prepareInstructions: async () => ({ runtimeConfig: {}, instructionCopy: null }),
            },
          );
          expect(selected.selected).toBe(true);
          if (!selected.selected || !selected.nativeExecution) {
            throw new Error("Expected native runtime selection");
          }
          const selectedExecution = selected.nativeExecution;
          if (turnIndex === 0) {
            sessionId = selectedExecution.session.normalizedSessionId!;
            runnerInstanceId = selected.nativeRunnerInstanceId!;
          } else {
            expect(selectedExecution.session.normalizedSessionId).toBe(sessionId);
            expect(selected.nativeRunnerInstanceId).toBe(runnerInstanceId);
          }

          mockExecuteNativeSession.mockImplementationOnce(async (options: {
            input: NativeExecutionInput;
            runnerInstanceId?: string;
            backend?: { bindManagedSession?: (s: unknown) => unknown };
            controlPlane?: {
              openRun?: (input: unknown) => Promise<void>;
              completeRun?: (input: unknown) => Promise<void>;
            };
            existingSession?: unknown;
            onSession?: (s: unknown) => Promise<void>;
            onCheckpoint?: (snapshot: unknown) => Promise<void>;
          }) => {
            submitEnteredAtMs = performance.now();
            if (readMeters) {
              const metersAtSubmit = readMeters();
              preSubmitWaits = metersAtSubmit.waits - metersAtStart.waits;
              preSubmitStatements = metersAtSubmit.statements - metersAtStart.statements;
            }
            if (turnIndex > 0) {
              expect(options.existingSession).toBe(sharedWarmSession);
            }
            const boundSession = options.backend?.bindManagedSession
              ? options.backend.bindManagedSession(sharedWarmSession)
              : sharedWarmSession;
            await options.controlPlane?.openRun?.({
              identity: { companyId, issueId, runId, agentId, sessionId },
              sourceInstanceId: options.runnerInstanceId ?? runnerInstanceId,
            });
            await options.onSession?.(boundSession);
            await options.onCheckpoint?.({
              sessionId,
              driverSessionId: `drv-${sessionId}`,
              providerSessionId: `prov-${sessionId}`,
              identity: {
                runId,
                sessionId,
                companyId,
                issueId,
                agentId,
              },
            });
            // Simulate remote DurablePrpControlPlane writing external-control-plane-state.v1 on disk!
            const root = scopedRunnerdStateRoot(selectedExecution);
            await mkdir(join(root, "control-plane"), { recursive: true });
            await writeFile(
              join(root, "control-plane", "control-plane-state.json"),
              JSON.stringify({
                schema: "paperclip.runner.external-control-plane-state.v1",
                identity: {
                  companyId,
                  agentId,
                  issueId,
                  runId,
                  sessionId,
                  normalizedSessionId: sessionId,
                  executionWorkspaceId: runId,
                  runnerInstanceId,
                  environmentLeaseId: leaseId,
                  turnId: `turn-${turnIndex}`,
                  itemId: `item-${turnIndex}`,
                },
              }),
              "utf8",
            );
            const validated = validatePrpStructuredRunResult({
              schema: "paperclip.run_result.v1",
              reportedWorkDisposition: "done",
              summary: `Completed turn ${turnIndex}`,
              completionClaim: {
                contractRevision: options.input.completionContract.contract.revision,
                objectiveSatisfied: true,
                criteria: options.input.completionContract.contract.criteria.map((c) => ({
                  criterionId: c.id,
                  status: "satisfied" as const,
                  evidenceRefs: [],
                })),
                remainingWork: [],
              },
              evidence: [],
              verification: [],
              artifacts: [],
              attentionRequests: [],
            });
            if (!validated.ok) throw new Error("Invalid test run result");
            const terminal = {
              schema: "paperclip.prp.terminal.v1" as const,
              turnTerminalState: "completed" as const,
              runTerminalState: "succeeded" as const,
              reportedWorkDisposition: "done" as const,
            };
            await options.controlPlane?.completeRun?.({
              result: validated.result,
              terminal,
              turnId: `turn-${turnIndex}`,
              normalizedSessionId: sessionId,
              providerSessionId: `prov-${sessionId}`,
              driverKind: options.input.session.driverKind,
              driverVersion: "1",
              nativeEventCount: 1,
              highestContiguousSourceSeq: 1,
              usage: null,
            });
            return {
              result: validated.result,
              terminal,
              turnId: `turn-${turnIndex}`,
              normalizedSessionId: sessionId,
              providerSessionId: `prov-${sessionId}`,
              driverKind: options.input.session.driverKind,
              driverVersion: "1",
              nativeEventCount: 1,
              highestContiguousSourceSeq: 1,
              usage: null,
            };
          });

          let controllerStartedAtMs = 0;
          let execOutcome: Awaited<ReturnType<typeof executeHeartbeatRuntime>>;
          try {
            execOutcome = await executeHeartbeatRuntime(latencyDb, {
              run: runRow!,
              agent: agentRow!,
              options: {},
              task: {
                issueRef: { ...issueRow!, projectId: null } as never,
                issueContext: { issue: issueRow } as never,
                context: (runRow!.contextSnapshot ?? {}) as Record<string, unknown>,
                issueId,
                taskKey: issueId,
                executionContinuation: null,
              },
              runtime: {
                nativeRuntimeResolution: {
                  kind: "native",
                  reason: "eligible_opt_in",
                  resolverVersion: "phase6-v1",
                  profile: {
                    mode: "native",
                    protocolVersion: 1,
                    backend:
                      harness === "codex"
                        ? "codex_app_server"
                        : harness === "opencode"
                          ? "opencode_server"
                          : "acpx_runtime",
                  },
                } as never,
                nativeExecution: selected.nativeExecution,
                nativeRunnerInstanceId: selected.nativeRunnerInstanceId,
                brandNewNativeSession: selected.brandNewNativeSession,
                pluginTaskDescription: selected.pluginTaskDescription,
                toolRefreshOnResume: selected.toolRefreshOnResume,
                getNativeFreshSessionHandoff: selected.getNativeFreshSessionHandoff,
                adapter: { supportsLocalAgentJwt: false } as never,
                runtimeForAdapter: { taskKey: issueId, sessionId: null, sessionParams: null, sessionDisplayId: null },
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
                executionTarget: target,
                workspaceOperationRecorder: { recordOperation: vi.fn(async ({ run }: { run: () => Promise<unknown> }) => run()) } as never,
                nativeWorkspaceSync: null,
                workspaceRestoreSource: null,
                remoteExecution: null,
              },
              config: {
                runtimeConfig: {},
                resolvedConfig: adapterConfig,
                managedAiRuntime:
                  harness === "codex"
                    ? ({
                        identity: "cred-rev-1",
                        sessionIdentity: accountIdentity,
                        attribution: { provider: "openai", method: "subscription" },
                        config: { env: { CODEX_HOME: authHome } },
                        credentialWriteback: credentialWritebackBinding,
                      } as never)
                    : ({
                        identity: "cred-rev-1",
                        sessionIdentity: accountIdentity,
                        attribution: { provider: "anthropic", method: "api_key" },
                        config: { env: { ANTHROPIC_API_KEY: "synthetic-key" } },
                      } as never),
                resolvedInstanceSettings: {
                  experimental: {
                    enableWorkspaceBranchReconcileForward: false,
                    enableWorkspaceDirtyQuarantineRepair: false,
                  },
                },
                configuredTaskEnvironment: {},
                adapterEnv: harness === "codex" ? {} : { ANTHROPIC_API_KEY: "synthetic-key" },
                agentIdentity: undefined,
                runtimeEnv: { PAPERCLIP_RUNNER_INGRESS_URL: "http://127.0.0.1:3100" },
                useHostGitHub: false,
                githubSelection: { configured: false },
              },
              session: {
                runtimeSessionParamsForAdapter: null,
                configuredModel: null,
                sessionConfigMetadata: {} as never,
                goalCheckpointSession: { current: null },
              },
              instructions: {
                instructionCopy: null,
                getInstructionSave: () => null,
                nativeInstructionWorkingCopy: () => undefined,
                collectStoppedInstructions: async () => undefined,
                nativeInstructionReservation: null,
                releaseInstructionCopy: async () => undefined,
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
                executionControl: {
                  phases: { enter: vi.fn() },
                  runWithControl: async <T>(fn: () => Promise<T>) => fn(),
                } as never,
                executionPhaseContext: {} as never,
                dispatchResolvedInteractionContinuationWithAtomicGate: async (dispatch) => {
                  const reservation = await reserveRunBudget(latencyDb, companyId, runId, null, {}, undefined, agentId);
                  if ("admissionBlockReason" in reservation) return { dispatched: false as const };
                  const gate = await dispatchAdapter.dispatchResolvedInteractionIfCurrent({
                    companyId,
                    runId,
                    expectedStatus: "running",
                    reservationId: reservation.id,
                    enforceContinuationOwnership: false,
                    now: new Date(),
                    dispatch: (markStarted) => {
                      controllerStartedAtMs = performance.now();
                      return dispatch(markStarted);
                    },
                  });
                  if (!gate.dispatched) return { dispatched: false as const };
                  return { dispatched: true as const, resultPromise: gate.resultPromise };
                },
              },
              output: {
                identityRedactor: createAgentIdentityRedactor(),
                appendIdentityRedactedLog: async () => undefined,
                onLog: async () => undefined,
                onAdapterEvent: onAdapterEvent as never,
                onAdapterEventBatch: onAdapterEventBatch as never,
                onAdapterMeta: async () => undefined,
              },
              services: {
                executionWorkspacesSvc: { getStoredById: vi.fn() },
                instanceSettings: { getExperimental: vi.fn() },
                envOrchestrator: { releaseForRun: vi.fn() },
                upsertTaskSession: vi.fn(),
                getRun: vi.fn(),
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
            });
          } catch (err) {
            const original = (err as { original?: unknown })?.original;
            if (original) {
              throw original instanceof Error ? original : new Error(String(original));
            }
            throw err;
          }

          expect(execOutcome.dispatched).toBe(true);
          currentSettledRunId = runId;

          const [latestRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
          await db
            .update(heartbeatRuns)
            .set({
              status: "succeeded",
              nativeSessionId: sessionId,
              runnerInstanceId,
              finishedAt: new Date(),
              runnerProfileJson: {
                ...(latestRun?.runnerProfileJson ?? {}),
                sessionCheckpoint: {
                  sessionId,
                  driverSessionId: `drv-${sessionId}`,
                  providerSessionId: `prov-${sessionId}`,
                  identity: {
                    runId,
                    sessionId,
                    companyId,
                    issueId,
                    agentId,
                  },
                },
              },
            })
            .where(eq(heartbeatRuns.id, runId));
          await db
            .update(nativeRunFinalizations)
            .set({ phase: "applied" })
            .where(eq(nativeRunFinalizations.runId, runId));

          return {
            totalPreSubmitMs: submitEnteredAtMs - phaseStartedAtMs,
            controllerPreSubmitMs: submitEnteredAtMs - controllerStartedAtMs,
            waves: preSubmitWaits,
            statements: preSubmitStatements,
            emittedEvents,
          };
        };

        const timedDb = createDb(connectionString, { maxConnections: 5 });
        registerAssignedMcpGateway(timedDb, createToolGatewayService(timedDb));
        const mainMeter = meterDatabaseStatements(timedDb, connectionString);
        const acctMeter = meterDatabaseStatements(accountingDb(timedDb), connectionString);
        let waveRttMs = 0;
        installStagingWaveRttDelay(timedDb, () => waveRttMs);
        const readCombinedMeters = () => {
          const m1 = mainMeter.read();
          const m2 = acctMeter.read();
          return { waits: m1.waits + m2.waits, statements: m1.statements + m2.statements };
        };
        const samples: Array<{
          totalPreSubmitMs: number;
          controllerPreSubmitMs: number;
          waves: number;
          statements: number;
        }> = [];
        try {
          // Turn 0 (cold) + Turn 1 (warm pool/statement prime) at 0ms delay.
          waveRttMs = 0;
          await runOneTurn(0, timedDb, 0, readCombinedMeters);
          expect(describeRpcCalls).toBe(1);
          await runOneTurn(1, timedDb, 0, readCombinedMeters);
          expect(describeRpcCalls).toBe(1);

          describeRpcCalls = 0;
          restoreHarnessSpy.mockClear();
          loadCheckpointSpy.mockClear();
          registerCredHandoffSpy.mockClear();
          waveRttMs = 10;

          for (let turn = 2; turn <= 4; turn += 1) {
            const measured = await runOneTurn(turn, timedDb, 50, readCombinedMeters);
            samples.push({
              totalPreSubmitMs: measured.totalPreSubmitMs,
              controllerPreSubmitMs: measured.controllerPreSubmitMs,
              waves: measured.waves,
              statements: measured.statements,
            });
            // Every warm turn must still flush all 3 run.startup.reuse events before run settlement!
            const reuseLayers = measured.emittedEvents
              .filter((e) => e.eventType === "run.startup.reuse")
              .map((e) => (e.payload as { layer?: string })?.layer);
            expect(reuseLayers).toEqual(expect.arrayContaining(["environment", "runner", "provider_session"]));
          }
        } finally {
          acctMeter.uninstall();
          mainMeter.uninstall();
          await closeAccountingDb(timedDb, 5).catch(() => undefined);
          await timedDb.$client.end({ timeout: 5 }).catch(() => undefined);
        }

        const medianOf = (values: readonly number[]) => {
          const sorted = [...values].sort((a, b) => a - b);
          return sorted[Math.floor(sorted.length / 2)]!;
        };
        const medianControllerMs = medianOf(samples.map((s) => s.controllerPreSubmitMs));
        const medianTotalMs = medianOf(samples.map((s) => s.totalPreSubmitMs));

        console.info(
          `[warm-controller-fastpath:${harness}] medianTotalMs=${medianTotalMs.toFixed(1)} medianControllerMs=${medianControllerMs.toFixed(1)} samples=${JSON.stringify(samples)} describeRpcs=${describeRpcCalls} loadCheckpoints=${loadCheckpointSpy.mock.calls.length} credHandoffs=${registerCredHandoffSpy.mock.calls.length}`,
        );

        expect(describeRpcCalls).toBe(0);
        expect(restoreHarnessSpy).not.toHaveBeenCalled();
        expect(loadCheckpointSpy).not.toHaveBeenCalled();
        expect(registerCredHandoffSpy).not.toHaveBeenCalled();

        for (const sample of samples) {
          expect(sample.waves).toBeLessThanOrEqual(8);
          expect(sample.statements).toBeLessThanOrEqual(24);
        }
        expect(medianControllerMs).toBeLessThan(80);
        expect(medianTotalMs).toBeLessThan(180);
      }
    } finally {
      await new Promise<void>((resolveClose) => runtimeApiServer.close(() => resolveClose()));
      runtimeApiInternals.resetForTests();
    }
  });
});
