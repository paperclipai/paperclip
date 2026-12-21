import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { connectionGrants, toolConnections } from "@paperclipai/db";
import { createOAuthGrantRefresh } from "./grant-refresh.js";
import { PaperclipCloudConnectorError } from "../../paperclip-cloud-connector.js";
import { LEGACY_OAUTH_BROKER_ID, pluginOAuthBrokerId } from "../../oauth-broker-plugin.js";

type ConnectionRow = typeof toolConnections.$inferSelect;
type GrantRow = typeof connectionGrants.$inferSelect;

function makeManagedLinkedInConnection(): ConnectionRow {
  return {
    id: "conn-linkedin-1",
    companyId: "company-1",
    key: "linkedin",
    name: "LinkedIn",
    authKind: "oauth",
    credentialSource: "paperclip_vault",
    config: {
      oauth: {
        strategy: "paperclip_cloud_connector",
        provider: "linkedin",
        connectorProfile: "linkedin.share",
      },
    },
  } as unknown as ConnectionRow;
}

function makeGrant(overrides: {
  refreshedAt?: string;
  accessTokenExpiresAt: string;
  includeRefreshToken?: boolean;
}): GrantRow {
  const credentialSecretRefs = [
    { configPath: "oauth.access_token", secretId: "sec-access-1" },
    ...(overrides.includeRefreshToken
      ? [{ configPath: "oauth.refresh_token", secretId: "sec-refresh-1" }]
      : []),
  ];
  return {
    id: "grant-linkedin-1",
    companyId: "company-1",
    connectionId: "conn-linkedin-1",
    status: "active",
    credentialSecretRefs,
    providerTenant: {
      oauth: {
        connectorSubject: "urn:li:person:abc",
        accessTokenExpiresAt: overrides.accessTokenExpiresAt,
        ...(overrides.refreshedAt ? { refreshedAt: overrides.refreshedAt } : {}),
      },
    },
  } as unknown as GrantRow;
}

