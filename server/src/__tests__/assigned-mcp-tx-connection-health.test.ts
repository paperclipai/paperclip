import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  chatEndpoints,
  companies,
  connectionEventDeliveries,
  connectionGrants,
  createDb,
  issues,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { withIgnoredAssignedMcpBackgroundRefreshInvalidation } from "../services/assigned-mcp-invalidation-guard.js";
import { createDiscordGatewayEvents } from "../services/chat-channels/discord/gateway-events.js";
import { createChatResourceReconciliation } from "../services/chat-channels/resource-reconciliation.js";
import { DEFAULT_WARM_TURN_PREPARE_CACHE_TTL_MS } from "../services/heartbeat/warm-turn-prepare-cache.js";
import { ASSIGNED_CATALOG_RETAIN_TTL_MS } from "../services/native-runtime/assigned-mcp-catalog-cache.js";
import type { EndpointRow, RuntimeContext } from "../services/chat-channels/runtime-types.js";
import { githubConnectionEventService } from "../services/github-connection-events.js";
import {
  createAssignedMcpTools,
  registerAssignedMcpGateway,
} from "../services/native-runtime/assigned-mcp-tools.js";
import type { PaperclipCloudConnector } from "../services/oauth-broker-types.js";
import type { WebhookBrokerConnector } from "../services/webhook-broker-plugin.js";
import { createGitHubGrantContinuity } from "../services/tool-access/github-grant-continuity.js";
import { createToolCatalogPublication } from "../services/tool-access/catalog/publication.js";
import { saveMcpNegotiation } from "../services/tool-access/mcp-protocol-config.js";
import type { ToolGatewayDescriptor, ToolGatewayService } from "../services/tool-gateway.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function descriptor(name: string): ToolGatewayDescriptor {
  return {
    name,
    displayName: name,
    description: `Run ${name}`,
    risk: "read",
    providerType: "mcp_remote",
    upstreamToolName: name,
    parametersSchema: { type: "object", properties: { q: { type: "string" } } },
  } as unknown as ToolGatewayDescriptor;
}

