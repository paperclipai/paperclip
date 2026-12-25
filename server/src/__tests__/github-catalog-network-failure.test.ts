import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  companyMemberships,
  connectionGrantMembers,
  connectionGrants,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { HttpError, unprocessable } from "../errors.js";
import {
  RepositoryCatalogUnavailableError,
  findRepositoryCatalogUnavailableError,
} from "../services/repository-catalog-unavailable-error.js";

const credentialAccessMocks = vi.hoisted(() => ({
  resolveCredentialHeaders: vi.fn(),
}));

const continuityMocks = vi.hoisted(() => ({
  refreshManagedGitHubGrantAccess: vi.fn(),
}));

const discoveryMocks = vi.hoisted(() => ({
  loadGitHubTokenRepositories: vi.fn(),
}));

const loggerMocks = vi.hoisted(() => ({
  warn: vi.fn(),
}));

vi.mock("../middleware/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../middleware/logger.js")>();
  return {
    ...actual,
    logger: Object.assign(Object.create(actual.logger), {
      warn: loggerMocks.warn,
    }),
  };
});

vi.mock("../services/tool-access/github-access-discovery.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/tool-access/github-access-discovery.js")>();
  return {
    ...actual,
    loadGitHubTokenRepositories: discoveryMocks.loadGitHubTokenRepositories,
  };
});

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

import { loadGitHubGrantMetadata } from "../services/tool-access/github-access-discovery.js";
import { toolAccessService } from "../services/tool-access.js";