describe("createOAuthGrantRefresh managed grant rotation", () => {
  it("skips 30-day age rotation for managed grants without a refresh token while the access token is still valid", async () => {
    const fixedNow = new Date("2026-12-04T12:00:00.000Z");
    const grant = makeGrant({
      refreshedAt: new Date(fixedNow.getTime() - 40 * 24 * 60 * 60_000).toISOString(),
      accessTokenExpiresAt: new Date(fixedNow.getTime() + 20 * 24 * 60 * 60_000).toISOString(),
      includeRefreshToken: false,
    });
    const acquireOAuthGrantRefreshLease = vi.fn();
    const refresh = createOAuthGrantRefresh({} as Db, {
      now: () => fixedNow,
      getConnectionRow: vi.fn(async () => makeManagedLinkedInConnection()),
      currentCloudConnector: () => null,
      exchangeOAuthToken: vi.fn(),
      store: {
        getOAuthGrantRow: vi.fn(async () => grant),
        resolveOAuthGrantSecret: vi.fn(),
        createOrRotateOAuthSecret: vi.fn(),
        oauthClientForConnection: vi.fn(),
        syncCredentialBindings: vi.fn(),
      },
      leases: {
        acquireOAuthGrantRefreshLease,
        clearOAuthGrantRefreshLease: vi.fn(),
      },
    });

    const result = await refresh({
      companyId: "company-1",
      connectionId: "conn-linkedin-1",
      grantId: "grant-linkedin-1",
    });

    expect(result).toBe(grant);
    expect(acquireOAuthGrantRefreshLease).not.toHaveBeenCalled();
  });

  it("requires reconnect when a managed grant without a refresh token approaches expiry", async () => {
    const fixedNow = new Date("2026-12-04T12:00:00.000Z");
    const grant = makeGrant({
      refreshedAt: new Date(fixedNow.getTime() - 59 * 24 * 60 * 60_000).toISOString(),
      accessTokenExpiresAt: new Date(fixedNow.getTime() + 30 * 60_000).toISOString(),
      includeRefreshToken: false,
    });
    const clearOAuthGrantRefreshLease = vi.fn(async () => grant);
    const refresh = createOAuthGrantRefresh({} as Db, {
      now: () => fixedNow,
      getConnectionRow: vi.fn(async () => makeManagedLinkedInConnection()),
      currentCloudConnector: () => ({} as never),
      exchangeOAuthToken: vi.fn(),
      store: {
        getOAuthGrantRow: vi.fn(async () => grant),
        resolveOAuthGrantSecret: vi.fn(),
        createOrRotateOAuthSecret: vi.fn(),
        oauthClientForConnection: vi.fn(),
        syncCredentialBindings: vi.fn(),
      },
      leases: {
        acquireOAuthGrantRefreshLease: vi.fn(async () => ({ leaseId: "lease-1", grant })),
        clearOAuthGrantRefreshLease,
      },
    });

    await expect(
      refresh({
        companyId: "company-1",
        connectionId: "conn-linkedin-1",
        grantId: "grant-linkedin-1",
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "oauth_reauthorization_required" },
    });
    expect(clearOAuthGrantRefreshLease).toHaveBeenCalledTimes(1);
  });

  it("still triggers 30-day rotation when a managed grant has a refresh token", async () => {
    const fixedNow = new Date("2026-12-04T12:00:00.000Z");
    const grant = makeGrant({
      refreshedAt: new Date(fixedNow.getTime() - 40 * 24 * 60 * 60_000).toISOString(),
      accessTokenExpiresAt: new Date(fixedNow.getTime() + 20 * 24 * 60 * 60_000).toISOString(),
      includeRefreshToken: true,
    });
    const acquireOAuthGrantRefreshLease = vi.fn(async () => ({ leaseId: null, grant }));
    const refresh = createOAuthGrantRefresh({} as Db, {
      now: () => fixedNow,
      getConnectionRow: vi.fn(async () => makeManagedLinkedInConnection()),
      currentCloudConnector: () => null,
      exchangeOAuthToken: vi.fn(),
      store: {
        getOAuthGrantRow: vi.fn(async () => grant),
        resolveOAuthGrantSecret: vi.fn(),
        createOrRotateOAuthSecret: vi.fn(),
        oauthClientForConnection: vi.fn(),
        syncCredentialBindings: vi.fn(),
      },
      leases: {
        acquireOAuthGrantRefreshLease,
        clearOAuthGrantRefreshLease: vi.fn(),
      },
    });

    await refresh({
      companyId: "company-1",
      connectionId: "conn-linkedin-1",
      grantId: "grant-linkedin-1",
    });

    expect(acquireOAuthGrantRefreshLease).toHaveBeenCalledTimes(1);
  });

  it("pins pre-existing legacy managed grants without oauth.brokerId to legacy and fails closed if legacy is unavailable", async () => {
    const fixedNow = new Date("2026-12-04T12:00:00.000Z");
    const grant = makeGrant({
      refreshedAt: new Date(fixedNow.getTime() - 40 * 24 * 60 * 60_000).toISOString(),
      accessTokenExpiresAt: new Date(fixedNow.getTime() + 10 * 60_000).toISOString(),
      includeRefreshToken: true,
    });
    const pluginRefresh = vi.fn();
    const resolveOAuthGrantSecret = vi.fn(async () => ({ value: "legacy-refresh-token", latestVersion: 1 }));
    const clearOAuthGrantRefreshLease = vi.fn(async () => grant);
    const currentCloudConnector = vi.fn(async (_companyId?: string, pinnedBrokerId?: string) => {
      if (pinnedBrokerId === LEGACY_OAUTH_BROKER_ID) {
        throw new PaperclipCloudConnectorError("Pinned legacy OAuth broker is unavailable", "CONNECTOR_UNAVAILABLE");
      }
      return { brokerId: pluginOAuthBrokerId("acme.oauth-broker"), refresh: pluginRefresh } as never;
    });
    const refresh = createOAuthGrantRefresh({} as Db, {
      now: () => fixedNow,
      getConnectionRow: vi.fn(async () => makeManagedLinkedInConnection()),
      currentCloudConnector,
      exchangeOAuthToken: vi.fn(),
      store: {
        getOAuthGrantRow: vi.fn(async () => grant),
        resolveOAuthGrantSecret,
        createOrRotateOAuthSecret: vi.fn(),
        oauthClientForConnection: vi.fn(),
        syncCredentialBindings: vi.fn(),
      },
      leases: {
        acquireOAuthGrantRefreshLease: vi.fn(async () => ({ leaseId: "lease-legacy", grant })),
        clearOAuthGrantRefreshLease,
      },
    });

    await expect(
      refresh({
        companyId: "company-1",
        connectionId: "conn-linkedin-1",
        grantId: "grant-linkedin-1",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_UNAVAILABLE" });

    expect(currentCloudConnector).toHaveBeenCalledWith("company-1", LEGACY_OAUTH_BROKER_ID);
    expect(pluginRefresh).not.toHaveBeenCalled();
    expect(resolveOAuthGrantSecret).not.toHaveBeenCalled();
    expect(clearOAuthGrantRefreshLease).toHaveBeenCalledTimes(1);
  });

  it("passes an explicit plugin oauth.brokerId through to broker resolution on refresh", async () => {
    const fixedNow = new Date("2026-12-04T12:00:00.000Z");
    const explicitBrokerId = pluginOAuthBrokerId("acme.oauth-broker");
    const grant = makeGrant({
      refreshedAt: new Date(fixedNow.getTime() - 40 * 24 * 60 * 60_000).toISOString(),
      accessTokenExpiresAt: new Date(fixedNow.getTime() + 10 * 60_000).toISOString(),
      includeRefreshToken: true,
    });
    (grant.providerTenant as { oauth: Record<string, unknown> }).oauth.brokerId = explicitBrokerId;
    const currentCloudConnector = vi.fn(async () => {
      throw new PaperclipCloudConnectorError("Pinned plugin unavailable", "CONNECTOR_UNAVAILABLE");
    });
    const refresh = createOAuthGrantRefresh({} as Db, {
      now: () => fixedNow,
      getConnectionRow: vi.fn(async () => makeManagedLinkedInConnection()),
      currentCloudConnector,
      exchangeOAuthToken: vi.fn(),
      store: {
        getOAuthGrantRow: vi.fn(async () => grant),
        resolveOAuthGrantSecret: vi.fn(),
        createOrRotateOAuthSecret: vi.fn(),
        oauthClientForConnection: vi.fn(),
        syncCredentialBindings: vi.fn(),
      },
      leases: {
        acquireOAuthGrantRefreshLease: vi.fn(async () => ({ leaseId: "lease-plugin", grant })),
        clearOAuthGrantRefreshLease: vi.fn(async () => grant),
      },
    });

    await expect(
      refresh({
        companyId: "company-1",
        connectionId: "conn-linkedin-1",
        grantId: "grant-linkedin-1",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_UNAVAILABLE" });

    expect(currentCloudConnector).toHaveBeenCalledWith("company-1", explicitBrokerId);
  });
});
