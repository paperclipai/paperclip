import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  chatEndpoints,
  companies,
  companyMemberships,
  connectionGrantDelegations,
  connectionGrants,
  createDb,
  heartbeatRuns,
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
import * as agentObservability from "../services/agent-observability.js";
import { companySkillService } from "../services/company-skills.js";
import * as connectorRuntime from "../services/connector-runtime.js";
import { prepareHeartbeatExecutionConfiguration } from "../services/heartbeat/execution-configuration.js";
import {
  WarmTurnPrepareCache,
  diffFingerprints,
  readWarmTurnPrepareRevisionFingerprintDetailed,
} from "../services/heartbeat/warm-turn-prepare-cache.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createNativeRunTrace } from "../services/native-runtime/native-run-trace.js";
import { secretService } from "../services/secrets.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedSupport.supported ? describe : describe.skip;

describeEmbedded("WarmTurnPrepareCache observability modes, store telemetry, and agent-scoped fingerprints", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("warm-turn-prepare-cache-scoping-");
    db = createDb(database.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-warm-prepare-cache-scoping-"));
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
    const userId = `warm-cache-scoping-user-${companyId}`;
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
      appendRunEvent?: ReturnType<typeof vi.fn>;
    },
  ) {
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const context: Record<string, unknown> = { issueId: f.issueId, ...(overrides?.context ?? {}) };
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
      scopeKind: "issue",
      status: "running",
      contextSnapshot: context,
    }).returning();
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
        sourceWorkspaceConfig: agent!.adapterConfig as Record<string, unknown>,
        aiBinding: undefined,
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
        existingExecutionWorkspace: null,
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
      onFailureSecretsResolved: vi.fn(),
      onManagedAiRuntimeAcquired: vi.fn(),
      onIdentityRedactorPrepared: vi.fn() as never,
    });
    return { prepared, run: run!, context };
  }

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

  it("ignores unrelated same-company agent profile/access churn while invalidating on own profile changes", async () => {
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
