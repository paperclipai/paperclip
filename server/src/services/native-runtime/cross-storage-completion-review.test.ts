import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  completionContracts,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  plugins,
  projectWorkspaces,
  projects,
  workAssessments,
  type Db,
} from "@paperclipai/db";
import { buildProjectMentionHref } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createPluginWorkspaceFixture } from "../../__tests__/helpers/plugin-workspaces.js";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { getDefaultCloudTrialInferenceController } from "../cloud-trial-inference.js";
import { companySkillService } from "../company-skills.js";
import { buildExecutionWorkspaceAdapterConfig } from "../execution-workspace-policy.js";
import { executionWorkspaceService } from "../execution-workspaces.js";
import { environmentRunOrchestrator } from "../environment-run-orchestrator.js";
import { buildEnvironmentLeaseContext } from "../environment-runtime.js";
import { environmentService } from "../environments.js";
import { instanceSettingsService } from "../instance-settings.js";
import { issueThreadInteractionService } from "../issue-thread-interactions.js";
import { secretService } from "../secrets.js";
import { selectHeartbeatEnvironment } from "../heartbeat/environment-selection.js";
import { prepareHeartbeatExecutionConfiguration } from "../heartbeat/execution-configuration.js";
import { createHeartbeatRunState } from "../heartbeat/run-state.js";
import { prepareHeartbeatSession } from "../heartbeat/session-preparation.js";
import {
  prepareHeartbeatWorkspace,
  type HeartbeatWorkspacePreparationInput,
} from "../heartbeat/workspace-preparation.js";
import { createHeartbeatWorkspaceResolver } from "../heartbeat/workspaces.js";
import { workspaceOperationService } from "../workspace-operations.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";
import { currentNativeControllerIdentity } from "./native-restart-recovery.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { attemptNativeWorkspaceFinalization } from "./native-workspace-finalizer.js";
import { NATIVE_STATUS_ARBITER_POLICY_VERSION } from "./status-arbiter.js";
import { commitNativeStatusDecision } from "./status-decision-committer.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl(
  "PAPERCLIP_CROSS_STORAGE_COMPLETION_REVIEW_TEST_DATABASE_URL",
);
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("cross-storage native_completion_review", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  const envKeys = [
    "DATABASE_URL",
    "PAPERCLIP_EPHEMERAL_SERVER",
    "PAPERCLIP_STORAGE_PROVIDER",
    "PAPERCLIP_SECRETS_MASTER_KEY",
    "PAPERCLIP_AGENT_JWT_SECRET",
    "PAPERCLIP_HOME",
  ];
  const envBefore = new Map<string, string | undefined>();

  beforeAll(async () => {
    home = await mkdtemp(joinPath(tmpdir(), "paperclip-cross-storage-review-"));
    for (const key of envKeys) envBefore.set(key, process.env[key]);
    vi.stubEnv("PAPERCLIP_HOME", home);
    database = externalDatabaseUrl
      ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("cross-storage-review-");
    db = createDb(database.connectionString, { maxConnections: 6 });
    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: true,
      enableNativeRunner: true,
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    vi.unstubAllEnvs();
    for (const [key, value] of envBefore) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (home) await rm(home, { recursive: true, force: true });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  beforeEach(async () => {
    vi.restoreAllMocks();
    process.env.DATABASE_URL = database.connectionString;
    process.env.PAPERCLIP_EPHEMERAL_SERVER = "true";
    process.env.PAPERCLIP_STORAGE_PROVIDER = "s3";
    process.env.PAPERCLIP_SECRETS_MASTER_KEY = "cross-storage-review-secret-32ch";
    process.env.PAPERCLIP_AGENT_JWT_SECRET = "cross-storage-review-jwt-secret";
    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: true,
      enableNativeRunner: true,
    });
  });

  afterEach(() => {
    for (const key of ["PAPERCLIP_EPHEMERAL_SERVER", "DATABASE_URL", "PAPERCLIP_STORAGE_PROVIDER", "PAPERCLIP_SECRETS_MASTER_KEY", "PAPERCLIP_AGENT_JWT_SECRET"]) {
      const prev = envBefore.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });

  async function registerComputerDriver(pluginId: string, driverKey = "tasks") {
    const [pluginRow] = await db.select().from(plugins).where(eq(plugins.id, pluginId));
    await db
      .update(plugins)
      .set({
        manifestJson: {
          ...pluginRow!.manifestJson,
          displayName: "Agent computers",
          capabilities: [...pluginRow!.manifestJson.capabilities, "environment.drivers.register"],
          workspaceProvider: {
            ...pluginRow!.manifestJson.workspaceProvider!,
            strategies: ["git_worktree", "project_primary"],
          },
          environmentDrivers: [
            {
              driverKey,
              supportsTasks: true,
              freshWorkspaceVersion: 1,
              displayName: "Agent Computer",
              configSchema: { type: "object", properties: {} },
            },
          ],
        },
      })
      .where(eq(plugins.id, pluginId));
    return pluginRow!.pluginKey;
  }

  async function seedPluginComputerStorage(companyId: string, driverKey = "tasks") {
    const storage = await createPluginWorkspaceFixture(db, companyId);
    const pluginKey = await registerComputerDriver(storage.pluginId, driverKey);
    const [env] = await db
      .insert(environments)
      .values({
        name: `Computer ${randomUUID().slice(0, 8)}`,
        driver: "plugin",
        status: "active",
        config: { pluginKey, driverKey, driverConfig: {} },
      })
      .returning();
    return { ...storage, pluginKey, env: (await environmentService(db).getById(env!.id))! };
  }

  async function commitReviewWake(input: {
    companyId: string;
    issueId: string;
    workerId: string;
    reviewerId: string;
  }) {
    const workerRunId = randomUUID();
    const contractId = randomUUID();
    const resultId = randomUUID();
    const assessmentId = randomUUID();
    const [issue] = await db.select().from(issues).where(eq(issues.id, input.issueId));
    await db.insert(completionContracts).values({
      id: contractId,
      companyId: input.companyId,
      issueId: input.issueId,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "cross-storage-review-test",
      risk: "standard",
      completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "1", objective: issue!.title, criteria: [] },
      canonicalSha256: `contract-${contractId}`,
      createdByActorType: "system",
      createdByActorId: "test",
    });
    await db.insert(heartbeatRuns).values({
      id: workerRunId,
      companyId: input.companyId,
      agentId: input.workerId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: input.issueId,
      completionContractId: contractId,
      completionContractSha256: `contract-${contractId}`,
      contextSnapshot: { issueId: input.issueId },
    });
    await db.insert(nativeRunResults).values({
      id: resultId,
      companyId: input.companyId,
      issueId: input.issueId,
      runId: workerRunId,
      completionContractId: contractId,
      serverFingerprint: `fp-${resultId}`,
      schemaStatus: "accepted",
      resultJson: {},
      canonicalSha256: `sha-${resultId}`,
    });
    await db.insert(workAssessments).values({
      id: assessmentId,
      companyId: input.companyId,
      issueId: input.issueId,
      runId: workerRunId,
      contractId,
      resultId,
      triggerKind: "native_result",
      triggerActorCompanyId: input.companyId,
      priorIssueStatus: issue!.status,
      priorStatusVersion: issue!.statusVersion,
      policyVersion: "cross-storage-review-test",
      assessmentJson: {},
      inputDigest: `assessment-${assessmentId}`,
    });
    await db.insert(nativeRunFinalizations).values({
      runId: workerRunId,
      companyId: input.companyId,
      issueId: input.issueId,
      phase: "arbitrating",
      resultId,
    });
    const committed = await commitNativeStatusDecision({
      db,
      companyId: input.companyId,
      issueId: input.issueId,
      runId: workerRunId,
      assessmentId,
      priorStatus: issue!.status,
      priorStatusVersion: issue!.statusVersion,
      priorDecisionId: issue!.lastStatusDecisionId,
      decision: {
        policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
        statusAction: "in_review",
        toStatus: "in_review",
        reasonCode: "review_requested",
        unblockDescriptor: null,
        effects: [
          {
            kind: "bind_reviewer",
            ownerAgentId: input.reviewerId,
            ownerUserId: null,
            prompt: "Verify deliverables",
          },
        ],
      },
    });
    const [wake] = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, input.reviewerId));
    const [interaction] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, input.issueId));
    expect(wake?.reason).toBe("native_completion_review");
    expect(interaction?.addresseeAgentId).toBe(input.reviewerId);

    const [reviewRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: input.companyId,
        agentId: input.reviewerId,
        issueId: input.issueId,
        nativeIssueId: input.issueId,
        scopeKind: "issue",
        status: "running",
        runtimeMode: "native",
        invocationSource: "assignment",
        triggerDetail: "system",
        wakeupRequestId: wake!.id,
        contextSnapshot: {
          issueId: input.issueId,
          wakeReason: "native_completion_review",
          nativeReviewInteractionId: interaction!.id,
          nativeReviewDecisionId: committed.decision.id,
        },
      })
      .returning();

    return {
      decisionId: committed.decision.id,
      interactionId: interaction!.id,
      wakeId: wake!.id,
      reviewRun: reviewRun!,
    };
  }

  async function prepareRunWorkspaceLikeHeartbeat(input: {
    agent: typeof agents.$inferSelect;
    issueId: string;
    run: typeof heartbeatRuns.$inferSelect;
    context: Record<string, unknown>;
    spyEnvironmentOrchestration?: boolean;
  }) {
    const environmentsSvc = environmentService(db);
    const executionWorkspacesSvc = executionWorkspaceService(db);
    const instanceSettings = instanceSettingsService(db);
    const envOrchestrator = environmentRunOrchestrator(db);
    const resolver = createHeartbeatWorkspaceResolver(db);
    const runState = createHeartbeatRunState(db);
    vi.spyOn(getDefaultCloudTrialInferenceController(), "prepareCloudTrialRuntime").mockResolvedValue({
      env: {},
      secretValues: [],
      defaultModel: "openrouter/auto",
      cleanup: async () => {},
    });

    const acquiredWorkspaces: Array<string | null> = [];
    if (input.spyEnvironmentOrchestration !== false) {
      vi.spyOn(envOrchestrator, "acquireForRun").mockImplementation(async args => {
        acquiredWorkspaces.push(args.persistedExecutionWorkspace?.id ?? null);
        const [lease] = await db
          .insert(environmentLeases)
          .values({
            companyId: args.companyId,
            environmentId: args.selectedEnvironmentId ?? randomUUID(),
            heartbeatRunId: args.heartbeatRunId,
            issueId: args.issueId,
            executionWorkspaceId: args.persistedExecutionWorkspace?.id ?? null,
            provider: "test",
            providerLeaseId: `lease-${randomUUID()}`,
            status: "active",
            metadata: {},
          })
          .returning();
        return {
          environment: (await environmentsSvc.getById(args.selectedEnvironmentId!))!,
          lease: (await environmentsSvc.getLeaseById(lease!.id))!,
          leaseContext: buildEnvironmentLeaseContext(args),
          executionTransport: null,
        };
      });
      vi.spyOn(envOrchestrator, "realizeForRun").mockImplementation(async args => ({
        lease: args.lease,
        workspaceRealization: {},
        remoteExecution: null,
        persistedExecutionWorkspace: args.persistedExecutionWorkspace,
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: args.lease.environmentId,
          remoteCwd: "/workspace",
          leaseId: args.lease.id,
        } as never,
      }));
    }

    const [issueRef] = await db.select().from(issues).where(eq(issues.id, input.issueId));
    const projectCtx = issueRef?.projectId
      ? (await db.select().from(projects).where(eq(projects.id, issueRef.projectId)))[0] ?? null
      : null;
    const workspaceProjectContext = issueRef?.projectId
      ? { hasWorkspace: Boolean(issueRef.projectWorkspaceId) }
      : null;

    const agentConfig = (input.agent.adapterConfig ?? {}) as Record<string, unknown>;
    const sourceWorkspaceConfig = buildExecutionWorkspaceAdapterConfig({
      agentConfig,
      projectPolicy: (projectCtx?.executionWorkspacePolicy as never) ?? null,
      issueSettings: (issueRef?.executionWorkspaceSettings as never) ?? null,
      mode: issueRef?.projectId ? "isolated_workspace" : "agent_default",
      legacyUseProjectWorkspace: null,
    });

    const selection = await selectHeartbeatEnvironment(db, {
      run: input.run,
      agent: input.agent,
      task: {
        issueRef: issueRef ?? null,
        issueContext: issueRef ?? null,
        issueId: input.issueId,
        context: input.context,
        executionProjectId: issueRef?.projectId ?? null,
        workspaceProjectContext,
        boundSourceWorkspace: null,
        hasSelectedWorkspaceSource: Boolean(issueRef?.projectWorkspaceId),
        taskWorkspaceIntent: issueRef?.workspaceSelection ?? null,
        responsibleUserId: null,
      },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        requestedExecutionWorkspaceMode: issueRef?.projectId ? "isolated_workspace" : "agent_default",
        projectExecutionWorkspacePolicy: (projectCtx?.executionWorkspacePolicy as never) ?? null,
        issueExecutionWorkspaceSettings: (issueRef?.executionWorkspaceSettings as never) ?? null,
        isolatedWorkspacesEnabled: true,
      },
      config: {
        config: agentConfig,
        sourceWorkspaceConfig,
        issueAssigneeOverrides: null,
      },
      services: {
        environmentsSvc,
        executionWorkspacesSvc,
        instanceSettings,
        findSharedWorkspaceHolder: async () => null,
        findExecutionWorkspaceHolder: async () => null,
      },
    });

    const effectiveRequestedMode =
      "detachedCrossStorageReview" in selection && selection.detachedCrossStorageReview
        ? "isolated_workspace"
        : issueRef?.projectId
          ? "isolated_workspace"
          : "agent_default";

    const executionConfiguration = await prepareHeartbeatExecutionConfiguration(db, {
      run: input.run,
      agent: input.agent,
      task: {
        issueId: input.issueId,
        context: input.context,
        responsibleUserId: null,
        acceptedPlanContinuationWake: false,
        acceptedPlanWakeRoutingDecision: null,
        taskProjectContext: projectCtx ? { id: projectCtx.id, env: projectCtx.env } : null,
        routineEnvContext: { routineId: null, env: null, responsibleUserId: null },
      },
      config: {
        sourceWorkspaceConfig,
        aiBinding: undefined,
      },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        useIsolatedTaskDirectory: selection.useIsolatedTaskDirectory,
        explicitTaskDirectory: selection.explicitTaskDirectory,
        requestedExecutionWorkspaceMode: effectiveRequestedMode,
      },
      environment: selection,
      services: {
        secretsSvc: secretService(db),
        companySkills: companySkillService(db),
        appendRunEvent: vi.fn(async () => {}),
        finalizeAiConnectionBusyDeferral: vi.fn(async () => {}),
      },
      onIdentityRedactorPrepared: () => {},
      onFailureSecretsResolved: () => {},
      onManagedAiRuntimeAcquired: () => {},
      onCloudTrialRuntimeCleanup: () => {},
    });
    if (!executionConfiguration.prepared) {
      throw new Error("Expected execution configuration to prepare");
    }

    const leaseOwner = "test-controller";
    const controller = await currentNativeControllerIdentity();
    await db
      .insert(nativeRunFinalizations)
      .values({
        runId: input.run.id,
        companyId: input.agent.companyId,
        issueId: input.issueId,
        phase: "preparing",
        attempt: 1,
        controllerGeneration: 1,
        leaseOwner,
        leaseExpiresAt: new Date(Date.now() + 60_000),
        controllerBootId: controller.bootId,
        controllerPid: controller.pid,
        controllerProcessStartedAt: controller.processStartedAt,
      })
      .onConflictDoNothing();

    const prepared = await prepareHeartbeatWorkspace(db, {
      run: input.run,
      agent: input.agent,
      task: {
        issueRef: issueRef ?? null,
        issueId: input.issueId,
        wasIssueAssignee: false,
        context: input.context,
        responsibleUserId: null,
        previousSessionParams: null,
        workspaceSelection: issueRef?.workspaceSelection ?? null,
      },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        isolatedWorkspacesEnabled: true,
        effectiveExecutionWorkspaceMode: selection.effectiveExecutionWorkspaceMode,
        requestedExecutionWorkspaceMode: effectiveRequestedMode,
        useIsolatedTaskDirectory: selection.useIsolatedTaskDirectory,
        nativeChatWorkspaceScope: selection.nativeChatWorkspaceScope,
        projectExecutionWorkspacePolicy: (projectCtx?.executionWorkspacePolicy as never) ?? null,
        issueExecutionWorkspaceSettings: (issueRef?.executionWorkspaceSettings as never) ?? null,
        environmentExecutionWorkspaceSettings: null,
        executionPolicy: selection.executionPolicy,
      },
      environment: {
        selectedEnvironmentId: selection.selectedEnvironmentId,
        localEnvironment: selection.localEnvironment,
        selectedEnvironmentForConfig: selection.selectedEnvironmentForConfig,
        environmentResolution: selection.environmentResolution,
        resolvedInstanceSettings: selection.resolvedInstanceSettings,
        ...( "detachedCrossStorageReview" in selection
          ? { detachedCrossStorageReview: selection.detachedCrossStorageReview }
          : {} ),
      } as HeartbeatWorkspacePreparationInput["environment"],
      config: {
        mergedConfig: executionConfiguration.mergedConfig,
        configSnapshot: executionConfiguration.configSnapshot,
        secretManifest: executionConfiguration.secretManifest,
      },
      reuse: {
        requestedShouldReuseExisting: selection.requestedShouldReuseExisting,
        existingExecutionWorkspace: selection.existingExecutionWorkspace,
        reusableExistingExecutionWorkspace: selection.reusableExistingExecutionWorkspace,
        workspaceReuseRequest: selection.workspaceReuseRequest,
        nativeRecoveryExecutionWorkspaceId: selection.nativeRecoveryExecutionWorkspaceId,
        persistedNativeExecutionInput: selection.persistedNativeExecutionInput,
        isDotRun: selection.isDotRun,
        runOptions: { nativeLeaseOwner: leaseOwner },
      },
      services: {
        envOrchestrator,
        executionWorkspacesSvc,
        workspaceOperationsSvc: workspaceOperationService(db),
        workspaceWorkers: {
          isRunning: () => true,
          getWorker: () => ({ supportedMethods: ["workspaceOperation"] }),
          call: async (
            _pluginId: string,
            _method: string,
            params: {
              pluginId: string;
              projectId: string;
              executionWorkspaceId: string;
              operation: { branchName?: string | null; source: { id: string; revision: string } };
            },
          ) => ({
            kind: "prepared",
            binding: {
              pluginId: params.pluginId,
              projectId: params.projectId,
              executionWorkspaceId: params.executionWorkspaceId,
              projectWorkspaceId: params.operation.source.id,
              sourceRevision: params.operation.source.revision,
              workspaceRef: `provider:${params.executionWorkspaceId}`,
            },
            branchName: params.operation.branchName ?? null,
            baseSha: null,
            created: true,
            branchCreatedByRuntime: false,
          }),
        } as never,
        ...resolver,
        appendRunEvent: vi.fn(async () => {}),
      },
      controllerLease: { assertOwned: vi.fn(async () => {}) },
      nativeRunnerPreparationSpans: [],
    });

    await prepareHeartbeatSession(db, {
      run: input.run,
      agent: input.agent,
      task: {
        context: input.context,
        issueRef: issueRef ?? null,
        issueContext: issueRef ?? null,
        taskProjectContext: projectCtx ? { env: projectCtx.env } : null,
        workspaceProjectContext: projectCtx ?? null,
        wakeCommentId: null,
        acceptedPlanContinuationWake: false,
        acceptedPlanWakeRoutingDecision: null,
      },
      session: {
        taskSession: null,
        taskSessionDecodedParams: null,
        explicitResumeSessionParams: null,
        explicitResumeSessionDisplayId: null,
        sessionCodec: {
          deserialize: () => null,
          serialize: params => params,
          getDisplayId: () => null,
        },
      },
      config: {
        runtimeConfig: executionConfiguration.runtimeConfig,
        agentIdentity: undefined,
        issueAssigneeOverrides: null,
        originalAiIssueOverrides: null,
        managedAiRuntime: undefined,
        aiBinding: undefined,
        requestedAiBinding: undefined,
        secretManifest: executionConfiguration.secretManifest,
        runtimeSkillEntries: executionConfiguration.runtimeSkillEntries,
        routineEnvContext: { env: null },
      },
      workspace: {
        requestedExecutionWorkspaceMode: effectiveRequestedMode,
        effectiveExecutionWorkspaceMode: selection.effectiveExecutionWorkspaceMode,
        projectExecutionWorkspacePolicy: (projectCtx?.executionWorkspacePolicy as never) ?? null,
        issueExecutionWorkspaceSettings: (issueRef?.executionWorkspaceSettings as never) ?? null,
        executionPolicy: selection.executionPolicy,
        requestedReusableExecutionWorkspaceConfig:
          selection.reusableExistingExecutionWorkspace?.config ?? null,
        reusableExistingExecutionWorkspace: selection.reusableExistingExecutionWorkspace,
      },
      environment: {
        environmentResolution: selection.environmentResolution,
        selectedEnvironmentId: selection.selectedEnvironmentId,
        selectedEnvironmentForConfig: selection.selectedEnvironmentForConfig,
      },
      getLatestAgentConfigRevision: runState.getLatestAgentConfigRevision,
    });

    return { selection, prepared, acquiredWorkspaces };
  }

  it("detaches a sandbox reviewer woken on native_completion_review for a plugin-storage task without overwriting worker workspace binding", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Cross storage company", issuePrefix: "CSC" });
    const computer = await seedPluginComputerStorage(companyId);
    const [sandboxEnv] = await db
      .insert(environments)
      .values({
        name: `Sandbox ${randomUUID().slice(0, 8)}`,
        driver: "sandbox",
        status: "active",
        config: { provider: "daytona", snapshot: "snap-1" },
      })
      .returning();

    const [reviewer] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Coordinator",
        role: "ceo",
        status: "active",
        adapterType: "paperclip_runner",
        defaultEnvironmentId: sandboxEnv!.id,
      })
      .returning();
    const [worker] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Computer Worker",
        role: "engineer",
        status: "active",
        adapterType: "paperclip_runner",
        defaultEnvironmentId: computer.env.id,
      })
      .returning();

    const [workerWorkspace] = await db
      .insert(executionWorkspaces)
      .values({
        companyId,
        projectId: computer.input.projectId,
        projectWorkspaceId: computer.input.projectWorkspaceId,
        name: "Computer worker workspace",
        cwd: `/workspaces/${computer.input.projectWorkspaceId}`,
        providerType: "adapter_managed",
        strategyType: "project_primary",
        mode: "isolated_workspace",
        status: "active",
        metadata: {
          runnerTaskWorkspaceOwner: {
            agentId: worker!.id,
            environmentId: computer.env.id,
            pluginKey: computer.pluginKey,
            driverKey: "tasks",
          },
          workspaceProvider: {
            pluginId: computer.pluginId,
            pluginKey: computer.pluginKey,
            driverKey: "tasks",
            environmentId: computer.env.id,
          },
        },
      })
      .returning();

    const [issue] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Build plugin feature",
        status: "in_progress",
        workMode: "standard",
        projectId: computer.input.projectId,
        projectWorkspaceId: computer.input.projectWorkspaceId,
        executionWorkspaceId: workerWorkspace!.id,
        executionWorkspacePreference: "reuse_existing",
        createdByAgentId: reviewer!.id,
        assigneeAgentId: worker!.id,
      })
      .returning();

    const review = await commitReviewWake({
      companyId,
      issueId: issue!.id,
      workerId: worker!.id,
      reviewerId: reviewer!.id,
    });

    const outcome = await prepareRunWorkspaceLikeHeartbeat({
      agent: reviewer!,
      issueId: issue!.id,
      run: review.reviewRun,
      context: (review.reviewRun.contextSnapshot ?? {}) as Record<string, unknown>,
    });

    expect(outcome.selection).toMatchObject({
      detachedCrossStorageReview: true,
      useIsolatedTaskDirectory: true,
      explicitTaskDirectory: true,
      effectiveExecutionWorkspaceMode: "isolated_workspace",
    });
    expect(outcome.prepared.persistedExecutionWorkspace?.id).toBeTruthy();
    expect(outcome.prepared.persistedExecutionWorkspace?.id).not.toBe(workerWorkspace!.id);

    const [issueAfterPrepare] = await db.select().from(issues).where(eq(issues.id, issue!.id));
    expect(issueAfterPrepare).toMatchObject({
      executionWorkspaceId: workerWorkspace!.id,
      projectWorkspaceId: computer.input.projectWorkspaceId,
      workspaceBindingRevision: issue!.workspaceBindingRevision,
    });

    // Crash recovery of the detached review run reuses the detached review workspace cleanly.
    const admittedInput = buildNativeExecutionInput({
      companyId,
      agentId: reviewer!.id,
      runId: review.reviewRun.id,
      provider: "codex",
      issue: { id: issue!.id, identifier: issue!.identifier, title: issue!.title, description: null, workMode: "standard" },
      taskPrompt: "Review deliverables",
      normalizedSessionId: null,
      workspace: {
        id: outcome.prepared.persistedExecutionWorkspace!.id,
        cwd: outcome.prepared.persistedExecutionWorkspace!.cwd!,
        repoUrl: null,
        repoRef: null,
        branchName: null,
      },
      completionContract: {
        id: randomUUID(),
        sha256: `sha256:${"a".repeat(64)}`,
        schemaVersion: "paperclip.run-result.v1",
        contract: { revision: "1", objective: "Review deliverables", criteria: [{ id: "review", requirement: "Review" }] },
      },
      runtimeContext: nativeRuntimeContextFixture(),
    });
    const [recoveryRun] = await db
      .update(heartbeatRuns)
      .set({ runnerProfileJson: { nativeExecutionInput: admittedInput } })
      .where(eq(heartbeatRuns.id, review.reviewRun.id))
      .returning();
    const recoveryOutcome = await prepareRunWorkspaceLikeHeartbeat({
      agent: reviewer!,
      issueId: issue!.id,
      run: recoveryRun!,
      context: (review.reviewRun.contextSnapshot ?? {}) as Record<string, unknown>,
    });
    expect(recoveryOutcome.prepared.persistedExecutionWorkspace?.id).toBe(
      outcome.prepared.persistedExecutionWorkspace!.id,
    );

    await db
      .update(issues)
      .set({ executionRunId: review.reviewRun.id })
      .where(eq(issues.id, issue!.id));
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId: reviewer!.id,
      issueId: issue!.id,
      runId: review.reviewRun.id,
      apiUrl: "http://paperclip.test",
      nativeReview: {
        nativeReviewInteractionId: review.interactionId,
        nativeReviewDecisionId: review.decisionId,
      },
      enqueueWakeup: vi.fn().mockResolvedValue({ id: randomUUID() }),
    });
    expect(authority.definitions().map(tool => tool.name)).toEqual([
      "get_task_context",
      "get_task_history",
      "list_documents",
      "read_document",
      "list_document_revisions",
      "resolve_review",
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const [currentIssue] = await db.select().from(issues).where(eq(issues.id, issue!.id));
        await issueThreadInteractionService(db).acceptInteraction(
          currentIssue!,
          review.interactionId,
          {},
          {
            authorizationActor: {
              type: "agent",
              agentId: reviewer!.id,
              companyId,
              source: "agent_jwt",
              runId: review.reviewRun.id,
              onBehalfOfUserId: null,
            },
            agentId: reviewer!.id,
            runId: review.reviewRun.id,
            userId: null,
          },
        );
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );
    await expect(
      authority.execute({
        tool: "resolve_review",
        callId: "accept-cross-storage",
        arguments: { decision: "accept", reason: "Verified deliverables" },
      }),
    ).resolves.toMatchObject({ interactionId: review.interactionId, status: "accepted" });
    vi.unstubAllGlobals();
    const [issueAfterResolve] = await db.select().from(issues).where(eq(issues.id, issue!.id));
    expect(issueAfterResolve).toMatchObject({
      status: "done",
      executionWorkspaceId: workerWorkspace!.id,
    });

    // Detached review finalization never touches the worker's bound plugin workspace.
    const reviewResultId = randomUUID();
    const reviewContractId = randomUUID();
    await db.insert(completionContracts).values({
      id: reviewContractId,
      companyId,
      issueId: issue!.id,
      revision: 2,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "cross-storage-review-test",
      risk: "standard",
      completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "2", objective: "Review", criteria: [] },
      canonicalSha256: `contract-${reviewContractId}`,
      createdByActorType: "system",
      createdByActorId: "test",
    });
    await db
      .update(heartbeatRuns)
      .set({ completionContractId: reviewContractId, completionContractSha256: `contract-${reviewContractId}` })
      .where(eq(heartbeatRuns.id, review.reviewRun.id));
    await db.insert(nativeRunResults).values({
      id: reviewResultId,
      companyId,
      issueId: issue!.id,
      runId: review.reviewRun.id,
      completionContractId: reviewContractId,
      serverFingerprint: `fp-${reviewResultId}`,
      schemaStatus: "accepted",
      resultJson: {},
      canonicalSha256: `sha-${reviewResultId}`,
    });
    await db
      .update(nativeRunFinalizations)
      .set({
        phase: "workspace_finalizing",
        resultId: reviewResultId,
      })
      .where(eq(nativeRunFinalizations.runId, review.reviewRun.id));
    const finalized = await attemptNativeWorkspaceFinalization({ db, runId: review.reviewRun.id });
    expect(finalized).toMatchObject({
      kind: "completed",
      operation: {
        executionWorkspaceId: outcome.prepared.persistedExecutionWorkspace!.id,
      },
    });
    if (finalized.kind !== "completed") throw new Error("Expected completed finalization");
    expect(finalized.operation.executionWorkspaceId).not.toBe(workerWorkspace!.id);
    const [workerWorkspaceAfter] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, workerWorkspace!.id));
    expect(workerWorkspaceAfter?.status).toBe("active");
  });

  it("rejects ordinary non-review wakes for an incompatible storage environment", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Non review guard", issuePrefix: "NRG" });
    const computer = await seedPluginComputerStorage(companyId);
    const [sandboxEnv] = await db
      .insert(environments)
      .values({
        name: `Sandbox ${randomUUID().slice(0, 8)}`,
        driver: "sandbox",
        status: "active",
        config: { provider: "daytona", snapshot: "snap-1" },
      })
      .returning();
    const [sandboxAgent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Sandbox Worker",
        role: "engineer",
        status: "active",
        adapterType: "paperclip_runner",
        defaultEnvironmentId: sandboxEnv!.id,
      })
      .returning();
    const [issue] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Plugin task assigned to sandbox",
        status: "todo",
        projectId: computer.input.projectId,
        projectWorkspaceId: computer.input.projectWorkspaceId,
        assigneeAgentId: sandboxAgent!.id,
      })
      .returning();
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: sandboxAgent!.id,
        issueId: issue!.id,
        nativeIssueId: issue!.id,
        scopeKind: "issue",
        status: "running",
        runtimeMode: "native",
        invocationSource: "assignment",
        triggerDetail: "system",
        contextSnapshot: { issueId: issue!.id, wakeReason: "issue_assigned" },
      })
      .returning();

    await expect(
      prepareRunWorkspaceLikeHeartbeat({
        agent: sandboxAgent!,
        issueId: issue!.id,
        run: run!,
        context: { issueId: issue!.id, wakeReason: "issue_assigned" },
      }),
    ).rejects.toMatchObject({
      resultJson: {
        configurationIncomplete: {
          reason: "project_storage_environment_incompatible",
        },
      },
    });
  });

  it("detaches a plugin reviewer woken for a cloud_sandbox remote workspace task", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Reverse cross storage", issuePrefix: "RCS" });
    const computer = await seedPluginComputerStorage(companyId);
    const [coreProject] = await db.insert(projects).values({ companyId, name: "Core project" }).returning();
    const [coreProjectWs] = await db
      .insert(projectWorkspaces)
      .values({ companyId, projectId: coreProject!.id, name: "Core repo", repoUrl: "https://github.com/example/core.git", isPrimary: true })
      .returning();
    const [sandboxEnv] = await db
      .insert(environments)
      .values({ name: `Sandbox ${randomUUID().slice(0, 8)}`, driver: "sandbox", status: "active", config: { provider: "daytona" } })
      .returning();
    const [worker] = await db
      .insert(agents)
      .values({ companyId, name: "Sandbox Worker", role: "engineer", status: "active", adapterType: "paperclip_runner", defaultEnvironmentId: sandboxEnv!.id })
      .returning();
    const [pluginReviewer] = await db
      .insert(agents)
      .values({ companyId, name: "Computer Reviewer", role: "ceo", status: "active", adapterType: "paperclip_runner", defaultEnvironmentId: computer.env.id, runtimeConfig: { cloudTrialInference: true } })
      .returning();
    const [remoteWorkerWs] = await db
      .insert(executionWorkspaces)
      .values({
        companyId,
        projectId: coreProject!.id,
        projectWorkspaceId: coreProjectWs!.id,
        name: "Core remote workspace",
        cwd: `/workspaces/${randomUUID()}`,
        providerType: "cloud_sandbox",
        strategyType: "git_worktree",
        mode: "isolated_workspace",
        status: "active",
        metadata: {
          remoteWorkspace: {
            schema: "paperclip.remote-workspace.v1",
            epoch: 1,
            snapshotId: randomUUID(),
            source: { kind: "empty" },
            location: null,
            writerRunId: null,
            dirty: false,
          },
        },
      })
      .returning();
    const [issue] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Review sandbox task",
        status: "in_progress",
        workMode: "standard",
        projectId: coreProject!.id,
        projectWorkspaceId: coreProjectWs!.id,
        executionWorkspaceId: remoteWorkerWs!.id,
        executionWorkspacePreference: "reuse_existing",
        workspaceSelection: {
          version: 1,
          source: "explicit",
          selection: {
            kind: "configured_source",
            projectWorkspaceId: coreProjectWs!.id,
            mode: "managed_isolated",
          },
        },
        createdByAgentId: pluginReviewer!.id,
        assigneeAgentId: worker!.id,
      })
      .returning();

    const review = await commitReviewWake({
      companyId,
      issueId: issue!.id,
      workerId: worker!.id,
      reviewerId: pluginReviewer!.id,
    });

    const outcome = await prepareRunWorkspaceLikeHeartbeat({
      agent: pluginReviewer!,
      issueId: issue!.id,
      run: review.reviewRun,
      context: (review.reviewRun.contextSnapshot ?? {}) as Record<string, unknown>,
    });

    expect(outcome.selection).toMatchObject({
      detachedCrossStorageReview: true,
      useIsolatedTaskDirectory: true,
    });
    expect(outcome.prepared.persistedExecutionWorkspace?.id).not.toBe(remoteWorkerWs!.id);
    const [issueAfter] = await db.select().from(issues).where(eq(issues.id, issue!.id));
    expect(issueAfter?.executionWorkspaceId).toBe(remoteWorkerWs!.id);
  });

  it("detaches cross-plugin completion reviews and keeps same-plugin peer reviews on plugin storage", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Multi plugin company", issuePrefix: "MPC" });
    const computerA = await seedPluginComputerStorage(companyId, "tasks");
    const computerB = await seedPluginComputerStorage(companyId, "tasks");

    const [worker] = await db
      .insert(agents)
      .values({ companyId, name: "Worker A", role: "engineer", status: "active", adapterType: "paperclip_runner", defaultEnvironmentId: computerA.env.id })
      .returning();
    const [peerReviewer] = await db
      .insert(agents)
      .values({ companyId, name: "Peer Reviewer A", role: "qa", status: "active", adapterType: "paperclip_runner", defaultEnvironmentId: computerA.env.id, runtimeConfig: { cloudTrialInference: true } })
      .returning();
    const [otherPluginReviewer] = await db
      .insert(agents)
      .values({ companyId, name: "Reviewer B", role: "ceo", status: "active", adapterType: "paperclip_runner", defaultEnvironmentId: computerB.env.id, runtimeConfig: { cloudTrialInference: true } })
      .returning();

    const [workerWs] = await db
      .insert(executionWorkspaces)
      .values({
        companyId,
        projectId: computerA.input.projectId,
        projectWorkspaceId: computerA.input.projectWorkspaceId,
        name: "Plugin A worker workspace",
        cwd: `/workspaces/${computerA.input.projectWorkspaceId}`,
        providerType: "adapter_managed",
        strategyType: "project_primary",
        mode: "isolated_workspace",
        status: "active",
        metadata: {
          runnerTaskWorkspaceOwner: {
            agentId: worker!.id,
            environmentId: computerA.env.id,
            pluginKey: computerA.pluginKey,
            driverKey: "tasks",
          },
          workspaceProvider: {
            pluginId: computerA.pluginId,
            pluginKey: computerA.pluginKey,
            driverKey: "tasks",
            environmentId: computerA.env.id,
          },
        },
      })
      .returning();

    const [crossPluginIssue] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Plugin A task reviewed by Plugin B",
        status: "in_progress",
        workMode: "standard",
        projectId: computerA.input.projectId,
        projectWorkspaceId: computerA.input.projectWorkspaceId,
        executionWorkspaceId: workerWs!.id,
        executionWorkspacePreference: "reuse_existing",
        createdByAgentId: otherPluginReviewer!.id,
        assigneeAgentId: worker!.id,
      })
      .returning();

    const crossReview = await commitReviewWake({
      companyId,
      issueId: crossPluginIssue!.id,
      workerId: worker!.id,
      reviewerId: otherPluginReviewer!.id,
    });
    const crossOutcome = await prepareRunWorkspaceLikeHeartbeat({
      agent: otherPluginReviewer!,
      issueId: crossPluginIssue!.id,
      run: crossReview.reviewRun,
      context: (crossReview.reviewRun.contextSnapshot ?? {}) as Record<string, unknown>,
    });
    expect(crossOutcome.selection).toMatchObject({
      detachedCrossStorageReview: true,
      useIsolatedTaskDirectory: true,
    });
    expect(crossOutcome.prepared.persistedExecutionWorkspace?.id).not.toBe(workerWs!.id);
    expect((await db.select().from(issues).where(eq(issues.id, crossPluginIssue!.id)))[0]?.executionWorkspaceId).toBe(workerWs!.id);

    // Same-plugin peer review preserves same-storage review execution without detaching.
    const [samePluginIssue] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Plugin A task reviewed by Plugin A peer",
        status: "in_progress",
        workMode: "standard",
        projectId: computerA.input.projectId,
        projectWorkspaceId: computerA.input.projectWorkspaceId,
        executionWorkspaceId: workerWs!.id,
        executionWorkspacePreference: "reuse_existing",
        createdByAgentId: peerReviewer!.id,
        assigneeAgentId: worker!.id,
      })
      .returning();
    const sameReview = await commitReviewWake({
      companyId,
      issueId: samePluginIssue!.id,
      workerId: worker!.id,
      reviewerId: peerReviewer!.id,
    });
    const sameOutcome = await prepareRunWorkspaceLikeHeartbeat({
      agent: peerReviewer!,
      issueId: samePluginIssue!.id,
      run: sameReview.reviewRun,
      context: (sameReview.reviewRun.contextSnapshot ?? {}) as Record<string, unknown>,
    });
    expect(sameOutcome.selection).toMatchObject({
      detachedCrossStorageReview: false,
      useIsolatedTaskDirectory: false,
    });
    expect((await db.select().from(issues).where(eq(issues.id, samePluginIssue!.id)))[0]?.executionWorkspaceId).toBe(workerWs!.id);
  });

  it("detaches a local non-ephemeral review with configured_source and project mentions without attaching mentioned repositories", async () => {
    process.env.PAPERCLIP_EPHEMERAL_SERVER = "false";
    process.env.PAPERCLIP_STORAGE_PROVIDER = "local_disk";
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Local review mentions", issuePrefix: "LRM" });
    const computer = await seedPluginComputerStorage(companyId);
    const localEnv = await environmentService(db).ensureLocalEnvironment(companyId);
    const [mentionedProject] = await db.insert(projects).values({ companyId, name: "Mentioned repo project" }).returning();
    const mentionedCwd = joinPath(home, `mentioned-${randomUUID()}`);
    await mkdir(mentionedCwd, { recursive: true });
    await db.insert(projectWorkspaces).values({
      companyId,
      projectId: mentionedProject!.id,
      name: "Mentioned repo",
      cwd: mentionedCwd,
      isPrimary: true,
    });
    const [localReviewer] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Local Reviewer",
        role: "ceo",
        status: "active",
        adapterType: "process",
        defaultEnvironmentId: localEnv.id,
      })
      .returning();
    const [worker] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Computer Worker",
        role: "engineer",
        status: "active",
        adapterType: "paperclip_runner",
        defaultEnvironmentId: computer.env.id,
      })
      .returning();
    const [workerWs] = await db
      .insert(executionWorkspaces)
      .values({
        companyId,
        projectId: computer.input.projectId,
        projectWorkspaceId: computer.input.projectWorkspaceId,
        name: "Computer worker workspace",
        cwd: `/workspaces/${computer.input.projectWorkspaceId}`,
        providerType: "adapter_managed",
        strategyType: "project_primary",
        mode: "isolated_workspace",
        status: "active",
        metadata: {
          runnerTaskWorkspaceOwner: {
            agentId: worker!.id,
            environmentId: computer.env.id,
            pluginKey: computer.pluginKey,
            driverKey: "tasks",
          },
          workspaceProvider: {
            pluginId: computer.pluginId,
            pluginKey: computer.pluginKey,
            driverKey: "tasks",
            environmentId: computer.env.id,
          },
        },
      })
      .returning();
    const [issue] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Local review with saved source and mentions",
        description: `Check [Mentioned repo project](${buildProjectMentionHref(mentionedProject!.id, "Mentioned repo project")})`,
        status: "in_progress",
        workMode: "standard",
        projectId: computer.input.projectId,
        projectWorkspaceId: computer.input.projectWorkspaceId,
        executionWorkspaceId: workerWs!.id,
        executionWorkspacePreference: "reuse_existing",
        workspaceSelection: {
          version: 1,
          source: "explicit",
          selection: {
            kind: "configured_source",
            projectWorkspaceId: computer.input.projectWorkspaceId,
            mode: "managed_isolated",
          },
        },
        createdByAgentId: localReviewer!.id,
        assigneeAgentId: worker!.id,
      })
      .returning();

    const review = await commitReviewWake({
      companyId,
      issueId: issue!.id,
      workerId: worker!.id,
      reviewerId: localReviewer!.id,
    });
    const outcome = await prepareRunWorkspaceLikeHeartbeat({
      agent: localReviewer!,
      issueId: issue!.id,
      run: review.reviewRun,
      context: (review.reviewRun.contextSnapshot ?? {}) as Record<string, unknown>,
    });

    expect(outcome.selection).toMatchObject({
      detachedCrossStorageReview: true,
      useIsolatedTaskDirectory: true,
    });
    expect(outcome.prepared.executionWorkspace.additionalWorkspaces).toEqual([]);
    expect((await db.select().from(issues).where(eq(issues.id, issue!.id)))[0]?.executionWorkspaceId).toBe(workerWs!.id);
  });
});

function joinPath(...parts: string[]) {
  return parts.join("/").replace(/\/+/g, "/");
}
