import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  companyMemberships,
  connectionGrantMembers,
  connectionGrants,
  toolConnections,
  type Db,
} from "@paperclipai/db";

const discoveryMocks = vi.hoisted(() => ({
  loadGitHubTokenRepositories: vi.fn(),
}));

const credentialAccessMocks = vi.hoisted(() => ({
  resolveCredentialHeaders: vi.fn(),
}));

const continuityMocks = vi.hoisted(() => ({
  refreshManagedGitHubGrantAccess: vi.fn(),
}));

vi.mock("../services/tool-access/github-access-discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/tool-access/github-access-discovery.js")>()),
  loadGitHubTokenRepositories: discoveryMocks.loadGitHubTokenRepositories,
}));

vi.mock("../services/tool-access/github-grant-continuity.js", () => ({
  createGitHubGrantContinuity: () => ({
    refreshManagedGitHubGrantAccess: continuityMocks.refreshManagedGitHubGrantAccess,
    syncGitHubGrantBindings: vi.fn(),
    sweepGitHubConnectionContinuity: vi.fn(),
    nextGitHubConnectionContinuityAt: vi.fn(),
    githubConnectionContinuitySchedule: vi.fn(),
  }),
}));

vi.mock("../services/tool-access/credential-access.js", () => ({
  createConnectionCredentialAccess: () => ({
    vaultGrantForConnection: vi.fn(),
    resolveCredentialHeaders: credentialAccessMocks.resolveCredentialHeaders,
    resolvedRemoteEndpoint: vi.fn(),
  }),
}));

import { toolAccessService } from "../services/tool-access.js";

function createTokenMockDb(userIds: string[] = ["user-1"]) {
  const companyId = "company-1";
  const rowsByTable = new Map<unknown, Array<Record<string, unknown>>>([
    [
      toolConnections,
      [
        {
          id: "conn-company-1",
          companyId,
          name: "GitHub (company-1)",
          status: "active",
          enabled: true,
          credentialPolicy: "shared",
          config: { sourceTemplateKey: "github" },
          transportConfig: { sourceTemplateKey: "github" },
          credentialRefs: [],
          credentialSecretRefs: [],
        },
      ],
    ],
    [connectionGrants, []],
    [connectionGrantMembers, []],
    [
      companyMemberships,
      userIds.map((principalId) => ({
        companyId,
        principalType: "user",
        principalId,
        status: "active",
      })),
    ],
  ]);

  return {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => rowsByTable.get(table) ?? [],
      }),
    }),
  } as unknown as Db;
}

function createManagedGitHubDb(input: {
  connections: Array<{ id: string; name: string; credentialPolicy?: string }>;
  grants: Array<{
    id: string;
    connectionId: string;
    subjectUserId?: string | null;
    kind?: string;
    providerTenant?: Record<string, unknown> | null;
  }>;
}) {
  const companyId = "company-1";
  const rowsByTable = new Map<unknown, Array<Record<string, unknown>>>([
    [
      toolConnections,
      input.connections.map((conn) => ({
        id: conn.id,
        companyId,
        name: conn.name,
        status: "active",
        enabled: true,
        credentialPolicy: conn.credentialPolicy ?? "per_user",
        config: {
          sourceTemplateKey: "github",
          oauth: { strategy: "paperclip_cloud_connector", connectorProfile: "github.code" },
        },
        transportConfig: { sourceTemplateKey: "github" },
        credentialRefs: [],
        credentialSecretRefs: [],
      })),
    ],
    [
      connectionGrants,
      input.grants.map((grant) => ({
        id: grant.id,
        companyId,
        connectionId: grant.connectionId,
        kind: grant.kind ?? "user",
        subjectUserId: grant.subjectUserId === undefined ? "user-1" : grant.subjectUserId,
        status: "active",
        credentialSecretRefs: [{ configPath: "oauth.access_token", secretId: `sec-${grant.id}`, versionSelector: "latest" }],
        providerTenant: grant.providerTenant ?? null,
      })),
    ],
    [connectionGrantMembers, []],
    [
      companyMemberships,
      [{ companyId, principalType: "user", principalId: "user-1", status: "active" }],
    ],
  ]);

  return {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => rowsByTable.get(table) ?? [],
      }),
    }),
  } as unknown as Db;
}

