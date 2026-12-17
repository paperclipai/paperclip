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

vi.mock("../services/tool-access/github-access-discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/tool-access/github-access-discovery.js")>()),
  loadGitHubTokenRepositories: discoveryMocks.loadGitHubTokenRepositories,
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

import { toolAccessService } from "../services/tool-access.js";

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
