import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { activityLog, companies, connectionGrants, instanceSettings, toolConnections, type Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import * as liveEvents from "../services/live-events.js";
import type { ActivityPublication } from "../services/activity-log.js";
import {
  markGrantNeedsReauthorization,
  recordGrantsNeedsReauthorization,
} from "../services/connection-grant-reauthorization.js";
import { createGitHubGrantContinuity } from "../services/tool-access/github-grant-continuity.js";
import { createVercelCredentialService } from "../services/tool-access/vercel-credentials.js";
import { createOAuthGrantRefresh } from "../services/tool-access/oauth/grant-refresh.js";
import { PaperclipCloudConnectorError, type PaperclipCloudConnector } from "../services/paperclip-cloud-connector.js";
import { VercelConnectClientError, type VercelConnectClient } from "../services/vercel-connect.js";

const dialect = new PgDialect();

type GrantRecord = {
  id: string;
  companyId: string;
  connectionId: string;
  kind: "organization" | "user" | "agent";
  subjectAgentId: string | null;
  subjectUserId: string | null;
  status: string;
  providerTenant: Record<string, unknown> | null;
  credentialSecretRefs: Array<{ configPath: string; secretId: string }>;
  externalCredential: Record<string, unknown> | null;
  updatedAt: Date;
};

function matchesStatusPredicates(status: string, sqlText: string, params: unknown[]) {
  for (const match of sqlText.matchAll(/"status"\s*(=|<>|!=)\s*\$(\d+)/gi)) {
    const op = match[1];
    const expected = params[Number(match[2]) - 1];
    if (op === "=" && status !== expected) return false;
    if ((op === "<>" || op === "!=") && status === expected) return false;
  }
  for (const match of sqlText.matchAll(/"status"\s*(=|<>|!=)\s*'([^']*)'/gi)) {
    const op = match[1];
    const expected = match[2];
    if (op === "=" && status !== expected) return false;
    if ((op === "<>" || op === "!=") && status === expected) return false;
  }
  return true;
}

