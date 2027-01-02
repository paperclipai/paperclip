import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  companyMemberships,
  instanceSettings,
  toolConnectionInstalls,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { microsoftFoundryRoutes } from "../routes/microsoft-foundry.js";
import { EntraTokenCache, MicrosoftFoundryClient } from "../services/microsoft-foundry/index.js";

const logActivityMock = vi.fn();
const listConnectionsMock = vi.fn();
const resolveConnectionMock = vi.fn();

vi.mock("../services/activity-log.js", () => ({
  logActivity: (...args: unknown[]) => logActivityMock(...args),
}));

vi.mock("../services/microsoft-foundry/connection-resolver.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../services/microsoft-foundry/connection-resolver.js")
  >();
  return {
    ...actual,
    listCompanyMicrosoftFoundryConnections: (...args: unknown[]) =>
      listConnectionsMock(...args),
    resolveCompanyMicrosoftFoundryConnection: (...args: unknown[]) =>
      resolveConnectionMock(...args),
  };
});

const COMPANY_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const COMPANY_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONN_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const GRANT_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const AGENT_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const ISSUE_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const TENANT_ID = "11111111-1111-4111-8111-111111111111";
const CLIENT_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ENDPOINT =
  "https://contoso-ai.services.ai.azure.com/api/projects/prod-project";

function createRouteGuardDb(
  actor: Express.Request["actor"],
  options: { enableAzureFoundry?: boolean } = {},
): Db {
  const enableAzureFoundry = options.enableAzureFoundry ?? true;
  const boardMemberships =
    actor.type === "board"
      ? (actor.memberships ?? [])
      : actor.type === "agent"
        ? (actor.onBehalfOfMemberships ?? [])
        : [];
  const userId =
    actor.type === "board"
      ? (actor.userId ?? "user-1")
      : actor.type === "agent"
        ? (actor.onBehalfOfUserId ?? "user-1")
        : "user-1";

  const withQueryChain = (rows: unknown[]) =>
    Object.assign(Promise.resolve(rows), {
      limit: async () => rows,
      orderBy: () =>
        Object.assign(Promise.resolve(rows), { limit: async () => rows }),
    });

  return {
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          if (table === companyMemberships) {
            const userMemberRows = boardMemberships.map((m) => ({
              companyId: m.companyId,
              principalType: "user",
              principalId: userId,
              membershipRole: m.membershipRole ?? "admin",
              status: m.status ?? "active",
            }));
            const agentMemberRows =
              actor.type === "agent" && actor.agentId && actor.companyId
                ? [
                    {
                      companyId: actor.companyId,
                      principalType: "agent",
                      principalId: actor.agentId,
                      membershipRole: "member",
                      status: "active",
                    },
                  ]
                : [];
            return withQueryChain([...userMemberRows, ...agentMemberRows]);
          }
          if (table === agents) {
            return withQueryChain(
              actor.type === "agent" && actor.agentId && actor.companyId
                ? [
                    {
                      id: actor.agentId,
                      companyId: actor.companyId,
                      status: "active",
                      role: "general",
                      permissions: {},
                      metadata: null,
                    },
                  ]
                : [],
            );
          }
          if (table === toolConnections) {
            return withQueryChain([
              {
                id: CONN_ID,
                uid: CONN_ID,
                companyId: COMPANY_A,
                connectionPurpose: "ai",
                credentialPolicy: "company_shared",
                createdByUserId: "user-1",
                config: { ai: { provider: "openai" } },
                transportConfig: {},
              },
            ]);
          }
          if (table === toolConnectionInstalls) {
            return withQueryChain([]);
          }
          if (table === instanceSettings) {
            return withQueryChain([
              {
                id: "inst-1",
                singletonKey: "default",
                general: {},
                experimental: { enableAzureFoundry },
                createdAt: new Date(0),
                updatedAt: new Date(0),
              },
            ]);
          }
          return withQueryChain([]);
        },
      }),
    }),
  } as unknown as Db;
}

function buildApp(
  actor: Express.Request["actor"],
  fetchImpl?: typeof fetch,
  options: { enableAzureFoundry?: boolean } = {},
) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use(
    "/api",
    microsoftFoundryRoutes(createRouteGuardDb(actor, options), {
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      tokenCache: new EntraTokenCache({ fetch: fetchImpl }),
    }),
  );
  app.use(errorHandler);
  return app;
}

