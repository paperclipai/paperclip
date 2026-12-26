import http from "node:http";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import {
  companySecrets,
  connectionGrants,
  environmentLeases,
  heartbeatRuns,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { aiProviderRoutingSchema } from "@paperclipai/shared";
import { foundryMcpRoutes } from "../../routes/foundry-mcp.js";
import { EntraTokenCache, FOUNDRY_INFERENCE_TOKEN_SCOPE } from "./entra-token-cache.js";

const selectMock = vi.fn();
const runtimeCredentialMock = vi.fn();

vi.mock("../ai-connections.js", () => ({
  aiConnectionService: () => ({
    select: (...args: unknown[]) => selectMock(...args),
    runtimeCredential: (...args: unknown[]) => runtimeCredentialMock(...args),
  }),
}));

vi.mock("../retained-ai-credential-cleanup.js", () => ({
  bindRetainedAiCredentialHome: () => () => {},
  reconcileRetainedAiCleanup: async () => {},
  retainAiCredentialCleanup: () => {},
}));

import { prepareManagedAiRuntime, withManagedAiProbe } from "../ai-connection-runtime.js";

const COMPANY_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AGENT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONN_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const GRANT_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SECRET_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const RUN_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const TENANT_ID = "11111111-1111-4111-8111-111111111111";
const CLIENT_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ENDPOINT =
  "https://contoso-ai.services.ai.azure.com/api/projects/prod-project";

function stubDb(): Db {
  const secretRow = {
    refs: [{ secretId: SECRET_ID, configPath: "ai.credential", versionSelector: "latest" }],
    status: "active",
    epoch: 1,
    version: 3,
  };
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          for: async () => [secretRow],
          then: (resolve: (val: unknown) => void) => resolve([secretRow]),
        }),
        innerJoin: () => ({
          where: () => ({
            for: async () => [secretRow],
          }),
        }),
      }),
    }),
  } as unknown as Db;
}

