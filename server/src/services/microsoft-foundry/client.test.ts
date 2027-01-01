import { describe, expect, it, vi } from "vitest";
import {
  MicrosoftFoundryClient,
  MicrosoftFoundryClientError,
} from "./client.js";
import {
  EntraTokenCache,
  FOUNDRY_AGENT_TOKEN_SCOPE,
  FOUNDRY_INFERENCE_TOKEN_SCOPE,
} from "./entra-token-cache.js";

const TENANT_ID = "11111111-1111-4111-8111-111111111111";
const CLIENT_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ENDPOINT =
  "https://contoso-ai.services.ai.azure.com/api/projects/demo-project";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("MicrosoftFoundryClient", () => {
  it.each([
    "https://evil.example.com/api/projects/demo",
    "http://169.254.169.254/api/projects/demo",
    "https://10.0.0.5/api/projects/demo",
    "http://localhost:8080/api/projects/demo",
    "http://127.0.0.1:8080/api/projects/demo",
    "https://user:pass@contoso.services.ai.azure.com/api/projects/demo",
    "https://contoso.services.ai.azure.com/api/projects/demo?foo=bar",
    "https://contoso.services.ai.azure.com/api/projects/demo#frag",
    "http://contoso.services.ai.azure.com/api/projects/demo",
  ])("blocks SSRF / non-Azure or unsafe endpoint %s by default", (endpoint) => {
    expect(
      () =>
        new MicrosoftFoundryClient(
          { projectEndpoint: endpoint, authMode: "api_key" },
          "test-api-key",
        ),
    ).toThrowError(MicrosoftFoundryClientError);
  });

  it("allows loopback HTTP only when explicit allowLoopbackHttpForTest option is set", () => {
    const client = new MicrosoftFoundryClient(
      {
        projectEndpoint: "http://127.0.0.1:9999/api/projects/local-test",
        authMode: "api_key",
      },
      "local-key",
      {},
      { allowLoopbackHttpForTest: true },
    );
    expect(client.parsedEndpoint.isLoopbackTestEndpoint).toBe(true);
    expect(client.parsedEndpoint.openAiBaseUrl).toBe(
      "http://127.0.0.1:9999/openai/v1",
    );
  });

  it("runs preflight, discovers models and hosted/prompt agents via Entra Service Principal", async () => {
    const requestedScopes: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith("https://login.microsoftonline.com/")) {
        const params = new URLSearchParams(String(init?.body));
        const scope = params.get("scope") ?? "";
        requestedScopes.push(scope);
        const tok =
          scope === FOUNDRY_INFERENCE_TOKEN_SCOPE
            ? "entra-inference-token"
            : "entra-agent-token";
        return jsonResponse({ access_token: tok, expires_in: 3600 });
      }
      if (urlStr === "https://contoso-ai.services.ai.azure.com/openai/v1/models") {
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(
          "Bearer entra-inference-token",
        );
        return jsonResponse({
          data: [
            {
              id: "gpt-5.4",
              display_name: "GPT-5.4",
              owned_by: "openai",
            },
            {
              id: "claude-sonnet-4-6",
              modelName: "claude-sonnet-4-6",
              publisher: "anthropic",
            },
          ],
        });
      }
      if (
        urlStr ===
        "https://contoso-ai.services.ai.azure.com/api/projects/demo-project/agents?api-version=v1"
      ) {
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(
          "Bearer entra-agent-token",
        );
        return jsonResponse({
          data: [
            {
              name: "billing-triage-agent",
              display_name: "Billing Triage Agent",
              description: "Handles enterprise billing escalations",
              versions: {
                latest: {
                  version: "v3",
                  definition: {
                    kind: "hosted",
                    image: "myacr.azurecr.io/billing:v3",
                    container_protocol_versions: [
                      { protocol: "responses", version: "v1" },
                      { protocol: "a2a", version: "v1" },
                    ],
                    skills: [{ name: "refund-review" }, { name: "invoice-audit" }],
                  },
                },
              },
            },
            {
              name: "prompt-helper",
              description: "Simple prompt agent",
              definition: {
                kind: "prompt",
                instructions: "Help users quickly",
              },
              version: "1",
            },
            {
              name: "live-azure-hosted-agent",
              metadata: { description: "Verified live Azure shape" },
              latest_version: {
                version: "4",
                definition: { kind: "hosted" },
              },
              agent_endpoint: {
                protocols: [
                  { protocol: "responses" },
                  { protocol: "invocations" },
                  "a2a",
                ],
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const tokenCache = new EntraTokenCache({ fetch: fetchMock });
    const client = new MicrosoftFoundryClient(
      {
        projectEndpoint: PROJECT_ENDPOINT,
        authMode: "entra_service_principal",
        tenantId: TENANT_ID,
        clientId: CLIENT_ID,
      },
      "client-secret-123",
      { companyId: "comp-1", connectionId: "conn-1" },
      { fetch: fetchMock, tokenCache },
    );

    const preflight = await client.preflight();
    expect(preflight.ok).toBe(true);
    expect(preflight.accountName).toBe("contoso-ai");
    expect(preflight.projectName).toBe("demo-project");
    expect(preflight.openAiBaseUrl).toBe(
      "https://contoso-ai.services.ai.azure.com/openai/v1",
    );
    expect(preflight.portalUrl).toBe(
      "https://ai.azure.com/foundryProject/demo-project",
    );
    expect(preflight.models).toHaveLength(2);
    expect(preflight.models[0]).toMatchObject({
      id: "gpt-5.4",
      label: "GPT-5.4",
      publisher: "openai",
    });
    expect(preflight.agents).toHaveLength(3);
    expect(preflight.agents[0]).toEqual({
      name: "billing-triage-agent",
      displayName: "Billing Triage Agent",
      description: "Handles enterprise billing escalations",
      kind: "hosted",
      activeVersion: "v3",
      protocols: ["responses", "a2a"],
      portalUrl:
        "https://ai.azure.com/foundryProject/demo-project/agents/billing-triage-agent",
      skills: ["refund-review", "invoice-audit"],
    });
    expect(preflight.agents[1]).toMatchObject({
      name: "prompt-helper",
      kind: "prompt",
      activeVersion: "1",
      protocols: ["responses"],
    });
    expect(preflight.agents[2]).toEqual({
      name: "live-azure-hosted-agent",
      displayName: "live-azure-hosted-agent",
      description: "Verified live Azure shape",
      kind: "hosted",
      activeVersion: "4",
      protocols: ["responses", "a2a"],
      portalUrl:
        "https://ai.azure.com/foundryProject/demo-project/agents/live-azure-hosted-agent",
      skills: [],
    });
    expect(requestedScopes).toContain(FOUNDRY_AGENT_TOKEN_SCOPE);
    expect(requestedScopes).toContain(FOUNDRY_INFERENCE_TOKEN_SCOPE);
  });

  it("supports api_key mode, falls back to defaultModel on 404 models endpoint, and fails hard on 401", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers["api-key"]).toBe("foundry-api-key-999");
      if (String(url).endsWith("/models")) {
        return jsonResponse({ error: { message: "Not found" } }, 404);
      }
      return jsonResponse({ value: [] });
    });

    const client = new MicrosoftFoundryClient(
      {
        projectEndpoint: PROJECT_ENDPOINT,
        authMode: "api_key",
        defaultModel: "gpt-5.4-mini",
      },
      "foundry-api-key-999",
      {},
      { fetch: fetchMock },
    );

    const models = await client.listModels();
    expect(models).toEqual([{ id: "gpt-5.4-mini", label: "gpt-5.4-mini" }]);

    const authFailClient = new MicrosoftFoundryClient(
      {
        projectEndpoint: PROJECT_ENDPOINT,
        authMode: "api_key",
      },
      "bad-key",
      {},
      {
        fetch: vi.fn<typeof fetch>(async () =>
          jsonResponse({ error: { message: "Unauthorized bad-key" } }, 401),
        ),
      },
    );

    await expect(authFailClient.preflight()).rejects.toThrowError(
      MicrosoftFoundryClientError,
    );
    try {
      await authFailClient.listModels();
    } catch (err) {
      expect((err as MicrosoftFoundryClientError).code).toBe(
        "foundry_auth_rejected",
      );
      expect((err as Error).message).not.toContain("bad-key");
    }
  });

  it("prefers actual project /deployments over raw /openai/v1/models catalog IDs", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const urlStr = String(url);
      if (urlStr === `${PROJECT_ENDPOINT}/deployments?api-version=v1`) {
        return jsonResponse({
          value: [
            {
              name: "gpt-4.1-mini",
              type: "ModelDeployment",
              modelName: "gpt-4.1-mini",
              modelVersion: "2025-04-14",
              modelPublisher: "OpenAI",
            },
          ],
        });
      }
      if (urlStr === "https://contoso-ai.services.ai.azure.com/openai/v1/models") {
        return jsonResponse({
          data: [
            { id: "gpt-4.1-mini-2025-04-14", owned_by: "system" },
            { id: "undeployed-model-999", owned_by: "system" },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const client = new MicrosoftFoundryClient(
      {
        projectEndpoint: PROJECT_ENDPOINT,
        authMode: "api_key",
      },
      "foundry-api-key-999",
      {},
      { fetch: fetchMock },
    );

    const models = await client.listModels();
    expect(models).toEqual([
      {
        id: "gpt-4.1-mini",
        label: "gpt-4.1-mini (2025-04-14)",
        modelName: "gpt-4.1-mini",
        modelVersion: "2025-04-14",
        publisher: "OpenAI",
      },
    ]);
  });
});
