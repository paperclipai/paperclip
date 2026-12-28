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

const grantsMocks = vi.hoisted(() => ({
  revokeConnectionGrant: vi.fn(),
  replaceConnectionGrantMembers: vi.fn(),
  addConnectionInstallation: vi.fn(),
  createConnectionGrantDelegation: vi.fn(),
  revokeConnectionGrantDelegation: vi.fn(),
}));

const removalMocks = vi.hoisted(() => ({
  removeConnection: vi.fn(),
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

vi.mock("../services/tool-access/connections/grants.js", () => ({
  createConnectionGrants: () => ({
    listConnectionGrants: vi.fn(),
    listConnectionAudienceMembers: vi.fn(),
    replaceConnectionGrantMembers: grantsMocks.replaceConnectionGrantMembers,
    createConnectionGrantDelegation: grantsMocks.createConnectionGrantDelegation,
    revokeConnectionGrantDelegation: grantsMocks.revokeConnectionGrantDelegation,
    addConnectionInstallation: grantsMocks.addConnectionInstallation,
    revokeConnectionGrant: grantsMocks.revokeConnectionGrant,
  }),
}));

vi.mock("../services/tool-access/connections/removal.js", () => ({
  createConnectionRemoval: () => removalMocks.removeConnection,
}));

import { loadGitHubGrantMetadata } from "../services/tool-access/github-access-discovery.js";
import {
  awaitPendingGitHubCatalogRevalidationsForTests,
  shutdownGitHubCatalogRevalidations,
  toolAccessService,
} from "../services/tool-access.js";

function extractConditionStrings(node: unknown, out = new Set<string>()): Set<string> {
  if (!node || typeof node !== "object") return out;
  if ("value" in node && typeof (node as { value: unknown }).value === "string") {
    out.add((node as { value: string }).value);
  }
  if ("queryChunks" in node && Array.isArray((node as { queryChunks: unknown[] }).queryChunks)) {
    for (const chunk of (node as { queryChunks: unknown[] }).queryChunks) {
      extractConditionStrings(chunk, out);
    }
  }
  return out;
}

function createMockDb(companyIds: string[] = ["company-1"]) {
  const rowsByTable = new Map<unknown, Array<{ companyId: string } & Record<string, unknown>>>([
    [
      toolConnections,
      companyIds.map((companyId) => ({
        id: `conn-${companyId}`,
        companyId,
        name: `GitHub (${companyId})`,
        status: "active",
        enabled: true,
        credentialPolicy: "shared",
        config: { sourceTemplateKey: "github" },
        transportConfig: { sourceTemplateKey: "github" },
        credentialRefs: [],
        credentialSecretRefs: [],
      })),
    ],
    [connectionGrants, []],
    [connectionGrantMembers, []],
    [
      companyMemberships,
      companyIds.map((companyId) => ({
        companyId,
        principalType: "user",
        principalId: "user-1",
        status: "active",
      })),
    ],
  ]);

  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: async (condition: unknown) => {
          const rows = rowsByTable.get(table) ?? [];
          const strings = extractConditionStrings(condition);
          const matchedCompanyId = companyIds.find((id) => strings.has(id));
          return matchedCompanyId ? rows.filter((row) => row.companyId === matchedCompanyId) : rows;
        },
      }),
    }),
  };
  return db as unknown as Db;
}