describeEmbeddedPostgres("assigned-MCP cache invalidation on transactional tool_connections updates", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("assigned-mcp-tx-conn-health");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(connectionEventDeliveries);
    await db.delete(chatEndpoints);
    await db.delete(connectionGrants);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await stopDb?.();
  });

  it("preserves assignedCatalogByDigest on steady-state Discord gateway ready events and invalidates on degraded-to-healthy recovery", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const endpointId = randomUUID();
    const issueId = randomUUID();
    const gatewayPublicId = `gw-tx-health-${randomUUID().slice(0, 8)}`;
    const digest = `sha256:tx-health-${randomUUID().slice(0, 8)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Tx Health Co",
      issuePrefix: `TH${randomUUID().slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Discord Agent",
      role: "engineer",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "Discord Chat",
      type: "chat",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Discord Bot",
      uid: randomUUID(),
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
      healthMessage: "Connected",
    });
    const [endpointRow] = await db
      .insert(chatEndpoints)
      .values({
        id: endpointId,
        companyId,
        connectionId,
        provider: "discord",
        publicId: endpointId,
        assignedAgentId: agentId,
        status: "active",
        setup: { step: "complete" },
      })
      .returning();

    const listToolsForNamedGateway = vi.fn(async () => [descriptor("discord:send_message")]);
    const validateNamedGatewayToken = vi.fn(async () => true);
    const gateway = {
      listToolsForNamedGateway,
      validateNamedGatewayToken,
      executeTool: vi.fn(async () => ({ status: "completed", result: {} })),
    } as unknown as ToolGatewayService;

    registerAssignedMcpGateway(db, gateway);

    const discordEvents = createDiscordGatewayEvents(db, {
      ensureDiscordGatewayRuntimeIsCurrent: async () => true,
      discordGatewayRuntimeIsCurrent: () => true,
      runtimeCallbackRecord: async () => ({ endpoint: endpointRow }) as never,
      runtimeCallbackEndpoint: async () => endpointRow as unknown as EndpointRow,
      applyProviderLifecycleEffect: async () => false,
      runtimeGeneration: () => 1,
    });
    const runtimeContext = { generation: 1 } as unknown as RuntimeContext;

    // Turn 1: cold populate assignedCatalogByDigest.
    const t1 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-1",
      companyId,
      agentId: "agent-1",
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t1.cacheMeta).toMatchObject({ cacheHit: false, missReason: "no_digest_entry" });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    t1.close();

    // 1. Real production Discord gateway "ready" event on an already active/enabled/healthy
    // connection must update healthCheckedAt WITHOUT invalidating assignedCatalogByDigest.
    await discordEvents.handleDiscordGatewayEvent(
      { endpointId, sequence: 1, event: { type: "ready" } } as never,
      runtimeContext,
    );
    const [afterSteadyReady] = await db
      .select({ healthCheckedAt: toolConnections.healthCheckedAt })
      .from(toolConnections)
      .where(eq(toolConnections.id, connectionId));
    expect(afterSteadyReady?.healthCheckedAt).not.toBeNull();

    // 2. Guarded background OAuth refresh inside a transaction must NOT invalidate.
    await withIgnoredAssignedMcpBackgroundRefreshInvalidation(() =>
      db.transaction(async (tx) => {
        await tx
          .update(toolConnections)
          .set({
            config: { refreshed: true },
            transportConfig: { refreshed: true },
            updatedAt: new Date(),
          })
          .where(eq(toolConnections.id, connectionId));
      }),
    );

    // Turn 2: warm cache HIT!
    const t2 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-2",
      companyId,
      agentId: "agent-1",
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t2.cacheMeta).toEqual({ cacheHit: true });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    t2.close();

    // 3. Real recovery transition (degraded -> healthy) through the production Discord gateway
    // "ready" handler MUST invalidate fail-closed with `local:tx:update:tool_connections`.
    await db
      .update(toolConnections)
      .set({ healthStatus: "degraded", updatedAt: new Date() })
      .where(eq(toolConnections.id, connectionId));

    // Repopulate catalog while connection is degraded.
    const t3 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-3",
      companyId,
      agentId: "agent-1",
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t3.cacheMeta).toMatchObject({
      cacheHit: false,
      missReason: "no_digest_entry",
      lastInvalidatedBy: "local:update:tool_connections",
    });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(2);
    t3.close();

    // Production "ready" event transitions healthStatus degraded -> healthy inside tx -> MUST invalidate!
    await discordEvents.handleDiscordGatewayEvent(
      { endpointId, sequence: 2, event: { type: "ready" } } as never,
      runtimeContext,
    );

    const [recoveredConnection] = await db
      .select({ healthStatus: toolConnections.healthStatus })
      .from(toolConnections)
      .where(eq(toolConnections.id, connectionId));
    expect(recoveredConnection?.healthStatus).toBe("healthy");

    const t4 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-4",
      companyId,
      agentId: "agent-1",
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t4.cacheMeta).toMatchObject({
      cacheHit: false,
      missReason: "no_digest_entry",
      lastInvalidatedBy: "local:tx:update:tool_connections",
      digestEntriesForCompany: 0,
    });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(3);
    t4.close();
  });

  it("preserves assignedCatalogByDigest across saveMcpNegotiation", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const gatewayPublicId = `gw-neg-${randomUUID().slice(0, 8)}`;
    const digest = `sha256:neg-${randomUUID().slice(0, 8)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Negotiation Co",
      issuePrefix: `NC${randomUUID().slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Negotiation Agent",
      role: "engineer",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Negotiation Issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "Remote MCP",
      type: "mcp_http",
    });
    const [connectionRow] = await db
      .insert(toolConnections)
      .values({
        id: connectionId,
        companyId,
        applicationId,
        name: "Remote MCP",
        uid: randomUUID(),
        transport: "mcp_remote",
        status: "active",
        enabled: true,
        healthStatus: "ok",
        config: { url: "https://mcp.example.test/v1" },
        transportConfig: { url: "https://mcp.example.test/v1" },
      })
      .returning();

    const listToolsForNamedGateway = vi.fn(async () => [descriptor("mcp:ping")]);
    const validateNamedGatewayToken = vi.fn(async () => true);
    const gateway = {
      listToolsForNamedGateway,
      validateNamedGatewayToken,
      executeTool: vi.fn(async () => ({ status: "completed", result: {} })),
    } as unknown as ToolGatewayService;

    registerAssignedMcpGateway(db, gateway);

    const t1 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-neg-1",
      companyId,
      agentId,
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t1.cacheMeta).toMatchObject({ cacheHit: false, missReason: "no_digest_entry" });
    t1.close();

    const saved = await saveMcpNegotiation(db, connectionRow!, {
      mcpProtocolVersion: "2025-03-26",
      mcpSessionRequired: true,
    });
    expect(saved?.config).toMatchObject({
      url: "https://mcp.example.test/v1",
      mcpProtocolVersion: "2025-03-26",
      mcpSessionRequired: true,
    });

    const t2 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-neg-2",
      companyId,
      agentId,
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t2.cacheMeta).toEqual({ cacheHit: true });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    t2.close();
  });

  it("preserves assignedCatalogByDigest on steady-state GitHub continuity refreshes and routine webhooks, and invalidates on access or status changes", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const userId = `gh-user-${randomUUID()}`;
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const grantId = randomUUID();
    const gatewayPublicId = `gw-gh-${randomUUID().slice(0, 8)}`;
    const digest = `sha256:gh-${randomUUID().slice(0, 8)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "GitHub Cache Co",
      issuePrefix: `GH${randomUUID().slice(0, 4).toUpperCase()}`,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: "GitHub Owner",
      email: `${userId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "GitHub Agent",
      role: "engineer",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "GitHub Issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "GitHub",
      type: "mcp_http",
    });
    const [connectionRow] = await db
      .insert(toolConnections)
      .values({
        id: connectionId,
        companyId,
        applicationId,
        name: "GitHub",
        uid: randomUUID(),
        transport: "mcp_remote",
        authKind: "oauth",
        credentialPolicy: "per_user",
        status: "active",
        enabled: true,
        healthStatus: "ok",
        config: {
          sourceTemplateKey: "github",
          oauth: { strategy: "paperclip_cloud_connector", connectorProfile: "github.code" },
        },
      })
      .returning();

    const baseRepositories = [
      { id: "201", fullName: "octocat/demo", installationId: "101", private: true },
    ];
    const [initialGrant] = await db
      .insert(connectionGrants)
      .values({
        id: grantId,
        companyId,
        connectionId,
        kind: "user",
        subjectUserId: userId,
        status: "active",
        credentialSecretRefs: [
          { configPath: "oauth.access_token", secretId: randomUUID(), versionSelector: "latest" },
        ],
        providerTenant: {
          github: {
            userId: "42",
            login: "octocat",
            installationCount: 1,
            repositoryCount: 1,
            repositorySelection: "selected",
            installationIds: ["101"],
            installationOwnerLogins: ["octocat"],
            repositories: baseRepositories,
            installationUrl: "https://github.com/settings/installations",
            managementUrl: "https://github.com/settings/installations",
            accessRevision: "rev-1",
            lastAccessRefreshAt: "2026-01-01T10:00:00.000Z",
            webhookHealth: "healthy",
          },
        },
      })
      .returning();

    const listToolsForNamedGateway = vi.fn(async () => [descriptor("github:list_prs")]);
    const validateNamedGatewayToken = vi.fn(async () => true);
    const gateway = {
      listToolsForNamedGateway,
      validateNamedGatewayToken,
      executeTool: vi.fn(async () => ({ status: "completed", result: {} })),
    } as unknown as ToolGatewayService;
    registerAssignedMcpGateway(db, gateway);

    const checkCache = async (token: string) => {
      const result = await createAssignedMcpTools({
        gateway,
        gatewayPublicId,
        bearerToken: token,
        companyId,
        agentId,
        issueId,
        expectedAssignmentDigest: digest,
      });
      result.close();
      return result.cacheMeta;
    };

    // Seed assignedCatalogByDigest.
    expect(await checkCache("tok-gh-1")).toMatchObject({ cacheHit: false, missReason: "no_digest_entry" });

    // 1. Steady-state GitHub continuity refresh (active, !syncBindings, unchanged repos) preserves cache.
    let fetchedRepos: Array<{ id: number; full_name: string; private: boolean }> = [
      { id: 201, full_name: "octocat/demo", private: true },
    ];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/user") return Response.json({ id: 42, login: "octocat" });
      if (path === "/user/installations") {
        return Response.json({
          installations: [{ id: 101, repository_selection: "selected", account: { login: "octocat" } }],
        });
      }
      if (path === "/user/installations/101/repositories") {
        return Response.json({ repositories: fetchedRepos });
      }
      throw new Error(`Unexpected fetch path: ${path}`);
    });
    const setWebhookBinding = vi.fn(async () => {});
    const continuity = createGitHubGrantContinuity(db, {
      now: () => new Date("2026-01-01T12:00:00.000Z"),
      currentCloudConnector: () => ({ setWebhookBinding } as unknown as PaperclipCloudConnector),
      refreshOAuthGrantCredentials: vi.fn(async ({ grantId: targetGrantId }: { grantId: string }) => {
        const [latest] = await db
          .select()
          .from(connectionGrants)
          .where(eq(connectionGrants.id, targetGrantId));
        return latest!;
      }) as never,
      resolveOAuthGrantSecret: vi.fn(async () => ({
        value: "gh-access-token",
        secretId: "sec-1",
        version: 1,
      })) as never,
    });

    const refreshedUnchanged = await continuity.refreshManagedGitHubGrantAccess(
      connectionRow!,
      initialGrant!,
    );
    expect(await checkCache("tok-gh-2")).toEqual({ cacheHit: true });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);

    // 2. Routine pull_request webhook (non-installation branch) preserves cache.
    const bindingId = `${grantId}_101`;
    let leasedEvents: Array<Record<string, unknown>> = [
      {
        id: `del-pr-${randomUUID()}`,
        provider: "github",
        event: "pull_request",
        action: "opened",
        installationId: "101",
        repositoryId: "201",
        bindingIds: [bindingId],
        createdAt: "2026-01-01T12:05:00.000Z",
        payload: { repository: "octocat/demo", number: 7, state: "open", merged: false },
      },
    ];
    const eventConnector = {
      leaseEvents: vi.fn(async () => ({ leaseId: `lease-${randomUUID()}`, events: leasedEvents })),
      acknowledgeEvents: vi.fn(async () => leasedEvents.length),
      acknowledgeEventsWithReceipts: vi.fn(async () => ({ acknowledged: leasedEvents.length, formReceipts: [] })),
    } as unknown as WebhookBrokerConnector;
    const eventsService = githubConnectionEventService(db, {
      connector: eventConnector,
      now: () => new Date("2026-01-01T12:06:00.000Z"),
    });
    const prPoll = await eventsService.pollOnce({ forDelivery: true });
    expect(prPoll.processed).toBe(1);
    expect(await checkCache("tok-gh-3")).toEqual({ cacheHit: true });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);

    // 3. Stale installation event (older than lastAccessRefreshAt) preserves cache.
    leasedEvents = [
      {
        id: `del-stale-${randomUUID()}`,
        provider: "github",
        event: "installation",
        action: "created",
        installationId: "101",
        repositoryId: null,
        bindingIds: [bindingId],
        createdAt: "2026-01-01T09:00:00.000Z",
        payload: {},
      },
    ];
    const stalePoll = await eventsService.pollOnce({ forDelivery: true });
    expect(stalePoll.processed).toBe(1);
    expect(await checkCache("tok-gh-4")).toEqual({ cacheHit: true });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);

    // 4. Continuity refresh where repository list changes (same installationIds) MUST invalidate cache.
    fetchedRepos = [
      { id: 201, full_name: "octocat/demo", private: true },
      { id: 202, full_name: "octocat/new-repo", private: true },
    ];
    await continuity.refreshManagedGitHubGrantAccess(
      connectionRow!,
      refreshedUnchanged,
    );
    expect(await checkCache("tok-gh-5")).toMatchObject({ cacheHit: false });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(2);

    // 5. Continuity refresh recovering from needs_reauthorization -> active MUST invalidate cache.
    const [reauthGrant] = await db
      .update(connectionGrants)
      .set({ status: "needs_reauthorization", updatedAt: new Date("2026-01-01T12:07:00.000Z") })
      .where(eq(connectionGrants.id, grantId))
      .returning();
    expect(await checkCache("tok-gh-6")).toMatchObject({ cacheHit: false });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(3);
    await continuity.refreshManagedGitHubGrantAccess(connectionRow!, reauthGrant!);
    expect(await checkCache("tok-gh-7")).toMatchObject({ cacheHit: false });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(4);

    // 6. installation_repositories webhook adding a repo MUST invalidate cache.
    const newerThanRefresh = new Date(Date.now() + 60_000).toISOString();
    leasedEvents = [
      {
        id: `del-repo-add-${randomUUID()}`,
        provider: "github",
        event: "installation_repositories",
        action: "added",
        installationId: "101",
        repositoryId: null,
        bindingIds: [bindingId],
        createdAt: newerThanRefresh,
        payload: { repositoriesAdded: [{ id: 203, full_name: "octocat/third" }] },
      },
    ];
    const repoAddPoll = await eventsService.pollOnce({ forDelivery: true });
    expect(repoAddPoll.processed).toBe(1);
    expect(await checkCache("tok-gh-8")).toMatchObject({ cacheHit: false });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(5);

    // 7. installation deleted (unavailable) webhook MUST invalidate cache.
    leasedEvents = [
      {
        id: `del-unavail-${randomUUID()}`,
        provider: "github",
        event: "installation",
        action: "deleted",
        installationId: "101",
        repositoryId: null,
        bindingIds: [bindingId],
        createdAt: newerThanRefresh,
        payload: {},
      },
    ];
    const unavailPoll = await eventsService.pollOnce({ forDelivery: true });
    expect(unavailPoll.processed).toBe(1);
    expect(await checkCache("tok-gh-9")).toMatchObject({ cacheHit: false });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(6);

    fetchSpy.mockRestore();
  });

  it("uses extended warm cache TTL defaults (60m prepare cache, 30m retained MCP catalog)", () => {
    expect(DEFAULT_WARM_TURN_PREPARE_CACHE_TTL_MS).toBe(60 * 60_000);
    expect(ASSIGNED_CATALOG_RETAIN_TTL_MS).toBe(30 * 60_000);
  });

  it("preserves assignedCatalogByDigest on steady-state lastCatalogRefreshAt and resource-reconciliation health writes, while invalidating on real state transitions", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const endpointId = randomUUID();
    const issueId = randomUUID();
    const gatewayPublicId = `gw-reconcile-${randomUUID().slice(0, 8)}`;
    const digest = `sha256:reconcile-${randomUUID().slice(0, 8)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Reconcile Health Co",
      issuePrefix: `RH${randomUUID().slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Reconcile Agent",
      role: "engineer",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "Slack Chat",
      type: "chat",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Slack Bot",
      uid: randomUUID(),
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
      healthMessage: "Connected",
    });
    const [endpointRow] = await db
      .insert(chatEndpoints)
      .values({
        id: endpointId,
        companyId,
        connectionId,
        provider: "slack",
        publicId: endpointId,
        assignedAgentId: agentId,
        status: "active",
        setup: { step: "complete" },
      })
      .returning();

    const listToolsForNamedGateway = vi.fn(async () => [descriptor("slack:list_channels")]);
    const validateNamedGatewayToken = vi.fn(async () => true);
    const gateway = {
      listToolsForNamedGateway,
      validateNamedGatewayToken,
      executeTool: vi.fn(async () => ({ status: "completed", result: {} })),
    } as unknown as ToolGatewayService;

    registerAssignedMcpGateway(db, gateway);

    const t1 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-rec-1",
      companyId,
      agentId,
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t1.cacheMeta).toMatchObject({ cacheHit: false });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    t1.close();

    const refreshedAt = new Date();
    await db
      .update(toolConnections)
      .set({
        healthMessage: "Tool catalog refreshed.",
        healthCheckedAt: refreshedAt,
        lastHealthAt: refreshedAt,
        lastCatalogRefreshAt: refreshedAt,
        lastError: null,
        updatedAt: refreshedAt,
      })
      .where(eq(toolConnections.id, connectionId));

    const reconciliation = createChatResourceReconciliation(db, {
      endpointRecord: async () => ({ endpoint: endpointRow! }),
      withCredentialMutationLease: (async (_endpoint: unknown, fn: (guard: { assertOwned: () => Promise<void> }) => Promise<unknown>) =>
        fn({ assertOwned: async () => undefined })) as never,
      runtimeGeneration: () => 1,
      maxErrorText: 500,
    });

    await reconciliation.applyProviderAvailability({
      currentEndpoint: endpointRow!,
      effect: { kind: "endpoint", availability: "available", reason: "Connected" } as never,
      credentialLease: { assertOwned: async () => undefined } as never,
      staleResourceEffect: false,
      claimed: { id: randomUUID() },
      candidate: { attempts: 1 },
    });

    const t2 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-rec-2",
      companyId,
      agentId,
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t2.cacheMeta).toEqual({ cacheHit: true });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    t2.close();

    await db
      .update(toolConnections)
      .set({ healthStatus: "degraded", updatedAt: new Date() })
      .where(eq(toolConnections.id, connectionId));

    const t3 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-rec-3",
      companyId,
      agentId,
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t3.cacheMeta).toMatchObject({
      cacheHit: false,
      lastInvalidatedBy: "local:update:tool_connections",
    });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(2);
    t3.close();

    await reconciliation.applyProviderAvailability({
      currentEndpoint: endpointRow!,
      effect: { kind: "endpoint", availability: "available", reason: "Connected" } as never,
      credentialLease: { assertOwned: async () => undefined } as never,
      staleResourceEffect: false,
      claimed: { id: randomUUID() },
      candidate: { attempts: 1 },
    });

    const t4 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-rec-4",
      companyId,
      agentId,
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t4.cacheMeta).toMatchObject({
      cacheHit: false,
      lastInvalidatedBy: "local:tx:update:tool_connections",
    });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(3);
    t4.close();
  });

  it("preserves assignedCatalogByDigest across unchanged refreshCatalog when quarantineNewEntries is already true", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const issueId = randomUUID();
    const gatewayPublicId = `gw-pub-${randomUUID().slice(0, 8)}`;
    const digest = `sha256:pub-${randomUUID().slice(0, 8)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Catalog Pub Co",
      issuePrefix: `CP${randomUUID().slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Catalog Agent",
      role: "engineer",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "Railway App",
      type: "chat",
    });
    const [connectionRow] = await db
      .insert(toolConnections)
      .values({
        id: connectionId,
        companyId,
        applicationId,
        name: "Railway",
        uid: randomUUID(),
        transport: "mcp_remote",
        status: "active",
        enabled: true,
        healthStatus: "ok",
        healthMessage: "Tool catalog refreshed.",
        config: { url: "https://mcp.railway.com", quarantineNewEntries: true },
        transportConfig: { url: "https://mcp.railway.com", quarantineNewEntries: true },
      })
      .returning();

    const listToolsForNamedGateway = vi.fn(async () => [descriptor("railway:list_services")]);
    const validateNamedGatewayToken = vi.fn(async () => true);
    const gateway = {
      listToolsForNamedGateway,
      validateNamedGatewayToken,
      executeTool: vi.fn(async () => ({ status: "completed", result: {} })),
    } as unknown as ToolGatewayService;

    registerAssignedMcpGateway(db, gateway);

    const t1 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-pub-1",
      companyId,
      agentId,
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t1.cacheMeta).toMatchObject({ cacheHit: false });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    t1.close();

    const refreshCatalog = createToolCatalogPublication(db, {
      now: () => new Date(),
      audit: async () => undefined,
      getConnectionRow: async () => connectionRow!,
      discoverTools: async () => [],
      assertConnectorConnectionSetupEnabled: async () => undefined,
      updateConnectionHealth: async () => connectionRow!,
      vaultGrantForConnection: async () => null,
      ensureRuntimeSlot: async () => null as never,
      enableCatalogEntriesByDefault: async () => undefined,
    });

    await refreshCatalog(connectionId, undefined, { enableAllByDefault: false, skipDefaultProfileSync: true });

    const t2 = await createAssignedMcpTools({
      gateway,
      gatewayPublicId,
      bearerToken: "tok-pub-2",
      companyId,
      agentId,
      issueId,
      expectedAssignmentDigest: digest,
    });
    expect(t2.cacheMeta).toEqual({ cacheHit: true });
    expect(listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    t2.close();
  });
});
