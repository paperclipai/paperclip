import { randomUUID } from "node:crypto";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiConnectionPool, AiManagedConnectionSummary } from "@paperclipai/shared";
import type { Db } from "@paperclipai/db";
import {
  aiConnectionPools,
  aiProviderDefaults,
  authUsers,
  companyMemberships,
  connectionGrantMembers,
  connectionGrants,
  plugins,
  toolConnectionInstalls,
  toolConnections,
} from "@paperclipai/db";

const mocks = vi.hoisted(() => ({
  listAccounts: vi.fn(),
  listProviders: vi.fn(),
  authorize: vi.fn(),
  capability: vi.fn(),
  getExperimental: vi.fn(),
}));

vi.mock("../services/ai-connections.js", () => ({
  aiConnectionService: () => ({
    list: mocks.listAccounts,
  }),
}));

vi.mock("../services/ai-provider-plugin.js", () => ({
  aiProviderPluginService: () => ({
    listProviders: mocks.listProviders,
  }),
}));

vi.mock("../services/connection-management.js", () => ({
  connectionManagementService: () => ({
    authorize: mocks.authorize,
    capability: mocks.capability,
  }),
  responsibleConnectionUser: (actor: { type: string; userId?: string; onBehalfOfUserId?: string }) =>
    actor.type === "agent" ? actor.onBehalfOfUserId ?? null : actor.userId ?? null,
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({
    getExperimental: mocks.getExperimental,
  }),
}));

import { errorHandler } from "../middleware/error-handler.js";
import { aiConnectionRoutes } from "../routes/ai-connections.js";
import { aiConnectionRouterService } from "../services/ai-connection-router.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeDb(
  poolRows: Array<{
    id: string;
    companyId: string;
    pluginKey: string;
    revision: number;
    config: Omit<AiConnectionPool, "id" | "companyId" | "pluginKey" | "revision">;
  }>,
  activeMemberships: Array<{ principalType: "agent" | "user"; principalId: string }> = [],
) {
  const pluginRowsByKey = new Map(
    poolRows.map((poolRow) => [
      poolRow.pluginKey,
      {
        id: randomUUID(),
        pluginKey: poolRow.pluginKey,
        status: "ready",
        manifestJson: {
          capabilities: ["ai.connections.route"],
        },
      },
    ]),
  );

  return {
    select: () => ({
      from: (table: unknown) => {
        if (table === aiConnectionPools) {
          return {
            innerJoin: () => ({
              where: async () => poolRows.map((pool) => ({ pool })),
            }),
          };
        }
        if (table === plugins) {
          return {
            where: async () => Array.from(pluginRowsByKey.values()),
          };
        }
        if (table === companyMemberships) {
          return {
            where: async () => activeMemberships,
          };
        }
        throw new Error("Unexpected table queried in ai-connections-perf test");
      },
    }),
  } as unknown as Db;
}

