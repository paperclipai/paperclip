import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, expect } from "vitest";
import {
  completionContracts,
  environmentLeases,
  environments,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  nativeRunnerCheckpoints,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import {
  describeEmbeddedPostgres,
  fakeCodexAppServer,
  nativeRestartFixture,
  realProcessIt,
} from "../../__tests__/helpers/native-restart.js";
import {
  canonicalNativeRuntimeContextDigest,
  decodeDurablePrpCheckpoint,
  defaultCapabilityRunnerdBinary,
  NATIVE_RUNTIME_ASSET_SCHEMA,
  NativeRunnerSourceReconciliationRequiredError,
  nativeRuntimePromptDigest,
  PAPERCLIP_EXECUTION_PROMPT,
  PAPERCLIP_EXECUTION_PROMPT_REVISION,
  parseNativeExecutionInput,
  type NativeExecutionInput,
  type PersistedNativeSession,
} from "../../vendor/paperclip-runner/index.js";
import { createNativeControllerRecovery } from "./native-controller-recovery.js";
import { insertMigratedNativeRunnerCheckpoint, loadNativeRunnerCheckpoint } from "./native-runner-checkpoint.js";
import { NATIVE_PROVIDER_SIDE_EFFECT_PENDING, nativeToolContractFingerprintForTarget } from "./native-session-resume.js";
import {
  closeIdleWarmNativeSessionsForRestart,
  createRunnerdBackend,
  executePaperclipNativeSession,
  nativeSessionFailureSourceCode,
} from "./native-session-executor.js";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function makeSandboxCommandRunner(input: {
  remoteCwd: string;
  spawnedPids: Set<number>;
}): CommandManagedRuntimeRunner {
  return {
    async execute(command) {
      const args = [...(command.args ?? [])];
      const env = { ...process.env, ...(command.env ?? {}) };
      const child = spawn(command.command, args, {
        cwd: command.cwd ?? input.remoteCwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (child.pid) input.spawnedPids.add(child.pid);
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, command.timeoutMs ?? 30_000);
      child.stdin.on("error", () => undefined);
      child.stdin.end(command.stdin);
      try {
        return await new Promise((resolveExec, rejectExec) => {
          child.on("error", rejectExec);
          child.on("close", (exitCode, signal) => {
            resolveExec({
              exitCode,
              signal,
              timedOut,
              stdout,
              stderr,
              pid: child.pid ?? null,
              startedAt: new Date().toISOString(),
            });
          });
        });
      } finally {
        clearTimeout(timer);
      }
    },
    async syncIn(operations) {
      const resultOperations = [];
      for (const operation of operations) {
        for (const file of operation.files) {
          await mkdir(dirname(file.targetPath), { recursive: true });
          await cp(file.sourcePath, file.targetPath, { recursive: true, force: true });
          if (file.mode !== undefined) await chmod(file.targetPath, file.mode);
        }
        resultOperations.push({
          operationId: operation.operationId,
          filesTransferred: operation.files.length,
          bytesTransferred: 0,
        });
      }
      return { operations: resultOperations };
    },
  };
}

function killTrackedPids(pids: Iterable<number>, stateRootHint: string): void {
  for (const pid of pids) {
    try {
      const cmd = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
        encoding: "utf8",
      }).trim();
      if (cmd.includes(stateRootHint) || cmd.includes("paperclip-runnerd") || cmd.includes("fake-codex-app-server")) {
        process.kill(pid, "SIGKILL");
      }
    } catch {
      // Process already exited.
    }
  }
  try {
    execFileSync("pkill", ["-KILL", "-f", stateRootHint], { stdio: "ignore" });
  } catch {
    // No matching detached processes remain.
  }
}

