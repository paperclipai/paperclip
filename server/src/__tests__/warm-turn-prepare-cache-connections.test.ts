import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  chatEndpoints,
  toolApplications,
  toolCatalogEntries,
  toolConnectionInstalls,
  toolConnections,
  toolMcpGateways,
  toolPolicies,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import * as connectorRuntime from "../services/connector-runtime.js";
import { saveMcpNegotiation } from "../services/tool-access/mcp-protocol-config.js";
import {
  WarmTurnPrepareCache,
  diffFingerprints,
  diffToolAuthPoliciesSubParts,
  readWarmTurnPrepareRevisionFingerprintDetailed,
} from "../services/heartbeat/warm-turn-prepare-cache.js";
import { getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";
import { createWarmTurnPrepareTestHarness } from "./helpers/warm-turn-prepare-cache-fixture.js";

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedSupport.supported ? describe : describe.skip;

describeEmbedded("WarmTurnPrepareCache toolConnectionsRev scoping and volatile config normalization", () => {
  let harness: Awaited<ReturnType<typeof createWarmTurnPrepareTestHarness>>;

  beforeAll(async () => {
    harness = await createWarmTurnPrepareTestHarness("warm-turn-prepare-cache-connections-");
  }, 90_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it("scopes toolConnectionsRev to agent-relevant connections and ignores volatile OAuth/MCP-negotiation/Vercel config churn", async () => {
    const f = await harness.seedFixture();
    const { db } = harness;
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId: f.companyId,
      name: "Other Discord Bot",
      adapterType: "paperclip_runner",
      status: "idle",
      adapterConfig: { provider: "codex" },
      runtimeConfig: {},
    });

    const [toolApp] = await db.insert(toolApplications).values({
      companyId: f.companyId,
      name: "MCP App",
      type: "mcp_http",
    }).returning();
    const [channelApp] = await db.insert(toolApplications).values({
      companyId: f.companyId,
      name: "Discord App",
      type: "mcp_http",
    }).returning();
    const [aiApp] = await db.insert(toolApplications).values({
      companyId: f.companyId,
      name: "AI App",
      type: "mcp_http",
    }).returning();

    const initialOwnConfig = {
      url: "https://mcp.example.com/v1",
      oauth: {
        strategy: "oauth2",
        scopes: ["read", "write"],
        requestedScopes: ["read", "write"],
        scope: "read write",
        scopeSource: "requested_fallback",
        expiresAt: "2026-12-19T10:00:00Z",
        refreshedAt: "2026-12-19T09:00:00Z",
        refreshLease: { id: "lease-1", expiresAt: "2026-12-19T09:01:00Z" },
      },
      providerMetadata: {
        oauth: {
          strategy: "oauth2",
          scopes: ["read"],
          scopeSource: "provider",
          expiresAt: "2026-12-19T10:00:00Z",
        },
      },
      github: {
        login: "octocat",
        accessRevision: "rev-1",
        lastWebhookAt: "2026-12-19T09:00:00Z",
      },
    };
    const [ownConn] = await db.insert(toolConnections).values({
      companyId: f.companyId,
      applicationId: toolApp!.id,
      name: "Shared MCP",
      uid: `shared-mcp-${randomUUID().slice(0, 8)}`,
      connectionPurpose: "tool",
      transport: "mcp_remote",
      credentialSource: "vercel_connect",
      externalCredential: {
        provider: "vercel_connect",
        subjectType: "project",
        subjectId: "prj-1",
        teamId: "team-1",
        expiresAt: "2026-12-19T10:00:00Z",
        lastVerifiedAt: "2026-12-19T09:00:00Z",
      } as never,
      status: "active",
      enabled: true,
      healthStatus: "healthy",
      config: initialOwnConfig,
      transportConfig: initialOwnConfig,
    }).returning();

    const [otherChannelConn] = await db.insert(toolConnections).values({
      companyId: f.companyId,
      applicationId: channelApp!.id,
      name: "Other Bot Discord",
      uid: `other-discord-${randomUUID().slice(0, 8)}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
      config: { provider: "discord" },
      transportConfig: { provider: "discord" },
    }).returning();
    const [otherEndpoint] = await db.insert(chatEndpoints).values({
      companyId: f.companyId,
      connectionId: otherChannelConn!.id,
      provider: "discord",
      publicId: `ep-${randomUUID().slice(0, 8)}`,
      status: "active",
      assignedAgentId: otherAgentId,
    }).returning();

    const [aiConn] = await db.insert(toolConnections).values({
      companyId: f.companyId,
      applicationId: aiApp!.id,
      name: "AI Runtime Auth",
      uid: `ai-auth-${randomUUID().slice(0, 8)}`,
      connectionPurpose: "ai",
      transport: "runtime_auth",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
      config: { provider: "openai" },
      transportConfig: { provider: "openai" },
    }).returning();

    const readFp = async () => {
      const res = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
        companyId: f.companyId,
        agentId: f.agentId,
        issueId: f.issueId,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(res.reason);
      return res.fingerprint;
    };

    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    const turn1 = await harness.runPrepare(f, cache);
    expect(turn1.prepared.prepared).toBe(true);
    expect(cache.size).toBe(1);
    connectorSpy.mockClear();

    const base = await readFp();

    await saveMcpNegotiation(db, ownConn!, {
      mcpProtocolVersion: "2025-03-26",
      mcpSessionRequired: true,
    });
    const refreshedOwnConfig = {
      url: "https://mcp.example.com/v1",
      mcpProtocolVersion: "2025-03-26",
      mcpSessionRequired: true,
      oauth: {
        strategy: "oauth2",
        scopes: ["write", "read", "read"],
        requestedScopes: ["write", "read"],
        scope: "write read",
        scopeSource: "requested_fallback",
        unrequestedScopes: ["offline_access"],
        expiresAt: "2026-12-19T14:00:00Z",
        accessTokenExpiresAt: "2026-12-19T14:00:00Z",
        refreshedAt: "2026-12-19T13:00:00Z",
        refreshLease: { id: "lease-2", expiresAt: "2026-12-19T13:01:00Z" },
      },
      providerMetadata: {
        oauth: {
          strategy: "oauth2",
          scopes: ["read"],
          scopeSource: "provider",
          expiresAt: "2026-12-19T14:00:00Z",
          refreshedAt: "2026-12-19T13:00:00Z",
        },
      },
      github: {
        login: "octocat",
        accessRevision: "rev-2-rotated",
        lastWebhookAt: "2026-12-19T13:00:00Z",
        webhookHealth: { status: "ok" },
      },
    };
    await db.update(toolConnections).set({
      config: refreshedOwnConfig,
      transportConfig: refreshedOwnConfig,
      externalCredential: {
        provider: "vercel_connect",
        subjectType: "project",
        subjectId: "prj-1",
        teamId: "team-1",
        expiresAt: "2026-12-19T14:00:00Z",
        lastVerifiedAt: "2026-12-19T13:00:00Z",
      } as never,
      updatedAt: new Date(Date.now() + 5_000),
    }).where(eq(toolConnections.id, ownConn!.id));

    await db.update(toolConnections).set({
      healthStatus: "degraded",
      status: "disabled",
      enabled: false,
      config: { provider: "discord", reconnectCount: 9 },
      updatedAt: new Date(Date.now() + 5_000),
    }).where(eq(toolConnections.id, otherChannelConn!.id));

    await db.update(toolConnections).set({
      healthStatus: "degraded",
      config: { provider: "openai", refreshedAt: "2026-12-19T13:00:00Z" },
      updatedAt: new Date(Date.now() + 5_000),
    }).where(eq(toolConnections.id, aiConn!.id));

    expect(diffFingerprints(base, await readFp())).toEqual([]);

    const turn2 = await harness.runPrepare(f, cache);
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();

    await db.update(toolConnections).set({
      config: { ...refreshedOwnConfig, url: "https://mcp.example.com/v2" },
      transportConfig: { ...refreshedOwnConfig, url: "https://mcp.example.com/v2" },
      updatedAt: new Date(Date.now() + 10_000),
    }).where(eq(toolConnections.id, ownConn!.id));
    const afterUrlChange = await readFp();
    expect(diffFingerprints(base, afterUrlChange)).toEqual(["toolConnectionsRev"]);

    await db.update(toolConnections).set({
      config: {
        ...refreshedOwnConfig,
        url: "https://mcp.example.com/v2",
        oauth: { ...refreshedOwnConfig.oauth, scopeSource: "provider" },
      },
      updatedAt: new Date(Date.now() + 11_000),
    }).where(eq(toolConnections.id, ownConn!.id));
    const afterScopeSourceChange = await readFp();
    expect(diffFingerprints(afterUrlChange, afterScopeSourceChange)).toEqual(["toolConnectionsRev"]);

    await db.update(chatEndpoints).set({
      assignedAgentId: f.agentId,
      updatedAt: new Date(Date.now() + 12_000),
    }).where(eq(chatEndpoints.id, otherEndpoint!.id));
    const afterChannelAssigned = await readFp();
    expect(diffFingerprints(afterScopeSourceChange, afterChannelAssigned).sort()).toEqual([
      "chatEndpointsRev",
      "toolConnectionsRev",
    ]);

    const [installedChannelConn] = await db.insert(toolConnections).values({
      companyId: f.companyId,
      applicationId: channelApp!.id,
      name: "Other Bot Channel Installed For Agent",
      uid: `other-installed-ch-${randomUUID().slice(0, 8)}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
      config: { provider: "discord" },
      transportConfig: { provider: "discord" },
    }).returning();
    await db.insert(chatEndpoints).values({
      companyId: f.companyId,
      connectionId: installedChannelConn!.id,
      provider: "discord",
      publicId: `ep-${randomUUID().slice(0, 8)}`,
      status: "active",
      assignedAgentId: otherAgentId,
    });
    await db.insert(toolConnectionInstalls).values({
      companyId: f.companyId,
      connectionId: installedChannelConn!.id,
      targetType: "agent",
      targetId: f.agentId,
    });

    const installCache = new WarmTurnPrepareCache();
    connectorSpy.mockClear();
    expect((await harness.runPrepare(f, installCache)).prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();
    const beforeInstalledChannelChange = await readFp();
    await db.update(toolConnections).set({
      agentInstructions: { text: "Updated installed channel instructions" } as never,
      updatedAt: new Date(Date.now() + 13_000),
    }).where(eq(toolConnections.id, installedChannelConn!.id));
    expect(diffFingerprints(beforeInstalledChannelChange, await readFp())).toEqual(["toolConnectionsRev"]);
    expect((await harness.runPrepare(f, installCache)).prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);

    const [profileChannelConn] = await db.insert(toolConnections).values({
      companyId: f.companyId,
      applicationId: channelApp!.id,
      name: "Other Bot Channel Bound By Profile",
      uid: `other-profile-ch-${randomUUID().slice(0, 8)}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
      config: { provider: "discord" },
      transportConfig: { provider: "discord" },
    }).returning();
    await db.insert(chatEndpoints).values({
      companyId: f.companyId,
      connectionId: profileChannelConn!.id,
      provider: "discord",
      publicId: `ep-${randomUUID().slice(0, 8)}`,
      status: "active",
      assignedAgentId: otherAgentId,
    });
    const [agentProfile] = await db.insert(toolProfiles).values({
      companyId: f.companyId,
      name: "Agent Bound Channel Profile",
      profileKey: `agent-ch-prof-${randomUUID().slice(0, 8)}`,
    }).returning();
    await db.insert(toolProfileBindings).values({
      companyId: f.companyId,
      profileId: agentProfile!.id,
      targetType: "agent",
      targetId: f.agentId,
    });
    await db.insert(toolProfileEntries).values({
      companyId: f.companyId,
      profileId: agentProfile!.id,
      selectorType: "connection",
      connectionId: profileChannelConn!.id,
    });

    const profileCache = new WarmTurnPrepareCache();
    connectorSpy.mockClear();
    expect((await harness.runPrepare(f, profileCache)).prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();
    const beforeProfileChannelChange = await readFp();
    await db.update(toolConnections).set({
      status: "disabled",
      enabled: false,
      updatedAt: new Date(Date.now() + 14_000),
    }).where(eq(toolConnections.id, profileChannelConn!.id));
    expect(diffFingerprints(beforeProfileChannelChange, await readFp())).toEqual(["toolConnectionsRev"]);
    expect((await harness.runPrepare(f, profileCache)).prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);

    const [profileApp] = await db.insert(toolApplications).values({
      companyId: f.companyId,
      name: "Profile Bound Channel App",
      type: "mcp_http",
    }).returning();
    const [appBoundChannelConn] = await db.insert(toolConnections).values({
      companyId: f.companyId,
      applicationId: profileApp!.id,
      name: "Other Bot Channel Bound By Application",
      uid: `other-app-ch-${randomUUID().slice(0, 8)}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
      config: { provider: "discord" },
      transportConfig: { provider: "discord" },
    }).returning();
    await db.insert(chatEndpoints).values({
      companyId: f.companyId,
      connectionId: appBoundChannelConn!.id,
      provider: "discord",
      publicId: `ep-${randomUUID().slice(0, 8)}`,
      status: "active",
      assignedAgentId: otherAgentId,
    });
    await db.insert(toolProfileEntries).values({
      companyId: f.companyId,
      profileId: agentProfile!.id,
      selectorType: "application",
      applicationId: profileApp!.id,
    });
    const beforeAppBoundChannelChange = await readFp();
    await db.update(toolConnections).set({
      status: "disabled",
      enabled: false,
      updatedAt: new Date(Date.now() + 15_000),
    }).where(eq(toolConnections.id, appBoundChannelConn!.id));
    expect(diffFingerprints(beforeAppBoundChannelChange, await readFp())).toEqual(["toolConnectionsRev"]);

    const [catalogBoundChannelConn] = await db.insert(toolConnections).values({
      companyId: f.companyId,
      applicationId: channelApp!.id,
      name: "Other Bot Channel Bound By Catalog Entry",
      uid: `other-cat-ch-${randomUUID().slice(0, 8)}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
      config: { provider: "discord" },
      transportConfig: { provider: "discord" },
    }).returning();
    await db.insert(chatEndpoints).values({
      companyId: f.companyId,
      connectionId: catalogBoundChannelConn!.id,
      provider: "discord",
      publicId: `ep-${randomUUID().slice(0, 8)}`,
      status: "active",
      assignedAgentId: otherAgentId,
    });
    const [channelCatalogEntry] = await db.insert(toolCatalogEntries).values({
      companyId: f.companyId,
      connectionId: catalogBoundChannelConn!.id,
      name: `channel_post_message_${randomUUID().slice(0, 8)}`,
      toolName: "channel_post_message",
      versionHash: `vh-${randomUUID().slice(0, 8)}`,
      status: "active",
    }).returning();
    await db.insert(toolProfileEntries).values({
      companyId: f.companyId,
      profileId: agentProfile!.id,
      selectorType: "catalog_entry",
      catalogEntryId: channelCatalogEntry!.id,
    });
    const beforeCatalogBoundChannelChange = await readFp();
    await db.update(toolConnections).set({
      status: "disabled",
      enabled: false,
      updatedAt: new Date(Date.now() + 16_000),
    }).where(eq(toolConnections.id, catalogBoundChannelConn!.id));
    expect(diffFingerprints(beforeCatalogBoundChannelChange, await readFp())).toEqual(["toolConnectionsRev"]);
  });

  it("stabilizes toolAuthPoliciesRev against trust-rule hitCount, unchanged catalog refresh, native runtime gateways, and unrelated gateway/issue bindings while invalidating on real changes", async () => {
    const f = await harness.seedFixture();
    const { db } = harness;
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId: f.companyId,
      name: "Other Runner Agent",
      adapterType: "paperclip_runner",
      status: "idle",
      adapterConfig: { provider: "codex" },
      runtimeConfig: {},
    });

    const [app] = await db.insert(toolApplications).values({
      companyId: f.companyId,
      name: "Policy Test App",
      type: "mcp_http",
    }).returning();
    const [toolConn] = await db.insert(toolConnections).values({
      companyId: f.companyId,
      applicationId: app!.id,
      name: "Policy Tool Conn",
      uid: `pol-tool-${randomUUID().slice(0, 8)}`,
      connectionPurpose: "tool",
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
    }).returning();
    const [aiConn] = await db.insert(toolConnections).values({
      companyId: f.companyId,
      applicationId: app!.id,
      name: "Policy AI Conn",
      uid: `pol-ai-${randomUUID().slice(0, 8)}`,
      connectionPurpose: "ai",
      transport: "runtime_auth",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
    }).returning();
    const [otherChannelConn] = await db.insert(toolConnections).values({
      companyId: f.companyId,
      applicationId: app!.id,
      name: "Other Bot Channel Conn",
      uid: `pol-other-ch-${randomUUID().slice(0, 8)}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
    }).returning();
    await db.insert(chatEndpoints).values({
      companyId: f.companyId,
      connectionId: otherChannelConn!.id,
      provider: "discord",
      publicId: `ep-${randomUUID().slice(0, 8)}`,
      status: "active",
      assignedAgentId: otherAgentId,
    });

    const [catalogEntry] = await db.insert(toolCatalogEntries).values({
      companyId: f.companyId,
      applicationId: app!.id,
      connectionId: toolConn!.id,
      name: "search_docs",
      toolName: "search_docs",
      versionHash: "vh-1",
      schemaHash: "sh-1",
      status: "active",
    }).returning();

    const [trustPolicy] = await db.insert(toolPolicies).values({
      companyId: f.companyId,
      name: `trust-rule-${randomUUID().slice(0, 8)}`,
      policyType: "trust_rule",
      priority: 50,
      enabled: true,
      selectors: { connectionId: toolConn!.id },
      config: {
        trustRule: {
          action: "allow",
          hitCount: 1,
          lastHitAt: "2026-12-19T10:00:00Z",
        },
      },
    }).returning();

    const [boundProfile] = await db.insert(toolProfiles).values({
      companyId: f.companyId,
      name: "Agent Bound Profile",
      profileKey: `agent-bound-${randomUUID().slice(0, 8)}`,
      status: "active",
    }).returning();
    await db.insert(toolProfileBindings).values({
      companyId: f.companyId,
      profileId: boundProfile!.id,
      targetType: "agent",
      targetId: f.agentId,
    });

    const readFp = async () => {
      const res = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
        companyId: f.companyId,
        agentId: f.agentId,
        issueId: f.issueId,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(res.reason);
      return res;
    };

    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    expect((await harness.runPrepare(f, cache)).prepared.prepared).toBe(true);
    expect(cache.size).toBe(1);
    connectorSpy.mockClear();

    const base = await readFp();

    await db.update(toolPolicies).set({
      config: {
        trustRule: {
          action: "allow",
          hitCount: 42,
          lastHitAt: "2026-12-19T14:00:00Z",
        },
      },
      updatedAt: new Date(Date.now() + 5_000),
    }).where(eq(toolPolicies.id, trustPolicy!.id));

    await db.update(toolCatalogEntries).set({
      lastSeenAt: new Date(Date.now() + 5_000),
      updatedAt: new Date(Date.now() + 5_000),
    }).where(eq(toolCatalogEntries.id, catalogEntry!.id));

    await db.insert(toolCatalogEntries).values([
      {
        companyId: f.companyId,
        applicationId: app!.id,
        connectionId: aiConn!.id,
        name: "ai_internal_tool",
        toolName: "ai_internal_tool",
        versionHash: "vh-ai-1",
        status: "active",
      },
      {
        companyId: f.companyId,
        applicationId: app!.id,
        connectionId: otherChannelConn!.id,
        name: "other_bot_discord_tool",
        toolName: "other_bot_discord_tool",
        versionHash: "vh-ch-1",
        status: "active",
      },
    ]);

    const [nativeKeyProfile] = await db.insert(toolProfiles).values({
      companyId: f.companyId,
      name: `Native Key ${randomUUID().slice(0, 8)}`,
      profileKey: `native:${f.agentId}:abc123`,
      status: "active",
    }).returning();
    const [nativeSourceProfile] = await db.insert(toolProfiles).values({
      companyId: f.companyId,
      name: `Native Source ${randomUUID().slice(0, 8)}`,
      profileKey: `legacy-runner-${randomUUID().slice(0, 8)}`,
      metadata: { source: "paperclip_runner" },
      status: "active",
    }).returning();
    const [nativeGw] = await db.insert(toolMcpGateways).values([
      {
        companyId: f.companyId,
        name: `Native GW 1 ${randomUUID().slice(0, 8)}`,
        slug: `native-${randomUUID().slice(0, 8)}`,
        profileId: nativeKeyProfile!.id,
        agentId: f.agentId,
        status: "active",
      },
      {
        companyId: f.companyId,
        name: `Native GW 2 ${randomUUID().slice(0, 8)}`,
        slug: `native-src-${randomUUID().slice(0, 8)}`,
        profileId: nativeSourceProfile!.id,
        agentId: otherAgentId,
        status: "active",
      },
    ]).returning();

    const [otherExplicitProfile] = await db.insert(toolProfiles).values({
      companyId: f.companyId,
      name: `Other Explicit Profile ${randomUUID().slice(0, 8)}`,
      profileKey: `explicit-other-${randomUUID().slice(0, 8)}`,
      status: "active",
    }).returning();
    await db.insert(toolMcpGateways).values({
      companyId: f.companyId,
      name: `Other Agent Explicit GW ${randomUUID().slice(0, 8)}`,
      slug: `other-explicit-${randomUUID().slice(0, 8)}`,
      profileId: otherExplicitProfile!.id,
      agentId: otherAgentId,
      status: "active",
    });

    await db.insert(toolProfileBindings).values([
      {
        companyId: f.companyId,
        profileId: nativeKeyProfile!.id,
        targetType: "gateway",
        targetId: nativeGw!.id,
      },
      {
        companyId: f.companyId,
        profileId: otherExplicitProfile!.id,
        targetType: "issue",
        targetId: randomUUID(),
      },
    ]);

    await db.update(toolProfiles).set({
      updatedAt: new Date(Date.now() + 6_000),
    }).where(eq(toolProfiles.id, boundProfile!.id));

    const afterHarmlessChurn = await readFp();
    expect(diffFingerprints(base.fingerprint, afterHarmlessChurn.fingerprint)).toEqual([]);
    expect((await harness.runPrepare(f, cache)).prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();

    await db.update(toolPolicies).set({
      config: {
        trustRule: {
          action: "allow",
          hitCount: 42,
          lastHitAt: "2026-12-19T14:00:00Z",
          revokedAt: "2026-12-19T14:05:00Z",
        },
      },
      updatedAt: new Date(Date.now() + 10_000),
    }).where(eq(toolPolicies.id, trustPolicy!.id));
    const afterPolicyRevoke = await readFp();
    expect(diffFingerprints(afterHarmlessChurn.fingerprint, afterPolicyRevoke.fingerprint)).toEqual(["toolAuthPoliciesRev"]);
    expect(diffToolAuthPoliciesSubParts(afterHarmlessChurn.fingerprint.toolAuthPoliciesRev, afterPolicyRevoke.fingerprint.toolAuthPoliciesRev)).toEqual(["policies"]);

    await db.update(toolCatalogEntries).set({
      status: "quarantined",
      quarantinedAt: new Date(Date.now() + 11_000),
      updatedAt: new Date(Date.now() + 11_000),
    }).where(eq(toolCatalogEntries.id, catalogEntry!.id));
    const afterCatalogQuarantine = await readFp();
    expect(diffFingerprints(afterPolicyRevoke.fingerprint, afterCatalogQuarantine.fingerprint)).toEqual(["toolAuthPoliciesRev"]);
    expect(diffToolAuthPoliciesSubParts(afterPolicyRevoke.fingerprint.toolAuthPoliciesRev, afterCatalogQuarantine.fingerprint.toolAuthPoliciesRev)).toEqual(["catalog"]);

    await db.insert(toolMcpGateways).values({
      companyId: f.companyId,
      name: `Shared Explicit GW ${randomUUID().slice(0, 8)}`,
      slug: `shared-explicit-${randomUUID().slice(0, 8)}`,
      profileId: boundProfile!.id,
      status: "active",
    });
    const afterSharedGateway = await readFp();
    expect(diffFingerprints(afterCatalogQuarantine.fingerprint, afterSharedGateway.fingerprint)).toEqual(["toolAuthPoliciesRev"]);
    expect(diffToolAuthPoliciesSubParts(afterCatalogQuarantine.fingerprint.toolAuthPoliciesRev, afterSharedGateway.fingerprint.toolAuthPoliciesRev)).toEqual(["gateways"]);

    await db.update(toolProfiles).set({
      status: "archived",
      updatedAt: new Date(Date.now() + 12_000),
    }).where(eq(toolProfiles.id, boundProfile!.id));
    const afterBoundProfileArchive = await readFp();
    expect(diffFingerprints(afterSharedGateway.fingerprint, afterBoundProfileArchive.fingerprint)).toEqual(["toolAuthPoliciesRev"]);
    expect(diffToolAuthPoliciesSubParts(afterSharedGateway.fingerprint.toolAuthPoliciesRev, afterBoundProfileArchive.fingerprint.toolAuthPoliciesRev)).toEqual(["boundProfiles"]);
  });
});