describe("GET /api/companies/:companyId/ai-connections performance & dedup", () => {
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const connectionId = randomUUID();
  const grantId = randomUUID();
  const poolId = randomUUID();
  const userId = "user-perf-1";

  const sampleAccount: AiManagedConnectionSummary = {
    id: connectionId,
    grantId,
    companyId,
    provider: "openai",
    method: "api_key",
    name: "Primary OpenAI",
    ownership: "personal",
    ownerUserId: userId,
    ownerName: "You",
    isDefault: true,
    status: "connected",
    usageProbeSupported: false,
  };

  const samplePoolRow = {
    id: poolId,
    companyId,
    pluginKey: "paperclip-ai-router",
    revision: 1,
    config: {
      name: "Shared Pool",
      enabled: true,
      mode: "round_robin" as const,
      thresholdPercent: 90,
      members: [
        {
          id: "member-1",
          binding: {
            provider: "openai" as const,
            method: "api_key" as const,
            mode: "delegated" as const,
            connectionId,
            grantId,
          },
          profile: {
            provider: "codex" as const,
            model: "gpt-5.4",
          },
        },
      ],
    },
  };

  const sampleProviders = [
    {
      pluginKey: "paperclip-provider-demo",
      name: "Demo Provider",
      protocol: "chat",
      models: [],
    },
  ];

  function buildApp(actor: Record<string, unknown>, db: Db) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor as typeof req.actor;
      next();
    });
    app.use("/api", aiConnectionRoutes(db));
    app.use(errorHandler);
    return app;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authorize.mockResolvedValue({
      allowed: true,
      resource: { type: "connection_management", companyId, purpose: "ai" },
      audit: { actorType: "user", actorId: userId },
      reauthorize: async () => {},
    });
    mocks.capability.mockResolvedValue({ allowed: true });
    mocks.getExperimental.mockResolvedValue({ enableAiConnectionRouters: true });
    mocks.listAccounts.mockResolvedValue([sampleAccount]);
    mocks.listProviders.mockResolvedValue(sampleProviders);
  });

  it("invokes aiConnectionService.list once and reuses preloaded accounts in pools.selectable", async () => {
    const db = makeFakeDb([samplePoolRow]);
    const app = buildApp(
      {
        type: "board",
        source: "session",
        userId,
        companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "member" }],
      },
      db,
    );

    const res = await request(app).get(`/api/companies/${companyId}/ai-connections`);

    expect(res.status).toBe(200);
    expect(mocks.listAccounts).toHaveBeenCalledTimes(1);
    expect(res.body).toEqual({
      currentUserId: userId,
      pools: [
        {
          ...samplePoolRow.config,
          id: poolId,
          companyId,
          pluginKey: samplePoolRow.pluginKey,
          revision: 1,
        },
      ],
      pluginProviders: sampleProviders,
      canManageConnections: true,
      connections: [
        {
          ...sampleAccount,
          canSetDefault: true,
        },
      ],
    });
  });

  it("keeps pools.selectable backward-compatible when preloadedAccounts is omitted", async () => {
    const db = makeFakeDb([samplePoolRow]);
    const poolsService = aiConnectionRouterService(db);

    const selectable = await poolsService.selectable(companyId, userId);

    expect(mocks.listAccounts).toHaveBeenCalledTimes(1);
    expect(mocks.listAccounts).toHaveBeenCalledWith(companyId, userId);
    expect(selectable).toHaveLength(1);
    expect(selectable[0]?.id).toBe(poolId);
  });

  it("executes independent post-ACL reads concurrently in a single parallel wave and deduplicates connections:configure", async () => {
    const accountsGate = deferred<AiManagedConnectionSummary[]>();
    const manageCapGate = deferred<{ allowed: boolean }>();
    const providersGate = deferred<typeof sampleProviders>();

    const allThreeStarted = deferred<void>();
    const started: string[] = [];
    const recordStart = (label: string) => {
      started.push(label);
      if (started.length === 3) allThreeStarted.resolve();
    };

    mocks.listAccounts.mockImplementation(() => {
      recordStart("accounts");
      return accountsGate.promise;
    });
    mocks.listProviders.mockImplementation(() => {
      recordStart("pluginProviders");
      return providersGate.promise;
    });
    mocks.capability.mockImplementation((_actor, _action, resource: { operation?: string }) => {
      if (resource.operation === "manage") {
        recordStart("canManageConnections");
        return manageCapGate.promise;
      }
      if (resource.operation === "PUT /companies/:companyId/ai-connections/default") {
        recordStart("personalDefaultCapability");
        return Promise.resolve({ allowed: true });
      }
      return Promise.resolve({ allowed: true });
    });

    const db = makeFakeDb([samplePoolRow]);
    const app = buildApp(
      {
        type: "board",
        source: "session",
        userId,
        companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "member" }],
      },
      db,
    );

    const responsePromise = request(app)
      .get(`/api/companies/${companyId}/ai-connections`)
      .then((response) => response);

    await allThreeStarted.promise;

    expect(started).toEqual(
      expect.arrayContaining([
        "accounts",
        "pluginProviders",
        "canManageConnections",
      ]),
    );
    expect(started).toHaveLength(3);

    accountsGate.resolve([sampleAccount]);
    providersGate.resolve(sampleProviders);
    manageCapGate.resolve({ allowed: true });

    const res = await responsePromise;
    expect(res.status).toBe(200);
    expect(mocks.listAccounts).toHaveBeenCalledTimes(1);
    expect(mocks.capability).toHaveBeenCalledTimes(1);
    expect(res.body.canManageConnections).toBe(true);
    expect(res.body.connections).toHaveLength(1);
    expect(res.body.connections[0]?.canSetDefault).toBe(true);
    expect(res.body.pools).toHaveLength(1);
    expect(res.body.pluginProviders).toEqual(sampleProviders);
  });

  it("preserves personal canSetDefault when board user cannot manage shared connections", async () => {
    mocks.capability.mockImplementation((_actor, _action, resource: { operation?: string }) => {
      if (resource.operation === "manage") return Promise.resolve({ allowed: false });
      if (resource.operation === "PUT /companies/:companyId/ai-connections/default") {
        return Promise.resolve({ allowed: true });
      }
      return Promise.resolve({ allowed: true });
    });

    const db = makeFakeDb([samplePoolRow]);
    const app = buildApp(
      {
        type: "board",
        source: "session",
        userId,
        companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "member" }],
      },
      db,
    );

    const res = await request(app).get(`/api/companies/${companyId}/ai-connections`);
    expect(res.status).toBe(200);
    expect(res.body.canManageConnections).toBe(false);
    expect(res.body.connections[0]?.canSetDefault).toBe(true);
  });

  it("fails closed on unauthorized company access with zero downstream reads", async () => {
    const db = makeFakeDb([samplePoolRow]);
    const app = buildApp(
      {
        type: "board",
        source: "session",
        userId,
        companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "member" }],
      },
      db,
    );

    const res = await request(app).get(`/api/companies/${otherCompanyId}/ai-connections`);

    expect(res.status).toBe(403);
    expect(mocks.listAccounts).not.toHaveBeenCalled();
    expect(mocks.listProviders).not.toHaveBeenCalled();
    expect(mocks.getExperimental).not.toHaveBeenCalled();
    expect(mocks.capability).not.toHaveBeenCalled();
  });

  it("fails closed on invalid agentId query parameter with zero downstream reads", async () => {
    const db = makeFakeDb([samplePoolRow]);
    const app = buildApp(
      {
        type: "board",
        source: "session",
        userId,
        companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "member" }],
      },
      db,
    );

    const res = await request(app).get(`/api/companies/${companyId}/ai-connections?agentId=not-a-uuid`);

    expect(res.status).toBe(400);
    expect(mocks.listAccounts).not.toHaveBeenCalled();
    expect(mocks.listProviders).not.toHaveBeenCalled();
    expect(mocks.getExperimental).not.toHaveBeenCalled();
    expect(mocks.capability).not.toHaveBeenCalled();
  });

  it("filters accounts and pools concurrently for delegated agents with shared readContext", async () => {
    const agentId = randomUUID();
    const deniedConnectionId = randomUUID();
    const deniedGrantId = randomUUID();
    const deniedPoolId = randomUUID();

    const deniedAccount: AiManagedConnectionSummary = {
      ...sampleAccount,
      id: deniedConnectionId,
      grantId: deniedGrantId,
      name: "Hidden OpenAI",
    };

    const deniedPoolRow = {
      ...samplePoolRow,
      id: deniedPoolId,
      config: {
        ...samplePoolRow.config,
        name: "Hidden Pool",
      },
    };

    mocks.listAccounts.mockResolvedValue([sampleAccount, deniedAccount]);

    const accountFilterGate = deferred<{ allowed: boolean }>();
    const poolFilterGate = deferred<{ allowed: boolean }>();
    const bothFiltersStarted = deferred<void>();
    const seenReadContexts: unknown[] = [];
    const filterStarts = new Set<string>();

    mocks.capability.mockImplementation(
      (
        _actor,
        action: string,
        resource: { connectionId?: string; operation?: string },
        options?: { readContext?: unknown },
      ) => {
        if (action === "connections:read") {
          seenReadContexts.push(options?.readContext);
          if (resource.connectionId === connectionId) {
            filterStarts.add("account");
            if (filterStarts.size === 2) bothFiltersStarted.resolve();
            return accountFilterGate.promise;
          }
          if (resource.connectionId === poolId) {
            filterStarts.add("pool");
            if (filterStarts.size === 2) bothFiltersStarted.resolve();
            return poolFilterGate.promise;
          }
          return Promise.resolve({ allowed: false });
        }
        return Promise.resolve({ allowed: resource.operation === "manage" });
      },
    );

    const db = makeFakeDb(
      [samplePoolRow, deniedPoolRow],
      [
        { principalType: "agent", principalId: agentId },
        { principalType: "user", principalId: userId },
      ],
    );
    const app = buildApp(
      {
        type: "agent",
        agentId,
        companyId,
        onBehalfOfUserId: userId,
        onBehalfOfMemberships: [{ companyId, status: "active", membershipRole: "member" }],
      },
      db,
    );

    const responsePromise = request(app)
      .get(`/api/companies/${companyId}/ai-connections`)
      .then((response) => response);

    // Account and pool filterConnectionManagementRows loops run concurrently.
    await bothFiltersStarted.promise;

    accountFilterGate.resolve({ allowed: true });
    poolFilterGate.resolve({ allowed: true });

    const res = await responsePromise;

    expect(res.status).toBe(200);
    expect(mocks.listAccounts).toHaveBeenCalledTimes(1);
    expect(res.body.connections.map((c: { id: string }) => c.id)).toEqual([connectionId]);
    expect(res.body.connections[0]).not.toHaveProperty("canSetDefault");
    expect(res.body.pools.map((p: { id: string }) => p.id)).toEqual([poolId]);
    expect(seenReadContexts.length).toBe(4);
    for (const ctx of seenReadContexts) {
      expect(ctx).toBe(seenReadContexts[0]);
      expect(ctx).toBeDefined();
    }
  });

  it("returns empty pools when enableAiConnectionRouters is false while still loading accounts once", async () => {
    mocks.getExperimental.mockResolvedValue({ enableAiConnectionRouters: false });

    const db = makeFakeDb([samplePoolRow]);
    const app = buildApp(
      {
        type: "board",
        source: "session",
        userId,
        companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "member" }],
      },
      db,
    );

    const res = await request(app).get(`/api/companies/${companyId}/ai-connections`);

    expect(res.status).toBe(200);
    expect(mocks.listAccounts).toHaveBeenCalledTimes(1);
    expect(res.body.pools).toEqual([]);
    expect(res.body.connections).toEqual([{ ...sampleAccount, canSetDefault: true }]);
    expect(res.body.pluginProviders).toEqual(sampleProviders);
    expect(res.body.canManageConnections).toBe(true);
  });

  it("batches plugin ownership lookups in pools.selectable and skips plugins query when no enabled pools exist", async () => {
    let pluginSelectCount = 0;
    const poolRows = [
      { ...samplePoolRow, id: randomUUID(), pluginKey: "router-alpha" },
      { ...samplePoolRow, id: randomUUID(), pluginKey: "router-beta" },
      { ...samplePoolRow, id: randomUUID(), pluginKey: "router-alpha" },
      { ...samplePoolRow, id: randomUUID(), pluginKey: "router-gamma", config: { ...samplePoolRow.config, enabled: false } },
    ];
    const pluginRows = [
      { id: randomUUID(), pluginKey: "router-alpha", status: "ready", manifestJson: { capabilities: ["ai.connections.route"] } },
      { id: randomUUID(), pluginKey: "router-beta", status: "ready", manifestJson: { capabilities: ["ai.connections.route"] } },
    ];
    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === aiConnectionPools) {
            return {
              innerJoin: () => ({
                where: async () => poolRows.map((pool) => ({ pool })),
              }),
            };
          }
          if (table === plugins) {
            pluginSelectCount += 1;
            return {
              where: async () => pluginRows,
            };
          }
          throw new Error("Unexpected table queried");
        },
      }),
    } as unknown as Db;

    const poolsService = aiConnectionRouterService(db);
    const selectable = await poolsService.selectable(companyId, userId, [sampleAccount]);

    expect(selectable).toHaveLength(3);
    expect(pluginSelectCount).toBe(1);

    pluginSelectCount = 0;
    const emptyDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === aiConnectionPools) {
            return {
              innerJoin: () => ({
                where: async () => [],
              }),
            };
          }
          if (table === plugins) {
            pluginSelectCount += 1;
            return { where: async () => [] };
          }
          throw new Error("Unexpected table queried");
        },
      }),
    } as unknown as Db;

    const emptySelectable = await aiConnectionRouterService(emptyDb).selectable(companyId, userId, [sampleAccount]);
    expect(emptySelectable).toEqual([]);
    expect(pluginSelectCount).toBe(0);
  });

  it("skips connection_grant_members query in aiConnectionService.list when there are no organization grants", async () => {
    const actualAiConnections = await vi.importActual<typeof import("../services/ai-connections.js")>(
      "../services/ai-connections.js",
    );
    let grantMembersSelectCount = 0;
    const personalConnection = {
      id: connectionId,
      companyId,
      name: "Personal OpenAI",
      enabled: true,
      status: "active",
      healthStatus: "ok",
      config: { ai: { provider: "openai", method: "api_key" } },
    };
    const personalGrant = {
      id: grantId,
      companyId,
      connectionId,
      kind: "user",
      subjectUserId: userId,
      status: "active",
      providerTenant: null,
    };
    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === toolConnections) {
            return {
              innerJoin: () => ({
                where: async () => [{ connection: personalConnection, grant: personalGrant }],
              }),
            };
          }
          if (table === aiProviderDefaults) {
            return { where: async () => [{ grantId }] };
          }
          if (table === authUsers) {
            return {
              innerJoin: async () => [{ id: userId, name: "Owner" }],
            };
          }
          if (table === connectionGrantMembers) {
            grantMembersSelectCount += 1;
            return { where: async () => [] };
          }
          throw new Error("Unexpected table queried");
        },
      }),
    } as unknown as Db;

    const listed = await actualAiConnections.aiConnectionService(db).list(companyId, userId);

    expect(grantMembersSelectCount).toBe(0);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(connectionId);
    expect(listed[0]?.isDefault).toBe(true);
    expect(listed[0]?.ownerName).toBe("Owner");
  });

  it("scopes connection_grant_members in aiConnectionService.list to organization grants with output parity", async () => {
    const actualAiConnections = await vi.importActual<typeof import("../services/ai-connections.js")>(
      "../services/ai-connections.js",
    );
    let grantMembersSelectCount = 0;
    let capturedGrantMembersWhere: SQL | undefined;
    const orgConnAllowed = randomUUID();
    const orgGrantAllowed = randomUUID();
    const orgConnDenied = randomUUID();
    const orgGrantDenied = randomUUID();
    const personalConnId = randomUUID();
    const personalGrantId = randomUUID();
    const rows = [
      {
        connection: {
          id: orgConnAllowed,
          companyId,
          name: "Shared OpenAI",
          enabled: true,
          status: "active",
          healthStatus: "ok",
          config: { ai: { provider: "openai", method: "api_key" } },
        },
        grant: {
          id: orgGrantAllowed,
          companyId,
          connectionId: orgConnAllowed,
          kind: "organization",
          subjectUserId: null,
          status: "active",
          providerTenant: null,
        },
      },
      {
        connection: {
          id: orgConnDenied,
          companyId,
          name: "Restricted OpenAI",
          enabled: true,
          status: "active",
          healthStatus: "ok",
          config: { ai: { provider: "openai", method: "api_key" } },
        },
        grant: {
          id: orgGrantDenied,
          companyId,
          connectionId: orgConnDenied,
          kind: "organization",
          subjectUserId: null,
          status: "active",
          providerTenant: null,
        },
      },
      {
        connection: {
          id: personalConnId,
          companyId,
          name: "Personal OpenAI",
          enabled: true,
          status: "active",
          healthStatus: "ok",
          config: { ai: { provider: "openai", method: "api_key" } },
        },
        grant: {
          id: personalGrantId,
          companyId,
          connectionId: personalConnId,
          kind: "user",
          subjectUserId: userId,
          status: "active",
          providerTenant: null,
        },
      },
    ];
    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === toolConnections) {
            return { innerJoin: () => ({ where: async () => rows }) };
          }
          if (table === aiProviderDefaults) {
            return { where: async () => [] };
          }
          if (table === authUsers) {
            return { innerJoin: async () => [] };
          }
          if (table === connectionGrantMembers) {
            grantMembersSelectCount += 1;
            return {
              where: async (whereExpr: SQL) => {
                capturedGrantMembersWhere = whereExpr;
                return [
                  { grantId: orgGrantDenied, subjectType: "user", subjectId: "other-user" },
                ];
              },
            };
          }
          throw new Error("Unexpected table queried");
        },
      }),
    } as unknown as Db;

    const listed = await actualAiConnections.aiConnectionService(db).list(companyId, userId);

    expect(grantMembersSelectCount).toBe(1);
    expect(capturedGrantMembersWhere).toBeDefined();
    const compiled = new PgDialect().sqlToQuery(capturedGrantMembersWhere!);
    expect(compiled.sql.toLowerCase()).toContain('"grant_id" in');
    expect(compiled.params).toContain(companyId);
    expect(compiled.params).toContain(orgGrantAllowed);
    expect(compiled.params).toContain(orgGrantDenied);
    expect(compiled.params).not.toContain(personalGrantId);
    expect(listed.map((item) => item.id).sort()).toEqual([orgConnAllowed, personalConnId].sort());
  });

  it("batches connection_grant_members and tool_connection_installs in parallel across managed plugins in listProviders", async () => {
    const actualPluginService = await vi.importActual<typeof import("../services/ai-provider-plugin.js")>(
      "../services/ai-provider-plugin.js",
    );
    const connA = randomUUID();
    const grantA = randomUUID();
    const connB = randomUUID();
    const grantB = randomUUID();
    const pluginAId = randomUUID();
    const pluginBId = randomUUID();

    const membersGate = deferred<Array<{ grantId: string; subjectType: string; subjectId: string }>>();
    const installsGate = deferred<Array<{ connectionId: string }>>();
    const bothBatchesStarted = deferred<void>();
    const counts = {
      toolConnections: 0,
      connectionGrants: 0,
      connectionGrantMembers: 0,
      toolConnectionInstalls: 0,
    };

    const installedPlugins = [
      {
        id: pluginAId,
        pluginKey: "paperclip-managed-a",
        status: "ready",
        manifestJson: {
          capabilities: ["ai.providers.provide"],
          aiProvider: {
            name: "Managed A",
            description: "Managed provider A",
            protocol: "chat",
            harnesses: ["opencode_local"],
            managedHarness: { baseHarness: "opencode_local", autoEnable: false },
          },
        },
      },
      {
        id: pluginBId,
        pluginKey: "paperclip-managed-b",
        status: "ready",
        manifestJson: {
          capabilities: ["ai.providers.provide"],
          aiProvider: {
            name: "Managed B",
            description: "Managed provider B",
            protocol: "messages",
            harnesses: ["claude_local"],
            managedHarness: { baseHarness: "claude_local", autoEnable: false },
          },
        },
      },
    ];

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) {
            return { where: async () => installedPlugins };
          }
          if (table === toolConnections) {
            counts.toolConnections += 1;
            return {
              where: async () => [
                {
                  id: connA,
                  companyId,
                  uid: "ai-plugin-managed:paperclip-managed-a",
                  config: {
                    ai: {
                      provider: "openai",
                      method: "api_key",
                      routing: { kind: "plugin", pluginKey: "paperclip-managed-a", protocol: "chat", models: [{ id: "m-a", label: "M A" }] },
                    },
                  },
                },
                {
                  id: connB,
                  companyId,
                  uid: "ai-plugin-managed:paperclip-managed-b",
                  config: {
                    ai: {
                      provider: "anthropic",
                      method: "api_key",
                      routing: { kind: "plugin", pluginKey: "paperclip-managed-b", protocol: "messages", models: [{ id: "m-b", label: "M B" }] },
                    },
                  },
                },
              ],
            };
          }
          if (table === connectionGrants) {
            counts.connectionGrants += 1;
            const rows = [
              { id: grantA, connectionId: connA },
              { id: grantB, connectionId: connB },
            ];
            return {
              where: () => Object.assign(Promise.resolve(rows), { limit: async () => rows.slice(0, 1) }),
            };
          }
          if (table === connectionGrantMembers) {
            counts.connectionGrantMembers += 1;
            if (counts.connectionGrantMembers === 1 && counts.toolConnectionInstalls === 1) {
              bothBatchesStarted.resolve();
            }
            return { where: () => membersGate.promise };
          }
          if (table === toolConnectionInstalls) {
            counts.toolConnectionInstalls += 1;
            if (counts.connectionGrantMembers === 1 && counts.toolConnectionInstalls === 1) {
              bothBatchesStarted.resolve();
            }
            return {
              where: () => Object.assign(installsGate.promise, { limit: () => installsGate.promise }),
            };
          }
          throw new Error("Unexpected table queried");
        },
      }),
    } as unknown as Db;

    const workerManager = {
      isRunning: () => true,
      call: vi.fn(async (pluginId: string) => ({
        available: true,
        models: [{ id: pluginId === pluginAId ? "m-a" : "m-b", label: "Model" }],
      })),
    };

    const providerService = actualPluginService.aiProviderPluginService(db, workerManager as never);
    const listPromise = providerService.listProviders({ companyId, userId });

    await bothBatchesStarted.promise;

    expect(counts.toolConnections).toBe(1);
    expect(counts.connectionGrants).toBe(1);
    expect(counts.connectionGrantMembers).toBe(1);
    expect(counts.toolConnectionInstalls).toBe(1);

    membersGate.resolve([{ grantId: grantB, subjectType: "user", subjectId: "other-user" }]);
    installsGate.resolve([{ connectionId: connA }, { connectionId: connB }]);

    const providers = await listPromise;
    expect(providers).toHaveLength(2);
    expect(providers.find((p) => p.pluginKey === "paperclip-managed-a")?.managedConnection).toEqual({
      connectionId: connA,
      grantId: grantA,
      provider: "openai",
      method: "api_key",
    });
    expect(providers.find((p) => p.pluginKey === "paperclip-managed-b")?.managedConnection).toBeUndefined();
  });
});
