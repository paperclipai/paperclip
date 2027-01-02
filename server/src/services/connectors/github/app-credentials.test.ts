import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  GITHUB_APP_METADATA_TTL_MS,
  createGitHubAppCredentialMinter,
  fetchGitHubAppMetadata,
  gitHubAppSettings,
  hasFreshGitHubAppMetadata,
  isGitHubAppConnection,
  mergeGitHubAppMetadata,
  normalizeGitHubAppPrivateKey,
  resolveGitHubAppAuthorization,
} from "./app-credentials.js";

const { privateKey: TEST_PEM } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const { privateKey: TEST_PEM_ROTATED } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

function connection(overrides: Partial<{
  id: string;
  companyId: string;
  transport: string;
  sourceTemplateKey: string;
  connectionMethodKey: string;
  methodConfig: Record<string, unknown>;
}> = {}) {
  return {
    id: overrides.id ?? "conn-gh-app-1",
    companyId: overrides.companyId ?? "company-1",
    transport: overrides.transport ?? "mcp_remote",
    config: {
      sourceTemplateKey: overrides.sourceTemplateKey ?? "github",
      connectionMethodKey: overrides.connectionMethodKey ?? "github-app",
      methodConfig: overrides.methodConfig ?? { appId: "123456" },
    },
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("GitHub App bot credential minter", () => {
  it("detects only github-app mcp_remote connections via the app definition credentialMinter", () => {
    expect(isGitHubAppConnection(connection())).toBe(true);
    expect(isGitHubAppConnection(connection({ connectionMethodKey: "mcp-key" }))).toBe(false);
    expect(isGitHubAppConnection(connection({ connectionMethodKey: "managed" }))).toBe(false);
    expect(isGitHubAppConnection(connection({ sourceTemplateKey: "aws", connectionMethodKey: "aws-role" }))).toBe(false);
    expect(isGitHubAppConnection(connection({ transport: "local_stdio" }))).toBe(false);
  });

  it("validates numeric App ID and optional Installation ID", () => {
    expect(gitHubAppSettings(connection({ methodConfig: { appId: "98765" } }))).toEqual({
      appId: "98765",
      installationId: null,
    });
    expect(gitHubAppSettings(connection({ methodConfig: { appId: "98765", installationId: "54321" } }))).toEqual({
      appId: "98765",
      installationId: "54321",
    });
    expect(() => gitHubAppSettings(connection({ methodConfig: { appId: "not-a-number" } }))).toThrowError(
      /valid numeric App ID/,
    );
    expect(() => gitHubAppSettings(connection({ methodConfig: { appId: "98765", installationId: "abc" } }))).toThrowError(
      /invalid Installation ID/,
    );
  });

  it("normalizes escaped-newline PEM keys and rejects non-PEM strings", () => {
    const escaped = TEST_PEM.replace(/\n/g, "\\n");
    expect(normalizeGitHubAppPrivateKey(escaped)).toBe(TEST_PEM.trim());
    expect(() => normalizeGitHubAppPrivateKey("ghp_not_a_pem")).toThrowError(/valid PEM private key/);
  });

  it("auto-discovers repo installation, mints a single-repo token, caches it, and force-refreshes", async () => {
    let nowMs = Date.parse("2026-12-21T12:00:00.000Z");
    let tokenSeq = 0;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const auth = (init?.headers as Record<string, string>)?.authorization ?? "";
      expect(auth.startsWith("Bearer ")).toBe(true);
      const jwtParts = auth.slice(7).split(".");
      expect(jwtParts).toHaveLength(3);
      const claims = JSON.parse(Buffer.from(jwtParts[1]!, "base64url").toString("utf8")) as { iss: string };
      expect(claims.iss).toBe("123456");

      if (target === "https://api.github.com/repos/paperclipai/paperclip/installation") {
        return jsonResponse(200, { id: 777888 });
      }
      if (target === "https://api.github.com/app/installations/777888/access_tokens") {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({ repositories: ["paperclip"] });
        tokenSeq += 1;
        return jsonResponse(201, {
          token: `ghs_minted_${tokenSeq}`,
          expires_at: new Date(nowMs + 60 * 60_000).toISOString(),
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    });

    const minter = createGitHubAppCredentialMinter({
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });

    const first = await minter.mintInstallationToken({
      cacheKey: "c1:conn1:g1",
      appId: "123456",
      privateKey: TEST_PEM,
      repoFullName: "paperclipai/paperclip",
    });
    expect(first).toMatchObject({ token: "ghs_minted_1", installationId: "777888" });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Cached hit within TTL
    const second = await minter.mintInstallationToken({
      cacheKey: "c1:conn1:g1",
      appId: "123456",
      privateKey: TEST_PEM,
      repoFullName: "paperclipai/paperclip",
    });
    expect(second.token).toBe("ghs_minted_1");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Force refresh bypasses cache
    const refreshed = await minter.mintInstallationToken({
      cacheKey: "c1:conn1:g1",
      appId: "123456",
      privateKey: TEST_PEM,
      repoFullName: "paperclipai/paperclip",
      forceRefresh: true,
    });
    expect(refreshed.token).toBe("ghs_minted_2");
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Expiry within refresh buffer re-mints automatically
    nowMs += 56 * 60_000;
    const expired = await minter.mintInstallationToken({
      cacheKey: "c1:conn1:g1",
      appId: "123456",
      privateKey: TEST_PEM,
      repoFullName: "paperclipai/paperclip",
    });
    expect(expired.token).toBe("ghs_minted_3");
  });

  it("mints and refreshes read-only advisory tokens separately from repository operation tokens", async () => {
    const tokenRequests: unknown[] = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url) === "https://api.github.com/repos/paperclipai/paperclip/installation") {
        return jsonResponse(200, { id: 777888 });
      }
      expect(String(url)).toBe("https://api.github.com/app/installations/777888/access_tokens");
      expect(init?.method).toBe("POST");
      tokenRequests.push(JSON.parse(String(init?.body)));
      if (tokenRequests.length === 3) return jsonResponse(422, { message: "Installation permissions changed" });
      return jsonResponse(201, { token: `ghs_minted_${tokenRequests.length}` });
    });
    const minter = createGitHubAppCredentialMinter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const repository = {
      cacheKey: "c1:conn1:g1",
      appId: "123456",
      privateKey: TEST_PEM,
      installationId: "777888",
      repoFullName: "paperclipai/paperclip",
    };
    const advisory = { ...repository, repositoryAdvisoriesRead: true };

    expect((await minter.mintInstallationToken(repository)).token).toBe("ghs_minted_1");
    expect((await minter.mintInstallationToken(advisory)).token).toBe("ghs_minted_2");
    expect((await minter.mintInstallationToken(advisory)).token).toBe("ghs_minted_2");
    await expect(minter.mintInstallationToken({ ...advisory, forceRefresh: true }))
      .rejects.toMatchObject({ code: "github_app_token_denied", status: 422 });
    expect((await minter.mintInstallationToken(advisory)).token).toBe("ghs_minted_4");
    expect((await minter.mintInstallationToken(repository)).token).toBe("ghs_minted_1");

    const advisoryRequest = { repositories: ["paperclip"], permissions: { repository_advisories: "read" } };
    expect(tokenRequests).toEqual([
      { repositories: ["paperclip"] }, advisoryRequest, advisoryRequest, advisoryRequest,
    ]);
  });

  it("requires a repository belonging to the pinned installation for advisory tokens", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { id: 777888 }));
    const minter = createGitHubAppCredentialMinter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const advisory = {
      cacheKey: "c1:conn1:g1",
      appId: "123456",
      privateKey: TEST_PEM,
      installationId: "999999",
      repositoryAdvisoriesRead: true,
    };

    await expect(minter.mintInstallationToken(advisory)).rejects.toMatchObject({ code: "github_app_settings_invalid" });
    await expect(minter.mintInstallationToken({ ...advisory, repoFullName: "paperclipai/paperclip" }))
      .rejects.toMatchObject({ code: "github_app_not_installed" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("https://api.github.com/repos/paperclipai/paperclip/installation", expect.anything());
  });

  it("handles missing or ambiguous installations cleanly when no installationId is pinned", async () => {
    const emptyFetch = vi.fn(async () => jsonResponse(200, []));
    const emptyMinter = createGitHubAppCredentialMinter({ fetchImpl: emptyFetch as unknown as typeof fetch });
    await expect(
      emptyMinter.mintInstallationToken({ cacheKey: "k1", appId: "123", privateKey: TEST_PEM }),
    ).rejects.toMatchObject({ code: "github_app_not_installed", status: 422 });

    const multiFetch = vi.fn(async () => jsonResponse(200, [{ id: 1 }, { id: 2 }]));
    const multiMinter = createGitHubAppCredentialMinter({ fetchImpl: multiFetch as unknown as typeof fetch });
    await expect(
      multiMinter.mintInstallationToken({ cacheKey: "k2", appId: "123", privateKey: TEST_PEM }),
    ).rejects.toMatchObject({ code: "github_app_installation_ambiguous", status: 422 });
  });

  it("resolves grant privateKey secret ref and returns Bearer header", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url) === "https://api.github.com/app/installations/999/access_tokens") {
        return jsonResponse(201, { token: "ghs_bot_header_token", expires_at: "2099-01-01T00:00:00.000Z" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const minter = createGitHubAppCredentialMinter({ fetchImpl: fetchMock as unknown as typeof fetch });

    const auth = await resolveGitHubAppAuthorization({
      minter,
      connection: connection({ methodConfig: { appId: "123456", installationId: "999" } }),
      grant: {
        id: "grant-1",
        credentialSecretRefs: [
          { secretId: "sec-1", configPath: "credentials.privateKey", versionSelector: "latest" },
        ],
      },
      readRef: async (ref) => {
        expect(ref.secretId).toBe("sec-1");
        return TEST_PEM;
      },
    });
    expect(auth.token).toBe("ghs_bot_header_token");
    expect(auth.headers).toEqual({ Authorization: "Bearer ghs_bot_header_token" });
    expect(auth.installationId).toBe("999");
  });

  it("invalidates cached tokens immediately when appId or privateKey changes and evicts on failed forceRefresh", async () => {
    let tokenSeq = 0;
    let shouldFail = false;
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (shouldFail) {
        return jsonResponse(401, { message: "Bad credentials" });
      }
      if (String(url) === "https://api.github.com/app/installations/999/access_tokens") {
        tokenSeq += 1;
        return jsonResponse(201, {
          token: `ghs_rotated_${tokenSeq}`,
          expires_at: "2099-01-01T00:00:00.000Z",
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const minter = createGitHubAppCredentialMinter({ fetchImpl: fetchMock as unknown as typeof fetch });

    const first = await minter.mintInstallationToken({
      cacheKey: "c1:conn1:g1",
      appId: "111",
      privateKey: TEST_PEM,
      installationId: "999",
    });
    expect(first.token).toBe("ghs_rotated_1");

    // Different appId on the same cacheKey must not reuse the old bot's token
    const newApp = await minter.mintInstallationToken({
      cacheKey: "c1:conn1:g1",
      appId: "222",
      privateKey: TEST_PEM,
      installationId: "999",
    });
    expect(newApp.token).toBe("ghs_rotated_2");

    // Rotated private key on the same cacheKey + appId must not reuse the old token
    const rotatedKey = await minter.mintInstallationToken({
      cacheKey: "c1:conn1:g1",
      appId: "222",
      privateKey: TEST_PEM_ROTATED,
      installationId: "999",
    });
    expect(rotatedKey.token).toBe("ghs_rotated_3");

    // A failed forceRefresh must evict the previously cached entry so subsequent calls don't serve stale tokens
    shouldFail = true;
    await expect(
      minter.mintInstallationToken({
        cacheKey: "c1:conn1:g1",
        appId: "222",
        privateKey: TEST_PEM_ROTATED,
        installationId: "999",
        forceRefresh: true,
      }),
    ).rejects.toMatchObject({ code: "github_app_token_denied", status: 403 });

    shouldFail = false;
    const afterFailure = await minter.mintInstallationToken({
      cacheKey: "c1:conn1:g1",
      appId: "222",
      privateKey: TEST_PEM_ROTATED,
      installationId: "999",
    });
    expect(afterFailure.token).toBe("ghs_rotated_4");
  });

  it("fetches GitHub App and installation metadata and validates returned settings URLs", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target === "https://api.github.com/app") {
        return jsonResponse(200, {
          id: 6343789,
          slug: "paperclip-support-bot",
          owner: { login: "paperclipai", type: "Organization" },
        });
      }
      if (target === "https://api.github.com/app/installations/196060544") {
        return jsonResponse(200, {
          id: 196060544,
          app_slug: "paperclip-support-bot",
          html_url: "https://github.com/organizations/paperclipai/settings/installations/196060544",
          account: { login: "paperclipai", type: "Organization" },
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    });

    const metadata = await fetchGitHubAppMetadata({
      appId: "6343789",
      privateKey: TEST_PEM,
      installationId: "196060544",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(metadata).toEqual({
      appId: "6343789",
      appSlug: "paperclip-support-bot",
      appOwnerLogin: "paperclipai",
      appOwnerType: "organization",
      appSettingsUrl: "https://github.com/organizations/paperclipai/settings/apps/paperclip-support-bot",
      installationId: "196060544",
      installationAccountLogin: "paperclipai",
      installationAccountType: "organization",
      installationSettingsUrl: "https://github.com/organizations/paperclipai/settings/installations/196060544",
      fetchedAt: expect.any(String),
    });
  });

  it("auto-resolves a single installation and ignores untrusted html_url values", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target === "https://api.github.com/app") {
        return jsonResponse(200, {
          slug: "solo-bot",
          owner: { login: "alice", type: "User" },
        });
      }
      if (target === "https://api.github.com/app/installations?per_page=2") {
        return jsonResponse(200, [
          {
            id: 555666,
            html_url: "https://evil.example/settings/installations/555666",
            account: { login: "alice", type: "User" },
          },
        ]);
      }
      throw new Error(`Unexpected fetch: ${target}`);
    });

    const metadata = await fetchGitHubAppMetadata({
      appId: "12345",
      privateKey: TEST_PEM,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(metadata).toEqual({
      appId: "12345",
      appSlug: "solo-bot",
      appOwnerLogin: "alice",
      appOwnerType: "personal",
      appSettingsUrl: "https://github.com/settings/apps/solo-bot",
      installationId: "555666",
      installationAccountLogin: "alice",
      installationAccountType: "personal",
      installationSettingsUrl: "https://github.com/settings/installations/555666",
      fetchedAt: expect.any(String),
    });
  });

  it("returns null gracefully when GitHub metadata endpoints fail for both unpinned and pinned connections", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(503, { message: "unavailable" }));
    const unpinned = await fetchGitHubAppMetadata({
      appId: "12345",
      privateKey: TEST_PEM,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(unpinned).toBeNull();

    const pinned = await fetchGitHubAppMetadata({
      appId: "6343789",
      privateKey: TEST_PEM,
      installationId: "196060544",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(pinned).toBeNull();
  });

  it("preserves existing cached fields across partial metadata endpoint failures and enforces TTL", async () => {
    const fetchedAtMs = Date.parse("2027-01-02T12:00:00.000Z");
    const existing = {
      appId: "6343789",
      appSlug: "paperclip-support-bot",
      appOwnerLogin: "paperclipai",
      appOwnerType: "organization" as const,
      appSettingsUrl: "https://github.com/organizations/paperclipai/settings/apps/paperclip-support-bot",
      installationId: "196060544",
      installationAccountLogin: "paperclipai",
      installationAccountType: "organization" as const,
      installationSettingsUrl: "https://github.com/organizations/paperclipai/settings/installations/196060544",
      fetchedAt: new Date(fetchedAtMs).toISOString(),
    };

    // Installation endpoint fails, /app succeeds
    const installFailFetch = vi.fn(async (url: string | URL) => {
      if (String(url) === "https://api.github.com/app") {
        return jsonResponse(200, {
          slug: "paperclip-support-bot-v2",
          owner: { login: "paperclipai", type: "Organization" },
        });
      }
      return jsonResponse(503, { message: "unavailable" });
    });

    const partialFromApp = await fetchGitHubAppMetadata({
      appId: "6343789",
      privateKey: TEST_PEM,
      installationId: "196060544",
      now: () => fetchedAtMs + 60_000,
      fetchImpl: installFailFetch as unknown as typeof fetch,
    });
    expect(partialFromApp).toEqual({
      appId: "6343789",
      appSlug: "paperclip-support-bot-v2",
      appOwnerLogin: "paperclipai",
      appOwnerType: "organization",
      appSettingsUrl: "https://github.com/organizations/paperclipai/settings/apps/paperclip-support-bot-v2",
      fetchedAt: new Date(fetchedAtMs + 60_000).toISOString(),
    });

    const merged = mergeGitHubAppMetadata(existing, partialFromApp!, {
      appId: "6343789",
      installationId: "196060544",
    });
    expect(merged).toEqual({
      ...existing,
      appSlug: "paperclip-support-bot-v2",
      appSettingsUrl: "https://github.com/organizations/paperclipai/settings/apps/paperclip-support-bot-v2",
      fetchedAt: new Date(fetchedAtMs + 60_000).toISOString(),
    });

    // Existing cache for a different appId is replaced, not merged
    const replaced = mergeGitHubAppMetadata(
      { ...existing, appId: "111111" },
      partialFromApp!,
      { appId: "6343789", installationId: "196060544" },
    );
    expect(replaced).toEqual(partialFromApp);

    expect(
      hasFreshGitHubAppMetadata(
        { githubApp: existing },
        { appId: "6343789", installationId: "196060544" },
        fetchedAtMs + 1000,
      ),
    ).toBe(true);
    expect(
      hasFreshGitHubAppMetadata(
        { githubApp: existing },
        { appId: "6343789", installationId: "196060544" },
        fetchedAtMs + GITHUB_APP_METADATA_TTL_MS,
      ),
    ).toBe(false);
    expect(
      hasFreshGitHubAppMetadata(
        { githubApp: { ...existing, fetchedAt: undefined } },
        { appId: "6343789", installationId: "196060544" },
        fetchedAtMs + 1000,
      ),
    ).toBe(false);
    expect(
      hasFreshGitHubAppMetadata(
        { githubApp: existing },
        { appId: "9999999", installationId: "196060544" },
        fetchedAtMs + 1000,
      ),
    ).toBe(false);
    expect(
      hasFreshGitHubAppMetadata(
        { githubApp: existing },
        { appId: "6343789", installationId: "888888" },
        fetchedAtMs + 1000,
      ),
    ).toBe(false);
  });
});
