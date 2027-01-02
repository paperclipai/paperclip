import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import {
  agents,
  companies,
  createDb,
  environmentLeases,
  environments,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  nativeRunnerCheckpoints,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { describeEmbeddedPostgres } from "../../__tests__/helpers/native-restart.js";
import {
  captureLegacyDurablePrpCheckpoint,
  DurablePrpControlPlane,
  parseNativeExecutionInput,
  type NativeExecutionInput,
} from "../../vendor/paperclip-runner/index.js";
import { registerLocalRuntimeApiServer } from "../../runtime-api.js";
import { PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED } from "../native-process-start-events.js";
import { ensureNativeCompletionContract } from "./completion-contracts.js";
import * as harnessStorage from "./native-harness-backup-storage.js";
import * as nativeControllerRecovery from "./native-controller-recovery.js";
import { insertMigratedNativeRunnerCheckpoint } from "./native-runner-checkpoint.js";
import { NATIVE_PREPARATION_FENCING_VERSION } from "./native-active-runs.js";
import { nativeToolContractFingerprintForTarget } from "./native-session-resume.js";
import {
  buildNativeHarnessBackupManifest,
  createRunnerdBackend,
  migrateRunnerdStateRootForExecution,
  nativeProviderRecoveryEvidence,
  nativeSessionFailureSourceCode,
  resolveNativeHarnessPersistenceProfile,
  scopedRunnerdStateRoot,
} from "./native-session-executor.js";
import { canonicalNativeRuntimeContextDigest } from "../../vendor/paperclip-runner/index.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";

type FailureShape =
  | "overlap_empty"
  | "pending_run_attach"
  | "connected"
  | "committed_events"
  | "used_ticket"
  | "turn_start_command"
  | "live_runner_state"
  | "plugin_receipt"
  | "db_identity_recorded"
  | "db_source_event";

describeEmbeddedPostgres("same-run retry of continuation whose inherited runner never launched", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const roots: string[] = [];

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("native-unconnected-continuation-");
    db = createDb(database.connectionString);
  }, 90_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const root of roots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function setupContinuationRetry(options: {
    target: "remote_sandbox" | "local" | "plugin_task";
    shape: FailureShape;
    withDiskEpoch?: boolean;
    withDbOwnCheckpoint?: boolean;
    restartClaim?: "none" | "bootstrap_incomplete";
    withInstructionsBundle?: boolean;
    lifecycleMode?: "per_turn" | "warm";
  }) {
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "61".repeat(32));
    const base = await realpath(await mkdtemp(join(tmpdir(), "native-unconnected-cont-")));
    roots.push(base);
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(base, "state"));

    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const sessionId = randomUUID();
    const priorRunId = randomUUID();
    const currentRunId = randomUUID();
    const runnerInstanceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const environmentId = randomUUID();
    const leaseId = `lease-${sessionId}`;
    const leaseOwner = `worker-${randomUUID()}`;

    await db.insert(companies).values({ id: companyId, name: "Continuation Retry", issuePrefix: `C${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker" });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Continue without re-quarantine",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: `Sandbox-${environmentId}`,
      driver: "sandbox",
      status: "active",
      config: { provider: "daytona" },
    });
    const completion = await ensureNativeCompletionContract({
      db,
      companyId,
      issue: { id: issueId, title: "Continue without re-quarantine", description: null },
      actorId: agentId,
    });

    let runtimeContext = nativeRuntimeContextFixture();
    if (options.withInstructionsBundle) {
      const bundleRoot = join(base, "instructions");
      await mkdir(bundleRoot, { recursive: true, mode: 0o700 });
      const content = Buffer.from("# Agent Instructions\n", "utf8");
      await writeFile(join(bundleRoot, "AGENTS.md"), content);
      const contentHash = createHash("sha256").update(content).digest("hex");
      const bundleDigest = createHash("sha256")
        .update(JSON.stringify([{ path: "AGENTS.md", sha256: contentHash, mode: 0o444, size: content.byteLength }]))
        .digest("hex");
      const contextWithoutDigest = {
        ...runtimeContext,
        instructions: {
          entryPath: "AGENTS.md",
          bundle: {
            ...runtimeContext.instructions.bundle,
            digest: bundleDigest,
            manifestDigest: bundleDigest,
            rootPath: bundleRoot,
            totalBytes: content.byteLength,
          },
        },
      };
      const { aggregateDigest: _omit, ...rest } = contextWithoutDigest;
      runtimeContext = { ...rest, aggregateDigest: canonicalNativeRuntimeContextDigest(rest) };
    }
    const executionFor = (runId: string): NativeExecutionInput =>
      parseNativeExecutionInput({
        schema: "paperclip.native-execution-input.v3",
        executionMode: "default",
        planningContext: null,
        binding: { companyId, agentId, issueId, runId, executionWorkspaceId },
        provider: { kind: "codex", model: null },
        task: { identifier: "C-1", title: "Continue", description: null, prompt: "Continue", workMode: "standard" },
        workspace: { cwd: "/workspace", repoUrl: null, repoRef: null, branchName: null },
        session: {
          normalizedSessionId: sessionId,
          driverKind: "codex_app_server",
          protocolVersion: 1,
          lifecyclePolicy: {
            mode: options.lifecycleMode ?? "per_turn",
            idleTimeoutMs: options.lifecycleMode === "warm" ? 60_000 : null,
          },
        },
        completionContract: {
          id: completion.row.id,
          sha256: completion.row.canonicalSha256,
          schemaVersion: completion.row.schemaVersion,
          contract: completion.contract,
        },
        runtimeContext,
        interactionResponses: [],
        credentialBindings: [],
      });

    const identityFor = (runId: string) => ({
      runnerInstanceId,
      environmentLeaseId: leaseId,
      runId,
      normalizedSessionId: sessionId,
      turnId: `turn-${runId}`,
      itemId: `item-${runId}`,
    });

    const artifact = { version: "0.3.0", digest: `sha256:${"a".repeat(64)}` };
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };

    // Build settled predecessor state P.
    const priorTmp = await mkdtemp(join(tmpdir(), "prior-cp-"));
    roots.push(priorTmp);
    const priorCore = new DurablePrpControlPlane({
      stateDirectory: priorTmp,
      identity: identityFor(priorRunId),
      expectedRunnerVersion: artifact.version,
      expectedRunnerDigest: artifact.digest,
    });
    priorCore.persistRunAttachTemplate(template);
    priorCore.queueCommand("run.prepare", template);
    priorCore.queueCommand("session.open", { reuse: "same_session" });
    priorCore.queueCommand("turn.start");
    priorCore.queueCommand("runner.suspend");
    for (const command of priorCore.store.state.commands) {
      Object.assign(command, { status: "completed", result: { status: "completed" } });
    }
    const priorBytes = JSON.stringify(priorCore.store.state);
    await priorCore.stop();
    const priorCheckpoint = captureLegacyDurablePrpCheckpoint(priorBytes, identityFor(priorRunId), artifact);

    // Build rotated current run R state (as Attempt 1 left it after rotateAuthorityEpoch).
    const curTmp = await mkdtemp(join(tmpdir(), "cur-cp-"));
    roots.push(curTmp);
    const curCore = new DurablePrpControlPlane({
      stateDirectory: curTmp,
      identity: identityFor(currentRunId),
      expectedRunnerVersion: artifact.version,
      expectedRunnerDigest: artifact.digest,
    });
    if (options.shape === "pending_run_attach") {
      curCore.persistRunAttachTemplate(template);
      curCore.queueCommand("run.attach", template);
    } else if (options.shape === "turn_start_command") {
      curCore.persistRunAttachTemplate(template);
      curCore.queueCommand("run.attach", template);
      curCore.queueCommand("turn.start", {});
    } else if (options.shape !== "overlap_empty") {
      curCore.persistRunAttachTemplate(template);
      curCore.queueCommand("run.attach", template);
    }
    curCore.issueBootstrapTicket(60_000);
    const curState = JSON.parse(JSON.stringify(curCore.store.state));
    await curCore.stop();

    if (options.shape === "connected") curState.connectionCount = 1;
    if (options.shape === "used_ticket") {
      const firstTicket = Object.values(curState.tickets)[0] as { usedAt: unknown };
      firstTicket.usedAt = Date.now();
    }
    const curCheckpoint = captureLegacyDurablePrpCheckpoint(JSON.stringify(curState), identityFor(currentRunId), artifact);
    if (options.shape === "committed_events") {
      curState.committedEvents = [{ sourceEventId: "evt-1", seq: 1, runId: currentRunId, eventType: "turn.started" }];
    }
    const curBytes = JSON.stringify(curState);

    const snapshot = (runId: string) => ({
      backendKind: "runner",
      driverKind: "codex_app_server",
      sessionId: "provider-thread",
      providerSessionId: "provider-thread",
      cursor: "2",
      activeTurnId: null,
      terminal: null,
      pendingRuntimeRequests: [],
      goal: null,
      identity: { companyId, agentId, issueId, runId, sessionId },
    });

    const at = (minute: number) => new Date(Date.now() - (60 - minute) * 60_000);
    const targetKind = options.target === "local" ? "local" : "remote";
    const priorRecovery = nativeControllerRecovery.createNativeControllerRecovery(
      snapshot(priorRunId) as never,
      { configDigest: `sha256:${"b".repeat(64)}`, processConfigDigest: null },
      { runId: priorRunId, runnerInstanceId, normalizedSessionId: sessionId },
    );

    await db.insert(heartbeatRuns).values({
      id: priorRunId,
      companyId,
      agentId,
      nativeIssueId: issueId,
      nativeSessionId: sessionId,
      runnerInstanceId,
      runtimeMode: "native",
      status: "succeeded",
      createdAt: at(0),
      finishedAt: at(5),
      completionContractId: completion.row.id,
      completionContractSha256: completion.row.canonicalSha256,
      runnerProfileJson: {
        nativeToolContractFingerprint: nativeToolContractFingerprintForTarget(targetKind, "codex"),
        nativeExecutionInput: executionFor(priorRunId),
        sessionCheckpoint: snapshot(priorRunId),
        nativeControllerRecovery: priorRecovery,
      },
    });
    const [priorResult] = await db
      .insert(nativeRunResults)
      .values({
        companyId,
        issueId,
        runId: priorRunId,
        completionContractId: completion.row.id,
        serverFingerprint: "fixture",
        schemaStatus: "accepted",
        resultJson: {},
        canonicalSha256: "a".repeat(64),
      })
      .returning();
    await db.insert(nativeRunFinalizations).values({
      companyId,
      issueId,
      runId: priorRunId,
      phase: "committed",
      resultId: priorResult!.id,
    });
    await db.transaction((tx) =>
      insertMigratedNativeRunnerCheckpoint(tx, { companyId, issueId, runId: priorRunId }, priorCheckpoint),
    );

    // Current continuation run R: Attempt 1 retired inherited runner identity, Attempt 2 now runs.
    const currentExec = executionFor(currentRunId);
    await db.insert(heartbeatRuns).values({
      id: currentRunId,
      companyId,
      agentId,
      nativeIssueId: issueId,
      nativeSessionId: sessionId,
      runnerInstanceId,
      runtimeMode: "native",
      status: "running",
      createdAt: at(20),
      completionContractId: completion.row.id,
      completionContractSha256: completion.row.canonicalSha256,
      runnerProfileJson: {
        nativeExecutionInput: currentExec,
        sessionCheckpoint: snapshot(priorRunId),
        nativeInheritedRunnerRetirement: {
          schema: "paperclip.native-inherited-runner-retirement.v1",
          predecessorRunId: priorRunId,
          ...(options.target !== "local"
            ? { retainedSandbox: { leaseId, providerLeaseId: `sandbox-${leaseId}`, remoteCwd: "/workspace" } }
            : {}),
        },
      },
    });
    await db.insert(nativeRunFinalizations).values({
      companyId,
      issueId,
      runId: currentRunId,
      phase: "observed",
      attempt: 2,
      leaseOwner,
      leaseExpiresAt: new Date(Date.now() + 120_000),
    });
    if (options.target !== "local") {
      await db.insert(environmentLeases).values({
        companyId,
        issueId,
        heartbeatRunId: currentRunId,
        provider: "daytona",
        providerLeaseId: `sandbox-${leaseId}`,
        status: "active",
      });
    }
    await db.insert(heartbeatRunEvents).values({
      companyId,
      runId: currentRunId,
      agentId,
      seq: 0,
      eventType: PROCESS_START_REQUESTED,
      stream: "system",
      level: "info",
    });
    if (options.shape === "db_identity_recorded") {
      await db.insert(heartbeatRunEvents).values({
        companyId,
        runId: currentRunId,
        agentId,
        seq: 1,
        eventType: PROCESS_IDENTITY_RECORDED,
        stream: "system",
        level: "info",
      });
    } else if (options.shape === "db_source_event") {
      await db.insert(heartbeatRunEvents).values({
        companyId,
        runId: currentRunId,
        agentId,
        seq: 1,
        sourceEventId: "runner-evt-1",
        eventType: "turn.started",
        stream: "system",
        level: "info",
      });
    }
    if (options.withDbOwnCheckpoint ?? true) {
      await db.transaction((tx) =>
        insertMigratedNativeRunnerCheckpoint(tx, { companyId, issueId, runId: currentRunId }, curCheckpoint),
      );
    }

    const root = scopedRunnerdStateRoot(currentExec);
    await mkdir(join(root, "control-plane"), { recursive: true, mode: 0o700 });
    await writeFile(join(root, "control-plane/control-plane-state.json"), curBytes, { mode: 0o600 });

    const priorDigest = createHash("sha256").update(JSON.stringify(identityFor(priorRunId))).digest("hex").slice(0, 24);
    const epochDir = join(root, "authority-epochs", `epoch-${priorDigest}`);
    if (options.withDiskEpoch ?? true) {
      await mkdir(join(epochDir, "control-plane"), { recursive: true, mode: 0o700 });
      await writeFile(join(epochDir, "control-plane/control-plane-state.json"), priorBytes, { mode: 0o600 });
      if (options.target === "local") {
        await writeFile(
          join(epochDir, "runner-state.json"),
          JSON.stringify({ schema: "paperclip.runner.durable.state.v1", ...identityFor(priorRunId), lifecycle: "suspended" }),
          { mode: 0o600 },
        );
        await mkdir(join(root, "runner"), { recursive: true, mode: 0o700 });
        await writeFile(
          join(root, "runner/codex-provider-state.json"),
          JSON.stringify({ schema: "paperclip.runner.codex-provider-state.v1", lifecycle: "prepared", threadId: "provider-thread" }),
          { mode: 0o600 },
        );
      }
    }
    if (options.target === "remote_sandbox") {
      const backupRoot = join(root, "failover-backups", "current");
      for (const directory of resolveNativeHarnessPersistenceProfile(currentExec).directories) {
        await mkdir(join(backupRoot, directory.name), { recursive: true, mode: 0o700 });
      }
      await writeFile(
        join(backupRoot, "runner/runner-state.json"),
        JSON.stringify({ schema: "paperclip.runner.durable.state.v1", ...identityFor(priorRunId), lifecycle: "suspended" }),
        { mode: 0o600 },
      );
      await writeFile(
        join(backupRoot, "runner/codex-provider-state.json"),
        JSON.stringify({
          schema: "paperclip.runner.codex-provider-state.v1",
          lifecycle: "prepared",
          threadId: "provider-thread",
          providerSessionId: "provider-thread",
          activeProviderTurnId: null,
          config: { provider: "codex", driver: "codex_app_server" },
        }),
        { mode: 0o600 },
      );
      await writeFile(
        join(backupRoot, "manifest.json"),
        JSON.stringify(
          buildNativeHarnessBackupManifest({
            backupRoot,
            execution: currentExec,
            runnerInstanceId,
            sourceProviderLeaseId: `sandbox-${leaseId}`,
            providerSessionIdentity: {
              providerSessionId: "provider-thread",
              providerBackendSessionId: null,
              providerSessionIdentity: null,
            },
          }),
        ),
        { mode: 0o600 },
      );
    } else if (options.target === "plugin_task" && options.shape !== "plugin_receipt") {
      await writeFile(
        join(root, "plugin-runner-state.json"),
        JSON.stringify({ schema: "paperclip.runner.durable.state.v1", ...identityFor(priorRunId), lifecycle: "suspended" }),
        { mode: 0o600 },
      );
    }

    if (options.shape === "live_runner_state") {
      await mkdir(join(root, "runner"), { recursive: true, mode: 0o700 });
      await writeFile(
        join(root, "runner/runner-state.json"),
        JSON.stringify({ schema: "paperclip.runner.durable.state.v1", ...identityFor(currentRunId), lifecycle: "booting" }),
        { mode: 0o600 },
      );
    } else if (options.shape === "plugin_receipt") {
      await writeFile(
        join(root, "plugin-runner-state.json"),
        JSON.stringify({ schema: "paperclip.runner.durable.state.v1", ...identityFor(currentRunId), lifecycle: "booting" }),
        { mode: 0o600 },
      );
    }

    const remoteRunnerExec = vi.fn(async () => ({ exitCode: 1, timedOut: false, stdout: "", stderr: "" }));
    const runnerTask = vi.fn(async () => ({ kind: "error", message: "plugin_task_no_state_for_unlaunched_run" }));
    const runnerExecutionTarget =
      options.target === "local"
        ? ({ kind: "local" } as const)
        : options.target === "plugin_task"
          ? ({
              kind: "remote",
              transport: "sandbox",
              remoteCwd: "/workspace",
              environmentId,
              leaseId,
              providerKey: "daytona",
              reusableLeaseConfigured: true,
              runner: { execute: remoteRunnerExec },
              runnerTask,
              sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: `sandbox-${leaseId}` },
            } as const)
          : ({
              kind: "remote",
              transport: "sandbox",
              remoteCwd: "/workspace",
              environmentId,
              leaseId,
              providerKey: "daytona",
              reusableLeaseConfigured: true,
              runner: { execute: remoteRunnerExec },
              sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: `sandbox-${leaseId}` },
            } as const);

    const restartRecovery =
      options.restartClaim === "bootstrap_incomplete"
        ? ({
            kind: "bootstrap_incomplete",
            runId: currentRunId,
            leaseOwner,
            controllerGeneration: 2,
            providerAttempt: 1,
            restartKind: "hard",
            recoveryRequestId: null,
          } as const)
        : undefined;

    const migrate = () =>
      migrateRunnerdStateRootForExecution({
        db,
        execution: currentExec,
        allowVerifiedBackup: options.target !== "local",
        allowLocalRecovery: options.target === "local",
        bootstrapRetryLeaseOwner: leaseOwner,
        restartRecovery,
        runnerExecutionTarget: runnerExecutionTarget as never,
      });

    const ownerOnDisk = async () =>
      JSON.parse(await readFile(join(root, "control-plane/control-plane-state.json"), "utf8")).identity.runId;

    return {
      companyId,
      agentId,
      issueId,
      sessionId,
      priorRunId,
      currentRunId,
      runnerInstanceId,
      environmentId,
      leaseId,
      leaseOwner,
      priorDigest,
      root,
      epochDir,
      currentExec,
      runnerTask,
      migrate,
      ownerOnDisk,
      remoteRunnerExec,
      identityFor,
      priorCheckpoint,
      priorBytes,
    };
  }

  it.each(["overlap_empty", "pending_run_attach"] as const)(
    "rolls back unconnected Attempt 1 continuation rotation on remote sandbox retry (%s)",
    async (shape) => {
      const f = await setupContinuationRetry({ target: "remote_sandbox", shape });
      await expect(f.migrate()).resolves.toMatchObject({ priorOwnerRetired: false });
      expect(await f.ownerOnDisk()).toBe(f.priorRunId);
      expect(existsSync(join(f.epochDir, "control-plane/control-plane-state.json"))).toBe(true);
      expect(existsSync(join(f.root, "continuity-breaks"))).toBe(true);
    },
  );

  it("rolls back unconnected continuation rotation on local retry and preserves runner-state.json for predecessor", async () => {
    const f = await setupContinuationRetry({ target: "local", shape: "pending_run_attach" });
    await expect(f.migrate()).resolves.toMatchObject({ priorOwnerRetired: false });
    expect(await f.ownerOnDisk()).toBe(f.priorRunId);
    expect(existsSync(join(f.root, "runner/runner-state.json"))).toBe(true);
    expect(existsSync(f.epochDir)).toBe(false);
  });

  it("rolls back unconnected continuation rotation on remote plugin_task without reading runnerTask for unlaunched run", async () => {
    const f = await setupContinuationRetry({ target: "plugin_task", shape: "overlap_empty" });
    await expect(f.migrate()).resolves.toMatchObject({ priorOwnerRetired: false });
    expect(await f.ownerOnDisk()).toBe(f.priorRunId);
    expect(f.runnerTask).not.toHaveBeenCalled();
  });

  it("rolls back via controller recovery DB snapshot when epoch archive is missing on disk after bootstrap_incomplete", async () => {
    const f = await setupContinuationRetry({
      target: "remote_sandbox",
      shape: "overlap_empty",
      withDiskEpoch: false,
      restartClaim: "bootstrap_incomplete",
    });
    await expect(f.migrate()).resolves.toMatchObject({ priorOwnerRetired: false });
    expect(await f.ownerOnDisk()).toBe(f.priorRunId);
  });

  it.each([
    "connected",
    "committed_events",
    "used_ticket",
    "turn_start_command",
    "live_runner_state",
    "plugin_receipt",
    "db_identity_recorded",
    "db_source_event",
  ] as const)("fails closed with authority_indeterminate when state is not provably unconnected (%s)", async (shape) => {
    const f = await setupContinuationRetry({ target: "remote_sandbox", shape });
    await expect(f.migrate()).rejects.toThrow(/runner_state_identity_mismatch: authority_indeterminate/);
    const quarantines = readdir(join(f.root, ".."));
    expect((await quarantines).some((name) => name.startsWith("quarantine"))).toBe(true);
  });

  it("host_preparation inspectRemoteHarnessState finds archived predecessor runner-state.json when controller epoch archive is absent on resumed sandbox", async () => {
    const f = await setupContinuationRetry({
      target: "remote_sandbox",
      shape: "overlap_empty",
      withDiskEpoch: false,
      withInstructionsBundle: true,
    });
    const priorRunnerState = {
      schema: "paperclip.runner.durable.state.v1",
      ...f.identityFor(f.priorRunId),
      lifecycle: "suspended",
      outbox: [],
    };
    const priorProviderState = {
      schema: "paperclip.runner.codex-provider-state.v1",
      lifecycle: "prepared",
      threadId: "provider-thread",
      providerSessionId: null,
      activeProviderTurnId: null,
      config: { provider: "codex", driver: "codex_app_server" },
    };
    const remoteCmds: string[] = [];
    const remoteRunner = {
      execute: vi.fn(async (req: { command: string; args: string[] }) => {
        const script = [req.command, ...(req.args ?? [])].join(" ");
        remoteCmds.push(script);
        if (script.includes("uname -s")) {
          const osName = process.platform === "darwin" ? "Darwin" : "Linux";
          const archName = process.arch === "arm64" ? "arm64" : "x86_64";
          return { exitCode: 0, timedOut: false, stdout: `${osName}\n${archName}\n`, stderr: "" };
        }
        if (script.includes("--build-metadata")) {
          return {
            exitCode: 0,
            timedOut: false,
            stderr: "",
            stdout: JSON.stringify({
              schema: "paperclip-runner/runnerd-build-metadata/v1",
              binaryName: "paperclip-runnerd",
              packageName: "@paperclipai/paperclip-runner",
              binaryContractVersion: 2,
              durableSessionCapabilities: ["unlimited_runtime", "connection_lease_renewal"],
              prpTransportModes: ["dial_ws_loopback", "dial_wss", "listen_ws"],
            }),
          };
        }
        if (script.includes("--version")) {
          return { exitCode: 0, timedOut: false, stdout: "codex-cli 0.177.4", stderr: "" };
        }
        // Simulate live runner-state.json absent (moved in Attempt 1), while archived epoch-<P>/runner-state.json exists.
        if (script.includes(`authority-epochs/epoch-${f.priorDigest}/runner-state.json`)) {
          return {
            exitCode: 0,
            timedOut: false,
            stdout: Buffer.from(JSON.stringify(priorRunnerState)).toString("base64"),
            stderr: "",
          };
        }
        if (script.includes("runner-state.json") && !script.includes("authority-epochs")) {
          return { exitCode: 1, timedOut: false, stdout: "", stderr: "" };
        }
        if (script.includes("codex-provider-state.json")) {
          return { exitCode: 0, timedOut: false, stdout: Buffer.from(JSON.stringify(priorProviderState)).toString("base64"), stderr: "" };
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }),
    };
    const apiServer = createServer((_req, res) => { res.statusCode = 404; res.end(); });
    await new Promise<void>((resolveListen) => apiServer.listen(0, "127.0.0.1", () => resolveListen()));
    registerLocalRuntimeApiServer(apiServer);
    try {
      // Restore canonical predecessor bytes onto controller disk (without local epoch-<P>) and bind prior lease.
      await db.insert(environmentLeases).values({
        companyId: f.companyId,
        issueId: f.issueId,
        heartbeatRunId: f.priorRunId,
        environmentId: f.environmentId,
        provider: "daytona",
        providerLeaseId: `sandbox-${f.leaseId}`,
        status: "active",
        metadata: { remoteCwd: "/workspace" },
      });
      f.priorCheckpoint.restoreSessionDirectory(f.root);
      const backend = await createRunnerdBackend({
        db,
        execution: f.currentExec,
        runnerInstanceId: f.runnerInstanceId,
        runnerRemoteBinaryPath: process.execPath,
        runnerRemoteCodexPath: process.execPath,
        runnerIngressAuthorized: true,
        runnerPublicUrl: "wss://controller.example",
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          remoteCwd: "/workspace",
          environmentId: f.environmentId,
          leaseId: f.leaseId,
          providerKey: "daytona",
          reusableLeaseConfigured: true,
          effectiveCapabilities: { runnerWebSocketIngress: true },
          runner: remoteRunner as never,
          sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: `sandbox-${f.leaseId}` },
        } as never,
      });
      // Opening/recovering the session calls RunnerdCodexTransport.#resume(), which runs prepareExternalRunnerState ->
      // ensureRemoteRunner("none") -> inspectRemoteHarnessState("host_preparation"), finds archived
      // epoch-<P>/runner-state.json, reads it via readRunnerState, archives P into authority-epochs, and
      // rotates control-plane-state.json to currentRunId before remote launch/registration exits.
      const recovery = await backend.recoverSession!(
        {
          backendKind: "runner",
          driverKind: "codex_app_server",
          sessionId: f.sessionId,
          identity: {
            companyId: f.companyId,
            agentId: f.agentId,
            issueId: f.issueId,
            runId: f.currentRunId,
            sessionId: f.sessionId,
          },
          providerSessionId: "provider-thread",
          cursor: "2",
          activeTurnId: null,
          terminal: null,
          pendingRuntimeRequests: [],
          goal: null,
        } as never,
        { signal: new AbortController().signal },
      );
      expect(recovery).toMatchObject({
        recovered: false,
        reason: expect.stringContaining("runner_ingress_unavailable"),
      });
      expect(await f.ownerOnDisk()).toBe(f.currentRunId);
      expect(existsSync(join(f.epochDir, "control-plane/control-plane-state.json"))).toBe(true);
      expect(remoteCmds.some((c) => c.includes(`authority-epochs/epoch-${f.priorDigest}/runner-state.json`))).toBe(true);
    } finally {
      await new Promise<void>((resolveClose) => apiServer.close(() => resolveClose()));
    }
  });

  it("keeps live control-plane untouched and propagates error if staging a remote rollback fails", async () => {
    const f = await setupContinuationRetry({ target: "remote_sandbox", shape: "overlap_empty" });
    await mkdir(join(f.epochDir, "control-plane/nested-bad-dir"), { recursive: true, mode: 0o700 });
    await expect(f.migrate()).rejects.toThrow(/runner_state_directory_unsafe/);
    expect(await f.ownerOnDisk()).toBe(f.currentRunId);
    expect(existsSync(join(f.root, "control-plane/control-plane-state.json"))).toBe(true);
  });

  it("fails closed when local runner directory is a symlink or when local disk epoch is absent", async () => {
    const sym = await setupContinuationRetry({ target: "local", shape: "pending_run_attach" });
    await rm(join(sym.root, "runner"), { recursive: true, force: true });
    const outsideDir = await mkdtemp(join(tmpdir(), "sym-runner-outside-"));
    roots.push(outsideDir);
    await symlink(outsideDir, join(sym.root, "runner"));
    await expect(sym.migrate()).rejects.toThrow(/runner_state_identity_mismatch: authority_indeterminate/);
    expect(existsSync(join(outsideDir, "runner-state.json"))).toBe(false);

    const noEpoch = await setupContinuationRetry({ target: "local", shape: "pending_run_attach", withDiskEpoch: false });
    await expect(noEpoch.migrate()).rejects.toThrow(/runner_state_identity_mismatch: authority_indeterminate/);
  });

  it("rolls back unconnected replacement-bootstrap [run.prepare, session.open] after openReplacementSession fails runner.ingress.acquire (429)", async () => {
    const f = await setupContinuationRetry({
      target: "remote_sandbox",
      shape: "overlap_empty",
      withDiskEpoch: false,
      withDbOwnCheckpoint: false,
      withInstructionsBundle: true,
    });
    // Start Attempt 1 with canonical predecessor checkpoint + failover backup on controller disk.
    f.priorCheckpoint.restoreSessionDirectory(f.root);
    await db.insert(environmentLeases).values({
      companyId: f.companyId,
      issueId: f.issueId,
      heartbeatRunId: f.priorRunId,
      environmentId: f.environmentId,
      provider: "daytona",
      providerLeaseId: `sandbox-${f.leaseId}`,
      status: "released",
      releasedAt: new Date(),
      cleanupStatus: "success",
      metadata: { remoteCwd: "/workspace" },
    });
    const priorRunnerState = {
      schema: "paperclip.runner.durable.state.v1",
      ...f.identityFor(f.priorRunId),
      lifecycle: "suspended",
      outbox: [],
    };
    const remoteRunner = {
      execute: vi.fn(async (req: { command: string; args: string[] }) => {
        const script = [req.command, ...(req.args ?? [])].join(" ");
        if (script.includes("uname -s")) {
          const osName = process.platform === "darwin" ? "Darwin" : "Linux";
          const archName = process.arch === "arm64" ? "arm64" : "x86_64";
          return { exitCode: 0, timedOut: false, stdout: `${osName}\n${archName}\n`, stderr: "" };
        }
        if (script.includes("--build-metadata")) {
          return {
            exitCode: 0,
            timedOut: false,
            stderr: "",
            stdout: JSON.stringify({
              schema: "paperclip-runner/runnerd-build-metadata/v1",
              binaryName: "paperclip-runnerd",
              packageName: "@paperclipai/paperclip-runner",
              binaryContractVersion: 2,
              durableSessionCapabilities: ["unlimited_runtime", "connection_lease_renewal"],
              prpTransportModes: ["dial_ws_loopback", "dial_wss", "listen_ws"],
            }),
          };
        }
        if (script.includes("--version")) {
          return { exitCode: 0, timedOut: false, stdout: "codex-cli 0.177.4", stderr: "" };
        }
        if (script.includes("runner-state.json")) {
          return {
            exitCode: 0,
            timedOut: false,
            stdout: Buffer.from(JSON.stringify(priorRunnerState)).toString("base64"),
            stderr: "",
          };
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }),
    };
    const apiServer = createServer((_req, res) => { res.statusCode = 404; res.end(); });
    await new Promise<void>((resolveListen) => apiServer.listen(0, "127.0.0.1", () => resolveListen()));
    registerLocalRuntimeApiServer(apiServer);
    try {
      const target = {
        kind: "remote",
        transport: "sandbox",
        remoteCwd: "/workspace",
        environmentId: f.environmentId,
        leaseId: f.leaseId,
        providerKey: "daytona",
        reusableLeaseConfigured: true,
        effectiveCapabilities: { runnerWebSocketIngress: true },
        runner: remoteRunner as never,
        getRunnerIngressEndpoint: async () => {
          throw new Error("HTTP 429 Too Many Requests");
        },
        sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: `sandbox-${f.leaseId}` },
      } as const;
      const backend = await createRunnerdBackend({
        db,
        execution: f.currentExec,
        runnerInstanceId: f.runnerInstanceId,
        runnerRemoteBinaryPath: process.execPath,
        runnerRemoteCodexPath: process.execPath,
        runnerIngressAuthorized: true,
        runnerPublicUrl: "wss://controller.example",
        runnerExecutionTarget: target as never,
      });
      await expect(
        backend.openReplacementSession!(
          {
            identity: {
              companyId: f.companyId,
              agentId: f.agentId,
              issueId: f.issueId,
              runId: f.currentRunId,
              sessionId: f.sessionId,
            },
            workingDirectory: "/workspace",
          } as never,
          {
            backendKind: "runner",
            driverKind: "codex_app_server",
            sessionId: "provider-thread",
            providerSessionId: "provider-thread",
            cursor: "2",
            activeTurnId: null,
            terminal: null,
            pendingRuntimeRequests: [],
            goal: null,
            identity: {
              companyId: f.companyId,
              agentId: f.agentId,
              issueId: f.issueId,
              runId: f.priorRunId,
              sessionId: f.sessionId,
            },
          } as never,
        ),
      ).rejects.toThrow(/429/);

      const leftOnDisk = JSON.parse(await readFile(join(f.root, "control-plane/control-plane-state.json"), "utf8"));
      expect(leftOnDisk.identity.runId).toBe(f.currentRunId);
      expect(leftOnDisk.commands.map((c: { type: string }) => c.type)).toEqual(["run.prepare", "session.open"]);
      expect(leftOnDisk.connectionCount).toBe(0);

      // Attempt 2 (including if environment changed on a fresh sandbox target) must roll back cleanly.
      const replacementTarget = {
        ...target,
        environmentId: randomUUID(),
        leaseId: `lease-retry-${f.sessionId}`,
        sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: `sandbox-retry-${f.leaseId}` },
      } as const;
      await expect(
        migrateRunnerdStateRootForExecution({
          db,
          execution: f.currentExec,
          allowVerifiedBackup: true,
          allowLocalRecovery: false,
          bootstrapRetryLeaseOwner: (await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.currentRunId)))[0]!.leaseOwner!,
          runnerExecutionTarget: replacementTarget as never,
        }),
      ).resolves.toMatchObject({ priorOwnerRetired: true });
      expect(existsSync(join(f.root, "control-plane"))).toBe(false);
      expect(existsSync(join(f.root, "plugin-runner-state.json"))).toBe(false);
      expect(existsSync(join(f.root, "continuity-breaks"))).toBe(true);
      const quarantines = await readdir(join(f.root, ".."));
      expect(quarantines.some((name) => name.startsWith("quarantine"))).toBe(false);
    } finally {
      await new Promise<void>((resolveClose) => apiServer.close(() => resolveClose()));
    }
  });

  it("rolls back unconnected replacement-bootstrap [run.prepare, session.open] on local retry when prior continuity was archived", async () => {
    const f = await setupContinuationRetry({
      target: "local",
      shape: "overlap_empty",
      withDiskEpoch: false,
      withDbOwnCheckpoint: false,
    });
    // Simulate openReplacementSession -> archiveContinuityState + openSession leaving [run.prepare, session.open] + empty runner/.
    await rm(f.root, { recursive: true, force: true });
    const retiredDir = join(f.root, "continuity-breaks", "1000-prior", "control-plane");
    await mkdir(retiredDir, { recursive: true, mode: 0o700 });
    await writeFile(join(retiredDir, "control-plane-state.json"), f.priorBytes, { mode: 0o600 });

    const curCp = new DurablePrpControlPlane({
      stateDirectory: join(f.root, "control-plane"),
      identity: f.identityFor(f.currentRunId),
      expectedRunnerVersion: "0.3.0",
      expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
    });
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    curCp.persistRunAttachTemplate(template);
    curCp.queueCommand("run.prepare", template);
    curCp.queueCommand("session.open", { reuse: "same_session" });
    await curCp.flushCheckpoint();
    await curCp.stop();
    await mkdir(join(f.root, "runner"), { recursive: true, mode: 0o700 });

    await expect(f.migrate()).resolves.toMatchObject({ priorOwnerRetired: true });
    expect(existsSync(join(f.root, "control-plane"))).toBe(false);
    expect(existsSync(join(f.root, "runner"))).toBe(false);
  });

  it.each([
    "connected",
    "delivered_command",
    "non_pending_command",
    "adopted",
    "turn_start_queued",
    "runner_provider_state_written",
    "execution_input_mismatch",
    "plugin_receipt_active",
    "plugin_receipt_unknown_run",
    "plugin_receipt_identity_mismatch",
  ] as const)(
    "fails closed with authority_indeterminate on replacement-bootstrap retry when safety invariant fails (%s)",
    async (mode) => {
      const f = await setupContinuationRetry({
        target: "remote_sandbox",
        shape: "overlap_empty",
        withDiskEpoch: false,
        withDbOwnCheckpoint: false,
      });
      await rm(f.root, { recursive: true, force: true });
      const retiredDir = join(f.root, "continuity-breaks", "1000-prior", "control-plane");
      await mkdir(retiredDir, { recursive: true, mode: 0o700 });
      await writeFile(join(retiredDir, "control-plane-state.json"), f.priorBytes, { mode: 0o600 });

      const curCp = new DurablePrpControlPlane({
        stateDirectory: join(f.root, "control-plane"),
        identity: f.identityFor(f.currentRunId),
        expectedRunnerVersion: "0.3.0",
        expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
      });
      const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
      curCp.persistRunAttachTemplate(template);
      curCp.queueCommand("run.prepare", template);
      curCp.queueCommand("session.open", { reuse: "same_session" });
      if (mode === "turn_start_queued") {
        curCp.queueCommand("turn.start", {});
      }
      const state = JSON.parse(JSON.stringify(curCp.store.state));
      await curCp.stop();

      if (mode === "connected") state.connectionCount = 1;
      if (mode === "delivered_command") state.commandDeliveryCounts = { [state.commands[0].commandId]: 1 };
      if (mode === "non_pending_command") state.commands[0].status = "completed";
      if (mode === "adopted") state.bootstrapHistory.adopted = true;
      await writeFile(join(f.root, "control-plane/control-plane-state.json"), JSON.stringify(state), { mode: 0o600 });

      if (mode === "runner_provider_state_written") {
        await mkdir(join(f.root, "runner"), { recursive: true, mode: 0o700 });
        await writeFile(
          join(f.root, "runner/codex-provider-state.json"),
          JSON.stringify({ schema: "paperclip.runner.codex-provider-state.v1", lifecycle: "prepared" }),
          { mode: 0o600 },
        );
      }

      if (
        mode === "plugin_receipt_active"
        || mode === "plugin_receipt_unknown_run"
        || mode === "plugin_receipt_identity_mismatch"
      ) {
        const receiptIdentity = f.identityFor(mode === "plugin_receipt_unknown_run" ? randomUUID() : f.priorRunId);
        if (mode === "plugin_receipt_identity_mismatch") {
          receiptIdentity.environmentLeaseId = `foreign-lease-${randomUUID()}`;
        }
        await writeFile(
          join(f.root, "plugin-runner-state.json"),
          JSON.stringify({
            schema: "paperclip.runner.durable.state.v1",
            ...receiptIdentity,
            lifecycle: mode === "plugin_receipt_active" ? "ready" : "suspended",
          }),
          { mode: 0o600 },
        );
      }

      if (mode === "execution_input_mismatch") {
        // Simulate workspace freshness "replace" changing executionWorkspaceId/cwd after Attempt 1 persisted nativeExecutionInput.
        const alteredExec = parseNativeExecutionInput({
          ...f.currentExec,
          workspace: { ...f.currentExec.workspace, cwd: "/replaced-workspace" },
        });
        await expect(
          migrateRunnerdStateRootForExecution({
            db,
            execution: alteredExec,
            allowVerifiedBackup: true,
            allowLocalRecovery: false,
            bootstrapRetryLeaseOwner: f.leaseOwner,
          }),
        ).rejects.toThrow(/runner_state_identity_mismatch: authority_indeterminate/);
        return;
      }

      await expect(f.migrate()).rejects.toThrow(/runner_state_identity_mismatch: authority_indeterminate/);
      const quarantines = await readdir(join(f.root, ".."));
      expect(quarantines.some((name) => name.startsWith("quarantine"))).toBe(true);
    },
  );

  it("preserves current replacement-bootstrap state past warm restore and admits own DB checkpoint on retry", async () => {
    const f = await setupContinuationRetry({
      target: "remote_sandbox",
      shape: "overlap_empty",
      lifecycleMode: "warm",
      withDiskEpoch: false,
      withDbOwnCheckpoint: false,
    });
    await rm(f.root, { recursive: true, force: true });
    const retiredDir = join(f.root, "continuity-breaks", "1000-prior", "control-plane");
    await mkdir(retiredDir, { recursive: true, mode: 0o700 });
    await writeFile(join(retiredDir, "control-plane-state.json"), f.priorBytes, { mode: 0o600 });

    const curCp = new DurablePrpControlPlane({
      stateDirectory: join(f.root, "control-plane"),
      identity: f.identityFor(f.currentRunId),
      expectedRunnerVersion: "0.3.0",
      expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
    });
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    curCp.persistRunAttachTemplate(template);
    curCp.queueCommand("run.prepare", template);
    curCp.queueCommand("session.open", { reuse: "same_session" });
    curCp.issueBootstrapTicket(60_000);
    const curStateBytes = JSON.stringify(curCp.store.state);
    await curCp.flushCheckpoint();
    await curCp.stop();

    const ownCheckpoint = captureLegacyDurablePrpCheckpoint(
      curStateBytes,
      f.identityFor(f.currentRunId),
      { version: "0.3.0", digest: `sha256:${"a".repeat(64)}` },
    );
    await db.transaction((tx) =>
      insertMigratedNativeRunnerCheckpoint(tx, { companyId: f.companyId, issueId: f.issueId, runId: f.currentRunId }, ownCheckpoint),
    );

    vi.spyOn(harnessStorage, "durableNativeHarnessStorage").mockReturnValue({ provider: "s3" } as never);
    const harnessDownloadSpy = vi.spyOn(harnessStorage, "restoreDurableNativeHarnessBackup").mockResolvedValue(false);

    await expect(f.migrate()).resolves.toMatchObject({ priorOwnerRetired: true });
    expect(harnessDownloadSpy).not.toHaveBeenCalled();
    expect(existsSync(join(f.root, "control-plane"))).toBe(false);
    expect(existsSync(join(f.root, "continuity-breaks"))).toBe(true);
  });

  it("rolls back unconnected replacement-bootstrap retry even when a prior release left failover-backups on disk", async () => {
    const f = await setupContinuationRetry({
      target: "remote_sandbox",
      shape: "overlap_empty",
      lifecycleMode: "warm",
      withDiskEpoch: false,
      withDbOwnCheckpoint: false,
    });
    await rm(f.root, { recursive: true, force: true });
    const retiredDir = join(f.root, "continuity-breaks", "1000-prior", "control-plane");
    await mkdir(retiredDir, { recursive: true, mode: 0o700 });
    await writeFile(join(retiredDir, "control-plane-state.json"), f.priorBytes, { mode: 0o600 });

    const staleBackupDir = join(f.root, "failover-backups", "current");
    await mkdir(staleBackupDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(staleBackupDir, "manifest.json"),
      JSON.stringify({
        schema: "paperclip.native-harness-backup.v1",
        normalizedSessionId: f.sessionId,
        runnerInstanceId: f.runnerInstanceId,
      }),
      { mode: 0o600 },
    );

    const curCp = new DurablePrpControlPlane({
      stateDirectory: join(f.root, "control-plane"),
      identity: f.identityFor(f.currentRunId),
      expectedRunnerVersion: "0.3.0",
      expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
    });
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    curCp.persistRunAttachTemplate(template);
    curCp.queueCommand("run.prepare", template);
    curCp.queueCommand("session.open", { reuse: "same_session" });
    curCp.issueBootstrapTicket(60_000);
    await curCp.flushCheckpoint();
    await curCp.stop();

    await expect(f.migrate()).resolves.toMatchObject({ priorOwnerRetired: true });
    expect(existsSync(join(f.root, "control-plane"))).toBe(false);
    expect(existsSync(join(f.root, "failover-backups"))).toBe(false);
    expect(existsSync(join(f.root, "continuity-breaks"))).toBe(true);
    const quarantines = await readdir(join(f.root, ".."));
    expect(quarantines.some((name) => name.startsWith("quarantine"))).toBe(false);
  });

  it.each([
    { label: "non-reattach replacement", reattach: false },
    { label: "reattach_remote_runner replacement", reattach: true },
  ])("claims the untouched resumed sandbox after openReplacementSession archives continuity state without restoring the retired backup ($label)", async ({ reattach }) => {
    const f = await setupContinuationRetry({
      target: "remote_sandbox",
      shape: "overlap_empty",
      withDiskEpoch: false,
      withDbOwnCheckpoint: reattach,
      withInstructionsBundle: true,
    });
    if (!reattach) {
      f.priorCheckpoint.restoreSessionDirectory(f.root);
    } else {
      const cpPath = join(f.root, "control-plane", "control-plane-state.json");
      const cpState = JSON.parse(await readFile(cpPath, "utf8")) as Record<string, unknown>;
      cpState.runAttachTemplate = {
        provider: {
          instructions: "Agent instructions",
          runtimeContext: "runtimeContext" in f.currentExec ? f.currentExec.runtimeContext : undefined,
        },
      };
      await writeFile(cpPath, JSON.stringify(cpState, null, 2), { mode: 0o600 });
    }
    await db.insert(environmentLeases).values({
      companyId: f.companyId,
      issueId: f.issueId,
      heartbeatRunId: f.priorRunId,
      environmentId: f.environmentId,
      provider: "daytona",
      providerLeaseId: `sandbox-${f.leaseId}`,
      status: "released",
      releasedAt: new Date(),
      cleanupStatus: "success",
      metadata: { remoteCwd: "/workspace" },
    });

    vi.spyOn(harnessStorage, "durableNativeHarnessStorage").mockReturnValue({ provider: "s3" } as never);
    const harnessDownloadSpy = vi
      .spyOn(harnessStorage, "restoreDurableNativeHarnessBackup")
      .mockImplementation(async (request) => {
        const currentDir = join(request.backupRoot, "current");
        await mkdir(currentDir, { recursive: true, mode: 0o700 });
        await writeFile(
          join(currentDir, "manifest.json"),
          JSON.stringify({
            schema: "paperclip.native-harness-backup.v1",
            normalizedSessionId: f.sessionId,
            runnerInstanceId: f.runnerInstanceId,
            sourceProviderLeaseId: `sandbox-${f.leaseId}`,
          }),
          { mode: 0o600 },
        );
        return true;
      });

    const priorRunnerState = {
      schema: "paperclip.runner.durable.state.v1",
      ...f.identityFor(reattach ? f.currentRunId : f.priorRunId),
      lifecycle: "suspended",
      outbox: [],
    };
    let remoteSessionArchived = false;
    let claimedFreshRemoteSession = false;
    let remoteProcessStopped = false;
    const remoteRunner = {
      execute: vi.fn(async (req: { command: string; args: string[] }) => {
        const script = [req.command, ...(req.args ?? [])].join(" ");
        if (script.includes("uname -s")) {
          const osName = process.platform === "darwin" ? "Darwin" : "Linux";
          const archName = process.arch === "arm64" ? "arm64" : "x86_64";
          return { exitCode: 0, timedOut: false, stdout: `${osName}\n${archName}\n`, stderr: "" };
        }
        if (script.includes("--build-metadata")) {
          return {
            exitCode: 0,
            timedOut: false,
            stderr: "",
            stdout: JSON.stringify({
              schema: "paperclip-runner/runnerd-build-metadata/v1",
              binaryName: "paperclip-runnerd",
              packageName: "@paperclipai/paperclip-runner",
              binaryContractVersion: 2,
              durableSessionCapabilities: ["unlimited_runtime", "connection_lease_renewal"],
              prpTransportModes: ["dial_ws_loopback", "dial_wss", "listen_ws"],
            }),
          };
        }
        if (script.includes("--version")) {
          return { exitCode: 0, timedOut: false, stdout: "codex-cli 0.177.4", stderr: "" };
        }
        if (script.includes(".continuity-break-")) {
          remoteSessionArchived = true;
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        }
        if (script.includes("paperclip-runner-claim-unstarted-session")) {
          claimedFreshRemoteSession = true;
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        }
        if (script.includes("paperclip-runner-recovery-identity")) {
          return {
            exitCode: 0,
            timedOut: false,
            stdout: ["nonce1", "4242", "2027-01-01T00:00:00Z", f.runnerInstanceId, "linux:11111111-2222-3333-4444-555555555555:4242"].join("\n"),
            stderr: "",
          };
        }
        if (script.includes("paperclip-runner-recovery-check")) {
          if (script.includes("kill -")) {
            remoteProcessStopped = true;
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          }
          return { exitCode: remoteProcessStopped ? 45 : 0, timedOut: false, stdout: "", stderr: "" };
        }
        if (script.includes("runner-state.json")) {
          if (!remoteSessionArchived) {
            return {
              exitCode: 0,
              timedOut: false,
              stdout: Buffer.from(JSON.stringify(priorRunnerState)).toString("base64"),
              stderr: "",
            };
          }
          return { exitCode: 1, timedOut: false, stdout: "", stderr: "" };
        }
        if (script.includes("nohup")) {
          return { exitCode: 1, timedOut: false, stdout: "", stderr: "expected_launch_stop_after_claim" };
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }),
    };

    const apiServer = createServer((_req, res) => { res.statusCode = 404; res.end(); });
    await new Promise<void>((resolveListen) => apiServer.listen(0, "127.0.0.1", () => resolveListen()));
    registerLocalRuntimeApiServer(apiServer);
    try {
      const target = {
        kind: "remote",
        transport: "sandbox",
        remoteCwd: "/workspace",
        environmentId: f.environmentId,
        leaseId: f.leaseId,
        providerKey: "daytona",
        reusableLeaseConfigured: true,
        effectiveCapabilities: { runnerWebSocketIngress: true },
        runner: remoteRunner as never,
        getRunnerIngressEndpoint: async () => ({
          url: "wss://controller.example/ingress",
          headers: {},
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: `sandbox-${f.leaseId}` },
      } as const;
      const backend = await createRunnerdBackend({
        db,
        execution: f.currentExec,
        runnerInstanceId: reattach ? f.runnerInstanceId : randomUUID(),
        runnerRemoteBinaryPath: process.execPath,
        runnerRemoteCodexPath: process.execPath,
        runnerIngressAuthorized: true,
        runnerPublicUrl: "wss://controller.example",
        runnerExecutionTarget: target as never,
        ...(reattach
          ? {
              restartRecovery: {
                kind: "reattach_remote_runner" as const,
                runId: f.currentRunId,
                leaseOwner: "controller-restart-test",
                controllerGeneration: 2,
                providerAttempt: 1,
                restartKind: "hard" as const,
                recoveryRequestId: null,
                remote: {
                  kind: "sandbox" as const,
                  providerLeaseId: `sandbox-${f.leaseId}`,
                  remoteCwd: "/workspace",
                },
              },
            }
          : {}),
      });

      harnessDownloadSpy.mockClear();

      const err = await backend.openReplacementSession!(
        {
          identity: {
            companyId: f.companyId,
            agentId: f.agentId,
            issueId: f.issueId,
            runId: f.currentRunId,
            sessionId: f.sessionId,
          },
          workingDirectory: "/workspace",
        } as never,
        {
          backendKind: "runner",
          driverKind: "codex_app_server",
          sessionId: "provider-thread",
          providerSessionId: "provider-thread",
          cursor: "2",
          activeTurnId: null,
          terminal: null,
          pendingRuntimeRequests: [],
          goal: null,
          identity: {
            companyId: f.companyId,
            agentId: f.agentId,
            issueId: f.issueId,
            runId: f.priorRunId,
            sessionId: f.sessionId,
          },
        } as never,
      ).catch((caught: unknown) => caught);

      expect(remoteSessionArchived).toBe(true);
      expect(String(err)).not.toContain("runner_harness_state_mismatch:");
      expect(String(err)).toContain("runner_remote_process_launch_failed");
      expect(harnessDownloadSpy).not.toHaveBeenCalled();
      expect(claimedFreshRemoteSession).toBe(true);
      expect(existsSync(join(f.root, "failover-backups"))).toBe(false);
    } finally {
      await new Promise<void>((resolveClose) => apiServer.close(() => resolveClose()));
    }
  });

  it("preserves durable harness download for connected same-run warm retries", async () => {
    const f = await setupContinuationRetry({
      target: "remote_sandbox",
      shape: "connected",
      lifecycleMode: "warm",
      withDiskEpoch: false,
      withDbOwnCheckpoint: false,
    });
    await rm(join(f.root, "failover-backups"), { recursive: true, force: true });
    vi.spyOn(harnessStorage, "durableNativeHarnessStorage").mockReturnValue({ provider: "s3" } as never);
    const harnessDownloadSpy = vi.spyOn(harnessStorage, "restoreDurableNativeHarnessBackup").mockResolvedValue(false);

    await expect(f.migrate()).rejects.toThrow(/runner_state_identity_mismatch: authority_indeterminate/);
    expect(harnessDownloadSpy).toHaveBeenCalledOnce();
    const quarantines = await readdir(join(f.root, ".."));
    expect(quarantines.some((name) => name.startsWith("quarantine"))).toBe(true);
  });

  it("downloads durable harness backup during warm pending_run_attach continuation retry before rollback", async () => {
    const f = await setupContinuationRetry({
      target: "remote_sandbox",
      shape: "pending_run_attach",
      lifecycleMode: "warm",
    });
    const backupDir = join(f.root, "failover-backups");
    await rm(backupDir, { recursive: true, force: true });
    vi.spyOn(harnessStorage, "durableNativeHarnessStorage").mockReturnValue({ provider: "s3" } as never);
    const harnessDownloadSpy = vi
      .spyOn(harnessStorage, "restoreDurableNativeHarnessBackup")
      .mockImplementation(async (request) => {
        const currentDir = join(request.backupRoot, "current");
        for (const directory of resolveNativeHarnessPersistenceProfile(f.currentExec).directories) {
          await mkdir(join(currentDir, directory.name), { recursive: true, mode: 0o700 });
        }
        await writeFile(
          join(currentDir, "runner/runner-state.json"),
          JSON.stringify({ schema: "paperclip.runner.durable.state.v1", ...f.identityFor(f.priorRunId), lifecycle: "suspended" }),
          { mode: 0o600 },
        );
        await writeFile(
          join(currentDir, "runner/codex-provider-state.json"),
          JSON.stringify({
            schema: "paperclip.runner.codex-provider-state.v1",
            lifecycle: "prepared",
            threadId: "provider-thread",
            providerSessionId: "provider-thread",
            activeProviderTurnId: null,
            config: { provider: "codex", driver: "codex_app_server" },
          }),
          { mode: 0o600 },
        );
        await writeFile(
          join(currentDir, "manifest.json"),
          JSON.stringify(
            buildNativeHarnessBackupManifest({
              backupRoot: currentDir,
              execution: f.currentExec,
              runnerInstanceId: f.runnerInstanceId,
              sourceProviderLeaseId: `sandbox-${f.leaseId}`,
              providerSessionIdentity: {
                providerSessionId: "provider-thread",
                providerBackendSessionId: null,
                providerSessionIdentity: null,
              },
            }),
          ),
          { mode: 0o600 },
        );
        return true;
      });

    await expect(f.migrate()).resolves.toMatchObject({ priorOwnerRetired: false });
    expect(harnessDownloadSpy).toHaveBeenCalledOnce();
    expect(await f.ownerOnDisk()).toBe(f.priorRunId);
  });

  it.each(["missing_disk", "stale_prior_disk", "stale_prior_disk_with_plugin_receipt"] as const)(
    "restores own DB replacement-bootstrap checkpoint on warm retry when local root is %s and warm supervisor points to prior run",
    async (mode) => {
      const f = await setupContinuationRetry({
        target: "remote_sandbox",
        shape: "overlap_empty",
        lifecycleMode: "warm",
        withDiskEpoch: false,
        withDbOwnCheckpoint: false,
      });
      await db.insert(environmentLeases).values({
        companyId: f.companyId,
        issueId: f.issueId,
        heartbeatRunId: f.priorRunId,
        environmentId: f.environmentId,
        provider: "daytona",
        providerLeaseId: `sandbox-${f.leaseId}`,
        status: "active",
        metadata: { remoteCwd: "/workspace" },
      });

      const curTmp = await mkdtemp(join(tmpdir(), "own-replacement-cp-"));
      roots.push(curTmp);
      const curCp = new DurablePrpControlPlane({
        stateDirectory: join(curTmp, "control-plane"),
        identity: f.identityFor(f.currentRunId),
        expectedRunnerVersion: "0.3.0",
        expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
      });
      const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
      curCp.persistRunAttachTemplate(template);
      curCp.queueCommand("run.prepare", template);
      curCp.queueCommand("session.open", { reuse: "same_session" });
      curCp.issueBootstrapTicket(60_000);
      const curStateBytes = JSON.stringify(curCp.store.state);
      await curCp.flushCheckpoint();
      await curCp.stop();

      const ownCheckpoint = captureLegacyDurablePrpCheckpoint(
        curStateBytes,
        f.identityFor(f.currentRunId),
        { version: "0.3.0", digest: `sha256:${"a".repeat(64)}` },
      );
      await db.transaction((tx) =>
        insertMigratedNativeRunnerCheckpoint(
          tx,
          { companyId: f.companyId, issueId: f.issueId, runId: f.currentRunId },
          ownCheckpoint,
        ),
      );

      const supervisorDir = join(resolvePaperclipInstanceRoot(), "runtime/paperclip-runner/sessions");
      await mkdir(supervisorDir, { recursive: true, mode: 0o700 });
      const supervisorPath = join(supervisorDir, `${basename(f.root)}.json`);
      await writeFile(
        supervisorPath,
        JSON.stringify({
          schema: "paperclip.native-session-supervisor.v1",
          snapshot: {
            identity: {
              companyId: f.companyId,
              agentId: f.agentId,
              issueId: f.issueId,
              runId: f.priorRunId,
              sessionId: f.sessionId,
            },
          },
        }),
        { mode: 0o600 },
      );

      await rm(f.root, { recursive: true, force: true });
      if (mode !== "missing_disk") {
        await mkdir(join(f.root, "control-plane"), { recursive: true, mode: 0o700 });
        await writeFile(join(f.root, "control-plane/control-plane-state.json"), f.priorBytes, { mode: 0o600 });
        if (mode === "stale_prior_disk_with_plugin_receipt") {
          await writeFile(
            join(f.root, "plugin-runner-state.json"),
            JSON.stringify({
              schema: "paperclip.runner.durable.state.v1",
              ...f.identityFor(f.priorRunId),
              lifecycle: "suspended",
            }),
            { mode: 0o600 },
          );
        }
      }

      try {
        await expect(f.migrate()).resolves.toMatchObject({ priorOwnerRetired: true });
        expect(f.remoteRunnerExec).not.toHaveBeenCalled();
        expect(existsSync(join(f.root, "control-plane"))).toBe(false);
        expect(existsSync(join(f.root, "plugin-runner-state.json"))).toBe(false);
        expect(existsSync(join(f.root, "continuity-breaks"))).toBe(true);
      } finally {
        await rm(supervisorPath, { force: true });
      }
    },
  );

  it("preserves current run's verified harness backup during warm restore when adopted continuation ownCheckpoint has predecessor === null and disk holds prior controller", async () => {
    const f = await setupContinuationRetry({
      target: "remote_sandbox",
      shape: "connected",
      lifecycleMode: "warm",
      withDiskEpoch: false,
      withDbOwnCheckpoint: false,
    });
    const curTmp = await mkdtemp(join(tmpdir(), "adopted-cont-cp-"));
    roots.push(curTmp);
    const curCp = new DurablePrpControlPlane({
      stateDirectory: join(curTmp, "control-plane"),
      identity: f.identityFor(f.currentRunId),
      expectedRunnerVersion: "0.3.0",
      expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
    });
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    curCp.persistRunAttachTemplate(template);
    curCp.queueCommand("run.attach", template);
    const curState = JSON.parse(JSON.stringify(curCp.store.state));
    await curCp.stop();
    curState.connectionCount = 1;
    curState.bootstrapHistory = {
      schema: "paperclip.runner.bootstrap-history.v1",
      originIdentity: f.identityFor(f.priorRunId),
      credentialsIssued: 1,
      adopted: true,
    };
    const ownCheckpoint = captureLegacyDurablePrpCheckpoint(
      JSON.stringify(curState),
      f.identityFor(f.currentRunId),
      { version: "0.3.0", digest: `sha256:${"a".repeat(64)}` },
    );
    expect(ownCheckpoint.predecessor).toBeNull();
    await db.transaction((tx) =>
      insertMigratedNativeRunnerCheckpoint(
        tx,
        { companyId: f.companyId, issueId: f.issueId, runId: f.currentRunId },
        ownCheckpoint,
      ),
    );

    await rm(f.root, { recursive: true, force: true });
    await mkdir(join(f.root, "control-plane"), { recursive: true, mode: 0o700 });
    await writeFile(join(f.root, "control-plane/control-plane-state.json"), f.priorBytes, { mode: 0o600 });

    vi.spyOn(harnessStorage, "durableNativeHarnessStorage").mockReturnValue({ provider: "s3" } as never);
    vi.spyOn(harnessStorage, "restoreDurableNativeHarnessBackup").mockImplementation(async (request) => {
      const currentDir = join(request.backupRoot, "current");
      for (const directory of resolveNativeHarnessPersistenceProfile(f.currentExec).directories) {
        await mkdir(join(currentDir, directory.name), { recursive: true, mode: 0o700 });
      }
      await writeFile(
        join(currentDir, "runner/runner-state.json"),
        JSON.stringify({ schema: "paperclip.runner.durable.state.v1", ...f.identityFor(f.currentRunId), lifecycle: "suspended" }),
        { mode: 0o600 },
      );
      await writeFile(
        join(currentDir, "runner/codex-provider-state.json"),
        JSON.stringify({
          schema: "paperclip.runner.codex-provider-state.v1",
          lifecycle: "prepared",
          threadId: "provider-thread",
          providerSessionId: "provider-thread",
          activeProviderTurnId: null,
          config: { provider: "codex", driver: "codex_app_server" },
        }),
        { mode: 0o600 },
      );
      await writeFile(
        join(currentDir, "manifest.json"),
        JSON.stringify(
          buildNativeHarnessBackupManifest({
            backupRoot: currentDir,
            execution: f.currentExec,
            runnerInstanceId: f.runnerInstanceId,
            sourceProviderLeaseId: `sandbox-${f.leaseId}`,
            providerSessionIdentity: {
              providerSessionId: "provider-thread",
              providerBackendSessionId: null,
              providerSessionIdentity: null,
            },
          }),
        ),
        { mode: 0o600 },
      );
      return true;
    });

    await expect(f.migrate()).resolves.toMatchObject({ priorOwnerRetired: false });
    expect(await f.ownerOnDisk()).toBe(f.currentRunId);
    expect(existsSync(join(f.root, "failover-backups/current/manifest.json"))).toBe(true);
    expect(existsSync(join(f.root, "continuity-breaks"))).toBe(false);
  });

  it("archives matching prior plugin-runner-state.json when rolling back unconnected replacement bootstrap without a local archive", async () => {
    const f = await setupContinuationRetry({
      target: "remote_sandbox",
      shape: "overlap_empty",
      lifecycleMode: "warm",
      withDiskEpoch: false,
      withDbOwnCheckpoint: false,
    });
    await rm(f.root, { recursive: true, force: true });
    const curCp = new DurablePrpControlPlane({
      stateDirectory: join(f.root, "control-plane"),
      identity: f.identityFor(f.currentRunId),
      expectedRunnerVersion: "0.3.0",
      expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
    });
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    curCp.persistRunAttachTemplate(template);
    curCp.queueCommand("run.prepare", template);
    curCp.queueCommand("session.open", { reuse: "same_session" });
    curCp.issueBootstrapTicket(60_000);
    const curStateBytes = JSON.stringify(curCp.store.state);
    await curCp.flushCheckpoint();
    await curCp.stop();

    const ownCheckpoint = captureLegacyDurablePrpCheckpoint(
      curStateBytes,
      f.identityFor(f.currentRunId),
      { version: "0.3.0", digest: `sha256:${"a".repeat(64)}` },
    );
    await db.transaction((tx) =>
      insertMigratedNativeRunnerCheckpoint(
        tx,
        { companyId: f.companyId, issueId: f.issueId, runId: f.currentRunId },
        ownCheckpoint,
      ),
    );
    await writeFile(
      join(f.root, "plugin-runner-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.state.v1",
        ...f.identityFor(f.priorRunId),
        lifecycle: "suspended",
      }),
      { mode: 0o600 },
    );

    await expect(f.migrate()).resolves.toMatchObject({ priorOwnerRetired: true });
    expect(existsSync(join(f.root, "control-plane"))).toBe(false);
    expect(existsSync(join(f.root, "plugin-runner-state.json"))).toBe(false);
    expect(existsSync(join(f.root, "continuity-breaks"))).toBe(true);
  });

  it("classifies pre-session runnerd failure with carried predecessor sessionCheckpoint and unauthenticated own bootstrap checkpoint as bootstrap_retry", async () => {
    const f = await setupContinuationRetry({
      target: "remote_sandbox",
      shape: "overlap_empty",
      lifecycleMode: "warm",
      withDiskEpoch: false,
      withDbOwnCheckpoint: false,
    });

    await db
      .update(heartbeatRuns)
      .set({
        runnerProfileJson: {
          nativePreparationFencingVersion: NATIVE_PREPARATION_FENCING_VERSION,
          nativeExecutionInput: f.currentExec,
          sessionCheckpoint: {
            backendKind: "runner",
            driverKind: "codex_app_server",
            sessionId: f.sessionId,
            providerSessionId: "provider-thread",
            cursor: null,
            activeTurnId: null,
            terminal: null,
            terminalTurns: [],
            semanticResult: null,
            pendingRuntimeRequests: [],
            goal: null,
            identity: {
              companyId: f.companyId,
              agentId: f.agentId,
              issueId: f.issueId,
              runId: f.currentRunId,
              sessionId: f.sessionId,
            },
          },
        },
      })
      .where(eq(heartbeatRuns.id, f.currentRunId));

    const curTmp = await mkdtemp(join(tmpdir(), "unauth-recovery-cp-"));
    roots.push(curTmp);
    const curCp = new DurablePrpControlPlane({
      stateDirectory: join(curTmp, "control-plane"),
      identity: f.identityFor(f.currentRunId),
      expectedRunnerVersion: "0.3.0",
      expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
    });
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    curCp.persistRunAttachTemplate(template);
    curCp.queueCommand("run.prepare", template);
    curCp.queueCommand("session.open", { reuse: "same_session" });
    curCp.issueBootstrapTicket(60_000);
    const unauthBytes = JSON.stringify(curCp.store.state);
    await curCp.stop();

    const unauthCheckpoint = captureLegacyDurablePrpCheckpoint(
      unauthBytes,
      f.identityFor(f.currentRunId),
      { version: "0.3.0", digest: `sha256:${"a".repeat(64)}` },
    );
    await db.transaction((tx) =>
      insertMigratedNativeRunnerCheckpoint(
        tx,
        { companyId: f.companyId, issueId: f.issueId, runId: f.currentRunId },
        unauthCheckpoint,
      ),
    );

    const sourceFailureCode = nativeSessionFailureSourceCode(
      new Error("runner_ingress_unavailable: runnerd process failed: runner_harness_state_mismatch: resumed_unavailable"),
    );
    await expect(
      nativeProviderRecoveryEvidence({
        db,
        runId: f.currentRunId,
        executionTargetKind: "remote",
        sourceFailureCode,
      }),
    ).resolves.toEqual({
      recoveryMode: "bootstrap_retry",
      providerSessionEstablished: false,
      providerEventsExist: false,
      checkpointExists: true,
    });

    // Once a runner connection authenticated on this run, pre-event loss must
    // still preserve exact_checkpoint_resume instead of falling back to bootstrap_retry.
    const authedState = JSON.parse(unauthBytes) as Record<string, unknown>;
    authedState.connectionCount = 1;
    const authedCheckpoint = captureLegacyDurablePrpCheckpoint(
      JSON.stringify(authedState),
      f.identityFor(f.currentRunId),
      { version: "0.3.0", digest: `sha256:${"a".repeat(64)}` },
    );
    await db.transaction(async (tx) => {
      await tx.delete(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, f.currentRunId));
      await insertMigratedNativeRunnerCheckpoint(
        tx,
        { companyId: f.companyId, issueId: f.issueId, runId: f.currentRunId },
        authedCheckpoint,
      );
    });
    await expect(
      nativeProviderRecoveryEvidence({
        db,
        runId: f.currentRunId,
        executionTargetKind: "remote",
        sourceFailureCode,
      }),
    ).resolves.toEqual({
      recoveryMode: "exact_checkpoint_resume",
      providerSessionEstablished: true,
      providerEventsExist: false,
      checkpointExists: true,
    });
  });

  it("archives prior controller and suspended plugin receipt under canonical epoch-<digest> without uuid suffix", async () => {
    const f = await setupContinuationRetry({
      target: "remote_sandbox",
      shape: "connected",
      lifecycleMode: "warm",
      withDiskEpoch: false,
      withDbOwnCheckpoint: false,
    });
    const curTmp = await mkdtemp(join(tmpdir(), "adopted-epoch-cp-"));
    roots.push(curTmp);
    const curCp = new DurablePrpControlPlane({
      stateDirectory: join(curTmp, "control-plane"),
      identity: f.identityFor(f.currentRunId),
      expectedRunnerVersion: "0.3.0",
      expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
    });
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    curCp.persistRunAttachTemplate(template);
    curCp.queueCommand("run.attach", template);
    const curState = JSON.parse(JSON.stringify(curCp.store.state));
    await curCp.stop();
    curState.connectionCount = 1;
    curState.bootstrapHistory = {
      schema: "paperclip.runner.bootstrap-history.v1",
      originIdentity: f.identityFor(f.priorRunId),
      credentialsIssued: 1,
      adopted: true,
    };
    const ownCheckpoint = captureLegacyDurablePrpCheckpoint(
      JSON.stringify(curState),
      f.identityFor(f.currentRunId),
      { version: "0.3.0", digest: `sha256:${"a".repeat(64)}` },
    );
    await db.transaction((tx) =>
      insertMigratedNativeRunnerCheckpoint(
        tx,
        { companyId: f.companyId, issueId: f.issueId, runId: f.currentRunId },
        ownCheckpoint,
      ),
    );
    await rm(f.root, { recursive: true, force: true });
    await mkdir(join(f.root, "control-plane"), { recursive: true, mode: 0o700 });
    await writeFile(join(f.root, "control-plane/control-plane-state.json"), f.priorBytes, { mode: 0o600 });
    await writeFile(
      join(f.root, "plugin-runner-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.state.v1",
        ...f.identityFor(f.priorRunId),
        lifecycle: "suspended",
      }),
      { mode: 0o600 },
    );

    vi.spyOn(harnessStorage, "durableNativeHarnessStorage").mockReturnValue({ provider: "s3" } as never);
    vi.spyOn(harnessStorage, "restoreDurableNativeHarnessBackup").mockImplementation(async (request) => {
      const currentDir = join(request.backupRoot, "current");
      for (const directory of resolveNativeHarnessPersistenceProfile(f.currentExec).directories) {
        await mkdir(join(currentDir, directory.name), { recursive: true, mode: 0o700 });
      }
      await writeFile(
        join(currentDir, "runner/runner-state.json"),
        JSON.stringify({ schema: "paperclip.runner.durable.state.v1", ...f.identityFor(f.currentRunId), lifecycle: "suspended" }),
        { mode: 0o600 },
      );
      await writeFile(
        join(currentDir, "runner/codex-provider-state.json"),
        JSON.stringify({
          schema: "paperclip.runner.codex-provider-state.v1",
          lifecycle: "prepared",
          threadId: "provider-thread",
          providerSessionId: "provider-thread",
          activeProviderTurnId: null,
          config: { provider: "codex", driver: "codex_app_server" },
        }),
        { mode: 0o600 },
      );
      await writeFile(
        join(currentDir, "manifest.json"),
        JSON.stringify(
          buildNativeHarnessBackupManifest({
            backupRoot: currentDir,
            execution: f.currentExec,
            runnerInstanceId: f.runnerInstanceId,
            sourceProviderLeaseId: `sandbox-${f.leaseId}`,
            providerSessionIdentity: {
              providerSessionId: "provider-thread",
              providerBackendSessionId: null,
              providerSessionIdentity: null,
            },
          }),
        ),
        { mode: 0o600 },
      );
      return true;
    });

    await expect(f.migrate()).resolves.toMatchObject({ priorOwnerRetired: false });
    expect(await f.ownerOnDisk()).toBe(f.currentRunId);
    const epochEntries = await readdir(join(f.root, "authority-epochs"));
    expect(epochEntries).toEqual([`epoch-${f.priorDigest}`]);
    const archivedEpochFiles = await readdir(join(f.root, "authority-epochs", `epoch-${f.priorDigest}`));
    expect(archivedEpochFiles.sort()).toEqual(["control-plane", "runner-state.json"]);
    expect(existsSync(join(f.root, "plugin-runner-state.json"))).toBe(false);
  });
});
