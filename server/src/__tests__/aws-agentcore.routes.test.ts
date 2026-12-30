import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  companyMemberships,
  connectionGrantMembers,
  connectionGrants,
  heartbeatRuns,
  instanceSettings,
  teamMembers,
  toolConnectionInstalls,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  isAwsAgentCoreRuntimeAgentConfig,
  isProviderApiPlacementAgent,
} from "@paperclipai/shared";
import { forbidden } from "../errors.js";
import { errorHandler } from "../middleware/error-handler.js";
import { awsAgentCoreRoutes } from "../routes/aws-agentcore.js";
import { foundryMcpRoutes } from "../routes/foundry-mcp.js";
import {
  clearAllFoundryRunMcpTokensForTest,
  mintFoundryRunMcpToken,
} from "../services/native-runtime/foundry-mcp-service.js";
import { prepareAwsAgentCoreRuntime } from "../services/native-runtime/aws-agentcore-runtime.js";
import { buildAwsAgentCoreRuntimeNativeProviderInput } from "../services/native-runtime/aws-agentcore-runtime-profile.js";
import { resolvePaperclipRunnerProviderProfile } from "../services/native-runtime/provider-profile.js";
import { signAwsBedrockProxyClaims } from "../services/aws-agentcore/index.js";

const logActivityMock = vi.fn();
const listConnectionsMock = vi.fn();
const authorizeConnectionMock = vi.fn();
const resolveConnectionMock = vi.fn();

vi.mock("../services/activity-log.js", () => ({
  logActivity: (...args: unknown[]) => logActivityMock(...args),
}));

vi.mock("../services/aws-agentcore/connection-resolver.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../services/aws-agentcore/connection-resolver.js")
  >();
  return {
    ...actual,
    listCompanyAwsAgentCoreConnections: (...args: unknown[]) =>
      listConnectionsMock(...args),
    authorizeCompanyAwsAgentCoreConnection: (...args: unknown[]) =>
      authorizeConnectionMock(...args),
    resolveCompanyAwsAgentCoreConnection: (...args: unknown[]) =>
      resolveConnectionMock(...args),
  };
});

const signConnectionTokenMock = vi.fn(
  async ({ connectionId }: { connectionId: string }) => ({
    token: `jwt-for-${connectionId}`,
    expiresAt: "2099-01-01T00:00:00.000Z",
    issuer:
      "https://paperclip.example.com/oidc/companies/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  }),
);

vi.mock("../services/workload-identity.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../services/workload-identity.js")
  >();
  return {
    ...actual,
    workloadIdentityIssuerOrigin: () => ({
      available: true,
      origin: "https://paperclip.example.com",
    }),
    workloadIdentityIssuer: (origin: string, companyId: string) =>
      `${origin}/oidc/companies/${companyId}`,
    workloadIdentityService: () => ({
      ensureActiveKey: vi.fn(async () => undefined),
      signConnectionToken: signConnectionTokenMock,
    }),
  };
});

