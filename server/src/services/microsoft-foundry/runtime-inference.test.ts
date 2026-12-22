import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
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

import { prepareManagedAiRuntime } from "../ai-connection-runtime.js";

const COMPANY_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AGENT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONN_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const GRANT_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SECRET_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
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

    // Run 3: advance clock until only 45 seconds remain on token-2 -> pre-launch
    // minRemainingMs (15m) synchronously refreshes to token-3 BEFORE launching!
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
      config: {
        provider: "opencode",
        model: "gpt-5.4",
      },
    });
    try {
      expect(fetchMock).toHaveBeenCalledTimes(3);
      const env3 = run3.config.env as Record<string, string>;
      expect(env3.PAPERCLIP_AI_PROVIDER_URL).toMatch(
        /^https:\/\/paperclip\.example\.test\/api\/mcp\/foundry-inference\/[0-9a-f-]+\/openai\/v1$/,
      );
      const remotePath = new URL(env3.PAPERCLIP_AI_PROVIDER_URL!).pathname;
      const app = express();
      app.use(express.json());
      app.use(foundryMcpRoutes(stubDb()));

      const remoteRes = await request(app)
        .post(`${remotePath}/responses`)
        .set("Authorization", `Bearer ${env3.PAPERCLIP_AI_PROVIDER_KEY}`)
        .send({ model: "gpt-5.4", input: "remote sandbox turn" });
      expect(remoteRes.status).toBe(200);
      expect(seenUpstreamCalls[2]?.auth).toBe("Bearer entra-bearer-token-3");
    } finally {
      if (prevPublicUrl === undefined) delete process.env.PAPERCLIP_PUBLIC_URL;
      else process.env.PAPERCLIP_PUBLIC_URL = prevPublicUrl;
      await run3.cleanup();
    }
  });
});
