import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, assets, authUsers, checkpointDb, companies, companyMemberships, companySkills,
  completionContracts, createDb, environmentLeases, environments, heartbeatRuns, issueAttachments,
  issues, nativeRunFinalizations, nativeRunResults, plugins, projects, type Db,
} from "@paperclipai/db";
import { subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import { runnerLaunchRequirementsDigest } from "@paperclipai/paperclip-runner";
import {
  canonicalNativeRuntimeContextDigest, createRunnerProviderLaunch, DurablePrpControlPlane,
  executeNativeSession, NATIVE_RUNTIME_ASSET_SCHEMA, PAPERCLIP_EXECUTION_PROMPT,
  PAPERCLIP_EXECUTION_PROMPT_REVISION, nativeRuntimePromptDigest,
  type NativeSession, type NativeSessionBackend, type PersistedNativeSession, type PrpEvent,
} from "../vendor/paperclip-runner/index.js";
import { executeEnvironmentTask } from "../services/environment-task-runtime.js";
import {
  attachCacheInvalidationPeerTransport,
  cacheInvalidationBus,
  receivePeerCacheInvalidation,
  type PeerCacheInvalidationEnvelope,
} from "../services/cache-invalidation-bus.js";
import { companySkillService } from "../services/company-skills.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { withEnvironmentLeaseController } from "../services/environment-lease-controller.js";
import { environmentService } from "../services/environments.js";
import {
  clearWarmPreparedLeaseIdentitySynced,
  noteWarmPreparedLeaseIdentitySynced,
  syncAttachedPluginTaskLeaseIdentity,
} from "../services/plugin-task-ownership.js";
import { resolveNativeRunnerWakeAttachmentSelections } from "../services/native-runtime/native-runner-file-handoff.js";
import {
  nativeRunnerCheckpointWriter,
  type NativeRunnerCheckpointOwner,
} from "../services/native-runtime/native-runner-checkpoint.js";
import { PaperclipControlPlanePort } from "../services/native-runtime/paperclip-control-plane-port.js";
import { preparePluginAssets } from "../services/native-runtime/plugin-skill-delivery.js";
import { materializeAsset } from "../services/native-runtime/runtime-context.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import { readInstalledSkills } from "../modules/skills/index.js";
import { skillAccessService } from "../services/skill-access.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedSupport.supported ? describe : describe.skip;

describeEmbedded("Round-3 warm PRP prepare & pre-submit fast paths (zero synthetic timers)", () => {
  let pgDatabase: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let primaryMeter: ReturnType<typeof meterDatabaseStatements>;
  let checkpointMeter: ReturnType<typeof meterDatabaseStatements>;
  let rootDir = "";

  beforeAll(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "paperclip-warm-prp-r3-"));
    vi.stubEnv("PAPERCLIP_HOME", join(rootDir, "home"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));
    pgDatabase = await startEmbeddedPostgresTestDatabase("paperclip-warm-prp-r3-");
    db = createDb(pgDatabase.connectionString);
    primaryMeter = meterDatabaseStatements(db, pgDatabase.connectionString);
    checkpointMeter = meterDatabaseStatements(checkpointDb(db), pgDatabase.connectionString);
  }, 60_000);

  afterAll(async () => {
    checkpointMeter?.uninstall();
    primaryMeter?.uninstall();
    await checkpointDb(db)?.$client.end({ timeout: 2 }).catch(() => undefined);
    await db?.$client.end({ timeout: 2 }).catch(() => undefined);
    await pgDatabase?.cleanup();
    vi.unstubAllEnvs();
    if (rootDir) await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
  }, 30_000);

  async function seedFixture() {
    const companyId = randomUUID();
    const userId = `r3-user-${randomUUID().slice(0, 8)}`;
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const sessionId = randomUUID();
    const runnerId = randomUUID();
    const contractId = randomUUID();
    const contractSha = "d".repeat(64);
    const now = new Date();

    await db.insert(authUsers).values({
      id: userId, name: "R3 Operator", email: `${userId}@paperclip.test`, emailVerified: true, createdAt: now, updatedAt: now,
    });
    await db.insert(companies).values({
      id: companyId, name: "R3 Test Co", issuePrefix: `R3${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner",
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "R3 Agent", role: "engineer", status: "active",
      adapterType: "paperclip_runner", adapterConfig: { provider: "codex" },
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "R3 Warm Issue", description: "Test issue description",
      status: "in_progress", assigneeAgentId: agentId, executionRunId: null, createdByUserId: userId,
    });
    await db.insert(completionContracts).values({
      id: contractId, companyId, issueId, revision: 1, schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "phase6-v1", risk: "standard", completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "rev-1", objective: "Respond quickly", criteria: [{ id: "c1", requirement: "done" }] },
      canonicalSha256: contractSha, createdByActorType: "system", createdByActorId: "test",
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, invocationSource: "on_demand", status: "running", runtimeMode: "native",
      nativeIssueId: issueId, nativeSessionId: sessionId, runnerInstanceId: runnerId, responsibleUserId: userId,
      completionContractId: contractId, completionContractSha256: contractSha, startedAt: now, createdAt: now, updatedAt: now,
    });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    await db.insert(nativeRunFinalizations).values({
      companyId, issueId, runId, phase: "executing", attempt: 1, leaseOwner: "controller-owner-1",
      leaseExpiresAt: new Date(Date.now() + 300_000), controllerBootId: "boot-r3-1", controllerPid: process.pid, controllerGeneration: 1,
    });
    return { companyId, userId, agentId, issueId, runId, sessionId, runnerId, contractId, contractSha };
  }

  it("executes owned pre-result checkpointSession in 1 atomic statement/wait with upgrade header verification and fails closed on lease takeover", async () => {
    const f = await seedFixture();
    const owner: NativeRunnerCheckpointOwner = {
      companyId: f.companyId,
      issueId: f.issueId,
      runId: f.runId,
      authorityRunId: f.runId,
      bootId: "boot-r3-1",
      leaseOwner: "controller-owner-1",
      generation: 1,
    };
    const cpDir = await mkdtemp(join(rootDir, "cp-"));
    const authority = new DurablePrpControlPlane({
      stateDirectory: cpDir,
      identity: {
        runId: f.runId,
        runnerInstanceId: f.runnerId,
        environmentLeaseId: randomUUID(),
        normalizedSessionId: f.sessionId,
        turnId: "turn-1",
        itemId: "item-1",
      },
      expectedRunnerVersion: "0.1.0-test",
      expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
    });
    authority.setCheckpointPersistence(nativeRunnerCheckpointWriter(db as Db, owner));
    await authority.flushCheckpoint();
    await authority.stop();

    const port = new PaperclipControlPlanePort(
      db as Db,
      {
        companyId: f.companyId,
        issueId: f.issueId,
        runId: f.runId,
        agentId: f.agentId,
        sessionId: f.sessionId,
        completionContractId: f.contractId,
        completionContractSha256: f.contractSha,
        sourceInstanceId: f.runnerId,
        controlPlaneSourceInstanceId: "cp-source-1",
      },
      {
        nativeRecovery: {
          owner,
          compatibility: {
            adapterType: "paperclip_runner",
            providerKind: "codex",
            configDigest: "cfg-digest-1",
          } as never,
        },
      },
    );
    await port.openRun({
      identity: {
        companyId: f.companyId,
        issueId: f.issueId,
        runId: f.runId,
        agentId: f.agentId,
        sessionId: f.sessionId,
      },
      backendKind: "runner",
      sourceInstanceId: f.runnerId,
    });

    const snapshot: PersistedNativeSession = {
      schema: "paperclip.persisted-native-session.v1",
      backendKind: "codex_app_server",
      sessionId: f.sessionId,
      providerSessionId: "provider-thread-1",
      identity: {
        companyId: f.companyId,
        issueId: f.issueId,
        runId: f.runId,
        agentId: f.agentId,
        sessionId: f.sessionId,
      },
      workingDirectory: "/tmp",
      lastSeenSourceSeq: 0,
      pendingToolCalls: [],
      terminalTurns: [],
      semanticResult: null,
      terminal: null,
    } as never;

    const before = primaryMeter.read();
    await port.checkpointSession(snapshot);
    const after = primaryMeter.read();
    expect(after.transactions - before.transactions).toBe(0);
    expect(after.statements - before.statements).toBe(1);
    expect(after.waits - before.waits).toBe(1);

    const [savedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect(savedRun?.sessionIdAfter).toBe("provider-thread-1");
    expect(savedRun?.nativePhase).toBe("observed");
    expect(savedRun?.runnerProfileJson).toMatchObject({
      sessionCheckpoint: { providerSessionId: "provider-thread-1" },
      nativeControllerRecovery: expect.objectContaining({
        checkpoint: {
          runId: f.runId,
          runnerInstanceId: f.runnerId,
          normalizedSessionId: f.sessionId,
        },
      }),
    });

    // Revoking lease ownership before a subsequent pre-submit checkpoint must fail closed without updating heartbeat_runs.
    await db
      .update(nativeRunFinalizations)
      .set({ leaseOwner: "takeover-owner-2", controllerGeneration: 2 })
      .where(eq(nativeRunFinalizations.runId, f.runId));

    await expect(
      port.checkpointSession({ ...snapshot, providerSessionId: "unauthorized-thread-2" }),
    ).rejects.toThrow("native_runner_checkpoint_owner_lost");

    const [unchangedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect(unchangedRun?.sessionIdAfter).toBe("provider-thread-1");
  });

  it("executes resolveNativeRunnerWakeAttachmentSelections in 1 statement/wait and overlaps warm prepareWakeAttachmentPrompt with onSession while fencing startTurn on checkpointSession", async () => {
    const f = await seedFixture();
    const assetId = randomUUID();
    const attachmentId = randomUUID();
    await db.insert(assets).values({
      id: assetId,
      companyId: f.companyId,
      provider: "local_disk",
      objectKey: `test/${assetId}.png`,
      contentType: "image/png",
      byteSize: 64,
      sha256: "e".repeat(64),
      originalFilename: "screen.png",
      createdByUserId: f.userId,
    });
    await db.insert(issueAttachments).values({
      id: attachmentId,
      companyId: f.companyId,
      issueId: f.issueId,
      assetId,
      issueLevel: true,
    });

    const preWake = primaryMeter.read();
    const selections = await resolveNativeRunnerWakeAttachmentSelections({
      db: db as Db,
      binding: {
        companyId: f.companyId,
        issueId: f.issueId,
        runId: f.runId,
        agentId: f.agentId,
      },
    });
    const postWake = primaryMeter.read();
    expect(postWake.statements - preWake.statements).toBe(1);
    expect(postWake.waits - preWake.waits).toBe(1);
    expect(selections).toEqual([{ id: attachmentId, commentId: null }]);

    // Prove deterministic overlap of onSession's async tail with prepareWakeAttachmentPrompt
    // AND strict pre-submit ownership fence before session.startTurn (zero timers).
    const order: string[] = [];
    let boundSession: NativeSession | null = null;
    let releaseOnSessionDbRead!: () => void;
    const onSessionDbGate = new Promise<void>((resolve) => {
      releaseOnSessionDbRead = resolve;
    });

    const startTurnCalls: string[] = [];
    let activeIdentity: ReturnType<NativeSession["identity"]> = {
      companyId: f.companyId,
      issueId: f.issueId,
      runId: randomUUID(),
      agentId: f.agentId,
      sessionId: f.sessionId,
    };
    const makeEventsForRun = (targetRunId: string) => {
      const terminalEvent = {
        schema: "paperclip.prp.event.v1" as const,
        schemaVersion: 1 as const,
        eventType: "turn.completed" as const,
        priority: 0 as const,
        emittedAt: new Date().toISOString(),
        sourceKind: "runner" as const,
        sourceInstanceId: f.runnerId,
        sourceEventId: `ev-term-${targetRunId}`,
        sourceSeq: 2,
        runId: targetRunId,
        normalizedSessionId: f.sessionId,
        turnId: "turn-warm-r3",
        itemId: null,
        payload: { providerTerminalObserved: true },
      };
      const resultEvent = {
        ...terminalEvent,
        eventType: "run.result.proposed" as const,
        sourceEventId: `ev-res-${targetRunId}`,
        sourceSeq: 1,
        payload: {
          schema: "paperclip.run_result.v1",
          reportedWorkDisposition: "done",
          summary: "done",
          completionClaim: {
            contractRevision: "rev-1",
            objectiveSatisfied: true,
            criteria: [{ criterionId: "c1", status: "satisfied", evidenceRefs: ["check:r3"] }],
            remainingWork: [],
          },
          evidence: [{ ref: "check:r3" }],
          verification: [{ commandOrCheck: "r3", status: "passed" }],
          attentionRequests: [],
          artifacts: [],
        },
      };
      return { resultEvent, terminalEvent };
    };
    let resolveTurnEvents!: () => void;
    let turnStartedGate = new Promise<void>((resolve) => {
      resolveTurnEvents = resolve;
    });

    const existingSession: NativeSession = {
      identity: () => activeIdentity,
      capabilities: async () => ({ multiRun: true }) as never,
      attachRun: async ({ identity }) => {
        activeIdentity = identity;
        turnStartedGate = new Promise<void>((resolve) => {
          resolveTurnEvents = resolve;
        });
      },
      snapshot: async () =>
        ({
          schema: "paperclip.persisted-native-session.v1",
          backendKind: "runner",
          sessionId: f.sessionId,
          providerSessionId: "prov-1",
          identity: activeIdentity,
          workingDirectory: "/tmp",
          lastSeenSourceSeq: 0,
          pendingToolCalls: [],
          terminalTurns: [],
          semanticResult: null,
          terminal: {
            schema: "paperclip.prp.terminal.v1",
            turnTerminalState: "completed",
            runTerminalState: "succeeded",
            reportedWorkDisposition: "done",
          },
        }) as never,
      startTurn: async (turn) => {
        order.push("startTurn");
        startTurnCalls.push(turn.message.text);
        resolveTurnEvents();
        return { turnId: "turn-warm-r3" };
      },
      events: async function* () {
        await turnStartedGate;
        const { resultEvent, terminalEvent } = makeEventsForRun(activeIdentity.runId);
        yield resultEvent as unknown as PrpEvent;
        yield terminalEvent as unknown as PrpEvent;
      },
      result: async () => null,
      close: async () => undefined,
    };

    const backend: NativeSessionBackend = {
      descriptor: async () =>
        ({
          kind: "runner",
          name: "test-codex",
          version: "1.0.0",
          runtimeContextCapabilities: { instructions: "native", skills: "native", mcp: "native" },
        }) as never,
      openSession: async () => existingSession,
    };

    let takeoverBeforeStartTurn = false;
    const makeExecutionInput = (runId: string) =>
      ({
        schema: "paperclip.native-execution-input.v1",
        binding: {
          companyId: f.companyId,
          issueId: f.issueId,
          runId,
          agentId: f.agentId,
          executionWorkspaceId: randomUUID(),
        },
        task: {
          identifier: "R3-1",
          title: "R3",
          description: null,
          prompt: "Hello warm turn",
          workMode: "standard",
        },
        workspace: {
          cwd: "/tmp",
          repoUrl: null,
          repoRef: null,
          branchName: null,
        },
        session: {
          normalizedSessionId: f.sessionId,
          driverKind: "codex_app_server",
          protocolVersion: 1,
          lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
        },
        provider: { kind: "codex", model: "gpt-5" },
        completionContract: {
          id: f.contractId,
          sha256: f.contractSha,
          schemaVersion: "paperclip.completion-contract.v1",
          contract: {
            revision: "rev-1",
            objective: "Respond quickly",
            criteria: [{ id: "c1", requirement: "done" }],
          },
        },
        interactionResponses: [],
        credentialBindings: [],
      }) as never;

    await executeNativeSession({
      input: makeExecutionInput(f.runId),
      backend,
      existingSession,
      keepSessionOpen: true,
      runnerInstanceId: f.runnerId,
      controlPlaneInstanceId: "cp-1",
      controlPlane: {
        openRun: async () => undefined,
        checkpointSession: async () => {
          order.push("checkpointSession");
          if (takeoverBeforeStartTurn) {
            throw new Error("native_runner_checkpoint_owner_lost");
          }
        },
        appendEvent: async (ev: { sourceSeq?: number }) => ({
          cursor: ev.sourceSeq ?? 1,
          highestContiguousSourceSeq: ev.sourceSeq ?? 1,
          disposition: "committed" as const,
        }),
        completeRun: async () => undefined,
        replayEvents: async () => ({ events: [], highestContiguousSourceSeq: 0 }),
      } as never,
      onSession: async (session: NativeSession | null) => {
        if (!session) return;
        boundSession = session;
        order.push("onSession:sync_bound");
        await onSessionDbGate;
        order.push("onSession:resolved");
      },
      prepareWakeAttachmentPrompt: async () => {
        expect(boundSession).toBe(existingSession);
        order.push("prepareWakeAttachmentPrompt:started_while_onSession_pending");
        releaseOnSessionDbRead();
        return "Attached file: screen.png";
      },
    });

    expect(order[0]).toBe("onSession:sync_bound");
    expect(order[1]).toBe("prepareWakeAttachmentPrompt:started_while_onSession_pending");
    expect(order[2]).toBe("onSession:resolved");
    expect(order[3]).toBe("checkpointSession");
    expect(order[4]).toBe("startTurn");
    expect(startTurnCalls[0]).toContain("Attached file: screen.png");

    // Regression for lease takeover before startTurn: if checkpointSession fails after
    // overlapped onSession + prepareWakeAttachmentPrompt, startTurn MUST NOT execute.
    startTurnCalls.length = 0;
    takeoverBeforeStartTurn = true;
    const takeoverRunId = randomUUID();
    await expect(
      executeNativeSession({
        input: makeExecutionInput(takeoverRunId),
        backend,
        existingSession,
        keepSessionOpen: true,
        runnerInstanceId: f.runnerId,
        controlPlaneInstanceId: "cp-1",
        controlPlane: {
          openRun: async () => undefined,
          checkpointSession: async () => {
            throw new Error("native_runner_checkpoint_owner_lost");
          },
          appendEvent: async (ev: { sourceSeq?: number }) => ({
            cursor: ev.sourceSeq ?? 1,
            highestContiguousSourceSeq: ev.sourceSeq ?? 1,
            disposition: "committed" as const,
          }),
          completeRun: async () => undefined,
          replayEvents: async () => ({ events: [], highestContiguousSourceSeq: 0 }),
        } as never,
        onSession: async () => undefined,
        prepareWakeAttachmentPrompt: async () => "Attached file: screen.png",
      }),
    ).rejects.toThrow("native_runner_checkpoint_owner_lost");
    expect(startTurnCalls).toHaveLength(0);
  });

  it("verifies cached-offer skill access in 1 DB statement with prefetchedRun and fails closed when skill access is deleted", async () => {
    const f = await seedFixture();
    const instrContent = Buffer.from("# Agent Instructions\n", "utf8");
    const instrBundle = await materializeAsset([{ path: "AGENTS.md", content: instrContent, mode: 0o444 }]);

    const createdSkill = await companySkillService(db as Db).createLocalSkill(f.companyId, {
      name: "R3 Fast Skill",
    });
    const actor = {
      type: "agent" as const,
      companyId: f.companyId,
      agentId: f.agentId,
      runId: f.runId,
      source: "agent_jwt" as const,
      onBehalfOfUserId: f.userId,
    };
    const installed = await readInstalledSkills(
      db as Db,
      skillAccessService(db as Db, actor),
      f.companyId,
      { keys: new Set([createdSkill.key]) },
    );
    const installedItem = installed[0]!;
    const versionId = installedItem.version!.id;
    const receipt = installedItem.version!.runtimeReceipt!;
    const materializedSkills = [
      {
        key: createdSkill.key,
        runtimeName: createdSkill.slug,
        versionId,
        bundle: {
          schema: NATIVE_RUNTIME_ASSET_SCHEMA,
          rootPath: instrBundle.rootPath,
          digest: receipt.digest,
          manifestDigest: receipt.manifestDigest,
          fileCount: receipt.fileCount,
          totalBytes: receipt.totalBytes,
        },
      },
    ];

    const withoutAggregate = {
      prompt: {
        revision: PAPERCLIP_EXECUTION_PROMPT_REVISION,
        text: PAPERCLIP_EXECUTION_PROMPT,
        digest: nativeRuntimePromptDigest(),
      },
      instructions: {
        entryPath: "AGENTS.md",
        bundle: instrBundle,
      },
      skills: materializedSkills,
      mcp: nativeRuntimeContextFixture().mcp,
    };
    const runtimeContext = {
      ...withoutAggregate,
      aggregateDigest: canonicalNativeRuntimeContextDigest(withoutAggregate),
    };
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: { skillVersions: { [createdSkill.key]: versionId } } })
      .where(eq(heartbeatRuns.id, f.runId));

    const makeOp = (runId: string) =>
      ({
        kind: "prepare",
        projectIds: [],
        requirements: {
          schema: "paperclip.runner.launch-requirements.v1",
          identity: {
            runnerInstanceId: f.runnerId,
            environmentLeaseId: randomUUID(),
            runId,
            normalizedSessionId: f.sessionId,
            turnId: "t1",
            itemId: "i1",
          },
          provider: "codex",
          model: "gpt-5",
          instructions: "instructions",
          runtimeContext,
          settings: {},
          approvalPolicy: "never",
          readOnly: false,
          preparedConversation: true,
          includeCollaborationModeInstructions: true,
        },
      }) as never;

    const taskId = `task_${randomUUID()}`;
    await preparePluginAssets(
      db as Db,
      { companyId: f.companyId, runId: f.runId, agentId: f.agentId },
      taskId,
      makeOp(f.runId),
      { version: 2, deadline: Date.now() + 30_000 },
      async () => ({
        kind: "prepared",
        taskId,
        projectAuthChecked: true,
        launch: {
          configurationId: "cfg-1",
          requirementsDigest: `sha256:${"a".repeat(64)}`,
          provider: { kind: "codex" },
        },
      }),
    );

    // Turn 2 with prefetchedRun executes cached-offer skill access check in 1 single DB statement/wait (skipping SELECT heartbeat_runs)
    const beforeWarm = primaryMeter.read();
    await preparePluginAssets(
      db as Db,
      { companyId: f.companyId, runId: f.runId, agentId: f.agentId },
      taskId,
      makeOp(f.runId),
      {
        version: 2,
        deadline: Date.now() + 30_000,
        prefetchedRun: {
          responsibleUserId: f.userId,
          contextSnapshot: { skillVersions: { [createdSkill.key]: versionId } },
        },
      },
      async () => ({
        kind: "prepared",
        taskId,
        projectAuthChecked: true,
        launch: {
          configurationId: "cfg-2",
          requirementsDigest: `sha256:${"a".repeat(64)}`,
          provider: { kind: "codex" },
        },
      }),
    );
    const afterWarm = primaryMeter.read();
    expect(afterWarm.statements - beforeWarm.statements).toBe(1);
    expect(afterWarm.waits - beforeWarm.waits).toBe(1);

    // Deleting the skill from the company library must fail closed even on a warm cached offer
    await db.delete(companySkills).where(eq(companySkills.id, createdSkill.id));
    await expect(
      preparePluginAssets(
        db as Db,
        { companyId: f.companyId, runId: f.runId, agentId: f.agentId },
        taskId,
        makeOp(f.runId),
        {
          version: 2,
          deadline: Date.now() + 30_000,
          prefetchedRun: {
            responsibleUserId: f.userId,
            contextSnapshot: { skillVersions: { [createdSkill.key]: versionId } },
          },
        },
        async () => ({
          kind: "prepared",
          taskId,
          projectAuthChecked: true,
          launch: {
            configurationId: "cfg-3",
            requirementsDigest: `sha256:${"a".repeat(64)}`,
            provider: { kind: "codex" },
          },
        }),
      ),
    ).rejects.toThrow(/unavailable for recovery/i);
  });

  it("executes settled-owner warm handoff checkpoint save in 1 atomic statement/wait with recovery signals", async () => {
    const f = await seedFixture();
    const owner: NativeRunnerCheckpointOwner = {
      companyId: f.companyId,
      issueId: f.issueId,
      runId: f.runId,
      authorityRunId: f.runId,
      bootId: "boot-r3-1",
      leaseOwner: "controller-owner-1",
      generation: 1,
    };
    const cpDir = await mkdtemp(join(rootDir, "cp-settled-"));
    const leaseId = randomUUID();
    const authority = new DurablePrpControlPlane({
      stateDirectory: cpDir,
      identity: {
        runId: f.runId,
        runnerInstanceId: f.runnerId,
        environmentLeaseId: leaseId,
        normalizedSessionId: f.sessionId,
        turnId: "turn-1",
        itemId: "item-1",
      },
      expectedRunnerVersion: "0.1.0-test",
      expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
    });
    authority.setCheckpointPersistence(nativeRunnerCheckpointWriter(db as Db, owner));
    await authority.flushCheckpoint();

    // Finalize run 1 (setting resultId and expiring its active lease) while keeping issue attached to run 1 / successor
    const resultId = randomUUID();
    await db.insert(nativeRunResults).values({
      id: resultId,
      companyId: f.companyId,
      issueId: f.issueId,
      runId: f.runId,
      completionContractId: f.contractId,
      serverFingerprint: "fp-r3-1",
      schemaStatus: "valid",
      resultJson: { schema: "paperclip.run_result.v1", summary: "ok" },
      canonicalSha256: "b".repeat(64),
    });
    await db
      .update(nativeRunFinalizations)
      .set({
        resultId,
        phase: "committed",
        leaseExpiresAt: new Date(Date.now() - 1_000),
      })
      .where(eq(nativeRunFinalizations.runId, f.runId));

    // First flush after lease expiry marks leaseExpiredOrSettled = true and saves via 1-statement fast path
    authority.queueCommand("session.snapshot", {}, "cmd_settled_1", false);
    await authority.flushCheckpoint();

    // Second maintenance command flush on the settled predecessor executes in 1 single statement/wait (0 transactions)
    const wakes: string[] = [];
    const unsubscribe = subscribeDatabaseWork(
      db,
      DELIVERY_QUEUES.nativeProcessSessions,
      (event) => wakes.push(event),
    );
    const beforeCp = checkpointMeter.read();
    try {
      authority.queueCommand("session.snapshot", {}, "cmd_settled_2", false);
      await authority.flushCheckpoint();
    } finally {
      unsubscribe();
      await authority.stop();
    }
    const afterCp = checkpointMeter.read();
    expect(afterCp.transactions - beforeCp.transactions).toBe(0);
    expect(afterCp.statements - beforeCp.statements).toBe(1);
    expect(afterCp.waits - beforeCp.waits).toBe(1);
    expect(wakes).toEqual(["intent", "settled"]);

    // Verify warm prepared lease identity dedupe skips duplicate syncAttachedPluginTaskLeaseIdentity UPDATE (0 statements)
    const identity = { runnerInstanceId: f.runnerId, environmentLeaseId: leaseId, runId: f.runId, normalizedSessionId: f.sessionId, turnId: "turn-1", itemId: "item-1" };
    const storedIdentity = { runnerId: f.runnerId, leaseId, runId: f.runId, sessionId: f.sessionId, turnId: "turn-1", itemId: "item-1" };
    const binding = { companyId: f.companyId, leaseId, runId: f.runId, taskId: "task-r3-1" };
    const activeScope = new AbortController();
    noteWarmPreparedLeaseIdentitySynced(db as Db, binding, storedIdentity, { signal: activeScope.signal });
    const beforeSync = primaryMeter.read();
    await syncAttachedPluginTaskLeaseIdentity(db as Db, binding, identity);
    const afterSync = primaryMeter.read();
    expect(afterSync.statements - beforeSync.statements).toBe(0);
    expect(afterSync.waits - beforeSync.waits).toBe(0);

    // Proof is operation-scoped: aborting the signal or clearing on retirement prevents skipping lease checks.
    const abortController = new AbortController();
    noteWarmPreparedLeaseIdentitySynced(db as Db, binding, storedIdentity, { signal: abortController.signal });
    abortController.abort(new Error("lease_retiring"));
    await expect(syncAttachedPluginTaskLeaseIdentity(db as Db, binding, identity)).rejects.toThrow();

    // Warm reuse without an active startup NativeExecutionContext (`scope: undefined`) also records and consumes once.
    noteWarmPreparedLeaseIdentitySynced(db as Db, binding, storedIdentity);
    const beforeNoCtxSync = primaryMeter.read();
    await syncAttachedPluginTaskLeaseIdentity(db as Db, binding, identity);
    const afterNoCtxSync = primaryMeter.read();
    expect(afterNoCtxSync.statements - beforeNoCtxSync.statements).toBe(0);

    const retireScope = new AbortController();
    noteWarmPreparedLeaseIdentitySynced(db as Db, binding, storedIdentity, { signal: retireScope.signal });
    clearWarmPreparedLeaseIdentitySynced(db as Db, { companyId: f.companyId, leaseId });
    await expect(syncAttachedPluginTaskLeaseIdentity(db as Db, binding, identity)).rejects.toThrow();
  });

  it.each(["detach", "abort"] as const)(
    "revokes an in-flight non-mock nativeRecovery pre-result checkpoint during a heartbeat_runs lock wait on %s",
    async (reason) => {
      const f = await seedFixture();
      let detached = false;
      const controller = new AbortController();
      const identity = {
        companyId: f.companyId, issueId: f.issueId, runId: f.runId, agentId: f.agentId, sessionId: f.sessionId,
      };
      const port = new PaperclipControlPlanePort(
        db as Db,
        {
          ...identity,
          completionContractId: f.contractId,
          completionContractSha256: f.contractSha,
          sourceInstanceId: f.runnerId,
          controlPlaneSourceInstanceId: `cp-${f.runId}`,
        },
        {
          assertControllerActive: () => { if (detached) throw new Error("controller_detached"); },
          nativeRecovery: {
            compatibility: { adapterType: "paperclip_runner", providerKind: "codex", configDigest: "cfg-digest-1" } as never,
            owner: {
              companyId: f.companyId, issueId: f.issueId, runId: f.runId, authorityRunId: f.runId,
              bootId: "boot-r3-1", leaseOwner: "controller-owner-1", generation: 1,
            },
          },
        },
      );
      await port.openRun({ identity, backendKind: "runner", sourceInstanceId: f.runnerId });
      const snapshot: PersistedNativeSession = {
        backendKind: "runner",
        driverKind: "codex_app_server",
        sessionId: f.sessionId,
        identity,
      };
      let pending: Promise<unknown> | undefined;
      await db.transaction(async (tx) => {
        await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)).for("update");
        const [backend] = (await tx.execute(sql`select pg_backend_pid() as pid`)) as unknown as Array<{ pid: number }>;
        pending = port.checkpointSession(snapshot, { signal: controller.signal }).then(() => null, (error) => error);
        await vi.waitFor(async () => {
          const [state] = (await db.execute(sql`select exists (
            select 1 from pg_stat_activity where ${backend!.pid} = any(pg_blocking_pids(pid))
          ) as waiting`)) as unknown as Array<{ waiting: boolean }>;
          expect(state?.waiting).toBe(true);
        }, { timeout: 10_000, interval: 10 });
        if (reason === "detach") detached = true;
        else controller.abort(new Error("controller_detached"));
      });
      expect(await pending).toMatchObject({ message: "controller_detached" });
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      expect(run?.runnerProfileJson?.sessionCheckpoint).toBeUndefined();
    },
  );

  it("executes locally controller-stamped warm in-prepare project-auth prepare + syncAttachedPluginTaskLeaseIdentity in 1 DB statement, revokes on local release, and re-verifies Postgres post-RPC on unstamped/foreign-boot leases", async () => {
    const f = await seedFixture();
    const pluginId = randomUUID(), pluginKey = `warm-r4-${pluginId.slice(0, 8)}`;
    const environmentId = randomUUID(), projectId = randomUUID(), leaseId = randomUUID();
    const run2Id = randomUUID(), run3Id = randomUUID(), taskId = `task_${randomUUID()}`;
    await db.insert(projects).values({ id: projectId, companyId: f.companyId, name: "R4 Proj", status: "in_progress" });
    await db.insert(plugins).values({
      id: pluginId, pluginKey, packageName: pluginKey, version: "1.0.0", apiVersion: 1, categories: ["automation"],
      status: "ready", installOrder: 1,
      manifestJson: {
        id: pluginKey, apiVersion: 1, version: "1.0.0", displayName: "R4 Driver", description: "Test", author: "Paperclip",
        categories: ["automation"], capabilities: ["environment.drivers.register"], entrypoints: { worker: "dist/w.js" },
        environmentDrivers: [{ driverKey: "tasks", displayName: "Tasks", supportsTasks: true }],
      } as never,
    });
    await db.insert(environments).values({
      id: environmentId, name: `Env ${environmentId.slice(0, 6)}`, driver: "plugin", status: "active",
      config: { pluginKey, driverKey: "tasks", driverConfig: {} },
    });
    await db.insert(heartbeatRuns).values([
      { id: run2Id, companyId: f.companyId, agentId: f.agentId, status: "running", runtimeMode: "native", nativeIssueId: f.issueId, nativeSessionId: f.sessionId, runnerInstanceId: f.runnerId, completionContractId: f.contractId, completionContractSha256: f.contractSha },
      { id: run3Id, companyId: f.companyId, agentId: f.agentId, status: "running", runtimeMode: "native", nativeIssueId: f.issueId, nativeSessionId: f.sessionId, runnerInstanceId: f.runnerId, completionContractId: f.contractId, completionContractSha256: f.contractSha },
    ]);
    await db.insert(environmentLeases).values({
      id: leaseId, companyId: f.companyId, environmentId, issueId: f.issueId, heartbeatRunId: run2Id,
      provider: `plugin:${pluginKey}:tasks`, providerLeaseId: taskId, leasePolicy: "reuse_by_environment",
      status: "active", expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      metadata: withEnvironmentLeaseController({
        driver: "plugin", pluginId, pluginKey, driverKey: "tasks", runnerTaskLease: true, runnerTaskReused: true,
        runnerTaskDispatched: true, runnerTaskProjectIds: [projectId],
        runnerTaskProjectAuthValidation: { configurationId: "cfg-r1", provider: "openai", projectIds: [projectId] },
        runnerTaskIdentity: { runnerId: f.runnerId, leaseId, runId: f.runId, sessionId: f.sessionId, turnId: "t1", itemId: "t1" },
      }),
    });
    const makeReqs = (runId: string, turnId: string) => ({
      schema: "paperclip.runner.launch-requirements.v1" as const,
      identity: { runnerInstanceId: f.runnerId, environmentLeaseId: leaseId, runId, normalizedSessionId: f.sessionId, turnId, itemId: turnId },
      provider: "codex" as const, model: "gpt-5", instructions: "hi", runtimeContext: null, settings: {},
      approvalPolicy: "never" as const, readOnly: false, preparedConversation: true, includeCollaborationModeInstructions: true,
    });
    let failRpc = false;
    let workerAvailable = true;
    let midPrepareHook: (() => Promise<void>) | null = null;
    const workers = {
      getWorker: () => (workerAvailable ? { processToken: "tok-1", supportedMethods: ["environmentTask"] } : undefined),
      call: vi.fn(async (_id: string, _m: string, params: unknown) => {
        if (midPrepareHook) await midPrepareHook();
        if (failRpc) throw new Error("rpc_failed");
        const reqs = ((params as { operation: { requirements: ReturnType<typeof makeReqs> } }).operation).requirements;
        return {
          kind: "prepared", taskId, projectAuthChecked: true,
          launch: {
            configurationId: `cfg-${reqs.identity.runId}`, requirementsDigest: runnerLaunchRequirementsDigest(reqs as never),
            provider: createRunnerProviderLaunch(reqs as never, { options: { codexArgs: ["app-server"] }, root: rootDir, cwd: rootDir, codexHome: rootDir, codexCommand: process.execPath, providerNodeCommand: process.execPath, opencodeProxyPath: "", acpxSidecarPath: "" }),
          },
        };
      }),
    };
    // Warm Turn 2 & Turn 3 (stamped with this live controller process's leaseController) execute in 1 total DB statement/wait!
    const r2Reqs = makeReqs(run2Id, "t2");
    const beforeR2 = primaryMeter.read();
    await executeEnvironmentTask(db as Db, workers as never, {
      companyId: f.companyId, leaseId, expectedTaskId: taskId,
      operation: { kind: "prepare", projectIds: [projectId], priorIdentity: makeReqs(f.runId, "t1").identity, requirements: r2Reqs },
    });
    await syncAttachedPluginTaskLeaseIdentity(db as Db, { companyId: f.companyId, leaseId, runId: run2Id, taskId }, r2Reqs.identity as never);
    const afterR2 = primaryMeter.read();
    expect(afterR2.statements - beforeR2.statements).toBe(1);
    expect(afterR2.waits - beforeR2.waits).toBe(1);
    await db.update(environmentLeases).set({ heartbeatRunId: run3Id }).where(eq(environmentLeases.id, leaseId));

    const r3Reqs = makeReqs(run3Id, "t3");
    const before = primaryMeter.read();
    await executeEnvironmentTask(db as Db, workers as never, {
      companyId: f.companyId, leaseId, expectedTaskId: taskId,
      operation: { kind: "prepare", projectIds: [projectId], priorIdentity: r2Reqs.identity, requirements: r3Reqs },
    });
    await syncAttachedPluginTaskLeaseIdentity(db as Db, { companyId: f.companyId, leaseId, runId: run3Id, taskId }, r3Reqs.identity as never);
    const after = primaryMeter.read();
    expect(after.statements - before.statements).toBe(1);
    expect(after.waits - before.waits).toBe(1);

    // Fail-closed: if the prepare RPC throws after preserving validation, both the sync proof and validation are cleared.
    failRpc = true;
    await expect(executeEnvironmentTask(db as Db, workers as never, {
      companyId: f.companyId, leaseId, expectedTaskId: taskId,
      operation: { kind: "prepare", projectIds: [projectId], priorIdentity: r3Reqs.identity, requirements: r3Reqs },
    })).rejects.toThrow();
    const [leaseAfterFail] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
    expect(leaseAfterFail?.metadata?.runnerTaskProjectAuthValidation).toBeUndefined();

    // Fail-closed (Greptile P2): if the worker becomes unavailable right after WARM_ATTACHMENT_PREPARE_FAST_SQL preserves validation, cleanup strips it.
    failRpc = false;
    const reseedActiveValidation = async (foreignController = false) => {
      await db.update(environmentLeases).set({
        status: "active", releasedAt: null, cleanupStatus: null, heartbeatRunId: run3Id,
        metadata: sql`(coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'leaseController') || ${JSON.stringify(
          foreignController
            ? {
                leaseController: { bootId: randomUUID(), pid: 999999, hostHash: "foreign-host", processStartedAt: null },
                runnerTaskProjectAuthValidation: { configurationId: "cfg-r3", provider: "openai", projectIds: [projectId] },
              }
            : withEnvironmentLeaseController({
                runnerTaskProjectAuthValidation: { configurationId: "cfg-r3", provider: "openai", projectIds: [projectId] },
              }),
        )}::jsonb`,
      }).where(eq(environmentLeases.id, leaseId));
    };
    await reseedActiveValidation();
    workerAvailable = false;
    await expect(executeEnvironmentTask(db as Db, workers as never, {
      companyId: f.companyId, leaseId, expectedTaskId: taskId,
      operation: { kind: "prepare", projectIds: [projectId], priorIdentity: r3Reqs.identity, requirements: r3Reqs },
    })).rejects.toThrow("Plugin-provided Runner execution provider unavailable");
    workerAvailable = true;
    const [leaseAfterWorkerExit] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
    expect(leaseAfterWorkerExit?.metadata?.runnerTaskProjectAuthValidation).toBeUndefined();

    // Cross-module & cross-server release protection (Greptile P1): mid-prepare releaseLease, releaseLeasesForRun, and silent cross-server SQL release (even without any pub/sub message) fail post-RPC ownership verification and strip preserved validation.
    const envsSvc = environmentService(db as Db);
    const broadcasted: PeerCacheInvalidationEnvelope[] = [];
    const detachPeer = attachCacheInvalidationPeerTransport({
      localBootId: "boot-local-r4",
      broadcast: (env) => { broadcasted.push(env); },
    });
    try {
      let currentPrior = r3Reqs.identity;
      for (const releaseMode of ["releaseLease", "releaseLeasesForRun"] as const) {
        await reseedActiveValidation(false);
        const turnReqs = makeReqs(run3Id, `t-${releaseMode}`);
        let statementsBeforeHook = 0;
        const beforePrepare = primaryMeter.read();
        midPrepareHook = async () => {
          statementsBeforeHook = primaryMeter.read().statements - beforePrepare.statements;
          if (releaseMode === "releaseLease") await envsSvc.releaseLease(leaseId);
          else await envsSvc.releaseLeasesForRun(run3Id);
        };
        await executeEnvironmentTask(db as Db, workers as never, {
          companyId: f.companyId, leaseId, expectedTaskId: taskId,
          operation: { kind: "prepare", projectIds: [projectId], priorIdentity: currentPrior, requirements: turnReqs },
        });
        expect(statementsBeforeHook).toBe(1);
        currentPrior = turnReqs.identity;
        const beforeReleasedSync = primaryMeter.read();
        await expect(
          syncAttachedPluginTaskLeaseIdentity(db as Db, { companyId: f.companyId, leaseId, runId: run3Id, taskId }, turnReqs.identity as never),
        ).rejects.toThrow(/native_portable_task_ownership_unverified/);
        expect(primaryMeter.read().statements - beforeReleasedSync.statements).toBeGreaterThanOrEqual(1);
      }
      // Foreign-boot / unstamped lease: post-RPC Postgres ownership check catches silent cross-server release directly.
      await reseedActiveValidation(true);
      const foreignReqs = makeReqs(run3Id, "t-foreign");
      midPrepareHook = async () => {
        await db.$client.unsafe(`update environment_leases set status = 'released', released_at = now() where id = $1::uuid`, [leaseId]);
      };
      await expect(executeEnvironmentTask(db as Db, workers as never, {
        companyId: f.companyId, leaseId, expectedTaskId: taskId,
        operation: { kind: "prepare", projectIds: [projectId], priorIdentity: currentPrior, requirements: foreignReqs },
      })).rejects.toThrow(/Plugin-provided Runner execution operation unavailable/);
      const [leaseAfterForeignRelease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
      expect(leaseAfterForeignRelease?.metadata?.runnerTaskProjectAuthValidation).toBeUndefined();
      await expect(
        syncAttachedPluginTaskLeaseIdentity(db as Db, { companyId: f.companyId, leaseId, runId: run3Id, taskId }, foreignReqs.identity as never),
      ).rejects.toThrow(/native_portable_task_ownership_unverified/);
      expect(broadcasted.some((e) => e.scope === "environment_leases" && e.companyId === f.companyId)).toBe(true);
    } finally {
      midPrepareHook = null;
      detachPeer();
      cacheInvalidationBus.resetForTests();
    }
  });
});