function createMockDb(input: {
  connections: Array<Record<string, unknown>>;
  grants?: Array<Record<string, unknown>>;
  members?: Array<Record<string, unknown>>;
  memberships?: Array<Record<string, unknown>>;
}): Db {
  const rowsByTable = new Map<unknown, Array<Record<string, unknown>>>([
    [toolConnections, input.connections],
    [connectionGrants, input.grants ?? []],
    [connectionGrantMembers, input.members ?? []],
    [
      companyMemberships,
      input.memberships ?? [
        {
          companyId: "company-1",
          principalType: "user",
          principalId: "user-1",
          status: "active",
        },
      ],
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

const sharedPatConnection = (id = "conn-1", name = "GitHub PAT") => ({
  id,
  companyId: "company-1",
  name,
  status: "active",
  enabled: true,
  credentialPolicy: "shared",
  config: { sourceTemplateKey: "github" },
  transportConfig: { sourceTemplateKey: "github" },
  credentialRefs: [],
  credentialSecretRefs: [],
});

const managedAppConnection = (id = "conn-app") => ({
  id,
  companyId: "company-1",
  name: "GitHub App",
  status: "active",
  enabled: true,
  credentialPolicy: "per_user",
  config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } },
  transportConfig: { sourceTemplateKey: "github" },
  credentialRefs: [],
  credentialSecretRefs: [],
});

const managedGrant = (id = "grant-1", connectionId = "conn-app") => ({
  id,
  companyId: "company-1",
  connectionId,
  kind: "user",
  subjectUserId: "user-1",
  status: "active",
  credentialSecretRefs: [],
  providerTenant: { github: {} },
});

describe("GitHub catalog network failures", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    credentialAccessMocks.resolveCredentialHeaders.mockResolvedValue({
      Authorization: "Bearer ghp_supersecret",
    });
  });

  it.each([
    ["fetch_failed", new TypeError("fetch failed ghp_supersecret")],
    ["timeout", new DOMException("timed out ghp_supersecret", "TimeoutError")],
    ["ECONNRESET", new TypeError("fetch failed", { cause: Object.assign(new Error("reset ghp_supersecret"), { code: "ECONNRESET" }) })],
  ])("retries shared PAT %s failures when a required repository is missing and logs only safe codes", async (code, error) => {
    discoveryMocks.loadGitHubTokenRepositories.mockRejectedValueOnce(error);
    const db = createMockDb({ connections: [sharedPatConnection()] });
    const svc = toolAccessService(db);

    await expect(
      svc.listProjectRepositories("company-1", "user-1", false, { requiredRepositoryIds: ["repo-1"] }),
    ).rejects.toSatisfy((thrown: unknown) => {
      return thrown instanceof RepositoryCatalogUnavailableError && thrown.failureCode === code;
    });

    expect(loggerMocks.warn).toHaveBeenCalledWith(
      {
        companyId: "company-1",
        connectionId: "conn-1",
        grantId: null,
        code,
        retryable: true,
      },
      "GitHub repository catalog lookup failed",
    );
    expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain("ghp_supersecret");
  });

  it("resolves non-required catalog reads with failedConnectionCount 1 and logs a safe code", async () => {
    discoveryMocks.loadGitHubTokenRepositories.mockRejectedValueOnce(new TypeError("fetch failed ghp_supersecret"));
    const db = createMockDb({ connections: [sharedPatConnection()] });
    const svc = toolAccessService(db);

    const result = await svc.listProjectRepositories("company-1", "user-1", false);
    expect(result.failedConnectionCount).toBe(1);
    expect(result.repositories).toEqual([]);
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      {
        companyId: "company-1",
        connectionId: "conn-1",
        grantId: null,
        code: "fetch_failed",
        retryable: true,
      },
      "GitHub repository catalog lookup failed",
    );
    expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain("ghp_supersecret");
  });

  it("keeps partial catalog success when another connection satisfies the required repository", async () => {
    discoveryMocks.loadGitHubTokenRepositories
      .mockRejectedValueOnce(new DOMException("timed out ghp_supersecret", "TimeoutError"))
      .mockResolvedValueOnce([{ id: "123", fullName: "acme/service", private: true }]);
    const db = createMockDb({
      connections: [
        sharedPatConnection("conn-1", "Primary"),
        sharedPatConnection("conn-2", "Backup"),
      ],
    });
    const svc = toolAccessService(db);

    const result = await svc.listProjectRepositories("company-1", "user-1", false, {
      requiredRepositoryIds: ["123"],
    });
    expect(result.failedConnectionCount).toBe(1);
    expect(result.repositories.map((repo) => repo.id)).toEqual(["123"]);
    expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      {
        companyId: "company-1",
        connectionId: "conn-1",
        grantId: null,
        code: "timeout",
        retryable: true,
      },
      "GitHub repository catalog lookup failed",
    );
  });

  it("retries managed grant fetch rejection from loadGitHubGrantMetadata and logs fetch_failed", async () => {
    const metadataFailure = await loadGitHubGrantMetadata(
      "ghu_supersecret",
      vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError("fetch failed ghu_supersecret")),
    ).catch((err) => err);
    continuityMocks.refreshManagedGitHubGrantAccess.mockRejectedValueOnce(metadataFailure);
    const db = createMockDb({
      connections: [managedAppConnection()],
      grants: [managedGrant()],
    });
    const svc = toolAccessService(db);

    await expect(
      svc.listProjectRepositories("company-1", "user-1", false, { requiredRepositoryIds: ["repo-1"] }),
    ).rejects.toSatisfy((thrown: unknown) => {
      return thrown instanceof RepositoryCatalogUnavailableError && thrown.failureCode === "fetch_failed";
    });
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      {
        companyId: "company-1",
        connectionId: "conn-app",
        grantId: "grant-1",
        code: "fetch_failed",
        retryable: true,
      },
      "GitHub repository catalog lookup failed",
    );
    expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain("ghu_supersecret");
  });

  it("retries direct TimeoutError from refreshManagedGitHubGrantAccess and logs timeout", async () => {
    continuityMocks.refreshManagedGitHubGrantAccess.mockRejectedValueOnce(
      new DOMException("timed out ghu_supersecret", "TimeoutError"),
    );
    const db = createMockDb({
      connections: [managedAppConnection()],
      grants: [managedGrant()],
    });
    const svc = toolAccessService(db);

    await expect(
      svc.listProjectRepositories("company-1", "user-1", false, { requiredRepositoryIds: ["repo-1"] }),
    ).rejects.toSatisfy((thrown: unknown) => {
      return thrown instanceof RepositoryCatalogUnavailableError && thrown.failureCode === "timeout";
    });
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      {
        companyId: "company-1",
        connectionId: "conn-app",
        grantId: "grant-1",
        code: "timeout",
        retryable: true,
      },
      "GitHub repository catalog lookup failed",
    );
    expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain("ghu_supersecret");
  });

  it("treats oauth_reauthorization_required as non-retryable and logs its safe code", async () => {
    continuityMocks.refreshManagedGitHubGrantAccess.mockRejectedValueOnce(
      unprocessable("Reconnect ghu_supersecret", { code: "oauth_reauthorization_required" }),
    );
    const db = createMockDb({
      connections: [managedAppConnection()],
      grants: [managedGrant()],
    });
    const svc = toolAccessService(db);

    const result = await svc.listProjectRepositories("company-1", "user-1", false, {
      requiredRepositoryIds: ["repo-1"],
    });
    expect(result.failedConnectionCount).toBe(1);
    expect(result.repositories).toEqual([]);
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      {
        companyId: "company-1",
        connectionId: "conn-app",
        grantId: "grant-1",
        code: "oauth_reauthorization_required",
        retryable: false,
      },
      "GitHub repository catalog lookup failed",
    );
    expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain("ghu_supersecret");
  });

  it("rejects invalid authorization headers in loadGitHubTokenRepositories without wrapping or leaking secrets", async () => {
    const { loadGitHubTokenRepositories: loadRealGitHubTokenRepositories } =
      await vi.importActual<typeof import("../services/tool-access/github-access-discovery.js")>(
        "../services/tool-access/github-access-discovery.js",
      );
    const request = vi.fn<typeof fetch>();
    const thrown = await loadRealGitHubTokenRepositories(
      { authorization: "Bearer ghp_secret\r\nX-Injected: 1" },
      request,
    ).catch((err) => err);

    expect(request).not.toHaveBeenCalled();
    expect(thrown).toBeInstanceOf(HttpError);
    expect(thrown.status).toBe(422);
    expect(findRepositoryCatalogUnavailableError(thrown)).toBeNull();
    expect(thrown.cause).toBeUndefined();
    expect(String(thrown.message)).not.toContain("ghp_secret");
  });
});
