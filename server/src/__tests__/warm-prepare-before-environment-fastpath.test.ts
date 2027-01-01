import { randomUUID } from "node:crypto";
import net from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentConfigRevisions,
  agentRuntimeState,
  agentTaskSessions,
  agentWakeupRequests,
  agents,
  authUsers,
  closeRegisteredClients,
  companies,
  companyMemberships,
  companySkills,
  completionContracts,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
  projects,
  runIdentityContexts,
  workspaceOperations,
} from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Environment } from "@paperclipai/shared";
import * as aiConnectionRuntime from "../services/ai-connection-runtime.js";
import * as connectorRuntime from "../services/connector-runtime.js";
import { companySkillService } from "../services/company-skills.js";
import type { EnvironmentRuntimeService } from "../services/environment-runtime.js";
import * as gitCredentials from "../services/git-credentials.js";
import { heartbeatService } from "../services/heartbeat.js";
import { prepareHeartbeatExecutionConfiguration } from "../services/heartbeat/execution-configuration.js";
import { prefetchHeartbeatWarmExecutionConfiguration } from "../services/heartbeat/warm-prepare-speculation.js";
import {
  WarmTurnPrepareCache,
  defaultWarmTurnPrepareCache,
} from "../services/heartbeat/warm-turn-prepare-cache.js";
import {
  buildEffectiveRunWorkspaceConfigMetadata,
  resolveExecutionWorkspaceConfigFreshness,
  resolveExecutionWorkspaceReuseProvisioningPolicy,
} from "../services/heartbeat/workspaces.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { buildNativeHeartbeatPreparationSpans } from "../services/native-runtime/native-run-trace.js";
import { removeRuntimeAssetTree } from "../services/native-runtime/runtime-asset-retention.js";
import { resolveRunnerEnvironmentForRun } from "../services/runner-environment-lifecycle.js";
import { secretService } from "../services/secrets.js";
import * as toolAccessModule from "../services/tool-access.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();

/**
 * Local TCP loopback proxy that injects a configurable network round-trip
 * time (`rttMs = 2 * halfRttMs`) on every Postgres wire exchange while
 * allowing pooled parallel connections to overlap concurrently — matching
 * real staging Neon Postgres WAN behavior.
 */