describeEmbeddedPostgres("remote warm recovery authority epoch isolation", () => {
  const environment = nativeRestartFixture();
  const cleanupDirs: string[] = [];
  const trackedPids = new Set<number>();

  afterAll(async () => {
    for (const dir of cleanupDirs) {
      killTrackedPids(trackedPids, dir);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function setupWarmSandboxRuns(label: string, options: {
    emitToolCall?: boolean;
    completeAfterToolCall?: boolean;
    openViaExecutor?: boolean;
  } = {}) {
    const remoteRoot = await mkdtemp(join(tmpdir(), `warm-epoch-${label}-`));
    cleanupDirs.push(remoteRoot);
    const remoteCwd = join(remoteRoot, "workspace");
    const instructionsRoot = join(remoteRoot, "instructions");
    await mkdir(remoteCwd, { recursive: true });
    await mkdir(instructionsRoot, { recursive: true });
    await writeFile(join(instructionsRoot, "AGENTS.md"), "# Agent instructions\n", "utf8");
    const instructionDigest = "0".repeat(64);
    const runtimeContextBase = {
      prompt: {
        revision: PAPERCLIP_EXECUTION_PROMPT_REVISION,
        text: PAPERCLIP_EXECUTION_PROMPT,
        digest: nativeRuntimePromptDigest(),
      },
      instructions: {
        entryPath: "AGENTS.md",
        bundle: {
          schema: NATIVE_RUNTIME_ASSET_SCHEMA,
          digest: instructionDigest,
          manifestDigest: instructionDigest,
          rootPath: instructionsRoot,
          fileCount: 1,
          totalBytes: 20,
        },
      },
      skills: [],
      mcp: { assignmentSetId: "none", digest: instructionDigest, bindingId: null },
    };
    const runtimeContext = {
      ...runtimeContextBase,
      aggregateDigest: canonicalNativeRuntimeContextDigest(runtimeContextBase),
    };
    const fakeStateFile = join(remoteRoot, "fake-codex-state.json");
    const fakeCallLog = join(remoteRoot, "fake-codex-calls.log");
    const codexWrapper = join(remoteRoot, "fake-codex-wrapper.sh");
    await writeFile(
      codexWrapper,
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "codex-cli 0.177.4"; exit 0; fi',
        `exec ${shellQuote(fakeCodexAppServer)} --state-file ${shellQuote(fakeStateFile)} --call-log ${shellQuote(fakeCallLog)} --durable-turn-ids${options.emitToolCall ? " --emit-tool-call" : ""}${options.completeAfterToolCall ? " --complete-after-tool-call" : ""} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o700 },
    );

    const run1Seed = await environment.seedRun(`${label}-1`);
    const { companyId, agentId, successor } = environment.current;
    const [contract] = await run1Seed.db
      .select()
      .from(completionContracts)
      .where(eq(completionContracts.issueId, run1Seed.issueId));

    const sessionId = run1Seed.native.normalizedSessionId;
    const environmentId = randomUUID();
    const providerLeaseId = `sandbox-${label}-${randomUUID().slice(0, 8)}`;
    const lease1Id = randomUUID();
    const lease2Id = randomUUID();

    await run1Seed.db.insert(environments).values({
      id: environmentId,
      name: `Warm Sandbox ${label}`,
      driver: "sandbox",
    });

    const baseExecution = (runId: string, executionWorkspaceId: string): NativeExecutionInput => {
      const candidate = {
        schema: "paperclip.native-execution-input.v5" as const,
        executionMode: "default" as const,
        planningContext: null,
        runtimeContext,
        binding: {
          companyId,
          agentId,
          issueId: run1Seed.issueId,
          runId,
          executionWorkspaceId,
        },
        task: {
          identifier: `WARM-${label}`,
          title: `Warm recovery ${label}`,
          description: null,
          prompt: "Run turn",
          workMode: "standard" as const,
        },
        workspace: {
          cwd: remoteCwd,
          repoUrl: null,
          repoRef: null,
          branchName: null,
        },
        session: {
          normalizedSessionId: sessionId,
          driverKind: "codex_app_server" as const,
          protocolVersion: 1 as const,
          lifecyclePolicy: { mode: "warm" as const, idleTimeoutMs: 60_000 },
        },
        provider: {
          kind: "codex" as const,
          model: null,
          approvalPolicy: "never" as const,
        },
        completionContract: {
          id: contract.id,
          sha256: contract.canonicalSha256,
          schemaVersion: "paperclip.completion-contract.v1" as const,
          contract: { ...contract.contractJson, revision: String(contract.revision) },
        },
        interactionResponses: [],
        credentialBindings: [],
      };
      return parseNativeExecutionInput(candidate);
    };

    const execution1 = baseExecution(run1Seed.runId, randomUUID());
    const run2Id = randomUUID();
    const execution2 = baseExecution(run2Id, execution1.binding.executionWorkspaceId);

    const runner = makeSandboxCommandRunner({
      remoteCwd,
      spawnedPids: trackedPids,
    });
    const makeTarget = (leaseId: string, outcome: "created" | "resumed") => ({
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd,
      environmentId,
      leaseId,
      providerKey: "daytona",
      effectiveCapabilities: { runnerWebSocketIngress: true, reusableLeases: true },
      sandboxLeaseAcquisition: { outcome, providerLeaseId },
      runner,
      getRunnerIngressEndpoint: async ({ port, path }: { leaseId: string; port: number; path: string }) => {
        const endpoint = {
          kind: "ssh_loopback_websocket" as const,
          websocketUrl: `ws://127.0.0.1:${port}${path}`,
          secretHeaders: [],
          generation: "gen-1",
          refresh: async () => endpoint,
          close: async () => undefined,
        };
        return endpoint;
      },
    });

    await run1Seed.db.insert(environmentLeases).values({
      id: lease1Id,
      companyId,
      environmentId,
      issueId: run1Seed.issueId,
      heartbeatRunId: run1Seed.runId,
      provider: "daytona",
      providerLeaseId,
      status: "released",
      metadata: { remoteCwd },
    });

    const lease1Owner = `lease-${run1Seed.runId}`;
    const lease2Owner = `lease-${run2Id}`;
    await run1Seed.db
      .update(nativeRunFinalizations)
      .set({
        controllerBootId: successor.bootId,
        controllerPid: successor.pid,
        controllerProcessStartedAt: successor.processStartedAt,
        controllerGeneration: 1,
        leaseOwner: lease1Owner,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(nativeRunFinalizations.runId, run1Seed.runId));

    const runnerInstanceId = run1Seed.native.runnerInstanceId;
    const sessionDigest = createHash("sha256").update(sessionId).digest("hex");
    const remoteStateDir = posix.join(remoteCwd, ".paperclip-runtime", "paperclip-runner", "sessions", sessionDigest, "runner");

    const logs1: string[] = [];
    let session1: Awaited<ReturnType<Awaited<ReturnType<typeof createRunnerdBackend>>["openSession"]>> | null = null;
    let checkpoint1!: PersistedNativeSession;

    if (options.openViaExecutor) {
      await run1Seed.db
        .update(heartbeatRuns)
        .set({
          runnerInstanceId,
          completionContractId: contract.id,
          completionContractSha256: contract.canonicalSha256,
          runnerProfileJson: {
            nativeExecutionInput: execution1,
            nativeToolContractFingerprint: nativeToolContractFingerprintForTarget("remote", execution1.provider.kind),
          },
        })
        .where(eq(heartbeatRuns.id, run1Seed.runId));
      const result1 = await executePaperclipNativeSession({
        db: run1Seed.db,
        execution: execution1,
        runnerInstanceId,
        leaseOwner: lease1Owner,
        useRunnerd: true,
        runnerIngressAuthorized: true,
        runnerRemoteBinaryPath: defaultCapabilityRunnerdBinary(),
        runnerRemoteCodexPath: codexWrapper,
        runnerExecutionTarget: makeTarget(lease1Id, "created") as never,
        onLog: async (_stream, chunk) => {
          logs1.push(chunk);
        },
      });
      expect(result1.exitCode).toBe(0);
      const closed = await closeIdleWarmNativeSessionsForRestart();
      expect(closed.closed).toBe(1);
    } else {
      const backend1 = await createRunnerdBackend({
        db: run1Seed.db,
        execution: execution1,
        runnerInstanceId,
        runnerIngressAuthorized: true,
        runnerRemoteBinaryPath: defaultCapabilityRunnerdBinary(),
        runnerRemoteCodexPath: codexWrapper,
        controllerPersistence: { bootId: successor.bootId },
        onLog: async (_stream, chunk) => {
          logs1.push(chunk);
        },
        runnerExecutionTarget: makeTarget(lease1Id, "created") as never,
      });

      session1 = await backend1.openSession({
        identity: { companyId, agentId, issueId: run1Seed.issueId, runId: run1Seed.runId, sessionId },
        workingDirectory: remoteCwd,
      });
      await session1.startTurn({
        message: { role: "user", text: "Run turn 1" },
      });
      for await (const event of session1.events()) {
        if (event.eventType === "turn.completed") break;
      }
      checkpoint1 = await session1.snapshot();
      expect(checkpoint1.providerSessionId).toBeTruthy();
    }

    return {
      db: run1Seed.db,
      issueId: run1Seed.issueId,
      companyId,
      agentId,
      successor,
      run1Id: run1Seed.runId,
      run2Id,
      sessionId,
      runnerInstanceId,
      lease1Id,
      lease2Id,
      lease2Owner,
      execution1,
      execution2,
      baseExecution,
      contract,
      environmentId,
      providerLeaseId,
      session1: session1!,
      checkpoint1,
      remoteCwd,
      remoteStateDir,
      codexWrapper,
      makeTarget,
      markRun1Settled: async (opts: { injectUnsettledSemanticInput?: boolean } = {}) => {
        const loadedCheckpoint = await loadNativeRunnerCheckpoint(run1Seed.db, {
          companyId,
          issueId: run1Seed.issueId,
          runId: run1Seed.runId,
        });
        if (!loadedCheckpoint) throw new Error("Missing run1 native runner checkpoint");
        const header = JSON.parse(loadedCheckpoint.records.get("header")!) as {
          state: { identity: Record<string, string> };
        };
        const identity = header.state.identity;
        if (opts.injectUnsettledSemanticInput) {
          const updatedRecords = new Map(loadedCheckpoint.records);
          const cursor = JSON.parse(updatedRecords.get("cursor")!) as {
            ackedSourceSeq: number;
            replayDeliveries: unknown[];
            commandCount: number;
            eventCount: number;
          };
          const nextSeq = cursor.ackedSourceSeq + 1;
          cursor.ackedSourceSeq = nextSeq;
          cursor.eventCount += 1;
          updatedRecords.set("cursor", JSON.stringify(cursor));
          updatedRecords.set(
            `event:${nextSeq}`,
            JSON.stringify({
              sourceSeq: nextSeq,
              sourceEventId: "evt_stale_semantic_1",
              eventType: "semantic_tool.input",
              priority: 0,
              deliveryCount: 1,
              logicalEffectCount: 1,
              envelope: {
                schema: "paperclip.prp.event.v1",
                sourceSeq: nextSeq,
                sourceEventId: "evt_stale_semantic_1",
                eventType: "semantic_tool.input",
                priority: 0,
                sourceInstanceId: identity.runnerInstanceId,
                sourceKind: "runner",
                runId: identity.runId,
                normalizedSessionId: identity.normalizedSessionId,
                turnId: identity.turnId,
                itemId: identity.itemId,
                payload: {
                  schema: "paperclip.prp.event.v1",
                  sourceSeq: nextSeq,
                  sourceEventId: "evt_stale_semantic_1",
                  eventType: "semantic_tool.input",
                  priority: 0,
                  sourceInstanceId: identity.runnerInstanceId,
                  sourceKind: "runner",
                  runId: identity.runId,
                  normalizedSessionId: identity.normalizedSessionId,
                  turnId: identity.turnId,
                  itemId: identity.itemId,
                  payload: {
                    semantic_tool: {
                      schema: "paperclip.prp.semantic_tool.v1",
                      schemaVersion: 1,
                      phase: "input",
                      operationId: "get_task_context",
                      callId: "call_unsettled_run1",
                      correlation: {
                        runId: identity.runId,
                        normalizedSessionId: identity.normalizedSessionId,
                        turnId: identity.turnId,
                        itemId: identity.itemId,
                      },
                      input: {},
                      content: {
                        digest: `sha256:${"0".repeat(64)}`,
                        redactionDisposition: "digest_only",
                        references: [],
                      },
                    },
                  },
                },
              },
            }),
          );
          const decoded = decodeDurablePrpCheckpoint(updatedRecords);
          await run1Seed.db.transaction(async (tx) => {
            await tx.delete(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, run1Seed.runId));
            await insertMigratedNativeRunnerCheckpoint(
              tx,
              { companyId, issueId: run1Seed.issueId, runId: run1Seed.runId },
              decoded,
            );
          });
        }
        if (options.openViaExecutor) {
          await run1Seed.db
            .update(heartbeatRuns)
            .set({
              status: "succeeded",
              finishedAt: new Date(Date.now() - 240_000),
            })
            .where(eq(heartbeatRuns.id, run1Seed.runId));
        } else {
          await run1Seed.db
            .update(heartbeatRuns)
            .set({
              status: "succeeded",
              finishedAt: new Date(Date.now() - 240_000),
              runnerInstanceId,
              runnerProfileJson: {
                nativeExecutionInput: execution1,
                nativeToolContractFingerprint: nativeToolContractFingerprintForTarget("remote", execution1.provider.kind),
                sessionCheckpoint: checkpoint1,
                nativeControllerRecovery: createNativeControllerRecovery(
                  checkpoint1,
                  { configDigest: `sha256:${"0".repeat(64)}`, processConfigDigest: null },
                  { runId: run1Seed.runId, runnerInstanceId, normalizedSessionId: sessionId },
                ),
              },
            })
            .where(eq(heartbeatRuns.id, run1Seed.runId));
        }
        const [existingResult1] = await run1Seed.db
          .select({ id: nativeRunResults.id })
          .from(nativeRunResults)
          .where(eq(nativeRunResults.runId, run1Seed.runId))
          .limit(1);
        const resultId = existingResult1?.id ?? randomUUID();
        if (!existingResult1) {
          await run1Seed.db.insert(nativeRunResults).values({
            id: resultId,
            companyId,
            issueId: run1Seed.issueId,
            runId: run1Seed.runId,
            completionContractId: contract.id,
            serverFingerprint: `fp-${run1Seed.runId}`,
            schemaStatus: "accepted",
            resultJson: (checkpoint1 as unknown as Record<string, unknown>)?.semanticResult as Record<string, unknown> ?? {},
            canonicalSha256: "0".repeat(64),
          });
        }
        await run1Seed.db
          .update(nativeRunFinalizations)
          .set({
            phase: "committed",
            resultId,
            leaseOwner: null,
            leaseExpiresAt: null,
          })
          .where(eq(nativeRunFinalizations.runId, run1Seed.runId));
        await run1Seed.db.insert(heartbeatRuns).values({
          id: run2Id,
          companyId,
          agentId,
          status: "running",
          runtimeMode: "native",
          nativeIssueId: run1Seed.issueId,
          nativeSessionId: sessionId,
          runnerInstanceId,
          completionContractId: contract.id,
          completionContractSha256: contract.canonicalSha256,
          runnerProfileJson: {
            nativeExecutionInput: execution2,
            nativeToolContractFingerprint: nativeToolContractFingerprintForTarget("remote", execution2.provider.kind),
          },
          invocationSource: "assignment",
          triggerDetail: "system",
          contextSnapshot: { issueId: run1Seed.issueId },
          createdAt: new Date(Date.now() + 100),
        });
        await run1Seed.db.insert(environmentLeases).values({
          id: lease2Id,
          companyId,
          environmentId,
          issueId: run1Seed.issueId,
          heartbeatRunId: run2Id,
          provider: "daytona",
          providerLeaseId,
          status: "active",
          metadata: { remoteCwd },
        });
        await run1Seed.db
          .update(issues)
          .set({ executionRunId: run2Id })
          .where(eq(issues.id, run1Seed.issueId));
        await run1Seed.db.insert(nativeRunFinalizations).values({
          runId: run2Id,
          companyId,
          issueId: run1Seed.issueId,
          phase: "observed",
          controllerBootId: successor.bootId,
          controllerPid: successor.pid,
          controllerProcessStartedAt: successor.processStartedAt,
          controllerGeneration: 1,
          leaseOwner: lease2Owner,
          leaseExpiresAt: new Date(Date.now() + 60_000),
        });
        return identity;
      },
    };
  }

  realProcessIt(
    "does not revoke tool authority epoch when relaunching a settled exited warm runner whose predecessor control-plane has an unsettled semantic_tool.input, and refuses source attachment with NativeRunnerSourceReconciliationRequiredError",
    async () => {
      const f = await setupWarmSandboxRuns("settled-unsettled-tool");
      await f.session1.close({ reason: "warm suspend before follow-up" });
      const identity = await f.markRun1Settled({ injectUnsettledSemanticInput: true });

      const runnerState = JSON.parse(await readFile(join(f.remoteStateDir, "runner-state.json"), "utf8")) as Record<string, unknown>;
      expect(runnerState.lifecycle).toBe("suspended");

      const logs2: string[] = [];
      const backend2 = await createRunnerdBackend({
        db: f.db,
        execution: f.execution2,
        runnerInstanceId: f.runnerInstanceId,
        runnerIngressAuthorized: true,
        runnerRemoteBinaryPath: defaultCapabilityRunnerdBinary(),
        runnerRemoteCodexPath: f.codexWrapper,
        controllerPersistence: { bootId: f.successor.bootId },
        onLog: async (_stream, chunk) => {
          logs2.push(chunk);
        },
        remoteWarmRecovery: {
          identity: identity as never,
          reuseProcess: true,
          previousExecution: f.execution1,
          checkpoint: f.checkpoint1,
          remote: { providerLeaseId: f.makeTarget(f.lease2Id, "resumed").sandboxLeaseAcquisition.providerLeaseId, remoteCwd: f.remoteCwd },
          revalidate: async () => undefined,
        },
        runnerExecutionTarget: f.makeTarget(f.lease2Id, "resumed") as never,
      });

      const recovered = await backend2.recoverSession!(f.checkpoint1, {
        signal: new AbortController().signal,
      });
      expect(logs2.join("")).not.toContain("native_tool_authority_epoch_revoked");
      expect(recovered.recovered).toBe(true);
      expect(recovered.session).toBeDefined();

      try {
        let attachError: unknown = null;
        try {
          await recovered.session!.attachRun!({
            identity: {
              companyId: f.companyId,
              agentId: f.agentId,
              issueId: f.issueId,
              runId: f.run2Id,
              sessionId: f.sessionId,
            },
          });
        } catch (error) {
          attachError = error;
        }
        expect(attachError).toBeInstanceOf(NativeRunnerSourceReconciliationRequiredError);
        expect(nativeSessionFailureSourceCode(attachError)).toBe(NATIVE_PROVIDER_SIDE_EFFECT_PENDING);
      } finally {
        await recovered.session!.close({ reason: "test cleanup" }).catch(() => undefined);
      }
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  );

  realProcessIt(
    "relaunches a settled exited warm runner and completes a follow-up turn with semantic tool calls under the new run authority",
    async () => {
      const f = await setupWarmSandboxRuns("settled-clean-followup", {
        emitToolCall: true,
        completeAfterToolCall: true,
      });
      await f.session1.close({ reason: "warm suspend before follow-up" });
      const identity = await f.markRun1Settled();

      const logs2: string[] = [];
      const backend2 = await createRunnerdBackend({
        db: f.db,
        execution: f.execution2,
        runnerInstanceId: f.runnerInstanceId,
        runnerIngressAuthorized: true,
        runnerRemoteBinaryPath: defaultCapabilityRunnerdBinary(),
        runnerRemoteCodexPath: f.codexWrapper,
        controllerPersistence: { bootId: f.successor.bootId },
        onLog: async (_stream, chunk) => {
          logs2.push(chunk);
        },
        remoteWarmRecovery: {
          identity: identity as never,
          reuseProcess: true,
          previousExecution: f.execution1,
          checkpoint: f.checkpoint1,
          remote: { providerLeaseId: f.makeTarget(f.lease2Id, "resumed").sandboxLeaseAcquisition.providerLeaseId, remoteCwd: f.remoteCwd },
          revalidate: async () => undefined,
        },
        runnerExecutionTarget: f.makeTarget(f.lease2Id, "resumed") as never,
      });

      const recovered = await backend2.recoverSession!(f.checkpoint1, {
        signal: new AbortController().signal,
      });
      expect(logs2.join("")).not.toContain("native_tool_authority_epoch_revoked");
      expect(recovered.recovered).toBe(true);
      expect(recovered.session).toBeDefined();

      try {
        await recovered.session!.attachRun!({
          identity: {
            companyId: f.companyId,
            agentId: f.agentId,
            issueId: f.issueId,
            runId: f.run2Id,
            sessionId: f.sessionId,
          },
        });
        await recovered.session!.startTurn({
          message: { role: "user", text: "Run turn 2 after settled warm relaunch" },
        });
        let sawTurnCompleted = false;
        for await (const event of recovered.session!.events()) {
          if (event.eventType === "turn.completed" && event.runId === f.run2Id) {
            sawTurnCompleted = true;
            break;
          }
        }
        expect(sawTurnCompleted).toBe(true);
      } finally {
        await recovered.session!.close({ reason: "test cleanup" }).catch(() => undefined);
      }
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  );

  realProcessIt(
    "updates authorityRunId dynamically when reusing a live warm session across consecutive follow-up runs",
    async () => {
      const f = await setupWarmSandboxRuns("live-warm-multi-run-reuse", {
        emitToolCall: true,
        completeAfterToolCall: true,
        openViaExecutor: true,
      });
      await f.markRun1Settled();

      const logs: string[] = [];
      try {
        const result2 = await executePaperclipNativeSession({
          db: f.db,
          execution: f.execution2,
          runnerInstanceId: f.runnerInstanceId,
          leaseOwner: f.lease2Owner,
          useRunnerd: true,
          runnerIngressAuthorized: true,
          runnerRemoteBinaryPath: defaultCapabilityRunnerdBinary(),
          runnerRemoteCodexPath: f.codexWrapper,
          runnerExecutionTarget: f.makeTarget(f.lease2Id, "resumed") as never,
          onLog: async (_stream, chunk) => {
            logs.push(chunk);
          },
        });
        expect(result2.exitCode).toBe(0);
        expect(logs.join("")).not.toContain("native_tool_authority_epoch_revoked");

        // Mark run2 settled in DB while keeping the live warm session cached in warmNativeSessions,
        // then run run3 on the same live warm session to verify authorityRunId advances dynamically.
        const [existingResult2] = await f.db
          .select({ id: nativeRunResults.id })
          .from(nativeRunResults)
          .where(eq(nativeRunResults.runId, f.run2Id))
          .limit(1);
        const result2RowId = existingResult2?.id ?? randomUUID();
        if (!existingResult2) {
          await f.db.insert(nativeRunResults).values({
            id: result2RowId,
            companyId: f.companyId,
            issueId: f.issueId,
            runId: f.run2Id,
            completionContractId: f.contract.id,
            serverFingerprint: `fp-${f.run2Id}`,
            schemaStatus: "accepted",
            resultJson: result2.resultJson ?? {},
            canonicalSha256: "0".repeat(64),
          });
        }
        await f.db
          .update(heartbeatRuns)
          .set({ status: "succeeded", finishedAt: new Date() })
          .where(eq(heartbeatRuns.id, f.run2Id));
        await f.db
          .update(nativeRunFinalizations)
          .set({ phase: "committed", resultId: result2RowId, leaseOwner: null, leaseExpiresAt: null })
          .where(eq(nativeRunFinalizations.runId, f.run2Id));

        const run3Id = randomUUID();
        const lease3Id = randomUUID();
        const execution3 = f.baseExecution(run3Id, f.execution2.binding.executionWorkspaceId);
        await f.db.insert(heartbeatRuns).values({
          id: run3Id,
          companyId: f.companyId,
          agentId: f.agentId,
          status: "running",
          runtimeMode: "native",
          nativeIssueId: f.issueId,
          nativeSessionId: f.sessionId,
          runnerInstanceId: f.runnerInstanceId,
          completionContractId: f.contract.id,
          completionContractSha256: f.contract.canonicalSha256,
          runnerProfileJson: {
            nativeExecutionInput: execution3,
            nativeToolContractFingerprint: nativeToolContractFingerprintForTarget("remote", execution3.provider.kind),
          },
          invocationSource: "assignment",
          triggerDetail: "system",
          contextSnapshot: { issueId: f.issueId },
          createdAt: new Date(Date.now() + 200),
        });
        await f.db.insert(environmentLeases).values({
          id: lease3Id,
          companyId: f.companyId,
          environmentId: f.environmentId,
          issueId: f.issueId,
          heartbeatRunId: run3Id,
          provider: "daytona",
          providerLeaseId: f.providerLeaseId,
          status: "active",
          metadata: { remoteCwd: f.remoteCwd },
        });
        await f.db
          .update(issues)
          .set({ executionRunId: run3Id })
          .where(eq(issues.id, f.issueId));
        await f.db.insert(nativeRunFinalizations).values({
          runId: run3Id,
          companyId: f.companyId,
          issueId: f.issueId,
          phase: "observed",
          controllerBootId: f.successor.bootId,
          controllerPid: f.successor.pid,
          controllerProcessStartedAt: f.successor.processStartedAt,
          controllerGeneration: 1,
          leaseOwner: `lease-${run3Id}`,
          leaseExpiresAt: new Date(Date.now() + 60_000),
        });

        const result3 = await executePaperclipNativeSession({
          db: f.db,
          execution: execution3,
          runnerInstanceId: f.runnerInstanceId,
          leaseOwner: `lease-${run3Id}`,
          useRunnerd: true,
          runnerIngressAuthorized: true,
          runnerRemoteBinaryPath: defaultCapabilityRunnerdBinary(),
          runnerRemoteCodexPath: f.codexWrapper,
          runnerExecutionTarget: f.makeTarget(lease3Id, "resumed") as never,
          onLog: async (_stream, chunk) => {
            logs.push(chunk);
          },
        });
        expect(result3.exitCode).toBe(0);
        expect(logs.join("")).not.toContain("native_runner_source_attachment_pending");
        expect(logs.join("")).not.toContain("native_tool_authority_epoch_revoked");
      } finally {
        await closeIdleWarmNativeSessionsForRestart().catch(() => undefined);
      }
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  );
});
