import { describe, expect, it } from "vitest";
import { createOAuthClientProtocol } from "../services/tool-access/oauth/client.js";

function register(body: unknown, tokenEndpointAuthMethodsSupported?: string[]) {
  const { requestOAuthClientRegistration } = createOAuthClientProtocol({
    assertOAuthEndpointUrl: (_kind, value) => String(value),
    fetchRemoteHttpUrl: async () => new Response(JSON.stringify(body), {
      status: 201,
      headers: { "content-type": "application/json" },
    }),
  });
  return requestOAuthClientRegistration({
    endpoints: {
      provider: "fixture",
      scopes: [],
      authorizationUrl: "https://auth.example.test/authorize",
      tokenUrl: "https://auth.example.test/token",
      registrationUrl: "https://auth.example.test/register",
      tokenEndpointAuthMethodsSupported,
    },
    redirectUri: "https://paperclip.example.test/api/tools/oauth/callback",
  });
}

const redirect_uris = ["https://paperclip.example.test/api/tools/oauth/callback"];

describe("OAuth DCR empty client_secret", () => {
  it("treats an empty secret from a public client as no secret", async () => {
    const result = await register({
      client_id: "abc",
      client_secret: "",
      token_endpoint_auth_method: "none",
      redirect_uris,
    });
    expect(result).toMatchObject({
      clientId: "abc",
      clientSecret: null,
      tokenEndpointAuthMethod: "none",
      clientSecretExpiresAt: null,
    });
  });

  it("normalizes the zero expiry sentinel alongside an empty secret", async () => {
    const result = await register({
      client_id: "abc",
      client_secret: "",
      client_secret_expires_at: 0,
      token_endpoint_auth_method: "none",
      redirect_uris,
    });
    expect(result.clientSecret).toBeNull();
    expect(result.clientSecretExpiresAt).toBeNull();
  });

  it("still rejects an empty secret for a confidential client", async () => {
    await expect(
      register(
        { client_id: "abc", client_secret: "", redirect_uris },
        ["client_secret_post"],
      ),
    ).rejects.toMatchObject({
      details: { code: "oauth_dcr_response_invalid", field: "client_secret", reason: "invalid_string" },
    });
  });
});
