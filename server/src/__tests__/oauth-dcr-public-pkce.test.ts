import { describe, expect, it } from "vitest";
import { createOAuthClientProtocol } from "../services/tool-access/oauth/client.js";

describe("OAuth DCR public PKCE registration compatibility", () => {
  it("accepts a DCR response returning token_endpoint_auth_method=none and grant_types=[authorization_code]", async () => {
    const protocol = createOAuthClientProtocol({
      assertOAuthEndpointUrl: (_kind, rawUrl) => String(rawUrl),
      fetchRemoteHttpUrl: async () =>
        new Response(
          JSON.stringify({
            client_id: "gitlab-dynamic-client-123",
            redirect_uris: ["https://paperclip.example/api/tools/oauth/callback"],
            token_endpoint_auth_method: "none",
            grant_types: ["authorization_code"],
            response_types: ["code"],
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        ),
    });

    const result = await protocol.requestOAuthClientRegistration({
      endpoints: {
        provider: "gitlab",
        scopes: ["api", "read_user"],
        authorizationUrl: "https://gitlab.com/oauth/authorize",
        tokenUrl: "https://gitlab.com/oauth/token",
        registrationUrl: "https://gitlab.com/oauth/register",
        tokenEndpointAuthMethodsSupported: ["client_secret_basic", "client_secret_post"],
        grantTypesSupported: ["authorization_code", "refresh_token"],
        codeChallengeMethodsSupported: ["S256"],
      },
      redirectUri: "https://paperclip.example/api/tools/oauth/callback",
    });

    expect(result.clientId).toBe("gitlab-dynamic-client-123");
    expect(result.clientSecret).toBeNull();
    expect(result.tokenEndpointAuthMethod).toBe("none");
  });

  it("still rejects mismatched confidential auth methods when token_endpoint_auth_method is not none", async () => {
    const protocol = createOAuthClientProtocol({
      assertOAuthEndpointUrl: (_kind, rawUrl) => String(rawUrl),
      fetchRemoteHttpUrl: async () =>
        new Response(
          JSON.stringify({
            client_id: "client-456",
            client_secret: "secret-456",
            redirect_uris: ["https://paperclip.example/api/tools/oauth/callback"],
            token_endpoint_auth_method: "client_secret_post",
            grant_types: ["authorization_code"],
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        ),
    });

    await expect(
      protocol.requestOAuthClientRegistration({
        endpoints: {
          provider: "provider",
          scopes: ["read"],
          authorizationUrl: "https://provider.example/oauth/authorize",
          tokenUrl: "https://provider.example/oauth/token",
          registrationUrl: "https://provider.example/oauth/register",
          tokenEndpointAuthMethodsSupported: ["client_secret_basic", "client_secret_post"],
          grantTypesSupported: ["authorization_code"],
          codeChallengeMethodsSupported: ["S256"],
        },
        redirectUri: "https://paperclip.example/api/tools/oauth/callback",
      }),
    ).rejects.toThrow(/incompatible dynamic client metadata/i);
  });
});
