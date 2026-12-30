import { describe, expect, it, vi } from "vitest";
import { toolConnections, type Db } from "@paperclipai/db";
import { createDirectOAuthCallback } from "./direct-callback.js";

const telemetryMocks = vi.hoisted(() => ({
  emitConnectionUpdated: vi.fn(),
}));

const healthNotifyMocks = vi.hoisted(() => ({
  notifyToolConnectionHealth: vi.fn(async () => {}),
}));

vi.mock("../../connector-telemetry.js", () => ({
  emitConnectionUpdated: telemetryMocks.emitConnectionUpdated,
}));

vi.mock("../../tool-connection-health-notifications.js", () => ({
  notifyToolConnectionHealth: healthNotifyMocks.notifyToolConnectionHealth,
}));

function makeConnection(overrides: Record<string, unknown> = {}) {
  return {
    id: "conn-1",
    companyId: "company-1",
    applicationId: "app-1",
    name: "Google Workspace Paperclip Closed Beta for the organization",
    uid: "app-gallery:google-workspace-closed-beta:test",
    connectionKind: "managed",
    connectionPurpose: "tool",
    ownership: "customer",
    transport: "mcp_remote",
    authKind: "oauth",
    credentialSource: "paperclip_vault",
    externalCredential: null,
    credentialPolicy: "shared",
    status: "draft",
    enabled: false,
    agentInstructions: null,
    config: {
      url: "https://workspacemcp.googleapis.com/mcp/v1",
      sourceTemplateKey: "google-workspace-closed-beta",
      connectionMethodKey: "customer-workspace-oauth",
      oauth: {
        provider: "google-workspace-closed-beta",
        clientId: "client-1",
        clientRegistrationSource: "manual",
      },
    },
    transportConfig: {},
    credentialRefs: [],
    credentialSecretRefs: [
      {
        secretId: "sec-client",
        versionSelector: "latest",
        configPath: "oauth.client_secret",
        required: false,
        label: "OAuth client secret",
      },
    ],
    healthStatus: "unchecked",
    healthMessage: null,
    healthCheckedAt: null,
    lastHealthAt: null,
    lastCatalogRefreshAt: null,
    lastError: null,
    createdByAgentId: null,
    createdByUserId: "user-1",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

function makeApplication() {
  return {
    id: "app-1",
    companyId: "company-1",
    applicationKey: "google-workspace-closed-beta",
    name: "Google Workspace Paperclip Closed Beta",
    description: null,
    type: "mcp_remote",
    status: "active",
    config: {},
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

function makeFakeDb(
  onToolConnectionsUpdate: (attempt: number) => Promise<unknown>,
  onCommit?: (attempt: number) => Promise<void>,
) {
  let attempt = 0;
  let txSelectIndex = 0;

  const makeSelectChain = (rows: unknown[]) => {
    const chain = {
      from: () => chain,
      where: () => chain,
      limit: () => chain,
      for: () => Promise.resolve(rows),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(rows).then(resolve, reject),
    };
    return chain;
  };

  const makeTx = (currentAttempt: number) => {
    txSelectIndex = 0;
    return {
      select: () => {
        const idx = txSelectIndex++;
        if (idx === 0) return makeSelectChain([{ id: "mem-1", membershipRole: "owner" }]);
        if (idx === 3) return makeSelectChain([makeConnection({ credentialDestinations: { endpoint: "https://workspacemcp.googleapis.com" } })]);
        return makeSelectChain([{ id: "row-1" }]);
      },
      update: (table: unknown) => {
        return {
          set: () => ({
            where: () => ({
              returning: async () => {
                if (table === toolConnections) {
                  return onToolConnectionsUpdate(currentAttempt);
                }
                return [{ id: "row-1" }];
              },
              then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
                Promise.resolve(undefined).then(resolve, reject),
            }),
          }),
        };
      },
      insert: () => ({
        values: () => Promise.resolve([]),
      }),
    };
  };

  return {
    transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      attempt += 1;
      const result = await callback(makeTx(attempt));
      await onCommit?.(attempt);
      return result;
    }),
    select: () => makeSelectChain([makeApplication()]),
  } as unknown as Db;
}

function makeDeps(connection: ReturnType<typeof makeConnection>, subjectUserId: string | null = null) {
  const stateRow = {
    state: "state-1",
    companyId: "company-1",
    connectionId: "conn-1",
    codeVerifier: "verifier-1",
    requestedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    subjectUserId,
    interactionId: null,
    issueId: null,
    returnTo: null,
    createdByActorType: "user",
    createdByActorId: "user-1",
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
  };
  return {
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    getConnectionRow: vi.fn(async () => connection as never),
    state: {
      validateOAuthState: vi.fn(async () => stateRow as never),
      consumeOAuthState: vi.fn(async () => stateRow as never),
      rejectPendingOAuthInteraction: vi.fn(async () => {}),
    } as never,
    refreshCatalog: vi.fn(async () => ({
      connection: { ...connection, status: "active", enabled: true },
      catalog: [],
    })) as never,
    finishOAuthCatalogWithRecommendedDefaults: vi.fn(async () => ({
      connection: { ...connection, status: "active", enabled: true },
    })) as never,
    store: {
      createOrRotateOAuthSecret: vi.fn(async ({ configPath }: { configPath: "oauth.access_token" | "oauth.refresh_token" | "oauth.client_secret" | "railway.ssh_private_key" }) => ({
        secretId: `sec-${configPath}`,
        versionSelector: "latest" as const,
        configPath,
        required: configPath === "oauth.access_token",
        label: configPath,
      })),
      oauthClientForConnection: vi.fn(async () => ({
        clientId: "client-1",
        clientSecret: "secret-1",
        clientIdEnv: null,
        clientSecretEnv: null,
      })),
      syncCredentialBindings: vi.fn(async () => {}),
    },
    setupPolicy: {
      assertConnectorConnectionSetupEnabled: vi.fn(async () => {}),
    } as never,
    checkConnectionHealth: vi.fn(async () => ({}) as never),
    ensureDefaultOrganizationGrant: vi.fn(async () => ({}) as never),
    oauthEndpointsForConnection: vi.fn(async () => ({
      provider: "google-workspace-closed-beta",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      metadataUrl: "https://accounts.google.com/.well-known/openid-configuration",
      scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      grantType: "authorization_code" as const,
    })),
    exchangeOAuthToken: vi.fn(async () => ({
      accessToken: "ya29.test",
      refreshToken: "1//test",
      expiresIn: 3600,
      scope: "https://www.googleapis.com/auth/gmail.readonly",
      tokenType: "Bearer",
    })),
  };
}

describe("createDirectOAuthCallback", () => {
  it("retries a transient PostgreSQL 40P01 deadlock when persisting organization OAuth credentials", async () => {
    vi.clearAllMocks();
    const connection = makeConnection();
    const db = makeFakeDb(async (attempt) => {
      if (attempt === 1) {
        throw Object.assign(new Error('Failed query: update "tool_connections"'), {
          cause: Object.assign(new Error("deadlock detected"), { code: "40P01" }),
        });
      }
      return [{ ...connection, status: "active", enabled: true }];
    });
    const deps = makeDeps(connection, null);
    const completeOAuthCallback = createDirectOAuthCallback(db, deps);

    const result = await completeOAuthCallback({
      state: "state-1",
      code: "code-1",
      redirectUri: "https://paperclip.staging.paperclip.app/api/tools/oauth/callback",
      actor: { actorType: "user", actorId: "user-1" },
    });

    expect(result.connectionId).toBe("conn-1");
    expect(db.transaction as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(2);
    expect(deps.exchangeOAuthToken).toHaveBeenCalledTimes(1);
    expect(telemetryMocks.emitConnectionUpdated).toHaveBeenCalledTimes(1);
  });

  it("retries a transient PostgreSQL 40P01 deadlock when persisting personal OAuth credentials", async () => {
    vi.clearAllMocks();
    const connection = makeConnection({ credentialPolicy: "per_user" });
    const db = makeFakeDb(async (attempt) => {
      if (attempt === 1) {
        throw Object.assign(new Error('Failed query: update "tool_connections"'), {
          cause: Object.assign(new Error("deadlock detected"), { code: "40P01" }),
        });
      }
      return [{ ...connection, status: "active", enabled: true }];
    });
    const deps = makeDeps(connection, "user-1");
    const completeOAuthCallback = createDirectOAuthCallback(db, deps);

    const result = await completeOAuthCallback({
      state: "state-1",
      code: "code-1",
      redirectUri: "https://paperclip.staging.paperclip.app/api/tools/oauth/callback",
      actor: { actorType: "user", actorId: "user-1" },
    });

    expect(result.connectionId).toBe("conn-1");
    expect(db.transaction as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(2);
    expect(deps.exchangeOAuthToken).toHaveBeenCalledTimes(1);
    expect(telemetryMocks.emitConnectionUpdated).toHaveBeenCalledTimes(1);
  });

  it("preserves original connection secret refs when a late commit failure triggers a retry", async () => {
    vi.clearAllMocks();
    const connection = makeConnection();
    const seenSecretRefIds: string[][] = [];
    const db = makeFakeDb(
      async (attempt) => [
        {
          ...connection,
          status: "active",
          enabled: true,
          credentialSecretRefs: [
            ...connection.credentialSecretRefs,
            {
              secretId: `sec-aborted-attempt-${attempt}`,
              versionSelector: "latest",
              configPath: "oauth.access_token",
              required: true,
              label: "OAuth access token",
            },
          ],
        },
      ],
      async (attempt) => {
        if (attempt === 1) {
          throw Object.assign(new Error("could not serialize access"), {
            cause: Object.assign(new Error("serialization failure"), { code: "40001" }),
          });
        }
      },
    );
    const deps = makeDeps(connection, null);
    deps.store.createOrRotateOAuthSecret = vi.fn(async ({ connection: conn, configPath }: { connection: { credentialSecretRefs: Array<{ secretId: string }> }; configPath: "oauth.access_token" | "oauth.refresh_token" | "oauth.client_secret" | "railway.ssh_private_key" }) => {
      if (configPath === "oauth.access_token") {
        seenSecretRefIds.push(conn.credentialSecretRefs.map((ref) => ref.secretId));
      }
      return {
        secretId: `sec-${configPath}`,
        versionSelector: "latest" as const,
        configPath,
        required: configPath === "oauth.access_token",
        label: configPath,
      };
    }) as never;
    const completeOAuthCallback = createDirectOAuthCallback(db, deps);

    const result = await completeOAuthCallback({
      state: "state-1",
      code: "code-1",
      redirectUri: "https://paperclip.staging.paperclip.app/api/tools/oauth/callback",
      actor: { actorType: "user", actorId: "user-1" },
    });

    expect(result.connectionId).toBe("conn-1");
    expect(db.transaction as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(2);
    // Attempt 2 must see only the original pre-transaction secret refs, never the aborted attempt 1 refs.
    expect(seenSecretRefIds).toEqual([["sec-client"], ["sec-client"]]);
  });

  it("does not retry non-transient SQL errors during OAuth callback persistence", async () => {
    vi.clearAllMocks();
    const connection = makeConnection();
    const db = makeFakeDb(async () => {
      throw Object.assign(new Error("syntax error"), {
        cause: Object.assign(new Error("syntax error"), { code: "42601" }),
      });
    });
    const deps = makeDeps(connection, null);
    const completeOAuthCallback = createDirectOAuthCallback(db, deps);

    await expect(
      completeOAuthCallback({
        state: "state-1",
        code: "code-1",
        redirectUri: "https://paperclip.staging.paperclip.app/api/tools/oauth/callback",
        actor: { actorType: "user", actorId: "user-1" },
      }),
    ).rejects.toThrow("syntax error");
    expect(db.transaction as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
  });
});