describe("listProjectRepositories server cache and coalescing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    credentialAccessMocks.resolveCredentialHeaders.mockResolvedValue({
      Authorization: "Bearer test-token",
    });
    discoveryMocks.loadGitHubTokenRepositories.mockResolvedValue([
      { id: "repo-1", fullName: "acme/alpha", private: false },
    ]);
    grantsMocks.revokeConnectionGrant.mockResolvedValue({
      id: "grant-1",
      companyId: "company-1",
    });
    grantsMocks.replaceConnectionGrantMembers.mockResolvedValue({
      id: "grant-1",
      companyId: "company-1",
      members: [],
    });
    grantsMocks.addConnectionInstallation.mockResolvedValue({
      id: "grant-2",
      companyId: "company-1",
    });
    removalMocks.removeConnection.mockResolvedValue({
      connection: { id: "conn-company-1", companyId: "company-1" },
    });
  });

  it("coalesces concurrent listProjectRepositories calls for the same caller and serves 60s TTL cache hits", async () => {
    const db = createMockDb(["company-1"]);
    let currentMs = 1_000_000;
    const now = () => new Date(currentMs);

    let resolveFetch!: (rows: Array<{ id: string; fullName: string; private?: boolean }>) => void;
    discoveryMocks.loadGitHubTokenRepositories.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );

    const svcA = toolAccessService(db, { now });
    const svcB = toolAccessService(db, { now });

    const p1 = svcA.listProjectRepositories("company-1", "user-1", false);
    const p2 = svcB.listProjectRepositories("company-1", "user-1", false);
    const p3 = svcA.listProjectRepositories("company-1", "user-1", false);

    // Wait a microtask for DB reads to complete and reach loadGitHubTokenRepositories
    await new Promise((r) => setTimeout(r, 10));
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(1);

    resolveFetch([{ id: "repo-1", fullName: "acme/alpha", private: false }]);
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.repositories).toHaveLength(1);
    expect(r2.repositories).toEqual(r1.repositories);
    expect(r3.repositories).toEqual(r1.repositories);

    // Within 60s TTL -> cache hit across a fresh toolAccessService(db) instance
    currentMs += 59_000;
    const r4 = await toolAccessService(db, { now }).listProjectRepositories("company-1", "user-1", false);
    expect(r4.repositories).toEqual(r1.repositories);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(1);

    // Past 60s TTL -> refreshes from GitHub
    currentMs += 2_000;
    discoveryMocks.loadGitHubTokenRepositories.mockResolvedValueOnce([
      { id: "repo-1", fullName: "acme/alpha", private: false },
      { id: "repo-2", fullName: "acme/beta", private: true },
    ]);
    const r5 = await toolAccessService(db, { now }).listProjectRepositories("company-1", "user-1", false);
    expect(r5.repositories).toHaveLength(2);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(2);
  });

  it("refreshes through to GitHub when requiredRepositoryIds contains an ID absent from cache", async () => {
    const db = createMockDb(["company-1"]);
    const now = () => new Date(1_000_000);
    const svc = toolAccessService(db, { now });

    // Warm cache with repo-1
    await svc.listProjectRepositories("company-1", "user-1", false);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(1);

    // Asking for repo-1 (present in cache) hits cache
    const hit = await svc.listProjectRepositories("company-1", "user-1", false, {
      requiredRepositoryIds: ["repo-1"],
    });
    expect(hit.repositories.map((r) => r.id)).toEqual(["repo-1"]);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(1);

    // Asking for repo-2 (missing from cache) refreshes through to GitHub
    discoveryMocks.loadGitHubTokenRepositories.mockResolvedValueOnce([
      { id: "repo-1", fullName: "acme/alpha", private: false },
      { id: "repo-2", fullName: "acme/beta", private: true },
    ]);
    const refreshed = await svc.listProjectRepositories("company-1", "user-1", false, {
      requiredRepositoryIds: ["repo-2"],
    });
    expect(refreshed.repositories.map((r) => r.id)).toEqual(["repo-1", "repo-2"]);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(2);
  });

  it("never caches failed provider responses", async () => {
    const db = createMockDb(["company-1"]);
    const now = () => new Date(1_000_000);
    const svc = toolAccessService(db, { now });

    discoveryMocks.loadGitHubTokenRepositories.mockRejectedValueOnce(new Error("GitHub 502"));
    const failed = await svc.listProjectRepositories("company-1", "user-1", false);
    expect(failed.failedConnectionCount).toBe(1);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(1);

    // Next call must retry GitHub rather than serving the cached partial failure
    discoveryMocks.loadGitHubTokenRepositories.mockResolvedValueOnce([
      { id: "repo-1", fullName: "acme/alpha", private: false },
    ]);
    const recovered = await svc.listProjectRepositories("company-1", "user-1", false);
    expect(recovered.failedConnectionCount).toBe(0);
    expect(recovered.repositories).toHaveLength(1);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(2);
  });

  it("invalidates company cache entries when connections or grants mutate without evicting other companies", async () => {
    const db = createMockDb(["company-1", "company-2"]);
    const now = () => new Date(1_000_000);
    const svc = toolAccessService(db, { now });

    await svc.listProjectRepositories("company-1", "user-1", false);
    await svc.listProjectRepositories("company-2", "user-1", false);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(2);

    // Revoking a grant in company-1 invalidates company-1 only
    await svc.revokeConnectionGrant("conn-company-1", "grant-1");
    await svc.listProjectRepositories("company-2", "user-1", false);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(2);

    await svc.listProjectRepositories("company-1", "user-1", false);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(3);

    // Archiving a connection in company-1 invalidates company-1 again
    await svc.archiveConnection("conn-company-1", "company-1");
    await svc.listProjectRepositories("company-1", "user-1", false);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(4);

    // Replacing grant members in company-1 invalidates company-1 again
    await svc.replaceConnectionGrantMembers("conn-company-1", "grant-1", ["user-1"]);
    await svc.listProjectRepositories("company-1", "user-1", false);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(5);
  });

  it("enforces the 256-entry LRU cache bound", async () => {
    const db = createMockDb(["company-1"]);
    const now = () => new Date(1_000_000);
    const svc = toolAccessService(db, { now });

    for (let i = 0; i < 257; i++) {
      await svc.listProjectRepositories("company-1", `user-${i}`, false);
    }
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(257);

    // user-256 (most recent) should still be cached
    await svc.listProjectRepositories("company-1", "user-256", false);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(257);

    // user-0 (least recently used) should have been evicted and re-fetched
    await svc.listProjectRepositories("company-1", "user-0", false);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(258);
  });
});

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