function createFakeReauthDb(
  initialGrants: GrantRecord[],
  options: { failActivityInsert?: boolean; failConnectionUpdate?: boolean } = {},
) {
  const grants = new Map(initialGrants.map((grant) => [grant.id, { ...grant }]));
  const insertedActivities: Array<Record<string, unknown>> = [];
  const updateCalls: Array<{ set: Record<string, unknown>; sqlText: string; params: unknown[] }> = [];
  let companyLookupCount = 0;
  let activityInsertBatchCount = 0;

  function runUpdate(table: unknown, setValues: Record<string, unknown>, cond: SQL | undefined) {
    const query = cond ? dialect.sqlToQuery(cond) : { sql: "", params: [] };
    updateCalls.push({ set: setValues, sqlText: query.sql, params: query.params });
    if (table === toolConnections) {
      if (options.failConnectionUpdate) {
        throw new Error("connection update failed");
      }
      return [{ id: "connection-updated", companyId: query.params[1] ?? "company" }];
    }
    if (table !== connectionGrants) return [];
    const matched: GrantRecord[] = [];
    for (const grant of grants.values()) {
      const idMatches = query.params.length === 0 || query.params.includes(grant.id);
      if (!idMatches) continue;
      if (!matchesStatusPredicates(grant.status, query.sql, query.params)) continue;
      const next = { ...grant, ...setValues };
      grants.set(grant.id, next);
      matched.push(next);
    }
    return matched;
  }

  function makeDb(): Db {
    const queryResult = (rows: unknown[]) =>
      Object.assign(Promise.resolve(rows), {
        for: () =>
          Object.assign(Promise.resolve(rows), {
            limit: async (limitCount: number) => rows.slice(0, limitCount),
          }),
        limit: (limitCount: number) =>
          Object.assign(Promise.resolve(rows.slice(0, limitCount)), {
            for: async () => rows.slice(0, limitCount),
          }),
      });
    const db: Record<string, unknown> = {
      select: vi.fn(() => ({
        from: (table: unknown) => {
          const where = (cond?: SQL) => {
            if (table === instanceSettings) {
              return queryResult([
                {
                  id: "default-settings",
                  singletonKey: "default",
                  general: { censorUsernameInLogs: false },
                  experimental: {},
                },
              ]);
            }
            if (table === companies) {
              companyLookupCount += 1;
              return queryResult([{ defaultResponsibleUserId: "user-owner" }]);
            }
            if (table === toolConnections) {
              return queryResult([{ id: "connection-locked" }]);
            }
            if (table === connectionGrants) {
              const query = cond ? dialect.sqlToQuery(cond) : { sql: "", params: [] };
              return queryResult(
                [...grants.values()].filter((grant) =>
                  matchesStatusPredicates(grant.status, query.sql, query.params),
                ),
              );
            }
            return queryResult([]);
          };
          return {
            where,
            innerJoin: () => ({ where }),
          };
        },
      })),
      insert: vi.fn((table: unknown) => ({
        values: vi.fn((rowOrRows: Record<string, unknown> | Array<Record<string, unknown>>) => {
          let promise: Promise<unknown> | null = null;
          const runOnce = () =>
            (promise ??= (async () => {
              if (table === activityLog) {
                if (options.failActivityInsert) {
                  throw new Error("activity insert unavailable");
                }
                activityInsertBatchCount += 1;
                const rows = Array.isArray(rowOrRows) ? rowOrRows : [rowOrRows];
                return rows.map((row) => {
                  insertedActivities.push(row);
                  return { id: `activity-${insertedActivities.length}` };
                });
              }
              return [];
            })());
          return Object.assign(runOnce(), { returning: runOnce });
        }),
      })),
      update: vi.fn((table: unknown) => ({
        set: (setValues: Record<string, unknown>) => ({
          where: (cond?: SQL) => {
            try {
              const matched = runUpdate(table, setValues, cond);
              return Object.assign(Promise.resolve(matched), {
                returning: vi.fn(async () => matched),
              });
            } catch (error) {
              const rejected = Promise.reject(error);
              rejected.catch(() => {});
              return Object.assign(rejected, {
                returning: vi.fn(async () => {
                  throw error;
                }),
              });
            }
          },
        }),
      })),
    };
    db.transaction = vi.fn(async (fn: (tx: Db) => Promise<unknown>) => {
      const grantsSnapshot = new Map([...grants.entries()].map(([id, grant]) => [id, { ...grant }]));
      const activitiesLength = insertedActivities.length;
      try {
        return await fn(db as unknown as Db);
      } catch (error) {
        grants.clear();
        for (const [id, grant] of grantsSnapshot.entries()) {
          grants.set(id, grant);
        }
        insertedActivities.length = activitiesLength;
        throw error;
      }
    });
    return db as unknown as Db;
  }

  return {
    db: makeDb(),
    grants,
    insertedActivities,
    updateCalls,
    get companyLookupCount() {
      return companyLookupCount;
    },
    get activityInsertBatchCount() {
      return activityInsertBatchCount;
    },
  };
}