describe("Microsoft Foundry AI inference runtime integration", () => {
  it("resolves Foundry OpenAI base URL, synchronously refreshes near-expiry tokens before launch, and renews Entra tokens mid-run via live proxy", async () => {
    const routing = aiProviderRoutingSchema.parse({
      kind: "microsoft-foundry",
      protocol: "responses",
      auth: "bearer",
      foundry: {
        projectEndpoint: PROJECT_ENDPOINT,
        authMode: "entra_service_principal",
        tenantId: TENANT_ID,
        clientId: CLIENT_ID,
      },
      models: [{ id: "gpt-5.4" }],
    });

    selectMock.mockResolvedValue({
      connection: {
        id: CONN_ID,
        name: "Company Microsoft Foundry",
        companyId: COMPANY_ID,
        config: {
          ai: {
            provider: "openai",
            method: "api_key",
            routing,
          },
        },
      },
      grant: {
        id: GRANT_ID,
        subjectUserId: null,
        credentialSecretRefs: [
          {
            secretId: SECRET_ID,
            configPath: "ai.credential",
            versionSelector: "latest",
          },
        ],
      },
      attribution: {
        connectionId: CONN_ID,
        grantId: GRANT_ID,
        provider: "openai",
        method: "api_key",
        mode: "shared",
        responsibleUserId: "user-1",
      },
    });
    runtimeCredentialMock.mockResolvedValue("entra-client-secret-value");

    let nowMs = 1_700_000_000_000;
    let entraIssueCount = 0;
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(
        `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`,
      );
      const body = new URLSearchParams(String(init?.body));
      expect(body.get("scope")).toBe(FOUNDRY_INFERENCE_TOKEN_SCOPE);
      entraIssueCount += 1;
      return Response.json({
        access_token: `entra-bearer-token-${entraIssueCount}`,
        expires_in: 3600,
      });
    });

    const seenUpstreamCalls: Array<{ url: string; auth: string | null }> = [];
    const upstreamFetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const headers = new Headers(init?.headers);
      seenUpstreamCalls.push({
        url: String(url),
        auth: headers.get("authorization"),
      });
      return Response.json({
        id: `resp_${seenUpstreamCalls.length}`,
        status: "completed",
        output_text: `ok-${seenUpstreamCalls.length}`,
      });
    });

    const tokenCache = new EntraTokenCache({
      fetch: fetchMock,
      now: () => nowMs,
    });

    // Run 1: paperclip_runner with OpenCode -> cold Entra mint + local live renewal proxy
    const run1 = await prepareManagedAiRuntime(stubDb(), {
      companyId: COMPANY_ID,
      agentId: AGENT_ID,
      responsibleUserId: "user-1",
      adapterType: "paperclip_runner",
      binding: {
        provider: "openai",
        method: "api_key",
        mode: "shared",
        connectionId: CONN_ID,
        grantId: GRANT_ID,
      },
      foundryTokenCache: tokenCache,
      foundryProxyUpstreamFetch: upstreamFetchMock,
      config: {
        provider: "opencode",
        model: "gpt-5.4",
      },
    });

    let proxyUrl = "";
    try {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const env = run1.config.env as Record<string, string>;
      proxyUrl = env.PAPERCLIP_AI_PROVIDER_URL!;
      const proxyKey = env.PAPERCLIP_AI_PROVIDER_KEY!;
      expect(proxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/openai\/v1$/);
      expect(proxyKey).toMatch(/^pcfoundry_/);
      expect(proxyKey).not.toBe("entra-bearer-token-1");
      expect(run1.config.model).toBe("paperclip/gpt-5.4");
      const openCodeCfg = JSON.parse(String(env.OPENCODE_CONFIG_CONTENT));
      expect(openCodeCfg.provider.paperclip.options).toEqual({
        baseURL: proxyUrl,
        apiKey: proxyKey,
      });

      // Unauthenticated request to the local proxy must fail closed with 401.
      const unauthRes = await fetch(`${proxyUrl}/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: "hi" }),
      });
      expect(unauthRes.status).toBe(401);

      // Request 1 during minute 1 -> forwards warm `entra-bearer-token-1` to Foundry OpenAI v1.
      const req1 = await fetch(`${proxyUrl}/responses?api-version=v1`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${proxyKey}`,
        },
        body: JSON.stringify({ model: "gpt-5.4", input: "turn 1" }),
      });
      expect(req1.status).toBe(200);
      expect(seenUpstreamCalls[0]).toEqual({
        url: "https://contoso-ai.services.ai.azure.com/openai/v1/responses?api-version=v1",
        auth: "Bearer entra-bearer-token-1",
      });

      // Block percent-encoded dot / slash / backslash traversal before touching upstream!
      const rawHttpRequest = (rawPath: string) => {
        const parsedProxy = new URL(proxyUrl);
        return new Promise<number>((resolve, reject) => {
          const reqRaw = http.request(
            {
              hostname: parsedProxy.hostname,
              port: Number(parsedProxy.port),
              method: "POST",
              path: rawPath,
              headers: {
                Authorization: `Bearer ${proxyKey}`,
                "Content-Type": "application/json",
                "Content-Length": 2,
              },
            },
            (resRaw) => {
              resRaw.resume();
              resRaw.on("end", () => resolve(resRaw.statusCode ?? 0));
            },
          );
          reqRaw.on("error", reject);
          reqRaw.end("{}");
        });
      };

      const upstreamCountBeforeTraversal = seenUpstreamCalls.length;
      for (const maliciousPath of [
        "/openai/v1/%2e%2e/deployments",
        "/openai/v1/..%2fadmin",
        "/openai/v1/chat\\..\\deployments",
      ]) {
        expect(await rawHttpRequest(maliciousPath)).toBe(400);
      }
      expect(seenUpstreamCalls.length).toBe(upstreamCountBeforeTraversal);

      // Simulate a >60-minute long-running task: advance clock 59 minutes so < 2m remain.
      // Next request through the SAME launched proxy URL transparently renews Entra token!
      nowMs += 59 * 60_000;
      const req2 = await fetch(`${proxyUrl}/responses`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${proxyKey}`,
        },
        body: JSON.stringify({ model: "gpt-5.4", input: "turn 2 after 59m" }),
      });
      expect(req2.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(seenUpstreamCalls[1]).toEqual({
        url: "https://contoso-ai.services.ai.azure.com/openai/v1/responses",
        auth: "Bearer entra-bearer-token-2",
      });
    } finally {
      await run1.cleanup();
    }

    // After cleanup(), proxy server is closed and refuses further connections.
    await expect(fetch(`${proxyUrl}/responses`)).rejects.toThrow();

    // Run 2: immediately after token-2 was minted (60m left) -> 0ms warm cache hit!
    const run2 = await prepareManagedAiRuntime(stubDb(), {
      companyId: COMPANY_ID,
      agentId: AGENT_ID,
      responsibleUserId: "user-1",
      adapterType: "paperclip_runner",
      binding: {
        provider: "openai",
        method: "api_key",
        mode: "shared",
        connectionId: CONN_ID,
        grantId: GRANT_ID,
      },
      foundryTokenCache: tokenCache,
      foundryProxyUpstreamFetch: upstreamFetchMock,
      config: {
        provider: "codex",
        model: "gpt-5.4",
      },
    });
    try {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      await run2.cleanup();
    }

    // Remote target WITHOUT PAPERCLIP_PUBLIC_URL or PAPERCLIP_API_URL MUST fail fast (422)
    // instead of silently falling back to a static expiring Entra token!
    const savedEnv = {
      PAPERCLIP_PUBLIC_URL: process.env.PAPERCLIP_PUBLIC_URL,
      PAPERCLIP_API_URL: process.env.PAPERCLIP_API_URL,
      PAPERCLIP_RUNNER_PUBLIC_URL: process.env.PAPERCLIP_RUNNER_PUBLIC_URL,
      PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL,
      BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
      BETTER_AUTH_BASE_URL: process.env.BETTER_AUTH_BASE_URL,
      PAPERCLIP_AUTH_PUBLIC_BASE_URL: process.env.PAPERCLIP_AUTH_PUBLIC_BASE_URL,
      PAPERCLIP_FOUNDRY_MCP_PUBLIC_BASE_URL:
        process.env.PAPERCLIP_FOUNDRY_MCP_PUBLIC_BASE_URL,
    };
    for (const k of Object.keys(savedEnv) as Array<keyof typeof savedEnv>) {
      delete process.env[k];
    }
    try {
      await expect(
        prepareManagedAiRuntime(stubDb(), {
          companyId: COMPANY_ID,
          agentId: AGENT_ID,
          responsibleUserId: "user-1",
          adapterType: "paperclip_runner",
          binding: {
            provider: "openai",
            method: "api_key",
            mode: "shared",
            connectionId: CONN_ID,
            grantId: GRANT_ID,
          },
          foundryTokenCache: tokenCache,
          isRemoteTarget: true,
          runId: RUN_ID,
          config: {
            provider: "opencode",
            model: "gpt-5.4",
          },
        }),
      ).rejects.toThrow(/requires PAPERCLIP_PUBLIC_URL or PAPERCLIP_API_URL/);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // Run 3: advance clock until only 45 seconds remain on token-2 -> pre-launch
    // minRemainingMs (15m) synchronously refreshes to token-3 BEFORE launching, AND
    // stateless signed remote proxy token works on a separate replica with 0 in-memory state!
    nowMs += 59 * 60_000 + 15_000;
    const prevPublicUrl = process.env.PAPERCLIP_PUBLIC_URL;
    process.env.PAPERCLIP_PUBLIC_URL = "https://paperclip.example.test";
    const run3 = await prepareManagedAiRuntime(stubDb(), {
      companyId: COMPANY_ID,
      agentId: AGENT_ID,
      responsibleUserId: "user-1",
      adapterType: "paperclip_runner",
      binding: {
        provider: "openai",
        method: "api_key",
        mode: "shared",
        connectionId: CONN_ID,
        grantId: GRANT_ID,
      },
      foundryTokenCache: tokenCache,
      foundryProxyUpstreamFetch: upstreamFetchMock,
      isRemoteTarget: true,
      runId: RUN_ID,
      config: {
        provider: "opencode",
        model: "gpt-5.4",
      },
    });
    try {
      expect(run3.preparedForRemoteTarget).toBe(true);
      expect(run3.boundRunId).toBe(RUN_ID);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      const env3 = run3.config.env as Record<string, string>;
      expect(env3.PAPERCLIP_AI_PROVIDER_URL).toMatch(
        /^https:\/\/paperclip\.example\.test\/api\/mcp\/foundry-inference\/[0-9a-f-]+\/openai\/v1$/,
      );
      expect(env3.PAPERCLIP_AI_PROVIDER_KEY).toMatch(/^pcfoundry_v1\./);
      const remotePath = new URL(env3.PAPERCLIP_AI_PROVIDER_URL!).pathname;

      // Simulate a completely separate web replica (fresh EntraTokenCache + DB state)
      let currentRunStatus = "running";
      let currentSecretEpoch = 1;
      const replica2Cache = new EntraTokenCache({
        fetch: fetchMock,
        now: () => nowMs,
      });
      const replica2Db = {
        select: () => ({
          from: (table: unknown) => ({
            innerJoin: () => ({
              where: async () => [
                {
                  connection: {
                    id: CONN_ID,
                    companyId: COMPANY_ID,
                    name: "Company Microsoft Foundry",
                    connectionPurpose: "ai",
                    enabled: true,
                    status: "active",
                    healthStatus: "ok",
                    config: {
                      ai: {
                        provider: "openai",
                        method: "api_key",
                        routing,
                      },
                    },
                  },
                  grant: {
                    id: GRANT_ID,
                    companyId: COMPANY_ID,
                    connectionId: CONN_ID,
                    status: "active",
                    subjectUserId: null,
                    credentialSecretRefs: [
                      {
                        secretId: SECRET_ID,
                        configPath: "ai.credential",
                        versionSelector: "latest",
                      },
                    ],
                  },
                },
              ],
            }),
            where: () => {
              if (table === heartbeatRuns) {
                return {
                  limit: async () => [
                    {
                      id: RUN_ID,
                      companyId: COMPANY_ID,
                      status: currentRunStatus,
                    },
                  ],
                };
              }
              if (table === companySecrets) {
                return Promise.resolve([
                  { epoch: currentSecretEpoch, version: 3 },
                ]);
              }
              return Promise.resolve([]);
            },
          }),
        }),
      } as unknown as Db;

      const app = express();
      app.use(express.json());
      app.use(
        foundryMcpRoutes(replica2Db, {
          foundryProxyTokenCache: replica2Cache,
          foundryProxyUpstreamFetch: upstreamFetchMock,
        }),
      );

      // Percent-encoded traversal against remote proxy route must return 400 with 0 upstream calls!
      const beforeRemoteUpstream = seenUpstreamCalls.length;
      for (const badSuffix of [
        "%2e%2e/deployments",
        "..%2fadmin",
        "chat%5c..%5cdeployments",
      ]) {
        const badRes = await request(app)
          .post(`${remotePath}/${badSuffix}`)
          .set("Authorization", `Bearer ${env3.PAPERCLIP_AI_PROVIDER_KEY}`)
          .send({ input: "bad" });
        expect(badRes.status).toBe(400);
      }
      expect(seenUpstreamCalls.length).toBe(beforeRemoteUpstream);

      // Stateless cross-replica call succeeds purely from signed token + DB!
      const remoteRes = await request(app)
        .post(`${remotePath}/responses`)
        .set("Authorization", `Bearer ${env3.PAPERCLIP_AI_PROVIDER_KEY}`)
        .send({ model: "gpt-5.4", input: "remote sandbox turn" });
      expect(remoteRes.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(seenUpstreamCalls[2]?.auth).toBe("Bearer entra-bearer-token-4");

      // Once secret session epoch increments (credential rotated), replica 2 rejects with 401!
      currentSecretEpoch = 2;
      const rotatedRes = await request(app)
        .post(`${remotePath}/responses`)
        .set("Authorization", `Bearer ${env3.PAPERCLIP_AI_PROVIDER_KEY}`)
        .send({ model: "gpt-5.4", input: "after rotation" });
      expect(rotatedRes.status).toBe(401);

      // Once heartbeat_runs.status transitions to "succeeded", replica 2 rejects with 401!
      currentSecretEpoch = 1;
      currentRunStatus = "succeeded";
      const endedRunRes = await request(app)
        .post(`${remotePath}/responses`)
        .set("Authorization", `Bearer ${env3.PAPERCLIP_AI_PROVIDER_KEY}`)
        .send({ model: "gpt-5.4", input: "after run finished" });
      expect(endedRunRes.status).toBe(401);
    } finally {
      if (prevPublicUrl === undefined) delete process.env.PAPERCLIP_PUBLIC_URL;
      else process.env.PAPERCLIP_PUBLIC_URL = prevPublicUrl;
      await run3.cleanup();
    }
  });

  it("gives remote withManagedAiProbe connection tests a reachable public proxy whose access ends across replicas when the probe ends", async () => {
    const routing = aiProviderRoutingSchema.parse({
      kind: "microsoft-foundry",
      protocol: "responses",
      auth: "bearer",
      foundry: {
        projectEndpoint: PROJECT_ENDPOINT,
        authMode: "entra_service_principal",
        tenantId: TENANT_ID,
        clientId: CLIENT_ID,
      },
      models: [{ id: "gpt-5.4" }],
    });

    selectMock.mockResolvedValue({
      connection: {
        id: CONN_ID,
        name: "Company Microsoft Foundry",
        companyId: COMPANY_ID,
        config: {
          ai: {
            provider: "openai",
            method: "api_key",
            routing,
          },
        },
      },
      grant: {
        id: GRANT_ID,
        companyId: COMPANY_ID,
        connectionId: CONN_ID,
        status: "active",
        subjectUserId: null,
        credentialSecretRefs: [
          {
            secretId: SECRET_ID,
            configPath: "ai.credential",
            versionSelector: "latest",
          },
        ],
      },
      attribution: {
        connectionId: CONN_ID,
        grantId: GRANT_ID,
        provider: "openai",
        method: "api_key",
      },
    });
    runtimeCredentialMock.mockResolvedValue("super-secret-entra-sp-secret");

    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          access_token: "entra-probe-bearer-token",
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const upstreamFetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer entra-probe-bearer-token");
      return new Response(
        JSON.stringify({ id: "resp_probe_ok", status: "completed" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const liveLeases = new Map<
      string,
      { id: string; companyId: string; status: string; expiresAt: Date | null }
    >();
    const targetSandboxLeaseId = "12121212-1212-4212-8212-121212121212";
    liveLeases.set(targetSandboxLeaseId, {
      id: targetSandboxLeaseId,
      companyId: COMPANY_ID,
      status: "active",
      expiresAt: new Date(Date.now() + 180_000),
    });

    const secretRow = {
      refs: [{ secretId: SECRET_ID, configPath: "ai.credential", versionSelector: "latest" }],
      status: "active",
      epoch: 1,
      version: 3,
    };

    const makeSharedDb = (): Db =>
      ({
        insert: (table: unknown) => ({
          values: async (row: {
            id: string;
            companyId: string;
            status: string;
            expiresAt?: Date | null;
          }) => {
            if (table === environmentLeases) {
              liveLeases.set(row.id, {
                id: row.id,
                companyId: row.companyId,
                status: row.status,
                expiresAt: row.expiresAt ?? null,
              });
            }
          },
        }),
        delete: (table: unknown) => ({
          where: async () => {
            if (table === environmentLeases) {
              for (const [key, val] of liveLeases.entries()) {
                if (key !== targetSandboxLeaseId && val.companyId === COMPANY_ID) {
                  liveLeases.delete(key);
                }
              }
            }
          },
        }),
        select: () => ({
          from: (table: unknown) => ({
            innerJoin: () => ({
              where: () => {
                const rows = [
                  {
                    connection: {
                      id: CONN_ID,
                      companyId: COMPANY_ID,
                      name: "Company Microsoft Foundry",
                      connectionPurpose: "ai",
                      enabled: true,
                      status: "active",
                      healthStatus: "ok",
                      config: {
                        ai: { provider: "openai", method: "api_key", routing },
                      },
                    },
                    grant: {
                      id: GRANT_ID,
                      companyId: COMPANY_ID,
                      connectionId: CONN_ID,
                      status: "active",
                      subjectUserId: null,
                      credentialSecretRefs: [
                        {
                          secretId: SECRET_ID,
                          configPath: "ai.credential",
                          versionSelector: "latest",
                        },
                      ],
                    },
                  },
                ];
                return Object.assign(Promise.resolve(rows), {
                  for: async () => [secretRow],
                });
              },
            }),
            where: () => {
              if (table === environmentLeases) {
                const activeProbe = [...liveLeases.values()].find(
                  (row) => row.id !== targetSandboxLeaseId,
                );
                return {
                  limit: async () =>
                    activeProbe
                      ? [activeProbe]
                      : liveLeases.has(targetSandboxLeaseId)
                        ? []
                        : [],
                };
              }
              if (table === companySecrets) {
                return Object.assign(
                  Promise.resolve([{ epoch: 1, version: 3 }]),
                  { for: async () => [secretRow] },
                );
              }
              return Object.assign(Promise.resolve([secretRow]), {
                for: async () => [secretRow],
                limit: async () => [],
              });
            },
          }),
        }),
      }) as unknown as Db;

    const prevPublicUrl = process.env.PAPERCLIP_PUBLIC_URL;
    process.env.PAPERCLIP_PUBLIC_URL = "https://paperclip.example.test";
    try {
      const replica2App = express();
      replica2App.use(express.json());
      replica2App.use(
        foundryMcpRoutes(makeSharedDb(), {
          foundryProxyTokenCache: new EntraTokenCache({ fetch: fetchMock }),
          foundryProxyUpstreamFetch: upstreamFetchMock,
        }),
      );

      // Test lease-less SSH remote executionTarget (no runId, no target leaseId, no explicit isRemoteTarget)
      let capturedRemotePath = "";
      let capturedApiKey = "";
      await withManagedAiProbe(
        makeSharedDb(),
        {
          companyId: COMPANY_ID,
          agentId: AGENT_ID,
          responsibleUserId: "user-1",
          adapterType: "paperclip_runner",
          binding: {
            provider: "openai",
            method: "api_key",
            mode: "shared",
            connectionId: CONN_ID,
            grantId: GRANT_ID,
          },
          executionTarget: {
            kind: "remote",
            transport: "ssh",
            remoteCwd: "/home/dev/work",
            spec: { host: "ssh.example.test", port: 22, username: "dev" } as never,
          },
          foundryTokenCache: new EntraTokenCache({ fetch: fetchMock }),
          foundryProxyUpstreamFetch: upstreamFetchMock,
          config: {
            provider: "opencode",
            model: "gpt-5.4",
          },
        },
        async (managed) => {
          expect(managed.preparedForRemoteTarget).toBe(true);
          const env = managed.config.env as Record<string, string>;
          expect(env.PAPERCLIP_AI_PROVIDER_URL).toMatch(
            /^https:\/\/paperclip\.example\.test\/api\/mcp\/foundry-inference\/[0-9a-f-]+\/openai\/v1$/,
          );
          capturedRemotePath = new URL(env.PAPERCLIP_AI_PROVIDER_URL!).pathname;
          capturedApiKey = env.PAPERCLIP_AI_PROVIDER_KEY!;

          // During the probe, another replica accepts and proxies the request!
          const duringRes = await request(replica2App)
            .post(`${capturedRemotePath}/responses`)
            .set("Authorization", `Bearer ${capturedApiKey}`)
            .send({ model: "gpt-5.4", input: "hello probe" });
          expect(duringRes.status).toBe(200);
        },
      );

      // Immediately after withManagedAiProbe ends, the probe lease row is deleted in DB,
      // so another replica (with zero shared in-memory state) rejects the token with 401!
      expect(upstreamFetchMock).toHaveBeenCalledTimes(1);
      const afterRes = await request(replica2App)
        .post(`${capturedRemotePath}/responses`)
        .set("Authorization", `Bearer ${capturedApiKey}`)
        .send({ model: "gpt-5.4", input: "replay after probe ended" });
      expect(afterRes.status).toBe(401);
      expect(upstreamFetchMock).toHaveBeenCalledTimes(1);

      // Plugin Runner (`driver: "plugin"`, `provider: "codex"`) end-to-end credential & routing handoff:
      // `withManagedAiProbe` must write `provider/auth.json` so `preparePluginRunnerCredentials`
      // transfers `{ type: "auth-file", provider: "codex" }` without writeback, and
      // `pluginTaskConfiguredEnvironment` must project `PAPERCLIP_AI_PROVIDER_URL` without secrets.
      const { preparePluginRunnerCredentials } = await import("../native-runtime/plugin-runner-credentials.js");
      const { pluginTaskConfiguredEnvironment } = await import("../native-runtime/native-session-executor.js");
      const { configuredEnvironmentProjection } = await import("../../vendor/paperclip-runner/index.js");
      const pathMod = await import("node:path");
      await withManagedAiProbe(
        makeSharedDb(),
        {
          companyId: COMPANY_ID,
          agentId: AGENT_ID,
          responsibleUserId: "user-1",
          adapterType: "paperclip_runner",
          binding: {
            provider: "openai",
            method: "api_key",
            mode: "shared",
            connectionId: CONN_ID,
            grantId: GRANT_ID,
          },
          executionTarget: {
            kind: "remote",
            transport: "sandbox",
            providerKey: "plugin",
            leaseId: targetSandboxLeaseId,
            remoteCwd: ".",
            runnerTaskProbe: { runId: "probe-run-foundry-codex", sessionId: "probe-session-foundry-codex" },
            runnerTask: async () => ({
              kind: "description",
              launchPreparationVersion: 1,
              projectAuthCheckVersion: 1,
              configuredEnvironmentVersion: 1,
              taskId: "task-foundry-codex",
              runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
            }),
          },
          foundryTokenCache: new EntraTokenCache({ fetch: fetchMock }),
          foundryProxyUpstreamFetch: upstreamFetchMock,
          config: {
            provider: "codex",
            model: "gpt-5.4",
          },
        },
        async (managed) => {
          const env = managed.config.env as Record<string, string>;
          const preparedCreds = await preparePluginRunnerCredentials({
            provider: "codex",
            identity: managed.identity,
            accountIdentity: managed.sessionIdentity,
            home: managed.home ? pathMod.join(managed.home, "provider") : undefined,
            environment: env,
          });
          expect(preparedCreds.writeback).toBeUndefined();
          expect(preparedCreds.credential).toEqual({
            type: "auth-file",
            provider: "codex",
            content: JSON.stringify({
              OPENAI_API_KEY: env.PAPERCLIP_AI_PROVIDER_KEY,
              paperclip_routing: {
                base_url: env.PAPERCLIP_AI_PROVIDER_URL,
                auth: "bearer",
                openrouter: false,
              },
            }),
          });

          // Simulate heartbeat-shaped `runnerEnvironment`, where `configuredTaskEnvironment` was
          // projected before `prepareManagedAiRuntime` populated `PAPERCLIP_AI_PROVIDER_URL`.
          const heartbeatRunnerEnv = {
            ...configuredEnvironmentProjection({ USER_FLAG: "enabled" }, []),
            ...env,
          };
          const pluginEnv = pluginTaskConfiguredEnvironment(heartbeatRunnerEnv, "codex");
          expect(pluginEnv).toEqual({
            USER_FLAG: "enabled",
            PAPERCLIP_AI_PROVIDER_URL: env.PAPERCLIP_AI_PROVIDER_URL,
          });
          expect(pluginEnv).not.toHaveProperty("PAPERCLIP_AI_PROVIDER_KEY");
        },
      );
    } finally {
      if (prevPublicUrl === undefined) delete process.env.PAPERCLIP_PUBLIC_URL;
      else process.env.PAPERCLIP_PUBLIC_URL = prevPublicUrl;
    }
  });
});
