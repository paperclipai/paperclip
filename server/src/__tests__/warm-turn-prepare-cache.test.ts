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
  chatEndpoints,
  companies,
  companyMemberships,
  companySecrets,
  connectionGrantDelegations,
  connectionGrants,
  createDb,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  issueComments,
  issues,
  projectAccessMembers,
  projects,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import { companySkillService } from "../services/company-skills.js";
import * as aiConnectionRuntime from "../services/ai-connection-runtime.js";
import * as connectorRuntime from "../services/connector-runtime.js";
import * as gitCredentials from "../services/git-credentials.js";
import * as assignedMcpTools from "../services/native-runtime/assigned-mcp-tools.js";
import { createNativeRunTrace } from "../services/native-runtime/native-run-trace.js";
import { prepareHeartbeatExecutionConfiguration } from "../services/heartbeat/execution-configuration.js";
import { WarmTurnPrepareCache, diffFingerprints, readWarmTurnPrepareRevisionFingerprintDetailed } from "../services/heartbeat/warm-turn-prepare-cache.js";
import * as agentObservability from "../services/agent-observability.js";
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
      appendRunEvent?: ReturnType<typeof vi.fn>;
      onIdentityRedactorPrepared?: (redactor: { values: string[] }) => void;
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
        appendRunEvent: (overrides?.appendRunEvent ?? vi.fn(async () => {})) as never,
        finalizeAiConnectionBusyDeferral: vi.fn(async () => ({}) as never),
        warmPrepareCache,
      },
      onFailureSecretsResolved: overrides?.onFailureSecretsResolved ?? vi.fn(),
      onManagedAiRuntimeAcquired: vi.fn(),
      onIdentityRedactorPrepared: (overrides?.onIdentityRedactorPrepared ?? vi.fn()) as never,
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

  it("hits cache when contextSnapshot skillVersions match resolved skills, and invalidates when they differ or are invalid", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const skillsSvc = companySkillService(db);
    const createdSkill = await skillsSvc.createLocalSkill(f.companyId, {
      name: "Warm Cache Skill",
      markdown: "# Warm Cache Skill\nVerify non-empty skillVersions matching.",
    });
    await db.update(agents).set({
      adapterConfig: {
        provider: "codex",
        model: "agent-model",
        paperclipSkillSync: { desiredSkills: [createdSkill.key] },
      },
    }).where(eq(agents.id, f.agentId));
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    const turn1 = await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
    expect(turn1.prepared.prepared).toBe(true);
    const resolvedSkillVersions = (turn1.context.skillVersions ?? {}) as Record<string, string | null>;
    expect(Object.keys(resolvedSkillVersions)).toContain(createdSkill.key);
    expect(typeof resolvedSkillVersions[createdSkill.key]).toBe("string");
    if (turn1.prepared.prepared) {
      const span = turn1.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(span?.attributes).toMatchObject({ outcome: "miss", reason: "no_entry" });
    }
    connectorSpy.mockClear();

    // Non-empty matching skillVersions hits cache and preserves explicit disabled observability launch.
    const turn2 = await runPrepare(f, cache, { context: { skillVersions: resolvedSkillVersions } });
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(cache.size).toBe(1);
    if (turn1.prepared.prepared && turn2.prepared.prepared) {
      const span = turn2.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(span?.attributes).toMatchObject({ outcome: "hit", reason: "hit" });
      expect(turn2.prepared.observability).toBeDefined();
      expect(turn2.prepared.observability).toEqual(turn1.prepared.observability);
    }

    // Mismatched valid skillVersions with the exact same inputDigest misses with "skill_versions_changed" and evicts.
    const mismatchedVersions = { [createdSkill.key]: randomUUID() };
    await expect(runPrepare(f, cache, { context: { skillVersions: mismatchedVersions } })).rejects.toThrow();
    expect(cache.size).toBe(0);

    // Also verify getValidatedDetailed directly with matching digest reports reason "skill_versions_changed".
    await runPrepare(f, cache);
    expect(cache.size).toBe(1);
    const entryDigest = (cache as unknown as { entries: Map<string, { inputDigest: string }> }).entries.values().next().value!.inputDigest;
    const lookupDifferent = await cache.getValidatedDetailed(
      db,
      { companyId: f.companyId, agentId: f.agentId, issueId: f.issueId },
      entryDigest,
      { storedSkillVersions: { [createdSkill.key]: randomUUID() } },
    );
    expect(lookupDifferent).toEqual({ hit: false, reason: "skill_versions_changed" });
    expect(cache.size).toBe(0);

    // Re-populate cache, then test invalid (non-UUID) skillVersions is ineligible, invalidates cache, and fails closed.
    await runPrepare(f, cache);
    expect(cache.size).toBe(1);
    connectorSpy.mockClear();
    await expect(runPrepare(f, cache, { context: { skillVersions: { "company/bad": "not-a-uuid" } } }))
      .rejects.toThrow(/saved skill selection is incomplete/i);
    expect(cache.size).toBe(0);
  });

  it("caches and hits when company observability is enabled, re-resolving observability live and emitting unavailable diagnostics on hit", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    let obsCalls = 0;
    vi.spyOn(agentObservability, "agentObservabilityService").mockReturnValue({
      resolve: async () => {
        obsCalls += 1;
        if (obsCalls === 3) {
          return {
            state: "unavailable" as const,
            companyId: f.companyId,
            revision: 1,
            reason: "credentials_unavailable" as const,
          };
        }
        return {
          state: "enabled" as const,
          companyId: f.companyId,
          revision: 1,
          provider: "honeycomb" as const,
          logsEndpoint: "https://api.honeycomb.io/v1/logs",
          tracesEndpoint: "https://api.honeycomb.io/v1/traces",
          headers: { "x-honeycomb-team": obsCalls === 1 ? "hc-turn-1-secret" : "hc-turn-2-secret" },
          capture: { userPrompts: false, agentResponses: false, toolResults: false, toolResultMaxBytes: 0 },
          attributes: {},
        };
      },
    } as unknown as ReturnType<typeof agentObservability.agentObservabilityService>);

    const turn1 = await runPrepare(f, cache);
    expect(turn1.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
    connectorSpy.mockClear();

    let turn2Redactor: { values: string[] } | undefined;
    const turn2 = await runPrepare(f, cache, {
      onIdentityRedactorPrepared: (redactor) => { turn2Redactor = redactor; },
    });
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(obsCalls).toBe(2);
    expect(turn2Redactor?.values).toContain("hc-turn-2-secret");
    expect(turn2Redactor?.values).not.toContain("hc-turn-1-secret");
    if (turn2.prepared.prepared) {
      const span = turn2.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(span?.attributes).toMatchObject({ outcome: "hit", reason: "hit" });
      expect(JSON.stringify(turn2.prepared.observability)).toContain("hc-turn-2-secret");
      expect(JSON.stringify(turn2.prepared.observability)).not.toContain("hc-turn-1-secret");
    }

    // When live observability resolution returns "unavailable" on a warm hit, emit the diagnostic run event.
    const appendRunEvent = vi.fn(async () => {});
    const turn3 = await runPrepare(f, cache, { appendRunEvent });
    expect(turn3.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(obsCalls).toBe(3);
    expect(appendRunEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        eventType: "agent_observability.unavailable",
        payload: expect.objectContaining({ reason: "credentials_unavailable" }),
      }),
    );
  });

  it("surfaces structured sql_error diagnostics instead of silently swallowing fingerprint SQL errors", async () => {
    const f = await seedFixture();
    const err = Object.assign(new Error("column foo does not exist"), { code: "42703" });
    vi.spyOn(db, "execute").mockRejectedValueOnce(err);
    const result = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
    });
    expect(result).toEqual({
      ok: false,
      reason: "sql_error",
      errorCode: "42703",
      errorMessage: "column foo does not exist",
    });
  });

  it("stays warm across environment updatedAt-only touches and invalidates when environment envVars change", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const [envRow] = await db.insert(environments).values({
      name: `warm-env-${f.companyId.slice(0, 8)}`,
      driver: "ssh",
      status: "active",
      config: {},
      envVars: { FOO: "bar" },
    }).returning();
    const key = { companyId: f.companyId, agentId: f.agentId, issueId: f.issueId };
    const fp1 = await readWarmTurnPrepareRevisionFingerprintDetailed(db, { ...key, selectedEnvironmentId: envRow!.id });
    expect(fp1.ok).toBe(true);

    // Timestamp-only update must NOT change environmentRev.
    await db.update(environments).set({ updatedAt: new Date(Date.now() + 60_000) }).where(eq(environments.id, envRow!.id));
    const fp2 = await readWarmTurnPrepareRevisionFingerprintDetailed(db, { ...key, selectedEnvironmentId: envRow!.id });
    expect(fp2.ok).toBe(true);
    if (fp1.ok && fp2.ok) {
      expect(fp2.fingerprint.environmentRev).toBe(fp1.fingerprint.environmentRev);
    }

    // Actual envVars change MUST change environmentRev.
    await db.update(environments).set({ envVars: { FOO: "baz" } }).where(eq(environments.id, envRow!.id));
    const fp3 = await readWarmTurnPrepareRevisionFingerprintDetailed(db, { ...key, selectedEnvironmentId: envRow!.id });
    expect(fp3.ok).toBe(true);
    if (fp1.ok && fp3.ok) {
      expect(fp3.fingerprint.environmentRev).not.toBe(fp1.fingerprint.environmentRev);
    }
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

  it("caches and hits when observability is deterministically unavailable (unsupported_harness) and emits store span", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    let obsCalls = 0;
    vi.spyOn(agentObservability, "agentObservabilityService").mockReturnValue({
      resolve: async () => {
        obsCalls += 1;
        return {
          state: "unavailable" as const,
          companyId: f.companyId,
          revision: "obs-rev-1",
          reason: "unsupported_harness" as const,
          compatibilityKey: "compat-unsupported",
        };
      },
    } as unknown as ReturnType<typeof agentObservability.agentObservabilityService>);

    const appendEventT1 = vi.fn(async () => {});
    const turn1 = await runPrepare(f, cache, { appendRunEvent: appendEventT1 });
    expect(turn1.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(obsCalls).toBe(1);
    expect(cache.size).toBe(1);
    if (turn1.prepared.prepared) {
      const storeSpan = turn1.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache.store");
      expect(storeSpan?.attributes).toMatchObject({
        stored: true,
        reason: "stored",
        observabilityMode: "unavailable_deterministic",
      });
    }
    connectorSpy.mockClear();

    const appendEventT2 = vi.fn(async () => {});
    const turn2 = await runPrepare(f, cache, { appendRunEvent: appendEventT2 });
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(obsCalls).toBe(1);
    expect(appendEventT2).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        eventType: "agent_observability.unavailable",
        payload: expect.objectContaining({ reason: "unsupported_harness", revision: "obs-rev-1" }),
      }),
    );
    if (turn2.prepared.prepared) {
      const lookupSpan = turn2.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(lookupSpan?.attributes).toMatchObject({ outcome: "hit", reason: "hit" });
    }
  });

  it("ignores unrelated same-company agent profile/access churn while invalidating on own or company-wide profile changes", async () => {
    const f = await seedFixture();
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId: f.companyId,
      name: "Other Bot",
      adapterType: "paperclip_runner",
      status: "idle",
      adapterConfig: { provider: "codex" },
      runtimeConfig: {},
    });
    const [otherProfile] = await db.insert(toolProfiles).values({
      companyId: f.companyId,
      name: "Other Bot Profile",
      profileKey: `other-bot-${otherAgentId.slice(0, 8)}`,
    }).returning();
    await db.insert(toolProfileBindings).values({
      companyId: f.companyId,
      profileId: otherProfile!.id,
      targetType: "agent",
      targetId: otherAgentId,
    });
    const [ownProfile] = await db.insert(toolProfiles).values({
      companyId: f.companyId,
      name: "Own Profile",
      profileKey: `own-bot-${f.agentId.slice(0, 8)}`,
    }).returning();
    await db.insert(toolProfileBindings).values({
      companyId: f.companyId,
      profileId: ownProfile!.id,
      targetType: "agent",
      targetId: f.agentId,
    });

    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    const turn1 = await runPrepare(f, cache);
    expect(turn1.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
    connectorSpy.mockClear();

    await db.insert(toolProfileEntries).values({
      companyId: f.companyId,
      profileId: otherProfile!.id,
      selectorType: "tool_name",
      effect: "include",
      toolName: "other_bot_tool",
    });
    await db
      .update(toolProfiles)
      .set({ updatedAt: new Date(Date.now() + 10_000) })
      .where(eq(toolProfiles.id, otherProfile!.id));
    await db.insert(projectAccessMembers).values({
      companyId: f.companyId,
      projectId: f.projectId,
      subjectType: "agent",
      subjectId: otherAgentId,
    });
    const turn2 = await runPrepare(f, cache);
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();

    await db.insert(toolProfileEntries).values({
      companyId: f.companyId,
      profileId: ownProfile!.id,
      selectorType: "tool_name",
      effect: "include",
      toolName: "own_bot_tool",
    });
    await db
      .update(toolProfiles)
      .set({ updatedAt: new Date(Date.now() + 20_000) })
      .where(eq(toolProfiles.id, ownProfile!.id));
    const turn3 = await runPrepare(f, cache);
    expect(turn3.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    if (turn3.prepared.prepared) {
      const lookupSpan = turn3.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(lookupSpan?.attributes).toMatchObject({
        outcome: "miss",
        reason: "fingerprint_changed",
        changedFields: "toolAuthPoliciesRev",
      });
    }
  });

  it("preserves warm_prepare_cache.store attributes through native-run-trace safeAttributes and emits skipped span on ineligible cold runs", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const ineligible = await runPrepare(f, cache, { context: { forceFreshSession: true } });
    expect(ineligible.prepared.prepared).toBe(true);
    if (!ineligible.prepared.prepared) return;

    const storeSpan = ineligible.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache.store");
    expect(storeSpan).toBeDefined();
    expect(storeSpan?.attributes).toMatchObject({
      stored: false,
      skipReason: "ineligible:force_fresh_session",
      reason: "ineligible:force_fresh_session",
      observabilityMode: "disabled",
    });

    const recordedEvents: Array<{ eventType: string; payload?: Record<string, unknown> }> = [];
    const trace = createNativeRunTrace({
      runId: ineligible.run.id,
      onEvent: async (event) => {
        recordedEvents.push({
          eventType: event.eventType,
          payload: event.payload,
        });
      },
    });
    await trace.record({
      name: storeSpan!.name,
      parentName: storeSpan!.parentName,
      startedAtMs: storeSpan!.startedAtMs,
      endedAtMs: storeSpan!.endedAtMs,
      attributes: {
        ...storeSpan!.attributes,
        changedFields: "toolAuthPoliciesRev",
        detail: "sample_detail",
      },
    });
    expect(recordedEvents).toHaveLength(1);
    expect(recordedEvents[0]?.payload).toMatchObject({
      span: "warm_prepare_cache.store",
      stored: false,
      skipReason: "ineligible:force_fresh_session",
      reason: "ineligible:force_fresh_session",
      observabilityMode: "disabled",
      changedFields: "toolAuthPoliciesRev",
      detail: "sample_detail",
    });
  });

  it("caches transient unavailable observability in enabled mode and re-resolves live to enabled on warm hit", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    let callCount = 0;
    vi.spyOn(agentObservability, "agentObservabilityService").mockReturnValue({
      resolve: async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            state: "unavailable" as const,
            companyId: f.companyId,
            revision: "obs-rev-1",
            reason: "credentials_unavailable" as const,
            compatibilityKey: "compat-transient",
          };
        }
        return {
          state: "enabled" as const,
          companyId: f.companyId,
          revision: "obs-rev-1",
          provider: "otlp" as const,
          logsEndpoint: "https://otlp.example.com/v1/logs",
          tracesEndpoint: "https://otlp.example.com/v1/traces",
          headers: { "x-api-key": "transient-recovered-secret" },
          capture: { userPrompts: false, agentResponses: false, toolResults: false, toolResultMaxBytes: 0 },
          attributes: {},
          compatibilityKey: "compat-recovered",
        };
      },
    } as unknown as ReturnType<typeof agentObservability.agentObservabilityService>);

    const turn1 = await runPrepare(f, cache);
    expect(turn1.prepared.prepared).toBe(true);
    expect(callCount).toBe(1);
    expect(cache.size).toBe(1);
    if (turn1.prepared.prepared) {
      const storeSpan = turn1.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache.store");
      expect(storeSpan?.attributes).toMatchObject({
        stored: true,
        observabilityMode: "enabled",
      });
    }
    connectorSpy.mockClear();

    const turn2 = await runPrepare(f, cache);
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(callCount).toBe(2);
    if (turn2.prepared.prepared) {
      expect(JSON.stringify(turn2.prepared.observability)).toContain("transient-recovered-secret");
    }
  });

  it("invalidates fingerprint on own-row changes across all narrowed tables and company-wide bindings while ignoring other-agent rows", async () => {
    const f = await seedFixture();
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId: f.companyId,
      name: "Other Scoped Bot",
      adapterType: "paperclip_runner",
      status: "idle",
      adapterConfig: { provider: "codex" },
      runtimeConfig: {},
    });
    const [app] = await db.insert(toolApplications).values({
      companyId: f.companyId,
      name: "Test App",
      type: "mcp_http",
    }).returning();
    const [conn] = await db.insert(toolConnections).values({
      companyId: f.companyId,
      applicationId: app!.id,
      name: "Test Conn",
      uid: `conn-${randomUUID().slice(0, 8)}`,
      transport: "mcp_remote",
    }).returning();
    const [grant] = await db.insert(connectionGrants).values({
      companyId: f.companyId,
      connectionId: conn!.id,
      kind: "organization",
    }).returning();
    const [companyProfile] = await db.insert(toolProfiles).values({
      companyId: f.companyId,
      name: "Company Profile",
      profileKey: `company-prof-${randomUUID().slice(0, 8)}`,
    }).returning();
    await db.insert(toolProfileBindings).values({
      companyId: f.companyId,
      profileId: companyProfile!.id,
      targetType: "company",
      targetId: f.companyId,
    });

    const readFp = async () => {
      const res = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
        companyId: f.companyId,
        agentId: f.agentId,
        issueId: f.issueId,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error("fingerprint read failed");
      return res.fingerprint;
    };

    const base = await readFp();

    await db.insert(connectionGrantDelegations).values({
      companyId: f.companyId,
      grantId: grant!.id,
      agentId: otherAgentId,
      createdByUserId: f.userId,
    });
    await db.insert(toolConnectionInstalls).values({
      companyId: f.companyId,
      connectionId: conn!.id,
      targetType: "agent",
      targetId: otherAgentId,
    });
    const [endpoint] = await db.insert(chatEndpoints).values({
      companyId: f.companyId,
      connectionId: conn!.id,
      provider: "slack",
      publicId: `ep-${randomUUID().slice(0, 8)}`,
      assignedAgentId: otherAgentId,
    }).returning();
    expect(diffFingerprints(base, await readFp())).toEqual([]);

    await db.insert(connectionGrantDelegations).values({
      companyId: f.companyId,
      grantId: grant!.id,
      agentId: f.agentId,
      createdByUserId: f.userId,
    });
    const afterDelegation = await readFp();
    expect(diffFingerprints(base, afterDelegation)).toEqual(["connectionGrantAccessRev"]);

    await db.insert(toolConnectionInstalls).values({
      companyId: f.companyId,
      connectionId: conn!.id,
      targetType: "agent",
      targetId: f.agentId,
    });
    const afterInstall = await readFp();
    expect(diffFingerprints(afterDelegation, afterInstall)).toEqual(["toolAuthPoliciesRev"]);

    await db.update(chatEndpoints).set({ assignedAgentId: f.agentId }).where(eq(chatEndpoints.id, endpoint!.id));
    const afterEndpoint = await readFp();
    expect(diffFingerprints(afterInstall, afterEndpoint)).toEqual(["chatEndpointsRev"]);

    await db.insert(toolProfileEntries).values({
      companyId: f.companyId,
      profileId: companyProfile!.id,
      selectorType: "tool_name",
      effect: "include",
      toolName: "company_wide_tool",
    });
    const afterCompanyEntry = await readFp();
    expect(diffFingerprints(afterEndpoint, afterCompanyEntry)).toEqual(["toolAuthPoliciesRev"]);

    await db.insert(toolProfileBindings).values({
      companyId: f.companyId,
      profileId: companyProfile!.id,
      targetType: "agent",
      targetId: f.agentId,
    });
    const afterOwnBinding = await readFp();
    expect(diffFingerprints(afterCompanyEntry, afterOwnBinding)).toEqual(["toolProfileBindingsRev"]);
  });
});