const COMPANY_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const COMPANY_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONN_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AGENT_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const RUNTIME_ARN =
  "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/strands_agent-abc123";

  function createRouteGuardDb(
  actor: Express.Request["actor"],
  options: {
    enableAwsAgentcore?: boolean;
    runStatus?: string;
    hasExistingConnection?: boolean;
    agentConnectionId?: string;
  } = {},
): Db {
  const enableAwsAgentcore = options.enableAwsAgentcore ?? true;
  const runStatus = options.runStatus ?? "running";
  const hasExistingConnection = options.hasExistingConnection ?? true;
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
        innerJoin: () => ({
          where: () => ({
            limit: async () => [
              {
                id: "11111111-1111-4111-8111-111111111111",
                companyId: COMPANY_A,
                agentId: AGENT_ID,
                status: runStatus,
                responsibleUserId: userId,
                agentStatus: "active",
                adapterConfig: {
                  provider: "aws_agentcore",
                  agentCoreMode: "runtime",
                  connectionId: options.agentConnectionId ?? CONN_ID,
                  runtimeArn: RUNTIME_ARN,
                  agentCoreAgentName: "strands_agent",
                  agentCoreProtocol: "invocations",
                },
              },
            ],
          }),
        }),
        where: () => {
          if (table === companyMemberships) {
            return withQueryChain(
              boardMemberships.map((m) => ({
                companyId: m.companyId,
                principalType: "user",
                principalId: userId,
                membershipRole: m.membershipRole ?? "admin",
                status: m.status ?? "active",
              })),
            );
          }
          if (table === toolConnections) {
            if (!hasExistingConnection) {
              return withQueryChain([]);
            }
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
            if (table === heartbeatRuns) {
              return withQueryChain([
                {
                  id: "11111111-1111-4111-8111-111111111111",
                  companyId: COMPANY_A,
                  agentId: AGENT_ID,
                  status: runStatus,
                  responsibleUserId: userId,
                },
              ]);
            }
          if (table === instanceSettings) {
            return withQueryChain([
              {
                id: "inst-1",
                singletonKey: "default",
                general: {},
                experimental: { enableAwsAgentcore },
                createdAt: new Date(0),
                updatedAt: new Date(0),
              },
            ]);
          }
          if (table === agents) {
            return withQueryChain([
              {
                id: AGENT_ID,
                companyId: COMPANY_A,
                status: "active",
                role: "engineer",
                permissions: {},
                metadata: null,
                adapterConfig: {
                  provider: "aws_agentcore",
                  agentCoreMode: "runtime",
                  connectionId: options.agentConnectionId ?? CONN_ID,
                  runtimeArn: RUNTIME_ARN,
                  agentCoreAgentName: "strands_agent",
                  agentCoreProtocol: "invocations",
                },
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
  options: {
    enableAwsAgentcore?: boolean;
    hasExistingConnection?: boolean;
    agentConnectionId?: string;
    fetch?: typeof fetch;
  } = {},
) {
  const db = createRouteGuardDb(actor, options);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", awsAgentCoreRoutes(db, { fetch: options.fetch }));
  app.use(foundryMcpRoutes(db));
  app.use(errorHandler);
  return { app, db };
}

const adminActor: Express.Request["actor"] = {
  type: "board",
  userId: "user-1",
  source: "session",
  companyIds: [COMPANY_A],
  memberships: [
    { companyId: COMPANY_A, membershipRole: "admin", status: "active" },
  ],
};

const viewerActor: Express.Request["actor"] = {
  type: "board",
  userId: "user-viewer",
  source: "session",
  companyIds: [COMPANY_A],
  memberships: [
    { companyId: COMPANY_A, membershipRole: "viewer", status: "active" },
  ],
};

describe("AWS Bedrock & AgentCore routes, experimental gates, ProviderApiPlacement, and STS refresh separation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAllFoundryRunMcpTokensForTest();
  });

  afterEach(() => {
    clearAllFoundryRunMcpTokensForTest();
  });

  it("returns 422 aws_agentcore_disabled across all routes when enableAwsAgentcore is false", async () => {
    const { app } = buildApp(adminActor, { enableAwsAgentcore: false });

    const listRes = await request(app).get(
      `/api/companies/${COMPANY_A}/aws-agentcore/connections`,
    );
    expect(listRes.status).toBe(422);
    expect(listRes.body.code).toBe("aws_agentcore_disabled");

    const setupRes = await request(app)
      .post(`/api/companies/${COMPANY_A}/aws-agentcore/connections/role-setup`)
      .send({ connectionId: CONN_ID, region: "us-east-1" });
    expect(setupRes.status).toBe(422);
    expect(setupRes.body.code).toBe("aws_agentcore_disabled");

    const preflightRes = await request(app)
      .post(`/api/companies/${COMPANY_A}/aws-agentcore/connections/preflight`)
      .send({
        config: {
          region: "us-east-1",
          authMode: "iam_role_oidc",
          roleArn: "arn:aws:iam::123456789012:role/paperclip-role",
        },
        connectionId: CONN_ID,
      });
    expect(preflightRes.status).toBe(422);
    expect(preflightRes.body.code).toBe("aws_agentcore_disabled");
  });

  it("allows pre-allocated connectionId on /role-setup when the connection does not exist yet, while rejecting unsaved connectionId on saved-only preflight", async () => {
    const preallocatedId = randomUUID();
    const { app } = buildApp(adminActor, {
      enableAwsAgentcore: true,
      hasExistingConnection: false,
    });

    const setupRes = await request(app)
      .post(`/api/companies/${COMPANY_A}/aws-agentcore/connections/role-setup`)
      .send({
        connectionId: preallocatedId,
        region: "us-east-1",
        s3Bucket: "acme-byoc-snapshots",
      });
    expect(setupRes.status).toBe(200);
    expect(setupRes.body.connectionId).toBe(preallocatedId);
    expect(setupRes.body.subject).toBe(`connection:${preallocatedId}`);

    const savedOnlyPreflight = await request(app)
      .post(`/api/companies/${COMPANY_A}/aws-agentcore/connections/preflight`)
      .send({ connectionId: preallocatedId });
    expect(savedOnlyPreflight.status).toBe(404);
  });

  it("enforces company access and blocks viewers with 403", async () => {
    const { app: viewerApp } = buildApp(viewerActor, {
      enableAwsAgentcore: true,
    });
    const viewerRes = await request(viewerApp).get(
      `/api/companies/${COMPANY_A}/aws-agentcore/connections`,
    );
    expect(viewerRes.status).toBe(403);

    const { app: adminApp } = buildApp(adminActor, {
      enableAwsAgentcore: true,
    });
    const crossCompanyRes = await request(adminApp).get(
      `/api/companies/${COMPANY_B}/aws-agentcore/connections`,
    );
    expect(crossCompanyRes.status).toBe(403);
  });

  it("generates Workload Identity OIDC CloudFormation role setup bound to connection:<connectionId>", async () => {
    const { app } = buildApp(adminActor, {
      enableAwsAgentcore: true,
      hasExistingConnection: false,
    });
    const preallocatedId = randomUUID();
    const res = await request(app)
      .post(`/api/companies/${COMPANY_A}/aws-agentcore/connections/role-setup`)
      .send({
        connectionId: preallocatedId,
        region: "us-east-1",
        s3Bucket: "acme-paperclip-sandboxes",
      });

    expect(res.status).toBe(200);
    expect(res.body.connectionId).toBe(preallocatedId);
    expect(res.body.subject).toBe(`connection:${preallocatedId}`);
    expect(res.body.cloudFormationTemplate).toContain(
      `connection:${preallocatedId}`,
    );
    expect(res.body.agentSetupPrompt).toContain(preallocatedId);
  });

  it("blocks config preflight from assuming an existing connection's OIDC role without grant authorization", async () => {
    const fetchMock = vi.fn();
    authorizeConnectionMock.mockRejectedValueOnce(
      forbidden(
        "This AWS Bedrock & AgentCore connection is not shared with the acting user.",
      ),
    );
    const { app } = buildApp(adminActor, {
      enableAwsAgentcore: true,
      hasExistingConnection: true,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const denied = await request(app)
      .post(`/api/companies/${COMPANY_A}/aws-agentcore/connections/preflight`)
      .send({
        connectionId: CONN_ID,
        config: {
          region: "us-east-1",
          authMode: "iam_role_oidc",
          roleArn: "arn:aws:iam::123456789012:role/victim-role",
        },
      });

    expect(denied.status).toBe(403);
    expect(authorizeConnectionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId: COMPANY_A,
        connectionId: CONN_ID,
        userId: "user-1",
        allowInactiveForConfiguration: true,
      }),
    );
    expect(signConnectionTokenMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("distinguishes C2 hired AgentCore Runtime (ProviderApiPlacement) from C1 InvokeHarness profiles", () => {
    const c2Config = {
      provider: "aws_agentcore",
      agentCoreMode: "runtime",
      connectionId: CONN_ID,
      runtimeArn: RUNTIME_ARN,
      agentCoreAgentName: "strands_agent",
      agentCoreProtocol: "invocations",
      enablePaperclipMcp: false, // server enforces true for invocations!
    };
    const c1Config = {
      provider: "aws_agentcore",
      agentCoreProfileId: "prof_123",
      model: "claude-sonnet-4-6",
    };

    expect(isAwsAgentCoreRuntimeAgentConfig(c2Config)).toBe(true);
    expect(isAwsAgentCoreRuntimeAgentConfig(c1Config)).toBe(false);

    expect(
      isProviderApiPlacementAgent({
        adapterType: "paperclip_runner",
        adapterConfig: c2Config,
      }),
    ).toBe(true);
    expect(
      isProviderApiPlacementAgent({
        adapterType: "paperclip_runner",
        adapterConfig: c1Config,
      }),
    ).toBe(false);

    const resolvedProfile = resolvePaperclipRunnerProviderProfile(c2Config);
    expect(resolvedProfile.provider).toBe("aws_agentcore");
    expect(resolvedProfile.backend).toBe("aws_agentcore_runtime_api");
    if (
      resolvedProfile.provider === "aws_agentcore" &&
      resolvedProfile.backend === "aws_agentcore_runtime_api"
    ) {
      // Server enforces always-on Paperclip MCP when protocol === "invocations"
      expect(resolvedProfile.enablePaperclipMcp).toBe(true);
      const nativeInput = buildAwsAgentCoreRuntimeNativeProviderInput(
        resolvedProfile,
        { id: CONN_ID, region: "us-east-1" },
        (_code, msg) => {
          throw new Error(msg);
        },
      );
      expect(nativeInput.provider).toBe("aws_agentcore");
      expect(nativeInput.awsAgentCoreRuntimeProfile.enablePaperclipMcp).toBe(true);
    }
  });

  it("separates MCP callback tokens from local runner STS refresh_aws_credentials tokens", async () => {
    const runId = "11111111-1111-4111-8111-111111111111";
    resolveConnectionMock.mockResolvedValue({
      connectionId: CONN_ID,
      grantId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      companyId: COMPANY_A,
      name: "Company AWS",
      ownership: "shared",
      config: {
        region: "us-east-1",
        authMode: "iam_role_oidc",
        roleArn: "arn:aws:iam::123456789012:role/paperclip-role",
      },
      getAwsCredentials: vi.fn(async () => ({
        accessKeyId: "ASIAREFRESHED1234567",
        secretAccessKey: "refreshed-secret",
        sessionToken: "refreshed-session-token",
        expiresAtMs: Date.now() + 3600_000,
      })),
    });

    const { app, db } = buildApp(adminActor, { enableAwsAgentcore: true });

    const prepared = await prepareAwsAgentCoreRuntime({
      db,
      environment: {},
      runnerPublicUrl: "https://paperclip.example.com",
      execution: {
        binding: {
          companyId: COMPANY_A,
          agentId: AGENT_ID,
          runId,
          issueId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
        },
        provider: {
          kind: "aws_agentcore",
          awsAgentCoreRuntimeProfile: {
            connectionId: CONN_ID,
            runtimeArn: RUNTIME_ARN,
            agentCoreAgentName: "strands_agent",
            protocol: "invocations",
            enablePaperclipMcp: true,
            maxEstimatedSessionCostUsd: 5,
          },
        },
      } as any,
    });

    const mcpToken = prepared.environment.PAPERCLIP_AGENTCORE_MCP_BEARER_TOKEN!;
    const refreshToken =
      prepared.environment.AWS_AGENTCORE_CREDENTIALS_REFRESH_BEARER!;
    expect(mcpToken).toBeTruthy();
    expect(refreshToken).toBeTruthy();
    expect(mcpToken).not.toBe(refreshToken);

    // Remote AgentCore container holding ONLY the `mcp` token MUST be rejected (401)
    // if it attempts `refresh_aws_credentials` (`token_refresh` purpose check)!
    const hijackAttempt = await request(app)
      .post(`/api/mcp/foundry-runs/${runId}`)
      .set("Authorization", `Bearer ${mcpToken}`)
      .set("x-paperclip-agentcore-action", "refresh_aws_credentials")
      .send({});
    expect(hijackAttempt.status).toBe(401);

    // Local runner holding the dedicated `token_refresh` token succeeds AND stays
    // pinned to the run's saved `CONN_ID` even if the agent's current adapterConfig
    // is edited mid-run to point at a different connection!
    const editedAgentConnId = "99999999-9999-4999-8999-999999999999";
    const { app: editedAgentApp } = buildApp(adminActor, {
      enableAwsAgentcore: true,
      agentConnectionId: editedAgentConnId,
    });
    resolveConnectionMock.mockClear();
    const legitimateRefresh = await request(editedAgentApp)
      .post(`/api/mcp/foundry-runs/${runId}`)
      .set("Authorization", `Bearer ${refreshToken}`)
      .set("x-paperclip-agentcore-action", "refresh_aws_credentials")
      .send({});
    expect(legitimateRefresh.status).toBe(200);
    expect(legitimateRefresh.body.accessKeyId).toBe("ASIAREFRESHED1234567");
    expect(legitimateRefresh.body.sessionToken).toBe("refreshed-session-token");
    expect(resolveConnectionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId: COMPANY_A,
        connectionId: CONN_ID,
      }),
    );

    // Revoking at run end invalidates both tokens immediately
    prepared.revoke();
    const afterRevoke = await request(app)
      .post(`/api/mcp/foundry-runs/${runId}`)
      .set("Authorization", `Bearer ${refreshToken}`)
      .set("x-paperclip-agentcore-action", "refresh_aws_credentials")
      .send({});
    expect(afterRevoke.status).toBe(401);
  });

  it("rejects starting an invocations runtime with enablePaperclipMcp=true when no public https:// callback URL is configured", async () => {
    const prevPublic = process.env.PAPERCLIP_PUBLIC_URL;
    const prevMcpBase = process.env.PAPERCLIP_FOUNDRY_MCP_PUBLIC_BASE_URL;
    const prevAllow = process.env.PAPERCLIP_ALLOW_LOOPBACK_AGENTCORE_ENDPOINT;
    try {
      delete process.env.PAPERCLIP_PUBLIC_URL;
      delete process.env.PAPERCLIP_FOUNDRY_MCP_PUBLIC_BASE_URL;
      delete process.env.PAPERCLIP_ALLOW_LOOPBACK_AGENTCORE_ENDPOINT;

      resolveConnectionMock.mockResolvedValue({
        connectionId: CONN_ID,
        grantId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        companyId: COMPANY_A,
        name: "Company AWS",
        ownership: "shared",
        config: {
          region: "us-east-1",
          authMode: "iam_access_key",
          accessKeyId: "AKIAEXAMPLE123456789",
        },
        getAwsCredentials: vi.fn(async () => ({
          accessKeyId: "AKIAEXAMPLE123456789",
          secretAccessKey: "secret",
          sessionToken: null,
          expiresAtMs: null,
        })),
      });

      const { db } = buildApp(adminActor, { enableAwsAgentcore: true });
      await expect(
        prepareAwsAgentCoreRuntime({
          db,
          environment: {},
          runnerPublicUrl: "http://127.0.0.1:3100",
          execution: {
            binding: {
              companyId: COMPANY_A,
              agentId: AGENT_ID,
              runId: "11111111-1111-4111-8111-111111111111",
              issueId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
            },
            provider: {
              kind: "aws_agentcore",
              awsAgentCoreRuntimeProfile: {
                connectionId: CONN_ID,
                runtimeArn: RUNTIME_ARN,
                agentCoreAgentName: "strands_agent",
                protocol: "invocations",
                enablePaperclipMcp: true,
                maxEstimatedSessionCostUsd: 5,
              },
            },
          } as any,
        }),
      ).rejects.toThrow(/publicly reachable https:\/\/ PAPERCLIP_PUBLIC_URL/);
    } finally {
      if (prevPublic !== undefined) process.env.PAPERCLIP_PUBLIC_URL = prevPublic;
      if (prevMcpBase !== undefined) process.env.PAPERCLIP_FOUNDRY_MCP_PUBLIC_BASE_URL = prevMcpBase;
      if (prevAllow !== undefined) process.env.PAPERCLIP_ALLOW_LOOPBACK_AGENTCORE_ENDPOINT = prevAllow;
    }
  });

  it("denies AWS connection access when responsible user membership is inactive or when personal connection installs were removed", async () => {
    const {
      authorizeCompanyAwsAgentCoreConnection:
        realAuthorizeCompanyAwsAgentCoreConnection,
    } = await vi.importActual<
      typeof import("../services/aws-agentcore/connection-resolver.js")
    >("../services/aws-agentcore/connection-resolver.js");
    const makeResolverDb = (opts: {
      activeMember: boolean;
      grantKind: "organization" | "user" | "team";
      subjectTeamId?: string | null;
      audience?: Array<{ grantId: string; subjectType: string; subjectId: string }>;
      teamIds?: string[];
      installs: Array<{ targetType: string; targetId: string }>;
    }) => {
      const withChain = (rows: unknown[]) =>
        Object.assign(Promise.resolve(rows), {
          limit: async () => rows,
        });
      return {
        select: () => ({
          from: (table: unknown) => ({
            innerJoin: () => ({
              where: () =>
                table === teamMembers
                  ? withChain((opts.teamIds ?? []).map((teamId) => ({ teamId })))
                  : withChain([
                      {
                        connection: {
                          id: CONN_ID,
                          companyId: COMPANY_A,
                          connectionPurpose: "ai",
                          name: "AWS Account",
                          enabled: true,
                          status: "active",
                          healthStatus: "ok",
                          config: {
                            ai: {
                              provider: "openai",
                              method: "api_key",
                              routing: {
                                kind: "aws-agentcore",
                                protocol: "chat",
                                models: [],
                                awsAgentcore: {
                                  region: "us-east-1",
                                  authMode: "iam_role_oidc",
                                  roleArn: "arn:aws:iam::123456789012:role/test",
                                },
                              },
                            },
                          },
                        },
                        grant: {
                          id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
                          companyId: COMPANY_A,
                          connectionId: CONN_ID,
                          kind: opts.grantKind,
                          subjectUserId: opts.grantKind === "user" ? "user-1" : null,
                          subjectTeamId: opts.subjectTeamId ?? null,
                          status: "active",
                          credentialSecretRefs: [
                            {
                              configPath: "ai.credential",
                              secretId: "77777777-7777-4777-8777-777777777777",
                            },
                          ],
                        },
                      },
                    ]),
            }),
            where: () => {
              if (table === companyMemberships) {
                return withChain(opts.activeMember ? [{ id: "mem-1" }] : []);
              }
              if (table === connectionGrantMembers) {
                return withChain(opts.audience ?? []);
              }
              if (table === toolConnectionInstalls) {
                return withChain(opts.installs);
              }
              return withChain([]);
            },
          }),
        }),
      } as unknown as Db;
    };

    // 1. Removed/suspended company member cannot access even an organization-wide grant
    await expect(
      realAuthorizeCompanyAwsAgentCoreConnection(
        makeResolverDb({
          activeMember: false,
          grantKind: "organization",
          installs: [{ targetType: "company", targetId: COMPANY_A }],
        }),
        {
          companyId: COMPANY_A,
          connectionId: CONN_ID,
          userId: "user-1",
          agentId: AGENT_ID,
        },
      ),
    ).rejects.toThrow(/Active company membership is required/);

    // 2. Removing the last agent installation on a personal connection revokes agent access
    await expect(
      realAuthorizeCompanyAwsAgentCoreConnection(
        makeResolverDb({
          activeMember: true,
          grantKind: "user",
          installs: [],
        }),
        {
          companyId: COMPANY_A,
          connectionId: CONN_ID,
          userId: "user-1",
          agentId: AGENT_ID,
        },
      ),
    ).rejects.toThrow(/not permitted for this agent/);

    // 3. Explicit setup-time allowUninstalledPersonal=true still succeeds for active owner
    const allowedDuringSetup = await realAuthorizeCompanyAwsAgentCoreConnection(
      makeResolverDb({
        activeMember: true,
        grantKind: "user",
        installs: [],
      }),
      {
        companyId: COMPANY_A,
        connectionId: CONN_ID,
        userId: "user-1",
        agentId: AGENT_ID,
        allowUninstalledPersonal: true,
      },
    );
    expect(allowedDuringSetup.connectionId).toBe(CONN_ID);

    // 4. Team-shared grant + team installation succeeds when both user and agent belong to the team, and fails when removed from the team
    const teamId = "88888888-8888-4888-8888-888888888888";
    const teamAllowed = await realAuthorizeCompanyAwsAgentCoreConnection(
      makeResolverDb({
        activeMember: true,
        grantKind: "team",
        subjectTeamId: teamId,
        teamIds: [teamId],
        installs: [{ targetType: "team", targetId: teamId }],
      }),
      {
        companyId: COMPANY_A,
        connectionId: CONN_ID,
        userId: "user-1",
        agentId: AGENT_ID,
      },
    );
    expect(teamAllowed.connectionId).toBe(CONN_ID);

    await expect(
      realAuthorizeCompanyAwsAgentCoreConnection(
        makeResolverDb({
          activeMember: true,
          grantKind: "team",
          subjectTeamId: teamId,
          teamIds: [],
          installs: [{ targetType: "team", targetId: teamId }],
        }),
        {
          companyId: COMPANY_A,
          connectionId: CONN_ID,
          userId: "user-1",
          agentId: AGENT_ID,
        },
      ),
    ).rejects.toThrow(/not shared with the acting user/);
  });

  it("stops existing remote AWS Bedrock proxy tokens with 401 when the run's user or agent connection access is removed", async () => {
    const proxyId = "22222222-2222-4222-8222-222222222222";
    const grantId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const runId = "11111111-1111-4111-8111-111111111111";
    const signedToken = signAwsBedrockProxyClaims({
      v: 1,
      proxyId,
      companyId: COMPANY_A,
      connectionId: CONN_ID,
      grantId,
      secretId: null,
      secretEpoch: null,
      runId,
      pathPrefix: "/openai/v1",
      exp: Math.floor(Date.now() / 1000) + 600,
    });

    const proxyDb = {
      select: () => ({
        from: (table: unknown) => ({
          innerJoin: () => ({
            where: () =>
              Promise.resolve([
                {
                  connection: {
                    id: CONN_ID,
                    companyId: COMPANY_A,
                    connectionPurpose: "ai",
                    name: "AWS Account",
                    enabled: true,
                    status: "active",
                    healthStatus: "ok",
                    config: {
                      ai: {
                        provider: "openai",
                        method: "api_key",
                        routing: {
                          kind: "aws-agentcore",
                          protocol: "chat",
                          models: [],
                          awsAgentcore: {
                            region: "us-east-1",
                            authMode: "iam_role_oidc",
                            roleArn: "arn:aws:iam::123456789012:role/test",
                          },
                        },
                      },
                    },
                  },
                  grant: {
                    id: grantId,
                    companyId: COMPANY_A,
                    connectionId: CONN_ID,
                    kind: "organization",
                    subjectUserId: null,
                    status: "active",
                    credentialSecretRefs: [],
                  },
                },
              ]),
          }),
          where: () => ({
            limit: async () =>
              table === heartbeatRuns
                ? [
                    {
                      id: runId,
                      companyId: COMPANY_A,
                      agentId: AGENT_ID,
                      responsibleUserId: "user-1",
                      status: "running",
                    },
                  ]
                : [],
          }),
        }),
      }),
    } as unknown as Db;

    authorizeConnectionMock.mockRejectedValueOnce(
      forbidden("This AWS Bedrock & AgentCore connection is not permitted for this agent."),
    );

    const app = express();
    app.use(foundryMcpRoutes(proxyDb));
    app.use(errorHandler);

    const denied = await request(app)
      .post(`/api/mcp/aws-bedrock-inference/${proxyId}/openai/v1/responses`)
      .set("Authorization", `Bearer ${signedToken}`)
      .send({ model: "us.openai.gpt-6-luna", input: "ping" });

    expect(denied.status).toBe(401);
    expect(authorizeConnectionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId: COMPANY_A,
        connectionId: CONN_ID,
        grantId,
        userId: "user-1",
        agentId: AGENT_ID,
      }),
    );
  });
});