function boardActor(
  companyIds: string[],
  role: "admin" | "member" | "viewer" = "admin",
): Express.Request["actor"] {
  return {
    type: "board",
    userId: "user-1",
    source: "session",
    isInstanceAdmin: false,
    companyIds,
    memberships: companyIds.map((companyId) => ({
      companyId,
      membershipRole: role,
      status: "active",
    })),
  };
}

function createFakeFoundryFetch() {
  return vi.fn<typeof fetch>(async (url) => {
    const urlStr = String(url);
    if (urlStr.startsWith("https://login.microsoftonline.com/")) {
      return Response.json({
        access_token: "entra-live-token",
        expires_in: 3600,
      });
    }
    if (urlStr.endsWith("/openai/v1/models")) {
      return Response.json({
        data: [{ id: "gpt-5.4", display_name: "GPT-5.4", owned_by: "openai" }],
      });
    }
    if (urlStr.includes("/agents?api-version=v1")) {
      return Response.json({
        data: [
          {
            name: "ops-responder",
            display_name: "Ops Responder",
            description: "Triages production alerts",
            versions: {
              latest: {
                version: "2",
                definition: {
                  kind: "hosted",
                  container_protocol_versions: [
                    { protocol: "responses", version: "v1" },
                  ],
                },
              },
            },
          },
        ],
      });
    }
    return new Response("not found", { status: 404 });
  });
}

