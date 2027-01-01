import type { Db } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { githubBotCredentials } from "./chat-github-client.js";
import { githubChatManagementService } from "./chat-github-management.js";

vi.mock("./chat-github-client.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./chat-github-client.js")>(),
  githubBotCredentials: vi.fn(),
}));
vi.mock("./secrets.js", () => ({ secretService: vi.fn() }));
vi.mock("./tool-access-policy.js", () => ({ toolAccessPolicyService: vi.fn() }));
vi.mock("./chat-github-tools.js", () => ({ GITHUB_BOT_TOOLS: [], syncGitHubBotTools: vi.fn() }));
vi.mock("./tool-access.js", () => ({ toolAccessService: vi.fn() }));
vi.mock("./activity-log.js", () => ({ logActivity: vi.fn() }));
vi.mock("./environments.js", () => ({ environmentService: vi.fn() }));
vi.mock("./instance-settings.js", () => ({ instanceSettingsService: vi.fn() }));
vi.mock("./execution-workspace-policy.js", () => ({ resolveExecutionWorkspaceEnvironmentId: vi.fn() }));

const endpoint = { id: "bot-endpoint", companyId: "bot-company", status: "active" };
const credentials = {
  endpoint,
  connection: { enabled: true, status: "active" },
  credentials: { installationId: "12345" },
  appJwt: "app-jwt-not-for-users",
};

function fixture(user: unknown = { id: 1, login: "octocat", type: "User" }) {
  const where = vi.fn().mockResolvedValue([endpoint]);
  const db = { select: vi.fn(() => ({ from: vi.fn(() => ({ where })) })) } as unknown as Db;
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ token: "installation-token-not-for-output" }, { status: 201 }))
    .mockResolvedValueOnce(Response.json(user));
  const service = githubChatManagementService(db, fetchImpl);
  return { db, where, fetchImpl, service };
}

