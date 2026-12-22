import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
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
import { ensureNativeCompletionContract } from "./completion-contracts.js";
import { expectedBootstrapEnvironmentLeaseId } from "./native-bootstrap-retry.js";
import { insertMigratedNativeRunnerCheckpoint } from "./native-runner-checkpoint.js";
import { migrateRunnerdStateRootForExecution, scopedRunnerdStateRoot } from "./native-session-executor.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";

describeEmbeddedPostgres("unclaimed pre-session bootstrap_retry state migration", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const roots: string[] = [];

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("native-bootstrap-retry-");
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

  async function seedUnclaimedBootstrapRun(options: {
    target: "plugin_task" | "remote_sandbox";
    priorLeaseMetadata?: Record<string, unknown>;
    priorLeaseOverrides?: {
      heartbeatRunId?: string;
      issueId?: string | null;
      metadata?: unknown;
    };
    localEnvironmentLeaseId?: string;
    runOverrides?: {
      sessionCheckpoint?: Record<string, unknown> | null;
      processPid?: number | null;
    };
    coordinatorOverrides?: {
      attempt?: number;
      leaseOwner?: string;
      leaseExpiresAt?: Date;
    };
    providerEvent?: boolean;
    localShape?:
      | "unclaimed"
      | "connected"
      | "delivered_command"
      | "turn_start_queued"
      | "committed_events"
      | "used_ticket"
      | "runner_state_written"
      | "plugin_receipt_written"
      | "tampered_local";
  }) {
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "61".repeat(32));
    const base = await realpath(await mkdtemp(join(tmpdir(), "native-bootstrap-retry-")));
    roots.push(base);
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(base, "state"));

    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const sessionId = randomUUID();
    const runnerInstanceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const environmentId = randomUUID();
    const priorLeaseId = randomUUID();
    const nextLeaseId = randomUUID();
    const leaseOwner = options.coordinatorOverrides?.leaseOwner ?? `worker-${randomUUID()}`;
    const localEnvironmentLeaseId = options.localEnvironmentLeaseId
      ?? (options.target === "plugin_task" ? priorLeaseId : executionWorkspaceId);

    await db.insert(companies).values({
      id: companyId,
      name: "Bootstrap Retry",
      issuePrefix: `B${companyId.slice(0, 6)}`,
    });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker" });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Recover unclaimed bootstrap retry",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: `Sandbox-${environmentId}`,
      driver: options.target === "plugin_task" ? "plugin" : "sandbox",
      status: "active",
      config: { provider: "fixture" },
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "project_primary",
      name: "Bootstrap fixture workspace",
      status: "active",
      providerType: "adapter_managed",
      cwd: "/workspace-v1",
    });

    const completion = await ensureNativeCompletionContract({
      db,
      companyId,
      issue: { id: issueId, title: "Recover unclaimed bootstrap retry", description: null },
      actorId: agentId,
    });

    const buildExec = (overrides: { cwd?: string; executionWorkspaceId?: string } = {}): NativeExecutionInput =>
      parseNativeExecutionInput({
        schema: "paperclip.native-execution-input.v3",
        executionMode: "default",
        planningContext: null,
        binding: {
          companyId,
          agentId,
          issueId,
          runId,
          executionWorkspaceId: overrides.executionWorkspaceId ?? executionWorkspaceId,
        },
        provider: { kind: "codex", model: null },
        task: { identifier: "B-1", title: "Recover", description: null, prompt: "Recover", workMode: "standard" },
        workspace: { cwd: overrides.cwd ?? "/workspace-v1", repoUrl: null, repoRef: null, branchName: null },
        session: {
          normalizedSessionId: sessionId,
          driverKind: "codex_app_server",
          protocolVersion: 1,
          lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
        },
        completionContract: {
          id: completion.row.id,
          sha256: completion.row.canonicalSha256,
          schemaVersion: completion.row.schemaVersion,
          contract: completion.contract,
        },
        runtimeContext: nativeRuntimeContextFixture(),
        interactionResponses: [],
        credentialBindings: [],
      });

    const execution = buildExec();
    const root = scopedRunnerdStateRoot(execution);

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      issueId,
      nativeIssueId: issueId,
      nativeSessionId: sessionId,
      runnerInstanceId,
      runtimeMode: "native",
      status: "running",
      processPid: options.runOverrides?.processPid ?? null,
      completionContractId: completion.row.id,
      completionContractSha256: completion.row.canonicalSha256,
      runnerProfileJson: {
        nativeExecutionInput: execution,
        ...(options.runOverrides?.sessionCheckpoint !== undefined
          ? { sessionCheckpoint: options.runOverrides.sessionCheckpoint }
          : {}),
      },
    });

    await db.insert(nativeRunFinalizations).values({
      runId,
      companyId,
      issueId,
      phase: "observed",
      attempt: options.coordinatorOverrides?.attempt ?? 1,
      leaseOwner,
      leaseExpiresAt: options.coordinatorOverrides?.leaseExpiresAt ?? new Date(Date.now() + 60_000),
    });

    if (options.providerEvent) {
      await db.insert(heartbeatRunEvents).values({
        companyId,
        runId,
        agentId,
        seq: 1,
        eventType: "session.started",
        stream: "system",
        level: "info",
      });
    }

    if (options.target === "plugin_task") {
      if (options.priorLeaseOverrides?.heartbeatRunId && options.priorLeaseOverrides.heartbeatRunId !== runId) {
        await db.insert(heartbeatRuns).values({
          id: options.priorLeaseOverrides.heartbeatRunId,
          companyId,
          agentId,
          issueId,
          nativeIssueId: issueId,
          runtimeMode: "native",
          status: "failed",
        });
      }
      if (options.priorLeaseOverrides?.issueId) {
        await db.insert(issues).values({
          id: options.priorLeaseOverrides.issueId,
          companyId,
          title: "Foreign issue",
          status: "in_progress",
          assigneeAgentId: agentId,
        });
      }
      const leaseMetadata = options.priorLeaseOverrides?.metadata !== undefined
        ? options.priorLeaseOverrides.metadata
        : {
            driver: "plugin",
            pluginId: "fixture",
            driverKey: "tasks",
            runnerTaskLease: true,
            ...(options.priorLeaseMetadata ?? {}),
          };
      await db.insert(environmentLeases).values([
        {
          id: priorLeaseId,
          companyId,
          environmentId,
          issueId: options.priorLeaseOverrides?.issueId !== undefined ? options.priorLeaseOverrides.issueId : issueId,
          heartbeatRunId: options.priorLeaseOverrides?.heartbeatRunId ?? runId,
          executionWorkspaceId,
          status: "failed",
          leasePolicy: "ephemeral",
          provider: "plugin:fixture:tasks",
          providerLeaseId: `task-${priorLeaseId}`,
          releasedAt: new Date(),
          cleanupStatus: "success",
          metadata: leaseMetadata as Record<string, unknown>,
        },
        {
          id: nextLeaseId,
          companyId,
          environmentId,
          issueId,
          heartbeatRunId: runId,
          executionWorkspaceId,
          status: "active",
          leasePolicy: "ephemeral",
          provider: "plugin:fixture:tasks",
          providerLeaseId: `task-${nextLeaseId}`,
          metadata: {
            driver: "plugin",
            pluginId: "fixture",
            driverKey: "tasks",
            runnerTaskLease: true,
          },
        },
      ]);
    }

    const identity = {
      runnerInstanceId,
      environmentLeaseId: localEnvironmentLeaseId,
      runId,
      normalizedSessionId: sessionId,
      turnId: `turn-${runId}`,
      itemId: `item-${runId}`,
    };
    const artifact = { version: "0.3.0", digest: `sha256:${"a".repeat(64)}` };
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };

    const cp = new DurablePrpControlPlane({
      stateDirectory: join(root, "control-plane"),
      identity,
      expectedRunnerVersion: artifact.version,
      expectedRunnerDigest: artifact.digest,
    });
    cp.persistRunAttachTemplate(template);
    cp.queueCommand("run.prepare", template);
    cp.queueCommand("session.open", { reuse: "same_session" });
    if (options.localShape === "turn_start_queued") {
      cp.queueCommand("turn.start", {});
    }
    const canonicalBytes = JSON.stringify(cp.store.state);
    let ticketState: { tickets: Record<string, unknown>; freshBootstraps: number } | null = null;
    if (options.localShape === "used_ticket") {
      cp.issueBootstrapTicket(60_000);
      ticketState = {
        tickets: JSON.parse(JSON.stringify(cp.store.state.tickets)),
        freshBootstraps: cp.store.state.freshBootstraps,
      };
    }
    await cp.stop();

    const checkpoint = captureLegacyDurablePrpCheckpoint(canonicalBytes, identity, artifact);
    await db.transaction((tx) =>
      insertMigratedNativeRunnerCheckpoint(tx, { companyId, issueId, runId }, checkpoint),
    );
    checkpoint.restoreSessionDirectory(root);
    const stateObj = JSON.parse(await readFile(join(root, "control-plane/control-plane-state.json"), "utf8"));

    if (options.localShape === "connected") stateObj.connectionCount = 1;
    if (options.localShape === "delivered_command") {
      stateObj.commandDeliveryCounts = { [stateObj.commands[0].commandId]: 1 };
    }
    if (options.localShape === "committed_events") {
      stateObj.committedEvents = [{ sourceEventId: "evt-1", seq: 1, runId, eventType: "turn.started" }];
    }
    if (options.localShape === "used_ticket" && ticketState) {
      stateObj.tickets = ticketState.tickets;
      stateObj.freshBootstraps = ticketState.freshBootstraps;
      const firstTicket = Object.values(stateObj.tickets)[0] as { usedAt: unknown };
      firstTicket.usedAt = Date.now();
    }
    if (options.localShape === "tampered_local") {
      stateObj.runAttachTemplate = { provider: { provider: "codex", command: "tampered" }, authorizedTools: {} };
    }
    if (options.localShape && options.localShape !== "unclaimed") {
      await writeFile(join(root, "control-plane/control-plane-state.json"), JSON.stringify(stateObj), { mode: 0o600 });
    }
    if (options.localShape === "runner_state_written") {
      await mkdir(join(root, "runner"), { recursive: true, mode: 0o700 });
      await writeFile(
        join(root, "runner/runner-state.json"),
        JSON.stringify({ schema: "paperclip.runner.durable.state.v1", ...identity, lifecycle: "booting" }),
        { mode: 0o600 },
      );
    }
    if (options.localShape === "plugin_receipt_written") {
      await writeFile(
        join(root, "plugin-runner-state.json"),
        JSON.stringify({ schema: "paperclip.runner.durable.state.v1", ...identity, lifecycle: "booting" }),
        { mode: 0o600 },
      );
    }

    const runnerTask = vi.fn(async () => {
      throw new Error("runnerTask should not be queried for an unclaimed bootstrap root");
    });
    const remoteTarget =
      options.target === "plugin_task"
        ? ({
            kind: "remote",
            transport: "sandbox",
            remoteCwd: "/workspace-v1",
            environmentId,
            leaseId: nextLeaseId,
            providerKey: "fixture",
            reusableLeaseConfigured: false,
            runner: { execute: vi.fn(async () => ({ exitCode: 1, timedOut: false, stdout: "", stderr: "" })) },
            runnerTask,
            sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: `task-${nextLeaseId}` },
          } as const)
        : ({
            kind: "remote",
            transport: "sandbox",
            remoteCwd: "/workspace-v1",
            environmentId,
            leaseId: nextLeaseId,
            providerKey: "daytona",
            reusableLeaseConfigured: false,
            runner: { execute: vi.fn(async () => ({ exitCode: 1, timedOut: false, stdout: "", stderr: "" })) },
            sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: `sandbox-${nextLeaseId}` },
          } as const);

    return {
      companyId,
      agentId,
      issueId,
      runId,
      sessionId,
      executionWorkspaceId,
      priorLeaseId,
      nextLeaseId,
      leaseOwner,
      execution,
      buildExec,
      root,
      identity,
      runnerTask,
      remoteTarget,
      bootstrapCommandIds: stateObj.commands.map((c: { commandId: string }) => c.commandId),
    };
  }

  it("retires an unclaimed plugin_task bootstrap_retry root across lease change without calling resolvePluginTaskResume", async () => {
    const f = await seedUnclaimedBootstrapRun({ target: "plugin_task" });

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: f.execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: f.leaseOwner,
        runnerExecutionTarget: f.remoteTarget as never,
      }),
    ).resolves.toMatchObject({ priorOwnerRetired: false });

    expect(f.runnerTask).not.toHaveBeenCalled();
    expect(existsSync(join(f.root, "control-plane"))).toBe(false);
    expect(existsSync(join(f.root, "continuity-breaks"))).toBe(true);
    const quarantines = await readdir(join(f.root, ".."));
    expect(quarantines.some((name) => name.startsWith("quarantine"))).toBe(false);

    // A subsequent retry before new control-plane state is written stays clean too.
    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: f.execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: f.leaseOwner,
        runnerExecutionTarget: f.remoteTarget as never,
      }),
    ).resolves.toMatchObject({ priorOwnerRetired: false });
  });

  it("retires an unclaimed same-run bootstrap_retry root when workspace freshness replaced the environment", async () => {
    const f = await seedUnclaimedBootstrapRun({ target: "remote_sandbox" });
    const replacedExec = f.buildExec({ cwd: "/workspace-replaced" });

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: replacedExec,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: f.leaseOwner,
        runnerExecutionTarget: { ...f.remoteTarget, remoteCwd: "/workspace-replaced" } as never,
      }),
    ).resolves.toMatchObject({ priorOwnerRetired: false });

    expect(existsSync(join(f.root, "control-plane"))).toBe(false);
    expect(existsSync(join(f.root, "continuity-breaks"))).toBe(true);
    const quarantines = await readdir(join(f.root, ".."));
    expect(quarantines.some((name) => name.startsWith("quarantine"))).toBe(false);
  });

  it("retires an unclaimed plugin_task bootstrap_retry root when both lease and workspace changed", async () => {
    const f = await seedUnclaimedBootstrapRun({ target: "plugin_task" });
    const replacedExec = f.buildExec({ cwd: "/workspace-replaced" });

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: replacedExec,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: f.leaseOwner,
        runnerExecutionTarget: { ...f.remoteTarget, remoteCwd: "/workspace-replaced" } as never,
      }),
    ).resolves.toMatchObject({ priorOwnerRetired: false });

    expect(f.runnerTask).not.toHaveBeenCalled();
    expect(existsSync(join(f.root, "control-plane"))).toBe(false);
    expect(existsSync(join(f.root, "continuity-breaks"))).toBe(true);
  });

  it("keeps an unchanged same-lease unclaimed bootstrap_retry root in place so bootstrap commandIds are preserved", async () => {
    const f = await seedUnclaimedBootstrapRun({ target: "remote_sandbox" });

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: f.execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: f.leaseOwner,
        runnerExecutionTarget: f.remoteTarget as never,
      }),
    ).resolves.toMatchObject({ priorOwnerRetired: false });

    expect(existsSync(join(f.root, "control-plane/control-plane-state.json"))).toBe(true);
    expect(existsSync(join(f.root, "continuity-breaks"))).toBe(false);
  });

  it("keeps an unchanged same-lease unclaimed plugin_task bootstrap_retry root in place without querying runnerTask", async () => {
    const f = await seedUnclaimedBootstrapRun({ target: "plugin_task" });

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: f.execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: f.leaseOwner,
        runnerExecutionTarget: {
          ...f.remoteTarget,
          leaseId: f.priorLeaseId,
        } as never,
      }),
    ).resolves.toMatchObject({ priorOwnerRetired: false });

    expect(f.runnerTask).not.toHaveBeenCalled();
    expect(existsSync(join(f.root, "control-plane/control-plane-state.json"))).toBe(true);
    expect(existsSync(join(f.root, "continuity-breaks"))).toBe(false);
  });

  it("fails closed when continuity-breaks archive for unclaimed bootstrap_retry was tampered or root has held/unknown entry", async () => {
    const f = await seedUnclaimedBootstrapRun({ target: "remote_sandbox" });
    const replacedExec = f.buildExec({ cwd: "/workspace-replaced" });
    await migrateRunnerdStateRootForExecution({
      db,
      execution: replacedExec,
      allowVerifiedBackup: true,
      allowLocalRecovery: false,
      bootstrapRetryLeaseOwner: f.leaseOwner,
      runnerExecutionTarget: { ...f.remoteTarget, remoteCwd: "/workspace-replaced" } as never,
    });
    const [archiveEntry] = await readdir(join(f.root, "continuity-breaks"));
    const archiveStatePath = join(f.root, "continuity-breaks", archiveEntry!, "control-plane/control-plane-state.json");
    const tampered = JSON.parse(await readFile(archiveStatePath, "utf8"));
    tampered.connectionCount = 1;
    await writeFile(archiveStatePath, JSON.stringify(tampered), { mode: 0o600 });

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: replacedExec,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: f.leaseOwner,
        runnerExecutionTarget: { ...f.remoteTarget, remoteCwd: "/workspace-replaced" } as never,
      }),
    ).rejects.toThrow(/durable_identity_unreadable/);

    const unknownEntryRun = await seedUnclaimedBootstrapRun({ target: "remote_sandbox" });
    await mkdir(join(unknownEntryRun.root, "cursor-cloud"), { recursive: true, mode: 0o700 });
    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: unknownEntryRun.buildExec({ cwd: "/workspace-replaced" }),
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: unknownEntryRun.leaseOwner,
        runnerExecutionTarget: { ...unknownEntryRun.remoteTarget, remoteCwd: "/workspace-replaced" } as never,
      }),
    ).rejects.toThrow(/runner_state_identity_mismatch: authority_indeterminate/);
  });

  it.each([
    "runnerTaskIdentity",
    "runnerTaskDispatched",
    "runnerTaskSessionRetained",
    "runnerTaskStartup",
    "runnerTaskStartupCleanup",
    "runnerTaskRetiring",
    "malformedMetadata",
  ] as const)("fails closed when prior plugin_task lease carries %s", async (marker) => {
    const priorLeaseMetadata =
      marker === "runnerTaskIdentity"
        ? {
            runnerTaskIdentity: {
              runnerId: randomUUID(),
              leaseId: randomUUID(),
              runId: randomUUID(),
              sessionId: randomUUID(),
              turnId: "t1",
              itemId: "i1",
            },
          }
        : marker === "runnerTaskStartup" || marker === "runnerTaskStartupCleanup"
          ? { [marker]: { startedAt: new Date().toISOString() } }
          : marker === "malformedMetadata"
            ? undefined
            : { [marker]: true };
    const f = await seedUnclaimedBootstrapRun({
      target: "plugin_task",
      priorLeaseMetadata,
      ...(marker === "malformedMetadata" ? { priorLeaseOverrides: { metadata: ["unexpected-array"] } } : {}),
    });

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: f.execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: f.leaseOwner,
        runnerExecutionTarget: f.remoteTarget as never,
      }),
    ).rejects.toThrow(/predecessor_candidate_missing/);
    expect(existsSync(join(f.root, "control-plane/control-plane-state.json"))).toBe(true);
  });

  it.each([
    "foreign_run",
    "foreign_issue",
  ] as const)("fails closed when prior plugin_task lease belongs to %s", async (mismatch) => {
    const f = await seedUnclaimedBootstrapRun({
      target: "plugin_task",
      priorLeaseOverrides:
        mismatch === "foreign_run"
          ? { heartbeatRunId: randomUUID() }
          : { issueId: randomUUID() },
    });

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: f.execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: f.leaseOwner,
        runnerExecutionTarget: f.remoteTarget as never,
      }),
    ).rejects.toThrow(/predecessor_candidate_missing/);
    expect(existsSync(join(f.root, "control-plane/control-plane-state.json"))).toBe(true);
  });

  it("handles non-UUID localEnvironmentLeaseId without a SQL syntax failure and allows fresh bootstrap after retirement", async () => {
    const f = await seedUnclaimedBootstrapRun({
      target: "remote_sandbox",
      localEnvironmentLeaseId: "legacy-non-uuid-lease",
    });

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: f.execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: f.leaseOwner,
        runnerExecutionTarget: f.remoteTarget as never,
      }),
    ).resolves.toMatchObject({ priorOwnerRetired: false });
    expect(existsSync(join(f.root, "control-plane"))).toBe(false);
    expect(existsSync(join(f.root, "continuity-breaks"))).toBe(true);

    // Next attempt writes a fresh unclaimed bootstrap on the canonical workspace lease and reuses it cleanly.
    const nextArtifact = { version: "0.3.0", digest: `sha256:${"a".repeat(64)}` };
    const nextIdentity = { ...f.identity, environmentLeaseId: f.executionWorkspaceId };
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    const nextCp = new DurablePrpControlPlane({
      stateDirectory: join(f.root, "control-plane"),
      identity: nextIdentity,
      expectedRunnerVersion: nextArtifact.version,
      expectedRunnerDigest: nextArtifact.digest,
    });
    nextCp.persistRunAttachTemplate(template);
    nextCp.queueCommand("run.prepare", template);
    nextCp.queueCommand("session.open", { reuse: "same_session" });
    const nextBytes = JSON.stringify(nextCp.store.state);
    await nextCp.stop();

    const nextCheckpoint = captureLegacyDurablePrpCheckpoint(nextBytes, nextIdentity, nextArtifact);
    await db.transaction(async (tx) => {
      await tx.update(heartbeatRuns)
        .set({ runnerProfileJson: { nativeExecutionInput: f.execution } })
        .where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.id, f.runId)));
      await tx.delete(nativeRunnerCheckpoints).where(and(
        eq(nativeRunnerCheckpoints.companyId, f.companyId),
        eq(nativeRunnerCheckpoints.issueId, f.issueId),
        eq(nativeRunnerCheckpoints.runId, f.runId),
      ));
      await insertMigratedNativeRunnerCheckpoint(
        tx,
        { companyId: f.companyId, issueId: f.issueId, runId: f.runId },
        nextCheckpoint,
      );
    });
    nextCheckpoint.restoreSessionDirectory(f.root);

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: f.execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: f.leaseOwner,
        runnerExecutionTarget: f.remoteTarget as never,
      }),
    ).resolves.toMatchObject({ priorOwnerRetired: false });
    expect(existsSync(join(f.root, "control-plane/control-plane-state.json"))).toBe(true);
  });

  it("derives bootstrap environmentLeaseId from task lease for plugin_task and executionWorkspaceId otherwise", async () => {
    const pluginRun = await seedUnclaimedBootstrapRun({ target: "plugin_task" });
    expect(expectedBootstrapEnvironmentLeaseId(pluginRun.execution, pluginRun.remoteTarget as never)).toBe(pluginRun.nextLeaseId);

    const sandboxRun = await seedUnclaimedBootstrapRun({ target: "remote_sandbox" });
    expect(expectedBootstrapEnvironmentLeaseId(sandboxRun.execution, sandboxRun.remoteTarget as never)).toBe(sandboxRun.executionWorkspaceId);
    expect(expectedBootstrapEnvironmentLeaseId(sandboxRun.execution, { kind: "local" })).toBe(sandboxRun.executionWorkspaceId);
  });

  it.each([
    "connected",
    "delivered_command",
    "turn_start_queued",
    "committed_events",
    "used_ticket",
    "runner_state_written",
    "plugin_receipt_written",
    "tampered_local",
  ] as const)("fails closed when local state is not provably unclaimed (%s)", async (localShape) => {
    const f = await seedUnclaimedBootstrapRun({
      target: "remote_sandbox",
      localShape,
    });
    const replacedExec = f.buildExec({ cwd: "/workspace-replaced" });

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: replacedExec,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: f.leaseOwner,
        runnerExecutionTarget: { ...f.remoteTarget, remoteCwd: "/workspace-replaced" } as never,
      }),
    ).rejects.toThrow(/runner_state_identity_mismatch: authority_indeterminate/);
  });

  it("fails closed when plugin_task local state is not unclaimed across lease change", async () => {
    const f = await seedUnclaimedBootstrapRun({
      target: "plugin_task",
      localShape: "connected",
    });

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: f.execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: f.leaseOwner,
        runnerExecutionTarget: f.remoteTarget as never,
      }),
    ).rejects.toThrow(/predecessor_candidate_missing/);
  });

  it("fails closed when run carries a sessionCheckpoint, provider event, processPid, or wrong leaseOwner", async () => {
    const checkpointRun = await seedUnclaimedBootstrapRun({
      target: "remote_sandbox",
      runOverrides: { sessionCheckpoint: { backendKind: "runner", providerSessionId: "thread-1" } },
    });
    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: checkpointRun.buildExec({ cwd: "/workspace-replaced" }),
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: checkpointRun.leaseOwner,
        runnerExecutionTarget: checkpointRun.remoteTarget as never,
      }),
    ).rejects.toThrow(/runner_state_identity_mismatch: authority_indeterminate/);

    const providerEventRun = await seedUnclaimedBootstrapRun({
      target: "remote_sandbox",
      providerEvent: true,
    });
    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: providerEventRun.buildExec({ cwd: "/workspace-replaced" }),
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: providerEventRun.leaseOwner,
        runnerExecutionTarget: providerEventRun.remoteTarget as never,
      }),
    ).rejects.toThrow(/runner_state_identity_mismatch: authority_indeterminate/);

    const pidRun = await seedUnclaimedBootstrapRun({
      target: "plugin_task",
      runOverrides: { processPid: 42424 },
    });
    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: pidRun.execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: pidRun.leaseOwner,
        runnerExecutionTarget: pidRun.remoteTarget as never,
      }),
    ).rejects.toThrow(/predecessor_candidate_missing/);

    const wrongOwnerRun = await seedUnclaimedBootstrapRun({
      target: "remote_sandbox",
    });
    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution: wrongOwnerRun.buildExec({ cwd: "/workspace-replaced" }),
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: `wrong-${randomUUID()}`,
        runnerExecutionTarget: wrongOwnerRun.remoteTarget as never,
      }),
    ).rejects.toThrow(/runner_state_identity_mismatch: authority_indeterminate/);
  });
});
