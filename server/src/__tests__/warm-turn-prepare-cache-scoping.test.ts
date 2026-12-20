import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  chatEndpoints,
  companySecretBindings,
  companySecrets,
  connectionGrantDelegations,
  connectionGrants,
  projectAccessMembers,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import * as agentObservability from "../services/agent-observability.js";
import * as aiConnectionRuntime from "../services/ai-connection-runtime.js";
import * as agentInstructionsPolicy from "../services/agent-instructions-policy.js";
import * as connectorRuntime from "../services/connector-runtime.js";
import { bindHeartbeatRunnerHomeMode } from "../services/heartbeat/execution-configuration.js";
import { prefetchHeartbeatWarmExecutionConfiguration } from "../services/heartbeat/warm-prepare-speculation.js";
import { secretService } from "../services/secrets.js";
import {
  WarmTurnPrepareCache,
  diffFingerprints,
  readWarmTurnPrepareRevisionFingerprintDetailed,
} from "../services/heartbeat/warm-turn-prepare-cache.js";
import { createNativeRunTrace } from "../services/native-runtime/native-run-trace.js";
import { getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";
import { createWarmTurnPrepareTestHarness } from "./helpers/warm-turn-prepare-cache-fixture.js";

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedSupport.supported ? describe : describe.skip;

describeEmbedded("WarmTurnPrepareCache observability modes, store telemetry, and agent-scoped fingerprints", () => {
  let harness: Awaited<ReturnType<typeof createWarmTurnPrepareTestHarness>>;

  beforeAll(async () => {
    harness = await createWarmTurnPrepareTestHarness("warm-turn-prepare-cache-scoping-");
  }, 90_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it("caches and hits when observability is deterministically unavailable (unsupported_harness) and emits store span", async () => {
    const f = await harness.seedFixture();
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
    const turn1 = await harness.runPrepare(f, cache, { appendRunEvent: appendEventT1 });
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
    const turn2 = await harness.runPrepare(f, cache, { appendRunEvent: appendEventT2 });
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
    const f = await harness.seedFixture();
    const { db } = harness;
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

    const turn1 = await harness.runPrepare(f, cache);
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
    const turn2 = await harness.runPrepare(f, cache);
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
    const turn3 = await harness.runPrepare(f, cache);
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
    const f = await harness.seedFixture();
    const cache = new WarmTurnPrepareCache();
    const ineligible = await harness.runPrepare(f, cache, { context: { forceFreshSession: true } });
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
    const f = await harness.seedFixture();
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

    const turn1 = await harness.runPrepare(f, cache);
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

    const turn2 = await harness.runPrepare(f, cache);
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(callCount).toBe(2);
    if (turn2.prepared.prepared) {
      expect(JSON.stringify(turn2.prepared.observability)).toContain("transient-recovered-secret");
    }
  });

  it("invalidates fingerprint on own-row changes across all narrowed tables, company bindings, and unbound managed connection-access profiles", async () => {
    const f = await harness.seedFixture();
    const { db } = harness;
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
    const [managedAppProfile] = await db.insert(toolProfiles).values({
      companyId: f.companyId,
      name: "Unbound Managed App Profile",
      profileKey: `app:${conn!.id}`,
      status: "active",
    }).returning();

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

    await db
      .update(toolProfiles)
      .set({ status: "archived", updatedAt: new Date(Date.now() + 15_000) })
      .where(eq(toolProfiles.id, managedAppProfile!.id));
    const afterManagedArchive = await readFp();
    expect(diffFingerprints(base, afterManagedArchive)).toEqual(["toolAuthPoliciesRev"]);

    await db.insert(toolProfileBindings).values({
      companyId: f.companyId,
      profileId: managedAppProfile!.id,
      targetType: "agent",
      targetId: otherAgentId,
    });
    const afterManagedBoundToOther = await readFp();
    expect(diffFingerprints(afterManagedArchive, afterManagedBoundToOther)).toEqual(["toolAuthPoliciesRev"]);

    await db
      .update(toolProfiles)
      .set({ updatedAt: new Date(Date.now() + 25_000) })
      .where(eq(toolProfiles.id, managedAppProfile!.id));
    expect(diffFingerprints(afterManagedBoundToOther, await readFp())).toEqual([]);

    await db
      .update(toolProfiles)
      .set({ metadata: { source: "connection_intent", connectionId: conn!.id }, status: "active", updatedAt: new Date(Date.now() + 30_000) })
      .where(eq(toolProfiles.id, managedAppProfile!.id));
    const afterBoundManagedRevived = await readFp();
    expect(diffFingerprints(afterManagedBoundToOther, afterBoundManagedRevived)).toEqual(["toolAuthPoliciesRev"]);

    await db.insert(connectionGrantDelegations).values({
      companyId: f.companyId,
      grantId: grant!.id,
      agentId: f.agentId,
      createdByUserId: f.userId,
    });
    const afterDelegation = await readFp();
    expect(diffFingerprints(afterBoundManagedRevived, afterDelegation)).toEqual(["connectionGrantAccessRev"]);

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

  it("ignores OAuth refresh, health-check, grant-usage, and other-agent churn on secretsRev, toolConnectionsRev, and connectionGrantsRev while invalidating on real config changes", async () => {
    const f = await harness.seedFixture();
    const { db } = harness;
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId: f.companyId,
      name: "Other OAuth Bot",
      adapterType: "paperclip_runner",
      status: "idle",
      adapterConfig: { provider: "codex" },
      runtimeConfig: {},
    });
    const secretsSvc = secretService(db);
    const createdSecret = await secretsSvc.create(
      f.companyId,
      { name: "OAuth Token Secret", provider: "local_encrypted", value: "token-v1" },
      { userId: f.userId },
    );
    const [app] = await db.insert(toolApplications).values({
      companyId: f.companyId,
      name: "OAuth App",
      type: "mcp_http",
    }).returning();
    const [conn] = await db.insert(toolConnections).values({
      companyId: f.companyId,
      applicationId: app!.id,
      name: "OAuth Conn",
      uid: `oauth-conn-${randomUUID().slice(0, 8)}`,
      transport: "mcp_remote",
      status: "active",
      healthStatus: "healthy",
      enabled: true,
    }).returning();
    const [orgGrant] = await db.insert(connectionGrants).values({
      companyId: f.companyId,
      connectionId: conn!.id,
      kind: "organization",
      status: "active",
      providerTenant: {
        oauth: {
          strategy: "oauth2",
          scopes: ["read", "write"],
          requestedScopes: ["write", "read"],
          scope: "read write",
          scopeSource: "requested_fallback",
          unrequestedScopes: [],
          expiresAt: "2026-12-16T12:00:00Z",
          accessTokenExpiresAt: "2026-12-16T12:00:00Z",
          refreshedAt: "2026-12-16T11:00:00Z",
          refreshLease: { id: "lease-1", expiresAt: "2026-12-16T11:01:00Z" },
        } as never,
        github: {
          userId: "123",
          login: "octocat",
          installationCount: 1,
          repositoryCount: 1,
          repositorySelection: "all",
          installationIds: ["1"],
          installationOwnerLogins: ["octocat"],
          repositories: [{ id: "10", fullName: "octocat/demo", installationId: "1" }],
          accessRevision: "rev-1",
          lastAccessRefreshAt: "2026-12-16T11:00:00Z",
          lastWebhookAt: "2026-12-16T11:00:00Z",
          bindingSync: { state: "ok", syncedAt: "2026-12-16T11:00:00Z" },
          continuityRetry: { attempt: 0 },
          webhookHealth: { status: "ok", lastDeliveryAt: "2026-12-16T11:00:00Z" },
        } as never,
      },
      externalCredential: {
        provider: "vercel_connect",
        subjectType: "project",
        subjectId: "prj-1",
        teamId: "team-1",
        expiresAt: "2026-01-01T01:00:00.000Z",
        lastVerifiedAt: "2026-01-01T00:00:00.000Z",
      } as never,
    }).returning();
    await db.insert(connectionGrants).values({
      companyId: f.companyId,
      connectionId: conn!.id,
      kind: "user",
      subjectUserId: f.userId,
      status: "active",
      providerTenant: { oauth: null as never },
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

    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    const turn1 = await harness.runPrepare(f, cache);
    expect(turn1.prepared.prepared).toBe(true);
    expect(cache.size).toBe(1);
    connectorSpy.mockClear();

    const base = await readFp();

    await secretsSvc.rotate(
      createdSecret.id,
      { value: "token-v2-refreshed", preserveAiSessionEpoch: true },
      { userId: f.userId },
    );
    await db.update(companySecrets)
      .set({ lastResolvedAt: new Date(Date.now() + 5_000), updatedAt: new Date(Date.now() + 5_000) })
      .where(eq(companySecrets.id, createdSecret.id));
    await db.insert(companySecretBindings).values({
      companyId: f.companyId,
      secretId: createdSecret.id,
      targetType: "agent",
      targetId: otherAgentId,
      configPath: "env.OTHER_BOT_KEY",
    });
    await db.update(toolConnections)
      .set({
        healthStatus: "healthy",
        healthMessage: "ok",
        healthCheckedAt: new Date(Date.now() + 5_000),
        lastHealthAt: new Date(Date.now() + 5_000),
        lastCatalogRefreshAt: new Date(Date.now() + 5_000),
        lastError: null,
        updatedAt: new Date(Date.now() + 5_000),
      })
      .where(eq(toolConnections.id, conn!.id));
    await db.update(connectionGrants)
      .set({
        lastUsedAt: new Date(Date.now() + 5_000),
        updatedAt: new Date(Date.now() + 5_000),
        providerTenant: {
          oauth: {
            strategy: "oauth2",
            scopes: ["write", "read", "read"],
            requestedScopes: ["read", "write"],
            scope: "write read",
            scopeSource: "requested_fallback",
            unrequestedScopes: ["offline_access"],
            expiresAt: "2026-12-16T13:00:00Z",
            accessTokenExpiresAt: "2026-12-16T13:00:00Z",
            refreshedAt: "2026-12-16T12:00:00Z",
            refreshLease: { id: "lease-2", expiresAt: "2026-12-16T12:01:00Z" },
          } as never,
          github: {
            userId: "123",
            login: "octocat",
            installationCount: 1,
            repositoryCount: 1,
            repositorySelection: "all",
            installationIds: ["1"],
            installationOwnerLogins: ["octocat"],
            repositories: [{ id: "10", fullName: "octocat/demo", installationId: "1" }],
            accessRevision: "rev-2-rotated",
            lastAccessRefreshAt: "2026-12-16T12:00:00Z",
            lastWebhookAt: "2026-12-16T12:00:00Z",
            bindingSync: { state: "ok", syncedAt: "2026-12-16T12:00:00Z" },
            continuityRetry: { attempt: 1, nextRetryAt: "2026-12-16T12:05:00Z" },
            webhookHealth: { status: "degraded", lastDeliveryAt: "2026-12-16T12:00:00Z" },
          } as never,
        },
        externalCredential: {
          provider: "vercel_connect",
          subjectType: "project",
          subjectId: "prj-1",
          teamId: "team-1",
          expiresAt: "2026-01-01T02:00:00.000Z",
          lastVerifiedAt: "2026-01-01T01:00:00.000Z",
        } as never,
      })
      .where(eq(connectionGrants.id, orgGrant!.id));
    const [otherAgentGrant] = await db.insert(connectionGrants).values({
      companyId: f.companyId,
      connectionId: conn!.id,
      kind: "agent",
      subjectAgentId: otherAgentId,
      status: "active",
    }).returning();

    expect(diffFingerprints(base, await readFp())).toEqual([]);

    const turn2 = await harness.runPrepare(f, cache);
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();

    await db.insert(connectionGrantDelegations).values({
      companyId: f.companyId,
      grantId: otherAgentGrant!.id,
      agentId: f.agentId,
      createdByUserId: f.userId,
    });
    const afterSharedGrantDelegated = await readFp();
    expect(diffFingerprints(base, afterSharedGrantDelegated).sort()).toEqual([
      "connectionGrantAccessRev",
      "connectionGrantsRev",
    ]);

    await db.update(connectionGrants)
      .set({ status: "revoked", revokedAt: new Date(Date.now() + 8_000), updatedAt: new Date(Date.now() + 8_000) })
      .where(eq(connectionGrants.id, otherAgentGrant!.id));
    const afterSharedGrantRevoked = await readFp();
    expect(diffFingerprints(afterSharedGrantDelegated, afterSharedGrantRevoked)).toEqual(["connectionGrantsRev"]);

    await secretsSvc.rotate(
      createdSecret.id,
      { value: "token-v3-manual-rotate" },
      { userId: f.userId },
    );
    const afterManualRotate = await readFp();
    expect(diffFingerprints(afterSharedGrantRevoked, afterManualRotate)).toEqual(["secretsRev"]);

    await db.insert(companySecretBindings).values({
      companyId: f.companyId,
      secretId: createdSecret.id,
      targetType: "agent",
      targetId: f.agentId,
      configPath: "env.OWN_BOT_KEY",
    });
    const afterOwnSecretBinding = await readFp();
    expect(diffFingerprints(afterManualRotate, afterOwnSecretBinding)).toEqual(["secretsRev"]);

    await db.update(toolConnections)
      .set({ healthStatus: "error", updatedAt: new Date(Date.now() + 10_000) })
      .where(eq(toolConnections.id, conn!.id));
    const afterConnUnhealthy = await readFp();
    expect(diffFingerprints(afterOwnSecretBinding, afterConnUnhealthy)).toEqual(["toolConnectionsRev"]);

    await db.update(toolConnections)
      .set({ healthStatus: "healthy", updatedAt: new Date(Date.now() + 11_000) })
      .where(eq(toolConnections.id, conn!.id));
    const afterConnRecovered = await readFp();
    expect(diffFingerprints(afterConnUnhealthy, afterConnRecovered)).toEqual(["toolConnectionsRev"]);

    await db.update(toolConnections)
      .set({ agentInstructions: { text: "Updated standing guidance" } as never, updatedAt: new Date(Date.now() + 12_000) })
      .where(eq(toolConnections.id, conn!.id));
    const afterConnConfigChange = await readFp();
    expect(diffFingerprints(afterConnRecovered, afterConnConfigChange)).toEqual(["toolConnectionsRev"]);

    await db.update(connectionGrants)
      .set({
        updatedAt: new Date(Date.now() + 13_000),
        providerTenant: {
          oauth: {
            strategy: "oauth2",
            scopes: ["write", "read"],
            requestedScopes: ["read", "write"],
            scopeSource: "provider",
          } as never,
          github: {
            userId: "123",
            login: "octocat",
            installationCount: 1,
            repositoryCount: 2,
            repositorySelection: "all",
            installationIds: ["1"],
            installationOwnerLogins: ["octocat"],
            repositories: [
              { id: "10", fullName: "octocat/demo", installationId: "1" },
              { id: "11", fullName: "octocat/new-repo", installationId: "1" },
            ],
            accessRevision: "rev-2-rotated",
          } as never,
        },
      })
      .where(eq(connectionGrants.id, orgGrant!.id));
    const afterScopeSourceChange = await readFp();
    expect(diffFingerprints(afterConnConfigChange, afterScopeSourceChange)).toEqual(["connectionGrantsRev"]);

    await db.update(connectionGrants)
      .set({
        updatedAt: new Date(Date.now() + 13_500),
        externalCredential: {
          provider: "vercel_connect",
          subjectType: "project",
          subjectId: "prj-1",
          teamId: "team-2",
          expiresAt: "2026-01-01T02:00:00.000Z",
          lastVerifiedAt: "2026-01-01T01:00:00.000Z",
        } as never,
      })
      .where(eq(connectionGrants.id, orgGrant!.id));
    const afterVercelTeamChange = await readFp();
    expect(diffFingerprints(afterScopeSourceChange, afterVercelTeamChange)).toEqual(["connectionGrantsRev"]);

    await db.update(connectionGrants)
      .set({ status: "needs_reauthorization", updatedAt: new Date(Date.now() + 14_000) })
      .where(eq(connectionGrants.id, orgGrant!.id));
    const afterGrantStatusChange = await readFp();
    expect(diffFingerprints(afterVercelTeamChange, afterGrantStatusChange)).toEqual(["connectionGrantsRev"]);

    await db.insert(connectionGrants).values({
      companyId: f.companyId,
      connectionId: conn!.id,
      kind: "agent",
      subjectAgentId: f.agentId,
      status: "active",
    });
    const afterOwnAgentGrant = await readFp();
    expect(diffFingerprints(afterGrantStatusChange, afterOwnAgentGrant)).toEqual(["connectionGrantsRev"]);
  });

  it("disposes prefetched warm AI runtime on early configuration failure and preserves ownership on successful handoff", async () => {
    const f = await harness.seedFixture();
    const { db } = harness;
    const cache = new WarmTurnPrepareCache();
    const aiBinding = { provider: "openai" as const, method: "api_key" as const, mode: "responsible_user" as const };

    const turn1Cleanup = vi.fn(async () => {});
    const aiSpy = vi.spyOn(aiConnectionRuntime, "prepareManagedAiRuntime").mockResolvedValueOnce({
      config: { env: { OPENAI_API_KEY: "sk-turn-1" } },
      attribution: { connectionId: "conn-1", provider: "openai", method: "api_key" },
      accountName: "Account A",
      identity: "acct-a",
      sessionIdentity: "sess-a",
      cleanup: turn1Cleanup,
    } as never);

    const turn1 = await harness.runPrepare(f, cache, { aiBinding });
    expect(turn1.prepared.prepared).toBe(true);
    expect(cache.size).toBe(1);

    const [agentRow] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const earlyFailCleanup = vi.fn(async () => {});
    aiSpy.mockResolvedValueOnce({
      config: { env: { OPENAI_API_KEY: "sk-early-fail" } },
      attribution: { connectionId: "conn-1", provider: "openai", method: "api_key" },
      accountName: "Account A",
      identity: "acct-a",
      sessionIdentity: "sess-a",
      cleanup: earlyFailCleanup,
    } as never);

    const earlySpec = prefetchHeartbeatWarmExecutionConfiguration(db, {
      run: turn1.run,
      agent: agentRow!,
      issueId: f.issueId,
      context: { issueId: f.issueId },
      responsibleUserId: f.userId,
      acceptedPlanContinuationWake: false,
      taskProjectContext: null,
      routineEnvContext: { routineId: null, env: null },
      sourceWorkspaceConfig: agentRow!.adapterConfig as Record<string, unknown>,
      aiBinding,
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        useIsolatedTaskDirectory: false,
        explicitTaskDirectory: false,
        requestedExecutionWorkspaceMode: "agent_default",
      },
      environment: {
        selectedEnvironmentId: null,
        selectedEnvironmentForConfig: null,
        persistedNativeExecutionInput: null,
      },
      warmPrepareCache: cache,
      bindHomeMode: bindHeartbeatRunnerHomeMode,
    });
    expect(earlySpec).not.toBeNull();

    const instructionsSpy = vi
      .spyOn(agentInstructionsPolicy, "permittedInstructionsConfig")
      .mockRejectedValueOnce(new Error("early_instructions_boom"));
    await expect(
      harness.runPrepare(f, cache, { aiBinding, prefetchedWarm: earlySpec }),
    ).rejects.toThrow("early_instructions_boom");
    instructionsSpy.mockRestore();
    expect(earlyFailCleanup).toHaveBeenCalledTimes(1);

    const handoffCleanup = vi.fn(async () => {});
    const handoffRuntime = {
      config: { env: { OPENAI_API_KEY: "sk-handoff" } },
      attribution: { connectionId: "conn-1", provider: "openai", method: "api_key" },
      accountName: "Account A",
      identity: "acct-a",
      sessionIdentity: "sess-a",
      cleanup: handoffCleanup,
    };
    aiSpy.mockResolvedValueOnce(handoffRuntime as never);

    const handoffSpec = prefetchHeartbeatWarmExecutionConfiguration(db, {
      run: turn1.run,
      agent: agentRow!,
      issueId: f.issueId,
      context: { issueId: f.issueId },
      responsibleUserId: f.userId,
      acceptedPlanContinuationWake: false,
      taskProjectContext: null,
      routineEnvContext: { routineId: null, env: null },
      sourceWorkspaceConfig: agentRow!.adapterConfig as Record<string, unknown>,
      aiBinding,
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        useIsolatedTaskDirectory: false,
        explicitTaskDirectory: false,
        requestedExecutionWorkspaceMode: "agent_default",
      },
      environment: {
        selectedEnvironmentId: null,
        selectedEnvironmentForConfig: null,
        persistedNativeExecutionInput: null,
      },
      warmPrepareCache: cache,
      bindHomeMode: bindHeartbeatRunnerHomeMode,
    });
    expect(handoffSpec).not.toBeNull();

    const acquired = vi.fn();
    const turn2 = await harness.runPrepare(f, cache, {
      aiBinding,
      prefetchedWarm: handoffSpec,
      onManagedAiRuntimeAcquired: acquired,
    });
    expect(turn2.prepared.prepared).toBe(true);
    expect(acquired).toHaveBeenCalledWith(handoffRuntime);
    await handoffSpec!.dispose();
    expect(handoffCleanup).not.toHaveBeenCalled();
  });
});