describe("microsoftFoundryRoutes", () => {
  beforeEach(() => {
    logActivityMock.mockReset();
    listConnectionsMock.mockReset();
    resolveConnectionMock.mockReset();
  });

  it("lists redacted Microsoft Foundry connections for authorized company members and blocks unauthenticated/wrong-company actors", async () => {
    listConnectionsMock.mockResolvedValue([
      {
        id: CONN_ID,
        grantId: GRANT_ID,
        companyId: COMPANY_A,
        name: "Company Microsoft Foundry",
        ownership: "shared",
        status: "connected",
        projectEndpoint: PROJECT_ENDPOINT,
        accountName: "contoso-ai",
        projectName: "prod-project",
        openAiBaseUrl: "https://contoso-ai.services.ai.azure.com/openai/v1",
        portalUrl: "https://ai.azure.com/foundryProject/prod-project",
        authMode: "entra_service_principal",
        tenantId: TENANT_ID,
        clientId: CLIENT_ID,
        hasAcr: true,
        hasBlobStorage: false,
        hasByoAks: false,
        acrLoginServer: "contoso.azurecr.io",
        models: [{ id: "gpt-5.4" }],
      },
    ]);

    const app = buildApp(boardActor([COMPANY_A]));
    const okRes = await request(app).get(
      `/api/companies/${COMPANY_A}/microsoft-foundry/connections`,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers["cache-control"]).toBe("no-store");
    expect(okRes.body.connections).toHaveLength(1);
    expect(okRes.body.connections[0]).not.toHaveProperty("apiKey");
    expect(okRes.body.connections[0]).not.toHaveProperty("clientSecret");
    expect(JSON.stringify(okRes.body)).not.toContain("secret");

    const wrongCompanyRes = await request(app).get(
      `/api/companies/${COMPANY_B}/microsoft-foundry/connections`,
    );
    expect(wrongCompanyRes.status).toBe(403);

    const unauthApp = buildApp({ type: "none" });
    const unauthRes = await request(unauthApp).get(
      `/api/companies/${COMPANY_A}/microsoft-foundry/connections`,
    );
    expect(unauthRes.status).toBe(401);
  });

  it("preflights unsaved Entra SP credentials, logs activity without secrets, and rejects viewers and SSRF URLs", async () => {
    const fakeFetch = createFakeFoundryFetch();
    const app = buildApp(boardActor([COMPANY_A]), fakeFetch);

    const secret = "ultra-secret-entra-client-secret-999";
    const res = await request(app)
      .post(`/api/companies/${COMPANY_A}/microsoft-foundry/connections/preflight`)
      .send({
        config: {
          projectEndpoint: PROJECT_ENDPOINT,
          authMode: "entra_service_principal",
          tenantId: TENANT_ID,
          clientId: CLIENT_ID,
        },
        credential: secret,
      });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      accountName: "contoso-ai",
      projectName: "prod-project",
      openAiBaseUrl: "https://contoso-ai.services.ai.azure.com/openai/v1",
      models: [{ id: "gpt-5.4", label: "GPT-5.4", publisher: "openai" }],
      agents: [
        expect.objectContaining({
          name: "ops-responder",
          kind: "hosted",
          activeVersion: "2",
          protocols: ["responses"],
        }),
      ],
    });
    expect(JSON.stringify(res.body)).not.toContain(secret);
    expect(logActivityMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logActivityMock.mock.calls[0])).not.toContain(secret);
    expect(logActivityMock.mock.calls[0]?.[1]).toMatchObject({
      companyId: COMPANY_A,
      action: "microsoft_foundry.preflight_tested",
      entityId: "unsaved",
    });

    // Reject SSRF URL
    const ssrfRes = await request(app)
      .post(`/api/companies/${COMPANY_A}/microsoft-foundry/connections/preflight`)
      .send({
        config: {
          projectEndpoint: "http://169.254.169.254/api/projects/evil",
          authMode: "api_key",
        },
        credential: "key",
      });
    expect(ssrfRes.status).toBe(422);

    // Reject viewer role
    const viewerApp = buildApp(boardActor([COMPANY_A], "viewer"), fakeFetch);
    const viewerRes = await request(viewerApp)
      .post(`/api/companies/${COMPANY_A}/microsoft-foundry/connections/preflight`)
      .send({
        config: {
          projectEndpoint: PROJECT_ENDPOINT,
          authMode: "api_key",
        },
        credential: "key",
      });
    expect(viewerRes.status).toBe(403);
  });

  it("discovers live models and agents for a saved connection and enforces UUID and company boundaries", async () => {
    const fakeFetch = createFakeFoundryFetch();
    const client = new MicrosoftFoundryClient(
      {
        projectEndpoint: PROJECT_ENDPOINT,
        authMode: "entra_service_principal",
        tenantId: TENANT_ID,
        clientId: CLIENT_ID,
      },
      "saved-secret",
      { companyId: COMPANY_A, connectionId: CONN_ID },
      { fetch: fakeFetch, tokenCache: new EntraTokenCache({ fetch: fakeFetch }) },
    );

    resolveConnectionMock.mockResolvedValue({
      connectionId: CONN_ID,
      grantId: GRANT_ID,
      companyId: COMPANY_A,
      name: "Company Microsoft Foundry",
      config: client.config,
      parsedEndpoint: client.parsedEndpoint,
      client,
      getAccessToken: (scope?: string) => client.getAccessToken(scope),
    });

    const app = buildApp(boardActor([COMPANY_A]), fakeFetch);

    const modelsRes = await request(app).get(
      `/api/companies/${COMPANY_A}/microsoft-foundry/connections/${CONN_ID}/models`,
    );
    expect(modelsRes.status).toBe(200);
    expect(modelsRes.body).toMatchObject({
      connectionId: CONN_ID,
      openAiBaseUrl: "https://contoso-ai.services.ai.azure.com/openai/v1",
      models: [{ id: "gpt-5.4", label: "GPT-5.4", publisher: "openai" }],
    });

    const agentsRes = await request(app).get(
      `/api/companies/${COMPANY_A}/microsoft-foundry/connections/${CONN_ID}/agents`,
    );
    expect(agentsRes.status).toBe(200);
    expect(agentsRes.body).toMatchObject({
      connectionId: CONN_ID,
      portalUrl: "https://ai.azure.com/foundryProject/prod-project",
      agents: [
        expect.objectContaining({
          name: "ops-responder",
          kind: "hosted",
        }),
      ],
    });

    const badIdRes = await request(app).get(
      `/api/companies/${COMPANY_A}/microsoft-foundry/connections/not-a-uuid/agents`,
    );
    expect(badIdRes.status).toBe(422);

    const wrongCompanyRes = await request(app).get(
      `/api/companies/${COMPANY_B}/microsoft-foundry/connections/${CONN_ID}/models`,
    );
    expect(wrongCompanyRes.status).toBe(403);
  });

  it("rejects viewer members and skill_test / task_bridge scoped agent keys (403) across connections, models, agents, and preflight", async () => {
    const fakeFetch = createFakeFoundryFetch();

    const restrictedActors: Array<{
      label: string;
      actor: Express.Request["actor"];
    }> = [
      {
        label: "viewer board member",
        actor: boardActor([COMPANY_A], "viewer"),
      },
      {
        label: "skill_test agent key",
        actor: {
          type: "agent",
          agentId: AGENT_ID,
          companyId: COMPANY_A,
          source: "agent_key",
          keyId: "key-skill-test",
          keyScope: { kind: "skill_test", issueId: ISSUE_ID },
          onBehalfOfUserId: "user-1",
          onBehalfOfMemberships: [
            {
              companyId: COMPANY_A,
              membershipRole: "admin",
              status: "active",
            },
          ],
        },
      },
      {
        label: "task_bridge agent key",
        actor: {
          type: "agent",
          agentId: AGENT_ID,
          companyId: COMPANY_A,
          source: "agent_key",
          keyId: "key-task-bridge",
          keyScope: {
            kind: "task_bridge",
            issueId: ISSUE_ID,
            allowedAgentIds: [AGENT_ID],
          } as never,
          onBehalfOfUserId: "user-1",
          onBehalfOfMemberships: [
            {
              companyId: COMPANY_A,
              membershipRole: "admin",
              status: "active",
            },
          ],
        },
      },
    ];

    for (const { actor } of restrictedActors) {
      const app = buildApp(actor, fakeFetch);

      const listRes = await request(app).get(
        `/api/companies/${COMPANY_A}/microsoft-foundry/connections`,
      );
      expect(listRes.status).toBe(403);

      const modelsRes = await request(app).get(
        `/api/companies/${COMPANY_A}/microsoft-foundry/connections/${CONN_ID}/models`,
      );
      expect(modelsRes.status).toBe(403);

      const agentsRes = await request(app).get(
        `/api/companies/${COMPANY_A}/microsoft-foundry/connections/${CONN_ID}/agents`,
      );
      expect(agentsRes.status).toBe(403);

      const preflightRes = await request(app)
        .post(
          `/api/companies/${COMPANY_A}/microsoft-foundry/connections/preflight`,
        )
        .send({
          config: {
            projectEndpoint: PROJECT_ENDPOINT,
            authMode: "api_key",
          },
          credential: "key",
        });
      expect(preflightRes.status).toBe(403);
    }

    expect(listConnectionsMock).not.toHaveBeenCalled();
    expect(resolveConnectionMock).not.toHaveBeenCalled();
  });

  it("rejects all Microsoft Foundry routes with 422 microsoft_foundry_disabled when enableAzureFoundry is false", async () => {
    const fakeFetch = vi.fn() as unknown as typeof fetch;
    const app = buildApp(boardActor([COMPANY_A], "admin"), fakeFetch, {
      enableAzureFoundry: false,
    });

    const listRes = await request(app).get(
      `/api/companies/${COMPANY_A}/microsoft-foundry/connections`,
    );
    expect(listRes.status).toBe(422);
    expect(listRes.body.details?.code ?? listRes.body.code).toBe(
      "microsoft_foundry_disabled",
    );

    const modelsRes = await request(app).get(
      `/api/companies/${COMPANY_A}/microsoft-foundry/connections/${CONN_ID}/models`,
    );
    expect(modelsRes.status).toBe(422);

    const agentsRes = await request(app).get(
      `/api/companies/${COMPANY_A}/microsoft-foundry/connections/${CONN_ID}/agents`,
    );
    expect(agentsRes.status).toBe(422);

    const preflightRes = await request(app)
      .post(`/api/companies/${COMPANY_A}/microsoft-foundry/connections/preflight`)
      .send({
        config: {
          projectEndpoint: PROJECT_ENDPOINT,
          authMode: "api_key",
        },
        credential: "key",
      });
    expect(preflightRes.status).toBe(422);

    expect(listConnectionsMock).not.toHaveBeenCalled();
    expect(resolveConnectionMock).not.toHaveBeenCalled();
    expect(fakeFetch).not.toHaveBeenCalled();
  });
});
