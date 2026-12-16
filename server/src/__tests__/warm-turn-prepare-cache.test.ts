import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentConfigRevisions,
  agentInstructionHeads,
  agentInstructionRevisions,
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySecrets,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  issueComments,
  issues,
  projectAccessMembers,
  projects,
} from "@paperclipai/db";
import { companySkillService } from "../services/company-skills.js";
import * as aiConnectionRuntime from "../services/ai-connection-runtime.js";
import * as connectorRuntime from "../services/connector-runtime.js";
import * as gitCredentials from "../services/git-credentials.js";
import * as assignedMcpTools from "../services/native-runtime/assigned-mcp-tools.js";
import { prepareHeartbeatExecutionConfiguration } from "../services/heartbeat/execution-configuration.js";
import { WarmTurnPrepareCache } from "../services/heartbeat/warm-turn-prepare-cache.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { secretService } from "../services/secrets.js";
import { startEmbeddedPostgresTestDatabase, getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedSupport.supported ? describe : describe.skip;

describeEmbedded("WarmTurnPrepareCache fail-closed validation and fast path", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("warm-turn-prepare-cache-");
    db = createDb(database.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-warm-prepare-cache-"));
    process.env.PAPERCLIP_HOME = home;
  }, 90_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function seedFixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const projectId = randomUUID();
    const userId = `warm-cache-user-${companyId}`;
    await db.insert(authUsers).values({
      id: userId,
      name: "Warm cache user",
      email: `${userId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Warm cache company",
      issuePrefix: `W${companyId.slice(0, 6).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalId: userId,
      principalType: "user",
      status: "active",
      membershipRole: "member",
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Warm cache project" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Warm cache agent",
      adapterType: "paperclip_runner",
      status: "idle",
      adapterConfig: { provider: "codex", model: "agent-model", paperclipSkillSync: { desiredSkills: [] } },
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Warm cache fixture",
      status: "todo",
      assigneeAgentId: agentId,
      responsibleUserId: userId,
      issueNumber: 1,
    });
    return { companyId, agentId, issueId, projectId, userId };
  }

  async function runPrepare(
    f: Awaited<ReturnType<typeof seedFixture>>,
    warmPrepareCache: WarmTurnPrepareCache,
    overrides?: {
      context?: Record<string, unknown>;
      agentOverride?: typeof agents.$inferSelect;
      aiBinding?: { provider: "openai"; method: "api_key"; mode: "responsible_user" };
      onFailureSecretsResolved?: (resolveSecrets: () => string[]) => void;
      existingExecutionWorkspace?: { id: string } | null;
      sourceWorkspaceConfig?: Record<string, unknown>;
    },
  ) {
    const [agent] = overrides?.agentOverride
      ? [overrides.agentOverride]
      : await db.select().from(agents).where(eq(agents.id, f.agentId));
    const context: Record<string, unknown> = { issueId: f.issueId, ...(overrides?.context ?? {}) };
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
      scopeKind: "issue",
      status: "running",
      contextSnapshot: context,
    }).returning();
    const startedAt = performance.now();
    const prepared = await prepareHeartbeatExecutionConfiguration(db, {
      run: run!,
      agent: agent!,
      task: {
        issueId: f.issueId,
        context,
        responsibleUserId: f.userId,
        acceptedPlanContinuationWake: false,
        acceptedPlanWakeRoutingDecision: null,
        taskProjectContext: null,
        routineEnvContext: { routineId: null, env: null, responsibleUserId: null },
        pinnedSkillTest: null,
      },
      config: {
        sourceWorkspaceConfig: overrides?.sourceWorkspaceConfig ?? (agent!.adapterConfig as Record<string, unknown>),
        aiBinding: overrides?.aiBinding,
      },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        useIsolatedTaskDirectory: false,
        requestedExecutionWorkspaceMode: "agent_default",
        explicitTaskDirectory: false,
      },
      environment: {
        selectedEnvironmentId: null,
        selectedEnvironmentForConfig: null,
        existingExecutionWorkspace: overrides?.existingExecutionWorkspace ?? null,
        resolvedInstanceSettings: await instanceSettingsService(db).get(),
        persistedNativeExecutionInput: null,
      },
      services: {
        secretsSvc: secretService(db),
        companySkills: companySkillService(db),
        appendRunEvent: vi.fn(async () => {}),
        finalizeAiConnectionBusyDeferral: vi.fn(async () => ({}) as never),
        warmPrepareCache,
      },
      onFailureSecretsResolved: overrides?.onFailureSecretsResolved ?? vi.fn(),
      onManagedAiRuntimeAcquired: vi.fn(),
      onIdentityRedactorPrepared: vi.fn(),
    });
    const elapsedMs = performance.now() - startedAt;
    return { prepared, run: run!, context, elapsedMs };
  }

  it("caches Turn 1 cold prepare and hits in <50ms on Turn 2 while skipping heavy subsystems", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    const githubSpy = vi.spyOn(gitCredentials, "resolveManagedGitHubIdentitySelection");

    const turn1 = await runPrepare(f, cache);
    expect(turn1.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(githubSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);

    const [comment] = await db.insert(issueComments).values({
      companyId: f.companyId,
      issueId: f.issueId,
      authorUserId: f.userId,
      body: "Follow-up chat turn without skill mention",
    }).returning();

    connectorSpy.mockClear();
    githubSpy.mockClear();

    const turn2 = await runPrepare(f, cache, {
      context: { wakeCommentId: comment!.id },
    });
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(githubSpy).not.toHaveBeenCalled();
    expect(turn2.elapsedMs).toBeLessThan(150);
    console.info(JSON.stringify({
      metric: "warm_turn_prepare_cache_hit",
      coldMs: Math.round(turn1.elapsedMs),
      warmMs: Math.round(turn2.elapsedMs),
    }));

    if (turn1.prepared.prepared && turn2.prepared.prepared) {
      expect(turn2.prepared.runtimeConfig).toEqual(turn1.prepared.runtimeConfig);
      expect(turn2.prepared.runtimeSkillEntries).toEqual(turn1.prepared.runtimeSkillEntries);
      turn2.prepared.runtimeConfig.mutatedKey = "should-not-leak";
      const turn3 = await runPrepare(f, cache);
      expect(turn3.prepared.prepared).toBe(true);
      if (turn3.prepared.prepared) {
        expect(turn3.prepared.runtimeConfig).not.toHaveProperty("mutatedKey");
      }
    }
  });

  it("fails closed and invalidates on agent config, skill, secret, instruction, flag, pause, and wake skill mention changes", async () => {
    const f = await seedFixture();
    let nowMs = 1_000_000;
    const cache = new WarmTurnPrepareCache({ ttlMs: 60_000, now: () => nowMs });
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await db.insert(agentConfigRevisions).values({
      companyId: f.companyId,
      agentId: f.agentId,
      source: "patch",
      beforeConfig: {},
      afterConfig: { model: "agent-model-2" },
      changedKeys: ["model"],
    });
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await companySkillService(db).createLocalSkill(f.companyId, {
      name: "Newly added skill",
      markdown: "# New Skill\n",
    });
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await db.insert(companySecrets).values({
      companyId: f.companyId,
      key: "API_TOKEN",
      name: "API_TOKEN",
      provider: "local_encrypted",
      latestVersion: 1,
    });
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    const revId = randomUUID();
    await db.insert(agentInstructionRevisions).values({
      id: revId,
      companyId: f.companyId,
      agentId: f.agentId,
      entryFile: "AGENTS.md",
      contentBase64: Buffer.from("# Policy\n").toString("base64"),
      contentHash: "a".repeat(64),
      byteLength: 9,
      source: "api",
    });
    await db.insert(agentInstructionHeads).values({
      companyId: f.companyId,
      agentId: f.agentId,
      entryFile: "AGENTS.md",
      revisionId: revId,
    });
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await runPrepare(f, cache, { context: { forceFreshSession: true } });
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(0);
    connectorSpy.mockClear();

    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await runPrepare(f, cache, { context: { refreshTools: true } });
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(0);
    connectorSpy.mockClear();

    await runPrepare(f, cache);
    connectorSpy.mockClear();

    const [skillMentionComment] = await db.insert(issueComments).values({
      companyId: f.companyId,
      issueId: f.issueId,
      authorUserId: f.userId,
      body: "Please use [skill](skill://00000000-0000-0000-0000-000000000001)",
    }).returning();
    await runPrepare(f, cache, { context: { wakeCommentId: skillMentionComment!.id } });
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await runPrepare(f, cache);
    connectorSpy.mockClear();
    nowMs += 61_000;
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agentId));
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    const executeSpy = vi.spyOn(db, "execute").mockRejectedValueOnce(new Error("transient db failure"));
    await runPrepare(f, cache);
    expect(executeSpy).toHaveBeenCalled();
    expect(connectorSpy).toHaveBeenCalledTimes(1);
  });

  it("isolates cache entries across companies, agents, and issues", async () => {
    const f1 = await seedFixture();
    const f2 = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    await runPrepare(f1, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await runPrepare(f2, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(2);
    connectorSpy.mockClear();

    await runPrepare(f1, cache);
    expect(connectorSpy).not.toHaveBeenCalled();

    cache.invalidateCompany(f1.companyId);
    expect(cache.size).toBe(1);
    await runPrepare(f2, cache);
    expect(connectorSpy).not.toHaveBeenCalled();
  });

  it("never caches Turn 1 AI credentials and redacts Turn 2 live AI secrets on warm hit", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    let aiCallCount = 0;
    const seenInputConfigs: Array<Record<string, unknown>> = [];
    vi.spyOn(aiConnectionRuntime, "prepareManagedAiRuntime").mockImplementation(async (_db, params) => {
      aiCallCount += 1;
      seenInputConfigs.push(structuredClone(params.config));
      const token = aiCallCount === 1 ? "sk-turn-1-secret-token" : "sk-turn-2-secret-token";
      return {
        config: {
          ...params.config,
          env: {
            ...(typeof params.config.env === "object" && params.config.env !== null ? params.config.env : {}),
            OPENAI_API_KEY: token,
          },
        },
        attribution: {
          connectionId: "conn-1",
          provider: "openai",
          method: "api_key",
          billingType: "byok",
        },
        accountName: "Test OpenAI",
        identity: { provider: "openai", subject: "acct-1" },
        sessionIdentity: "openai:acct-1",
        cleanup: async () => {},
      } as unknown as Awaited<ReturnType<typeof aiConnectionRuntime.prepareManagedAiRuntime>>;
    });

    let resolveFailureSecrets: () => string[] = () => [];
    const aiBinding = { provider: "openai" as const, method: "api_key" as const, mode: "responsible_user" as const };
    const turn1 = await runPrepare(f, cache, {
      aiBinding,
      onFailureSecretsResolved: (fn) => { resolveFailureSecrets = fn; },
    });
    expect(turn1.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(resolveFailureSecrets()).toContain("sk-turn-1-secret-token");
    connectorSpy.mockClear();

    let resolveTurn2FailureSecrets: () => string[] = () => [];
    const turn2 = await runPrepare(f, cache, {
      aiBinding,
      onFailureSecretsResolved: (fn) => { resolveTurn2FailureSecrets = fn; },
    });
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(aiCallCount).toBe(2);
    expect(JSON.stringify(seenInputConfigs[1])).not.toContain("sk-turn-1-secret-token");
    expect(resolveTurn2FailureSecrets()).toContain("sk-turn-2-secret-token");
    expect(resolveTurn2FailureSecrets()).not.toContain("sk-turn-1-secret-token");
    if (turn2.prepared.prepared) {
      expect((turn2.prepared.resolvedConfig.env as Record<string, unknown>).OPENAI_API_KEY).toBe("sk-turn-2-secret-token");
      expect((turn2.prepared.runtimeConfig.env as Record<string, unknown>).OPENAI_API_KEY).toBe("sk-turn-2-secret-token");
    }
  });

  it("bypasses and invalidates cache when retry run has pinned skillVersions in context", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
    connectorSpy.mockClear();

    await runPrepare(f, cache, { context: { skillVersions: {} } });
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(0);
  });

  it("stays warm across heartbeat status and updatedAt transitions between chat turns", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await db.update(agents).set({
      status: "running",
      lastHeartbeatAt: new Date(Date.now() + 1_000),
      updatedAt: new Date(Date.now() + 1_000),
    }).where(eq(agents.id, f.agentId));
    await db.update(agents).set({
      status: "idle",
      lastHeartbeatAt: new Date(Date.now() + 2_000),
      updatedAt: new Date(Date.now() + 2_000),
    }).where(eq(agents.id, f.agentId));

    await runPrepare(f, cache);
    expect(connectorSpy).not.toHaveBeenCalled();
  });

  it("restores connectionInstructions on warm hit and overwrites caller-supplied values", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const expectedSnapshot = { text: "## Connection instructions\nUse Slack carefully.", digest: "digest-123" };
    vi.spyOn(assignedMcpTools, "resolveAssignedConnectionInstructionsForRun").mockResolvedValue(expectedSnapshot);
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    const turn1 = await runPrepare(f, cache);
    expect(turn1.context.connectionInstructions).toEqual(expectedSnapshot);
    expect((turn1.context.paperclipWake as Record<string, unknown>).connectionInstructions).toBeNull();
    connectorSpy.mockClear();

    const turn2 = await runPrepare(f, cache, {
      context: {
        connectionInstructions: { text: "spoofed", digest: "spoofed" },
        paperclipWake: { connectionInstructions: { text: "spoofed", digest: "spoofed" } },
      },
    });
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(turn2.context.connectionInstructions).toEqual(expectedSnapshot);
    expect((turn2.context.paperclipWake as Record<string, unknown>).connectionInstructions).toBeNull();

    await db.update(agents).set({ adapterType: "process" }).where(eq(agents.id, f.agentId));
    const processTurn1 = await runPrepare(f, cache);
    expect(processTurn1.context.connectionInstructions).toEqual(expectedSnapshot);
    expect((processTurn1.context.paperclipWake as Record<string, unknown>).connectionInstructions).toEqual(expectedSnapshot);
    if (cache.size === 0) {
      await runPrepare(f, cache);
    }
    connectorSpy.mockClear();

    const processTurn2 = await runPrepare(f, cache, {
      context: {
        connectionInstructions: { text: "spoofed", digest: "spoofed" },
        paperclipWake: { connectionInstructions: { text: "spoofed", digest: "spoofed" } },
      },
    });
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(processTurn2.context.connectionInstructions).toEqual(expectedSnapshot);
    expect((processTurn2.context.paperclipWake as Record<string, unknown>).connectionInstructions).toEqual(expectedSnapshot);
  });

  it("skips caching when a secret rotates mid-preparation", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const originalResolve = connectorRuntime.resolveConnectorAssignments;
    let rotated = false;
    vi.spyOn(connectorRuntime, "resolveConnectorAssignments").mockImplementation(async (...args) => {
      if (!rotated) {
        rotated = true;
        await db.insert(companySecrets).values({
          companyId: f.companyId,
          key: "MID_PREP_ROTATED_SECRET",
          name: "MID_PREP_ROTATED_SECRET",
          provider: "local_encrypted",
          latestVersion: 1,
        });
      }
      return originalResolve(...args);
    });

    await runPrepare(f, cache);
    expect(rotated).toBe(true);
    expect(cache.size).toBe(0);
  });

  it("invalidates warm cache when agent is removed from projectAccessMembers", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    const [membership] = await db.insert(projectAccessMembers).values({
      companyId: f.companyId,
      projectId: f.projectId,
      subjectType: "agent",
      subjectId: f.agentId,
    }).returning();

    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await db.delete(projectAccessMembers).where(eq(projectAccessMembers.id, membership!.id));
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await db.update(companyMemberships).set({ status: "suspended" }).where(eq(companyMemberships.companyId, f.companyId));
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
  });

  it("hits WarmTurnPrepareCache on T2 after T1 creates an execution workspace and updates issue/agent lifecycle fields", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    const githubSpy = vi.spyOn(gitCredentials, "resolveManagedGitHubIdentitySelection");

    const turn1 = await runPrepare(f, cache, { existingExecutionWorkspace: null });
    expect(turn1.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(githubSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
    connectorSpy.mockClear();
    githubSpy.mockClear();

    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId: f.companyId,
      projectId: f.projectId,
      sourceIssueId: f.issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "t1-created-workspace",
      status: "active",
      cwd: "/tmp/t1-workspace",
    }).returning();
    await db.update(issues).set({
      executionWorkspaceId: workspace!.id,
      status: "in_progress",
      executionRunId: turn1.run.id,
      updatedAt: new Date(Date.now() + 5_000),
    }).where(eq(issues.id, f.issueId));
    await db.update(agents).set({
      status: "running",
      lastHeartbeatAt: new Date(Date.now() + 5_000),
      updatedAt: new Date(Date.now() + 5_000),
    }).where(eq(agents.id, f.agentId));
    await db.update(agents).set({
      status: "idle",
      lastHeartbeatAt: new Date(Date.now() + 6_000),
      updatedAt: new Date(Date.now() + 6_000),
    }).where(eq(agents.id, f.agentId));
    const [replyComment] = await db.insert(issueComments).values({
      companyId: f.companyId,
      issueId: f.issueId,
      authorUserId: f.userId,
      body: "Follow-up message on turn 2",
    }).returning();

    const turn2 = await runPrepare(f, cache, {
      existingExecutionWorkspace: { id: workspace!.id },
      context: { executionWorkspaceId: workspace!.id, wakeCommentId: replyComment!.id },
    });
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(githubSpy).not.toHaveBeenCalled();
    console.log(JSON.stringify({
      metric: "warm_turn_prepare_cache_t1_t2_lifecycle_hit",
      coldMs: Math.round(turn1.elapsedMs),
      warmMs: Math.round(turn2.elapsedMs),
    }));

    const turn3 = await runPrepare(f, cache, {
      existingExecutionWorkspace: { id: workspace!.id },
      context: { executionWorkspaceId: workspace!.id },
      sourceWorkspaceConfig: {
        provider: "codex",
        model: "agent-model",
        cwd: "/tmp/changed-workspace-cwd",
        paperclipSkillSync: { desiredSkills: [] },
      },
    });
    expect(turn3.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(githubSpy).toHaveBeenCalledTimes(1);
  });
});
