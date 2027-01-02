import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../../__tests__/helpers/embedded-postgres.js";
import { toolAccessService } from "../../tool-access.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const { privateKey: TEST_PEM } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

describeEmbeddedPostgres("connectApp GitHub App under existing GitHub application", () => {
  let db!: ReturnType<typeof createDb>;
  let cleanup: (() => Promise<void>) | undefined;
  let companyId!: string;
  let agentId!: string;
  let applicationId!: string;
  let archivedOAuthConnectionId!: string;

  beforeAll(async () => {
    const tempDb = await startEmbeddedPostgresTestDatabase("paperclip-gh-app-connect-");
    cleanup = tempDb.cleanup;
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    applicationId = randomUUID();
    archivedOAuthConnectionId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "GitHub App Connect Co",
      issuePrefix: "GHC",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: "owner-user",
      name: "Owner",
      email: "owner@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "owner-user",
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Plain Support",
      role: "support",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: `github-${applicationId}`,
      name: "GitHub",
      type: "mcp_http",
      status: "active",
      metadata: { sourceTemplateKey: "github" },
    });
    await db.insert(toolConnections).values({
      id: archivedOAuthConnectionId,
      companyId,
      applicationId,
      name: "GitHub (5)",
      uid: `github/${archivedOAuthConnectionId}`,
      transport: "mcp_remote",
      authKind: "oauth",
      credentialPolicy: "per_user",
      status: "archived",
      enabled: false,
      healthStatus: "ok",
      config: {
        sourceTemplateKey: "github",
        connectionMethodKey: "managed",
      },
      transportConfig: { sourceTemplateKey: "github" },
    });
  }, 20_000);

  afterAll(async () => {
    await cleanup?.();
  });

  it("creates a new dedicated agent GitHub App connection instead of reviving an archived personal OAuth row", async () => {
    const handleMcpFetch = async (url: string | URL | Request, init?: RequestInit) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (target === "https://api.github.com/app/installations/196060544/access_tokens") {
        return new Response(
          JSON.stringify({ token: "ghs_test_connect_token", expires_at: "2099-01-01T00:00:00.000Z" }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://api.github.com/app") {
        return new Response(
          JSON.stringify({
            id: 6343789,
            slug: "paperclip-support-bot",
            owner: { login: "paperclipai", type: "Organization" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://api.github.com/app/installations/196060544") {
        return new Response(
          JSON.stringify({
            id: 196060544,
            app_slug: "paperclip-support-bot",
            html_url: "https://github.com/organizations/paperclipai/settings/installations/196060544",
            account: { login: "paperclipai", type: "Organization" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://api.githubcopilot.com/mcp/") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id ?? 1,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "github-mcp", version: "1.0.0" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id ?? 2,
              result: {
                tools: [
                  {
                    name: "get_me",
                    description: "Get authenticated bot details",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(handleMcpFetch);

    try {
      const result = await toolAccessService(db, {
        remoteHttpRequest: (url, init) => handleMcpFetch(url, init),
      }).connectGalleryApp(
        companyId,
        {
          applicationId,
          galleryKey: "github",
          connectionMethodKey: "github-app",
          name: "Paperclip Support Bot",
          grantKind: "agent",
          subjectAgentId: agentId,
          configValues: {
            appId: "6343789",
            installationId: "196060544",
          },
          credentialValues: {
            "credentials.privateKey": TEST_PEM,
          },
        },
        {
          actorType: "user",
          actorId: "owner-user",
          actorSource: "session",
        },
      );

      expect(result.connection.id).not.toBe(archivedOAuthConnectionId);
      expect(result.connection.authKind).toBe("api_key");
      expect(result.connection.credentialPolicy).toBe("per_agent");
      expect(result.connection.healthStatus).toBe("ok");
      expect(result.connection.config?.githubApp).toEqual({
        appSlug: "paperclip-support-bot",
        appOwnerLogin: "paperclipai",
        appOwnerType: "organization",
        appSettingsUrl: "https://github.com/organizations/paperclipai/settings/apps/paperclip-support-bot",
        installationId: "196060544",
        installationAccountLogin: "paperclipai",
        installationAccountType: "organization",
        installationSettingsUrl: "https://github.com/organizations/paperclipai/settings/installations/196060544",
      });
      expect(result.actions.readOnly.length + result.actions.canMakeChanges.length).toBeGreaterThan(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