async function startSimulatedRttPostgresProxy(targetConnectionString: string) {
  const targetUrl = new URL(targetConnectionString);
  const targetHost = targetUrl.hostname || "127.0.0.1";
  const targetPort = Number(targetUrl.port);
  let halfRttMs = 0;
  const openSockets = new Set<net.Socket>();

  function pipeWithHalfRtt(source: net.Socket, destination: net.Socket) {
    let lastScheduledAt = 0;
    const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
    let sourceEnded = false;

    const flushEndIfReady = () => {
      if (sourceEnded && pendingTimers.size === 0 && !destination.destroyed) {
        destination.end();
      }
    };

    source.on("data", (chunk: Buffer) => {
      const copy = Buffer.from(chunk);
      if (halfRttMs <= 0) {
        if (!destination.destroyed) destination.write(copy);
        return;
      }
      const now = performance.now();
      const deliverAt = Math.max(lastScheduledAt, now + halfRttMs);
      lastScheduledAt = deliverAt;
      const delay = Math.max(0, deliverAt - now);
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        if (!destination.destroyed) destination.write(copy);
        flushEndIfReady();
      }, delay);
      pendingTimers.add(timer);
    });

    source.on("end", () => {
      sourceEnded = true;
      flushEndIfReady();
    });

    source.on("close", () => {
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
      if (!destination.destroyed) destination.destroy();
    });

    source.on("error", () => {
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
      if (!destination.destroyed) destination.destroy();
    });
  }

  const server = net.createServer((clientSocket) => {
    clientSocket.setNoDelay(true);
    const upstreamSocket = net.createConnection({ host: targetHost, port: targetPort });
    upstreamSocket.setNoDelay(true);
    openSockets.add(clientSocket);
    openSockets.add(upstreamSocket);
    clientSocket.on("close", () => openSockets.delete(clientSocket));
    upstreamSocket.on("close", () => openSockets.delete(upstreamSocket));
    pipeWithHalfRtt(clientSocket, upstreamSocket);
    pipeWithHalfRtt(upstreamSocket, clientSocket);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind simulated RTT Postgres proxy");
  }
  const proxiedUrl = new URL(targetConnectionString);
  proxiedUrl.hostname = "127.0.0.1";
  proxiedUrl.port = String(address.port);

  return {
    connectionString: proxiedUrl.toString(),
    setRttMs(rttMs: number) {
      halfRttMs = Math.max(0, rttMs / 2);
    },
    async close() {
      halfRttMs = 0;
      for (const sock of openSockets) sock.destroy();
      openSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe.skipIf(!support.supported)("warm prepare_before_environment fastpath", () => {
  let rawDbCleanup: (() => Promise<void>) | undefined;
  let rttProxy: Awaited<ReturnType<typeof startSimulatedRttPostgresProxy>>;
  let db: ReturnType<typeof createDb>;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  let oldPaperclipHome: string | undefined;
  let tempHome: string;
  const createdCompanyIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    oldPaperclipHome = process.env.PAPERCLIP_HOME;
    tempHome = await mkdtemp(path.join(tmpdir(), "paperclip-warm-prepare-fastpath-"));
    process.env.PAPERCLIP_HOME = tempHome;

    const started = await startEmbeddedPostgresTestDatabase("paperclip-warm-prepare-fastpath-");
    rawDbCleanup = started.cleanup;
    rttProxy = await startSimulatedRttPostgresProxy(started.connectionString);
    db = createDb(rttProxy.connectionString, { maxConnections: 12 });
    meter = meterDatabaseStatements(db, rttProxy.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    rttProxy?.setRttMs(0);
    meter?.uninstall();
    if (rttProxy) {
      await closeRegisteredClients(rttProxy.connectionString);
      await rttProxy.close();
    }
    if (rawDbCleanup) await rawDbCleanup();
    if (oldPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = oldPaperclipHome;
    if (tempHome) await removeRuntimeAssetTree(tempHome);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("treats unchanged warm plugin/sandbox environments as 'reuse' across run-scoped lifecycle fields, updatedAt touches, and legacy stored fingerprints", () => {
    const envId = randomUUID();
    const basePluginEnv = {
      id: envId,
      companyId: randomUUID(),
      name: "Unikraft Staging",
      driver: "plugin" as const,
      status: "active" as const,
      config: {
        pluginKey: "paperclip.unikraft-launcher",
        driverKey: "unikraft",
        driverConfig: { image: "rootfs:v1", memoryMb: 2048 },
        runnerLifecycleMode: "on_demand",
        streamRunLogs: true,
      },
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
      updatedAt: new Date("2026-04-01T00:00:00.000Z"),
    };

    const recordedTurn1Env = {
      selectionSource: "agent_default",
      selectedEnvironmentId: envId,
      driver: basePluginEnv.driver,
      provider: null,
      config: basePluginEnv.config,
      configRevisionAt: "2026-04-01T00:00:00.000Z",
      executionPolicy: null,
    };

    const turn1Metadata = buildEffectiveRunWorkspaceConfigMetadata({
      mode: "isolated_workspace",
      projectId: null,
      projectWorkspaceId: null,
      strategyType: "project_primary",
      workspaceStrategy: { type: "project_primary" },
      repoUrl: null,
      repoRef: null,
      configSnapshot: {},
      environment: recordedTurn1Env,
      realization: {
        environmentDriver: "plugin",
        environmentProvider: null,
        trustPreset: "standard",
        lowTrustSandboxDriver: null,
      },
    });

    // Simulate resolveRunnerEnvironmentForRun mutating run-scoped lifecycle fields
    // plus an environments.updatedAt touch and selectionSource change on Turn 2.
    const resolvedForRun = resolveRunnerEnvironmentForRun(
      {
        ...basePluginEnv,
        updatedAt: new Date("2026-04-02T12:34:56.000Z"),
      } as unknown as Environment,
      "paperclip_runner",
      { provider: "codex" },
      "warm",
      "grant-1:secret-1:1",
      { reusableLeaseSupported: true },
    )!;

    const turn2Metadata = buildEffectiveRunWorkspaceConfigMetadata({
      mode: "isolated_workspace",
      projectId: null,
      projectWorkspaceId: null,
      strategyType: "project_primary",
      workspaceStrategy: { type: "project_primary" },
      repoUrl: null,
      repoRef: null,
      configSnapshot: {},
      environment: {
        selectionSource: "issue",
        selectedEnvironmentId: envId,
        driver: resolvedForRun.driver,
        provider: null,
        config: resolvedForRun.config,
        configRevisionAt: "2026-04-02T12:34:56.000Z",
        executionPolicy: null,
      },
      realization: {
        environmentDriver: "plugin",
        environmentProvider: null,
        trustPreset: "standard",
        lowTrustSandboxDriver: null,
      },
    });

    const decision = resolveExecutionWorkspaceConfigFreshness({
      hasExistingWorkspace: true,
      existingWorkspaceMetadata: { configFingerprint: turn1Metadata },
      inferredMetadata: null,
      nextMetadata: turn2Metadata,
      providerOwnedStorage: true,
    });

    expect(decision.action).toBe("reuse");
    expect(decision.changedCategories).toEqual([]);

    // Also verify real target config drift (driverConfig.image change) on a
    // plugin task workspace refreshes once and settles to 'reuse' on the next turn
    // rather than getting stuck in a permanent 'replace' loop.
    const driftedMetadata = buildEffectiveRunWorkspaceConfigMetadata({
      mode: "isolated_workspace",
      projectId: null,
      projectWorkspaceId: null,
      strategyType: "project_primary",
      workspaceStrategy: { type: "project_primary" },
      repoUrl: null,
      repoRef: null,
      configSnapshot: {},
      environment: {
        ...recordedTurn1Env,
        config: {
          ...basePluginEnv.config,
          driverConfig: { image: "rootfs:v2", memoryMb: 2048 },
        },
      },
      realization: {
        environmentDriver: "plugin",
        environmentProvider: null,
        trustPreset: "standard",
        lowTrustSandboxDriver: null,
      },
    });

    const driftDecision = resolveExecutionWorkspaceConfigFreshness({
      hasExistingWorkspace: true,
      existingWorkspaceMetadata: { configFingerprint: turn1Metadata },
      inferredMetadata: null,
      nextMetadata: driftedMetadata,
      providerOwnedStorage: true,
    });
    expect(driftDecision.action).toBe("refresh");
    const driftPolicy = resolveExecutionWorkspaceReuseProvisioningPolicy({
      requestedShouldReuseExisting: true,
      workspaceConfigFreshness: driftDecision,
    });
    expect(driftPolicy.shouldPersistLatestWorkspaceConfigMetadata).toBe(true);
  });

  it("hits WarmTurnPrepareCache on follow-up turns even with prior standing skill:// mentions and remote aiBinding without duplicate AI runtime prep or cold connector/store queries", async () => {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const projectId = randomUUID();
    const environmentId = randomUUID();
    const userId = `warm-cache-user-${randomUUID()}`;
    createdUserIds.push(userId);

    await db.insert(authUsers).values({
      id: userId,
      name: "Warm Cache Hit User",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Warm Cache Hit Co",
      issuePrefix: `WCH${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Warm Cache Project",
    });
    await db.insert(environments).values({
      id: environmentId,
      name: `Remote Plugin Environment ${environmentId.slice(0, 8)}`,
      driver: "plugin",
      status: "active",
      config: {
        pluginKey: "paperclip.unikraft-launcher",
        driverKey: "unikraft",
        driverConfig: { image: "rootfs:v1" },
      },
    });
    const companySkillsSvc = companySkillService(db);
    const createdSkill = await companySkillsSvc.createLocalSkill(companyId, {
      name: "Deploy Helper",
      slug: "deploy-helper",
      markdown: "# Deploy Helper\nRun deploy checks.",
    });
    const skillId = createdSkill.id;
    const skillKey = createdSkill.key;

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Warm Cache Agent",
      adapterType: "paperclip_runner",
      status: "idle",
      defaultEnvironmentId: environmentId,
      adapterConfig: {
        provider: "codex",
        model: "gpt-5.4",
        paperclipSkillSync: { desiredSkills: [skillKey] },
      },
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Deploy with skill",
      description: `Please follow [deploy-helper](skill://${skillId}) on this task.`,
      status: "in_progress",
      assigneeAgentId: agentId,
      responsibleUserId: userId,
      issueNumber: 1,
    });
    const turn1CommentId = randomUUID();
    await db.insert(issueComments).values({
      id: turn1CommentId,
      companyId,
      issueId,
      authorUserId: userId,
      authorType: "user",
      origin: "comment",
      clientRequestId: `req-${turn1CommentId}`,
      body: `Use [deploy-helper](skill://${skillId}) and check status.`,
    });

    const [selectedEnvironment] = await db
      .select()
      .from(environments)
      .where(eq(environments.id, environmentId));
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const resolvedInstanceSettings = await instanceSettingsService(db).get();
    const warmCache = new WarmTurnPrepareCache();
    const aiBinding = {
      provider: "openai" as const,
      method: "api_key" as const,
      mode: "responsible_user" as const,
    };

    const prepareAiSpy = vi
      .spyOn(aiConnectionRuntime, "prepareManagedAiRuntime")
      .mockImplementation(async (_db, input) => ({
        config: {
          ...input.config,
          env: {
            ...(typeof input.config.env === "object" && input.config.env ? input.config.env : {}),
            OPENAI_API_KEY: "sk-test-managed",
          },
        },
        env: { OPENAI_API_KEY: "sk-test-managed" },
        secretKeys: ["OPENAI_API_KEY"],
        redactionValues: ["sk-test-managed"],
        identity: "grant-1:secret-1:1",
        grantId: "grant-1",
        connectionId: "conn-1",
        connectionName: "Test OpenAI",
        attribution: { mode: "responsible_user", method: "api_key", userId: input.responsibleUserId },
        preparedForRemoteTarget: Boolean(input.isRemoteTarget),
        boundRunId: input.runId ?? null,
        assertFreshBeforeDispatch: async () => undefined,
        cleanup: async () => undefined,
      } as never));

    const githubSpy = vi.spyOn(gitCredentials, "resolveManagedGitHubIdentitySelection");
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    const toolAccessSpy = vi.spyOn(toolAccessModule, "toolAccessService");
    const withSkillsSpy = vi.spyOn(companySkillsSvc, "withRuntimeSkillEntries");
    const cacheSetSpy = vi.spyOn(warmCache, "set");

    try {
      const runOneTurn = async (wakeCommentId: string) => {
        const context: Record<string, unknown> = {
          issueId,
          projectId,
          wakeCommentId,
          wakeCommentIds: [wakeCommentId],
          wakeReason: "issue_commented",
        };
        const [run] = await db
          .insert(heartbeatRuns)
          .values({
            companyId,
            agentId,
            issueId,
            scopeKind: "issue",
            status: "running",
            responsibleUserId: userId,
            runtimeMode: "native",
            contextSnapshot: context,
          })
          .returning();

        const prefetchedWarm = prefetchHeartbeatWarmExecutionConfiguration(db, {
          run: run!,
          agent: agent!,
          issueId,
          context,
          responsibleUserId: userId,
          acceptedPlanContinuationWake: false,
          taskProjectContext: { id: projectId, env: null },
          routineEnvContext: { routineId: null, env: null },
          adoptingLiveRunner: false,
          sourceWorkspaceConfig: agent!.adapterConfig as Record<string, unknown>,
          aiBinding,
          policy: {
            trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
            useIsolatedTaskDirectory: false,
            explicitTaskDirectory: false,
            requestedExecutionWorkspaceMode: "agent_default",
          },
          environment: {
            selectedEnvironmentId: environmentId,
            selectedEnvironmentForConfig: selectedEnvironment as unknown as Environment,
            persistedNativeExecutionInput: null,
          },
          warmPrepareCache: warmCache,
          bindHomeMode: (cfg) => cfg,
        });

        try {
          const result = await prepareHeartbeatExecutionConfiguration(db, {
            run: run!,
            agent: agent!,
            task: {
              issueId,
              context,
              responsibleUserId: userId,
              acceptedPlanContinuationWake: false,
              acceptedPlanWakeRoutingDecision: null,
              taskProjectContext: { id: projectId, env: null },
              routineEnvContext: { routineId: null, env: null, responsibleUserId: null },
              pinnedSkillTest: null,
              adoptingLiveRunner: false,
            },
            config: {
              sourceWorkspaceConfig: agent!.adapterConfig as Record<string, unknown>,
              aiBinding,
            },
            policy: {
              trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
              useIsolatedTaskDirectory: false,
              explicitTaskDirectory: false,
              requestedExecutionWorkspaceMode: "agent_default",
            },
            environment: {
              selectedEnvironmentId: environmentId,
              selectedEnvironmentForConfig: selectedEnvironment as unknown as Environment,
              existingExecutionWorkspace: null,
              resolvedInstanceSettings,
              persistedNativeExecutionInput: null,
            },
            services: {
              secretsSvc: secretService(db),
              companySkills: companySkillsSvc,
              appendRunEvent: vi.fn(),
              finalizeAiConnectionBusyDeferral: vi.fn(async () => undefined),
              warmPrepareCache: warmCache,
            },
            onFailureSecretsResolved: () => undefined,
            onManagedAiRuntimeAcquired: () => undefined,
            onIdentityRedactorPrepared: () => undefined,
            prefetchedWarm,
          });
          return result;
        } finally {
          await prefetchedWarm?.dispose();
        }
      };

      // Turn 1: cold prime
      const coldResult = await runOneTurn(turn1CommentId);
      expect(coldResult.prepared).toBe(true);
      if (coldResult.prepared) {
        expect(coldResult.runScopedMentionedSkillKeys).toContain(skillKey);
      }

      // Turn 2: normal follow-up comment without new skill:// or app:// mentions
      const turn2CommentId = randomUUID();
      await db.insert(issueComments).values({
        id: turn2CommentId,
        companyId,
        issueId,
        authorUserId: userId,
        authorType: "user",
        origin: "comment",
        clientRequestId: `req-${turn2CommentId}`,
        body: "Looks good, continue to step 2.",
      });

      prepareAiSpy.mockClear();
      githubSpy.mockClear();
      connectorSpy.mockClear();
      toolAccessSpy.mockClear();
      withSkillsSpy.mockClear();
      cacheSetSpy.mockClear();

      const warmResult = await runOneTurn(turn2CommentId);
      expect(warmResult.prepared).toBe(true);
      if (warmResult.prepared) {
        expect(warmResult.runScopedMentionedSkillKeys).toContain(skillKey);
      }

      // Must reuse speculative AI runtime ONCE (no second call for remote target!)
      // and skip cold GitHub, connector, toolAccess, skill bundle, and cache store!
      expect(prepareAiSpy).toHaveBeenCalledTimes(1);
      expect(githubSpy).not.toHaveBeenCalled();
      expect(connectorSpy).not.toHaveBeenCalled();
      expect(toolAccessSpy).not.toHaveBeenCalled();
      expect(withSkillsSpy).not.toHaveBeenCalled();
      expect(cacheSetSpy).not.toHaveBeenCalled();

      // Turn 3: fail-closed invalidation when new wake comment mentions app:// or skill://
      const turn3CommentId = randomUUID();
      await db.insert(issueComments).values({
        id: turn3CommentId,
        companyId,
        issueId,
        authorUserId: userId,
        authorType: "user",
        origin: "comment",
        clientRequestId: `req-${turn3CommentId}`,
        body: "Now also check [slack](app://slack-conn) please.",
      });

      cacheSetSpy.mockClear();
      const invalidatedByAppMention = await runOneTurn(turn3CommentId);
      expect(invalidatedByAppMention.prepared).toBe(true);
      expect(cacheSetSpy).toHaveBeenCalledTimes(1);

      // Turn 4: fail-closed invalidation when historical skill-mention comment changes
      await db
        .update(issueComments)
        .set({ body: "Edited out the skill mention", updatedAt: new Date(Date.now() + 1000) })
        .where(eq(issueComments.id, turn1CommentId));
      await db
        .update(issues)
        .set({ description: "No skill mentions here anymore." })
        .where(eq(issues.id, issueId));

      const turn4CommentId = randomUUID();
      await db.insert(issueComments).values({
        id: turn4CommentId,
        companyId,
        issueId,
        authorUserId: userId,
        authorType: "user",
        origin: "comment",
        clientRequestId: `req-${turn4CommentId}`,
        body: "Follow up after removing skill mention.",
      });

      cacheSetSpy.mockClear();
      const invalidatedBySkillEdit = await runOneTurn(turn4CommentId);
      expect(invalidatedBySkillEdit.prepared).toBe(true);
      if (invalidatedBySkillEdit.prepared) {
        expect(invalidatedBySkillEdit.runScopedMentionedSkillKeys).toEqual([]);
      }
      expect(cacheSetSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("completes end-to-end heartbeat.prepare_before_environment on warm continuation turns in <= 4 serial DB RTT waves (<350ms) under simulated 50ms DB RTT", async () => {
    rttProxy.setRttMs(0);
    defaultWarmTurnPrepareCache.clear();

    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const environmentId = randomUUID();
    const userId = `warm-e2e-user-${randomUUID()}`;
    createdUserIds.push(userId);

    await db.insert(authUsers).values({
      id: userId,
      name: "Warm E2E User",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Warm E2E Co",
      issuePrefix: `WE2E${companyId.slice(0, 3).toUpperCase()}`,
      defaultResponsibleUserId: userId,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(environments).values({
      id: environmentId,
      name: `Warm Plugin Environment ${environmentId.slice(0, 8)}`,
      driver: "plugin",
      status: "active",
      config: {
        pluginKey: "paperclip.unikraft-launcher",
        driverKey: "unikraft",
        driverConfig: { image: "rootfs:v1" },
        runnerLifecycleMode: "on_demand",
      },
    });
    const createdFastSkill = await companySkillService(db).createLocalSkill(companyId, {
      name: "Fast Turn Skill",
      slug: "fast-turn-skill",
      markdown: "# Fast Turn Skill\nKeep turns snappy.",
    });
    const skillId = createdFastSkill.id;
    const skillKey = createdFastSkill.key;

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Warm E2E Agent",
      role: "engineer",
      status: "idle",
      lifecycleState: "ready",
      defaultEnvironmentId: environmentId,
      adapterType: "paperclip_runner",
      adapterConfig: {
        provider: "codex",
        model: "gpt-5.4",
        paperclipSkillSync: { desiredSkills: [skillKey] },
      },
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Warm conversation fastpath",
      description: `Standing skill [fast-turn-skill](skill://${skillId}).`,
      status: "in_review",
      conversationAgentId: agentId,
      conversationUserId: userId,
      conversationState: "waiting",
      conversationSessionGeneration: 1,
      assigneeAgentId: agentId,
      visibility: "private",
      createdByUserId: userId,
      responsibleUserId: userId,
      issueNumber: 1,
    });

    // Mock environmentRuntime so acquireForRun / realizeForRun can complete in 0ms
    // and we measure exact attemptStartedAtMs -> environmentAcquireStartedAtMs
    // (the exact heartbeat.prepare_before_environment span) + DB waits up to acquire!
    let attemptStartReading: ReturnType<typeof meter.read> | null = null;
    let attemptStartPerfMs = 0;
    let acquireEnteredReading: ReturnType<typeof meter.read> | null = null;
    let acquireEnteredPerfMs = 0;
    let armSimulated50msOnAttemptStart = false;
    const fakeEnvironmentRuntime = {
      providerSupportsReusableLeases: async () => true,
      supportsTasks: async () => false,
      acquireRunLease: async () => {
        if (!acquireEnteredReading) {
          acquireEnteredPerfMs = performance.now();
          acquireEnteredReading = meter.read();
        }
        armSimulated50msOnAttemptStart = false;
        rttProxy.setRttMs(0);
        throw new Error("stop-at-environment-acquire");
      },
      releaseRunLeases: async () => [],
      updateLeaseMetadata: async () => null,
    } as unknown as EnvironmentRuntimeService;

    const observedRunSpans = new Map<string, number>();
    const heartbeat = heartbeatService(db, {
      runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" },
      environmentRuntime: fakeEnvironmentRuntime,
      onRunAttemptStarted: () => {
        if (armSimulated50msOnAttemptStart) {
          rttProxy.setRttMs(50);
        }
        attemptStartPerfMs = performance.now();
        attemptStartReading = meter.read();
      },
      onBeforeEnvironmentAcquire: () => {
        acquireEnteredPerfMs = performance.now();
        acquireEnteredReading = meter.read();
        armSimulated50msOnAttemptStart = false;
        rttProxy.setRttMs(0);
      },
      beforeNativeRuntimeSelection: async () => {
        rttProxy.setRttMs(0);
        throw new Error("stop-after-prepare-before-native-runtime-selection");
      },
    });

    const executeOneTurn = async (commentBody: string, simulate50msDbRtt: boolean) => {
      rttProxy.setRttMs(0);
      const commentId = randomUUID();
      await db.insert(issueComments).values({
        id: commentId,
        companyId,
        issueId,
        authorUserId: userId,
        authorType: "user",
        origin: "comment",
        clientRequestId: `req-${commentId}`,
        body: commentBody,
      });

      attemptStartReading = null;
      attemptStartPerfMs = 0;
      acquireEnteredReading = null;
      acquireEnteredPerfMs = 0;
      armSimulated50msOnAttemptStart = simulate50msDbRtt;
      const fallbackStartReading = meter.read();
      const fallbackStartPerfMs = performance.now();
      const run = await heartbeat.wakeup(agentId, {
        source: "on_demand",
        triggerDetail: "system",
        reason: "issue_commented",
        requestedByActorType: "user",
        requestedByActorId: userId,
        payload: { issueId, commentId },
        contextSnapshot: {
          issueId,
          commentId,
          wakeCommentId: commentId,
          wakeCommentIds: [commentId],
          wakeReason: "issue_commented",
          source: "issue.comment",
        },
      });
      expect(run).toBeTruthy();
      await heartbeat.drainActiveRunExecutions();
      armSimulated50msOnAttemptStart = false;
      rttProxy.setRttMs(0);

      const startReading = attemptStartReading ?? fallbackStartReading;
      const startPerfMs = attemptStartPerfMs > 0 ? attemptStartPerfMs : fallbackStartPerfMs;
      const endReading = acquireEnteredReading ?? meter.read();
      const prepareElapsedMs =
        acquireEnteredPerfMs > 0 ? acquireEnteredPerfMs - startPerfMs : performance.now() - startPerfMs;
      observedRunSpans.set(run!.id, prepareElapsedMs);

      // Cleanly mark the stopped test run as succeeded & settle issue back to waiting
      // with persisted warm task session so the next turn exercises warm continuation.
      const [persistedIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
      await db
        .update(heartbeatRuns)
        .set({
          status: "succeeded",
          finishedAt: new Date(),
          error: null,
          errorCode: null,
        })
        .where(eq(heartbeatRuns.id, run!.id));
      await db
        .update(issues)
        .set({
          status: "in_review",
          conversationState: "waiting",
          checkoutRunId: null,
          executionRunId: null,
        })
        .where(eq(issues.id, issueId));
      await db
        .insert(agentTaskSessions)
        .values({
          companyId,
          agentId,
          adapterType: "paperclip_runner",
          taskKey: issueId,
          sessionDisplayId: `sess-${issueId}`,
          sessionParamsJson: {
            sessionId: `sess-${issueId}`,
            cwd: `/workspace/tasks/${issueId}`,
            workspaceId: persistedIssue?.executionWorkspaceId ?? undefined,
          },
          lastRunId: run!.id,
        })
        .onConflictDoUpdate({
          target: [agentTaskSessions.companyId, agentTaskSessions.agentId, agentTaskSessions.adapterType, agentTaskSessions.taskKey],
          set: {
            sessionDisplayId: `sess-${issueId}`,
            sessionParamsJson: {
              sessionId: `sess-${issueId}`,
              cwd: `/workspace/tasks/${issueId}`,
              workspaceId: persistedIssue?.executionWorkspaceId ?? undefined,
            },
            lastRunId: run!.id,
            updatedAt: new Date(),
          },
        });

      return {
        runId: run!.id,
        prepareElapsedMs,
        waits: endReading.waits - startReading.waits,
        statements: endReading.statements - startReading.statements,
        transactions: endReading.transactions - startReading.transactions,
      };
    };

    // Turn 1: Cold prime (0ms RTT) + warm connection pool & per-connection prepared statements
    await executeOneTurn(`Turn 1 prime using [fast-turn-skill](skill://${skillId})`, false);
    await Promise.all(Array.from({ length: 12 }, () => db.execute(sql`select 1`)));
    for (let primeIdx = 1; primeIdx <= 10; primeIdx += 1) {
      await executeOneTurn(`Warm pool + prepared-statement cache prime ${primeIdx}`, false);
    }

    // Touch environments.updatedAt (without changing real storage/driver config) to prove
    // warm turns do NOT trigger false workspace_config_freshness "replace" operations
    // while WarmTurnPrepareCache still caches across unchanged environment config!
    await db
      .update(environments)
      .set({ updatedAt: new Date(Date.now() + 5_000) })
      .where(eq(environments.id, environmentId));

    // Turns 2, 3, 4: Warm continuation turns under simulated 50ms DB RTT!
    const warmSamples = [];
    for (let turn = 2; turn <= 4; turn += 1) {
      const sample = await executeOneTurn(`Warm follow-up turn ${turn}`, true);
      warmSamples.push(sample);
    }

    const sortedElapsed = [...warmSamples.map((s) => s.prepareElapsedMs)].sort((a, b) => a - b);
    const medianElapsedMs = sortedElapsed[Math.floor(sortedElapsed.length / 2)]!;
    const sortedWaits = [...warmSamples.map((s) => s.waits)].sort((a, b) => a - b);
    const medianWaits = sortedWaits[Math.floor(sortedWaits.length / 2)]!;

    // Validate buildNativeHeartbeatPreparationSpans contract sanity
    const sanitySpans = buildNativeHeartbeatPreparationSpans({
      runCreatedAtMs: 900,
      runStartedAtMs: 950,
      attemptStartedAtMs: 1_000,
      environmentAcquireStartedAtMs: 1_000 + Math.round(medianElapsedMs),
      environmentRealizeEndedAtMs: 1_100 + Math.round(medianElapsedMs),
      nativeDispatchAtMs: 1_150 + Math.round(medianElapsedMs),
    });
    expect(sanitySpans.some((s) => s.name === "heartbeat.prepare_before_environment")).toBe(true);

    console.info("[warm-prepare-fastpath] warm samples (50ms DB RTT):", JSON.stringify({
      warmSamples,
      medianElapsedMs: Math.round(medianElapsedMs),
      medianWaits,
    }));

    // Verify zero workspace_config_freshness "replace" operations were recorded on warm turns
    const freshnessOps = await db
      .select()
      .from(workspaceOperations)
      .where(
        and(
          eq(workspaceOperations.companyId, companyId),
          eq(workspaceOperations.phase, "workspace_config_freshness"),
        ),
      );
    expect(freshnessOps).toHaveLength(0);

    expect(medianWaits).toBeLessThanOrEqual(4);
    expect(medianElapsedMs).toBeLessThan(350);
  }, 60_000);
});
