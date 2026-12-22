import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { aiProviderRoutingSchema } from "@paperclipai/shared";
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
  it("resolves Foundry OpenAI base URL and mints + reuses cached Entra bearer token across warm runs (0ms hit)", async () => {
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

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(
        `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`,
      );
      const body = new URLSearchParams(String(init?.body));
      expect(body.get("scope")).toBe(FOUNDRY_INFERENCE_TOKEN_SCOPE);
      return Response.json({
        access_token: "entra-bearer-token-warm",
        expires_in: 3600,
      });
    });

    const tokenCache = new EntraTokenCache({ fetch: fetchMock });

    // Run 1: paperclip_runner with OpenCode -> cold Entra mint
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
      config: {
        provider: "opencode",
        model: "gpt-5.4",
      },
    });

    try {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(run1.config.env).toMatchObject({
        PAPERCLIP_AI_PROVIDER_URL:
          "https://contoso-ai.services.ai.azure.com/openai/v1",
        PAPERCLIP_AI_PROVIDER_KEY: "entra-bearer-token-warm",
      });
      expect(run1.config.model).toBe("paperclip/gpt-5.4");
      const openCodeCfg = JSON.parse(
        String((run1.config.env as Record<string, string>).OPENCODE_CONFIG_CONTENT),
      );
      expect(openCodeCfg.provider.paperclip.options).toEqual({
        baseURL: "https://contoso-ai.services.ai.azure.com/openai/v1",
        apiKey: "entra-bearer-token-warm",
      });
    } finally {
      await run1.cleanup();
    }

    // Run 2: paperclip_runner with Codex -> 0ms warm cache hit (no second Entra HTTP call!)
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
      config: {
        provider: "codex",
        model: "gpt-5.4",
      },
    });

    try {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(run2.config.env).toMatchObject({
        PAPERCLIP_AI_PROVIDER_KEY: "entra-bearer-token-warm",
      });
    } finally {
      await run2.cleanup();
    }
  });
});