describe("persisted GitHub grant catalog reuse and parallel discovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reuses fresh persisted providerTenant.github.repositories with zero live refresh calls", async () => {
    const baseMs = 10_000_000;
    let currentMs = baseMs;
    const now = () => new Date(currentMs);
    const db = createManagedGitHubDb({
      connections: [{ id: "conn-1", name: "GitHub App" }],
      grants: [
        {
          id: "grant-1",
          connectionId: "conn-1",
          providerTenant: {
            github: {
              userId: "42",
              login: "octocat",
              installationCount: 1,
              repositoryCount: 2,
              repositorySelection: "selected",
              installationIds: ["101"],
              installationOwnerLogins: ["acme"],
              repositories: [
                { id: "202", fullName: "acme/zeta", installationId: "101", private: true },
                { id: "201", fullName: "acme/alpha", installationId: "101", private: false },
              ],
              lastAccessRefreshAt: new Date(baseMs - 60_000).toISOString(),
            },
          },
        },
      ],
    });

    const result = await toolAccessService(db, { now }).listProjectRepositories("company-1", "user-1", false);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).not.toHaveBeenCalled();
    expect(result.connectionCount).toBe(1);
    expect(result.failedConnectionCount).toBe(0);
    expect(result.repositories.map((repo) => ({ id: repo.id, fullName: repo.fullName }))).toEqual([
      { id: "201", fullName: "acme/alpha" },
      { id: "202", fullName: "acme/zeta" },
    ]);

    // Required repo present in persisted catalog still avoids live refresh
    currentMs += 65_000; // expire 60s in-memory cache while staying within 5m persisted TTL
    const withPresentRequired = await toolAccessService(db, { now }).listProjectRepositories(
      "company-1",
      "user-1",
      false,
      { requiredRepositoryIds: ["201"] },
    );
    expect(continuityMocks.refreshManagedGitHubGrantAccess).not.toHaveBeenCalled();
    expect(withPresentRequired.repositories.map((repo) => repo.id)).toEqual(["201", "202"]);
  });

  it("refreshes through GitHub when persisted catalog is expired, missing, empty, has bindingSync debt, or misses requiredRepositoryIds", async () => {
    const baseMs = 20_000_000;
    const now = () => new Date(baseMs);
    continuityMocks.refreshManagedGitHubGrantAccess.mockImplementation(async (_conn, grant) => ({
      ...grant,
      providerTenant: {
        github: {
          repositories: [
            { id: "201", fullName: "acme/alpha", installationId: "101", private: false },
            { id: "203", fullName: "acme/new-repo", installationId: "101", private: true },
          ],
          lastAccessRefreshAt: new Date(baseMs).toISOString(),
        },
      },
    }));

    // 1. Expired lastAccessRefreshAt (past 7-day SWR ceiling)
    const expiredDb = createManagedGitHubDb({
      connections: [{ id: "conn-1", name: "GitHub App" }],
      grants: [
        {
          id: "grant-expired",
          connectionId: "conn-1",
          providerTenant: {
            github: {
              repositories: [{ id: "201", fullName: "acme/alpha", installationId: "101" }],
              lastAccessRefreshAt: new Date(baseMs - 7 * 24 * 60 * 60_000 - 1).toISOString(),
            },
          },
        },
      ],
    });
    const expiredRes = await toolAccessService(expiredDb, { now }).listProjectRepositories("company-1", "user-1", false);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(1);
    expect(expiredRes.repositories.map((repo) => repo.id)).toEqual(["201", "203"]);

    // 2. Missing lastAccessRefreshAt
    const missingTsDb = createManagedGitHubDb({
      connections: [{ id: "conn-1", name: "GitHub App" }],
      grants: [
        {
          id: "grant-no-ts",
          connectionId: "conn-1",
          providerTenant: {
            github: {
              repositories: [{ id: "201", fullName: "acme/alpha", installationId: "101" }],
            },
          },
        },
      ],
    });
    await toolAccessService(missingTsDb, { now }).listProjectRepositories("company-1", "user-1", false);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(2);

    // 3. Empty repositories array
    const emptyReposDb = createManagedGitHubDb({
      connections: [{ id: "conn-1", name: "GitHub App" }],
      grants: [
        {
          id: "grant-empty",
          connectionId: "conn-1",
          providerTenant: {
            github: {
              repositories: [],
              lastAccessRefreshAt: new Date(baseMs - 10_000).toISOString(),
            },
          },
        },
      ],
    });
    await toolAccessService(emptyReposDb, { now }).listProjectRepositories("company-1", "user-1", false);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(3);

    // 4. Pending bindingSync debt
    const bindingDebtDb = createManagedGitHubDb({
      connections: [{ id: "conn-1", name: "GitHub App" }],
      grants: [
        {
          id: "grant-debt",
          connectionId: "conn-1",
          providerTenant: {
            github: {
              repositories: [{ id: "201", fullName: "acme/alpha", installationId: "101" }],
              lastAccessRefreshAt: new Date(baseMs - 10_000).toISOString(),
              bindingSync: { id: "sync-1", removeInstallationIds: [] },
            },
          },
        },
      ],
    });
    await toolAccessService(bindingDebtDb, { now }).listProjectRepositories("company-1", "user-1", false);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(4);

    // 5. Missing requiredRepositoryIds falls through to refresh and replaces stale persisted snapshot
    continuityMocks.refreshManagedGitHubGrantAccess.mockResolvedValueOnce({
      id: "grant-req",
      connectionId: "conn-1",
      providerTenant: {
        github: {
          repositories: [
            { id: "203", fullName: "acme/new-repo", installationId: "101", private: true },
          ],
          lastAccessRefreshAt: new Date(baseMs).toISOString(),
        },
      },
    });
    const missingReqDb = createManagedGitHubDb({
      connections: [{ id: "conn-1", name: "GitHub App" }],
      grants: [
        {
          id: "grant-req",
          connectionId: "conn-1",
          providerTenant: {
            github: {
              repositories: [{ id: "201", fullName: "acme/alpha", installationId: "101" }],
              lastAccessRefreshAt: new Date(baseMs - 10_000).toISOString(),
            },
          },
        },
      ],
    });
    const missingReqRes = await toolAccessService(missingReqDb, { now }).listProjectRepositories(
      "company-1",
      "user-1",
      false,
      { requiredRepositoryIds: ["203"] },
    );
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(5);
    // Removed repo 201 must not survive from the stale persisted snapshot
    expect(missingReqRes.repositories.map((repo) => repo.id)).toEqual(["203"]);
  });

  it("refreshes multiple connections and grants concurrently while preserving deterministic output and failedConnectionCount", async () => {
    const baseMs = 30_000_000;
    const now = () => new Date(baseMs);
    const db = createManagedGitHubDb({
      connections: [
        { id: "conn-1", name: "Conn One" },
        { id: "conn-2", name: "Conn Two" },
        { id: "conn-3", name: "Conn Failing" },
      ],
      grants: [
        { id: "grant-1a", connectionId: "conn-1" },
        { id: "grant-2a", connectionId: "conn-2" },
        { id: "grant-3a", connectionId: "conn-3" },
        { id: "grant-3b", connectionId: "conn-3" },
      ],
    });

    // Barrier: all 4 grant refreshes must enter before any resolves (deadlocks if serial).
    let entered = 0;
    let maxInFlight = 0;
    let inFlight = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    continuityMocks.refreshManagedGitHubGrantAccess.mockImplementation(async (_conn, grant) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      entered += 1;
      if (entered === 4) releaseBarrier();
      await barrier;
      inFlight -= 1;

      if (grant.connectionId === "conn-3") {
        throw new Error(`boom-${grant.id}`);
      }
      if (grant.id === "grant-1a") {
        return {
          ...grant,
          providerTenant: {
            github: {
              repositories: [
                { id: "10", fullName: "acme/shared", installationId: "101" },
                { id: "11", fullName: "acme/zeta", installationId: "101" },
              ],
            },
          },
        };
      }
      return {
        ...grant,
        providerTenant: {
          github: {
            repositories: [
              { id: "10", fullName: "acme/shared", installationId: "102" },
              { id: "12", fullName: "acme/alpha", installationId: "102" },
            ],
          },
        },
      };
    });

    const result = await toolAccessService(db, { now }).listProjectRepositories("company-1", "user-1", false);
    expect(maxInFlight).toBe(4);
    expect(result.connectionCount).toBe(3);
    // Two failing grants on conn-3 still count as 1 failed connection
    expect(result.failedConnectionCount).toBe(1);
    expect(result.repositories.map((repo) => repo.fullName)).toEqual([
      "acme/alpha",
      "acme/shared",
      "acme/zeta",
    ]);
    // Deterministic connection order matching toolConnections order
    expect(result.repositories.find((repo) => repo.id === "10")?.connections).toEqual([
      "Conn One",
      "Conn Two",
    ]);
  });

  it("fetches GitHub installation repositories with bounded concurrency while preserving deterministic order", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let started = 0;
    let releaseBatch!: () => void;
    const firstWaveBarrier = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });

    const request = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/user") {
        return Response.json({ id: 42, login: "octocat" });
      }
      if (url.pathname === "/user/installations") {
        return Response.json({
          installations: [101, 102, 103, 104, 105, 106].map((id) => ({
            id,
            repository_selection: "selected",
            account: { login: `org-${id}` },
          })),
        });
      }
      const match = /^\/user\/installations\/(\d+)\/repositories$/.exec(url.pathname);
      if (match) {
        const instId = match[1]!;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        started += 1;
        if (started === 4) releaseBatch();
        if (started <= 4) await firstWaveBarrier;
        inFlight -= 1;
        return Response.json({
          repositories: [
            { id: Number(instId) * 10, full_name: `org-${instId}/repo-${instId}`, private: false },
          ],
        });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    const metadata = await loadGitHubGrantMetadata("ghu_token", request, "paperclip-test");
    expect(maxInFlight).toBe(4);
    expect(metadata.installationIds).toEqual(["101", "102", "103", "104", "105", "106"]);
    expect(metadata.repositories.map((repo) => repo.fullName)).toEqual([
      "org-101/repo-101",
      "org-102/repo-102",
      "org-103/repo-103",
      "org-104/repo-104",
      "org-105/repo-105",
      "org-106/repo-106",
    ]);
  });

  it("aborts sibling installation fetches and stops pagination promptly when one installation fails", async () => {
    let siblingSignalAborted = false;
    let siblingPage2Requested = false;
    const request = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/user") {
        return Response.json({ id: 42, login: "octocat" });
      }
      if (url.pathname === "/user/installations") {
        return Response.json({
          installations: [
            { id: 101, repository_selection: "selected", account: { login: "org-101" } },
            { id: 102, repository_selection: "selected", account: { login: "org-102" } },
          ],
        });
      }
      if (url.pathname === "/user/installations/101/repositories") {
        return new Response("Unavailable", { status: 503 });
      }
      if (url.pathname === "/user/installations/102/repositories") {
        if (url.searchParams.get("page") === "2") {
          siblingPage2Requested = true;
          return Response.json({ repositories: [{ id: 1022, full_name: "org-102/repo-2" }] });
        }
        return await new Promise<Response>((resolve) => {
          init?.signal?.addEventListener("abort", () => {
            siblingSignalAborted = true;
            resolve(
              new Response(JSON.stringify({ repositories: [{ id: 1021, full_name: "org-102/repo-1" }] }), {
                headers: {
                  "content-type": "application/json",
                  link: '<https://api.github.com/next>; rel="next"',
                },
              }),
            );
          });
        });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    await expect(loadGitHubGrantMetadata("ghu_token", request, "paperclip-test")).rejects.toMatchObject({
      details: expect.objectContaining({ code: "github_access_check_failed" }),
    });
    expect(siblingSignalAborted).toBe(true);
    expect(siblingPage2Requested).toBe(false);
  });

  it("serves stale persisted catalog immediately via SWR, coalesces background refresh, and updates subsequent reads", async () => {
    const baseMs = 40_000_000;
    const now = () => new Date(baseMs);
    const providerTenant: Record<string, unknown> = {
      github: {
        repositories: [
          { id: "201", fullName: "acme/alpha", installationId: "101", private: false },
          { id: "202", fullName: "acme/removed", installationId: "101", private: true },
        ],
        lastAccessRefreshAt: new Date(baseMs - 10 * 60_000).toISOString(),
      },
    };
    const db = createManagedGitHubDb({
      connections: [{ id: "conn-1", name: "GitHub App" }],
      grants: [{ id: "grant-swr", connectionId: "conn-1", providerTenant }],
    });

    let resolveRefresh!: (value: unknown) => void;
    continuityMocks.refreshManagedGitHubGrantAccess.mockImplementation(
      (_conn, grant) =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }).then(() => {
          providerTenant.github = {
            repositories: [
              { id: "201", fullName: "acme/alpha", installationId: "101", private: false },
              { id: "203", fullName: "acme/new-repo", installationId: "101", private: true },
            ],
            lastAccessRefreshAt: new Date(baseMs).toISOString(),
          };
          return { ...grant, providerTenant };
        }),
    );

    const svc = toolAccessService(db, { now });
    // First read resolves immediately with persisted repos BEFORE deferred refresh settles
    const first = await svc.listProjectRepositories("company-1", "user-1", false);
    expect(first.repositories.map((repo) => repo.id)).toEqual(["201", "202"]);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(1);

    // Concurrent read with a distinct cache key (localTrusted=true) also returns immediately and coalesces refresh
    const second = await svc.listProjectRepositories("company-1", "user-1", true);
    expect(second.repositories.map((repo) => repo.id)).toEqual(["201", "202"]);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(1);

    // Complete background refresh and await settlement
    resolveRefresh(undefined);
    await awaitPendingGitHubCatalogRevalidationsForTests(db);

    // Subsequent read serves updated catalog (dropping removed repo 202, adding 203) with zero extra refreshes
    const after = await svc.listProjectRepositories("company-1", "user-1", false);
    expect(after.repositories.map((repo) => repo.id)).toEqual(["201", "203"]);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(1);
  });

  it("synchronously awaits refresh when requiredRepositoryIds is provided on a stale persisted catalog (even if stale snapshot still contains the ID)", async () => {
    const baseMs = 50_000_000;
    const now = () => new Date(baseMs);
    const db = createManagedGitHubDb({
      connections: [{ id: "conn-1", name: "GitHub App" }],
      grants: [
        {
          id: "grant-swr-req",
          connectionId: "conn-1",
          providerTenant: {
            github: {
              repositories: [{ id: "201", fullName: "acme/alpha", installationId: "101" }],
              lastAccessRefreshAt: new Date(baseMs - 10 * 60_000).toISOString(),
            },
          },
        },
      ],
    });
    // First warm the 60s in-memory cache with a non-required stale SWR read whose
    // background refresh fails (leaving the stale entry in cache).
    continuityMocks.refreshManagedGitHubGrantAccess
      .mockRejectedValueOnce(new Error("GitHub 503"))
      .mockResolvedValueOnce({
        id: "grant-swr-req",
        connectionId: "conn-1",
        providerTenant: {
          github: {
            repositories: [{ id: "203", fullName: "acme/new-repo", installationId: "101" }],
            lastAccessRefreshAt: new Date(baseMs).toISOString(),
          },
        },
      });

    const svc = toolAccessService(db, { now });
    const warmed = await svc.listProjectRepositories("company-1", "user-1", false);
    expect(warmed.repositories.map((repo) => repo.id)).toEqual(["201"]);
    await awaitPendingGitHubCatalogRevalidationsForTests(db);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(1);

    // Even when required ID "201" is in the warmed stale cache entry, synchronous
    // refresh must bypass the stale cache so upstream removal of "201" is observed.
    const result = await svc.listProjectRepositories(
      "company-1",
      "user-1",
      false,
      { requiredRepositoryIds: ["201"] },
    );
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(2);
    expect(result.repositories.map((repo) => repo.id)).toEqual(["203"]);
    await awaitPendingGitHubCatalogRevalidationsForTests(db);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(2);
  });

  it("handles background refresh failures without unhandled rejections and allows subsequent retry", async () => {
    const baseMs = 60_000_000;
    let currentMs = baseMs;
    const now = () => new Date(currentMs);
    const providerTenant: Record<string, unknown> = {
      github: {
        repositories: [{ id: "201", fullName: "acme/alpha", installationId: "101" }],
        lastAccessRefreshAt: new Date(baseMs - 10 * 60_000).toISOString(),
      },
    };
    const db = createManagedGitHubDb({
      connections: [{ id: "conn-1", name: "GitHub App" }],
      grants: [{ id: "grant-swr-fail", connectionId: "conn-1", providerTenant }],
    });

    continuityMocks.refreshManagedGitHubGrantAccess.mockRejectedValueOnce(new Error("GitHub 503"));
    const svc = toolAccessService(db, { now });
    const first = await svc.listProjectRepositories("company-1", "user-1", false);
    expect(first.repositories.map((repo) => repo.id)).toEqual(["201"]);
    await awaitPendingGitHubCatalogRevalidationsForTests(db);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(1);

    // Advance past 60s in-memory cache TTL; single-flight entry was cleaned up so next read retries
    currentMs += 65_000;
    continuityMocks.refreshManagedGitHubGrantAccess.mockImplementationOnce(async (_conn, grant) => {
      providerTenant.github = {
        repositories: [
          { id: "201", fullName: "acme/alpha", installationId: "101" },
          { id: "204", fullName: "acme/recovered", installationId: "101" },
        ],
        lastAccessRefreshAt: new Date(currentMs).toISOString(),
      };
      return { ...grant, providerTenant };
    });

    const retry = await svc.listProjectRepositories("company-1", "user-1", false);
    expect(retry.repositories.map((repo) => repo.id)).toEqual(["201"]);
    await awaitPendingGitHubCatalogRevalidationsForTests(db);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(2);

    const settled = await svc.listProjectRepositories("company-1", "user-1", false);
    expect(settled.repositories.map((repo) => repo.id)).toEqual(["201", "204"]);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(2);
  });

  it("bounds background SWR refreshes to GITHUB_CATALOG_FETCH_CONCURRENCY and cancels queued work on shutdown", async () => {
    const baseMs = 70_000_000;
    const now = () => new Date(baseMs);
    const grants = [1, 2, 3, 4, 5, 6].map((n) => ({
      id: `grant-q-${n}`,
      connectionId: "conn-1",
      providerTenant: {
        github: {
          repositories: [{ id: `30${n}`, fullName: `acme/repo-${n}`, installationId: "101" }],
          lastAccessRefreshAt: new Date(baseMs - 10 * 60_000).toISOString(),
        },
      },
    }));
    const db = createManagedGitHubDb({
      connections: [{ id: "conn-1", name: "GitHub App" }],
      grants,
    });

    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];
    continuityMocks.refreshManagedGitHubGrantAccess.mockImplementation(
      (_conn, grant) =>
        new Promise((resolve) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          resolvers.push(() => {
            inFlight -= 1;
            resolve(grant);
          });
        }),
    );

    const svc = toolAccessService(db, { now });
    const immediate = await svc.listProjectRepositories("company-1", "user-1", false);
    expect(immediate.repositories).toHaveLength(6);
    // Only 4 grants enter concurrently; 2 stay queued.
    expect(maxInFlight).toBe(4);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(4);

    // Shutdown cancels the 2 queued refreshes and awaits the 4 active ones.
    const shutdownPromise = shutdownGitHubCatalogRevalidations(db, 1_000);
    for (const release of resolvers) release();
    await shutdownPromise;

    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(4);
    expect(inFlight).toBe(0);

    // New stale reads after shutdown do not schedule additional background refreshes.
    await svc.listProjectRepositories("company-1", "user-1", true);
    expect(continuityMocks.refreshManagedGitHubGrantAccess).toHaveBeenCalledTimes(4);
  });

  it("bypasses both in-memory cache and fresh/stale persisted github.code catalogs when refresh is true", async () => {
    const baseMs = 80_000_000;
    const now = () => new Date(baseMs);
    const providerTenant: Record<string, unknown> = {
      github: {
        repositories: [{ id: "401", fullName: "cryppadotta/existing", installationId: "101" }],
        // Fresh (< 5m) persisted catalog — normal reads reuse this without calling GitHub.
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

    // User creates a new repo on GitHub and clicks Refresh -> must bypass both in-memory cache
    // and the fresh persisted DB catalog, fetch live from GitHub, and return the new repo immediately.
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

  it("bypasses in-memory cache for token connections and does not let older in-flight reads overwrite a refresh", async () => {
    const db = createMockDb(["company-1"]);
    const now = () => new Date(90_000_000);
    const svc = toolAccessService(db, { now });

    let resolveInitial!: (rows: Array<{ id: string; fullName: string; private?: boolean }>) => void;
    discoveryMocks.loadGitHubTokenRepositories.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveInitial = resolve;
      }),
    );

    // Start a slow normal read.
    const slowRead = svc.listProjectRepositories("company-1", "user-1", false);
    await new Promise((r) => setTimeout(r, 10));
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(1);

    // Explicit refresh must NOT coalesce onto the older in-flight normal read.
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

    // Now the older slow read finishes with stale data — it must NOT overwrite the fresher cache entry.
    resolveInitial([{ id: "repo-1", fullName: "acme/alpha", private: false }]);
    await slowRead;

    const after = await svc.listProjectRepositories("company-1", "user-1", false);
    expect(after.repositories.map((r) => r.fullName)).toEqual([
      "acme/alpha",
      "cryppadotta/paperclip-ceo",
    ]);
    expect(discoveryMocks.loadGitHubTokenRepositories).toHaveBeenCalledTimes(2);
  });
});