describe("GitHub external contributor lookup", () => {
  beforeEach(() => {
    vi.mocked(githubBotCredentials).mockReset();
    vi.mocked(githubBotCredentials).mockResolvedValue(credentials as never);
  });

  it("uses only the requested endpoint's installation with metadata permission", async () => {
    const { db, fetchImpl, service } = fixture();
    expect(await service.lookupPerson(endpoint.id, "octocat")).toEqual({ githubUserId: "1", login: "octocat" });
    expect(githubBotCredentials).toHaveBeenCalledExactlyOnceWith(db, endpoint.companyId, endpoint.id);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0]).toEqual([
      "https://api.github.com/app/installations/12345/access_tokens",
      expect.objectContaining({
        method: "POST",
        redirect: "error",
        headers: expect.objectContaining({ authorization: "Bearer app-jwt-not-for-users" }),
        body: JSON.stringify({ permissions: { metadata: "read" } }),
      }),
    ]);
    expect(fetchImpl.mock.calls[1]).toEqual([
      "https://api.github.com/users/octocat",
      expect.objectContaining({
        method: "GET",
        redirect: "error",
        headers: expect.objectContaining({ authorization: "Bearer installation-token-not-for-output" }),
      }),
    ]);
  });

  it("accepts bot accounts and keeps the numeric identity", async () => {
    const { fetchImpl, service } = fixture({ id: 9001, login: "reviewer[bot]", type: "Bot" });
    expect(await service.lookupPerson(endpoint.id, "reviewer[bot]")).toEqual({ githubUserId: "9001", login: "reviewer[bot]" });
    expect(fetchImpl.mock.calls[1][0]).toBe("https://api.github.com/users/reviewer%5Bbot%5D");
  });

  it.each(["../someone", "https://github.com/someone", "", "-name"])("rejects invalid login %j before credentials or network access", async (login) => {
    const { fetchImpl, service } = fixture();
    await expect(service.lookupPerson(endpoint.id, login)).rejects.toMatchObject({ status: 400 });
    expect(githubBotCredentials).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not use another endpoint when the requested bot is absent", async () => {
    const { fetchImpl, where, service } = fixture();
    where.mockResolvedValue([]);
    await expect(service.lookupPerson(endpoint.id, "octocat")).rejects.toMatchObject({ status: 404 });
    expect(githubBotCredentials).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    { connection: { enabled: false, status: "active" } },
    { connection: { enabled: true, status: "revoked" } },
    { endpoint: { ...endpoint, status: "draft" } },
    { endpoint: { ...endpoint, status: "paused" } },
  ])("rejects inactive installation state %j without anonymous fallback", async (state) => {
    const { fetchImpl, service } = fixture();
    vi.mocked(githubBotCredentials).mockResolvedValue({ ...credentials, ...state } as never);
    await expect(service.lookupPerson(endpoint.id, "octocat")).rejects.toMatchObject({ status: 409 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["", "not-an-installation", "123/../../users"])("requires a valid saved installation ID %j", async (installationId) => {
    const { fetchImpl, service } = fixture();
    vi.mocked(githubBotCredentials).mockResolvedValue({ ...credentials, credentials: { installationId } } as never);
    await expect(service.lookupPerson(endpoint.id, "octocat")).rejects.toMatchObject({ status: 409 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("requires an issued token before it looks up a person", async () => {
    const { fetchImpl, service } = fixture();
    fetchImpl.mockReset().mockResolvedValue(Response.json({}));
    await expect(service.lookupPerson(endpoint.id, "octocat")).rejects.toMatchObject({ status: 422, message: expect.stringContaining("did not issue") });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    { id: 1, login: "org", type: "Organization" },
    { id: "1", login: "octocat", type: "User" },
    { id: 0, login: "octocat", type: "User" },
    { id: 1, type: "User" },
  ])("rejects accounts without a valid person identity: %j", async (user) => {
    const { service } = fixture(user);
    await expect(service.lookupPerson(endpoint.id, "octocat")).rejects.toMatchObject({ status: 400, message: "Choose a GitHub person or bot account" });
  });

  it.each([403, 429])("reports HTTP %s rate limits and preserves retry metadata", async (status) => {
    const { fetchImpl, service } = fixture();
    fetchImpl.mockReset()
      .mockResolvedValueOnce(Response.json({ token: "installation-token-not-for-output" }))
      .mockResolvedValueOnce(Response.json({ message: "secret-provider-response" }, { status, headers: { "retry-after": "60", "x-ratelimit-remaining": "0" } }));
    await expect(service.lookupPerson(endpoint.id, "octocat")).rejects.toMatchObject({
      message: expect.stringContaining("rate limit"),
      details: { code: "github_bot_rate_limited", providerStatus: status, retryable: true, retryAfterMs: 60000 },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("distinguishes an unavailable account from an invalid installation", async () => {
    const { fetchImpl, service } = fixture();
    fetchImpl.mockReset()
      .mockResolvedValueOnce(Response.json({ token: "installation-token-not-for-output" }))
      .mockResolvedValueOnce(Response.json({ message: "secret-provider-response" }, { status: 404 }));
    await expect(service.lookupPerson(endpoint.id, "octocat")).rejects.toMatchObject({
      status: 400, message: expect.stringContaining("Check the username"), details: { providerStatus: 404 },
    });
  });

  it.each([401, 403, 404])("reports installation HTTP %s without a user lookup or provider response text", async (status) => {
    const { fetchImpl, service } = fixture();
    fetchImpl.mockReset().mockResolvedValue(Response.json({ message: "secret-provider-response" }, { status }));
    const error = await service.lookupPerson(endpoint.id, "octocat").catch((error: Error) => error);
    expect(error).toMatchObject({ status: 422, message: expect.stringContaining("installation"), details: { providerStatus: status, retryable: false } });
    expect(JSON.stringify(error)).not.toContain("secret-provider-response");
    expect(JSON.stringify(error)).not.toContain("app-jwt-not-for-users");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("GitHub verification check diagnostics and installation links", () => {
  beforeEach(() => {
    vi.mocked(githubBotCredentials).mockReset();
    vi.mocked(githubBotCredentials).mockResolvedValue({
      ...credentials,
      endpoint: {
        ...endpoint,
        botExternalId: "777",
        assignedAgentId: "agent-1",
        connectionId: "conn-1",
        setup: {
          webhookVerifiedAt: "2026-10-10T00:00:00Z",
          github: {
            installationUrl: "https://github.com/apps/maya-reviews/installations/new",
            managementUrl: "https://github.com/organizations/acme/settings/installations/12345",
          },
        },
      },
      connection: { enabled: true, status: "active", applicationId: "app-1" },
    } as never);
  });

  function verificationFixture(options: {
    resources: Array<{
      id: string;
      type: string;
      enabled: boolean;
      availability: string;
      label: string | null;
      providerResourceId: string;
      metadata: Record<string, unknown> | null;
    }>;
    installation?: {
      permissions?: Record<string, string>;
      suspended_at?: string | null;
      html_url?: string;
    };
    installationStatus?: number;
    installationError?: Error;
    savedManagementUrl?: string;
    installationId?: string;
    tokenStatus?: number;
  }) {
    const endpointRow = {
      ...endpoint,
      botExternalId: "777",
      assignedAgentId: "agent-1",
      connectionId: "conn-1",
      setup: {
        webhookVerifiedAt: "2026-10-10T00:00:00Z",
        github: {
          installationUrl: "https://github.com/apps/maya-reviews/installations/new",
          managementUrl:
            options.savedManagementUrl ??
            "https://github.com/organizations/acme/settings/installations/12345",
        },
      },
    };
    if (options.installationId !== undefined) {
      vi.mocked(githubBotCredentials).mockResolvedValue({
        ...credentials,
        endpoint: endpointRow,
        credentials: { installationId: options.installationId },
        connection: { enabled: true, status: "active", applicationId: "app-1" },
      } as never);
    }
    const selectResults = [
      [endpointRow],
      options.resources,
      [{ id: "agent-1", adapterType: "paperclip_runner", permissions: {} }],
      [],
      [],
    ];
    let selectIndex = 0;
    const db = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => Promise.resolve(selectResults[selectIndex++] ?? [])),
        })),
      })),
    } as unknown as Db;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/app") {
        return Response.json({
          id: 777,
          permissions: { contents: "read", pull_requests: "write", checks: "write" },
          events: ["pull_request"],
        });
      }
      if (url === `https://api.github.com/app/installations/${options.installationId ?? "12345"}`) {
        if (options.installationError) {
          throw options.installationError;
        }
        if ((options.installationStatus ?? 200) >= 400) {
          return Response.json(
            { message: "Installation lookup failed" },
            { status: options.installationStatus },
          );
        }
        return Response.json(
          options.installation ?? {
            permissions: { contents: "read", pull_requests: "write", checks: "write" },
            suspended_at: null,
            html_url: "https://github.com/organizations/acme/settings/installations/12345",
          },
        );
      }
      if (url === `https://api.github.com/app/installations/${options.installationId ?? "12345"}/access_tokens`) {
        if ((options.tokenStatus ?? 201) >= 400) {
          return Response.json({ message: "Forbidden" }, { status: options.tokenStatus });
        }
        return Response.json({ token: "scoped-token" }, { status: 201 });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    return { service: githubChatManagementService(db, fetchImpl) };
  }

  it("reports no_installation_repositories and returns the GitHub installation URL when GitHub has zero repositories", async () => {
    const { service } = verificationFixture({ resources: [] });
    const result = await service.verification(endpoint.id);
    const repoCheck = result.checks.find((check) => check.key === "repositories");
    expect(repoCheck).toMatchObject({
      ok: false,
      code: "no_installation_repositories",
    });
    expect(repoCheck?.detail).toContain("Grant access to at least one repository on GitHub");
    expect(result.managementUrl).toBe("https://github.com/organizations/acme/settings/installations/12345");
  });

  it("reports no_enabled_repositories when GitHub granted repositories but none are enabled in Paperclip", async () => {
    const { service } = verificationFixture({
      resources: [
        {
          id: "repo-1",
          type: "repository",
          enabled: false,
          availability: "available",
          label: "acme/web",
          providerResourceId: "acme/web",
          metadata: { providerRepositoryId: "101" },
        },
      ],
    });
    const result = await service.verification(endpoint.id);
    const repoCheck = result.checks.find((check) => check.key === "repositories");
    expect(repoCheck).toMatchObject({
      ok: false,
      code: "no_enabled_repositories",
    });
    expect(repoCheck?.detail).toContain("1 repository");
    expect(repoCheck?.detail).toContain("Access settings");
  });

  it("reports installation_suspended and avoids mislabeling repositories as missing access", async () => {
    const { service } = verificationFixture({
      resources: [
        {
          id: "repo-1",
          type: "repository",
          enabled: true,
          availability: "available",
          label: "acme/web",
          providerResourceId: "acme/web",
          metadata: { providerRepositoryId: "101" },
        },
      ],
      installation: {
        permissions: { contents: "read", pull_requests: "write", checks: "write" },
        suspended_at: "2026-10-10T01:00:00Z",
        html_url: "https://github.com/organizations/acme/settings/installations/12345",
      },
    });
    const result = await service.verification(endpoint.id);
    expect(result.checks.find((check) => check.key === "permissions")).toMatchObject({
      ok: false,
      code: "installation_suspended",
    });
    expect(result.checks.find((check) => check.key === "repositories")).toMatchObject({
      ok: false,
      code: "permissions_required",
    });
  });

  it("ignores unsafe installation html_url values from GitHub and falls back to saved managementUrl", async () => {
    const { service } = verificationFixture({
      resources: [],
      installation: {
        permissions: { contents: "read", pull_requests: "write", checks: "write" },
        suspended_at: null,
        html_url: "https://evil.example/settings/installations/12345",
      },
    });
    const result = await service.verification(endpoint.id);
    expect(result.managementUrl).toBe("https://github.com/organizations/acme/settings/installations/12345");
  });

  it("maps a removed GitHub installation (HTTP 404) to installation_missing with managementUrl instead of throwing", async () => {
    const { service } = verificationFixture({
      resources: [],
      installationStatus: 404,
    });
    const result = await service.verification(endpoint.id);
    expect(result.ready).toBe(false);
    expect(result.connectionReady).toBe(false);
    expect(result.managementUrl).toBe("https://github.com/organizations/acme/settings/installations/12345");
    expect(result.checks.find((check) => check.key === "permissions")).toMatchObject({
      ok: false,
      code: "installation_missing",
    });
    expect(result.checks.find((check) => check.key === "repositories")).toMatchObject({
      ok: false,
      code: "permissions_required",
    });
    expect(result.checks.find((check) => check.key === "repositories")?.detail).toContain(
      "Install the GitHub App",
    );
  });

  it.each([401, 403, 500])(
    "keeps non-404 installation lookup failures (HTTP %s) separate from installation_missing",
    async (status) => {
      vi.useFakeTimers();
      try {
        const { service } = verificationFixture({
          resources: [],
          installationStatus: status,
        });
        const pending = service.verification(endpoint.id);
        const assertion = expect(pending).rejects.toMatchObject({
          status: 422,
          details: { providerStatus: status },
        });
        await vi.runAllTimersAsync();
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps transient network errors during installation lookup separate from installation_missing", async () => {
    vi.useFakeTimers();
    try {
      const { service } = verificationFixture({
        resources: [],
        installationError: new TypeError("fetch failed"),
      });
      const pending = service.verification(endpoint.id);
      const assertion = expect(pending).rejects.toMatchObject({
        status: 422,
        details: { code: "github_bot_temporarily_unavailable", retryable: true },
      });
      await vi.runAllTimersAsync();
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports permissions_required rather than no_installation_repositories when a suspended installation has zero enabled repositories", async () => {
    const { service } = verificationFixture({
      resources: [],
      installation: {
        permissions: { contents: "read", pull_requests: "write", checks: "write" },
        suspended_at: "2026-10-10T01:00:00Z",
        html_url: "https://github.com/organizations/acme/settings/installations/12345",
      },
    });
    const result = await service.verification(endpoint.id);
    expect(result.checks.find((check) => check.key === "permissions")).toMatchObject({
      ok: false,
      code: "installation_suspended",
    });
    expect(result.checks.find((check) => check.key === "repositories")).toMatchObject({
      ok: false,
      code: "permissions_required",
    });
  });

  it("reports permissions_required rather than no_enabled_repositories when permissions are missing and cached repositories are disabled", async () => {
    const { service } = verificationFixture({
      resources: [
        {
          id: "repo-1",
          type: "repository",
          enabled: false,
          availability: "available",
          label: "acme/web",
          providerResourceId: "acme/web",
          metadata: { providerRepositoryId: "101" },
        },
      ],
      installation: {
        permissions: { contents: "read", pull_requests: "write" },
        suspended_at: null,
        html_url: "https://github.com/organizations/acme/settings/installations/12345",
      },
    });
    const result = await service.verification(endpoint.id);
    expect(result.checks.find((check) => check.key === "permissions")).toMatchObject({
      ok: false,
      code: "permissions_missing",
    });
    expect(result.checks.find((check) => check.key === "repositories")).toMatchObject({
      ok: false,
      code: "permissions_required",
    });
  });

  it("reports repositories_sync_failed instead of no_installation_repositories when repository sync failed with valid permissions", async () => {
    const { service } = verificationFixture({ resources: [] });
    const result = await service.verification(endpoint.id, {
      repositorySyncFailed: true,
    });
    expect(result.ready).toBe(false);
    expect(result.connectionReady).toBe(false);
    expect(result.checks.find((check) => check.key === "permissions")).toMatchObject({
      ok: true,
    });
    const repoCheck = result.checks.find((check) => check.key === "repositories");
    expect(repoCheck).toMatchObject({
      ok: false,
      code: "repositories_sync_failed",
    });
    expect(repoCheck?.detail).toContain("Could not refresh repositories from GitHub");
    expect(repoCheck?.detail).not.toContain("Grant access to at least one repository");
  });

  it("preserves typed installation_missing, installation_suspended, and permissions_missing guidance even when repository sync failed", async () => {
    const missing = await verificationFixture({
      resources: [],
      installationStatus: 404,
    }).service.verification(endpoint.id, { repositorySyncFailed: true });
    expect(missing.checks.find((check) => check.key === "permissions")).toMatchObject({
      ok: false,
      code: "installation_missing",
    });
    expect(missing.checks.find((check) => check.key === "repositories")).toMatchObject({
      ok: false,
      code: "permissions_required",
    });

    const suspended = await verificationFixture({
      resources: [],
      installation: {
        permissions: { contents: "read", pull_requests: "write", checks: "write" },
        suspended_at: "2026-10-10T01:00:00Z",
        html_url: "https://github.com/organizations/acme/settings/installations/12345",
      },
    }).service.verification(endpoint.id, { repositorySyncFailed: true });
    expect(suspended.checks.find((check) => check.key === "permissions")).toMatchObject({
      ok: false,
      code: "installation_suspended",
    });
    expect(suspended.checks.find((check) => check.key === "repositories")).toMatchObject({
      ok: false,
      code: "permissions_required",
    });

    const missingPerms = await verificationFixture({
      resources: [],
      installation: {
        permissions: { contents: "read", pull_requests: "write" },
        suspended_at: null,
        html_url: "https://github.com/organizations/acme/settings/installations/12345",
      },
    }).service.verification(endpoint.id, { repositorySyncFailed: true });
    expect(missingPerms.checks.find((check) => check.key === "permissions")).toMatchObject({
      ok: false,
      code: "permissions_missing",
    });
    expect(missingPerms.checks.find((check) => check.key === "repositories")).toMatchObject({
      ok: false,
      code: "permissions_required",
    });
  });

  it("validates shared GitHub App and installation management URLs strictly", async () => {
    const {
      safeGitHubAppInstallUrl,
      safeGitHubAppUrl,
      safeGitHubInstallationManagementUrl,
    } = await import("@paperclipai/shared");

    expect(
      safeGitHubInstallationManagementUrl(
        "https://github.com/organizations/acme/settings/installations/12345",
      ),
    ).toBe("https://github.com/organizations/acme/settings/installations/12345");
    expect(
      safeGitHubInstallationManagementUrl("https://github.com/settings/installations/12345"),
    ).toBe("https://github.com/settings/installations/12345");
    expect(
      safeGitHubInstallationManagementUrl(
        "https://github.com/apps/maya-reviews/installations/new",
      ),
    ).toBeUndefined();
    expect(
      safeGitHubInstallationManagementUrl(
        "https://github.com/settings/installations/12345?next=https://evil.example",
      ),
    ).toBeUndefined();
    expect(
      safeGitHubAppInstallUrl("https://github.com/apps/maya-reviews/installations/new"),
    ).toBe("https://github.com/apps/maya-reviews/installations/new");
    expect(
      safeGitHubAppInstallUrl(
        "https://github.com/apps/maya-reviews/installations/new?suggested_target_id=1",
      ),
    ).toBeUndefined();
    expect(
      safeGitHubAppUrl("https://evil.example/apps/maya-reviews/installations/new"),
    ).toBeUndefined();
    expect(
      safeGitHubAppUrl("https://github.com/apps/maya-reviews/installations/new#frag"),
    ).toBeUndefined();
  });
});
