import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  chatEndpoints,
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
import * as connectorRuntime from "../services/connector-runtime.js";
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
});
