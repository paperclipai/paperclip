import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  connectionGrantMembers,
  connectionGrants,
  createDb,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../../__tests__/helpers/embedded-postgres.js";
import type { RunIdentityContext } from "../../run-identity.js";
import { secretService } from "../../secrets.js";
import { createGitHubAppCredentialMinter } from "./app-credentials.js";
import { resolveAuthorizedGitHubAppCredentials } from "./app-operation-credentials.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const { privateKey: TEST_PEM } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

function normalizeGitHubUrl(remoteUrl: string): string | null {
  try {
    const parsed = new URL(remoteUrl);
    if (parsed.hostname.toLowerCase() !== "github.com") return null;
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (parts.length !== 2) return null;
    return `https://github.com/${parts[0]!.toLowerCase()}/${parts[1]!.replace(/\.git$/i, "").toLowerCase()}`;
  } catch {
    return null;
  }
}

function makeMinter() {
  const fetchMock = vi.fn(async (url: string | URL) => {
    if (String(url) === "https://api.github.com/app/installations/777/access_tokens") {
      return new Response(
        JSON.stringify({ token: "ghs_org_audience_token", expires_at: "2099-01-01T00:00:00.000Z" }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  return createGitHubAppCredentialMinter({ fetchImpl: fetchMock as unknown as typeof fetch });
}

describeEmbeddedPostgres("resolveAuthorizedGitHubAppCredentials", () => {
  let db!: ReturnType<typeof createDb>;
  let cleanup: (() => Promise<void>) | undefined;
  let companyId!: string;
  let agentId!: string;
  let applicationId!: string;
  let pemSecretId!: string;

  beforeAll(async () => {
    const tempDb = await startEmbeddedPostgresTestDatabase("paperclip-gh-app-op-creds-");
    cleanup = tempDb.cleanup;
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    applicationId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "GitHub App Audience Co",
      issuePrefix: "GHA",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Bot Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(authUsers).values([
      { id: "member-allowed", name: "Allowed Member", email: "allowed@example.test", createdAt: new Date(), updatedAt: new Date() },
      { id: "member-outside", name: "Outside Member", email: "outside@example.test", createdAt: new Date(), updatedAt: new Date() },
      { id: "viewer-user", name: "Viewer User", email: "viewer@example.test", createdAt: new Date(), updatedAt: new Date() },
    ]);
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: "member-allowed", status: "active", membershipRole: "member" },
      { companyId, principalType: "user", principalId: "member-outside", status: "active", membershipRole: "member" },
      { companyId, principalType: "user", principalId: "viewer-user", status: "active", membershipRole: "viewer" },
    ]);
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: `github-${applicationId}`,
      name: "GitHub",
      type: "mcp_http",
      status: "active",
      metadata: { sourceTemplateKey: "github" },
    });

    const secrets = secretService(db);
    const created = await secrets.create(
      companyId,
      { name: "github-app-pem", provider: "local_encrypted", value: TEST_PEM },
      { userId: "member-allowed", agentId: null },
    );
    pemSecretId = created.id;
  }, 20_000);

  afterAll(async () => {
    await cleanup?.();
  });

  function makeContext(overrides: Partial<RunIdentityContext>): RunIdentityContext {
    return {
      id: randomUUID(),
      companyId,
      runId: randomUUID(),
      revision: 1,
      status: "accepted",
      cause: "user_action",
      responsibleUserId: "member-allowed",
      ...overrides,
    } as RunIdentityContext;
  }

  it("enforces active non-viewer membership and connectionGrantMembers audience on shared organization grants", async () => {
    const connectionId = randomUUID();
    const grantId = randomUUID();

    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Shared GitHub App",
      uid: `github/${connectionId}`,
      transport: "mcp_remote",
      authKind: "api_key",
      credentialPolicy: "shared",
      enabled: true,
      status: "active",
      healthStatus: "ok",
      config: {
        sourceTemplateKey: "github",
        connectionMethodKey: "github-app",
        methodConfig: { appId: "123456", installationId: "777" },
      },
      transportConfig: { sourceTemplateKey: "github" },
      credentialSecretRefs: [
        { secretId: pemSecretId, configPath: "credentials.privateKey", versionSelector: "latest" },
      ],
    });
    await db.insert(toolConnectionInstalls).values({
      companyId,
      connectionId,
      targetType: "company",
      targetId: companyId,
    });
    await db.insert(connectionGrants).values({
      id: grantId,
      companyId,
      connectionId,
      kind: "organization",
      status: "active",
      isDefault: true,
      credentialSecretRefs: [
        { secretId: pemSecretId, configPath: "credentials.privateKey", versionSelector: "latest" },
      ],
    });
    await db.insert(connectionGrantMembers).values([
      { companyId, grantId, subjectType: "user", subjectId: "member-allowed" },
      { companyId, grantId, subjectType: "user", subjectId: "viewer-user" },
    ]);

    const run = {
      id: randomUUID(),
      companyId,
      agentId,
      nativeIssueId: null,
      contextSnapshot: null,
    };
    const minter = makeMinter();

    // 1. Active non-viewer member in audience -> allowed
    const allowed = await resolveAuthorizedGitHubAppCredentials(
      db,
      run,
      makeContext({ cause: "user_action", responsibleUserId: "member-allowed" }),
      normalizeGitHubUrl,
      "https://github.com/paperclipai/paperclip",
      { minter },
    );
    expect(allowed).toMatchObject({
      status: "available",
      connectionId,
      grantId,
      source: "dedicated",
      token: "ghs_org_audience_token",
    });

    // 2. Active member NOT in audience -> denied
    const outside = await resolveAuthorizedGitHubAppCredentials(
      db,
      run,
      makeContext({ cause: "user_action", responsibleUserId: "member-outside" }),
      normalizeGitHubUrl,
      "https://github.com/paperclipai/paperclip",
      { minter },
    );
    expect(outside).toEqual({
      status: "unavailable",
      source: "dedicated",
      reason: "The responsible user is not in this GitHub App grant's audience",
    });

    // 3. Viewer member even if listed in audience -> denied
    const viewer = await resolveAuthorizedGitHubAppCredentials(
      db,
      run,
      makeContext({ cause: "user_action", responsibleUserId: "viewer-user" }),
      normalizeGitHubUrl,
      "https://github.com/paperclipai/paperclip",
      { minter },
    );
    expect(viewer).toEqual({
      status: "unavailable",
      source: "dedicated",
      reason: "The responsible user is not in this GitHub App grant's audience",
    });

    // 4. Ownerless company_default run on audience-scoped organization grant -> denied
    const ownerless = await resolveAuthorizedGitHubAppCredentials(
      db,
      run,
      makeContext({ cause: "company_default", responsibleUserId: null }),
      normalizeGitHubUrl,
      "https://github.com/paperclipai/paperclip",
      { minter },
    );
    expect(ownerless).toEqual({
      status: "unavailable",
      source: "dedicated",
      reason: "The responsible user is not in this GitHub App grant's audience",
    });
  });
});