describe("connection_grant.needs_reauthorization activity logging", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("logs activity and warns when Vercel credential lookup marks a grant needs_reauthorization, without duplicating when already marked", async () => {
    const grantId = "11111111-1111-4111-8111-111111111111";
    const companyId = "22222222-2222-4222-8222-222222222222";
    const connectionId = "33333333-3333-4333-8333-333333333333";
    const agentId = "44444444-4444-4444-8444-444444444444";

    const fake = createFakeReauthDb([
      {
        id: grantId,
        companyId,
        connectionId,
        kind: "agent",
        subjectAgentId: agentId,
        subjectUserId: null,
        status: "active",
        providerTenant: null,
        credentialSecretRefs: [],
        externalCredential: null,
        updatedAt: new Date("2026-12-01T00:00:00Z"),
      },
    ]);

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const failingVercel: VercelConnectClient = {
      getToken: vi.fn().mockRejectedValue(
        new VercelConnectClientError("vercel_connect_authorization_required", 401),
      ),
      evict: vi.fn(),
    } as unknown as VercelConnectClient;

    const service = createVercelCredentialService(
      fake.db,
      () => new Date("2026-12-02T10:00:00Z"),
      failingVercel,
    );

    const connection = {
      id: connectionId,
      companyId,
      credentialSource: "vercel_connect",
      config: { url: "https://mcp.example.com/mcp" },
      externalCredential: {
        provider: "vercel",
        connectorId: "conn-1",
        connectorUid: "uid-1",
        headerName: "Authorization",
        headerPrefix: "Bearer ",
        targetUrl: "https://mcp.example.com/mcp",
      },
    } as never;

    const grant = fake.grants.get(grantId)! as never;

    await expect(service.resolveVercelCredentialHeaders(connection, grant)).rejects.toMatchObject({
      status: 401,
      details: { code: "vercel_connect_authorization_required" },
    });

    expect(fake.grants.get(grantId)?.status).toBe("needs_reauthorization");
    expect(fake.updateCalls[0]?.sqlText).toMatch(/"status"\s*(?:<>|!=)\s*\$\d+/i);
    expect(fake.insertedActivities).toHaveLength(1);
    expect(fake.insertedActivities[0]).toMatchObject({
      companyId,
      actorType: "system",
      action: "connection_grant.needs_reauthorization",
      entityType: "tool_connection",
      entityId: connectionId,
      details: {
        grantId,
        grantKind: "agent",
        subjectAgentId: agentId,
        subjectUserId: null,
        reason: "vercel_connect_authorization_required",
      },
    });
    expect(warnSpy).toHaveBeenCalled();

    warnSpy.mockClear();
    await expect(
      service.resolveVercelCredentialHeaders(connection, fake.grants.get(grantId)! as never),
    ).rejects.toMatchObject({
      status: 401,
      details: { code: "vercel_connect_authorization_required" },
    });
    expect(fake.insertedActivities).toHaveLength(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("logs activity and warns for OAuth refresh scope mismatch, and preserves the caller error if activity logging fails", async () => {
    const grantId = "55555555-5555-4555-8555-555555555555";
    const companyId = "66666666-6666-4666-8666-666666666666";
    const connectionId = "77777777-7777-4777-8777-777777777777";
    const initialGrant: GrantRecord = {
      id: grantId,
      companyId,
      connectionId,
      kind: "user",
      subjectAgentId: null,
      subjectUserId: "user-9",
      status: "active",
      providerTenant: {
        oauth: {
          accessTokenExpiresAt: "2026-12-01T00:00:00Z",
        },
      },
      credentialSecretRefs: [
        { configPath: "oauth.access_token", secretId: "sec-acc" },
        { configPath: "oauth.refresh_token", secretId: "sec-ref" },
      ],
      externalCredential: null,
      updatedAt: new Date("2026-12-01T00:00:00Z"),
    };

    const fakeOk = createFakeReauthDb([initialGrant]);
    const fakeFailingLog = createFakeReauthDb([initialGrant], { failActivityInsert: true });
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => logger);

    const connection = {
      id: connectionId,
      companyId,
      authKind: "oauth",
      credentialSource: "paperclip_vault",
      config: {
        sourceTemplateKey: "google-workspace",
        oauth: {
          strategy: "standard",
          provider: "google",
          tokenUrl: "https://oauth2.googleapis.com/token",
          scopes: ["gmail.readonly"],
        },
      },
      credentialRefs: [],
    } as never;

    const buildRefresh = (fake: ReturnType<typeof createFakeReauthDb>) =>
      createOAuthGrantRefresh(fake.db, {
        now: () => new Date("2026-12-02T10:00:00Z"),
        store: {
          getOAuthGrantRow: vi.fn(async () => fake.grants.get(grantId)! as never),
          resolveOAuthGrantSecret: vi.fn(async () => ({ value: "refresh-token" } as never)),
          createOrRotateOAuthSecret: vi.fn(),
          oauthClientForConnection: vi.fn(async () => ({
            tokenUrl: "https://oauth2.googleapis.com/token",
            clientId: "cid",
            clientSecret: "csec",
          } as never)),
          syncCredentialBindings: vi.fn(),
        },
        leases: {
          acquireOAuthGrantRefreshLease: vi.fn(async (_c, grant) => ({
            grant,
            leaseId: "lease-1",
          })),
          clearOAuthGrantRefreshLease: vi.fn(async () => fake.grants.get(grantId)! as never),
        },
        currentCloudConnector: () => null,
        getConnectionRow: vi.fn(async () => connection),
        exchangeOAuthToken: vi.fn(async () => ({
          accessToken: "new-access",
          refreshToken: "new-refresh",
          scope: "",
          expiresIn: 3600,
        } as never)),
      });

    await expect(
      buildRefresh(fakeOk)({
        companyId,
        connectionId,
        grantId,
        forceRefresh: true,
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "oauth_reauthorization_required" },
    });
    expect(fakeOk.grants.get(grantId)?.status).toBe("needs_reauthorization");
    expect(fakeOk.insertedActivities).toHaveLength(1);
    expect(fakeOk.insertedActivities[0]).toMatchObject({
      companyId,
      action: "connection_grant.needs_reauthorization",
      entityType: "tool_connection",
      entityId: connectionId,
      details: {
        grantId,
        grantKind: "user",
        subjectAgentId: null,
        subjectUserId: "user-9",
        reason: "google_workspace_scopes_missing",
      },
    });

    warnSpy.mockClear();
    await expect(
      buildRefresh(fakeFailingLog)({
        companyId,
        connectionId,
        grantId,
        forceRefresh: true,
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "oauth_reauthorization_required" },
    });
    expect(fakeFailingLog.grants.get(grantId)?.status).toBe("needs_reauthorization");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        grantId,
        reason: "google_workspace_scopes_missing",
      }),
      "failed to log connection_grant.needs_reauthorization activity",
    );
  });

  it("logs activity on GitHub continuity retry failure and propagates activity failures inside transactions", async () => {
    const grantId = "88888888-8888-4888-8888-888888888888";
    const companyId = "99999999-9999-4999-8999-999999999999";
    const connectionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const initialGrant: GrantRecord = {
      id: grantId,
      companyId,
      connectionId,
      kind: "user",
      subjectAgentId: null,
      subjectUserId: "user-gh",
      status: "active",
      providerTenant: { github: { appSlug: "paperclip-gh" } },
      credentialSecretRefs: [
        { configPath: "oauth.access_token", secretId: "gh-acc" },
        { configPath: "oauth.refresh_token", secretId: "gh-ref" },
      ],
      externalCredential: null,
      updatedAt: new Date("2026-12-01T00:00:00Z"),
    };

    const fake = createFakeReauthDb([initialGrant]);
    vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 })),
    );

    try {
      const continuity = createGitHubGrantContinuity(fake.db, {
        now: () => new Date("2026-12-02T10:00:00Z"),
        currentCloudConnector: () => null,
        refreshOAuthGrantCredentials: vi.fn(async () => fake.grants.get(grantId)! as never),
        resolveOAuthGrantSecret: vi.fn(async () => ({ value: "gho_expired" } as never)),
      });

      const connection = {
        id: connectionId,
        companyId,
        authKind: "oauth",
        credentialSource: "paperclip_vault",
        config: { oauth: { strategy: "paperclip_cloud_connector", connectorProfile: "github.read" } },
      } as never;

      await expect(
        continuity.refreshManagedGitHubGrantAccess(connection, fake.grants.get(grantId)! as never, {
          actorType: "agent",
          actorId: "agent-gh",
        }),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: "oauth_reauthorization_required" },
      });

      expect(fake.grants.get(grantId)?.status).toBe("needs_reauthorization");
      expect(fake.insertedActivities).toHaveLength(1);
      expect(fake.insertedActivities[0]).toMatchObject({
        companyId,
        actorType: "agent",
        actorId: "agent-gh",
        action: "connection_grant.needs_reauthorization",
        entityType: "tool_connection",
        entityId: connectionId,
        details: {
          grantId,
          grantKind: "user",
          subjectUserId: "user-gh",
          reason: "oauth_reauthorization_required",
        },
      });
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }

    const failingTxFake = createFakeReauthDb([initialGrant], { failActivityInsert: true });
    await expect(
      markGrantNeedsReauthorization(failingTxFake.db, {
        companyId,
        grantId,
        reason: "credential_owner_membership_removed",
        inTransaction: true,
        postCommitPublications: [],
      }),
    ).rejects.toThrow("activity insert unavailable");
  });

  it("defers activity.logged publication until the outer transaction commits and emits nothing on rollback", async () => {
    const grantId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const companyId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const connectionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const initialGrant: GrantRecord = {
      id: grantId,
      companyId,
      connectionId,
      kind: "user",
      subjectAgentId: null,
      subjectUserId: "user-cloud",
      status: "active",
      providerTenant: {
        oauth: {
          accessTokenExpiresAt: "2026-12-01T00:00:00Z",
          refreshLease: { id: "lease-cloud" },
        },
      },
      credentialSecretRefs: [
        { configPath: "oauth.access_token", secretId: "cloud-acc" },
        { configPath: "oauth.refresh_token", secretId: "cloud-ref" },
      ],
      externalCredential: null,
      updatedAt: new Date("2026-12-01T00:00:00Z"),
    };

    const connection = {
      id: connectionId,
      companyId,
      authKind: "oauth",
      credentialSource: "paperclip_vault",
      status: "active",
      enabled: true,
      config: {
        oauth: {
          strategy: "paperclip_cloud_connector",
          connectorProfile: "github.code",
        },
      },
      credentialRefs: [],
      credentialSecretRefs: [],
    } as never;

    const connector: PaperclipCloudConnector = {
      refresh: vi.fn(async () => {
        throw new PaperclipCloudConnectorError("Managed authorization must be reconnected", "REAUTHORIZATION_REQUIRED");
      }),
    } as unknown as PaperclipCloudConnector;

    const buildRefresh = (fake: ReturnType<typeof createFakeReauthDb>) =>
      createOAuthGrantRefresh(fake.db, {
        now: () => new Date("2026-12-02T10:00:00Z"),
        store: {
          getOAuthGrantRow: vi.fn(async () => fake.grants.get(grantId)! as never),
          resolveOAuthGrantSecret: vi.fn(async () => ({ value: "refresh-token" } as never)),
          createOrRotateOAuthSecret: vi.fn(),
          oauthClientForConnection: vi.fn(),
          syncCredentialBindings: vi.fn(),
        },
        leases: {
          acquireOAuthGrantRefreshLease: vi.fn(async (_c, grant) => ({
            grant,
            leaseId: "lease-cloud",
          })),
          clearOAuthGrantRefreshLease: vi.fn(async () => fake.grants.get(grantId)! as never),
        },
        currentCloudConnector: () => connector,
        getConnectionRow: vi.fn(async () => connection),
        exchangeOAuthToken: vi.fn(),
      });

    vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const liveEventSpy = vi.spyOn(liveEvents, "publishLiveEvent").mockImplementation((input) => ({
      id: 1,
      companyId: input.companyId,
      type: input.type,
      createdAt: "2026-12-02T10:00:00.000Z",
      payload: input.payload ?? {},
    }));

    const rollingBackFake = createFakeReauthDb([initialGrant], { failConnectionUpdate: true });
    await expect(
      buildRefresh(rollingBackFake)({
        companyId,
        connectionId,
        grantId,
        forceRefresh: true,
      }),
    ).rejects.toThrow("connection update failed");

    expect(rollingBackFake.grants.get(grantId)?.status).toBe("active");
    expect(rollingBackFake.insertedActivities).toHaveLength(0);
    expect(liveEventSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        type: "activity.logged",
      }),
    );

    liveEventSpy.mockClear();
    const committedFake = createFakeReauthDb([initialGrant]);
    await expect(
      buildRefresh(committedFake)({
        companyId,
        connectionId,
        grantId,
        forceRefresh: true,
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "oauth_reauthorization_required" },
    });

    expect(committedFake.grants.get(grantId)?.status).toBe("needs_reauthorization");
    expect(committedFake.insertedActivities).toHaveLength(1);
    expect(liveEventSpy).toHaveBeenCalledTimes(1);
    expect(liveEventSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        type: "activity.logged",
        payload: expect.objectContaining({
          action: "connection_grant.needs_reauthorization",
          entityType: "tool_connection",
          entityId: connectionId,
        }),
      }),
    );
  });

  it("batches company lookup and activity_log insert across multiple reauthorized grants", async () => {
    const companyId = "22222222-2222-4222-8222-222222222222";
    const fake = createFakeReauthDb([]);
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const postCommitPublications: ActivityPublication[] = [];

    await recordGrantsNeedsReauthorization(
      fake.db,
      [
        {
          id: "11111111-1111-4111-8111-111111111111",
          companyId,
          connectionId: "33333333-3333-4333-8333-333333333331",
          kind: "organization",
          subjectAgentId: null,
          subjectUserId: null,
        },
        {
          id: "11111111-1111-4111-8111-111111111112",
          companyId,
          connectionId: "33333333-3333-4333-8333-333333333332",
          kind: "agent",
          subjectAgentId: "44444444-4444-4444-8444-444444444444",
          subjectUserId: null,
        },
        {
          id: "11111111-1111-4111-8111-111111111113",
          companyId,
          connectionId: "33333333-3333-4333-8333-333333333333",
          kind: "user",
          subjectAgentId: null,
          subjectUserId: "55555555-5555-4555-8555-555555555555",
        },
      ],
      {
        reason: "credential_owner_membership_removed",
        inTransaction: true,
        postCommitPublications,
      },
    );

    expect(fake.companyLookupCount).toBe(1);
    expect(fake.activityInsertBatchCount).toBe(1);
    expect(fake.insertedActivities).toHaveLength(3);
    expect(postCommitPublications).toHaveLength(3);
    expect(warnSpy).toHaveBeenCalledTimes(3);
    expect(fake.insertedActivities.map((row) => (row.details as Record<string, unknown>).grantId)).toEqual([
      "11111111-1111-4111-8111-111111111111",
      "11111111-1111-4111-8111-111111111112",
      "11111111-1111-4111-8111-111111111113",
    ]);
  });
});