describe("listProjectRepositories explicit refresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    credentialAccessMocks.resolveCredentialHeaders.mockResolvedValue({
      Authorization: "Bearer test-token",
    });
    discoveryMocks.loadGitHubTokenRepositories.mockResolvedValue([
      { id: "repo-1", fullName: "acme/alpha", private: false },
    ]);
  });

  it("bypasses both in-memory cache and fresh persisted github.code catalogs when refresh is true", async () => {
    const baseMs = 80_000_000;
    const now = () => new Date(baseMs);
    const providerTenant: Record<string, unknown> = {
      github: {
        repositories: [{ id: "401", fullName: "cryppadotta/existing", installationId: "101" }],
        lastAccessRefreshAt: new Date(baseMs - 30_000).toISOString(),
      },
    };
    const db = createManagedGitHubDb({
      connections: [{ id: "conn-1", name: "Cryppadotta GitHub" }],
      grants: [{ id: "grant-refresh-1", connectionId: "conn-1", providerTenant }],
    });

    const svc = toolAccessService(db, { now });

    // Initial normal read warms the 60s in-memory cache from the fresh persisted DB catalog.
    const initial = await svc.listProjectRepositories("company-1", "user-1", false);
    expect(initial.repositories.map((repo) => repo.fullName)).toEqual(["cryppadotta/existing"]);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).not.toHaveBeenCalled();

    // Explicit refresh bypasses both in-memory cache and fresh persisted catalog.
    continuityMocks.refreshManagedGitHubGrantAccess.mockImplementationOnce(async (_conn, grant) => {
      providerTenant.github = {
        repositories: [
          { id: "401", fullName: "cryppadotta/existing", installationId: "101" },
          { id: "402", fullName: "cryppadotta/paperclip-ceo", installationId: "101", private: true },
        ],
        lastAccessRefreshAt: new Date(baseMs).toISOString(),
      };
      return { ...grant, providerTenant };
    });

    const refreshed = await svc.listProjectRepositories("company-1", "user-1", false, { refresh: true });
    expect(refreshed.repositories.map((repo) => repo.fullName)).toEqual([
      "cryppadotta/existing",
      "cryppadotta/paperclip-ceo",
    ]);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(1);

    // Subsequent normal read within 60s sees the refreshed list from cache without hitting GitHub again.
    const cachedAfter = await svc.listProjectRepositories("company-1", "user-1", false);
    expect(cachedAfter.repositories.map((repo) => repo.fullName)).toEqual([
      "cryppadotta/existing",
      "cryppadotta/paperclip-ceo",
    ]);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(1);
  });

  it("does not let older in-flight normal reads overwrite an explicit refresh", async () => {
    const db = createTokenMockDb(["user-1"]);
    const now = () => new Date(90_000_000);
    const svc = toolAccessService(db, { now });

    let resolveInitial!: (rows: Array<{ id: string; fullName: string; private?: boolean }>) => void;
    discoveryMocks.loadGitHubTokenRepositories.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveInitial = resolve;
      }),
    );

    const slowRead = svc.listProjectRepositories("company-1", "user-1", false);
    await new Promise((r) => setTimeout(r, 10));
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(1);

    discoveryMocks.loadGitHubTokenRepositories.mockResolvedValueOnce([
      { id: "repo-1", fullName: "acme/alpha", private: false },
      { id: "repo-2", fullName: "cryppadotta/paperclip-ceo", private: true },
    ]);
    const refreshed = await svc.listProjectRepositories("company-1", "user-1", false, { refresh: true });
    expect(refreshed.repositories.map((r) => r.fullName)).toEqual([
      "acme/alpha",
      "cryppadotta/paperclip-ceo",
    ]);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(2);

    resolveInitial([{ id: "repo-1", fullName: "acme/alpha", private: false }]);
    await slowRead;

    const after = await svc.listProjectRepositories("company-1", "user-1", false);
    expect(after.repositories.map((r) => r.fullName)).toEqual([
      "acme/alpha",
      "cryppadotta/paperclip-ceo",
    ]);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(2);
  });

  it("applies a per-caller cooldown to repeated explicit refreshes and does not evict other callers' cache entries", async () => {
    const db = createTokenMockDb(["user-1", "user-2"]);
    let currentMs = 100_000_000;
    const now = () => new Date(currentMs);
    const svc = toolAccessService(db, { now });

    // Warm user-2's cache entry.
    await svc.listProjectRepositories("company-1", "user-2", false);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(1);

    // user-1 triggers explicit refresh.
    discoveryMocks.loadGitHubTokenRepositories.mockResolvedValueOnce([
      { id: "repo-1", fullName: "acme/alpha", private: false },
      { id: "repo-2", fullName: "cryppadotta/paperclip-ceo", private: true },
    ]);
    const refreshed = await svc.listProjectRepositories("company-1", "user-1", false, { refresh: true });
    expect(refreshed.repositories.map((r) => r.fullName)).toEqual([
      "acme/alpha",
      "cryppadotta/paperclip-ceo",
    ]);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(2);

    // user-2's cached entry was NOT evicted by user-1's refresh.
    const user2Cached = await svc.listProjectRepositories("company-1", "user-2", false);
    expect(user2Cached.repositories.map((r) => r.fullName)).toEqual(["acme/alpha"]);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(2);

    // Repeated explicit refresh by user-1 within the 10s cooldown reuses the freshly fetched cache.
    currentMs += 5_000;
    const cooledDown = await svc.listProjectRepositories("company-1", "user-1", false, { refresh: true });
    expect(cooledDown.repositories.map((r) => r.fullName)).toEqual([
      "acme/alpha",
      "cryppadotta/paperclip-ceo",
    ]);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(2);

    // Once the 10s cooldown expires, explicit refresh fetches live again.
    currentMs += 6_000;
    discoveryMocks.loadGitHubTokenRepositories.mockResolvedValueOnce([
      { id: "repo-1", fullName: "acme/alpha", private: false },
      { id: "repo-2", fullName: "cryppadotta/paperclip-ceo", private: true },
      { id: "repo-3", fullName: "cryppadotta/another-new", private: true },
    ]);
    const refreshedAgain = await svc.listProjectRepositories("company-1", "user-1", false, { refresh: true });
    expect(refreshedAgain.repositories.map((r) => r.fullName)).toEqual([
      "acme/alpha",
      "cryppadotta/another-new",
      "cryppadotta/paperclip-ceo",
    ]);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(3);
  });
});
